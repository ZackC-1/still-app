import Foundation

/// One Apple in-app purchase product and the RevenueCat identifiers that unlock it.
public struct ApplePurchaseProduct: Equatable, Sendable {
  public enum Role: String, Equatable, Sendable {
    /// A plan the reviewed offering can present for purchase.
    case currentOffer
    /// A product that is no longer sold but whose past purchases must keep resolving.
    case historical
  }

  /// The App Store Connect product identifier. Apple never lets it be renamed or reused.
  public let productID: String
  /// The RevenueCat entitlement identifier this product unlocks.
  public let entitlementID: String
  public let role: Role
  /// The RevenueCat offering and package that present this product, or nil when the product is
  /// not presented by this app (the historical product keeps its existing dashboard setup).
  public let offeringID: String?
  public let packageID: String?
  /// The frozen purchased package a verified purchase of this product grants, or nil when the
  /// purchase-rights contract decides the grant only after verifying the purchase's history.
  public let grantedPackage: String?

  public var isSellable: Bool { role == .currentOffer }
}

/// Account-only trial transactions never enter the paid or historical product lists.
/// The two durations share one subscription entitlement, separate from lifetime.
public enum ApplePurchaseCatalog {
  public static let stillProV3 = ApplePurchaseProduct(
    productID: "still_pro_v3",
    entitlementID: "still_pro_v3",
    role: .currentOffer,
    offeringID: "still_pro_v3",
    packageID: "$rc_lifetime",
    grantedPackage: "still-pro-v3"
  )

  public static let subscriptionEntitlementID = "still_pro_subscription"
  public static let backupTrialID = "still_pro_trial_30d"
  public static let yearly = ApplePurchaseProduct(productID: "still_pro_yearly",
    entitlementID: subscriptionEntitlementID, role: .currentOffer,
    offeringID: stillProV3.offeringID, packageID: "$rc_annual", grantedPackage: stillProV3.grantedPackage)
  public static let monthly = ApplePurchaseProduct(productID: "still_pro_monthly",
    entitlementID: subscriptionEntitlementID, role: .currentOffer,
    offeringID: stillProV3.offeringID, packageID: "$rc_monthly", grantedPackage: stillProV3.grantedPackage)

  public static let historicalStillSync = ApplePurchaseProduct(
    productID: "still_sync",
    entitlementID: "still_sync",
    role: .historical,
    offeringID: nil,
    packageID: nil,
    grantedPackage: nil
  )

  /// Lifetime first so a subscription can never hide an independent lifetime purchase.
  public static let deviceProofProducts = [stillProV3, yearly, monthly]
  public static let all = deviceProofProducts + [historicalStillSync]

  public static func isSubscription(_ id: String) -> Bool {
    id == monthly.productID || id == yearly.productID
  }

  /// The App Store manages changes within the subscription group. An active subscriber
  /// can still buy lifetime. Lifetime covers every plan.
  public static func alreadyOwns(_ selected: String, current: String) -> Bool {
    current == stillProV3.productID || (isSubscription(current) && isSubscription(selected))
  }

  /// Exact, case-sensitive lookup; an unknown identifier resolves to nothing rather than a guess.
  public static func product(forProductID productID: String) -> ApplePurchaseProduct? {
    all.first { $0.productID == productID }
  }

  /// An entitlement shared by two durations cannot identify a particular product.
  public static func product(forEntitlementID entitlementID: String) -> ApplePurchaseProduct? {
    let matches = all.filter { $0.entitlementID == entitlementID }
    return matches.count == 1 ? matches[0] : nil
  }

  public enum Plan: String, CaseIterable, Sendable {
    case lifetime, yearly, monthly
    public var product: ApplePurchaseProduct {
      switch self {
      case .lifetime: return ApplePurchaseCatalog.stillProV3
      case .yearly: return ApplePurchaseCatalog.yearly
      case .monthly: return ApplePurchaseCatalog.monthly
      }
    }
  }

  /// The adapter supplies a plan only after validating the package type and StoreKit period.
  public static func planOffering(offeringID: String, packageID: String, productID: String,
    plan: Plan, price: String, currencyCode: String) -> ApplePlanOffering? {
    let product = plan.product
    guard offeringID == product.offeringID, packageID == product.packageID,
          productID == product.productID, let grant = product.grantedPackage,
          !price.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          currencyCode.utf8.count == 3,
          currencyCode.utf8.allSatisfy({ (65...90).contains($0) }) else { return nil }
    return ApplePlanOffering(productId: productID, offeringId: offeringID,
      packageId: packageID, package: grant, kind: plan.rawValue,
      price: price, currencyCode: currencyCode)
  }
}

/// Store-localized display metadata, never access proof or an account association.
public struct ApplePlanOffering: Codable, Equatable, Sendable {
  public let productId: String
  public let offeringId: String
  public let packageId: String
  public let package: String
  public let kind: String
  public let price: String
  public let currencyCode: String

  public var payload: [String: String] {
    ["productId": productId, "offeringId": offeringId, "packageId": packageId,
     "package": package, "kind": kind, "price": price, "currencyCode": currencyCode]
  }

  public static func parse(_ raw: Any?) -> ApplePlanOffering? {
    guard let value = raw as? [String: String],
          Set(value.keys) == ["productId", "offeringId", "packageId", "package", "kind", "price", "currencyCode"],
          value["package"] == ApplePurchaseCatalog.stillProV3.grantedPackage,
          let plan = ApplePurchaseCatalog.Plan(rawValue: value["kind"]!) else { return nil }
    return ApplePurchaseCatalog.planOffering(offeringID: value["offeringId"]!,
      packageID: value["packageId"]!, productID: value["productId"]!, plan: plan,
      price: value["price"]!, currencyCode: value["currencyCode"]!)
  }
}

/// `unsettled` (ISS-0134): one bounded native wait ended while StoreKit had not answered (Apple's
/// sheet still up). It is not an outcome: nothing was bought and nothing is there to verify; the
/// caller waits for the same purchase again (`join`), which never starts a second charge.
public enum ApplePurchaseActionOutcome: String, Sendable {
  case purchased, restored, cancelled, pending, unavailable, staleIdentity, nothing, failed, unsettled
}

/// Local store feedback only. Account ownership and scoped benefits need separate verified proof.
public struct ApplePurchaseActionResult: Sendable {
  public let outcome: ApplePurchaseActionOutcome
  public let receipt: ReceiptStatus
  public let productId: String?
  public let newPurchaseEvidence: [String: String]?

  public init(_ outcome: ApplePurchaseActionOutcome, receipt: ReceiptStatus = .noSignal,
    productId: String? = nil, newPurchaseEvidence: [String: String]? = nil) {
    let known = productId.flatMap { ApplePurchaseCatalog.product(forProductID: $0) } != nil
    let sellableEntitled = receipt == .entitled && ApplePurchaseCatalog.deviceProofProducts.contains { $0.productID == productId }
    let validSuccess = receipt == .entitled && known && (outcome != .purchased || sellableEntitled)
    switch outcome {
    case .purchased, .restored: self.outcome = validSuccess ? outcome : .pending
    case .nothing: self.outcome = receipt == .entitled ? .failed : .nothing
    // ISS-0136: a store action that did not conclude while this device holds a verified, unrevoked
    // receipt for the sellable product is a purchase awaiting verification, never "not confirmed".
    // The page then runs the same local verification Restore uses instead of blaming the store.
    case .failed, .staleIdentity: self.outcome = sellableEntitled ? .pending : outcome
    case .cancelled, .pending, .unavailable, .unsettled: self.outcome = outcome
    }
    self.receipt = receipt
    self.productId = known ? productId : nil
    self.newPurchaseEvidence = self.outcome == .purchased && validSuccess ? newPurchaseEvidence : nil
  }

  /// The Still Pro Restore reply (paid tier on) from the read-only App Store check over the
  /// device-proof products and the same products' receipt read. A conclusive `.none` (a successful
  /// App Store sync, then a verified empty list) is reported as `verifiedNotEntitled`: a product
  /// never bought has no transaction, so its receipt read alone is `noSignal`, which the page must
  /// treat as unknown and would show "verify again" for someone who simply never bought. A receipt
  /// that still reads entitled contradicts `.none` and stays as read (the result is then failed).
  public static func proRestore(_ checked: FreePeriodRestoreResult, receipt: ReceiptStatus,
    productId: String?) -> ApplePurchaseActionResult {
    switch checked {
    case .restored: return ApplePurchaseActionResult(.restored, receipt: receipt, productId: productId)
    case .none:
      return ApplePurchaseActionResult(.nothing, receipt: receipt == .entitled ? receipt : .verifiedNotEntitled,
        productId: productId)
    case .failed: return ApplePurchaseActionResult(.failed, receipt: receipt, productId: productId)
    }
  }

  public var payload: [String: Any] {
    var value: [String: Any] = ["outcome": outcome.rawValue, "receipt": receipt.rawValue]
    if let productId { value["productId"] = productId }
    if let newPurchaseEvidence { value["newPurchaseEvidence"] = newPurchaseEvidence }
    return value
  }
}

/// Only the original StoreKit task can allow a direct trip to subscription
/// management. Waiting again for its result must not renew or transfer that permission.
@MainActor
public final class AppleLifetimeManagementHandoff {
  private enum State {
    case idle
    case buying(String?)
    case ready(String?, purchasedAtNs: UInt64)
  }
  private var state = State.idle

  public init() {}

  public func begin(account: String?) { state = .buying(account) }
  public func invalidate() { state = .idle }

  public func finish(_ result: ApplePurchaseActionResult, nowNs: UInt64 = PurchaseClock.nowNs()) {
    guard case .buying(let account) = state else { return }
    guard result.outcome == .purchased, result.productId == ApplePurchaseCatalog.stillProV3.productID else {
      invalidate()
      return
    }
    state = .ready(account, purchasedAtNs: nowNs)
  }

  public func consume(account: String?, nowNs: UInt64 = PurchaseClock.nowNs()) -> Bool {
    guard case .ready(let original, let purchasedAtNs) = state else { return false }
    invalidate()
    return original == account && nowNs >= purchasedAtNs && nowNs - purchasedAtNs <= 120_000_000_000
  }
}

/// Facts only from the actual SDK completion plus locally verified StoreKit reads.
public enum AppleNewPurchaseProvenance {
  public static func eligible(preflightKnown: Bool, preflightID: String?, sdkID: String,
    verifiedID: String, environment: String, purchased: Bool, revoked: Bool) -> Bool {
    preflightKnown && !sdkID.isEmpty && sdkID == verifiedID && preflightID != verifiedID &&
      environment == "production" && purchased && !revoked
  }

  /// ISS-0136: the same facts for a purchase StoreKit confirmed after the SDK threw, where no SDK
  /// completion id exists. The verified transaction must be new against the pre-charge read, which
  /// must itself have succeeded; the production, purchased and unrevoked rules are unchanged.
  public static func rescuedEligible(preflightKnown: Bool, preflightID: String?, verifiedID: String,
    environment: String, purchased: Bool, revoked: Bool) -> Bool {
    preflightKnown && !verifiedID.isEmpty && preflightID != verifiedID &&
      environment == "production" && purchased && !revoked
  }
}
