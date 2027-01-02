import Foundation

/// The device-only Apple ownership scan behind the app's benefit read. The app target supplies the
/// StoreKit ports (`Transaction.latest(for:)` per product and `Transaction.currentEntitlements`);
/// this decides what they add up to, so the rule is testable without StoreKit.
///
/// The current-entitlements sequence omits refunds: publish verified history before reading it.
/// Ports return only observations produced by the native StoreKit verification adapter.
///
/// `products` are the products whose purchase on this device counts as Still Pro history
/// (`ApplePurchaseCatalog.deviceProofProducts`). `revocationOnly` products (the historical
/// `still_sync`) are read only so a verified refund of one is still published through
/// `onVerifiedRevocation`; their purchases, refunds and unverified answers never change the
/// answer (ISS-0132). A historical-only device therefore reads as no purchases, so its Still Pro
/// rows are locked like a non-buyer's rather than held at "verify again".
@MainActor
public enum AppleOwnershipScan {
  public static func run(products: [String], revocationOnly: [String] = [],
    latest: (String) async -> NativeAppleOwnershipObservation,
    current: () async -> NativeAppleOwnershipObservation,
    onVerifiedRevocation: (NativeVerifiedAppleRevocation) -> Void) async -> NativeAppleOwnershipObservation {
    var history = false, uncertain = false
    var revocations: [NativeVerifiedAppleRevocation] = []
    func consume(_ observation: NativeAppleOwnershipObservation) {
      switch observation {
      case .unknown: uncertain = true
      case .purchaseHistory: history = true
      case .verifiedRevocations(let verified):
        history = true
        for revocation in verified { revocations.append(revocation); onVerifiedRevocation(revocation) }
      case .noPurchases: break
      }
    }
    for product in products {
      if Task.isCancelled { return revocations.isEmpty ? .unknown : .verifiedRevocations(revocations) }
      consume(await latest(product))
    }
    for product in revocationOnly {
      if Task.isCancelled { break }
      if case .verifiedRevocations(let verified) = await latest(product) {
        for revocation in verified { onVerifiedRevocation(revocation) }
      }
    }
    // Known removal is sufficient. A slow currentEntitlements must never delay its publication.
    if !revocations.isEmpty { return .verifiedRevocations(revocations) }
    if Task.isCancelled { return .unknown }
    consume(await current())
    if !revocations.isEmpty { return .verifiedRevocations(revocations) }
    return uncertain ? .unknown : history ? .purchaseHistory : .noPurchases
  }
}

/// ISS-0132: whether a verified historical purchase asks a signed-out person to sign in instead of
/// offering Get Still Pro. Only a production `still_sync` the person bought themselves, unrevoked:
/// its paid legacy right is restored through the account. A sandbox or Xcode `still_sync` (an App
/// Review account reused from the 1.x reviews, a TestFlight tester) keeps the ordinary offer, so
/// the purchase still reaches Apple and review can always find the in-app purchase.
public enum HistoricalPurchasePrompt {
  public static func applies(to purchase: NativeVerifiedApplePurchase?) -> Bool {
    guard let purchase else { return false }
    return purchase.productId == ApplePurchaseCatalog.historicalStillSync.productID &&
      purchase.environment == "production" && purchase.ownership == .purchased && !purchase.isRevoked
  }
}

/// Classification of a verified transaction. A replacement in the same group can
/// carry a revocation date on the old transaction. Only a real removal fences access.
public enum AppleTransactionState: Equatable, Sendable {
  case current, inactive, revoked, unknown

  public static func classify(productID: String, purchased: Bool, upgraded: Bool, revoked: Bool,
                              expires: Date?, verifiedGraceEnd: Date?, now: Date) -> Self {
    guard ApplePurchaseCatalog.product(forProductID: productID) != nil else { return .inactive }
    if ApplePurchaseCatalog.isSubscription(productID) {
      guard purchased, !upgraded else { return .inactive }
      if revoked { return .revoked }
      guard let expires else { return .unknown }
      return expires > now || (verifiedGraceEnd.map { $0 > now } ?? false) ? .current : .inactive
    }
    guard !upgraded, expires == nil else { return .unknown }
    return revoked ? .revoked : .current
  }
}

/// An Apple backup purchase requires a fresh, eligible account snapshot. The
/// start-trial service rechecks eligibility and consumes the verified transaction once.
public struct AppleBackupTrialPermit: Equatable, Sendable {
  private let accountId: String
  private let sessionId: String
  private let lineage: Int

  public init?(commit: NativeAccountAccessCommit, lineage: Int) {
    guard let facts = commit.offer, facts.apple_backup_trial_enabled, facts.trial == .never,
          facts.subscription == nil, commit.accountStatus == "none", commit.proofIdentities.isEmpty else { return nil }
    self.accountId = commit.accountId
    self.sessionId = commit.sessionId
    self.lineage = lineage
  }

  public func matches(accountId: String?, sessionId: String?, lineage: Int) -> Bool {
    self.accountId == accountId && self.sessionId == sessionId && self.lineage == lineage
  }
}

extension AccountOfferFacts.Subscription {
  /// Display only, from a verified Apple transaction and the signed renewal for
  /// the same product and original purchase. This contains no account or store IDs.
  public static func appleDevice(productID: String, expiration: Date, graceEnd: Date?,
                                 autoRenew: Bool, billingRetry: Bool, now: Date) -> Self? {
    guard ApplePurchaseCatalog.isSubscription(productID) else { return nil }
    if let graceEnd, graceEnd <= expiration { return nil }
    let end = graceEnd ?? expiration
    let ms = (end.timeIntervalSince1970 * 1000).rounded(.down)
    guard end > now, ms.isFinite, ms >= 0, ms <= 9_007_199_254_740_991 else { return nil }
    return Self(store: .apple, term: productID == ApplePurchaseCatalog.monthly.productID ? .monthly : .yearly,
                expires_at: Int(ms), auto_renew: autoRenew, billing_retry: billingRetry || graceEnd != nil)
  }
}
