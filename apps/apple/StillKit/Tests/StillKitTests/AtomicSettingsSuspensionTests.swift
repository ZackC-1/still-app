import Darwin
import XCTest
@testable import StillKit

final class AtomicSettingsSuspensionTests: XCTestCase {
  private var directory: URL!
  private var lockURL: URL { directory.appendingPathComponent("still-entitlement.lock") }
  private var recordURL: URL { directory.appendingPathComponent("still-entitlement.json") }

  override func setUpWithError() throws {
    directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    try FileManager.default.removeItem(at: directory)
  }

  // Exercise the iPhone entry point on iOS and the same Foundation implementation in macOS CI.
  private func transact<T>(_ body: (inout Data?) throws -> T) throws -> T {
    let backing = AtomicSettingsBacking(directory: directory, name: "still-entitlement")
    #if os(iOS)
    return try backing.transaction(body)
    #else
    return try backing.coordinatedTransaction(body)
    #endif
  }

  private func checkPeerOrdering(holdingLock: (_ whileHeld: () throws -> Void) throws -> Void) throws {
    let started = DispatchSemaphore(value: 0)
    let entered = DispatchSemaphore(value: 0)
    let finished = expectation(description: "transaction read the peer commit and finished")
    try holdingLock {
      DispatchQueue.global().async {
        defer { finished.fulfill() }
        started.signal()
        do {
          let result = try self.transact { data in
            entered.signal()
            XCTAssertEqual(data, Data([1]))
            data = Data([2])
            return 42
          }
          XCTAssertEqual(result, 42)
        } catch { XCTFail("Transaction failed: \(error)") }
      }
      XCTAssertEqual(started.wait(timeout: .now() + 5), .success)
      XCTAssertEqual(entered.wait(timeout: .now() + 0.15), .timedOut)
      try Data([1]).write(to: recordURL, options: .atomic)
    }
    wait(for: [finished], timeout: 5)
    XCTAssertEqual(try Data(contentsOf: recordURL), Data([2]))
  }

  func testIndependentCoordinatorPrecedesFirstRecordAccess() throws {
    try checkPeerOrdering { whileHeld in
      var error: NSError?
      var result: Result<Void, Error>?
      NSFileCoordinator().coordinate(writingItemAt: lockURL, options: [], error: &error) { _ in
        result = Result { try whileHeld() }
      }
      if let error { throw error }
      try XCTUnwrap(result).get()
    }
  }

  func testLegacyLockPrecedesFirstRecordAccess() throws {
    try checkPeerOrdering { whileHeld in
      let fd = open(lockURL.path, O_CREAT | O_RDWR, 0o600)
      XCTAssertGreaterThanOrEqual(fd, 0)
      defer { close(fd) }
      XCTAssertEqual(flock(fd, LOCK_EX), 0)
      defer { flock(fd, LOCK_UN) }
      try whileHeld()
    }
  }

  func testIPhoneEntitlementObservationIsReadableBySafari() throws {
    func newStore() -> SharedEntitlementStore {
      SharedEntitlementStore(backing: AtomicSettingsBacking(directory: directory, name: "still-entitlement"))
    }
    let now = 1_800_000_000_000
    _ = try newStore().observeAppleBenefits(wall: now, ownership: .noPurchases, paidMode: true, platform: .mobile)
    let snapshot = try newStore().observeBoundBenefits(wall: now + 1, displayed: .signedOut, paidMode: true, platform: .mobile)
    for row in NativeAppleAccessCapabilities.pro(for: .mobile) {
      XCTAssertEqual(snapshot.states[row], "locked", row)
    }
    for feature in PackagedFeatureRegistry.features where feature.tier == "free" {
      XCTAssertEqual(snapshot.states[feature.id], "free", feature.id)
    }
  }

  func testThrowingBodyPreservesRecordAndReleasesGrant() throws {
    enum Injected: Error { case interruption }
    try transact { $0 = Data([7]) }
    XCTAssertThrowsError(try transact { data in
      data = Data([8])
      throw Injected.interruption
    }) { XCTAssertTrue($0 is Injected) }
    XCTAssertEqual(try transact { $0 }, Data([7]))
  }
}
