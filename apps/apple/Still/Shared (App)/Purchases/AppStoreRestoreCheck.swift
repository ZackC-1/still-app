//
//  AppStoreRestoreCheck.swift
//  Shared (App)
//
//  The live StoreKit 2 half of the free-period Restore (FreePeriodRestore.swift in StillKit owns
//  the decision). Read-only by construction: it lists what this Apple Account already owns and asks
//  the App Store to bring that list up to date, and nothing else. It deliberately does not import
//  RevenueCat, so it cannot restore, sync or purchase through RevenueCat, and it holds no StoreKit
//  product, so it cannot start a purchase either. MonetizationConfigTests keeps it that way.
//

import Foundation
import StoreKit
import StillKit

struct AppStoreRestoreCheck: FreePeriodRestoreStore {
  func currentEntitlement(matching productIDs: Set<String>) async -> AppStoreEntitlementRead {
    var sawUnverified = false
    for await result in Transaction.currentEntitlements {
      switch result {
      case .verified(let transaction):
        guard productIDs.contains(transaction.productID) else { continue }
        switch await transaction.stillState() {
        case .current: return .verified
        case .unknown: sawUnverified = true
        case .inactive, .revoked: continue
        }
      case .unverified(let transaction, _):
        if productIDs.contains(transaction.productID) { sawUnverified = true }
      }
    }
    return sawUnverified ? .unverified : .absent
  }

  func syncWithAppStore() async throws {
    try await AppStore.sync()
  }
}

extension StoreKit.Transaction {
  /// Only call with StoreKit-verified transactions. A grace extension must name
  /// this exact renewal and come from signed renewal information for this chain.
  func stillState() async -> AppleTransactionState {
    var grace: Date?
    if ApplePurchaseCatalog.isSubscription(productID), !isUpgraded, revocationDate == nil {
      guard productType == .autoRenewable, subscriptionGroupID != nil else { return .unknown }
      if let status = await subscriptionStatus {
        guard case .verified(let latest) = status.transaction else { return .unknown }
        guard latest.id == id, latest.originalID == originalID, latest.productID == productID,
              !latest.isUpgraded, latest.revocationDate == nil else { return .inactive }
        if status.state == .inGracePeriod {
          guard case .verified(let renewal) = status.renewalInfo,
                renewal.originalTransactionID == originalID else { return .unknown }
          grace = renewal.gracePeriodExpirationDate
        } else if status.state != .subscribed && status.state != .inBillingRetryPeriod { return .inactive }
      }
    }
    return AppleTransactionState.classify(productID: productID, purchased: ownershipType == .purchased,
      upgraded: isUpgraded, revoked: revocationDate != nil, expires: expirationDate,
      verifiedGraceEnd: grace, now: Date())
  }
}
