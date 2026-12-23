import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../../../../..");
/** Compile the maintained native executor body with synthetic SDK/policy ports. Real policy
 * grammar/route/freshness is exercised in StillKit; this checks the actual final-charge ordering. */
it.runIf(process.platform === "darwin")("native executor holds unknown/off sales, never double-charges an owned receipt, and fences identity during policy (ISS-0132: a V3 purchase ignores the historical product)", () => {
  const source = readFileSync(join(root, "apps/apple/Still/Shared (App)/Purchases/PurchaseManager.swift"), "utf8");
  const start = source.indexOf("  func purchaseStillPro(");
  expect(start).toBeGreaterThan(-1);
  const opening = source.indexOf("async -> Outcome {", start) + "async -> Outcome ".length;
  let depth = 1, end = opening + 1;
  for (; depth > 0 && end < source.length; end++) {
    if (source[end] === "{") depth++;
    if (source[end] === "}") depth--;
  }
  const method = source.slice(start, end);
  const decision = readFileSync(join(root, "apps/apple/StillKit/Sources/StillKit/PurchaseDecision.swift"), "utf8");
  const boundary = readFileSync(join(root, "apps/apple/StillKit/Sources/StillKit/NativeSalesPurchaseBoundary.swift"), "utf8");
  const catalog = readFileSync(join(root, "apps/apple/StillKit/Sources/StillKit/ApplePurchaseCatalog.swift"), "utf8");
  const warmupRules = readFileSync(join(root, "apps/apple/StillKit/Sources/StillKit/ApplePurchaseWarmup.swift"), "utf8");
  const warmupCache = readFileSync(join(root, "apps/apple/StillKit/Sources/StillKit/ApplePurchaseWarmupCache.swift"), "utf8");
  const harness = `import Foundation
import os
struct NativeVerifiedAppleRevocation {}
struct Package { let product: String }
public enum ReceiptStatus: String, Sendable { case entitled, verifiedNotEntitled, noSignal }
public enum FreePeriodRestoreResult { case restored, none, failed }
// Synthetic StoreKit ports never contact a store. The real catalog/provenance rule is compiled below.
enum StoreKit {
  struct Transaction {
    enum Ownership { case purchased }
    enum State { case current }
    func stillState() async -> State { .current }
    let id: UInt64
    let productID: String
    let ownershipType = Ownership.purchased
    let revocationDate: Date? = nil
    static func latest(for product: String) async -> VerificationResult<Transaction>? { nil }
  }
  enum VerificationResult<T> {
    case verified(T), unverified
    var jwsRepresentation: String { "synthetic-jws" }
  }
}
typealias Transaction = StoreKit.Transaction
struct NativeIdentity { let environment = "production"; let appBundleId = "com.chartash.still" }
${catalog}
func fixtureOffer(_ plan: ApplePurchaseCatalog.Plan = .lifetime) -> ApplePlanOffering {
  ApplePurchaseCatalog.planOffering(offeringID: "still_pro_v3", packageID: plan.product.packageID!,
    productID: plan.product.productID, plan: plan, price: "$9.99", currencyCode: "USD")!
}
struct CustomerInfo {
  struct Entitlement { let isActive = true; let productIdentifier: String }
  let entitlements: [String: Entitlement]
  init(owned: String? = nil) {
    if let owned, let product = ApplePurchaseCatalog.product(forProductID: owned) {
      entitlements = [product.entitlementID: Entitlement(productIdentifier: owned)]
    } else { entitlements = [:] }
  }
}
enum RevenueCat { enum ErrorCode: Error {
  case paymentPendingError, purchaseCancelledError
  // The pre-payment refusals the app reads (ISS-0138); the harness only needs them to compile.
  case purchaseNotAllowedError, purchaseInvalidError, productNotAvailableForPurchaseError, ineligibleError
} }
public final class ProductPolicyRuntime {
  enum Namespace { case sales }
  struct Verdict { let allowed: Bool }
  let enabled: Bool
  var requiresSandboxInstallation = false
  var questions = 0
  var onCheck: (() -> Void)?
  init(_ enabled: Bool) { self.enabled = enabled }
  func freshCheck(_ namespace: Namespace) async -> Verdict {
    questions += 1; onCheck?(); return Verdict(allowed: enabled)
  }
}
final class Purchases {
  static let shared = Purchases()
  var charges = 0
  var lastProduct: String?
  var current = CustomerInfo()
  struct SDKTransaction { let transactionIdentifier: String }
  struct Reply { let userCancelled = false; let customerInfo: CustomerInfo; let transaction: SDKTransaction? = nil }
  func purchase(package: Package) async throws -> Reply {
    charges += 1
    lastProduct = package.product
    return Reply(customerInfo: CustomerInfo(owned: package.product))
  }
  func customerInfo() async throws -> CustomerInfo { current }
}
${decision}
${boundary}
${warmupRules}
${warmupCache}
@MainActor final class Executor {
  enum Outcome: Equatable { case purchased, cancelled, pending, unavailable, staleIdentity, refused, failed(String) }
  static let sdkRefusalCodes: [RevenueCat.ErrorCode] = [
    .purchaseNotAllowedError, .purchaseInvalidError, .productNotAvailableForPurchaseError, .ineligibleError,
  ]
  var currentAppUserID: String?
  let isConfigured = true
  static let productID = ApplePurchaseCatalog.stillProV3.productID
  var receiptOwned = false
  var subscriptionOwned = false
  var changeOffer = false
  /// ISS-0132: the device holds only the historical still_sync purchase.
  var historicalOwned = false
  var policy: ProductPolicyRuntime?
  struct ReceiptRead { let status: ReceiptStatus; var conclusive = true }
  struct PreparedPurchase {
    let identity: StoreIdentityObservation
    let preflightRead: ReceiptRead
    let package: Package
    let before: (Bool, String?)
    let ticket: WarmupTicket
    let timer: PurchaseStepTimer
  }
  lazy var warmup = ApplePurchaseWarmupCache(readIdentity: { nil }, readOwnership: { nil }, clock: PurchaseClock.nowNs)
  func storeIdentity() -> StoreIdentityObservation? { warmup.identity() }
  func forgetWarmedPurchaseChecks() { warmup.forget() }
  static func monotonicNs() -> UInt64 { PurchaseClock.nowNs() }
  static func logTiming(_ timer: inout PurchaseStepTimer, _ stop: PurchaseTimingStop) {}
  static func preChargeTransaction(productID: String) async -> (Bool, String?) { (true, nil) }
  var lastReceiptRead = ReceiptRead(status: .noSignal)
  func refreshReceiptStatus(onVerifiedRevocation: (NativeVerifiedAppleRevocation) -> Void) async -> ReceiptStatus {
    lastReceiptRead = ReceiptRead(status: receiptOwned || historicalOwned ? .entitled : .noSignal)
    return lastReceiptRead.status
  }
  func sellableReceiptRead(for selected: String, exact: Bool = false,
    onVerifiedRevocation: (NativeVerifiedAppleRevocation) -> Void) async -> ReceiptRead {
    let held = receiptOwned ? Self.productID : subscriptionOwned ? ApplePurchaseCatalog.yearly.productID : nil
    let owned = held.map { exact ? selected == $0 : ApplePurchaseCatalog.alreadyOwns(selected, current: $0) } ?? false
    return ReceiptRead(status: owned ? .entitled : .noSignal)
  }
  func ensureAnonymousIdentity() async -> Bool { true }
  func hasStillPro() async -> Bool { false }
  func stillProPackage(productID: String) async -> Package? {
    let replacement = productID == Self.productID ? ApplePurchaseCatalog.yearly.productID : Self.productID
    return Package(product: changeOffer ? replacement : productID)
  }
  func offering(for package: Package) -> ApplePlanOffering? {
    ApplePurchaseCatalog.Plan.allCases.first { $0.product.productID == package.product }.map(fixtureOffer)
  }
  static func proEntitlementIsActive(in value: CustomerInfo?) -> Bool {
    value?.entitlements.values.contains { $0.isActive } == true
  }
  static func sellableEntitlementIsActive(in value: CustomerInfo?) -> Bool {
    value?.entitlements[ApplePurchaseCatalog.stillProV3.entitlementID]?.isActive == true
  }
  static func bounded<T>(_ deadline: UInt64, fallback: T, cancelOnTimeout: Bool,
    _ operation: @escaping @MainActor () async -> T) async -> T { await operation() }
  static func verifiedNativeIdentity(_ transaction: Transaction, jws: String) -> NativeIdentity? { NativeIdentity() }
  func freshSalesPolicy() -> ProductPolicyRuntime? { policy }
  static var installEnvironment = AppleInstallEnvironment.unavailable
  static func verifiedInstallEnvironment() async -> AppleInstallEnvironment { installEnvironment }
  // The app's privacy-safe purchase log (ISS-0136); the harness only needs it to compile.
  static var purchaseLog: Logger { Logger(subsystem: "still-harness", category: "purchase") }
${method}
}
@main struct Run {
  @MainActor static func main() async {
    for state in ["unknown", "off", "on", "owned", "identity", "sandbox-installed", "sandbox-app-store-install",
                  "owned-v3", "historical-v3", "historical-legacy"] {
      let executor = Executor()
      let sandbox = state.hasPrefix("sandbox")
      let charges = state == "on" || state == "identity" || sandbox || state.hasSuffix("-v3") || state.hasSuffix("-legacy")
      if state != "unknown" { executor.policy = ProductPolicyRuntime(charges) }
      // A sandbox build charges only inside Apple's verified sandbox, never as an App Store install.
      executor.policy?.requiresSandboxInstallation = sandbox
      Executor.installEnvironment = state == "sandbox-installed" ? .sandbox : state == "sandbox-app-store-install" ? .production : .unavailable
      executor.receiptOwned = state.hasPrefix("owned")
      executor.historicalOwned = state.hasPrefix("historical")
      if state == "identity" { executor.policy?.onCheck = { executor.currentAppUserID = "replacement" } }
      Purchases.shared.charges = 0
      var newPurchases = 0
      let result = await executor.purchaseStillPro(expectedOffer: fixtureOffer(), historicalCountsAsOwned: !state.hasSuffix("-v3"),
        onNewPurchase: { _ in newPurchases += 1 })
      guard newPurchases == 0 else { fatalError("missing verified transaction manufactured analytics: " + state) }
      // A V3 purchase by a historical-only holder reaches Apple (ISS-0132); the 2.x purchase and a
      // still_pro_v3 owner never charge again.
      let expected = state == "on" || state == "sandbox-installed" || state == "historical-v3" ? 1 : 0
      guard Purchases.shared.charges == expected else { fatalError("charge escaped sales/receipt/session gate: " + state) }
      if state == "unknown" || state == "off" || state == "sandbox-app-store-install" { guard result == .unavailable else { fatalError("unknown/off/production-install result: " + state) } }
      if state.hasPrefix("owned") || state == "historical-legacy" { guard executor.policy?.questions == 0 else { fatalError("owned receipt consulted sales: " + state) } }
    }
    for plan in ApplePurchaseCatalog.Plan.allCases {
      for state in ["on", "unknown", "off", "receipt-lifetime", "receipt-yearly", "rc-lifetime", "rc-yearly",
                    "changed-offer", "identity", "sandbox-production"] {
        let executor = Executor()
        let store = Purchases.shared
        store.charges = 0
        store.lastProduct = nil
        store.current = CustomerInfo(owned: state == "rc-yearly" ? ApplePurchaseCatalog.yearly.productID :
          state == "rc-lifetime" ? ApplePurchaseCatalog.stillProV3.productID : nil)
        executor.receiptOwned = state == "receipt-lifetime"
        executor.subscriptionOwned = state == "receipt-yearly"
        executor.changeOffer = state == "changed-offer"
        if state != "unknown" { executor.policy = ProductPolicyRuntime(state != "off") }
        if state == "identity" { executor.policy?.onCheck = { executor.currentAppUserID = "changed" } }
        executor.policy?.requiresSandboxInstallation = state == "sandbox-production"
        Executor.installEnvironment = .production
        let result = await executor.purchaseStillPro(expectedOffer: fixtureOffer(plan), historicalCountsAsOwned: false,
          onNewPurchase: { _ in fatalError("unverified analytics") })
        let upgrade = plan == .lifetime && (state == "rc-yearly" || state == "receipt-yearly")
        let shouldCharge = state == "on" || upgrade
        guard store.charges == (shouldCharge ? 1 : 0),
              store.lastProduct == (shouldCharge ? plan.product.productID : nil) else {
          fatalError("wrong plan, stale offer or duplicate charge: " + plan.rawValue + "/" + state)
        }
        if shouldCharge {
          guard result == .purchased, executor.policy?.questions == 1 else { fatalError("missing sales check") }
        }
        if state == "unknown" || state == "off" || state == "sandbox-production" || executor.changeOffer {
          guard result == .unavailable else { fatalError("closed sales gate") }
        }
      }
    }
    print("native-executor-sales-PASS")
  }
}
`;
  const dir = mkdtempSync(join(tmpdir(), "still-native-sales-executor-"));
  try {
    const file = join(dir, "main.swift"), binary = join(dir, "proof");
    writeFileSync(file, harness);
    execFileSync("swiftc", ["-parse-as-library", "-swift-version", "5", file, "-o", binary], { encoding: "utf8", timeout: 90_000 });
    expect(execFileSync(binary, [], { encoding: "utf8", timeout: 10_000 }).trim()).toBe("native-executor-sales-PASS");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 100_000);
