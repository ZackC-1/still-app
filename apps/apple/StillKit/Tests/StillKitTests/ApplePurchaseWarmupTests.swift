import XCTest
@testable import StillKit

/// #611: the rules for reusing a purchase read instead of making it again. Each "must not change"
/// safeguard that these rules touch has a test here; the app wiring is pinned in
/// PurchaseConfirmationWiringTests.
final class ApplePurchaseWarmupTests: XCTestCase {
  private let anonymous = StoreIdentityObservation(generation: 4, signedInAppUserID: nil,
    storeAppUserID: "$RCAnonymousID:a", storeIsAnonymous: true)
  private let second: UInt64 = 1_000_000_000

  private func warmed(_ entitled: Bool?, at start: UInt64 = 10_000_000_000,
                      identity: StoreIdentityObservation? = nil) -> WarmedOwnershipRead {
    WarmedOwnershipRead(identity: identity ?? anonymous, startedAtNs: start, sellableEntitled: entitled)
  }

  func testTheWarmUpReadsOnlyAnAccountFreeIdentityThatIsAlreadyAnonymous() {
    XCTAssertTrue(ApplePurchaseWarmup.mayWarm(anonymous))
    XCTAssertFalse(ApplePurchaseWarmup.mayWarm(nil), "not configured")
    // A stale identity is never warmed: the warm-up cannot repair it, and its record is untrusted.
    XCTAssertFalse(ApplePurchaseWarmup.mayWarm(StoreIdentityObservation(generation: 4, signedInAppUserID: nil,
      storeAppUserID: "departed-account", storeIsAnonymous: false)))
    XCTAssertFalse(ApplePurchaseWarmup.mayWarm(StoreIdentityObservation(generation: 4, signedInAppUserID: "user",
      storeAppUserID: "$RCAnonymousID:a", storeIsAnonymous: true)), "a signed-in session is not the V3 lane")
    XCTAssertFalse(ApplePurchaseWarmup.mayWarm(StoreIdentityObservation(generation: 4, signedInAppUserID: nil,
      storeAppUserID: "", storeIsAnonymous: true)))
    XCTAssertTrue(ApplePurchaseWarmup.mayWarm(StoreIdentityObservation(generation: 4, signedInAppUserID: "",
      storeAppUserID: "$RCAnonymousID:a", storeIsAnonymous: true)), "an empty session id is no session")
  }

  func testAWarmedReadIsReusedOnlyWithinThirtySeconds() {
    XCTAssertEqual(ApplePurchaseWarmup.maxAgeNs, 30 * second)
    let read = warmed(false)
    XCTAssertTrue(ApplePurchaseWarmup.reusable(read, at: anonymous, nowNs: read.startedAtNs))
    XCTAssertTrue(ApplePurchaseWarmup.reusable(read, at: anonymous, nowNs: read.startedAtNs + 30 * second))
    XCTAssertFalse(ApplePurchaseWarmup.reusable(read, at: anonymous, nowNs: read.startedAtNs + 30 * second + 1),
      "older than the fixed time: read again at the tap")
    XCTAssertFalse(ApplePurchaseWarmup.reusable(read, at: anonymous, nowNs: read.startedAtNs - 1),
      "a clock that went backwards is not trusted")
    XCTAssertFalse(ApplePurchaseWarmup.reusable(nil, at: anonymous, nowNs: read.startedAtNs))
    XCTAssertFalse(ApplePurchaseWarmup.reusable(read, at: nil, nowNs: read.startedAtNs))
  }

  func testAFailedWarmedReadIsNeverReused() {
    XCTAssertFalse(ApplePurchaseWarmup.reusable(warmed(nil), at: anonymous, nowNs: 10_000_000_000))
  }

  /// A warmed "owned" answer is reused like a "not owned" one: either way it is the store's word on
  /// exactly this identity, and an owner is then answered without Apple's sheet.
  func testAWarmedOwnerAnswerIsReusedSoAnOwnerNeverReachesTheSheet() {
    XCTAssertTrue(ApplePurchaseWarmup.reusable(warmed(true), at: anonymous, nowNs: 11_000_000_000))
  }

  /// configure, the sign-in re-key, the sign-out reset and a purchase's own repair all move the
  /// generation; a store identity the app did not change is compared as well.
  func testAnyIdentityChangeInvalidatesAWarmedRead() {
    let read = warmed(false)
    let now = read.startedAtNs + second
    let changes = [
      StoreIdentityObservation(generation: 5, signedInAppUserID: nil, storeAppUserID: "$RCAnonymousID:a", storeIsAnonymous: true),
      StoreIdentityObservation(generation: 4, signedInAppUserID: nil, storeAppUserID: "$RCAnonymousID:b", storeIsAnonymous: true),
      StoreIdentityObservation(generation: 4, signedInAppUserID: nil, storeAppUserID: "$RCAnonymousID:a", storeIsAnonymous: false),
      StoreIdentityObservation(generation: 4, signedInAppUserID: "user", storeAppUserID: "$RCAnonymousID:a", storeIsAnonymous: true),
    ]
    for current in changes {
      XCTAssertFalse(ApplePurchaseWarmup.reusable(read, at: current, nowNs: now), "\(current)")
    }
    // A read made under an identity that may not be warmed is never reused, even unchanged.
    let stale = StoreIdentityObservation(generation: 4, signedInAppUserID: nil, storeAppUserID: "departed", storeIsAnonymous: false)
    XCTAssertFalse(ApplePurchaseWarmup.reusable(warmed(false, identity: stale), at: stale, nowNs: now))
  }

  /// The tap's reads run together but are judged in the order they always ran.
  func testAnOwnerIsAnsweredFirstThenAChangedOfferStopsThePurchase() {
    XCTAssertEqual(ApplePurchasePreparation.firstStop(receiptEntitled: true, offerMatches: true), .alreadyOwned)
    XCTAssertEqual(ApplePurchasePreparation.firstStop(receiptEntitled: true, offerMatches: false), .alreadyOwned,
      "an owner is never sent on, even when the offer also changed")
    XCTAssertEqual(ApplePurchasePreparation.firstStop(receiptEntitled: false, offerMatches: false), .offerChanged)
    XCTAssertNil(ApplePurchasePreparation.firstStop(receiptEntitled: false, offerMatches: true))
  }

  func testTheTapsReadsAreHandedOnOnlyForTheV3LaneUnderTheSameIdentity() {
    XCTAssertTrue(ApplePurchasePreparation.reusable(preparedUnder: anonymous, current: anonymous, historicalCountsAsOwned: false))
    XCTAssertFalse(ApplePurchasePreparation.reusable(preparedUnder: anonymous, current: anonymous, historicalCountsAsOwned: true),
      "the reads are sellable-only, so the 2.x lane never takes them")
    XCTAssertFalse(ApplePurchasePreparation.reusable(preparedUnder: anonymous, current: nil, historicalCountsAsOwned: false))
    let moved = StoreIdentityObservation(generation: 5, signedInAppUserID: nil, storeAppUserID: "$RCAnonymousID:a", storeIsAnonymous: true)
    XCTAssertFalse(ApplePurchasePreparation.reusable(preparedUnder: anonymous, current: moved, historicalCountsAsOwned: false),
      "a changed identity refuses")
    let signedIn = StoreIdentityObservation(generation: 4, signedInAppUserID: "user", storeAppUserID: "user", storeIsAnonymous: false)
    XCTAssertFalse(ApplePurchasePreparation.reusable(preparedUnder: signedIn, current: signedIn, historicalCountsAsOwned: false))
  }

  func testTheTimingSummaryHoldsStepNamesAndMillisecondsOnlyAndIsWrittenOnce() throws {
    var timer = PurchaseStepTimer(startNs: 1_000_000_000)
    timer.record(.receipt, fromNs: 1_000_000_000, toNs: 1_062_400_000)
    timer.record(.serverSalesCheck, fromNs: 1_300_000_000, toNs: 1_515_000_000)
    timer.record(.offer, fromNs: 1_000_000_000, toNs: 1_250_000_000)
    timer.record(.identity, fromNs: 5, toNs: 4) // a clock that went backwards counts as zero
    XCTAssertEqual(timer.milliseconds(.receipt), 62)
    let line = try XCTUnwrap(timer.finish(.purchaseCall, atNs: 1_520_000_000))
    XCTAssertEqual(line, "receipt=62ms offer=250ms identity=0ms serverSalesCheck=215ms total=520ms end=purchaseCall")
    XCTAssertNil(timer.finish(.notForSale, atNs: 2_000_000_000), "one summary per purchase attempt")
    // Nothing but known step names, whole milliseconds and a known end can appear.
    let names = Set(PurchaseTimingStep.allCases.map(\.rawValue) + ["total", "end"])
    for field in line.split(separator: " ") {
      let parts = field.split(separator: "=", maxSplits: 1).map(String.init)
      XCTAssertEqual(parts.count, 2)
      XCTAssertTrue(names.contains(parts[0]), parts[0])
      if parts[0] == "end" {
        XCTAssertNotNil(PurchaseTimingStop(rawValue: parts[1]))
      } else {
        XCTAssertTrue(parts[1].hasSuffix("ms") && UInt64(parts[1].dropLast(2)) != nil, field.description)
      }
    }
  }
}
