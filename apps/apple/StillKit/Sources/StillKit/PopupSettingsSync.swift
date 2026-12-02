import Foundation

/// A popup may ask for one settings exchange. It cannot supply a token, an endpoint, an
/// account, a field operation or a server acknowledgement. Every write comes from the
/// app's committed record. The ordinary atomic writer applies the authenticated response.
public final class PopupSettingsSync {
  private let vault: SharedAuthSession
  private let store: SharedSettingsStore
  private let verify: (String) async -> VerifiedNativeAccessSession?
  private let send: (String, [String: Any]) async throws -> [String: Any]
  private let notify: () -> Void
  private let acknowledged: (NSDictionary) -> Void
  private static let lastAck = "still:popup-sync-ack"

  public static func lastAcknowledgement() -> [String: Any]? {
    UserDefaults(suiteName: StillAppGroup.identifier)?.dictionary(forKey: lastAck)
  }
  private let origin: String
  private let profile: String

  init(vault: SharedAuthSession, store: SharedSettingsStore, origin: String, profile: String,
       verify: @escaping (String) async -> VerifiedNativeAccessSession?,
       send: @escaping (String, [String: Any]) async throws -> [String: Any],
       notify: @escaping () -> Void = SettingsBridge.postSettingsChanged,
       acknowledged: @escaping (NSDictionary) -> Void = { _ in }) {
    self.vault = vault
    self.store = store
    self.origin = origin
    self.profile = profile
    self.verify = verify
    self.send = send
    self.notify = notify
    self.acknowledged = acknowledged
  }

  public static func configured(info: [String: Any] = Bundle.main.infoDictionary ?? [:]) -> PopupSettingsSync? {
    guard let (url, key) = NativeAccessConfiguration.backendClient(info: info),
          let profile = NativeAccessConfiguration.backendRouteProfile(info: info),
          let group = info["StillSyncKeychainGroup"] as? String, !group.contains("$"), !group.isEmpty
    else { return nil }
    let verifier = NativeAccessSessionVerifier(baseURL: url, publicKey: key)
    let client = PopupSyncHTTP(url: url, key: key, profile: profile)
    let origin = url.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    let installation = Result {
      guard let directory = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: StillAppGroup.identifier)
      else { throw SharedAuthSession.Failure.unavailable }
      return try KeychainAuthSessionBacking.installationID(in: directory)
    }
    let backing = KeychainAuthSessionBacking(project: origin + "/" + profile.rawValue, accessGroup: group, installation: installation)
    let vault = SharedAuthSession(backing: backing, issuer: origin + "/auth/v1", now: Date.init, renew: client.renew)
    return PopupSettingsSync(vault: vault, store: .appGroup(), origin: origin, profile: profile.rawValue,
      verify: verifier.verify, send: client.settings, acknowledged: { scope in
        UserDefaults(suiteName: StillAppGroup.identifier)?.set(
          ["scope": scope, "at": Date().timeIntervalSince1970 * 1000], forKey: lastAck)
      })
  }

  /// Called only by the containing app's bundled main frame. A sign-out retains an empty
  /// revision to prevent an old localStorage backup or in-flight refresh from resurrecting it.
  public func hostSession(_ message: [String: Any]) async -> [String: Any] {
    guard message["origin"] as? String == origin, message["profile"] as? String == profile,
          let operation = message["operation"] as? String else { return ["status": "unsupported"] }
    do {
      let entry: AuthSessionEntry?
      switch operation {
      case "read": entry = try vault.backing.read()
      case "renew":
        guard let revision = message["revision"] as? String, let id = UUID(uuidString: revision) else { return ["status": "unavailable"] }
        entry = try await vault.current(renewRevision: id)
      case "write", "remove":
        let expected: UUID?
        if message["revision"] is NSNull { expected = nil }
        else if let r = message["revision"] as? String, let id = UUID(uuidString: r) { expected = id }
        else { return ["status": "unavailable"] }
        let raw = message["session"] as? String
        guard operation != "write" || raw != nil else { return ["status": "unavailable"] }
        guard try vault.hostWrite(operation == "remove" ? nil : raw, expected: expected)
        else { return ["status": "conflict"] }
        entry = try vault.backing.read()
      default: return ["status": "unavailable"]
      }
      return ["status": "ready", "revision": entry?.revision.uuidString as Any? ?? NSNull(),
              "session": entry?.session as Any? ?? NSNull()]
    } catch SharedAuthSession.Failure.invalidSession {
      return ["status": "invalid"]
    } catch { return ["status": "unavailable"] }
  }

  private func record() throws -> [String: Any]? {
    guard let data = try store.readCommittedRecord() else { return nil }
    return try AtomicSettingsRecord.popupSyncState(data)
  }

  private func owns(_ scope: NSDictionary, credential: SharedAuthSession.Credential) throws -> Bool {
    guard let account = scope["accountId"] as? String, UUID(uuidString: account) == credential.user,
          let login = scope["sessionId"] as? String, UUID(uuidString: login) == credential.login,
          let current = try record()?["scope"] as? NSDictionary, current.isEqual(scope),
          let raw = try vault.backing.read()?.session else { return false }
    let saved = try SharedAuthSession.Credential(raw, issuer: vault.issuer)
    return saved.user == credential.user && saved.login == credential.login && saved.access == credential.access
  }

  public func exchange() async -> Bool {
    do {
      // Local-only and legacy installs never make an auth or settings request from the popup.
      guard let scope = try record()?["scope"] as? NSDictionary, scope["sessionId"] is String,
            let saved = try vault.backing.read()?.session else { return false }
      let prior = try SharedAuthSession.Credential(saved, issuer: vault.issuer)
      guard try owns(scope, credential: prior), let session = try await vault.current()?.session else { return false }
      let credential = try SharedAuthSession.Credential(session, issuer: vault.issuer)
      guard try owns(scope, credential: credential), let verified = await verify(credential.access),
            UUID(uuidString: verified.accountId) == credential.user, UUID(uuidString: verified.sessionId) == credential.login
      else { return false }
      func exchange(_ request: [String: Any]) async throws -> Bool {
        guard try owns(scope, credential: credential) else { return false }
        let row = try await send(credential.access, request)
        guard try owns(scope, credential: credential), let envelope = Self.envelope(row) else { return false }
        let command = try JSONSerialization.data(withJSONObject: ["action": "acknowledge", "scope": scope, "envelope": envelope])
        let result = try store.atomicCommand(command)
        if result.changed { notify() }
        guard try owns(scope, credential: credential) else { return false }
        acknowledged(scope)
        return true
      }
      guard try await exchange(["protocol": 2, "action": "read"]) else { return false }
      for _ in 0..<64 {
        guard let state = try record(), let current = state["scope"] as? NSDictionary, current.isEqual(scope),
              let pending = state["pending"] as? [[String: Any]] else { return false }
        if let pause = state["paused"] as? String, pause != "pending-limit" { return false }
        guard let entry = pending.first(where: { ($0["scope"] as? NSDictionary)?.isEqual(scope) == true && $0["receipt"] is NSDictionary }),
              let receipt = entry["receipt"] as? [String: Any], let lineage = receipt["lineage"] as? String,
              let writeId = entry["writeId"] as? String, let ops = entry["operations"] as? [[String: Any]]
        else { return pending.isEmpty }
        guard try await exchange(["protocol": 2, "writeId": writeId, "expectedLineage": lineage, "receipt": receipt, "operations": ops])
        else { return false }
        if (try record()?["pending"] as? [[String: Any]])?.contains(where: { $0["writeId"] as? String == writeId }) == true { return false }
      }
      return (try record()?["pending"] as? [[String: Any]])?.isEmpty == true
    } catch { return false }
  }

  /// Map the wire names to the same envelope that the app hands its atomic writer. The writer
  /// checks the receipt, lineage, revision and canonical clocks under the App Group transaction.
  private static func envelope(_ row: [String: Any]) -> [String: Any]? {
    guard row["status"] as? String == "ready", row["protocol"] as? Int == 2,
          let empty = row["empty"] as? Bool, let settings = row["settings"] as? [String: Any],
          let version = row["settingsVersion"] as? Int, let lineage = row["lineage"] as? String,
          let receipt = row["receipt"] as? [String: Any], let updated = row["settingsServerUpdatedAt"],
          updated is NSNull || updated is String, let writeId = row["writeId"],
          writeId is NSNull || writeId is String else { return nil }
    return ["protocol": 2, "empty": empty, "settings": settings, "version": version, "serverUpdatedAt": updated,
            "lastWriteId": writeId, "lineage": lineage, "receipt": receipt]
  }
}

private struct PopupSyncHTTP {
  let url: URL
  let key: String
  let profile: NativeAccessConfiguration.BackendRouteProfile

  private func post(_ endpoint: URL, token: String?, body: [String: Any]) async throws -> (Int, Data) {
    let config = URLSessionPolicyTransport.configuration()
    config.timeoutIntervalForRequest = 10
    config.timeoutIntervalForResource = 10
    let session = URLSession(configuration: config, delegate: RedirectRefusal(), delegateQueue: nil)
    defer { session.invalidateAndCancel() }
    var request = URLRequest(url: endpoint)
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue(key, forHTTPHeaderField: "apikey")
    if let token { request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
    request.httpBody = try JSONSerialization.data(withJSONObject: body)
    let (data, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse, http.url == endpoint, data.count <= 262_144
    else { throw SharedAuthSession.Failure.unavailable }
    return (http.statusCode, data)
  }

  func settings(_ token: String, _ body: [String: Any]) async throws -> [String: Any] {
    let path = profile == .production ? "functions/v1/sync-settings" : "functions/v1/qa-sandbox-sync-settings"
    let (status, data) = try await post(url.appendingPathComponent(path), token: token, body: body)
    guard status == 200, let row = try JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { throw SharedAuthSession.Failure.unavailable }
    return row
  }

  func renew(_ credential: SharedAuthSession.Credential) async -> SharedAuthSession.Renewal {
    var parts = URLComponents(url: url.appendingPathComponent("auth/v1/token"), resolvingAgainstBaseURL: false)
    parts?.queryItems = [URLQueryItem(name: "grant_type", value: "refresh_token")]
    guard let endpoint = parts?.url, let (status, data) = try? await post(endpoint, token: nil, body: ["refresh_token": credential.refresh]),
          var result = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return .retry }
    if status == 400, let code = (result["error_code"] ?? result["code"]) as? String,
       ["refresh_token_not_found", "refresh_token_already_used", "session_not_found", "session_expired"].contains(code) { return .dead }
    guard status == 200, let token = result["access_token"] as? String,
          let exp = accessJWTPayload(token)?["exp"] as? Double else { return .retry }
    result["expires_at"] = exp
    guard let encoded = try? JSONSerialization.data(withJSONObject: result),
          let raw = String(data: encoded, encoding: .utf8) else { return .retry }
    return .refreshed(raw)
  }
}
