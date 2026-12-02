import Foundation
import Security

/// A revision lives in the Keychain item's searchable generic attribute. Matching it in
/// SecItemUpdate makes a replacement conditional across processes without holding a file lock.
protocol AuthSessionBacking {
  func read() throws -> AuthSessionEntry?
  func replace(_ previous: UUID?, with entry: AuthSessionEntry) throws -> Bool
}

struct AuthSessionEntry: Codable {
  var revision = UUID()
  var session: String?
  var renewalDeadline: Date?
  var retiredLogin: UUID?
}

struct KeychainAuthSessionBacking: AuthSessionBacking {
  let project: String
  let accessGroup: String
  let installation: Result<UUID, Error>

  // The Keychain can survive an uninstall. Pair its item with a local App Group marker
  // so a fresh installation cannot inherit the previous user's sign-in.
  static func installationID(in directory: URL) throws -> UUID {
    try AtomicSettingsBacking(directory: directory, name: "still-sync-installation").transaction { data in
      if let data {
        guard let text = String(data: data, encoding: .utf8), let id = UUID(uuidString: text) else {
          throw SharedAuthSession.Failure.unavailable
        }
        return id
      }
      let id = UUID()
      data = Data(id.uuidString.utf8)
      return id
    }
  }

  private struct Stored: Codable {
    let installation: UUID
    let entry: AuthSessionEntry
  }

  private var selector: [String: Any] {
    [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "com.chartash.still.sync-session",
     kSecAttrAccount as String: project, kSecAttrAccessGroup as String: accessGroup,
     kSecUseDataProtectionKeychain as String: true]
  }

  func read() throws -> AuthSessionEntry? {
    var q = selector
    q[kSecReturnData as String] = true
    q[kSecReturnAttributes as String] = true
    var result: CFTypeRef?
    let installation = try installation.get()
    for _ in 0..<3 {
      let status = SecItemCopyMatching(q as CFDictionary, &result)
      if status == errSecItemNotFound { return nil }
      guard status == errSecSuccess, let item = result as? [String: Any],
            let data = item[kSecValueData as String] as? Data,
            let stored = try? JSONDecoder().decode(Stored.self, from: data),
            let revision = item[kSecAttrGeneric as String] as? Data,
            revision == Data(stored.entry.revision.uuidString.utf8) else { throw SharedAuthSession.Failure.unavailable }
      if stored.installation == installation { return stored.entry }
      var orphan = selector
      orphan[kSecAttrGeneric as String] = revision
      let removed = SecItemDelete(orphan as CFDictionary)
      guard removed == errSecSuccess || removed == errSecItemNotFound else { throw SharedAuthSession.Failure.unavailable }
    }
    throw SharedAuthSession.Failure.unavailable
  }

  func replace(_ previous: UUID?, with entry: AuthSessionEntry) throws -> Bool {
    var q = selector
    let update: [String: Any] = [kSecValueData as String: try JSONEncoder().encode(Stored(installation: installation.get(), entry: entry)),
                                 kSecAttrGeneric as String: Data(entry.revision.uuidString.utf8)]
    let status: OSStatus
    if let previous {
      q[kSecAttrGeneric as String] = Data(previous.uuidString.utf8)
      status = SecItemUpdate(q as CFDictionary, update as CFDictionary)
      if status == errSecItemNotFound { return false }
    } else {
      q.merge(update) { _, new in new }
      q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
      status = SecItemAdd(q as CFDictionary, nil)
      if status == errSecDuplicateItem { return false }
    }
    guard status == errSecSuccess else { throw SharedAuthSession.Failure.unavailable }
    return true
  }
}

/// Both the app and extension use the same native renewal path. An extension operation only
/// receives credentials inside native code. Only the signed-in host may install or retire a session.
struct SharedAuthSession {
  enum Failure: Error { case unavailable, invalidSession, expired }
  struct Credential {
    let raw: String
    let access: String
    let refresh: String
    let user: UUID
    let login: UUID
    let expires: Date

    init(_ raw: String, issuer: String) throws {
      guard raw.utf8.count <= 65_536, let object = try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any],
            let access = object["access_token"] as? String, let refresh = object["refresh_token"] as? String,
            !refresh.isEmpty, refresh.utf8.count <= 4096, access.utf8.count <= 32_768,
            let userObject = object["user"] as? [String: Any], let userId = userObject["id"] as? String,
            let user = UUID(uuidString: userId) else { throw Failure.invalidSession }
      guard let claims = accessJWTPayload(access),
            claims["iss"] as? String == issuer, let sub = claims["sub"] as? String, UUID(uuidString: sub) == user,
            let sessionId = claims["session_id"] as? String, let login = UUID(uuidString: sessionId),
            let exp = claims["exp"] as? Double, exp.isFinite, exp > 0 else { throw Failure.invalidSession }
      self.raw = raw; self.access = access; self.refresh = refresh
      self.user = user; self.login = login; self.expires = Date(timeIntervalSince1970: exp)
    }
  }

  enum Renewal { case refreshed(String), dead, retry }
  let backing: AuthSessionBacking
  let issuer: String
  let now: () -> Date
  let renew: (Credential) async -> Renewal

  /// A persistent empty entry distinguishes a sign-out from a device awaiting migration.
  func hostWrite(_ raw: String?, expected: UUID?) throws -> Bool {
    let prior = try backing.read()
    guard prior?.revision == expected else { return false }
    let previous = try prior?.session.map { try Credential($0, issuer: issuer) }
    if let raw {
      let incoming = try Credential(raw, issuer: issuer)
      guard prior?.retiredLogin != incoming.login else { throw Failure.invalidSession }
      // Only native rotates an existing login. An SDK metadata save must not restore
      // a consumed refresh token. A fresh sign-in has a different session_id.
      if let previous, previous.login == incoming.login, previous.user == incoming.user {
        guard previous.access == incoming.access, previous.refresh == incoming.refresh,
              previous.raw != incoming.raw, prior?.renewalDeadline == nil else { return true }
        return try backing.replace(expected, with: AuthSessionEntry(session: raw, retiredLogin: prior?.retiredLogin))
      }
    }
    return try backing.replace(expected, with: AuthSessionEntry(session: raw, retiredLogin: previous?.login ?? prior?.retiredLogin))
  }

  func current(renewRevision: UUID? = nil) async throws -> AuthSessionEntry? {
    for _ in 0..<25 {
      let stored = try backing.read()
      guard let entry = stored, let raw = entry.session else { return stored }
      let credential = try Credential(raw, issuer: issuer)
      let time = now()
      if let deadline = entry.renewalDeadline, deadline > time {
        try await Task.sleep(nanoseconds: 100_000_000)
        continue
      }
      if entry.revision != renewRevision && credential.expires.timeIntervalSince(time) > 90 { return entry }
      let claim = AuthSessionEntry(session: raw, renewalDeadline: time.addingTimeInterval(25), retiredLogin: entry.retiredLogin)
      guard try backing.replace(entry.revision, with: claim) else { continue }
      let result = await renew(credential)
      let next: AuthSessionEntry
      switch result {
      case .refreshed(let value):
        let fresh = try Credential(value, issuer: issuer)
        guard fresh.user == credential.user, fresh.login == credential.login, fresh.expires > now() else {
          throw Failure.invalidSession
        }
        next = AuthSessionEntry(session: value, retiredLogin: entry.retiredLogin)
      case .dead: next = AuthSessionEntry(session: nil, retiredLogin: credential.login)
      case .retry: next = AuthSessionEntry(session: raw, retiredLogin: entry.retiredLogin)
      }
      guard try backing.replace(claim.revision, with: next) else { continue }
      if case .retry = result, renewRevision != nil || credential.expires <= now() { throw Failure.unavailable }
      return next
    }
    throw Failure.unavailable
  }
}
