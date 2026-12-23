import Foundation
import CryptoKit

public enum AccessProofFailure: Error { case invalid, unsupported, verificationRequired }
public let paidAccessWindowMilliseconds = 2_592_000_000
public let stillProV3Benefits = [
  "facebook.sponsored", "facebook.stories", "facebook.videos",
  "instagram.explore", "instagram.stories", "instagram.suggested", "instagram.threads",
  "youtube.autoplay", "youtube.comments", "youtube.endscreen", "youtube.livechat", "youtube.related"
]

public struct AccessTrust {
  public struct Key {
    public let kid: String
    public let publicKey: Data
    public let environment: String
    public init(kid: String, publicKey: Data, environment: String) {
      self.kid = kid; self.publicKey = publicKey; self.environment = environment
    }
  }
  public let environment: String
  public let keys: [Key]
  public let protectedProduct: String?
  public let protectedBenefits: [String]
  public init(environment: String, keys: [Key], protectedProduct: String? = nil, protectedBenefits: [String] = []) {
    self.environment = environment; self.keys = keys
    self.protectedProduct = protectedProduct; self.protectedBenefits = protectedBenefits
  }
}

public enum AccessTerm: String, Codable { case lifetime, trial, subscription }
public enum AccessKind: String, Codable {
  case paidAccount = "paid_account"
  case paidAppleLocal = "paid_apple_local"
  case protectedLocal = "protected_local"
  case protectedAccount = "protected_account"
  case trialAccount = "trial_account"
  case subscriptionAccount = "subscription_account"
  case subscriptionAppleLocal = "subscription_apple_local"
}
public enum AccessProvenance: String, Codable {
  case providerVerified = "provider_verified"
  case ownerAttestedLegacyPaid = "owner_attested_legacy_paid"
  case legacyFreeVerified = "legacy_free_verified"
  case freeSelfDeclaration = "free_self_declaration"
  case serverTrial = "server_trial"
}

public struct AccessClaims: Codable, Equatable {
  public let schema: Int
  public let issuer: String
  public let environment: String
  public let audience: String
  public let kind: AccessKind
  public let provenance: AccessProvenance
  public let right: String
  public let holder: String
  public let product: String
  public let benefits: [String]
  public let ownership_revision: Int
  public let verified_at: Int
  public let expires_at: Int?
  public var term: AccessTerm? = nil
  public var isPaidAccount: Bool { kind == .paidAccount || kind == .subscriptionAccount || kind == .trialAccount }
  public var isPaidAppleLocal: Bool { kind == .paidAppleLocal || kind == .subscriptionAppleLocal }
  public var isPaid: Bool { isPaidAccount || isPaidAppleLocal }
  public var isAccount: Bool { isPaidAccount || kind == .protectedAccount }
  var validScope: Bool {
    switch (schema, kind, provenance, term) {
    case (1, .paidAccount, .providerVerified, nil), (1, .paidAccount, .ownerAttestedLegacyPaid, nil),
         (1, .paidAppleLocal, .providerVerified, nil), (1, .protectedLocal, .legacyFreeVerified, nil),
         (1, .protectedAccount, .legacyFreeVerified, nil), (1, .protectedAccount, .freeSelfDeclaration, nil),
         (2, .paidAccount, .providerVerified, .lifetime), (2, .subscriptionAccount, .providerVerified, .subscription),
         (2, .trialAccount, .serverTrial, .trial): return true
    case (2, .paidAppleLocal, .providerVerified, .lifetime), (2, .subscriptionAppleLocal, .providerVerified, .subscription):
      return holder == right
    default: return false
    }
  }
  var validExpiry: Bool {
    guard let end = expires_at, accessInteger(end), accessInteger(verified_at) else { return false }
    let span = end - verified_at
    return schema == 1 ? span == paidAccessWindowMilliseconds : span > 0 && span <= paidAccessWindowMilliseconds
  }

  public func canonical() -> String {
    let quotedBenefits = benefits.map { "\"\($0)\"" }.joined(separator: ",")
    let base = "{\"schema\":\(schema),\"issuer\":\"\(issuer)\",\"environment\":\"\(environment)\",\"audience\":\"\(audience)\",\"kind\":\"\(kind.rawValue)\",\"provenance\":\"\(provenance.rawValue)\",\"right\":\"\(right)\",\"holder\":\"\(holder)\",\"product\":\"\(product)\",\"benefits\":[\(quotedBenefits)],\"ownership_revision\":\(ownership_revision),\"verified_at\":\(verified_at)"
    let dated = term.map { ",\"term\":\"\($0.rawValue)\"" } ?? ""
    return base + dated + (isPaid ? ",\"expires_at\":\(expires_at ?? -1)}" : "}")
  }
}

/// Construction is restricted to the cryptographic verifier; no Boolean/receipt stamp becomes
/// a paid proof. Holder matching additionally requires current account or verified native mapping.
public struct VerifiedAccessProof {
  public let claims: AccessClaims
  public let envelope: String
  public let identity: String
  private init(claims: AccessClaims, envelope: String, identity: String) {
    self.claims = claims; self.envelope = envelope; self.identity = identity
  }

  @available(macOS 10.15, *)
  public static func verify(_ text: String, trust: AccessTrust) throws -> VerifiedAccessProof {
    let signed = try verifySignedAccessPayload(text, trust: trust)
    let payload = signed.payload
    guard let decoded = String(data: payload, encoding: .utf8),
      let dictionary = try JSONSerialization.jsonObject(with: payload) as? [String: Any]
    else { throw AccessProofFailure.invalid }
    if let schema = dictionary["schema"] as? NSNumber, schema.intValue > 2 { throw AccessProofFailure.unsupported }
    let claims = try JSONDecoder().decode(AccessClaims.self, from: payload)
    let baseKeys = ["schema", "issuer", "environment", "audience", "kind", "provenance", "right", "holder", "product", "benefits", "ownership_revision", "verified_at"]
    let allBenefits = Set(stillProV3Benefits + ["youtube.shorts", "instagram.reels", "facebook.reels", "tiktok.all"])
    guard claims.validScope, claims.issuer == "still-access", claims.environment == trust.environment,
      ["production", "sandbox"].contains(claims.environment), claims.audience == "still-app",
      Set(dictionary.keys) == Set(baseKeys + (claims.schema == 2 ? ["term", "expires_at"] : claims.isPaid ? ["expires_at"] : [])),
      accessUUID(claims.right), accessUUID(claims.holder), accessInteger(claims.ownership_revision), accessInteger(claims.verified_at),
      matches(claims.product, "^[a-z0-9][a-z0-9._-]{0,95}$"), !claims.benefits.isEmpty, claims.benefits.count <= 32,
      claims.benefits == claims.benefits.sorted(), Set(claims.benefits).count == claims.benefits.count,
      claims.benefits.allSatisfy({ allBenefits.contains($0) }), claims.canonical() == decoded else { throw AccessProofFailure.invalid }
    if claims.isPaid {
      guard claims.validExpiry,
        claims.product == "still-pro-v3", claims.benefits.allSatisfy({ stillProV3Benefits.contains($0) }) else { throw AccessProofFailure.invalid }
    } else {
      guard let product = trust.protectedProduct else { throw AccessProofFailure.verificationRequired }
      guard claims.product == product, claims.benefits.allSatisfy({ trust.protectedBenefits.contains($0) }) else { throw AccessProofFailure.invalid }
    }
    return VerifiedAccessProof(claims: claims, envelope: text, identity: signed.identity)
  }

  public func matchesHolder(accountId: String?, localRights: Set<String>) -> Bool {
    claims.isAccount ? accountId == claims.holder : claims.holder == claims.right && localRights.contains(claims.right)
  }
}

/// Shared closed-envelope verification. The distinct signing domains prevent proof/binding substitution.
struct SignedAccessPayload { let payload: Data; let identity: String }
@available(macOS 10.15, *)
func verifySignedAccessPayload(_ text: String, trust: AccessTrust, domain: String? = nil) throws -> SignedAccessPayload {
    guard text.utf8.count <= 6_144, !text.contains("\\"), let bytes = text.data(using: .utf8),
      let raw = try JSONSerialization.jsonObject(with: bytes) as? [String: Any],
      Set(raw.keys) == Set(["payload", "kid", "alg", "signature"]),
      let payloadText = raw["payload"] as? String, let kid = raw["kid"] as? String,
      raw["alg"] as? String == "ed25519", let signatureText = raw["signature"] as? String,
      matches(kid, "^[a-z0-9][a-z0-9._-]{0,95}$") else { throw AccessProofFailure.invalid }
    // JSONSerialization otherwise loses duplicate members. Closed envelope values are ASCII
    // strings without escapes; enumerate original members and require each allowed key once.
    let regex = try NSRegularExpression(pattern: #""([A-Za-z_]+)"\s*:\s*"([A-Za-z0-9_.-]+)""#)
    let members = regex.matches(in: text, range: NSRange(text.startIndex..., in: text))
    let keys = members.compactMap { Range($0.range(at: 1), in: text).map { String(text[$0]) } }
    guard members.count == 4, Set(keys).count == 4, Set(keys) == Set(raw.keys),
      let payload = decodeBase64(payloadText, maximum: 4_096),
      let signature = decodeBase64(signatureText, maximum: 64), signature.count == 64,
      let key = trust.keys.first(where: { $0.kid == kid && $0.environment == trust.environment }), key.publicKey.count == 32,
      let publicKey = try? Curve25519.Signing.PublicKey(rawRepresentation: key.publicKey),
      let decoded = String(data: payload, encoding: .utf8) else { throw AccessProofFailure.invalid }
    // Only canonical proof payloads survive verification. Apple bindings always pass their own domain.
    let signingDomain = domain ?? (decoded.hasPrefix("{\"schema\":2,") ? "still-access-proof-v2\n" : "still-access-proof-v1\n")
    guard publicKey.isValidSignature(signature, for: Data((signingDomain + decoded).utf8)) else { throw AccessProofFailure.invalid }
    return SignedAccessPayload(payload: payload, identity: kid + ":" + signature.map { String(format: "%02x", $0) }.joined())
}

private func matches(_ text: String, _ pattern: String) -> Bool { text.range(of: pattern, options: .regularExpression) != nil }
func accessInteger(_ value: Int) -> Bool { value >= 0 && value <= 9_007_199_254_740_991 }
func accessUUID(_ value: String) -> Bool { matches(value, "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$") }
private func decodeBase64(_ text: String, maximum: Int) -> Data? {
  guard text.utf8.count <= (maximum * 4 + 2) / 3, matches(text, "^[A-Za-z0-9_-]+$"), text.count % 4 != 1 else { return nil }
  let padded = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/") + String(repeating: "=", count: (4 - text.count % 4) % 4)
  guard let data = Data(base64Encoded: padded), data.count <= maximum,
    data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "") == text else { return nil }
  return data
}

public struct PaidAccessClock: Codable, Equatable {
  public let proofIdentity: String
  public let verifiedAt: Int
  public let expiresAt: Int
  public let issuerTimeAtReceipt: Int
  public let wallAtReceipt: Int
  public var highWater: Int
  public var lastWall: Int
  public var expired: Bool
  public var revoked: Bool
  public var paused: Bool

  public static func install(_ proof: VerifiedAccessProof, issuerNow: Int, wall: Int) throws -> PaidAccessClock {
    guard proof.claims.isPaid, accessInteger(issuerNow), accessInteger(wall), issuerNow >= proof.claims.verified_at,
      let expiry = proof.claims.expires_at else { throw AccessProofFailure.invalid }
    return PaidAccessClock(proofIdentity: proof.identity, verifiedAt: proof.claims.verified_at, expiresAt: expiry,
      issuerTimeAtReceipt: issuerNow, wallAtReceipt: wall, highWater: issuerNow, lastWall: wall,
      expired: issuerNow >= expiry, revoked: false, paused: false)
  }

  fileprivate func matches(_ proof: VerifiedAccessProof) -> Bool {
    [verifiedAt, expiresAt, issuerTimeAtReceipt, wallAtReceipt, highWater, lastWall].allSatisfy(accessInteger) &&
      proofIdentity == proof.identity && verifiedAt == proof.claims.verified_at && expiresAt == proof.claims.expires_at &&
      proof.claims.validExpiry && issuerTimeAtReceipt >= verifiedAt && highWater >= issuerTimeAtReceipt && lastWall >= wallAtReceipt
  }

  public mutating func observe(_ proof: VerifiedAccessProof, wall: Int, runningEstimate: Int? = nil) -> Bool {
    guard matches(proof), !expired, !revoked, !paused else { return false }
    guard accessInteger(wall), wall >= lastWall, runningEstimate.map(accessInteger) ?? true else { paused = true; return false }
    // All operands are safe JS integers; their sum remains within Int64. Reject an unsafe result.
    let effective = max(highWater, issuerTimeAtReceipt + wall - wallAtReceipt, runningEstimate ?? 0)
    guard accessInteger(effective), effective >= verifiedAt else { paused = true; return false }
    highWater = effective; lastWall = wall; expired = effective >= expiresAt
    return !expired
  }
}

public struct CachedAccessRight: Codable, Equatable {
  public let envelope: String
  public var clock: PaidAccessClock?
  public let accountGeneration: Int?
  private enum CodingKeys: String, CodingKey { case envelope, clock, accountGeneration }
  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(envelope, forKey: .envelope)
    // The shared TS record grammar requires an explicit null for permanent rights. Synthesized
    // encodeIfPresent would omit these members and turn a valid native read into recovery.
    try c.encode(clock, forKey: .clock)
    try c.encode(accountGeneration, forKey: .accountGeneration)
  }
}
public struct AccessRevocation: Codable, Equatable { public let right: String; public let revision: Int }
public struct AccountAccessRevocation: Codable, Equatable {
  public let holder: String; public let right: String; public let revision: Int
  init(holder: String, right: String, revision: Int) { self.holder = holder; self.right = right; self.revision = revision }
  private struct Key: CodingKey {
    let stringValue: String; let intValue: Int? = nil
    init?(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { return nil }
  }
  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: Key.self)
    guard Set(c.allKeys.map { $0.stringValue }) == ["holder", "right", "revision"] else { throw AccessProofFailure.invalid }
    holder = try c.decode(String.self, forKey: Key(stringValue: "holder")!)
    right = try c.decode(String.self, forKey: Key(stringValue: "right")!)
    revision = try c.decode(Int.self, forKey: Key(stringValue: "revision")!)
  }
}
/// One app-observed ownership answer, kept so the read-only Safari lane can tell "verifiably no
/// purchase" (locked) from "not known" (verification required). It never grants anything.
/// `none` is true only for a definitive no-purchase answer. Account answers name the holder and
/// the record generation they were observed under; Apple answers leave both null. Written only by
/// paid-mode paths, with every member explicit so a rewrite replaces the stored value whole.
public struct OwnershipEvidence: Codable, Equatable {
  public let none: Bool
  public let observedAt: Int
  public let holder: String?
  public let generation: Int?
  init(none: Bool, observedAt: Int, holder: String? = nil, generation: Int? = nil) {
    self.none = none; self.observedAt = observedAt; self.holder = holder; self.generation = generation
  }
  private enum CodingKeys: String, CodingKey { case none, observedAt, holder, generation }
  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    guard c.allKeys.count == 4 else { throw AccessProofFailure.invalid }
    none = try c.decode(Bool.self, forKey: .none)
    observedAt = try c.decode(Int.self, forKey: .observedAt)
    holder = try c.decodeIfPresent(String.self, forKey: .holder)
    generation = try c.decodeIfPresent(Int.self, forKey: .generation)
    guard accessInteger(observedAt), holder.map(accessUUID) ?? true, generation.map(accessInteger) ?? true,
      (holder == nil) == (generation == nil) else { throw AccessProofFailure.invalid }
  }
  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(none, forKey: .none); try c.encode(observedAt, forKey: .observedAt)
    try c.encode(holder, forKey: .holder); try c.encode(generation, forKey: .generation)
  }
}
/// How long a definitive no-purchase answer keeps Safari's Still Pro rows "locked" rather than
/// "verification required". Both grant nothing; the bound only ages out an old answer.
public let ownershipAbsenceWindowMilliseconds = 7 * 24 * 60 * 60 * 1000

public struct AccessCacheRecord: Codable, Equatable {
  public var schema = 1
  public var accountId: String?
  public var generation = 0
  public var sessionId: String?
  public var localProtectionUnavailable = false
  public var appleBindings: [CachedAppleRightBinding] = []
  public var rights: [CachedAccessRight] = []
  public var revocations: [AccessRevocation] = []
  public var accountRevocations: [AccountAccessRevocation] = []
  public var localProtection: LocalProtectionRecord?
  /// Paid-mode ownership answers (see `OwnershipEvidence`); absent on every older record.
  public var appleEvidence: OwnershipEvidence?
  public var accountEvidence: OwnershipEvidence?
  public init() {}
  private enum CodingKeys: String, CodingKey { case schema, accountId, generation, sessionId, rights, revocations, accountRevocations, localProtection, appleBindings, appleEvidence, accountEvidence }
  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    schema = try c.decode(Int.self, forKey: .schema)
    accountId = try c.decodeIfPresent(String.self, forKey: .accountId)
    generation = try c.decode(Int.self, forKey: .generation)
    sessionId = try c.decodeIfPresent(String.self, forKey: .sessionId)
    rights = try c.decode([CachedAccessRight].self, forKey: .rights)
    revocations = try c.decode([AccessRevocation].self, forKey: .revocations)
    accountRevocations = c.contains(.accountRevocations) ? try c.decode([AccountAccessRevocation].self, forKey: .accountRevocations) : []
    guard accountRevocations.count <= 64, accountRevocations.allSatisfy({ accessUUID($0.holder) && accessUUID($0.right) && accessInteger($0.revision) }),
      Set(accountRevocations.map { $0.holder + ":" + $0.right }).count == accountRevocations.count else { throw AccessProofFailure.invalid }
    appleBindings = try c.decodeIfPresent([CachedAppleRightBinding].self, forKey: .appleBindings) ?? []
    // Malformed evidence is only unknown evidence; it never makes the signed rights unreadable.
    appleEvidence = (try? c.decodeIfPresent(OwnershipEvidence.self, forKey: .appleEvidence))
    accountEvidence = (try? c.decodeIfPresent(OwnershipEvidence.self, forKey: .accountEvidence))
    if c.contains(.localProtection), !(try c.decodeNil(forKey: .localProtection)) {
      localProtection = try? c.decode(LocalProtectionRecord.self, forKey: .localProtection)
      localProtectionUnavailable = !(localProtection?.valid ?? false)
      if localProtectionUnavailable { localProtection = nil }
    }
  }
  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(schema, forKey: .schema); try c.encode(accountId, forKey: .accountId)
    try c.encode(generation, forKey: .generation); try c.encode(sessionId, forKey: .sessionId)
    try c.encode(rights, forKey: .rights)
    try c.encode(revocations, forKey: .revocations)
    if !accountRevocations.isEmpty { try c.encode(accountRevocations, forKey: .accountRevocations) }
    if !appleBindings.isEmpty { try c.encode(appleBindings, forKey: .appleBindings) }
    try c.encodeIfPresent(localProtection, forKey: .localProtection)
    try c.encodeIfPresent(appleEvidence, forKey: .appleEvidence)
    try c.encodeIfPresent(accountEvidence, forKey: .accountEvidence)
  }
}

public enum BenefitAccess: String { case free, purchased, protected, checking, verification_required, locked, unsupported }
public struct ScopedAccessEvidence { public let proof: VerifiedAccessProof; public let validPaid: Bool; public let revoked: Bool }
public func resolveBenefitAccess(_ benefit: String, evidence: [ScopedAccessEvidence], paidMode: Bool,
  supported: Bool, free: Bool, accountId: String?, localRights: Set<String>, evidenceStatus: String, localProtection: LocalProtectionRecord? = nil) -> BenefitAccess {
  if !supported { return .unsupported }
  if !paidMode || free { return .free }
  var unresolved = false; var protectedRight = false
  for item in evidence where item.proof.matchesHolder(accountId: accountId, localRights: localRights) && !item.revoked && item.proof.claims.benefits.contains(benefit) {
    if item.proof.claims.isPaid { if item.validPaid { return .purchased }; unresolved = true }
    else { protectedRight = true }
  }
  if let local = localProtection {
    if !local.valid { unresolved = true }
    else if local.grant?.benefits.contains(benefit) == true { protectedRight = true }
    else if local.grant == nil { unresolved = true }
  }
  if protectedRight { return .protected }
  if unresolved || evidenceStatus == "unknown" { return .verification_required }
  return evidenceStatus == "checking" ? .checking : .locked
}

/// Native host context only. No request body carries account, transaction mapping, time or mode.
/// Missing verified session/local mapping stays unknown; SDK/receipt Booleans cannot fill it.
public struct NativeAccessContext {
  public let paidMode: Bool
  public let supported: Set<String>
  public let accountId: String?
  public let sessionId: String?
  public let sessionKnown: Bool
  public let localRights: Set<String>
  public let evidenceStatus: String
  public init(paidMode: Bool = MonetizationConfig.paidTierEnabled,
              supported: Set<String> = NativeAppleAccessCapabilities.supported(paidMode: MonetizationConfig.paidTierEnabled),
              accountId: String? = nil, sessionId: String? = nil, sessionKnown: Bool = false,
              localRights: Set<String> = [], evidenceStatus: String = "unknown") {
    self.paidMode = paidMode; self.supported = supported
    self.accountId = accountId; self.sessionId = sessionId; self.sessionKnown = sessionKnown
    self.localRights = localRights; self.evidenceStatus = evidenceStatus
  }
}
public struct BenefitAccessSnapshot: Encodable {
  public let schema = 1
  public let generation: Int
  public let states: [String: String]
  public let refreshAfterMs: Int?
  public let independentProtection: [String]
  /// Display only. An expired trial or subscription keeps its signed end and grants no benefits.
  public let term: AccessTerm?
  public let endsAt: Int?
  /// ISS-0105 (owner, 22 Oct), display only: it authorizes nothing. True only when the record's
  /// signed-in account itself holds Still Pro (`accountHoldsStillPro`), so the Safari popup and
  /// Settings page read "Still Pro User" rather than "Still Pro on this device".
  public let accountHoldsPro: Bool
  /// The account that answer is about (the record's signed-in account), or nil when it is false.
  /// Safari keeps a snapshot for up to `refreshAfterMs` while the account line is read fresh, so a
  /// reader shows the tag only when this equals the account it displays: the answer can never
  /// outlive its account.
  public let accountHoldsProFor: String?
  init(generation: Int, states: [String: String], refreshAfterMs: Int?, independentProtection: [String],
       heldBy holder: String?, term: AccessTerm?, endsAt: Int?) {
    self.generation = generation; self.states = states; self.refreshAfterMs = refreshAfterMs
    self.independentProtection = independentProtection
    self.accountHoldsPro = holder != nil; self.accountHoldsProFor = holder
    self.term = term; self.endsAt = endsAt
  }
  private enum CodingKeys: String, CodingKey {
    case schema, generation, states, refreshAfterMs, independentProtection, accountHoldsPro, accountHoldsProFor, term, endsAt
  }
  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(schema, forKey: .schema); try c.encode(generation, forKey: .generation)
    try c.encode(states, forKey: .states); try c.encode(refreshAfterMs, forKey: .refreshAfterMs)
    try c.encode(independentProtection, forKey: .independentProtection)
    try c.encode(accountHoldsPro, forKey: .accountHoldsPro)
    try c.encode(accountHoldsProFor, forKey: .accountHoldsProFor)
    try c.encode(term, forKey: .term); try c.encode(endsAt, forKey: .endsAt)
  }
}

/// ISS-0105, display only. The Swift twin of the app's `readAccountHeldPro`
/// (packages/core/src/native/apple-purchase-authority.ts); keep the two identical, the shared cases
/// in tests/access-proof/account-holds-pro-vectors.json hold them together. True only for a proof
/// in the observed record that verified under this build's trust (`evidence`) as an account-scoped Pro right for
/// exactly the record's signed-in account, installed under the record's current session
/// generation, whose clock is present and not revoked, expired or paused, which carries a Still
/// Pro benefit, has not reached its deadline at `wall`, and is on neither revocation list. That
/// covers an Apple purchase linked to the account and one bought on the web. A device-only
/// (`paid_apple_local`) proof, including a sandbox-review purchase, never counts.
func accountHoldsStillPro(_ record: AccessCacheRecord, evidence: [ScopedAccessEvidence], wall: Int) -> Bool {
  guard let account = record.accountId, accessUUID(account) else { return false }
  return record.rights.contains { cached in
    guard cached.accountGeneration == record.generation, let clock = cached.clock,
      !clock.revoked, !clock.expired, !clock.paused,
      let proof = evidence.first(where: { $0.proof.envelope == cached.envelope })?.proof else { return false }
    let c = proof.claims
    guard c.isPaidAccount, c.holder == account, c.benefits.contains(where: { stillProV3Benefits.contains($0) }),
      let expiry = c.expires_at, wall < expiry else { return false }
    return !record.revocations.contains { $0.right == c.right && $0.revision >= c.ownership_revision } &&
      !record.accountRevocations.contains { $0.holder == c.holder && $0.right == c.right && $0.revision >= c.ownership_revision }
  }
}

private struct DisplayedAccess {
  let term: AccessTerm
  let clock: PaidAccessClock
  var endsAt: Int? { term == .lifetime ? nil : clock.expiresAt }

  private var priority: Int {
    if clock.expired { return 0 }
    switch term { case .lifetime: return 3; case .subscription: return 2; case .trial: return 1 }
  }

  static func strongest(_ record: AccessCacheRecord, evidence: [ScopedAccessEvidence], account: String?,
                        localRights: Set<String>, wall: Int) -> Self? {
    record.rights.compactMap { cached -> Self? in
      guard let clock = cached.clock, !clock.paused, !clock.revoked,
        let item = evidence.first(where: { $0.proof.envelope == cached.envelope }), !item.revoked,
        item.proof.matchesHolder(accountId: account, localRights: localRights),
        item.proof.claims.isPaid, clock.matches(item.proof), wall >= clock.lastWall,
        !item.proof.claims.isAccount || cached.accountGeneration == record.generation
      else { return nil }
      let term = item.proof.claims.term ?? .lifetime
      if clock.expired {
        guard term != .lifetime, clock.highWater >= clock.expiresAt else { return nil }
      } else if !item.validPaid { return nil }
      return Self(term: term, clock: clock)
    }.max { ($0.priority, $0.clock.expiresAt) < ($1.priority, $1.clock.expiresAt) }
  }
}

/// `wall` is the observation's wall clock; without it there is no account provenance.
func resolveAccessSnapshot(_ record: AccessCacheRecord, evidence: [ScopedAccessEvidence], context: NativeAccessContext,
                           wall: Int? = nil, includeAccountMetadata: Bool = true) -> BenefitAccessSnapshot {
  let matchingSession = context.sessionKnown && context.accountId == record.accountId && context.sessionId == record.sessionId
  let status = record.localProtectionUnavailable || evidence.count != record.rights.count ? "unknown" : context.evidenceStatus
  var states: [String: String] = [:]
  for feature in PackagedFeatureRegistry.features {
    states[feature.id] = resolveBenefitAccess(feature.id, evidence: evidence, paidMode: context.paidMode,
      supported: context.supported.contains(feature.id), free: feature.tier == "free",
      accountId: matchingSession ? context.accountId : nil, localRights: context.localRights,
      evidenceStatus: status, localProtection: record.localProtection).rawValue
  }
  let tiktok = PackagedFeatureRegistry.tiktokAlias
  states[tiktok] = resolveBenefitAccess(tiktok, evidence: evidence, paidMode: context.paidMode,
    supported: context.supported.contains(tiktok), free: true, accountId: nil, localRights: [], evidenceStatus: status).rawValue
  var delay: Int? = context.paidMode ? 60_000 : nil
  if context.paidMode {
    for right in record.rights {
      if let clock = right.clock, !clock.expired && !clock.paused && !clock.revoked,
        accessInteger(clock.highWater), accessInteger(clock.expiresAt) {
        delay = min(delay ?? 60_000, max(1, clock.expiresAt - clock.highWater))
      }
    }
  }
  let local = evidence.filter { $0.proof.claims.kind == .protectedLocal }
  let independent = (PackagedFeatureRegistry.featureIDs + [PackagedFeatureRegistry.tiktokAlias]).filter { benefit in
    ["purchased", "protected"].contains(states[benefit] ?? "") && resolveBenefitAccess(benefit, evidence: local,
      paidMode: true, supported: context.supported.contains(benefit), free: false, accountId: nil,
      localRights: context.localRights, evidenceStatus: "unknown", localProtection: record.localProtection) == .protected
  }
  let showAccount = context.paidMode && matchingSession && includeAccountMetadata
  let accountHoldsPro = showAccount && wall.map { accountHoldsStillPro(record, evidence: evidence, wall: $0) } == true
  var displayed: DisplayedAccess?
  if context.paidMode, let wall, accessInteger(wall) {
    displayed = DisplayedAccess.strongest(record, evidence: evidence, account: showAccount ? record.accountId : nil,
      localRights: context.localRights, wall: wall)
    if let displayed, displayed.term == .trial {
      let untilDay27 = displayed.clock.expiresAt - 4 * 86_400_000 - displayed.clock.highWater
      if untilDay27 > 0 { delay = min(delay ?? 60_000, untilDay27) }
    }
  }
  return BenefitAccessSnapshot(generation: record.generation, states: states, refreshAfterMs: delay,
    independentProtection: independent, heldBy: accountHoldsPro ? record.accountId : nil,
    term: displayed?.term, endsAt: displayed?.endsAt)
}
