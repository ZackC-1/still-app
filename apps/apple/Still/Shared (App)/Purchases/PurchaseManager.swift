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

  /// The SELLABLE product + its RevenueCat entitlement id, read from the single
  /// `ApplePurchaseCatalog` (which `Still.storekit` mirrors). The user-facing name is "Still Pro".
  /// Only `stillProV3` may be offered, purchased, or priced: the historical product below is
  /// restorable, never sold (U16-W2).
  static let productID = ApplePurchaseCatalog.stillProV3.productID
  static let entitlementID = ApplePurchaseCatalog.stillProV3.entitlementID

  /// Every product id a past purchase can be restored from: the sellable product plus the
  /// historical 2.x product (whose ASC id is immutable). `Transaction.latest(for:)` takes a
  /// single id, so the receipt read checks each of these — one sellable id cannot also cover
  /// past buyers.
  static let restorableProductIDs: Set<String> = [
    ApplePurchaseCatalog.stillProV3.productID,
    ApplePurchaseCatalog.historicalStillSync.productID,
  ]

  /// Every RevenueCat entitlement id that unlocks Still Pro: the sellable one plus the
  /// historical one. CustomerInfo checks accept either, so historical buyers keep Pro while
  /// every new purchase grants the sellable entitlement only.
  static let restorableEntitlementIDs: [String] = [
    ApplePurchaseCatalog.stillProV3.entitlementID,
    ApplePurchaseCatalog.historicalStillSync.entitlementID,
  ]

  private(set) var isConfigured = false

  /// The Supabase UUID RevenueCat is currently keyed to (KTD5), or nil when signed out / anonymous.
  /// Account-bound calls (attach) reject when this is nil; the account-free purchase lane instead
  /// requires a VERIFIED anonymous SDK identity (R15) so a stale identity can't absorb a receipt.
  private(set) var currentAppUserID: String?

  /// Last bounded receipt read (also mirrored into `stillReceiptStatusCache` for the bridge).
  private(set) var lastReceiptRead = ReceiptRead(status: .noSignal, ownershipIsPurchased: false)
  /// Held until StoreKit itself settles, even if the web reply reaches its deadline first.
  private var modernPurchaseInFlight: Task<ApplePurchaseActionResult, Never>?
  /// A V3 purchase that settled after the page's bounded wait had ended (ISS-0134), kept for that
  /// page's next `join`. Only the next purchase start replaces it: a join reads it without clearing
  /// it, so a reply the bridge refuses after the claim cannot lose a settled purchase.
  private var unclaimedPurchaseResult: ApplePurchaseActionResult?
  /// How long one page wait for a V3 purchase may hold the bridge before it answers `unsettled` and
  /// the page waits again (ISS-0134). Apple's sheet can stay up far longer than this; the purchase
  /// task itself keeps running until StoreKit settles.
  private nonisolated static let purchaseWaitNs: UInt64 = 120_000_000_000

  /// #611: moves on every identity change this file makes (`invalidatePurchaseWarmup`), so a read
  /// made before one is never reused after it (`StoreIdentityObservation`).
  private var identityGeneration: UInt64 = 0
  /// The latest warmed "already has Still Pro" read, and the one in flight with the identity it
  /// started under. Read-only state: filled by `warmPurchaseChecks`, used once by a purchase.
  private var warmedOwnership: WarmedOwnershipRead?
  private var ownershipWarmup: Task<WarmedOwnershipRead, Never>?
  private var ownershipWarmupIdentity: StoreIdentityObservation?
  /// Moves whenever the warmed reads are forgotten, so a read in flight then is not kept.
  private var warmupEpoch: UInt64 = 0

  /// The tap's own reads, handed to `purchaseStillPro` so it does not make them again (#611). Used
  /// there only while `identity` still holds (`ApplePurchasePreparation.reusable`).
  struct PreparedPurchase {
    let identity: StoreIdentityObservation
    let preflightRead: ReceiptRead
    let package: Package
    /// The latest sellable transaction before this charge, for new-purchase attribution.
    let before: (Bool, String?)
    let ownership: Task<WarmedOwnershipRead, Never>?
    /// `warmupEpoch` when the tap began: a clear since then (Restore, receipt change, background)
    /// voids the warmed read, even one the task above still returns.
    let warmupEpoch: UInt64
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

  /// Monotonic nanoseconds for the purchase timing and the warm-up's age.
  /// Keeps counting while the device sleeps (`PurchaseClock`), so a warmed read's age is never
  /// understated across a sleep.
  private nonisolated static func monotonicNs() -> UInt64 { PurchaseClock.nowNs() }

  /// The store identity as it is now, read without changing it; nil before configuration.
  private func storeIdentity() -> StoreIdentityObservation? {
    guard isConfigured else { return nil }
    return StoreIdentityObservation(generation: identityGeneration, signedInAppUserID: currentAppUserID,
      storeAppUserID: Purchases.shared.appUserID, storeIsAnonymous: Purchases.shared.isAnonymous)
  }

  /// Forget every warmed read: called on every identity change this file makes, before and after.
  private func invalidatePurchaseWarmup() {
    identityGeneration &+= 1
    forgetWarmedPurchaseChecks()
  }

  /// Forget the warmed read and any in flight (whose answer is then not kept): on leaving the
  /// foreground, a Restore, every purchase outcome, a receipt change, and every identity change.
  func forgetWarmedPurchaseChecks() {
    warmupEpoch &+= 1
    warmedOwnership = nil
    ownershipWarmup = nil
    ownershipWarmupIdentity = nil
  }

  /// #611: start the "already has Still Pro" read early, when the Still Pro screen asks for the offer
  /// (and again at the tap, which asks for it too), so the tap finds it ready. READ-ONLY: it reads the
  /// identity's anonymous flag and the store SDK's customer record, and only on an identity that is
  /// already account-free and anonymous. It never logs out, re-keys or repairs an identity; only a
  /// deliberate purchase may (`ensureAnonymousIdentity`). Returns the read in flight, a new one, or
  /// nil when a fresh warmed read already exists or the identity may not be warmed.
  @discardableResult
  func warmPurchaseChecks() -> Task<WarmedOwnershipRead, Never>? {
    guard let identity = storeIdentity(), ApplePurchaseWarmup.mayWarm(identity) else { return nil }
    if let ownershipWarmup, ownershipWarmupIdentity == identity { return ownershipWarmup }
    let startedAt = Self.monotonicNs()
    if ApplePurchaseWarmup.reusable(warmedOwnership, at: identity, nowNs: startedAt) { return nil }
    let epoch = warmupEpoch
    let task = Task { @MainActor () -> WarmedOwnershipRead in
      let info = try? await Purchases.shared.customerInfo()
      let read = WarmedOwnershipRead(identity: identity, startedAtNs: startedAt,
        sellableEntitled: info.map { Self.sellableEntitlementIsActive(in: $0) })
      // An identity change meanwhile discards it: it is kept only under the identity it was read on.
      if self.storeIdentity() == identity, self.warmupEpoch == epoch { self.warmedOwnership = read }
      if self.warmupEpoch == epoch, self.ownershipWarmupIdentity == identity {
        self.ownershipWarmup = nil
        self.ownershipWarmupIdentity = nil
      }
      return read
    }
    ownershipWarmup = task
    ownershipWarmupIdentity = identity
    return task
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
  private static func preChargeTransaction() async -> (Bool, String?) {
    await bounded(3_000_000_000, fallback: (false, Optional<String>.none), cancelOnTimeout: true) {
      guard let latest = await Transaction.latest(for: ApplePurchaseCatalog.stillProV3.productID) else { return (true, nil) }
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

  /// Whether RevenueCat reports the sellable entitlement alone. A V3 purchase's checks use this:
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

  /// The current offering's package for the SELLABLE product, or nil. Deliberately NO fallback
  /// to "the first package": if the offering is misconfigured, an arbitrary package could
  /// charge the user for the wrong product. An offering holding only the historical product
  /// resolves to nil here, which flows to the `.unavailable` outcome — never a purchase.
  private func stillProPackage() async -> Package? {
    guard isConfigured else { return nil }
    let offerings = await Self.bounded(fallback: Optional<Offerings>.none) {
      try? await Purchases.shared.offerings()
    }
    guard let offeringID = ApplePurchaseCatalog.stillProV3.offeringID,
          let offering = offerings?.all[offeringID], offering.identifier == offeringID else { return nil }
    let matches = offering.availablePackages.filter { self.offering(for: $0) != nil }
    return matches.count == 1 ? matches[0] : nil
  }

  private func offering(for package: Package) -> AppleLifetimeOffering? {
    guard package.storeProduct.price > 0, let currency = package.storeProduct.currencyCode else { return nil }
    return ApplePurchaseCatalog.lifetimeOffering(offeringID: package.offeringIdentifier,
      packageID: package.identifier, productID: package.storeProduct.productIdentifier,
      isLifetime: package.packageType == .lifetime,
      isNonConsumable: package.storeProduct.productType == .nonConsumable,
      price: package.storeProduct.localizedPriceString, currencyCode: currency)
  }

  func lifetimeOffering() async -> AppleLifetimeOffering? {
    guard let package = await stillProPackage() else { return nil }
    return offering(for: package)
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

  /// Device evidence is the sellable product only (ISS-0132): the server refuses `still_sync` as
  /// device evidence, so offering it would only fail the verification.
  private func appleEvidence(allowFamilyShared: Bool, onVerifiedRevocation: @escaping (NativeVerifiedAppleRevocation) -> Void) async -> [String: String]? {
    await Self.bounded(fallback: Optional<[String: String]>.none) {
      for product in ApplePurchaseCatalog.deviceProofProducts {
        guard let result = await Transaction.latest(for: product.productID), case .verified(let transaction) = result else { continue }
        if let revocation = Self.verifiedNativeRevocation(transaction, jws: result.jwsRepresentation) {
          onVerifiedRevocation(revocation); continue
        }
        guard transaction.productID == product.productID, transaction.revocationDate == nil,
          transaction.expirationDate.map({ $0 > Date() }) ?? true,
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
          return .purchaseHistory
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
          case .verified(let transaction): if counts(transaction.productID) { history = true }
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
      transaction.ownershipType == .purchased || transaction.ownershipType == .familyShared else { return nil }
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

  private static func verifiedNativeRevocation(_ transaction: Transaction, jws: String) -> NativeVerifiedAppleRevocation? {
    guard let date = transaction.revocationDate,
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
      guard transaction.productID == productId, transaction.revocationDate == nil,
        transaction.expirationDate.map({ $0 > Date() }) ?? true else { return nil }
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
        guard transaction.productID == product.productID, transaction.revocationDate == nil,
          transaction.expirationDate.map({ $0 > Date() }) ?? true,
          let identity = Self.verifiedNativeIdentity(transaction, jws: result.jwsRepresentation),
          identity.ownership == .purchased else { continue }
        identities.append(identity)
      }
      return identities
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
  func purchasePro(offer: AppleLifetimeOffering, join: Bool = false,
    onVerifiedRevocation: @escaping (NativeVerifiedAppleRevocation) -> Void = { _ in }) async -> ApplePurchaseActionResult {
    if let modernPurchaseInFlight {
      return await Self.bounded(Self.purchaseWaitNs, fallback: ApplePurchaseActionResult(.unsettled)) {
        await modernPurchaseInFlight.value
      }
    }
    if join {
      // Nothing in flight: the purchase settled between the page's last answer and this join, or
      // nothing was started this launch. The settled result stays until the next purchase starts:
      // a delivery the bridge then refuses (the revocation fence) must not drop it, and a page that
      // asks again after such a refusal must find it. With none, the join bought nothing.
      let settled = unclaimedPurchaseResult ?? ApplePurchaseActionResult(.cancelled)
      Self.purchaseLog.notice("purchase: join found nothing in flight, answering \(settled.outcome.rawValue, privacy: .public)")
      return settled
    }
    unclaimedPurchaseResult = nil
    let task = Task { @MainActor in
      var timer = PurchaseStepTimer(startNs: Self.monotonicNs())
      let warmupEpoch = self.warmupEpoch
      // #611: the "already has Still Pro" read starts now too, unless the Still Pro screen's warm-up
      // already holds a fresh one. Read-only; it never repairs the identity.
      let ownership = self.warmPurchaseChecks()
      // #611: the three independent reads run together and every one is awaited before any
      // decision: the receipt (only the sellable product means this device already owns Still Pro,
      // ISS-0132, so a historical purchase never turns Get Still Pro into a Restore the server then
      // refuses), the offer re-read against what the screen showed, and the latest transaction
      // before this charge (new-purchase attribution, bounded at 3 s).
      async let ownedRead = Self.timed { await self.sellableReceiptRead(onVerifiedRevocation: onVerifiedRevocation) }
      async let packageRead = Self.timed { await self.stillProPackage() }
      async let beforeRead = Self.timed { await Self.preChargeTransaction() }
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
        before: before, ownership: ownership, warmupEpoch: warmupEpoch, timer: timer)
      var newPurchaseEvidence: [String: String]?
      let outcome = await self.purchaseStillPro(expectedOffer: offer, historicalCountsAsOwned: false, prepared: prepared,
        onNewPurchase: { newPurchaseEvidence = $0 }, onVerifiedRevocation: onVerifiedRevocation)
      let status = await self.refreshReceiptStatus(onVerifiedRevocation: onVerifiedRevocation)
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
      let result = ApplePurchaseActionResult(mapped, receipt: status, productId: self.lastReceiptRead.productID, newPurchaseEvidence: newPurchaseEvidence)
      Self.purchaseLog.notice("purchase: store outcome \(mapped.rawValue, privacy: .public), receipt \(status.rawValue, privacy: .public), reply \(result.outcome.rawValue, privacy: .public)")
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
    onVerifiedRevocation: (NativeVerifiedAppleRevocation) -> Void) -> ReceiptRead {
    switch latest {
    case .some(.verified(let transaction)):
      if let latest, let revocation = verifiedNativeRevocation(transaction, jws: latest.jwsRepresentation) {
        onVerifiedRevocation(revocation)
      }
      return ReceiptRead(
        status: transaction.revocationDate == nil ? .entitled : .verifiedNotEntitled,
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
    if reads.contains(where: { $0.status == .verifiedNotEntitled }) {
      return ReceiptRead(status: .verifiedNotEntitled, ownershipIsPurchased: false)
    }
    return ReceiptRead(status: .noSignal, ownershipIsPurchased: false, conclusive: reads.allSatisfy(\.conclusive))
  }

  /// One bounded receipt read across every restorable product — the sellable one plus the
  /// historical one. `Transaction.latest(for:)` takes a single id, so one call cannot cover
  /// past buyers and new buyers at once; both reads share this call's deadline.
  private static func boundedReceiptRead(onVerifiedRevocation: @escaping (NativeVerifiedAppleRevocation) -> Void) async -> ReceiptRead {
    let once = Once()
    return await withCheckedContinuation { (continuation: CheckedContinuation<ReceiptRead, Never>) in
      Task {
        // Each completed verified result commits its removal immediately, before its peer settles.
        async let sellable = Self.classifyReceipt(await Transaction.latest(for: Self.productID),
          onVerifiedRevocation: onVerifiedRevocation)
        async let historical = Self.classifyReceipt(await Transaction.latest(for: ApplePurchaseCatalog.historicalStillSync.productID),
          onVerifiedRevocation: onVerifiedRevocation)
        let read = await Self.combinedReceipt([sellable, historical])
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
  func sellableReceiptRead(onVerifiedRevocation: @escaping (NativeVerifiedAppleRevocation) -> Void = { _ in }) async -> ReceiptRead {
    await Self.bounded(fallback: ReceiptRead(status: .noSignal, ownershipIsPurchased: false, conclusive: false)) {
      var reads: [ReceiptRead] = []
      for product in ApplePurchaseCatalog.deviceProofProducts {
        reads.append(Self.classifyReceipt(await Transaction.latest(for: product.productID),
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
  func purchaseStillPro(expectedOffer: AppleLifetimeOffering? = nil, historicalCountsAsOwned: Bool = true,
    prepared: PreparedPurchase? = nil,
    onNewPurchase: (([String: String]) -> Void)? = nil,
    onVerifiedRevocation: @escaping (NativeVerifiedAppleRevocation) -> Void = { _ in }) async -> Outcome {
    let startingUserID = currentAppUserID
    let entitlementActive: (CustomerInfo?) -> Bool = historicalCountsAsOwned
      ? Self.proEntitlementIsActive(in:) : Self.sellableEntitlementIsActive(in:)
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
      preflightRead = await sellableReceiptRead(onVerifiedRevocation: onVerifiedRevocation)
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
      // Already unlocked on this identity; never double-charge. A prepared purchase may use the
      // warmed read only if it is fresh and was read under exactly the current identity.
      let start = Self.monotonicNs()
      var warmed: WarmedOwnershipRead?
      if let prepared {
        warmed = await prepared.ownership?.value ?? warmedOwnership
        // Cleared since the tap began: the warmed read no longer counts; read it fresh below.
        if warmupEpoch != prepared.warmupEpoch { warmed = nil }
      }
      // A warmed "not owned" counts only after a conclusive receipt read (`ApplePurchaseWarmup.answer`).
      if prepared != nil, let answer = ApplePurchaseWarmup.answer(warmed, at: storeIdentity(), nowNs: Self.monotonicNs(),
        receiptConclusive: preflightRead.conclusive) {
        timer.record(.storeOwnershipWarm, fromNs: start, toNs: Self.monotonicNs())
        warmedOwnership = nil // used once
        if answer { stop = .alreadyOwned; return .purchased }
      } else {
        let info = isConfigured ? try? await Purchases.shared.customerInfo() : nil
        timer.record(.storeOwnership, fromNs: start, toNs: Self.monotonicNs())
        if entitlementActive(info) { stop = .alreadyOwned; return .purchased }
      }
    }
    let package: Package?
    if let prepared {
      package = prepared.package
    } else {
      let start = Self.monotonicNs()
      package = await stillProPackage()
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
      before = await Self.preChargeTransaction()
      timer.record(.latestTransaction, fromNs: start, toNs: Self.monotonicNs())
    }
    // The new-purchase evidence for analytics attribution, from StoreKit's own verified transaction
    // and the pre-charge read above. `sdkID` is the SDK completion's transaction id; nil for a
    // purchase StoreKit confirmed after the SDK threw (ISS-0136), which takes the rescued rule.
    let newPurchaseEvidence: (String?) async -> [String: String]? = { sdkID in
      guard let latest = await Self.bounded(3_000_000_000, fallback: Optional<StoreKit.VerificationResult<StoreKit.Transaction>>.none, cancelOnTimeout: true, {
          await Transaction.latest(for: ApplePurchaseCatalog.stillProV3.productID)
        }),
        case .verified(let transaction) = latest,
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
        let after = await self.sellableReceiptRead(onVerifiedRevocation: onVerifiedRevocation)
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
      surface: RatingPrompt.appSurface, build: build, routeProfile: profile, store: revisions)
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
