import XCTest
@testable import StillKit

@MainActor
private final class ManualClock {
  var now: UInt64 = 100_000_000_000
}

@MainActor
private final class FakeIdentity {
  var reading: StoreIdentityReading? = (
    signedInAppUserID: nil, storeAppUserID: "$RCAnonymousID:a", storeIsAnonymous: true
  )
}

/// Returns scripted answers or holds each read until the test releases it.
@MainActor
private final class FakeOwnership {
  private(set) var reads = 0
  var scripted: [Bool?] = []
  var gated = false
  private var gates: [Int: CheckedContinuation<Bool?, Never>] = [:]
  private var early: [Int: Bool?] = [:]

  func read() async -> Bool? {
    reads += 1
    let number = reads
    guard gated else { return scripted.isEmpty ? false : scripted.removeFirst() }
    if let value = early.removeValue(forKey: number) { return value }
    return await withCheckedContinuation { gates[number] = $0 }
  }

  func release(_ number: Int, _ value: Bool?) {
    if let gate = gates.removeValue(forKey: number) {
      gate.resume(returning: value)
    } else {
      early.updateValue(value, forKey: number)
    }
  }
}

@MainActor
final class ApplePurchaseWarmupCacheTests: XCTestCase {
  private let second: UInt64 = 1_000_000_000

  @MainActor
  private struct Fixture {
    let clock = ManualClock()
    let identity = FakeIdentity()
    let ownership = FakeOwnership()

    func cache(scripted: [Bool?] = [], gated: Bool = false) -> ApplePurchaseWarmupCache {
      ownership.scripted = scripted
      ownership.gated = gated
      return ApplePurchaseWarmupCache(readIdentity: { identity.reading },
        readOwnership: { await ownership.read() }, clock: { clock.now })
    }

    func started(_ number: Int, file: StaticString = #filePath, line: UInt = #line) async {
      for _ in 0..<1_000 {
        if ownership.reads >= number { return }
        await Task.yield()
      }
      XCTFail("Ownership read \(number) did not start", file: file, line: line)
    }
  }

  func testATapSoonAfterTheWarmUpUsesTheWarmedReadWithOneRead() async {
    for expected in [false, true] {
      let fixture = Fixture()
      let cache = fixture.cache(scripted: [expected])
      _ = await cache.warm()?.value
      fixture.clock.now += 10 * second
      let ticket = cache.beginTap()
      let answer = await cache.answer(ticket, receiptConclusive: true)
      XCTAssertEqual(answer, expected)
      XCTAssertEqual(fixture.ownership.reads, 1)
    }
  }

  func testATapMoreThanThirtySecondsLaterReadsAgain() async {
    let fixture = Fixture()
    let cache = fixture.cache(scripted: [false, true])
    _ = await cache.warm()?.value
    fixture.clock.now += 31 * second
    let ticket = cache.beginTap()
    let answer = await cache.answer(ticket, receiptConclusive: true)
    XCTAssertEqual(answer, true)
    XCTAssertEqual(fixture.ownership.reads, 2)
  }

  func testWarmsAndATapJoinOneReadInFlight() async {
    let fixture = Fixture()
    let cache = fixture.cache(gated: true)
    let first = cache.warm()
    let second = cache.warm()
    XCTAssertNotNil(first)
    XCTAssertEqual(first, second)
    let ticket = cache.beginTap()
    fixture.ownership.release(1, true)
    let answer = await cache.answer(ticket, receiptConclusive: true)
    XCTAssertEqual(answer, true)
    XCTAssertEqual(fixture.ownership.reads, 1)
  }

  func testAnIdentityInvalidationDuringAReadDiscardsIt() async {
    let fixture = Fixture()
    let cache = fixture.cache(gated: true)
    cache.warm()
    let firstTicket = cache.beginTap()
    cache.invalidateIdentity()
    fixture.ownership.release(1, false)
    let first = await cache.answer(firstTicket, receiptConclusive: true)
    XCTAssertNil(first)
    let secondTicket = cache.beginTap()
    fixture.ownership.release(2, true)
    let second = await cache.answer(secondTicket, receiptConclusive: true)
    XCTAssertEqual(second, true)
  }

  func testAForgetAfterTheTapBeganVoidsTheReadStillInFlight() async {
    for owned in [true, false] {
      let fixture = Fixture()
      let cache = fixture.cache(gated: true)
      cache.warm()
      let ticket = cache.beginTap()
      cache.forget()
      fixture.ownership.release(1, owned)
      let answer = await cache.answer(ticket, receiptConclusive: true)
      XCTAssertNil(answer)
    }
  }

  func testAStoreIdentityChangeTheAppDidNotMakeIsNotKept() async {
    let fixture = Fixture()
    let cache = fixture.cache(gated: true)
    let original = fixture.identity.reading
    let first = cache.warm()
    fixture.identity.reading = (nil, "$RCAnonymousID:b", true)
    fixture.ownership.release(1, false)
    _ = await first?.value
    fixture.identity.reading = original
    let second = cache.warm()
    XCTAssertNotNil(second)
    await fixture.started(2)
    XCTAssertEqual(fixture.ownership.reads, 2)
    fixture.ownership.release(2, true)
    _ = await second?.value
  }

  func testAnOlderReadFinishingDoesNotClearANewerReadInFlight() async {
    let fixture = Fixture()
    let cache = fixture.cache(gated: true)
    let first = cache.warm()
    await fixture.started(1)
    fixture.identity.reading = (nil, "$RCAnonymousID:b", true)
    let second = cache.warm()
    XCTAssertNotEqual(first, second)
    await fixture.started(2)
    fixture.ownership.release(1, false)
    _ = await first?.value
    let joined = cache.warm()
    XCTAssertEqual(joined, second)
    XCTAssertEqual(fixture.ownership.reads, 2)
    fixture.ownership.release(2, false)
    // Also release a replacement read if the bug being tested created one.
    fixture.ownership.release(3, false)
    _ = await second?.value
    _ = await joined?.value
  }

  func testAFailedReadIsNeverReused() async {
    let fixture = Fixture()
    let cache = fixture.cache(scripted: [nil, nil])
    _ = await cache.warm()?.value
    let ticket = cache.beginTap()
    let answer = await cache.answer(ticket, receiptConclusive: true)
    XCTAssertNil(answer)
    XCTAssertEqual(fixture.ownership.reads, 2)
  }

  func testOnlyAnAccountFreeAnonymousIdentityIsWarmed() async {
    let readings: [StoreIdentityReading?] = [nil, ("user", "user", false), (nil, "departed", false)]
    for reading in readings {
      let fixture = Fixture()
      fixture.identity.reading = reading
      let cache = fixture.cache()
      XCTAssertNil(cache.warm())
      let answer = await cache.answer(cache.beginTap(), receiptConclusive: true)
      XCTAssertNil(answer)
      XCTAssertEqual(fixture.ownership.reads, 0)
    }
  }

  func testAWarmedReadIsUsedOnce() async {
    let fixture = Fixture()
    let cache = fixture.cache(scripted: [false, false])
    _ = await cache.warm()?.value
    let first = await cache.answer(cache.beginTap(), receiptConclusive: true)
    XCTAssertEqual(first, false)
    let ticket = cache.beginTap()
    await fixture.started(2)
    XCTAssertEqual(fixture.ownership.reads, 2)
    let second = await cache.answer(ticket, receiptConclusive: true)
    XCTAssertEqual(second, false)
  }

  func testAnInconclusiveReceiptKeepsOnlyAWarmedOwner() async {
    for owned in [true, false] {
      let fixture = Fixture()
      let cache = fixture.cache(scripted: [owned])
      _ = await cache.warm()?.value
      let answer = await cache.answer(cache.beginTap(), receiptConclusive: false)
      XCTAssertEqual(answer, owned ? true : nil)
    }
  }

  func testAnIdentityInvalidationChangesTheObservedIdentity() async throws {
    let fixture = Fixture()
    let cache = fixture.cache()
    let before = try XCTUnwrap(cache.identity())
    cache.invalidateIdentity()
    XCTAssertNotEqual(cache.identity(), before)
    XCTAssertEqual(cache.identity()?.generation, before.generation + 1)
    _ = await cache.warm()?.value
    cache.invalidateIdentity()
    let ticket = cache.beginTap()
    await fixture.started(2)
    XCTAssertEqual(fixture.ownership.reads, 2)
    _ = await cache.answer(ticket, receiptConclusive: true)
    fixture.identity.reading = nil
    XCTAssertNil(cache.identity())
  }

  func testAForgetClearsASettledRead() async {
    let fixture = Fixture()
    let cache = fixture.cache(scripted: [false, false, false])
    _ = await cache.warm()?.value
    let firstTicket = cache.beginTap()
    XCTAssertNil(firstTicket.read)
    cache.forget()
    let first = await cache.answer(firstTicket, receiptConclusive: true)
    XCTAssertNil(first)
    _ = await cache.warm()?.value
    cache.forget()
    let secondTicket = cache.beginTap()
    await fixture.started(3)
    XCTAssertEqual(fixture.ownership.reads, 3)
    _ = await cache.answer(secondTicket, receiptConclusive: true)
  }
}
