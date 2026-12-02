import Foundation
import XCTest
@testable import StillKit

final class PopupSettingsSyncTests: XCTestCase {
  private let origin = "https://qa.example.test"
  private let account = "11111111-1111-4111-8111-111111111111"
  private let login = "22222222-2222-4222-8222-222222222222"
  private let lineage = "33333333-3333-4333-8333-333333333333"

  private final class Memory: AuthSessionBacking {
    private let lock = NSLock()
    private var entry: AuthSessionEntry?
    func read() throws -> AuthSessionEntry? { lock.lock(); defer { lock.unlock() }; return entry }
    func replace(_ old: UUID?, with next: AuthSessionEntry) throws -> Bool {
      lock.lock(); defer { lock.unlock() }
      guard old == entry?.revision else { return false }
      entry = next
      return true
    }
  }

  private func raw(expires: Int = 4000, login: String? = nil) throws -> String {
    let claims: [String: Any] = ["iss": origin + "/auth/v1", "sub": account, "session_id": login ?? self.login, "exp": expires]
    let body = try JSONSerialization.data(withJSONObject: claims).base64EncodedString()
      .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    let session: [String: Any] = ["access_token": "eyJhbGciOiJIUzI1NiJ9." + body + ".test", "refresh_token": "qa-" + String(expires),
                                   "user": ["id": account], "expires_at": expires]
    return String(decoding: try JSONSerialization.data(withJSONObject: session), as: UTF8.self)
  }

  private func vault(_ memory: Memory, renew: @escaping (SharedAuthSession.Credential) async -> SharedAuthSession.Renewal = { _ in .retry }) -> SharedAuthSession {
    SharedAuthSession(backing: memory, issuer: origin + "/auth/v1", now: { Date(timeIntervalSince1970: 1000) }, renew: renew)
  }

  func testStaleHostMetadataCannotRewindNativeRenewal() async throws {
    let memory = Memory()
    let fresh = try raw()
    let expired = try raw(expires: 990)
    let v = vault(memory) { _ in .refreshed(fresh) }
    XCTAssertTrue(try v.hostWrite(expired, expected: nil))
    let renewed = try await v.current()
    XCTAssertEqual(renewed?.session, fresh)
    XCTAssertTrue(try v.hostWrite(expired, expected: renewed?.revision))
    XCTAssertEqual(try memory.read()?.session, fresh)
  }

  func testRotationCannotRestoreTheSessionAfterSignout() async throws {
    let memory = Memory()
    let host = vault(memory)
    let fresh = try raw()
    let peer = vault(memory) { _ in
      XCTAssertTrue(try! host.hostWrite(nil, expected: memory.read()?.revision))
      return .refreshed(fresh)
    }
    XCTAssertTrue(try host.hostWrite(raw(expires: 800), expected: nil))
    let result = try await peer.current()
    XCTAssertNotNil(result?.revision)
    XCTAssertNil(result?.session)
  }

  func testAuthoritativeExpiryRetiresLoginAndTransientErrorKeepsIt() async throws {
    for isDead in [false, true] {
      let memory = Memory()
      let expired = try raw(expires: 900)
      let v = vault(memory) { _ in isDead ? .dead : .retry }
      XCTAssertTrue(try v.hostWrite(expired, expected: nil))
      do { _ = try await v.current(); XCTAssertTrue(isDead) }
      catch { XCTAssertFalse(isDead) }
      XCTAssertEqual(try memory.read()?.session, isDead ? nil : expired)
    }
  }

  func testInstallationMarkerSurvivesRelaunchAndChangesWithAFreshContainer() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let first = root.appendingPathComponent("first")
    let next = root.appendingPathComponent("next")
    let id = try KeychainAuthSessionBacking.installationID(in: first)
    XCTAssertEqual(id, try KeychainAuthSessionBacking.installationID(in: first))
    XCTAssertNotEqual(id, try KeychainAuthSessionBacking.installationID(in: next))
  }

  func testSDKRefreshOncePerObservedRevisionAndSameLoginMetadata() async throws {
    let memory = Memory()
    let initial = try raw(expires: 3500)
    let refreshed = try raw(expires: 5000)
    var calls = 0
    let session = vault(memory) { _ in calls += 1; return .refreshed(refreshed) }
    XCTAssertTrue(try session.hostWrite(initial, expected: nil))
    let observed = try XCTUnwrap(memory.read()?.revision)
    let first = try await session.current(renewRevision: observed)
    let second = try await session.current(renewRevision: observed)
    XCTAssertEqual(calls, 1)
    XCTAssertEqual(first?.revision, second?.revision)
    XCTAssertEqual(second?.session, refreshed)
    var metadata = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(refreshed.utf8)) as? [String: Any])
    metadata["user"] = ["id": account, "updated_at": "2026-12-02"]
    let update = String(decoding: try JSONSerialization.data(withJSONObject: metadata), as: UTF8.self)
    XCTAssertTrue(try session.hostWrite(update, expected: second?.revision))
    XCTAssertEqual(try memory.read()?.session, update)
  }

  func testReplacingLoginDuringSettingsRequestDiscardsOldResponse() async throws {
    let store = SharedSettingsStore(backing: InMemoryBacking())
    store.save(StillSettings(globalOn: true, services: StillServices(), pauses: [], updatedAt: 1))
    _ = try store.initializeAtomic(ownership: "never-linked")
    let enter = try JSONSerialization.data(withJSONObject: ["action": "scope", "accountId": account, "sessionId": login])
    _ = try store.atomicCommand(enter)
    let memory = Memory()
    let session = vault(memory)
    XCTAssertTrue(try session.hostWrite(raw(), expected: nil))
    let replacement = try raw(login: "44444444-4444-4444-8444-444444444444")
    let user = try JSONSerialization.data(withJSONObject: ["id": account, "email_confirmed_at": "2026-01-01"])
    let initial = store.encodedRecord()
    var count = 0
    let sync = PopupSettingsSync(vault: session, store: store, origin: origin, profile: "production",
      verify: { VerifiedNativeAccessSession.validated(userReply: user, acceptedToken: $0) },
      send: { _, _ in
        count += 1
        XCTAssertTrue(try session.hostWrite(replacement, expected: memory.read()?.revision))
        return [:]
      }, notify: { XCTFail("A response for the previous login cannot change settings") },
      acknowledged: { _ in XCTFail("A response for the previous login cannot mark the new login synced") })
    let result = await sync.exchange()
    XCTAssertFalse(result)
    XCTAssertEqual(count, 1)
    XCTAssertEqual(initial, store.encodedRecord())
    let next = await sync.exchange()
    XCTAssertFalse(next)
    XCTAssertEqual(count, 1)
  }

  func testConfirmedPopupReadsAndSendsTheOriginalPendingIntent() async throws {
    let store = SharedSettingsStore(backing: InMemoryBacking())
    store.save(StillSettings(globalOn: true, services: StillServices(), pauses: [], updatedAt: 1))
    _ = try store.initializeAtomic(ownership: "never-linked")
    _ = try store.atomicCommand(JSONSerialization.data(withJSONObject: ["action": "scope", "accountId": account, "sessionId": login]))
    let root = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(store.encodedRecord())) as? [String: Any])
    let settings = try XCTUnwrap(root["settings"] as? [String: Any])
    func row(_ doc: [String: Any], revision: Int, write: String?) -> [String: Any] {
      ["protocol": 2, "status": "ready", "settings": doc, "empty": revision == 0, "lineage": lineage, "settingsVersion": revision,
       "settingsServerUpdatedAt": revision == 0 ? NSNull() as Any : "2026-12-02T12:00:00Z", "writeId": write as Any? ?? NSNull(),
       "receipt": ["version": 1, "lineage": lineage, "revision": revision, "mac": String(repeating: "A", count: 43)]]
    }
    let memory = Memory()
    let v = vault(memory)
    XCTAssertTrue(try v.hostWrite(raw(), expected: nil))
    let user = try JSONSerialization.data(withJSONObject: ["id": account, "email_confirmed_at": "2026-01-01"])
    var requests = [[String: Any]]()
    var reachable = true
    let sync = PopupSettingsSync(vault: v, store: store, origin: origin, profile: "shared-hosted-sandbox", verify: {
      VerifiedNativeAccessSession.validated(userReply: user, acceptedToken: $0)
    }, send: { _, request in
      requests.append(request)
      guard reachable else { throw SharedAuthSession.Failure.unavailable }
      if request["action"] as? String == "read" { return row(settings, revision: 0, write: nil) }
      let local = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(store.encodedRecord())) as? [String: Any])
      return row(try XCTUnwrap(local["settings"] as? [String: Any]), revision: 1, write: request["writeId"] as? String)
    }, notify: {})
    let opened = await sync.exchange()
    XCTAssertTrue(opened)
    _ = try store.commitIntent(path: "globalOn", value: false, updatedAt: 200)
    reachable = false
    let offline = await sync.exchange()
    XCTAssertFalse(offline)
    let before = try XCTUnwrap(AtomicSettingsRecord.popupSyncState(XCTUnwrap(store.encodedRecord()))?["pending"] as? [[String: Any]])
    let savedId = try XCTUnwrap(before.first?["writeId"] as? String)
    reachable = true
    let retried = await sync.exchange()
    XCTAssertTrue(retried)
    XCTAssertEqual(requests.last?["writeId"] as? String, savedId)
    XCTAssertEqual(Set(requests.last!.keys), ["writeId", "protocol", "expectedLineage", "operations", "receipt"])
    XCTAssertEqual(try (AtomicSettingsRecord.popupSyncState(XCTUnwrap(store.encodedRecord()))?["pending"] as? [[String: Any]])?.count, 0)
    _ = try store.atomicCommand(JSONSerialization.data(withJSONObject: ["action": "scope", "accountId": NSNull()]))
    let count = requests.count
    let signedOut = await sync.exchange()
    XCTAssertFalse(signedOut)
    XCTAssertEqual(requests.count, count)
  }
}
