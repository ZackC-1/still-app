import XCTest
import CryptoKit
@testable import StillKit

final class NativeAccountAccessTests: XCTestCase {
  let f = AppleRightBindingTests()
  func snapshot(_ proofs: [String], removals: [[String: Any]] = [], status: String = "verified", issuer: Int? = nil) throws -> NativeAccountAccessSnapshot {
    let body: [String: Any] = ["access": ["status": status, "environment": "sandbox", "proofs": proofs,
      "revocations": removals, "issuer_time": issuer ?? f.now]]
    return try NativeAccountAccessSnapshot.parse(JSONSerialization.data(withJSONObject: body), trust: f.trust, holder: f.account)
  }
  func testAccountOnlyProofCommitsAndSurvivesSharedStoreReopen() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: dir) }
    let backing = AtomicSettingsBacking(directory: dir, name: "account")
    let store = SharedEntitlementStore(backing: backing, trust: f.trust)
    let session = try f.verifiedSession()
    let generation = try store.prepareAccountAccess(session, expectedGeneration: 0)
    let proof = try f.envelope(f.claims(holder: f.account).canonical())
    let ack = try store.installAccountAccess(snapshot([proof]), session: session, expectedGeneration: generation, wall: f.now)
    XCTAssertEqual(ack.proofIdentities.count, 1)
    let reopened = SharedEntitlementStore(backing: AtomicSettingsBacking(directory: dir, name: "account"), trust: f.trust)
    let record = try reopened.observeAccess(wall: f.now).0
    XCTAssertEqual(record.accountId, f.account); XCTAssertEqual(record.sessionId, f.sessionID)
    XCTAssertEqual(record.rights.count, 1); XCTAssertEqual(record.appleBindings.count, 0)
    XCTAssertEqual(record.rights.first?.clock?.wallAtReceipt, f.now)
  }
  /// One purchase everywhere: a signed-in account's server-signed right (a web purchase) that the
  /// app committed reaches the Safari extension's read-only lane, scoped to each Safari's extras.
  func testSafariExtensionLaneSeesTheAppBoundAccountRight() throws {
    func states(_ store: SharedEntitlementStore, _ platform: SafariAccessPlatform, paid: Bool = true) throws -> [String: String] {
      let reply = EntitlementBridge.safariExtension(store: store, paidMode: paid, platform: platform, now: { self.f.now + 1 }).handle(.getBenefitAccess)
      let body = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(reply.utf8)) as? [String: Any])
      XCTAssertEqual(body["ok"] as? Bool, true)
      return try XCTUnwrap((body["snapshot"] as? [String: Any])?["states"] as? [String: String])
    }
    let backing = InMemoryBacking(), store = SharedEntitlementStore(backing: backing, trust: f.trust)
    let session = try f.verifiedSession()
    let generation = try store.prepareAccountAccess(session, expectedGeneration: 0)
    // Before any account right: nothing paid is unlocked, and the old default lane agrees.
    XCTAssertFalse(try states(store, .mac).values.contains("purchased"))
    _ = try store.installAccountAccess(snapshot([f.envelope(f.claims(holder: f.account).canonical())]),
      session: session, expectedGeneration: generation, wall: f.now)
    let mac = try states(store, .mac), phone = try states(store, .mobile)
    XCTAssertEqual(Set(mac.filter { $0.value == "purchased" }.keys),
      Set(NativeAppleAccessCapabilities.pro(for: .mac)))
    XCTAssertEqual(mac.filter { $0.value == "purchased" }.count, 12)
    XCTAssertEqual(Set(phone.filter { $0.value == "purchased" }.keys),
      Set(NativeAppleAccessCapabilities.pro(for: .mobile)))
    XCTAssertEqual(phone.filter { $0.value == "purchased" }.count, 9)
    for desktopOnly in NativeAppleAccessCapabilities.safariDesktopLayoutPro { XCTAssertEqual(phone[desktopOnly], "unsupported") }
    // A request-supplied (default, unbound) context never matches the account holder.
    let unbound = EntitlementBridge(store: store, now: { self.f.now + 1 }, readOnly: true,
      accessContext: { NativeAccessContext(paidMode: true, supported: NativeAppleAccessCapabilities.supported(paidMode: true, platform: .mac)) })
    XCTAssertFalse(unbound.handle(.getBenefitAccess).contains("purchased"))
    // The lane stays read-only and paid off is the free snapshot.
    let readonly = EntitlementBridge.safariExtension(store: store, paidMode: true, platform: .mac)
    XCTAssertThrowsError(try readonly.prepareAccountAccess(session, expectedGeneration: generation))
    XCTAssertThrowsError(try readonly.clearAccessAccount())
    XCTAssertFalse(try states(store, .mac, paid: false).values.contains("purchased"))
    // Signing out in the app (account cleared) removes the account right from Safari too.
    _ = try store.changeAccessAccount(nil)
    XCTAssertFalse(try states(store, .mac).values.contains("purchased"))
  }
  func testSafariExtensionLaneIgnoresANewSessionUntilReconciled() throws {
    let store = SharedEntitlementStore(backing: InMemoryBacking(), trust: f.trust)
    let session = try f.verifiedSession()
    let generation = try store.prepareAccountAccess(session, expectedGeneration: 0)
    _ = try store.installAccountAccess(snapshot([f.envelope(f.claims(holder: f.account).canonical())]),
      session: session, expectedGeneration: generation, wall: f.now)
    // A later different verified session (another sign-in) advances the generation: the earlier
    // account proof no longer counts until the app reconciles again under the new session.
    _ = try store.changeAccessSession(accountId: f.account, sessionId: f.right)
    let reply = EntitlementBridge.safariExtension(store: store, paidMode: true, platform: .mac, now: { self.f.now + 1 }).handle(.getBenefitAccess)
    XCTAssertFalse(reply.contains("purchased"))
  }
  func testGenerationRejectsLogoutAndSameAccountReplacementWithoutWriting() throws {
    let backing = InMemoryBacking(), store = SharedEntitlementStore(backing: backing, trust: f.trust)
    let session = try f.verifiedSession()
    let generation = try store.prepareAccountAccess(session, expectedGeneration: 0)
    let value = try snapshot([f.envelope(f.claims(holder: f.account).canonical())])
    _ = try store.changeAccessSession(accountId: f.account, sessionId: f.right)
    let bytes = backing.read()
    XCTAssertThrowsError(try store.installAccountAccess(value, session: session, expectedGeneration: generation, wall: f.now))
    XCTAssertEqual(backing.read(), bytes)
    _ = try store.changeAccessAccount(nil)
    let out = backing.read()
    XCTAssertThrowsError(try store.prepareAccountAccess(session, expectedGeneration: generation))
    XCTAssertEqual(backing.read(), out)
  }
  func testKnownAccountRemovalPreservesLocalAppleAndRejectsStaleReinstallation() throws {
    let store = SharedEntitlementStore(backing: InMemoryBacking(), trust: f.trust)
    let session = try f.verifiedSession()
    let apple = try store.installAppleAccess(f.request(linked: true), nativePurchase: f.native(), session: session, expectedGeneration: 0, wall: f.now)
    let removal: [[String: Any]] = [["right": f.right, "revision": 2]]
    _ = try store.installAccountAccess(snapshot([], removals: removal, status: "none"), session: session, expectedGeneration: apple.generation, wall: f.now)
    XCTAssertEqual(try store.observeAccess(wall: f.now).0.rights.count, 1)
    XCTAssertEqual(try store.observeAppleAccess(wall: f.now).rights.first?.status, "purchased")
    XCTAssertThrowsError(try store.installAccountAccess(snapshot([f.envelope(f.claims(holder: f.account).canonical())]), session: session, expectedGeneration: apple.generation, wall: f.now))
  }
  func testNoListingOrUnknownRemovalDoesNotEraseExistingRights() throws {
    let store = SharedEntitlementStore(backing: InMemoryBacking(), trust: f.trust), session = try f.verifiedSession()
    let generation = try store.prepareAccountAccess(session, expectedGeneration: 0)
    _ = try store.installAccountAccess(snapshot([f.envelope(f.claims(holder: f.account).canonical())]), session: session, expectedGeneration: generation, wall: f.now)
    _ = try store.installAccountAccess(snapshot([], removals: [["right": f.account, "revision": 2]], status: "none"), session: session, expectedGeneration: generation, wall: f.now)
    XCTAssertEqual(try store.observeAccess(wall: f.now).0.rights.count, 1)
  }
  func testUnavailableCommitsKnownRemovalAndPreservesIndependentRightWithoutConfirmingAccount() throws {
    let backing = InMemoryBacking(), store = SharedEntitlementStore(backing: backing, trust: f.trust)
    let session = try f.verifiedSession()
    let generation = try store.prepareAccountAccess(session, expectedGeneration: 0)
    let other = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
    let proofs = try [f.envelope(f.claims(holder: f.account).canonical()),
      f.envelope(f.claims(id: other, holder: f.account).canonical())]
    _ = try store.installAccountAccess(snapshot(proofs), session: session, expectedGeneration: generation, wall: f.now)
    let ack = try store.installAccountAccess(snapshot([], removals: [["right": f.right, "revision": 2]], status: "unavailable"),
      session: session, expectedGeneration: generation, wall: f.now)
    let wire = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(ack)) as? [String: Any])
    XCTAssertNil(wire["offer"])
    XCTAssertEqual(wire["accountStatus"] as? String, "unavailable")
    XCTAssertEqual(wire["status"] as? String, "committed")
    let reopened = SharedEntitlementStore(backing: backing, trust: f.trust)
    let record = try reopened.observeAccess(wall: f.now).0
    XCTAssertEqual(record.rights.count, 1)
    XCTAssertEqual(record.rights.first?.envelope, proofs[1])
    XCTAssertEqual(record.accountRevocations.first?.right, f.right)
    XCTAssertEqual(record.accountRevocations.first?.revision, 2)
  }
  func testForgedWrongHolderAndMalformedSnapshotsCannotWrite() throws {
    XCTAssertThrowsError(try snapshot(["unsigned"]))
    XCTAssertThrowsError(try snapshot([f.envelope(f.claims().canonical())]))
    XCTAssertThrowsError(try snapshot([f.envelope(f.claims(holder: f.right).canonical())]))
    XCTAssertThrowsError(try snapshot([], status: "verified"))
    XCTAssertThrowsError(try snapshot([], removals: [["right": f.right, "revision": true]], status: "none"))
    let duplicate = Data("{\"access\":{\"status\":\"none\",\"status\":\"none\",\"environment\":\"sandbox\",\"proofs\":[],\"revocations\":[],\"issuer_time\":1800000000000}}".utf8)
    XCTAssertThrowsError(try NativeAccountAccessSnapshot.parse(duplicate, trust: f.trust, holder: f.account))
  }
  final class Transport: ProductPolicyTransport, @unchecked Sendable {
    var requests: [URLRequest] = []
    let reply: Data
    init(_ reply: Data) { self.reply = reply }
    func send(_ request: URLRequest, maxBytes: Int) async throws -> (status: Int, body: Data) {
      requests.append(request); return (200, reply)
    }
  }
  func testNativeRuntimeUsesOnlyCompiledQARouteAndClosedRequest() async throws {
    let proof = try f.envelope(f.claims(holder: f.account).canonical())
    let reply = try JSONSerialization.data(withJSONObject: ["access": ["status": "verified", "environment": "sandbox", "proofs": [proof], "revocations": [], "issuer_time": f.now]])
    let transport = Transport(reply)
    var info: [String: Any] = ["StillAccessEnvironment": "sandbox", "StillBackendRouteProfile": "shared-hosted-sandbox",
      "StillAccessSupabaseURL": "https://project.example", "StillAccessSupabasePublishableKey": "sb_publishable_synthetic",
      "StillAccessTrustKeys": [["kid": "synthetic-access", "publicKeyHex": f.key.publicKey.rawRepresentation.map { String(format: "%02x", $0) }.joined(), "environment": "sandbox", "purpose": "access"]]]
    let runtime = try XCTUnwrap(NativeAccountAccessRuntime(info: info, transport: transport))
    let snapshot = try await runtime.fetch(accessToken: f.token(), session: f.verifiedSession())
    XCTAssertEqual(snapshot.proofs.count, 1)
    let request = try XCTUnwrap(transport.requests.first)
    XCTAssertEqual(request.url?.absoluteString, "https://project.example/functions/v1/qa-sandbox-reconcile-entitlement")
    XCTAssertEqual(String(data: request.httpBody!, encoding: .utf8), "{\"access_schema\":2}")
    XCTAssertEqual(request.httpMethod, "POST"); XCTAssertFalse(request.httpShouldHandleCookies)
    info["StillBackendRouteProfile"] = "production"
    XCTAssertNil(NativeAccountAccessRuntime(info: info, transport: transport))
    info.removeValue(forKey: "StillBackendRouteProfile")
    XCTAssertNil(NativeAccountAccessRuntime(info: info, transport: transport))
    XCTAssertEqual(transport.requests.count, 1)
  }
  func testPairedAppleAccountInstallCannotBypassScopedRemoval() throws {
    let backing = InMemoryBacking(), store = SharedEntitlementStore(backing: backing, trust: f.trust)
    let session = try f.verifiedSession()
    let ack = try store.installAppleAccess(f.request(linked: true), nativePurchase: f.native(), session: session, expectedGeneration: 0, wall: f.now)
    _ = try store.installAccountAccess(snapshot([], removals: [["right": f.right, "revision": 2]], status: "none"), session: session, expectedGeneration: ack.generation, wall: f.now)
    let bytes = backing.read()
    XCTAssertThrowsError(try store.installAppleAccess(f.request(linked: true), nativePurchase: f.native(), session: session, expectedGeneration: ack.generation, wall: f.now))
    XCTAssertEqual(backing.read(), bytes)
    XCTAssertEqual(try store.observeAppleAccess(wall: f.now).rights.first?.status, "purchased")
  }
  func testOptionalAccountRevocationGrammarPreservesOldRecordsAndRejectsMalformed() throws {
    let encoder = JSONEncoder(), decoder = JSONDecoder()
    let old = try encoder.encode(AccessCacheRecord())
    XCTAssertEqual(try decoder.decode(AccessCacheRecord.self, from: old).accountRevocations, [])
    let raw = try XCTUnwrap(JSONSerialization.jsonObject(with: old) as? [String: Any])
    for bad: Any in [NSNull(), [["holder": f.account, "right": f.right, "revision": true]], [["holder": f.account, "right": f.right, "revision": 1, "extra": true]], Array(repeating: ["holder": f.account, "right": f.right, "revision": 1] as [String: Any], count: 65)] {
      var record = raw; record["accountRevocations"] = bad
      XCTAssertThrowsError(try decoder.decode(AccessCacheRecord.self, from: JSONSerialization.data(withJSONObject: record)))
    }
  }
  func testSnapshotFailureRollsBackEarlierCanonicalRemoval() throws {
    let backing = InMemoryBacking(), store = SharedEntitlementStore(backing: backing, trust: f.trust), session = try f.verifiedSession()
    let generation = try store.prepareAccountAccess(session, expectedGeneration: 0)
    let good = try f.envelope(f.claims(holder: f.account).canonical())
    let other = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
    let otherProof = try f.envelope(f.claims(id: other, holder: f.account).canonical())
    _ = try store.installAccountAccess(snapshot([good, otherProof]), session: session, expectedGeneration: generation, wall: f.now)
    let bytes = backing.read()
    // The signed higher revision has an older validation time, so the all-or-nothing upsert fails.
    let backwards = try f.envelope(f.claims(2, at: f.now - 1, holder: f.account).canonical())
    let mutation = try snapshot([backwards], removals: [["right": other, "revision": 2]])
    XCTAssertThrowsError(try store.installAccountAccess(mutation, session: session, expectedGeneration: generation, wall: f.now))
    XCTAssertEqual(backing.read(), bytes)
  }
  func testStaleIssuerAndMixedProofFailuresAreAtomic() throws {
    let backing = InMemoryBacking(), store = SharedEntitlementStore(backing: backing, trust: f.trust), session = try f.verifiedSession()
    let generation = try store.prepareAccountAccess(session, expectedGeneration: 0), bytes = backing.read()
    let proof = try f.envelope(f.claims(holder: f.account).canonical())
    XCTAssertThrowsError(try store.installAccountAccess(snapshot([proof]), session: session, expectedGeneration: generation, wall: f.now + 300001))
    XCTAssertEqual(backing.read(), bytes)
  }
}

extension NativeAccountAccessTests {
  func testDatedResponseValidatesOfferAndTrialBeforeDurableInstall() throws {
    let end = f.now + 12 * 86_400_000
    let claims = AccessClaims(schema: 2, issuer: "still-access", environment: "sandbox", audience: "still-app",
      kind: .trialAccount, provenance: .serverTrial, right: f.right, holder: f.account, product: "still-pro-v3",
      benefits: stillProV3Benefits, ownership_revision: 1, verified_at: f.now, expires_at: end, term: .trial)
    let trial = try f.envelope(claims.canonical(), domain: "still-access-proof-v2\n")
    let offer: [String: Any] = ["trial": "running", "apple_backup_trial_enabled": false, "subscription": NSNull()]
    func parse(_ offer: [String: Any], _ proof: String) throws -> NativeAccountAccessSnapshot {
      let access: [String: Any] = ["schema": 2, "status": "verified", "environment": "sandbox", "proofs": [proof],
        "revocations": [], "issuer_time": f.now, "offer": offer]
      return try NativeAccountAccessSnapshot.parse(JSONSerialization.data(withJSONObject: ["access": access]), trust: f.trust, holder: f.account)
    }
    let reply = try parse(offer, trial)
    XCTAssertEqual(reply.offer?.trial, .running)
    let store = SharedEntitlementStore(backing: InMemoryBacking(), trust: f.trust)
    let session = try f.verifiedSession()
    let generation = try store.prepareAccountAccess(session, expectedGeneration: 0)
    let commit = try store.installAccountAccess(reply, session: session, expectedGeneration: generation, wall: f.now)
    let wire = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(commit)) as? [String: Any])
    let published = try XCTUnwrap(wire["offer"] as? NSDictionary)
    XCTAssertEqual(published, offer as NSDictionary)
    XCTAssertTrue(published["subscription"] is NSNull)
    XCTAssertEqual(try store.observeAccess(wall: end - 1).1.first?.validPaid, true)
    XCTAssertEqual(try store.observeAccess(wall: end).1.first?.validPaid, false)
    _ = try store.changeAccessAccount(nil)
    XCTAssertTrue(try store.observeAccess(wall: end).0.rights.isEmpty)
    XCTAssertThrowsError(try parse(offer, f.envelope(f.claims(holder: f.account).canonical())))
    XCTAssertThrowsError(try snapshot([trial]))
    var changed = offer
    changed["trial"] = "unexpected"
    XCTAssertThrowsError(try parse(changed, trial))
    changed = offer
    changed["subscription"] = ["store": "apple", "term": "monthly", "auto_renew": true, "billing_retry": false, "expires_at": end] as [String: Any]
    let withSubscription = try XCTUnwrap(parse(changed, trial).offer)
    XCTAssertEqual(withSubscription.subscription?.term, .monthly)
    XCTAssertEqual(try JSONSerialization.jsonObject(with: JSONEncoder().encode(withSubscription)) as? NSDictionary, changed as NSDictionary)
    changed["private"] = true
    XCTAssertThrowsError(try parse(changed, trial))
  }
}

extension NativeAccountAccessTests {
  private var trialEnd: Int { f.now + 12 * 86_400_000 }
  private var trialContext: NativeAccessContext {
    NativeAccessContext(paidMode: true, supported: NativeAppleAccessCapabilities.supported(paidMode: true, platform: .mac),
      accountId: f.account, sessionId: f.sessionID, sessionKnown: true, evidenceStatus: "none")
  }

  private func accountStore(_ terms: [AccessTerm]) throws -> SharedEntitlementStore {
    let store = SharedEntitlementStore(backing: InMemoryBacking(), trust: f.trust)
    let generation = try store.prepareAccountAccess(f.verifiedSession(), expectedGeneration: 0)
    for (index, term) in terms.enumerated() {
      let id = String(format: "dddddddd-dddd-4ddd-8ddd-%012d", index)
      let kind: AccessKind = term == .lifetime ? .paidAccount : term == .trial ? .trialAccount : .subscriptionAccount
      let claims = AccessClaims(schema: 2, issuer: "still-access", environment: "sandbox", audience: "still-app",
        kind: kind, provenance: term == .trial ? .serverTrial : .providerVerified, right: id, holder: f.account,
        product: "still-pro-v3", benefits: stillProV3Benefits, ownership_revision: 1, verified_at: f.now,
        expires_at: term == .lifetime ? f.now + paidAccessWindowMilliseconds : trialEnd, term: term)
      let proof = try VerifiedAccessProof.verify(f.envelope(claims.canonical(), domain: "still-access-proof-v2\n"), trust: f.trust)
      _ = try store.installAccess(proof, generation: generation, issuerNow: f.now, wall: f.now, localRights: [])
    }
    return store
  }

  func testResolvedTermsMatchSharedLiteralSnapshots() throws {
    var root = URL(fileURLWithPath: #filePath)
    for _ in 0..<6 { root.deleteLastPathComponent() }
    let data = try Data(contentsOf: root.appendingPathComponent("tests/access-proof/benefit-snapshots.json"))
    let expected = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [NSDictionary])
    let cases: [([AccessTerm], Int)] = [([.lifetime], f.now), ([.trial], f.now), ([.subscription], f.now),
      ([], f.now), ([.trial], trialEnd), ([.subscription], trialEnd)]
    XCTAssertEqual(expected.count, cases.count)
    for ((terms, wall), literal) in zip(cases, expected) {
      let snapshot = try accountStore(terms).observeBenefits(wall: wall, context: trialContext).1
      let encoded = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(snapshot)) as? NSDictionary)
      XCTAssertEqual(encoded, literal)
    }
  }

  func testPrecedenceAndLiveDeadlineCrossings() throws {
    for terms: [AccessTerm] in [[.subscription, .trial, .lifetime], [.lifetime, .trial, .subscription]] {
      let held = try accountStore(terms).observeBenefits(wall: f.now, context: trialContext).1
      XCTAssertEqual(held.term, .lifetime)
      XCTAssertNil(held.endsAt)
    }
    for terms: [AccessTerm] in [[.trial, .subscription], [.subscription, .trial]] {
      let held = try accountStore(terms).observeBenefits(wall: f.now, context: trialContext).1
      XCTAssertEqual(held.term, .subscription)
      XCTAssertEqual(held.endsAt, trialEnd)
    }
    let store = try accountStore([.trial])
    let day27 = trialEnd - 4 * 86_400_000
    XCTAssertEqual(try store.observeBenefits(wall: day27 - 23, context: trialContext).1.refreshAfterMs, 23)
    XCTAssertEqual(try store.observeBenefits(wall: day27, context: trialContext).1.refreshAfterMs, 60_000)
    XCTAssertEqual(try store.observeBenefits(wall: trialEnd - 1, context: trialContext).1.refreshAfterMs, 1)
    let ended = try store.observeBenefits(wall: trialEnd, context: trialContext).1
    XCTAssertEqual(ended.term, .trial)
    XCTAssertEqual(ended.endsAt, trialEnd)
    XCTAssertFalse(ended.states.values.contains("purchased"))
    XCTAssertEqual(ended.states["youtube.shorts"], "free")
    XCTAssertFalse(ended.accountHoldsPro)
    XCTAssertNil(try accountStore([.lifetime]).observeBenefits(wall: f.now + paidAccessWindowMilliseconds,
      context: trialContext).1.term)
  }

  func testDisplayFactsRespectSessionRevocationAndClockUncertainty() throws {
    let store = try accountStore([.trial])
    for displayed: AccountSyncStatusStore.DisplayedAccount in [.signedOut, .unreadable, .account(f.right)] {
      let snapshot = try store.observeBoundBenefits(wall: f.now, displayed: displayed, paidMode: true)
      XCTAssertNil(snapshot.term)
      XCTAssertNil(snapshot.endsAt)
      XCTAssertFalse(snapshot.accountHoldsPro)
    }
    let mine = try store.observeBoundBenefits(wall: f.now, displayed: .account(f.account), paidMode: true)
    XCTAssertEqual(mine.term, .trial)
    _ = try store.changeAccessSession(accountId: f.account, sessionId: f.right)
    XCTAssertNil(try store.observeBoundBenefits(wall: f.now, displayed: .account(f.account), paidMode: true).term)
    let revoked = try accountStore([.subscription])
    let cached = try revoked.observeAccess(wall: f.now)
    let proof = try XCTUnwrap(cached.1.first?.proof)
    _ = try revoked.revokeAccess(right: proof.claims.right, revision: 1, generation: cached.0.generation)
    XCTAssertNil(try revoked.observeBenefits(wall: f.now, context: trialContext).1.term)
    XCTAssertNil(try revoked.observeBenefits(wall: trialEnd, context: trialContext).1.term)
    let paused = try accountStore([.trial])
    XCTAssertNil(try paused.observeBenefits(wall: f.now - 1, context: trialContext).1.term)
    XCTAssertNil(try paused.observeBenefits(wall: trialEnd, context: trialContext).1.term)
  }
}
