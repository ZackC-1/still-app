import XCTest
@testable import StillKit

/// ISS-0134 and ISS-0136: the app target's purchase wiring, read from source (StoreKit and the store
/// SDK cannot run under `swift test`). The rules themselves are tested in AppleLifetimeOfferingTests
/// and PurchaseDecisionTests; this pins that the app actually routes through them.
final class PurchaseConfirmationWiringTests: XCTestCase {
  private var appSource: URL {
    URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Still/Shared (App)")
  }
  private func source(_ file: String) throws -> String {
    try String(contentsOf: appSource.appendingPathComponent(file), encoding: .utf8)
  }
  /// Text from `start` up to the first `end` after it.
  private func slice(_ source: String, from start: String, to end: String) throws -> String {
    let open = try XCTUnwrap(source.range(of: start), "cannot find \(start)")
    let close = source.range(of: end, range: open.upperBound..<source.endIndex)?.lowerBound ?? source.endIndex
    return String(source[open.lowerBound..<close])
  }

  /// ISS-0136: when the store SDK throws after the sheet, StoreKit is read again and the tested
  /// rule decides; the SDK's message alone never ends a confirmed purchase as "not confirmed". The
  /// rule gets the pre-flight's conclusiveness, the SDK's cancel error (the async SDK throws it on a
  /// plain cancel) and its Ask-to-Buy error; a rescued new purchase hands over the same evidence.
  func testAStoreSDKFailureIsResolvedByStoreKitNotBySDKMessage() throws {
    let manager = try source("Purchases/PurchaseManager.swift")
    let purchase = try slice(manager, from: "func purchaseStillPro(", to: "\n  }\n")
    XCTAssertTrue(purchase.contains("AppleSDKPurchaseFailure.classify(sdkReportsCancel: sdkCancel, sdkReportsPending: sdkPending,"))
    XCTAssertTrue(purchase.contains("preflightConclusive: preflightRead.conclusive,"))
    XCTAssertTrue(purchase.contains("receiptAfterFailure: after.status, afterConclusive: after.conclusive)"),
      "a refusal needs a conclusive receipt read after the failure (ISS-0138)")
    XCTAssertTrue(purchase.contains("let after = await self.sellableReceiptRead(onVerifiedRevocation: onVerifiedRevocation)"),
      "the sellable receipt is read again after the SDK throws")
    XCTAssertTrue(purchase.contains("let sdkCancel = code == .purchaseCancelledError, sdkPending = code == .paymentPendingError"))
    XCTAssertTrue(purchase.contains("case .cancelled: return .cancelled"))
    XCTAssertTrue(purchase.contains("case .failed: return .failed(error.localizedDescription)"))
    // ISS-0138: the store's pre-payment refusals reach the rule as such, and a refusal charged
    // nothing: it answers the page's "unavailable" (refused before any charge), never a verify.
    XCTAssertTrue(purchase.contains("let sdkRefusal = code.map { Self.sdkRefusalCodes.contains($0) } ?? false"))
    XCTAssertTrue(purchase.contains("sdkReportsRefusal: sdkRefusal,"))
    XCTAssertTrue(purchase.contains("case .refused: return .refused"))
    let refusals = try slice(manager, from: "private nonisolated static let sdkRefusalCodes", to: "\n  ]")
    for code in [".purchaseNotAllowedError", ".purchaseInvalidError", ".productNotAvailableForPurchaseError", ".ineligibleError"] {
      XCTAssertTrue(refusals.contains(code), "\(code) is a refusal before any payment")
    }
    for code in [".storeProblemError", ".networkError", ".unknownError", ".purchaseCancelledError", ".paymentPendingError"] {
      XCTAssertFalse(refusals.contains(code), "\(code) keeps the receipt rule")
    }
    let modern = try slice(manager, from: "func purchasePro(offer:", to: "\n  }\n")
    XCTAssertTrue(modern.contains("case .unavailable, .refused: mapped = .unavailable"))
    let router = try source("WebBridgeRouter.swift")
    XCTAssertTrue(router.contains("case .unavailable, .refused: return [\"outcome\": \"unavailable\", \"entitled\": false]"))
    XCTAssertTrue(purchase.contains("if let onNewPurchase, let evidence = await newPurchaseEvidence(nil) { onNewPurchase(evidence) }"),
      "a rescued new purchase is counted like an SDK-completed one")
    XCTAssertTrue(purchase.contains("AppleNewPurchaseProvenance.rescuedEligible(preflightKnown: before.0, preflightID: before.1,"))
    // The pre-flight keeps the whole read, so a timed-out read cannot pass as "no purchase before".
    // #611: the owner answer now also names its timing end; it still returns before any sheet.
    XCTAssertTrue(purchase.contains("if preflightRead.status == .entitled { stop = .alreadyOwned; return .purchased }"))
    let read = try slice(manager, from: "func sellableReceiptRead(", to: "\n  }\n")
    XCTAssertTrue(read.contains("conclusive: false"), "a timed-out sellable read is not conclusive")
  }

  /// ISS-0134: a page wait that ends before StoreKit settles answers `unsettled`, never `pending`
  /// (which sent the page to verify a purchase that did not exist), and a join waits for the
  /// purchase already in flight instead of starting another charge.
  func testABoundedWaitAnswersUnsettledAndAJoinNeverCharges() throws {
    let manager = try source("Purchases/PurchaseManager.swift")
    let purchase = try slice(manager, from: "func purchasePro(offer:", to: "\n  }\n")
    XCTAssertEqual(purchase.components(separatedBy: "fallback: ApplePurchaseActionResult(.unsettled)").count - 1, 2,
      "both the join wait and the first wait answer unsettled")
    XCTAssertFalse(purchase.contains("ApplePurchaseActionResult(.pending)"))
    XCTAssertTrue(purchase.contains("if join {"))
    XCTAssertTrue(purchase.contains("unclaimedPurchaseResult ?? ApplePurchaseActionResult(.cancelled)"),
      "a join with nothing in flight hands over the settled result or bought nothing")
    // A join reads the settled result without clearing it: a reply the fence refuses after the
    // claim must not lose a settled purchase. Only the next purchase start replaces it.
    XCTAssertFalse(purchase.contains("defer { unclaimedPurchaseResult = nil }"))
    XCTAssertEqual(purchase.components(separatedBy: "unclaimedPurchaseResult = nil").count - 1, 1)
    XCTAssertLessThan(try XCTUnwrap(purchase.range(of: "unclaimedPurchaseResult = nil")).lowerBound,
      try XCTUnwrap(purchase.range(of: "let task = Task")).lowerBound, "cleared only when a new purchase starts")
    let router = try source("WebBridgeRouter.swift")
    let handler = try slice(router, from: "case \"purchasePro\":", to: "\n    case \"")
    XCTAssertTrue(handler.contains("let join = dict[\"join\"] as? Bool == true"))
    XCTAssertTrue(handler.contains("Set(join ? [\"kind\", \"offer\", \"join\"] : [\"kind\", \"offer\"])"),
      "only exactly join: true is a join; anything else is malformed")
    XCTAssertTrue(handler.contains("purchasePro(offer: offer, join: join,"))
    XCTAssertTrue(handler.contains("if result.outcome != .unsettled { await self.refreshReceiptStamp() }"))
  }

  /// #611: the tap makes its independent reads together and once, and hands them to the purchase
  /// step. Pins the new structure and every safeguard it must keep: the owner check first, the offer
  /// comparison, the identity check that may repair only on a deliberate purchase, the hand-over
  /// used only under the same identity, the fresh server sales check last, and the join.
  func testTheTapReadsTogetherOnceAndKeepsEverySafeguard() throws {
    let manager = try source("Purchases/PurchaseManager.swift")
    let modern = try slice(manager, from: "func purchasePro(offer:", to: "\n  }\n")
    // Together: the three independent reads start as `async let` and all are awaited before any decision.
    let reads = ["async let ownedRead = Self.timed { await self.sellableReceiptRead(onVerifiedRevocation: onVerifiedRevocation) }",
                 "async let packageRead = Self.timed { await self.stillProPackage() }",
                 "async let beforeRead = Self.timed { await Self.preChargeTransaction() }"]
    for read in reads { XCTAssertTrue(modern.contains(read), read) }
    let decision = try XCTUnwrap(modern.range(of: "switch ApplePurchasePreparation.firstStop(receiptEntitled: owned.status == .entitled,"))
    for awaited in ["= await ownedRead", "= await packageRead", "= await beforeRead"] {
      XCTAssertLessThan(try XCTUnwrap(modern.range(of: awaited), awaited).lowerBound, decision.lowerBound, "\(awaited) before any decision")
    }
    // Once: the offer is compared from the tap's own package, never re-read through lifetimeOffering.
    XCTAssertTrue(modern.contains("offerMatches: package.flatMap { self.offering(for: $0) } == offer)"))
    XCTAssertFalse(modern.contains("lifetimeOffering()"))
    XCTAssertTrue(modern.contains("case .alreadyOwned?:"))
    XCTAssertTrue(modern.contains("return ApplePurchaseActionResult(.restored, receipt: owned.status, productId: owned.productID)"))
    XCTAssertTrue(modern.contains("case .offerChanged?:"))
    // The identity check stays after the reads and may repair only here, on a deliberate purchase.
    let identity = try XCTUnwrap(modern.range(of: "guard self.currentAppUserID == nil, await self.ensureAnonymousIdentity(), let identity = self.storeIdentity() else {"))
    XCTAssertLessThan(decision.lowerBound, identity.lowerBound)
    XCTAssertTrue(modern.contains("return ApplePurchaseActionResult(.staleIdentity)"))
    let handOver = try XCTUnwrap(modern.range(of: "historicalCountsAsOwned: false, prepared: prepared,"))
    XCTAssertLessThan(identity.lowerBound, handOver.lowerBound)

    let purchase = try slice(manager, from: "func purchaseStillPro(", to: "\n  }\n")
    // The hand-over is used only under the identity it was made under; anything else refuses.
    let reuse = try XCTUnwrap(purchase.range(of: "if let prepared, !ApplePurchasePreparation.reusable(preparedUnder: prepared.identity, current: storeIdentity(),"))
    XCTAssertTrue(purchase.contains("historicalCountsAsOwned: historicalCountsAsOwned) {\n      stop = .staleIdentity"))
    let firstRead = try XCTUnwrap(purchase.range(of: "preflightRead = "))
    XCTAssertLessThan(reuse.lowerBound, firstRead.lowerBound, "the identity is checked before any handed-over read is used")
    // Without a hand-over (the 2.x lane) every read is still made here, as before.
    XCTAssertTrue(purchase.contains("verifiedAnonymous = startingUserID == nil ? await ensureAnonymousIdentity() : false"))
    XCTAssertTrue(purchase.contains("package = await stillProPackage()"))
    XCTAssertTrue(purchase.contains("before = await Self.preChargeTransaction()"))
    // A warmed customer record counts only when fresh and read under exactly the current identity; an
    // owner it reports is answered without the sheet; anything else is read fresh.
    XCTAssertTrue(purchase.contains("if prepared != nil, let answer = ApplePurchaseWarmup.answer(warmed, at: storeIdentity(), nowNs: Self.monotonicNs(),\n        receiptConclusive: preflightRead.conclusive) {"),
      "a warmed \"not owned\" counts only after a conclusive receipt read")
    XCTAssertTrue(purchase.contains("if answer { stop = .alreadyOwned; return .purchased }"))
    XCTAssertTrue(purchase.contains("let info = isConfigured ? try? await Purchases.shared.customerInfo() : nil"))
    XCTAssertTrue(purchase.contains("if entitlementActive(info) { stop = .alreadyOwned; return .purchased }"))
    // Kept on every path: the readiness gate and the offer comparison against what the screen showed.
    XCTAssertTrue(purchase.contains("switch PurchaseDecision.readiness("))
    XCTAssertTrue(purchase.contains("if let expectedOffer, offering(for: package) != expectedOffer { stop = .offerChanged; return .unavailable }"))
    // The server sales check: fresh (a new runtime per charge), last, immediately before the call.
    let sales = try XCTUnwrap(purchase.range(of: "await NativeSalesPurchaseBoundary.perform(policy: freshSalesPolicy(), unavailable: Outcome.unavailable,"))
    for earlier in ["preflightRead = ", "switch PurchaseDecision.readiness(", "offering(for: package) != expectedOffer",
                    "before = prepared.before", "before = await Self.preChargeTransaction()", "ApplePurchaseWarmup.answer(warmed"] {
      XCTAssertLessThan(try XCTUnwrap(purchase.range(of: earlier), earlier).lowerBound, sales.lowerBound, "\(earlier) before the sales check")
    }
    let call = try XCTUnwrap(purchase.range(of: "try await Purchases.shared.purchase(package: package)"))
    XCTAssertLessThan(sales.lowerBound, call.lowerBound)
    let charge = String(purchase[sales.upperBound..<call.lowerBound])
    XCTAssertTrue(charge.contains("guard self.currentAppUserID == startingUserID else { stop = .staleIdentity; return .failed(\"identity changed\") }"))
    // The handed-over reads' identity is checked again after the sales check's await, synchronously,
    // before the logged purchase call.
    let recheck = try XCTUnwrap(charge.range(of: "if let prepared, storeIdentity() != prepared.identity { stop = .staleIdentity; return .staleIdentity }"))
    XCTAssertLessThan(recheck.lowerBound, try XCTUnwrap(charge.range(of: "Self.logTiming(&timer, .purchaseCall)")).lowerBound)
    let body = charge[try XCTUnwrap(charge.range(of: ") {\n")).upperBound...].split(separator: "\n")
      .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }.joined(separator: "\n")
    for read in ["await", "customerInfo", "Transaction.latest", "stillProPackage", "sellableReceiptRead"] {
      XCTAssertFalse(body.contains(read), "nothing is read between the sales check and the purchase call: \(read)")
    }
    // The sales policy is built in exactly one place, for the charge, so no earlier read can answer it.
    XCTAssertEqual(manager.components(separatedBy: "freshSalesPolicy()").count - 1, 2, "its definition and the one charge")
    // The join is untouched: a second tap waits for the purchase in flight.
    XCTAssertTrue(modern.contains("if let modernPurchaseInFlight {"))
    XCTAssertLessThan(try XCTUnwrap(modern.range(of: "if let modernPurchaseInFlight {")).lowerBound,
      try XCTUnwrap(modern.range(of: "let task = Task")).lowerBound)
  }

  /// #611: the warm-up only reads. It starts from the existing offer message (no new message kind),
  /// never repairs, re-keys or logs out the identity, never asks the sales check, and every identity
  /// change clears it.
  func testTheWarmUpOnlyReadsAndEveryIdentityChangeClearsIt() throws {
    let manager = try source("Purchases/PurchaseManager.swift")
    let warm = try slice(manager, from: "func warmPurchaseChecks()", to: "\n  }\n")
    XCTAssertTrue(warm.contains("guard let identity = storeIdentity(), ApplePurchaseWarmup.mayWarm(identity) else { return nil }"))
    XCTAssertTrue(warm.contains("try? await Purchases.shared.customerInfo()"))
    for forbidden in ["logOut", "logIn", "ensureAnonymousIdentity", "syncPurchases", "restorePurchases", "purchase(package",
                      "freshSalesPolicy", "NativeSalesPurchaseBoundary", "currentAppUserID =", "invalidatePurchaseWarmup"] {
      XCTAssertFalse(warm.contains(forbidden), "the warm-up must not reach \(forbidden)")
    }
    let identity = try slice(manager, from: "private func storeIdentity()", to: "\n  }\n")
    XCTAssertTrue(identity.contains("storeAppUserID: Purchases.shared.appUserID, storeIsAnonymous: Purchases.shared.isAnonymous)"))
    let invalidate = try slice(manager, from: "private func invalidatePurchaseWarmup()", to: "\n  }\n")
    XCTAssertTrue(invalidate.contains("identityGeneration &+= 1"))
    XCTAssertTrue(invalidate.contains("forgetWarmedPurchaseChecks()"))
    let forget = try slice(manager, from: "func forgetWarmedPurchaseChecks()", to: "\n  }\n")
    for cleared in ["warmupEpoch &+= 1", "warmedOwnership = nil", "ownershipWarmup = nil", "ownershipWarmupIdentity = nil"] {
      XCTAssertTrue(forget.contains(cleared), cleared)
    }
    // A read in flight when the warmed reads are forgotten is not kept.
    XCTAssertTrue(warm.contains("if self.storeIdentity() == identity, self.warmupEpoch == epoch { self.warmedOwnership = read }"))
    let launch = try slice(manager, from: "func configure() {", to: "\n  }\n")
    XCTAssertLessThan(try XCTUnwrap(launch.range(of: "invalidatePurchaseWarmup()")).lowerBound,
      try XCTUnwrap(launch.range(of: "Purchases.configure(")).lowerBound)
    let rekey = try slice(manager, from: "func configure(appUserID: String) async {", to: "\n  }\n")
    XCTAssertTrue(rekey.contains("currentAppUserID = appUserID\n    invalidatePurchaseWarmup()\n    defer { invalidatePurchaseWarmup() }"),
      "cleared when the re-key starts and again when it settles")
    let reset = try slice(manager, from: "func reset() async {", to: "\n  }\n")
    XCTAssertEqual(reset.components(separatedBy: "invalidatePurchaseWarmup()").count - 1, 2, "before and after the logOut")
    let repair = try slice(manager, from: "private func ensureAnonymousIdentity()", to: "\n  }\n")
    XCTAssertEqual(repair.components(separatedBy: "invalidatePurchaseWarmup()").count - 1, 2, "around the purchase's own repair")
    let router = try source("WebBridgeRouter.swift")
    let offer = try slice(router, from: "case \"proOffering\":", to: "\n    case \"")
    let paidGuard = try XCTUnwrap(offer.range(of: "guard MonetizationConfig.paidTierEnabled else"))
    let start = try XCTUnwrap(offer.range(of: "purchases.warmPurchaseChecks()"))
    XCTAssertLessThan(paidGuard.lowerBound, start.lowerBound, "no warm-up while the paid tier is off")
    XCTAssertEqual(router.components(separatedBy: "warmPurchaseChecks()").count - 1, 1, "started from the offer message only")
  }

  /// #611: a warmed read is used at most once and never outlives a change that could alter what the
  /// identity owns: leaving the foreground, a Restore, every purchase outcome, a receipt change.
  func testWarmedReadsAreForgottenAfterAnythingThatCouldChangeOwnership() throws {
    let manager = try source("Purchases/PurchaseManager.swift")
    let initializer = try slice(manager, from: "private init() {", to: "\n  }\n")
    XCTAssertTrue(initializer.contains("let left = UIApplication.didEnterBackgroundNotification"))
    XCTAssertTrue(initializer.contains("let left = NSApplication.didResignActiveNotification"))
    XCTAssertTrue(initializer.contains("PurchaseManager.shared.forgetWarmedPurchaseChecks()"))
    let restore = try slice(manager, from: "func restore(onVerifiedRevocation:", to: "\n  }\n")
    XCTAssertTrue(restore.contains("forgetWarmedPurchaseChecks() // #611"))
    XCTAssertTrue(restore.contains("defer { forgetWarmedPurchaseChecks() }"))
    let purchase = try slice(manager, from: "func purchaseStillPro(", to: "\n  }\n")
    let deferred = try slice(purchase, from: "defer {", to: "\n    }\n")
    XCTAssertTrue(deferred.contains("forgetWarmedPurchaseChecks()"), "every purchaseStillPro outcome")
    let modern = try slice(manager, from: "func purchasePro(offer:", to: "\n  }\n")
    let settled = try slice(modern, from: "modernPurchaseInFlight = task", to: "return await Self.bounded")
    XCTAssertTrue(settled.contains("self.forgetWarmedPurchaseChecks()"), "every purchasePro outcome, early stops included")
    // A clear during the tap's reads voids the warmed read, even one the warm task still returns:
    // the epoch is taken when the tap begins and compared after the await, before the answer is used.
    let tapStart = try XCTUnwrap(modern.range(of: "let warmupEpoch = self.warmupEpoch"))
    XCTAssertLessThan(tapStart.lowerBound, try XCTUnwrap(modern.range(of: "let ownership = self.warmPurchaseChecks()")).lowerBound)
    XCTAssertTrue(modern.contains("ownership: ownership, warmupEpoch: warmupEpoch, timer: timer)"))
    let consumed = try XCTUnwrap(purchase.range(of: "warmed = await prepared.ownership?.value ?? warmedOwnership"))
    let voided = try XCTUnwrap(purchase.range(of: "if warmupEpoch != prepared.warmupEpoch { warmed = nil }"))
    let used = try XCTUnwrap(purchase.range(of: "let answer = ApplePurchaseWarmup.answer(warmed,"))
    XCTAssertLessThan(consumed.lowerBound, voided.lowerBound)
    XCTAssertLessThan(voided.lowerBound, used.lowerBound)
    let refresh = try slice(manager, from: "func refreshReceiptStatus(", to: "\n  }\n")
    XCTAssertTrue(refresh.contains("if read != lastReceiptRead { forgetWarmedPurchaseChecks() }"))
    let router = try source("WebBridgeRouter.swift")
    let restorePro = try slice(router, from: "case \"restorePro\":", to: "\n    case \"")
    XCTAssertLessThan(try XCTUnwrap(restorePro.range(of: "self.purchases.forgetWarmedPurchaseChecks()")).lowerBound,
      try XCTUnwrap(restorePro.range(of: "self.proRestore.run()")).lowerBound)
  }

  /// #611: the timing line holds step names and milliseconds only, and is the only public field it adds.
  func testThePurchaseTimingLogIsPrivacySafe() throws {
    let manager = try source("Purchases/PurchaseManager.swift")
    let log = try slice(manager, from: "private static func logTiming(", to: "\n  }\n")
    XCTAssertTrue(log.contains("guard let line = timer.finish(stop, atNs: monotonicNs()) else { return }"))
    XCTAssertTrue(log.contains("purchaseLog.notice(\"purchase: timing \\(line, privacy: .public)\")"))
    XCTAssertEqual(manager.components(separatedBy: "purchase: timing").count - 1, 1)
  }

  /// A verified revocation whose durable commit failed closes the fence for every modern reply. The
  /// evidence reads that start the page's local verification retry that commit before the fence can
  /// refuse them, and every refusal on the purchase, Restore, evidence and benefit paths is logged.
  func testEvidenceReadsRetryRevocationCommitsBeforeRefusingAndRefusalsAreLogged() throws {
    let router = try source("WebBridgeRouter.swift")
    for kind in ["applePurchaseEvidence", "appleLocalPurchaseEvidence", "getBenefitAccess", "purchasePro", "restorePro"] {
      let handler = try slice(router, from: "case \"\(kind)\":", to: "\n    case \"")
      let fence = try XCTUnwrap(handler.range(of: "guard self.accessRevocations.ready"), "\(kind) keeps the fence")
      // The retry nearest before the fence, so a purchase or Restore that settled is retried after
      // its own StoreKit work, right before the reply could be refused.
      let retry = try XCTUnwrap(handler.range(of: "self.retryVerifiedRevocations()", options: .backwards,
        range: handler.startIndex..<fence.lowerBound), "\(kind) retries the commit before the fence can refuse")
      XCTAssertLessThan(retry.lowerBound, fence.lowerBound)
      XCTAssertTrue(handler.contains("self.refuse(kind, \"Apple revocation commit requires verification\", reply)"), kind)
    }
    for kind in ["purchasePro", "restorePro", "installAppleAccess"] {
      let handler = try slice(router, from: "case \"\(kind)\":", to: "\n    case \"")
      XCTAssertFalse(handler.contains("reply(nil, \"still:"), "\(kind) refuses only through the logged helper")
    }
    XCTAssertTrue(router.contains("Self.bridgeLog.notice(\"access: benefit read with StoreKit"),
      "the minute benefit read logs what it resolved (ISS-0137)")
  }
}
