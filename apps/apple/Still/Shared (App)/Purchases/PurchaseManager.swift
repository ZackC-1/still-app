//
//  PurchaseManager.swift
//  Shared (App)
//
//  The native StoreKit 2 / RevenueCat purchase layer for Still Pro (U19, reworked for
//  purchase-first — plan 2026-07-15-001). RevenueCat is configured ANONYMOUSLY at app launch so a
//  signed-out user can buy (Guideline 5.1.1(v)); when the webview establishes a Supabase session it
//  re-keys the identity via `configure(appUserID:)` (KTD5 timing moves to sign-in; its trust model
//  is unchanged). The device's StoreKit 2 receipt — read via `Transaction.latest(for:)`, which
//  observes revocations that `currentEntitlements` hides — is the identity-independent entitlement
//  authority; RevenueCat remains the purchase executor and webhook source (ADR 0003).
//
//  Entitlement gates (do not conflate):
//    • DEVICE receipt authority: `refreshReceiptStatus()` → the App Group stamp via StampPolicy.
//    • LOCAL purchase feedback: RevenueCat `CustomerInfo` (immediate, this file).
//    • CROSS-DEVICE SYNC: the Supabase entitlement written by the webhook — owned by the web
//      SyncService. A purchase acknowledges success at once; account-linked authority follows once
//      the (optional) sign-in attaches the receipt and the webhook lands.
//
//  RevenueCat remains configured while the paid tier is dormant. WebBridgeRouter refuses the native
//  purchase action and sends the restore action to the read-only StoreKit check in
//  AppStoreRestoreCheck.swift instead of `restore()` below; identity, receipt observation, and
//  entitlement stamping stay live so a future switch change does not require rebuilding this
//  integration.
//

import Foundation
import os
import RevenueCat
import StoreKit
import StillKit
#if os(iOS)
import UIKit
#elseif os(macOS)
import AppKit
#endif

/// The app target's cached receipt snapshot — the synchronous provider EntitlementBridge's stamp
/// policy consumes (StoreKit reads are async; freshness is owned by the refresh sites: launch,
/// foreground, post-purchase, post-restore, and the blocked-write re-read). Thread-safe and
/// file-scope so the non-isolated bridge closure can read it without MainActor hops.
final class ReceiptStatusCache: @unchecked Sendable {
  private let lock = NSLock()
  private var value: ReceiptStatus = .noSignal
  var current: ReceiptStatus {
    lock.lock()
    defer { lock.unlock() }
    return value
  }
  func set(_ newValue: ReceiptStatus) {
    lock.lock()
    defer { lock.unlock() }
    value = newValue
  }
}

let stillReceiptStatusCache = ReceiptStatusCache()

/// Resume-at-most-once guard — a double completion would be a fatal SWIFT TASK CONTINUATION
/// MISUSE. Shared by the settle-deadline helpers below.
private final class Once: @unchecked Sendable {
  private let lock = NSLock()
  private var done = false
  func run(_ body: () -> Void) {
    lock.lock()
    defer { lock.unlock() }
    guard !done else { return }
    done = true
    body()
  }
}

/// One receipt read: the tri-state verdict plus whether the entitling transaction was directly
/// purchased (vs family-shared — load-bearing for attach eligibility, AE14). `conclusive` is
/// false when the read timed out or met an unverifiable transaction: its `noSignal` then says
/// nothing about ownership, which the purchase rescue must not mistake for "no purchase before".
struct ReceiptRead: Sendable, Equatable {
  let status: ReceiptStatus
  let ownershipIsPurchased: Bool
  var productID: String? = nil
  var conclusive = true
}

@MainActor
final class PurchaseManager {
  static let shared = PurchaseManager()
  static let appSurface = ProductPolicy.appSurface

  /// Older clients use the lifetime package. The modern path always names a plan.
  static let productID = ApplePurchaseCatalog.stillProV3.productID
  static let entitlementID = ApplePurchaseCatalog.stillProV3.entitlementID
  static let restorableProductIDs = Set(ApplePurchaseCatalog.all.map(\.productID))
  static let restorableEntitlementIDs = [
    ApplePurchaseCatalog.stillProV3.entitlementID,
    ApplePurchaseCatalog.historicalStillSync.entitlementID,
    ApplePurchaseCatalog.subscriptionEntitlementID,
  ]

  private(set) var isConfigured = false

  /// The Supabase UUID RevenueCat is currently keyed to (KTD5), or nil when signed out / anonymous.
  /// Account-bound calls (attach) reject when this is nil; the account-free purchase lane instead
  /// requires a VERIFIED anonymous SDK identity (R15) so a stale identity can't absorb a receipt.
  private(set) var currentAppUserID: String?

  /// Last bounded receipt read (also mirrored into `stillReceiptStatusCache` for the bridge).
  private(set) var lastReceiptRead = ReceiptRead(status: .noSignal, ownershipIsPurchased: false)
  /// Held until StoreKit itself settles, even if the web reply reaches its deadline first.
  private var activeOffer: ApplePlanOffering?
  private var backupInFlight = false
  private var modernPurchaseInFlight: Task<ApplePurchaseActionResult, Never>?
  /// A V3 purchase that settled after the page's bounded wait had ended (ISS-0134), kept for that
  /// page's next `join`. Only the next purchase start replaces it: a join reads it without clearing
  /// it, so a reply the bridge refuses after the claim cannot lose a settled purchase.
  private var unclaimedPurchaseResult: ApplePurchaseActionResult?
  /// How long one page wait for a V3 purchase may hold the bridge before it answers `unsettled` and
  /// the page waits again (ISS-0134). Apple's sheet can stay up far longer than this; the purchase
  /// task itself keeps running until StoreKit settles.
  private nonisolated static let purchaseWaitNs: UInt64 = 120_000_000_000

  /// #611: the purchase warm-up cache. StillKit owns its state and rules. These ports only read
  /// the store identity (nil before configuration) and the sellable entitlement (nil when its read
  /// failed). The clock counts sleep.
  private lazy var warmup: ApplePurchaseWarmupCache = ApplePurchaseWarmupCache(
    readIdentity: { [unowned self] in
      guard self.isConfigured else { return nil }
      return (signedInAppUserID: self.currentAppUserID, storeAppUserID: Purchases.shared.appUserID,
        storeIsAnonymous: Purchases.shared.isAnonymous)
    },
    readOwnership: {
      guard let info = try? await Purchases.shared.customerInfo() else { return nil }
      return PurchaseManager.sellableEntitlementIsActive(in: info)
    },
    clock: PurchaseClock.nowNs)

  /// The tap's own reads, handed to `purchaseStillPro` so it does not make them again (#611). Used
  /// there only while `identity` still holds (`ApplePurchasePreparation.reusable`).
  struct PreparedPurchase {
    let identity: StoreIdentityObservation
    let preflightRead: ReceiptRead
    let package: Package
    /// The latest sellable transaction before this charge, for new-purchase attribution.
    let before: (Bool, String?)
    /// The cache's read in flight and epoch when the tap began (#611). A warm-up forget since then
    /// voids the read.
    let ticket: WarmupTicket
    let timer: PurchaseStepTimer
  }

  /// Privacy-safe purchase diagnostics for device QA (ISS-0136): outcomes, error domains and codes,
  /// receipt states, and per-step durations (#611: step names and milliseconds only, one summary
  /// line per purchase attempt). Never a transaction, account, device or customer identifier.
  private static var purchaseLog: Logger {
    Logger(subsystem: Bundle.main.bundleIdentifier ?? "still", category: "purchase")
  }

  /// The background observer that forgets warmed purchase reads (#611). Lives as long as the app.
  private var backgroundToken: NSObjectProtocol?

  private init() {
    // #611: a warmed read never survives the app leaving the foreground (on iPhone, going to the
    // background; on the Mac, the app resigning active).
    #if os(iOS)
    let left = UIApplication.didEnterBackgroundNotification
    #elseif os(macOS)
    let left = NSApplication.didResignActiveNotification
    #endif
    backgroundToken = NotificationCenter.default.addObserver(forName: left, object: nil, queue: .main) { _ in
      Task { @MainActor in PurchaseManager.shared.forgetWarmedPurchaseChecks() }
    }
  }

  /// The RevenueCat public SDK key, injected from Config/Secrets.xcconfig via Info.plist. Empty on a
  /// fresh clone with no Secrets.local.xcconfig — we then skip configuration rather than crash.
  private var publicAPIKey: String {
    (Bundle.main.object(forInfoDictionaryKey: "RevenueCatPublicAPIKey") as? String) ?? ""
  }

  /// Bound on how long an identity transition or StoreKit read may hold the bridge:
  /// WKScriptMessageHandlerWithReply has no built-in timeout, so a completion that never fires
  /// would otherwise hang the web layer's promise forever — and a hung launch receipt read would
  /// defer install-id publication and startup indefinitely (R16). Matches the web side's 8s
  /// edge-call ceiling (EDGE_FN_TIMEOUT_MS).
  private nonisolated static let identityTransitionTimeoutNs: UInt64 = 8_000_000_000

  /// Await an SDK completion with a resume-once guard and the deadline above. Returns the
  /// completion's success flag; the deadline path counts as failure (unknown ≠ settled), so
  /// callers can fail CLOSED on an identity transition that never confirmably landed.
  private static func awaitSettled(_ start: @escaping (@escaping (Bool) -> Void) -> Void) async -> Bool {
    let once = Once()
    return await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
      start { succeeded in once.run { continuation.resume(returning: succeeded) } }
      Task {
        try? await Task.sleep(nanoseconds: identityTransitionTimeoutNs)
        once.run { continuation.resume(returning: false) } // deadline: settle the bridge, fail closed
      }
    }
  }

  private static func bounded<T>(_ deadline: UInt64 = identityTransitionTimeoutNs, fallback: T,
    cancelOnTimeout: Bool = false, _ operation: @escaping @MainActor () async -> T) async -> T {
    let once = Once()
    let operationTask = Task { @MainActor in await operation() }
    return await withCheckedContinuation { continuation in
      Task { @MainActor in
        let result = await operationTask.value
        once.run { continuation.resume(returning: result) }
      }
      Task {
        try? await Task.sleep(nanoseconds: deadline)
        once.run {
          if cancelOnTimeout { operationTask.cancel() }
          continuation.resume(returning: fallback)
        }
      }
    }
  }

  /// Configure RevenueCat ANONYMOUSLY at app launch (purchase-first, R1/R2). Runs synchronously in
  /// viewDidLoad BEFORE the webview loads, so a stored-session boot's `configurePurchases(uuid)`
  /// can only ever take the `logIn` re-key branch — a racing second configure would replace the
  /// SDK singleton and drop in-flight completions. Idempotent after the first call.
  func configure() {
    let key = publicAPIKey
    guard !key.isEmpty else {
      NSLog("PurchaseManager: RevenueCat key unset (Config/Secrets.local.xcconfig) — purchase disabled")
      return
    }
    guard !isConfigured else { return }
    invalidatePurchaseWarmup()
    Purchases.logLevel = .warn
    Purchases.configure(with: Configuration.Builder(withAPIKey: key).build())
    isConfigured = true
  }

  /// Re-key RevenueCat to a signed-in user (KTD5: appUserID = Supabase UUID). Safe to call
  /// repeatedly. Awaitable so the bridge only acknowledges once the identity transition settled —
  /// replying before `logIn` completes would let the web layer purchase while RevenueCat is still
  /// keyed to the previous identity. A failed/unconfirmed re-key CLEARS the configured identity
  /// (fail closed): account-bound calls stay disabled until a later configure succeeds.
  func configure(appUserID: String) async {
    let key = publicAPIKey
    guard !key.isEmpty else {
      NSLog("PurchaseManager: RevenueCat key unset (Config/Secrets.local.xcconfig) — purchase disabled")
      return
    }
    currentAppUserID = appUserID
    invalidatePurchaseWarmup()
    defer { invalidatePurchaseWarmup() } // the re-key settles (or not) across the await below
    if !isConfigured {
      // Launch configure was skipped (should not happen in production ordering) — configure
      // directly with the identity rather than anonymous-then-login.
      Purchases.logLevel = .warn
      Purchases.configure(with: Configuration.Builder(withAPIKey: key).with(appUserID: appUserID).build())
      isConfigured = true
      return
    }
    let rekeyed = await Self.awaitSettled { done in
      Purchases.shared.logIn(appUserID) { _, _, error in done(error == nil) }
    }
    if !rekeyed, currentAppUserID == appUserID {
      NSLog("PurchaseManager: RevenueCat re-key failed/timed out — account calls disabled until re-entry")
      currentAppUserID = nil // fail closed, unless a newer configure already took over
    }
  }

  /// Reset the RevenueCat identity on sign-out: log out of the current app_user_id and clear it
  /// FIRST (synchronously — the attach guard reads it, AE13), so nothing here can act against the
  /// previous account. `logOut` yields a fresh anonymous identity; receipt-derived Pro survives
  /// through the App Group stamp (never via a post-logOut syncPurchases, which would TRANSFER the
  /// purchase to the fresh anonymous customer).
  func reset() async {
    currentAppUserID = nil
    invalidatePurchaseWarmup()
    guard isConfigured else { return }
    _ = await Self.awaitSettled { done in
      Purchases.shared.logOut { _, error in done(error == nil) }
    }
    invalidatePurchaseWarmup()
  }

  // MARK: - Purchase warm-up (#611)

  /// Monotonic nanoseconds for purchase timing, including time spent asleep.
  private nonisolated static func monotonicNs() -> UInt64 { PurchaseClock.nowNs() }

  /// Read the cache's current store identity without changing it.
  private func storeIdentity() -> StoreIdentityObservation? {
    warmup.identity()
  }

  /// Move the cache's generation and forget warmed reads on store identity changes.
  private func invalidatePurchaseWarmup() {
    warmup.invalidateIdentity()
  }

  /// Forget the cache's settled and in-flight reads after a possible ownership change.
  func forgetWarmedPurchaseChecks() {
    warmup.forget()
  }

  /// Start the cache's read-only ownership check when the Still Pro screen asks for the offer.
  func warmPurchaseChecks() {
    warmup.warm()
  }

  /// Run one read and note when it finished, for the per-step purchase timing.
  private static func timed<T>(_ read: @MainActor () async -> T) async -> (T, UInt64) {
    let value = await read()
    return (value, monotonicNs())
  }

  /// Write an attempt's timing summary to the purchase log, once (step names and milliseconds only).
  private static func logTiming(_ timer: inout PurchaseStepTimer, _ stop: PurchaseTimingStop) {
    guard let line = timer.finish(stop, atNs: monotonicNs()) else { return }
    purchaseLog.notice("purchase: timing \(line, privacy: .public)")
  }

  /// The latest sellable transaction before a charge, for new-purchase attribution: (known, id).
  /// Bounded at 3 s; a timeout or an unverified transaction is "not known".
  private static func preChargeTransaction(productID: String) async -> (Bool, String?) {
    await bounded(3_000_000_000, fallback: (false, Optional<String>.none), cancelOnTimeout: true) {
      guard let latest = await Transaction.latest(for: productID) else { return (true, nil) }
      guard case .verified(let transaction) = latest else { return (false, nil) }
      return (true, String(transaction.id))
    }
  }

  /// Whether Still Pro is active per RevenueCat — the immediate purchase-feedback gate only.
  /// Anonymous customers legitimately own entitlements now (purchase-first), so this gates only on
  /// the SDK being configured; a post-sign-out probe sees a fresh anonymous customer (no history).
  func hasStillPro() async -> Bool {
    guard isConfigured else { return false }
    let info = try? await Purchases.shared.customerInfo()
    return Self.proEntitlementIsActive(in: info)
  }

  /// Whether RevenueCat reports Still Pro on the sellable entitlement or the historical one.
  /// Historical buyers keep Pro; every new purchase lands on the sellable entitlement.
  private static func proEntitlementIsActive(in customerInfo: CustomerInfo?) -> Bool {
    restorableEntitlementIDs.contains { customerInfo?.entitlements[$0]?.isActive == true }
  }

  /// A lifetime purchase checks only its own RevenueCat entitlement:
  /// the historical entitlement is never device proof of Still Pro (ISS-0132), so it must not stop
  /// a purchase from reaching Apple or count as one.
  private static func sellableEntitlementIsActive(in customerInfo: CustomerInfo?) -> Bool {
    customerInfo?.entitlements[ApplePurchaseCatalog.stillProV3.entitlementID]?.isActive == true
  }

  /// The localized store price for the sellable Still Pro product, or nil if the offering
  /// isn't available. Anonymous offerings are first-class (the signed-out paywall shows this).
  func priceString() async -> String? {
    await stillProPackage()?.storeProduct.localizedPriceString
  }

  private func planPackages() async -> [Package] {
    guard isConfigured else { return [] }
    let offerings = await Self.bounded(fallback: Optional<Offerings>.none) {
      try? await Purchases.shared.offerings()
    }
    guard let offeringID = ApplePurchaseCatalog.stillProV3.offeringID,
          let offering = offerings?.all[offeringID], offering.identifier == offeringID else { return [] }
    let packages: [Package] = ApplePurchaseCatalog.Plan.allCases.compactMap { plan in
      let matches = offering.availablePackages.filter { $0.identifier == plan.product.packageID }
      guard matches.count == 1, let package = matches.first, self.offering(for: package) != nil else { return nil }
      return package
    }
    let groups = Set(packages.compactMap { $0.storeProduct.sk2Product?.subscription?.subscriptionGroupID })
    // A mistaken second group could let Apple charge for both subscriptions.
    if groups.count > 1 { return packages.filter { $0.packageType == .lifetime } }
    return packages
  }

  private func stillProPackage(productID: String = ApplePurchaseCatalog.stillProV3.productID) async -> Package? {
    await planPackages().first { $0.storeProduct.productIdentifier == productID }
  }

  private func offering(for package: Package) -> ApplePlanOffering? {
    let store = package.storeProduct
    guard store.price > 0, let currency = store.currencyCode else { return nil }
    let plan: ApplePurchaseCatalog.Plan
    switch (package.packageType, store.productType) {
    case (.lifetime, .nonConsumable): plan = .lifetime
    case (.annual, .autoRenewableSubscription), (.monthly, .autoRenewableSubscription):
      guard let period = store.subscriptionPeriod, period.value == 1,
        period.unit == (package.packageType == .annual ? .year : .month),
        let product = store.sk2Product, !product.isFamilyShareable,
        product.subscription?.introductoryOffer == nil, product.subscription != nil else { return nil }
      plan = package.packageType == .annual ? .yearly : .monthly
    default: return nil
    }
    return ApplePurchaseCatalog.planOffering(offeringID: package.offeringIdentifier,
      packageID: package.identifier, productID: store.productIdentifier, plan: plan,
      price: store.localizedPriceString, currencyCode: currency)
  }

  func planOfferings() async -> [ApplePlanOffering] {
    await planPackages().compactMap { offering(for: $0) }
  }

  /// Display-only read for the renewal reminder. It remains independent of the
  /// strongest benefit, so a lifetime purchase cannot hide an Apple renewal.
  func deviceSubscription() async -> AccountOfferFacts.Subscription? {
    await Self.bounded(3_000_000_000, fallback: Optional<AccountOfferFacts.Subscription>.none, cancelOnTimeout: true) {
      var current: AccountOfferFacts.Subscription?
      for await result in Transaction.currentEntitlements {
        guard !Task.isCancelled else { return nil }
        switch result {
        case .unverified(let tx, _):
          if ApplePurchaseCatalog.isSubscription(tx.productID) { return nil }
        case .verified(let tx):
          guard ApplePurchaseCatalog.isSubscription(tx.productID), !tx.isUpgraded else { continue }
          guard current == nil, tx.ownershipType == .purchased, tx.productType == .autoRenewable,
            tx.subscriptionGroupID != nil, tx.revocationDate == nil, let expiration = tx.expirationDate,
            let status = await tx.subscriptionStatus,
            status.state == .subscribed || status.state == .inGracePeriod || status.state == .inBillingRetryPeriod,
            case .verified(let latest) = status.transaction, latest.id == tx.id,
            latest.originalID == tx.originalID, latest.productID == tx.productID,
            latest.expirationDate == expiration, !latest.isUpgraded, latest.revocationDate == nil,
            case .verified(let renewal) = status.renewalInfo, renewal.originalTransactionID == tx.originalID,
            renewal.currentProductID == tx.productID,
            status.state != .inGracePeriod || renewal.gracePeriodExpirationDate != nil
          else { return nil }
          current = .appleDevice(productID: tx.productID, expiration: expiration,
            graceEnd: status.state == .inGracePeriod ? renewal.gracePeriodExpirationDate : nil,
            autoRenew: renewal.willAutoRenew,
            billingRetry: renewal.isInBillingRetry || status.state == .inBillingRetryPeriod, now: Date())
        }
      }
      return current
    }
  }

  /// Deliberate account association accepts personally purchased transactions only.
  func applePurchaseEvidence(onVerifiedRevocation: @escaping (NativeVerifiedAppleRevocation) -> Void = { _ in }) async -> [String: String]? {
    await appleEvidence(allowFamilyShared: false, onVerifiedRevocation: onVerifiedRevocation)
  }

  /// Anonymous local validation may also prove a currently verified family entitlement.
  /// This request supplies no client ownership flag; the native StoreKit result is authoritative.
  func appleLocalPurchaseEvidence(onVerifiedRevocation: @escaping (NativeVerifiedAppleRevocation) -> Void = { _ in }) async -> [String: String]? {
    await appleEvidence(allowFamilyShared: true, onVerifiedRevocation: onVerifiedRevocation)
  }

  /// Prefer lifetime, then a current subscription. Legacy rights restore through the account.
  private func appleEvidence(allowFamilyShared: Bool, onVerifiedRevocation: @escaping (NativeVerifiedAppleRevocation) -> Void) async -> [String: String]? {
    await Self.bounded(fallback: Optional<[String: String]>.none) {
      for product in ApplePurchaseCatalog.deviceProofProducts {
        guard let result = await Transaction.latest(for: product.productID), case .verified(let transaction) = result else { continue }
        if let revocation = Self.verifiedNativeRevocation(transaction, jws: result.jwsRepresentation) {
          onVerifiedRevocation(revocation); continue
        }
        guard transaction.productID == product.productID, await transaction.stillState() == .current,
          let identity = Self.verifiedNativeIdentity(transaction, jws: result.jwsRepresentation),
          allowFamilyShared || identity.ownership == .purchased else { continue }
        return ["productId": transaction.productID, "bundleId": identity.appBundleId,
          "signedTransaction": result.jwsRepresentation]
      }
      return nil
    }
  }

  /// Known verified refunds publish immediately, even if a later StoreKit read times out.
  /// Unknown/unverified results neither manufacture absence nor revoke a cached signed right.
  /// Only the sellable product counts as device ownership (ISS-0132); the historical product is
  /// read for its refunds alone, so a historical-only device reads as no purchases.
  func observeAppleOwnership(onVerifiedRevocation: @escaping (NativeVerifiedAppleRevocation) -> Void = { _ in }) async -> NativeAppleOwnershipObservation {
    await Self.bounded(3_000_000_000, fallback: NativeAppleOwnershipObservation.unknown, cancelOnTimeout: true) {
      await AppleOwnershipScan.run(products: ApplePurchaseCatalog.deviceProofProducts.map { $0.productID },
        revocationOnly: [ApplePurchaseCatalog.historicalStillSync.productID], latest: { productID in
        guard let result = await Transaction.latest(for: productID) else { return .noPurchases }
        switch result {
        case .unverified: return .unknown
        case .verified(let transaction):
          if let revocation = Self.verifiedNativeRevocation(transaction, jws: result.jwsRepresentation) {
            return .verifiedRevocations([revocation])
          }
          switch await transaction.stillState() {
          case .current: return .purchaseHistory
          case .inactive: return .noPurchases
          case .unknown, .revoked: return .unknown
          }
        }
      }, current: {
        var history = false, uncertain = false
        for await result in Transaction.currentEntitlements {
          if Task.isCancelled { return .unknown }
          let counts = { (productID: String) in
            ApplePurchaseCatalog.deviceProofProducts.contains(where: { $0.productID == productID })
          }
          switch result {
          case .unverified(let transaction, _): if counts(transaction.productID) { uncertain = true }
          case .verified(let transaction) where counts(transaction.productID):
            switch await transaction.stillState() {
            case .current: history = true
            case .inactive: break
            case .revoked, .unknown: uncertain = true
            }
          default: break
          }
        }
        return uncertain ? .unknown : history ? .purchaseHistory : .noPurchases
      }, onVerifiedRevocation: onVerifiedRevocation)
    }
  }

  /// Both grants and refunds use the same metadata parser after StoreKit cryptographic verification.
  private static func verifiedNativeIdentity(_ transaction: Transaction, jws: String) -> NativeVerifiedApplePurchase? {
    guard let bundle = Bundle.main.bundleIdentifier,
      ApplePurchaseCatalog.all.contains(where: { $0.productID == transaction.productID }),
      !transaction.isUpgraded,
      transaction.ownershipType == .purchased ||
        (transaction.ownershipType == .familyShared && !ApplePurchaseCatalog.isSubscription(transaction.productID)) else { return nil }
    let parts = jws.split(separator: ".")
    guard parts.count == 3, parts[1].utf8.count <= 32_768 else { return nil }
    let segment = String(parts[1])
    guard segment.count % 4 != 1 else { return nil }
    let padded = segment.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/") +
      String(repeating: "=", count: (4 - segment.count % 4) % 4)
    guard let payload = Data(base64Encoded: padded),
      let claims = try? JSONSerialization.jsonObject(with: payload) as? [String: Any],
      claims["bundleId"] as? String == bundle, claims["productId"] as? String == transaction.productID,
      claims["originalTransactionId"] as? String == String(transaction.originalID),
      let environment = claims["environment"] as? String, ["Production", "Sandbox"].contains(environment)
    else { return nil }
    return NativeVerifiedApplePurchase(environment: environment == "Production" ? "production" : "sandbox",
      appBundleId: bundle, productId: transaction.productID, originalTransactionId: String(transaction.originalID),
      ownership: transaction.ownershipType == .purchased ? .purchased : .familyShared,
      isRevoked: transaction.revocationDate != nil)
  }

  static func verifiedNativeRevocation(_ transaction: Transaction, jws: String) -> NativeVerifiedAppleRevocation? {
    guard !transaction.isUpgraded, let date = transaction.revocationDate,
      let identity = verifiedNativeIdentity(transaction, jws: jws) else { return nil }
    let milliseconds = date.timeIntervalSince1970 * 1000
    guard milliseconds.isFinite, milliseconds >= 0, milliseconds <= 9_007_199_254_740_991 else { return nil }
    return NativeVerifiedAppleRevocation(identity: identity, revokedAt: Int(milliseconds))
  }

  /// Independent current StoreKit oracle for installation; a revoked purchase never grants.
  func verifiedApplePurchaseIdentity(productId: String, onVerifiedRevocation: @escaping (NativeVerifiedAppleRevocation) -> Void = { _ in }) async -> NativeVerifiedApplePurchase? {
    guard ApplePurchaseCatalog.all.contains(where: { $0.productID == productId }) else { return nil }
    return await Self.bounded(fallback: Optional<NativeVerifiedApplePurchase>.none) {
      guard let result = await Transaction.latest(for: productId), case .verified(let transaction) = result else { return nil }
      if let revocation = Self.verifiedNativeRevocation(transaction, jws: result.jwsRepresentation) {
        onVerifiedRevocation(revocation); return nil
      }
      guard transaction.productID == productId, await transaction.stillState() == .current else { return nil }
      return Self.verifiedNativeIdentity(transaction, jws: result.jwsRepresentation)
    }
  }

  /// ISS-0132: whether this device holds a verified, unrevoked production `still_sync` purchase the
  /// person bought themselves (`HistoricalPurchasePrompt`). Display only: it picks the signed-out
  /// "Sign in to restore it" prompt and never grants or proves anything (the account's
  /// server-signed legacy right does that). Sandbox and Xcode purchases keep the ordinary offer.
  func holdsHistoricalPurchase(onVerifiedRevocation: @escaping (NativeVerifiedAppleRevocation) -> Void = { _ in }) async -> Bool {
    HistoricalPurchasePrompt.applies(to: await verifiedApplePurchaseIdentity(
      productId: ApplePurchaseCatalog.historicalStillSync.productID, onVerifiedRevocation: onVerifiedRevocation))
  }

  /// Link eligibility is purchaser-only, including the historical product, with one bounded
  /// deadline across the native reads. Only current StoreKit verification supplies these tuples.
  func verifiedAppleLinkPurchaseIdentities(onVerifiedRevocation: @escaping (NativeVerifiedAppleRevocation) -> Void = { _ in }) async -> [NativeVerifiedApplePurchase]? {
    await Self.bounded(3_000_000_000, fallback: Optional<[NativeVerifiedApplePurchase]>.none, cancelOnTimeout: true) {
      var identities: [NativeVerifiedApplePurchase] = []
      for product in ApplePurchaseCatalog.all {
        if Task.isCancelled { return nil }
        guard let result = await Transaction.latest(for: product.productID), case .verified(let transaction) = result else { continue }
        if let revocation = Self.verifiedNativeRevocation(transaction, jws: result.jwsRepresentation) {
          onVerifiedRevocation(revocation); continue
        }
        guard transaction.productID == product.productID, await transaction.stillState() == .current,
          let identity = Self.verifiedNativeIdentity(transaction, jws: result.jwsRepresentation),
          identity.ownership == .purchased else { continue }
        identities.append(identity)
      }
      return identities
    }
  }

  /// The zero-price App Review fallback is account-only. No device receipt, Pro
  /// entitlement, Restore or local benefit is produced from this transaction.
  func purchaseTrial(stillEligible: @escaping @MainActor () -> Bool) async -> [String: Any] {
    let unavailable = ["outcome": "unavailable"] as [String: Any]
    guard !backupInFlight, modernPurchaseInFlight == nil, stillEligible() else { return unavailable }
    backupInFlight = true
    defer { backupInFlight = false }
    let id = ApplePurchaseCatalog.backupTrialID
    guard let bundle = Bundle.main.bundleIdentifier,
      let products = await Self.bounded(fallback: Optional<[StoreKit.Product]>.none, {
        try? await StoreKit.Product.products(for: [id])
      }), products.count == 1, let product = products.first, product.id == id,
      product.type == .nonConsumable, product.price == 0, !product.isFamilyShareable
    else { return unavailable }
    return await NativeSalesPurchaseBoundary.perform(policy: freshSalesPolicy(), unavailable: unavailable,
      installEnvironment: { await Self.verifiedInstallEnvironment() }) {
      guard stillEligible() else { return ["outcome": "staleIdentity"] }
      do {
        let result: StoreKit.VerificationResult<StoreKit.Transaction>
        switch try await product.purchase() {
        case .success(let transaction): result = transaction
        case .userCancelled: return ["outcome": "cancelled"]
        case .pending: return ["outcome": "pending"]
        @unknown default: return unavailable
        }
        guard case .verified(let transaction) = result, transaction.productID == id,
              transaction.productType == .nonConsumable, transaction.ownershipType == .purchased,
              transaction.revocationDate == nil, !transaction.isUpgraded, transaction.expirationDate == nil
        else { return ["outcome": "failed"] }
        // Non-consumables remain retrievable. The server alone validates the price,
        // bundle and signature and consumes the transaction for one account trial.
        await transaction.finish()
        guard stillEligible() else { return ["outcome": "staleIdentity"] }
        return ["outcome": "purchased", "evidence": ["productId": id, "bundleId": bundle,
          "signedTransaction": result.jwsRepresentation]]
      } catch { return ["outcome": "failed"] }
    }
  }

  /// V3 purchases do not associate a Still account. Re-read the displayed offer before charging,
  /// join repeated taps, and require a fresh verified exact-product receipt for purchase feedback.
  ///
  /// One page wait is bounded (`purchaseWaitNs`); when it ends before StoreKit settles the reply is
  /// `unsettled`, never `pending` (ISS-0134: `pending` sent the page to verify a purchase that did
  /// not exist). The purchase task keeps running. `join` is the page waiting again for that same
  /// purchase: it never starts a charge, and with nothing in flight it hands over the result that
  /// settled meanwhile, or cancelled when there is none.
  func purchasePro(offer: ApplePlanOffering, join: Bool = false,
    lifetimeManagement: AppleLifetimeManagementHandoff, purchaseAccount: String?,
    onVerifiedRevocation: @escaping (NativeVerifiedAppleRevocation) -> Void = { _ in }) async -> ApplePurchaseActionResult {
    guard !backupInFlight else { return ApplePurchaseActionResult(.unavailable) }
    if let modernPurchaseInFlight {
      guard activeOffer == offer else { return ApplePurchaseActionResult(.unavailable) }
      return await Self.bounded(Self.purchaseWaitNs, fallback: ApplePurchaseActionResult(.unsettled)) {
        await modernPurchaseInFlight.value
      }
    }
    if join {
      guard activeOffer == offer else { return ApplePurchaseActionResult(.cancelled) }
      // Nothing in flight: the purchase settled between the page's last answer and this join, or
      // nothing was started this launch. The settled result stays until the next purchase starts:
      // a delivery the bridge then refuses (the revocation fence) must not drop it, and a page that
      // asks again after such a refusal must find it. With none, the join bought nothing.
      let settled = unclaimedPurchaseResult ?? ApplePurchaseActionResult(.cancelled)
      Self.purchaseLog.notice("purchase: join found nothing in flight, answering \(settled.outcome.rawValue, privacy: .public)")
      return settled
    }
    if offer.kind == "lifetime" {
      lifetimeManagement.begin(account: purchaseAccount)
    } else {
      lifetimeManagement.invalidate()
    }
    activeOffer = offer
    unclaimedPurchaseResult = nil
    let task = Task { @MainActor in
      var timer = PurchaseStepTimer(startNs: Self.monotonicNs())
      // #611: join the Still Pro screen's warm-up read, or start one now. This only reads.
      // The ticket remembers when the tap began, so a clear since then voids the read.
      let ticket = self.warmup.beginTap()
      // #611: the three independent reads run together and every one is awaited before any
      // decision: the receipt (only the sellable product means this device already owns Still Pro,
      // ISS-0132, so a historical purchase never turns Get Still Pro into a Restore the server then
      // refuses), the offer re-read against what the screen showed, and the latest transaction
      // before this charge (new-purchase attribution, bounded at 3 s).
      async let ownedRead = Self.timed { await self.sellableReceiptRead(for: offer.productId, onVerifiedRevocation: onVerifiedRevocation) }
      async let packageRead = Self.timed { await self.stillProPackage(productID: offer.productId) }
      async let beforeRead = Self.timed { await Self.preChargeTransaction(productID: offer.productId) }
      let (owned, ownedAt) = await ownedRead
      let (package, packageAt) = await packageRead
      let (before, beforeAt) = await beforeRead
      timer.record(.receipt, fromNs: timer.startNs, toNs: ownedAt)
      timer.record(.offer, fromNs: timer.startNs, toNs: packageAt)
      timer.record(.latestTransaction, fromNs: timer.startNs, toNs: beforeAt)
      timer.record(.reads, fromNs: timer.startNs, toNs: max(ownedAt, packageAt, beforeAt))
      // The same order as ever: an owner is answered first, then a gone or changed offer.
      switch ApplePurchasePreparation.firstStop(receiptEntitled: owned.status == .entitled,
        offerMatches: package.flatMap { self.offering(for: $0) } == offer) {
      case .alreadyOwned?:
        Self.logTiming(&timer, .alreadyOwned)
        return ApplePurchaseActionResult(.restored, receipt: owned.status, productId: owned.productID)
      case .offerChanged?:
        Self.logTiming(&timer, .offerChanged)
        Self.purchaseLog.notice("purchase: unavailable, the sellable offer is gone or changed")
        return ApplePurchaseActionResult(.unavailable)
      case nil:
        break
      }
      guard let package else { return ApplePurchaseActionResult(.unavailable) } // matched above
      let identityStart = Self.monotonicNs()
      // Deliberate purchase may repair a stale SDK identity; ordinary V3 sign-in never re-keys it.
      guard self.currentAppUserID == nil, await self.ensureAnonymousIdentity(), let identity = self.storeIdentity() else {
        Self.logTiming(&timer, .staleIdentity)
        Self.purchaseLog.notice("purchase: refused, the store SDK identity is not verifiably anonymous")
        return ApplePurchaseActionResult(.staleIdentity)
      }
      timer.record(.identity, fromNs: identityStart, toNs: Self.monotonicNs())
      // #611: hand over the receipt read, the identity check, the package and the pre-charge
      // transaction read, so `purchaseStillPro` does not make them again.
      let prepared = PreparedPurchase(identity: identity, preflightRead: owned, package: package,
        before: before, ticket: ticket, timer: timer)
      var newPurchaseEvidence: [String: String]?
      let outcome = await self.purchaseStillPro(expectedOffer: offer, historicalCountsAsOwned: false, prepared: prepared,
        onNewPurchase: { newPurchaseEvidence = $0 }, onVerifiedRevocation: onVerifiedRevocation)
      _ = await self.refreshReceiptStatus(onVerifiedRevocation: onVerifiedRevocation)
      // Only the selected product can confirm a new purchase. A subscriber's existing
      // receipt must never turn a failed lifetime purchase into a successful one.
      let read = await self.sellableReceiptRead(for: offer.productId, exact: true, onVerifiedRevocation: onVerifiedRevocation)
      let mapped: ApplePurchaseActionOutcome
      switch outcome {
      case .purchased: mapped = .purchased
      case .cancelled: mapped = .cancelled
      case .pending: mapped = .pending
      // A refusal before any payment is what the page already knows as "unavailable": refused
      // before any charge, so nothing was charged and Get Still Pro comes back (ISS-0138).
      case .unavailable, .refused: mapped = .unavailable
      case .staleIdentity: mapped = .staleIdentity
      case .failed: mapped = .failed
      }
      let result = ApplePurchaseActionResult(mapped, receipt: read.status, productId: read.productID, newPurchaseEvidence: newPurchaseEvidence)
      lifetimeManagement.finish(result)
      Self.purchaseLog.notice("purchase: store outcome \(mapped.rawValue, privacy: .public), receipt \(read.status.rawValue, privacy: .public), reply \(result.outcome.rawValue, privacy: .public)")
      return result
    }
    modernPurchaseInFlight = task
    Task { @MainActor in
      let result = await task.value
      self.forgetWarmedPurchaseChecks() // every outcome, early stops included
      if self.modernPurchaseInFlight == task {
        self.modernPurchaseInFlight = nil
        // Kept for a page whose bounded wait ended first (ISS-0134); the next start replaces it.
        self.unclaimedPurchaseResult = result
      }
    }
    return await Self.bounded(Self.purchaseWaitNs, fallback: ApplePurchaseActionResult(.unsettled)) {
      await task.value
    }
  }

  // MARK: - Receipt oracle (StoreKit 2, identity-independent — ADR 0003)

  /// Classify one `Transaction.latest(for:)` answer (NOT `currentEntitlements` — revoked
  /// transactions disappear from that sequence, which would make refunds unobservable and AE6
  /// unimplementable). Verified + unrevoked → entitled; verified + revocationDate →
  /// verifiedNotEntitled; nil/unverified → noSignal (absence is never a downgrade signal).
  private static func classifyReceipt(_ latest: StoreKit.VerificationResult<StoreKit.Transaction>?,
    onVerifiedRevocation: (NativeVerifiedAppleRevocation) -> Void) async -> ReceiptRead {
    switch latest {
    case .some(.verified(let transaction)):
      if let latest, let revocation = verifiedNativeRevocation(transaction, jws: latest.jwsRepresentation) {
        onVerifiedRevocation(revocation)
      }
      let state = await transaction.stillState()
      if state == .unknown { return ReceiptRead(status: .noSignal, ownershipIsPurchased: false, conclusive: false) }
      return ReceiptRead(
        status: state == .current ? .entitled : .verifiedNotEntitled,
        ownershipIsPurchased: transaction.ownershipType == .purchased,
        productID: transaction.productID)
    case .none:
      // No transaction for this product is a real answer (StoreKit keeps every purchase).
      return ReceiptRead(status: .noSignal, ownershipIsPurchased: false)
    case .some(.unverified):
      return ReceiptRead(status: .noSignal, ownershipIsPurchased: false, conclusive: false)
    }
  }

  /// Combine one read per restorable product. Entitled anywhere → entitled (directly-bought
  /// ownership on any entitling transaction counts, so family-shared alone never transfers on
  /// attach, AE14); revoked everywhere and entitled nowhere → verifiedNotEntitled; otherwise
  /// noSignal.
  private static func combinedReceipt(_ reads: [ReceiptRead]) -> ReceiptRead {
    let entitled = reads.filter { $0.status == .entitled }
    if !entitled.isEmpty {
      return ReceiptRead(
        status: .entitled,
        ownershipIsPurchased: entitled.contains { $0.ownershipIsPurchased },
        productID: entitled.first?.productID)
    }
    guard reads.allSatisfy(\.conclusive) else {
      return ReceiptRead(status: .noSignal, ownershipIsPurchased: false, conclusive: false)
    }
    let negative = reads.contains { $0.status == .verifiedNotEntitled }
    return ReceiptRead(status: negative ? .verifiedNotEntitled : .noSignal, ownershipIsPurchased: false)
  }

  /// Each product is read independently so a slow subscription check cannot
  /// delay publishing a verified lifetime or historical refund.
  private static func boundedReceiptRead(onVerifiedRevocation: @escaping (NativeVerifiedAppleRevocation) -> Void) async -> ReceiptRead {
    let once = Once()
    return await withCheckedContinuation { (continuation: CheckedContinuation<ReceiptRead, Never>) in
      Task {
        async let lifetime = classifyReceipt(await Transaction.latest(for: productID),
          onVerifiedRevocation: onVerifiedRevocation)
        async let yearly = classifyReceipt(await Transaction.latest(for: ApplePurchaseCatalog.yearly.productID),
          onVerifiedRevocation: onVerifiedRevocation)
        async let monthly = classifyReceipt(await Transaction.latest(for: ApplePurchaseCatalog.monthly.productID),
          onVerifiedRevocation: onVerifiedRevocation)
        async let historical = classifyReceipt(await Transaction.latest(for: ApplePurchaseCatalog.historicalStillSync.productID),
          onVerifiedRevocation: onVerifiedRevocation)
        let read = await combinedReceipt([lifetime, yearly, monthly, historical])
        once.run { continuation.resume(returning: read) }
      }
      Task {
        try? await Task.sleep(nanoseconds: identityTransitionTimeoutNs)
        once.run {
          continuation.resume(returning: ReceiptRead(status: .noSignal, ownershipIsPurchased: false, conclusive: false))
        }
      }
    }
  }

  /// Refresh the cached receipt snapshot (launch, foreground, post-purchase, post-restore, and the
  /// blocked-write re-read are the call sites). Mirrors into `stillReceiptStatusCache` for the
  /// bridge's synchronous policy provider and returns the fresh status.
  /// The receipt read for the device-proof products alone (the sellable one, ISS-0132): what a V3
  /// purchase and the Still Pro Restore report. It leaves the cached receipt snapshot and the App
  /// Group stamp to `refreshReceiptStatus()`, which still includes the historical product.
  func sellableReceiptRead(for selected: String? = nil, exact: Bool = false,
    onVerifiedRevocation: @escaping (NativeVerifiedAppleRevocation) -> Void = { _ in }) async -> ReceiptRead {
    await Self.bounded(fallback: ReceiptRead(status: .noSignal, ownershipIsPurchased: false, conclusive: false)) {
      var reads: [ReceiptRead] = []
      for product in ApplePurchaseCatalog.deviceProofProducts {
        if let selected {
          let relevant = exact ? product.productID == selected : ApplePurchaseCatalog.alreadyOwns(selected, current: product.productID)
          guard relevant else { continue }
        }
        reads.append(await Self.classifyReceipt(await Transaction.latest(for: product.productID),
          onVerifiedRevocation: onVerifiedRevocation))
      }
      return Self.combinedReceipt(reads)
    }
  }

  @discardableResult
  func refreshReceiptStatus(onVerifiedRevocation: @escaping (NativeVerifiedAppleRevocation) -> Void = { _ in }) async -> ReceiptStatus {
    let read = await Self.boundedReceiptRead(onVerifiedRevocation: onVerifiedRevocation)
    // #611: a changed receipt (a purchase, a refund, an Ask-to-Buy approval) forgets warmed reads.
    if read != lastReceiptRead { forgetWarmedPurchaseChecks() }
    lastReceiptRead = read
    stillReceiptStatusCache.set(read.status)
    return read.status
  }

  /// Verify the SDK identity is genuinely anonymous before an account-free purchase/restore (R15):
  /// a failed prior logOut can leave RevenueCat keyed to a departed account, and a new buyer's
  /// receipt would attach to it. Retries the logOut once; still-not-anonymous maps to the
  /// `.staleIdentity` outcome upstream.
  private func ensureAnonymousIdentity() async -> Bool {
    guard isConfigured, currentAppUserID == nil else { return false }
    if Purchases.shared.isAnonymous { return true }
    invalidatePurchaseWarmup()
    _ = await Self.awaitSettled { done in
      Purchases.shared.logOut { _, error in done(error == nil) }
    }
    invalidatePurchaseWarmup()
    return Purchases.shared.isAnonymous
  }

  enum Outcome: Equatable {
    case purchased
    case cancelled
    case pending // store accepted but entitlement not yet active (e.g. ask-to-buy)
    case unavailable // no offering / product not available right now
    case staleIdentity // signed out but the SDK identity is not verifiably anonymous (R15)
    /// The store refused before any payment (ISS-0138): purchases not allowed on this device or
    /// account, an invalid payment, a product not available, an ineligible person. Nothing was
    /// charged, so the page shows the same "nothing was charged" answer as `unavailable`.
    case refused
    case failed(String)
  }

  /// The store SDK errors that StoreKit raises before a payment exists (ISS-0138). Any of these
  /// without a verified receipt is a refusal that charged nothing, never a purchase to verify.
  /// A store problem, a network error or an unknown error is not here: the receipt decides those.
  private nonisolated static let sdkRefusalCodes: [RevenueCat.ErrorCode] = [
    .purchaseNotAllowedError, .purchaseInvalidError, .productNotAvailableForPurchaseError, .ineligibleError,
  ]

  /// Buy Still Pro — signed in OR signed out (purchase-first, R1). The returned `.purchased`
  /// acknowledges local StoreKit/RevenueCat success; the caller (router) refreshes the receipt and
  /// restamps the App Group so Safari unlocks immediately (R5).
  ///
  /// `historicalCountsAsOwned` is false for the V3 purchase (ISS-0132): only the sellable product
  /// and entitlement then stop the purchase as already owned or count as bought, so a historical
  /// `still_sync` holder's Get Still Pro actually reaches Apple. The 2.x purchase keeps both.
  ///
  /// `prepared` (#611) carries the V3 tap's own receipt read, identity check, package and
  /// pre-charge transaction read, made together in `purchasePro`; they are used instead of making
  /// them again only while the identity they were made under still holds, and anything else
  /// refuses as a changed identity. The offer comparison, the readiness gate and the fresh server
  /// sales check still run here on every path.
  func purchaseStillPro(expectedOffer: ApplePlanOffering? = nil, historicalCountsAsOwned: Bool = true,
    prepared: PreparedPurchase? = nil,
    onNewPurchase: (([String: String]) -> Void)? = nil,
    onVerifiedRevocation: @escaping (NativeVerifiedAppleRevocation) -> Void = { _ in }) async -> Outcome {
    let startingUserID = currentAppUserID
    let selected = expectedOffer?.productId ?? Self.productID
    let subscription = ApplePurchaseCatalog.isSubscription(selected)
    let entitlementActive: (CustomerInfo?) -> Bool = { info in
      if historicalCountsAsOwned { return Self.proEntitlementIsActive(in: info) }
      guard subscription else { return Self.sellableEntitlementIsActive(in: info) }
      let active = info?.entitlements[ApplePurchaseCatalog.subscriptionEntitlementID]
      return active?.isActive == true && active?.productIdentifier == selected
    }
    var timer = prepared?.timer ?? PurchaseStepTimer(startNs: Self.monotonicNs())
    var stop = PurchaseTimingStop.notReady
    defer {
      Self.logTiming(&timer, stop)
      forgetWarmedPurchaseChecks() // every outcome: a warmed read is used at most once
    }
    if let prepared, !ApplePurchasePreparation.reusable(preparedUnder: prepared.identity, current: storeIdentity(),
      historicalCountsAsOwned: historicalCountsAsOwned) {
      stop = .staleIdentity
      Self.purchaseLog.notice("purchase: refused, the store SDK identity changed after the pre-purchase checks")
      return .staleIdentity
    }
    // Receipt pre-flight (R14): a device that provably owns Pro never re-enters the purchase or
    // restore machinery — under default transfer semantics a RevenueCat receipt-post from a fresh
    // identity would move the entitlement OFF the account it is attached to. The whole read is
    // kept: whether it was conclusive decides what an entitled receipt after an SDK failure means.
    let preflightRead: ReceiptRead
    if let prepared {
      preflightRead = prepared.preflightRead
    } else if historicalCountsAsOwned {
      let start = Self.monotonicNs()
      _ = await refreshReceiptStatus(onVerifiedRevocation: onVerifiedRevocation)
      preflightRead = lastReceiptRead
      timer.record(.receipt, fromNs: start, toNs: Self.monotonicNs())
    } else {
      let start = Self.monotonicNs()
      preflightRead = await sellableReceiptRead(for: selected, onVerifiedRevocation: onVerifiedRevocation)
      timer.record(.receipt, fromNs: start, toNs: Self.monotonicNs())
    }
    if preflightRead.status == .entitled { stop = .alreadyOwned; return .purchased }
    // R15 ordering (review finding, 3 independent reviewers): verify the anonymous identity
    // BEFORE trusting CustomerInfo. A failed prior logOut leaves the SDK keyed to a departed
    // account; probing hasStillPro() against it would return a false `.purchased` — success
    // screen, no charge, no receipt, nothing unlocked — and make the staleIdentity retry
    // permanently unreachable. The CustomerInfo short-circuit is trusted only for a signed-in
    // session or a VERIFIED anonymous identity. A prepared purchase verified it in `purchasePro`
    // under the identity checked unchanged above.
    let verifiedAnonymous: Bool
    if prepared != nil {
      verifiedAnonymous = true
    } else {
      let start = Self.monotonicNs()
      verifiedAnonymous = startingUserID == nil ? await ensureAnonymousIdentity() : false
      timer.record(.identity, fromNs: start, toNs: Self.monotonicNs())
    }
    if startingUserID != nil || verifiedAnonymous {
      let start = Self.monotonicNs()
      // The cache accepts only a fresh read under the current identity with no forget since the tap.
      if !subscription, let prepared, let answer = await warmup.answer(prepared.ticket, receiptConclusive: preflightRead.conclusive) {
        timer.record(.storeOwnershipWarm, fromNs: start, toNs: Self.monotonicNs())
        if answer { stop = .alreadyOwned; return .purchased }
      } else {
        let info = isConfigured ? try? await Purchases.shared.customerInfo() : nil
        timer.record(.storeOwnership, fromNs: start, toNs: Self.monotonicNs())
        if entitlementActive(info) || (subscription && (Self.sellableEntitlementIsActive(in: info) ||
          info?.entitlements[ApplePurchaseCatalog.subscriptionEntitlementID]?.isActive == true)) {
          stop = .alreadyOwned
          return .purchased
        }
      }
    }
    let package: Package?
    if let prepared {
      package = prepared.package
    } else {
      let start = Self.monotonicNs()
      package = await stillProPackage(productID: selected)
      timer.record(.offer, fromNs: start, toNs: Self.monotonicNs())
    }
    switch PurchaseDecision.readiness(
      isConfigured: isConfigured,
      startingAppUserID: startingUserID,
      currentAppUserID: currentAppUserID,
      packageAvailable: package != nil,
      identityVerifiedAnonymous: verifiedAnonymous
    ) {
    case .proceed:
      break
    case .unavailable:
      return .unavailable
    case .notConfigured:
      return .failed("not configured")
    case .staleIdentity:
      stop = .staleIdentity
      return .staleIdentity
    case .identityChanged:
      stop = .staleIdentity
      return .failed("identity changed")
    }
    guard let package else { return .unavailable }
    if let expectedOffer, offering(for: package) != expectedOffer { stop = .offerChanged; return .unavailable }
    // Optional provenance reads precede the fresh sales boundary, so their latency cannot
    // lengthen the interval between sales admission and the actual SDK charge. A prepared purchase
    // made this read together with its receipt and offer reads.
    let before: (Bool, String?)
    if onNewPurchase == nil {
      before = (false, nil)
    } else if let prepared {
      before = prepared.before
    } else {
      let start = Self.monotonicNs()
      before = await Self.preChargeTransaction(productID: selected)
      timer.record(.latestTransaction, fromNs: start, toNs: Self.monotonicNs())
    }
    // The new-purchase evidence for analytics attribution, from StoreKit's own verified transaction
    // and the pre-charge read above. `sdkID` is the SDK completion's transaction id; nil for a
    // purchase StoreKit confirmed after the SDK threw (ISS-0136), which takes the rescued rule.
    let newPurchaseEvidence: (String?) async -> [String: String]? = { sdkID in
      guard let latest = await Self.bounded(3_000_000_000, fallback: Optional<StoreKit.VerificationResult<StoreKit.Transaction>>.none, cancelOnTimeout: true, {
          await Transaction.latest(for: selected)
        }),
        case .verified(let transaction) = latest, transaction.productID == selected,
        await transaction.stillState() == .current,
        let identity = Self.verifiedNativeIdentity(transaction, jws: latest.jwsRepresentation) else { return nil }
      let verifiedID = String(transaction.id)
      let purchased = transaction.ownershipType == .purchased, revoked = transaction.revocationDate != nil
      let eligible = sdkID.map {
        AppleNewPurchaseProvenance.eligible(preflightKnown: before.0, preflightID: before.1, sdkID: $0,
          verifiedID: verifiedID, environment: identity.environment, purchased: purchased, revoked: revoked)
      } ?? AppleNewPurchaseProvenance.rescuedEligible(preflightKnown: before.0, preflightID: before.1,
        verifiedID: verifiedID, environment: identity.environment, purchased: purchased, revoked: revoked)
      guard eligible else { return nil }
      return ["productId": transaction.productID, "bundleId": identity.appBundleId, "signedTransaction": latest.jwsRepresentation]
    }
    // The server sales check: always fresh, always last, immediately before the purchase call. It is
    // never answered from an earlier read, and the warm-up never asks it.
    let salesStart = Self.monotonicNs()
    stop = .notForSale
    let outcome = await NativeSalesPurchaseBoundary.perform(policy: freshSalesPolicy(), unavailable: Outcome.unavailable,
                                                     installEnvironment: { await Self.verifiedInstallEnvironment() }) {
      timer.record(.serverSalesCheck, fromNs: salesStart, toNs: Self.monotonicNs())
      // The policy await must not allow a departed identity to receive this new charge.
      guard self.currentAppUserID == startingUserID else { stop = .staleIdentity; return .failed("identity changed") }
      // #611: the handed-over reads were made under `prepared.identity`; the sales check awaited, so
      // check it again here, synchronously, before the purchase call.
      if let prepared, storeIdentity() != prepared.identity { stop = .staleIdentity; return .staleIdentity }
      stop = .purchaseCall
      Self.logTiming(&timer, .purchaseCall)
      do {
        let result = try await Purchases.shared.purchase(package: package)
        if result.userCancelled { return .cancelled }
        if let onNewPurchase, entitlementActive(result.customerInfo),
          let sdkID = result.transaction?.transactionIdentifier,
          let evidence = await newPurchaseEvidence(sdkID) {
          onNewPurchase(evidence)
        }
        return entitlementActive(result.customerInfo) ? .purchased : .pending
      } catch {
        // The async SDK throws its cancel error on a plain cancel (purchases-ios forwards
        // purchaseCancelledError to the completion and the async bridge throws any error), so
        // `userCancelled` above is never seen on that path: a cancel must be read from the error.
        let code = error as? RevenueCat.ErrorCode
        let sdkCancel = code == .purchaseCancelledError, sdkPending = code == .paymentPendingError
        // ISS-0138: a refusal the store made before any payment (not allowed, invalid, not
        // available, ineligible) charged nothing; the page says so instead of asking to verify.
        let sdkRefusal = code.map { Self.sdkRefusalCodes.contains($0) } ?? false
        // ISS-0136: the SDK can also throw after Apple completed the charge (its own receipt post
        // failing is one case). StoreKit is the authority: read the sellable receipt again and let
        // the tested rule decide. Entitled now after a conclusive pre-flight is this charge and
        // carries the same new-purchase evidence; after an inconclusive pre-flight it may be an
        // older purchase, so it goes to the local verification and is never reported as a sale.
        let after = await self.sellableReceiptRead(for: selected, exact: true, onVerifiedRevocation: onVerifiedRevocation)
        let resolved = AppleSDKPurchaseFailure.classify(sdkReportsCancel: sdkCancel, sdkReportsPending: sdkPending,
          sdkReportsRefusal: sdkRefusal, preflightConclusive: preflightRead.conclusive,
          receiptAfterFailure: after.status, afterConclusive: after.conclusive)
        let failure = error as NSError
        Self.purchaseLog.error("purchase: store SDK threw \(failure.domain, privacy: .public) \(failure.code), receipt now \(after.status.rawValue, privacy: .public) (conclusive \(after.conclusive)), pre-flight conclusive \(preflightRead.conclusive), resolved \(String(describing: resolved), privacy: .public)")
        switch resolved {
        case .purchased:
          if let onNewPurchase, let evidence = await newPurchaseEvidence(nil) { onNewPurchase(evidence) }
          return .purchased
        case .pending: return .pending // Ask-to-Buy, or ownership the local verification must prove
        case .cancelled: return .cancelled
        case .refused: return .refused // nothing was charged (ISS-0138)
        case .failed: return .failed(error.localizedDescription)
        }
      }
    }
    // A refusal at the boundary never reached the charge: its check still gets its duration.
    if stop == .notForSale { timer.record(.serverSalesCheck, fromNs: salesStart, toNs: Self.monotonicNs()) }
    return outcome
  }

  /// Apple's verified installation environment for the sandbox pre-charge check. Anything short of a
  /// verified answer within the bound, including an OS before AppTransaction, is `unavailable`.
  private static func verifiedInstallEnvironment() async -> AppleInstallEnvironment {
    guard #available(iOS 16.0, macOS 13.0, *) else { return .unavailable }
    // Request cancellation on timeout; the fallback prevents late answers reaching checkout.
    // StoreKit controls cooperative cancellation and dismissal of its system UI.
    return await bounded(20_000_000_000, fallback: AppleInstallEnvironment.unavailable, cancelOnTimeout: true) {
      guard let result = try? await AppTransaction.shared, case .verified(let transaction) = result else { return .unavailable }
      switch transaction.environment {
      case .sandbox: return .sandbox
      case .xcode: return .xcode
      case .production: return .production
      default: return .unavailable
      }
    }
  }

  private func freshSalesPolicy() -> ProductPolicyRuntime? {
    let info = Bundle.main.infoDictionary ?? [:]
    guard let profile = NativeAccessConfiguration.backendRouteProfile(info: info),
      !NativeAccessConfiguration.trust(info: info).keys.isEmpty,
      NativeAccessConfiguration.sessionVerifier(info: info) != nil,
      let revisions = ProductPolicyRevisionStore.appGroup(),
      let origin = info["StillAccessSupabaseURL"] as? String,
      let build = info["CFBundleShortVersionString"] as? String else { return nil }
    return ProductPolicyRuntime(supabaseURL: origin, environment: profile.environment,
      surface: Self.appSurface, build: build, routeProfile: profile, store: revisions)
  }

  /// Restore purchases (the visible restore affordance, R4) — works signed out. Pre-flights the
  /// receipt (R14): when the device already owns Pro, succeed WITHOUT calling RevenueCat restore,
  /// whose transfer semantics would strip the entitlement from whichever account it is attached
  /// to. Only receipt-negative devices (true recovery) reach RevenueCat.
  func restore(onVerifiedRevocation: @escaping (NativeVerifiedAppleRevocation) -> Void = { _ in }) async -> Bool {
    forgetWarmedPurchaseChecks() // #611: a Restore may change what this identity owns
    defer { forgetWarmedPurchaseChecks() }
    let startingUserID = currentAppUserID
    if await refreshReceiptStatus(onVerifiedRevocation: onVerifiedRevocation) == .entitled { return true }
    // Same R15 ordering as purchaseStillPro(): never trust CustomerInfo on an unverified
    // identity — a stale departed account's Pro would fake a successful restore.
    let verifiedAnonymous = startingUserID == nil ? await ensureAnonymousIdentity() : false
    if startingUserID != nil || verifiedAnonymous {
      if await hasStillPro() { return true }
    }
    guard PurchaseDecision.readiness(
      isConfigured: isConfigured,
      startingAppUserID: startingUserID,
      currentAppUserID: currentAppUserID,
      packageAvailable: true,
      identityVerifiedAnonymous: verifiedAnonymous
    ) == .proceed else { return false }
    let info = try? await Purchases.shared.restorePurchases()
    return Self.proEntitlementIsActive(in: info)
  }

  /// Attach the device receipt to the signed-in Still account (R7 — RevenueCat syncPurchases).
  /// Guarded by the pure eligibility gate: session present, SDK identity EQUAL to it (a timed-out
  /// re-key can leave them divergent — attaching then would transfer the purchase to the wrong
  /// customer, AE13), and the transaction directly purchased (family-shared never transfers the
  /// buyer's entitlement to a family member's account, AE14).
  func attachPurchases(onVerifiedRevocation: @escaping (NativeVerifiedAppleRevocation) -> Void = { _ in }) async -> Bool {
    guard isConfigured else { return false }
    let read = await Self.boundedReceiptRead(onVerifiedRevocation: onVerifiedRevocation)
    guard PurchaseDecision.attachEligible(
      currentAppUserID: currentAppUserID,
      sdkAppUserID: Purchases.shared.appUserID,
      ownershipIsPurchased: read.ownershipIsPurchased,
      receiptEntitled: read.status == .entitled
    ) else { return false }
    let info = try? await Purchases.shared.syncPurchases()
    return Self.proEntitlementIsActive(in: info)
  }
}
