import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as ed from "@noble/ed25519";
import { describe, expect, it, vi } from "vitest";
import { createApplePurchaseAuthority } from "../apple-purchase-authority.js";
import { initialAccessSnapshot } from "../../entitlement/access-policy.js";
import { accessSigningBytes, canonicalAccessClaims, encodeAccessBase64, verifyAccessProof, type AccessTrust } from "../../entitlement/access-proof.js";
import type { NativeAppleAccessObservation, NativeAccountAccessCommit } from "../bridge.js";
import type { AccessClaims } from "@still/shared-types";

const vectors = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../../../../tests/access-proof/vectors.json"), "utf8"));
const localText: string = vectors.vectors.find((v: {name: string}) => v.name === "paid-apple-local").envelope;
const claims: AccessClaims = JSON.parse(Buffer.from(JSON.parse(localText).payload, "base64url").toString());
const trust: AccessTrust = {environment: "sandbox", keys: [{kid: "synthetic-access", publicKeyHex: vectors.publicKeyHex, purpose: "access", environment: "sandbox"}]};

async function setup() {
  const local = await verifyAccessProof(localText, trust);
  if (local.status !== "verified") throw new Error("Invalid test vector");
  const accountClaims: AccessClaims = {...claims, kind: "paid_account", holder: vectors.account};
  const payload = canonicalAccessClaims(accountClaims);
  const accountText = JSON.stringify({payload: encodeAccessBase64(new TextEncoder().encode(payload)), kid: "synthetic-access", alg: "ed25519", signature: encodeAccessBase64(await ed.signAsync(accessSigningBytes(payload), new Uint8Array(32).fill(7)))});
  const account = await verifyAccessProof(accountText, trust);
  if (account.status !== "verified") throw new Error("Invalid account fixture");
  const snapshot = initialAccessSnapshot();
  const ack = {schema: 1 as const, status: "committed" as const, generation: 2, localRight: claims.right,
    ownershipRevision: claims.ownership_revision, verifiedAt: claims.verified_at, expiresAt: claims.expires_at!, localProofIdentity: local.proof.identity, accountProofIdentity: null as string|null};
  const bridge = {
    applePurchaseEvidence: vi.fn(async () => null),
    appleLocalPurchaseEvidence: vi.fn(async () => ({productId: "still_pro_v3" as const, bundleId: "org.example.Still", signedTransaction: "header.payload.signature"})),
    installAppleAccess: vi.fn(async () => ({...ack})),
    observeAppleAccess: vi.fn(async () => ({schema: 1 as const, generation: 2, rights: [{...ack, status: "purchased" as const, linkedAccount: null}]})),
    observeAppleLinkAccess: vi.fn(async (): Promise<NativeAppleAccessObservation> => ({
      schema: 1, generation: 2, rights: [{ ...ack, status: "purchased", linkedAccount: null }],
    })),
    reconcileAccountAccess: vi.fn(async (): Promise<NativeAccountAccessCommit> => ({schema: 1, status: "committed", accountStatus: "verified", generation: 3, accountId: vectors.account as string, sessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", issuerTime: claims.verified_at, proofIdentities: [account.proof.identity]})),
    observeBenefits: vi.fn(async () => snapshot),
  };
  const response = {schema: 1, status: "verified", proofs: [localText], issuerTime: claims.verified_at, localRight: claims.right, nativeBinding: "signed-native-binding"};
  const deps = {trust, bridge, now: () => claims.verified_at + 1,
    verifyLocal: vi.fn(async (): Promise<unknown> => response),
    fulfillLink: vi.fn(async () => ({status: "unavailable"})),
    readVerifiedAccount: vi.fn(async () => ({id: vectors.account as string, emailConfirmed: true})),
    readAccessToken: vi.fn(async () => ({accountId: vectors.account as string, accessToken: "transient-bearer", sessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc"})),
  };
  const authority = createApplePurchaseAuthority(deps);
  const commit = {accountId: vectors.account as string, accountRevision: 1, localProof: local.proof, accountProof: account.proof, issuerTime: claims.verified_at, ownershipRevision: claims.ownership_revision, nativeBinding: "signed-native-binding"};
  return {authority, deps, bridge, response, ack, snapshot, commit};
}

describe("actual Apple signed purchase authority composition", () => {
  it("constructing or reading ownership never fulfills a purchase or associates an account", async () => {
    const h = await setup();
    await h.authority.refreshOwnership();
    expect(h.authority.ownershipRevision()).toBe(claims.ownership_revision);
    expect(h.deps.verifyLocal).not.toHaveBeenCalled();
    expect(h.deps.fulfillLink).not.toHaveBeenCalled();
    expect(h.bridge.installAppleAccess).not.toHaveBeenCalled();
  });
  it("uses current native evidence, verifies the issuer proof, commits and then observes existing native access", async () => {
    const h = await setup();
    expect(await h.authority.verifyLocalPurchase()).toBe(h.snapshot);
    expect(h.deps.verifyLocal).toHaveBeenCalledWith({schema: 1, access_schema: 2, transaction: await h.bridge.appleLocalPurchaseEvidence()});
    expect(h.bridge.installAppleAccess).toHaveBeenCalledWith({nativeBinding: h.response.nativeBinding, localProof: localText, issuerTime: claims.verified_at});
    expect(h.bridge.observeBenefits).toHaveBeenCalledOnce();
    expect(h.deps.readAccessToken).not.toHaveBeenCalled();
  });
  it("matches the signed local subscription to the native product and schema before publishing", async () => {
    const h = await setup();
    const text = vectors.vectors.find((v: { name: string }) => v.name === "subscription-apple-local").envelope;
    const verified = await verifyAccessProof(text, trust);
    if (verified.status !== "verified") throw new Error("Invalid test subscription");
    const proof = verified.proof;
    h.deps.verifyLocal.mockResolvedValue({ ...h.response, schema: 2, proofs: [text] });
    await expect(h.authority.verifyLocalPurchase()).rejects.toThrow("requires verification");
    expect(h.bridge.installAppleAccess).not.toHaveBeenCalled();
    const install = vi.fn(async () => ({ ...h.ack, schema: 2 as const, localProofIdentity: proof.identity, expiresAt: proof.claims.expires_at! }));
    const authority = createApplePurchaseAuthority({ ...h.deps, bridge: { ...h.bridge, installAppleAccess: install,
      appleLocalPurchaseEvidence: async () => ({ ...await h.bridge.appleLocalPurchaseEvidence(), productId: "still_pro_monthly" }),
    } });
    expect(await authority.verifyLocalPurchase()).toBe(h.snapshot);
    expect(install).toHaveBeenCalledOnce();
  });
  it("local family validation uses its dedicated port without account-link evidence or credentials", async () => {
    const h = await setup();
    h.bridge.applePurchaseEvidence.mockImplementation(async () => { throw new Error("Purchased-only link evidence must not run"); });
    expect(await h.authority.verifyLocalPurchase()).toBe(h.snapshot);
    expect(h.bridge.appleLocalPurchaseEvidence).toHaveBeenCalledOnce();
    expect(h.bridge.applePurchaseEvidence).not.toHaveBeenCalled();
    expect(h.deps.readVerifiedAccount).not.toHaveBeenCalled();
    expect(h.deps.readAccessToken).not.toHaveBeenCalled();
    expect(h.deps.fulfillLink).not.toHaveBeenCalled();
    expect(h.bridge.installAppleAccess).toHaveBeenCalledExactlyOnceWith({ nativeBinding: h.response.nativeBinding, localProof: localText, issuerTime: claims.verified_at });
  });
  it.each(["unknown-field", "wrong-right", "wrong-time", "counterfeit-proof", "expired", "missing-evidence"])("refuses %s before native install", async failure => {
    const h = await setup();
    if (failure === "unknown-field") h.deps.verifyLocal.mockResolvedValue({...h.response, entitled: true});
    if (failure === "wrong-right") h.deps.verifyLocal.mockResolvedValue({...h.response, localRight: vectors.account});
    if (failure === "wrong-time") h.deps.verifyLocal.mockResolvedValue({...h.response, issuerTime: claims.verified_at + 1});
    if (failure === "counterfeit-proof") h.deps.verifyLocal.mockResolvedValue({...h.response, proofs: [localText.replace("synthetic-access", "untrusted-access")]});
    if (failure === "expired") h.deps.now = () => claims.expires_at!;
    if (failure === "missing-evidence") h.bridge.appleLocalPurchaseEvidence.mockResolvedValue(null as never);
    // The clock is a captured host dependency, so rebuild when its function changes.
    const authority = createApplePurchaseAuthority(h.deps);
    await expect(authority.verifyLocalPurchase()).rejects.toThrow("requires verification");
    expect(h.bridge.installAppleAccess).not.toHaveBeenCalled();
  });
  it("lets native enforce issuer clock skew instead of refusing a benign issuer-ahead proof", async () => {
    const h = await setup();
    h.deps.now = () => claims.verified_at - 1_000;
    expect(await createApplePurchaseAuthority(h.deps).verifyLocalPurchase()).toBe(h.snapshot);
    expect(h.bridge.installAppleAccess).toHaveBeenCalledOnce();
  });
  it.each(["localRight", "ownershipRevision", "verifiedAt", "localProofIdentity", "accountProofIdentity"])("does not publish native acknowledgement with altered %s", async field => {
    const h = await setup();
    h.bridge.installAppleAccess.mockResolvedValue({...h.ack, [field]: field.endsWith("Identity") ? "wrong" : field === "localRight" ? vectors.account : 999});
    await expect(h.authority.verifyLocalPurchase()).rejects.toThrow("requires verification");
    expect(h.bridge.observeBenefits).not.toHaveBeenCalled();
  });
  it("deliberate linking sends the transient matching bearer and requires both proof identities", async () => {
    const h = await setup();
    h.bridge.installAppleAccess.mockResolvedValue({...h.ack, accountProofIdentity: h.commit.accountProof.identity});
    const result = await h.authority.purchaseLink.commit(h.commit);
    expect(result.accountProofIdentity).toBe(h.commit.accountProof.identity);
    expect(h.bridge.installAppleAccess).toHaveBeenCalledWith({nativeBinding: h.commit.nativeBinding,
      localProof: JSON.stringify(h.commit.localProof.envelope), accountProof: JSON.stringify(h.commit.accountProof.envelope), issuerTime: h.commit.issuerTime, accessToken: "transient-bearer"});
  });
  it("fences same-account sign-out/re-login during token retrieval before install", async () => {
    const h = await setup();
    h.deps.readAccessToken.mockImplementation(async () => {h.authority.invalidateAccount(); return {accountId: vectors.account, accessToken: "transient-bearer", sessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc"};});
    await expect(h.authority.purchaseLink.commit(h.commit)).rejects.toThrow("requires verification");
    expect(h.bridge.installAppleAccess).not.toHaveBeenCalled();
  });
  it("does not publish an old install acknowledgement after account invalidation", async () => {
    const h = await setup();
    h.bridge.installAppleAccess.mockImplementation(async () => {h.authority.invalidateAccount(); return {...h.ack, accountProofIdentity: h.commit.accountProof.identity};});
    await expect(h.authority.purchaseLink.commit(h.commit)).rejects.toThrow("requires verification");
  });
  it("refuses another account token despite a confirmed display account", async () => {
    const h = await setup();
    h.deps.readAccessToken.mockResolvedValue({accountId: claims.right, accessToken: "another-bearer", sessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc"});
    await expect(h.authority.purchaseLink.commit(h.commit)).rejects.toThrow("requires verification");
    expect(h.bridge.installAppleAccess).not.toHaveBeenCalled();
  });
  it("does not silently pick one of multiple historical local rights", async () => {
    const h = await setup();
    h.bridge.observeAppleAccess.mockResolvedValue({schema: 1, generation: 2, rights: [{...h.ack, status: "purchased", linkedAccount: null}, {...h.ack, localRight: vectors.account, status: "purchased", linkedAccount: null}]});
    await expect(h.authority.refreshOwnership()).rejects.toThrow("requires verification");
  });
  it("does not overwrite an acknowledged ownership revision with a delayed older native read", async () => {
    const h = await setup();
    let resolveRead!: (value: Awaited<ReturnType<typeof h.bridge.observeAppleAccess>>) => void;
    h.bridge.observeAppleAccess.mockImplementation(() => new Promise(resolve => {resolveRead = resolve;}));
    const reading = h.authority.refreshOwnership();
    await h.authority.verifyLocalPurchase();
    resolveRead({schema: 1, generation: 2, rights: [{...h.ack, ownershipRevision: 0, status: "purchased", linkedAccount: null}]});
    await reading;
    expect(h.authority.ownershipRevision()).toBe(claims.ownership_revision);
  });
});

describe("native purchaser-only local link eligibility", () => {
  it("uses exact filtered native provenance rather than generic purchased/protected benefits", async () => {
    const h = await setup();
    expect(await h.authority.readLinkEligibility()).toEqual({
      ownershipRevision: claims.ownership_revision,
      linkedAccount: null,
    });
    expect(h.bridge.observeAppleLinkAccess).toHaveBeenCalledOnce();
    expect(h.bridge.observeAppleAccess).not.toHaveBeenCalled();
    expect(h.bridge.observeBenefits).not.toHaveBeenCalled();
    expect(h.deps.verifyLocal).not.toHaveBeenCalled();
    expect(h.bridge.installAppleAccess).not.toHaveBeenCalled();
    expect(h.deps.fulfillLink).not.toHaveBeenCalled();
    expect(h.deps.readVerifiedAccount).not.toHaveBeenCalled();
    expect(h.deps.readAccessToken).not.toHaveBeenCalled();
  });
  it("passes on the account native's current server proof names, without reading the session (ISS-0081)", async () => {
    const h = await setup();
    h.bridge.observeAppleLinkAccess.mockResolvedValue({
      schema: 1,
      generation: 2,
      rights: [{ ...h.ack, status: "purchased", linkedAccount: vectors.account }],
    });
    expect(await h.authority.readLinkEligibility()).toEqual({
      ownershipRevision: claims.ownership_revision,
      linkedAccount: vectors.account,
    });
    expect(h.deps.readVerifiedAccount).not.toHaveBeenCalled();
    expect(h.deps.readAccessToken).not.toHaveBeenCalled();
    expect(h.deps.fulfillLink).not.toHaveBeenCalled();
  });
  it.each([
    "no-local-right",
    "family",
    "account-only",
    "protected",
    "expired",
    "multiple",
  ])("does not link %s provenance", async (kind) => {
    const h = await setup();
    const right = { ...h.ack, status: "purchased" as const, linkedAccount: null };
    const rights =
      kind === "expired"
        ? [{ ...right, status: "verification_required" as const }]
        : kind === "multiple"
          ? [right, { ...right, localRight: vectors.account }]
          : [];
    h.bridge.observeAppleLinkAccess.mockResolvedValue({
      schema: 1,
      generation: 2,
      rights,
    });
    expect(await h.authority.readLinkEligibility()).toBeNull();
    expect(h.deps.fulfillLink).not.toHaveBeenCalled();
  });
  it("a delayed older purchaser observation cannot reopen eligibility after a newer held observation, and is no answer (ISS-0139)", async () => {
    const h = await setup();
    let finish!: (
      value: Awaited<ReturnType<typeof h.bridge.observeAppleLinkAccess>>,
    ) => void;
    h.bridge.observeAppleLinkAccess.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const old = h.authority.readLinkEligibility();
    h.bridge.observeAppleLinkAccess.mockResolvedValue({
      schema: 1,
      generation: 2,
      rights: [],
    });
    expect(await h.authority.readLinkEligibility()).toBeNull();
    finish({
      schema: 1,
      generation: 2,
      rights: [{ ...h.ack, status: "purchased", linkedAccount: null }],
    });
    // Overtaken: not "nothing to link" (which would withdraw a link the page could still make),
    // but no answer at all.
    await expect(old).rejects.toThrow("Apple purchase requires verification");
  });
  it("an acknowledged new proof fences a delayed old purchaser read", async () => {
    const h = await setup();
    let finish!: (
      value: Awaited<ReturnType<typeof h.bridge.observeAppleLinkAccess>>,
    ) => void;
    h.bridge.observeAppleLinkAccess.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const old = h.authority.readLinkEligibility();
    await h.authority.verifyLocalPurchase();
    finish({
      schema: 1,
      generation: 2,
      rights: [{ ...h.ack, status: "purchased", linkedAccount: null }],
    });
    await expect(old).rejects.toThrow("Apple purchase requires verification");
  });
});


describe("Apple account-only authority composition", () => {
  it("reconciles current confirmed account natively then observes the accepted cache without local receipt or linking", async () => {
    const h = await setup();
    expect(await h.authority.refreshAccountAccess()).toBe(h.snapshot);
    expect(h.bridge.reconcileAccountAccess).toHaveBeenCalledExactlyOnceWith("transient-bearer");
    expect(h.bridge.observeBenefits).toHaveBeenCalledOnce();
    expect(h.bridge.appleLocalPurchaseEvidence).not.toHaveBeenCalled();
    expect(h.deps.verifyLocal).not.toHaveBeenCalled();
    expect(h.deps.fulfillLink).not.toHaveBeenCalled();
    expect(h.bridge.installAppleAccess).not.toHaveBeenCalled();
  });
  it("carries offer facts only with a conclusive refresh of the same account", async () => {
    const h = await setup();
    const offer = { trial: "never" as const, subscription: null, apple_backup_trial_enabled: false };
    const commit = { ...await h.bridge.reconcileAccountAccess(), offer };
    h.bridge.reconcileAccountAccess.mockResolvedValue(commit);
    expect(await h.authority.refreshAccountAccess()).toEqual({ ...h.snapshot, offer });
    h.bridge.reconcileAccountAccess.mockResolvedValue({ ...commit, accountStatus: "conflict" });
    expect(await h.authority.refreshAccountAccess()).toBe(h.snapshot);
  });
  it("an empty committed account result observes independent accepted local benefits", async () => {
    const h = await setup();
    h.bridge.reconcileAccountAccess.mockResolvedValue({...await h.bridge.reconcileAccountAccess(), accountStatus: "none", proofIdentities: []});
    expect(await h.authority.refreshAccountAccess()).toBe(h.snapshot);
    expect(h.bridge.installAppleAccess).not.toHaveBeenCalled();
  });
  it("a conflict with accepted account proofs still observes the committed independent benefits", async () => {
    const h = await setup();
    const ack = await h.bridge.reconcileAccountAccess();
    expect(ack.proofIdentities.length).toBeGreaterThan(0);
    h.bridge.reconcileAccountAccess.mockResolvedValue({...ack, accountStatus: "conflict"});
    expect(await h.authority.refreshAccountAccess()).toBe(h.snapshot);
    expect(h.bridge.observeBenefits).toHaveBeenCalledOnce();
    expect(h.bridge.installAppleAccess).not.toHaveBeenCalled();
  });
  it.each(["unavailable", "conflict"] as const)("%s account authority without proofs cannot confirm cached benefits after durable native removals", async accountStatus => {
    const h = await setup();
    const cached = {...h.snapshot, states: {...h.snapshot.states, "youtube.related": "purchased" as const}};
    h.bridge.observeBenefits.mockResolvedValue(cached);
    h.bridge.reconcileAccountAccess.mockResolvedValue({...await h.bridge.reconcileAccountAccess(),
      accountStatus, proofIdentities: []});
    await expect(h.authority.refreshAccountAccess()).rejects.toThrow();
    expect(h.bridge.observeBenefits).toHaveBeenCalledOnce();
    expect(await h.bridge.observeBenefits()).toBe(cached);
    expect(h.bridge.installAppleAccess).not.toHaveBeenCalled();
  });
  it.each(["account", "session", "token", "epoch"])("rejects obsolete %s completion before observing benefits", async changed => {
    const h = await setup();
    h.bridge.reconcileAccountAccess.mockImplementation(async () => {
      if (changed === "token") h.deps.readAccessToken.mockResolvedValue({accountId: vectors.account, accessToken: "replacement-token", sessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc"});
      if (changed === "epoch") h.authority.invalidateAccount();
      return {schema: 1, status: "committed", accountStatus: "none", generation: 3, accountId: changed === "account" ? claims.right : vectors.account, sessionId: changed === "session" ? claims.right : "cccccccc-cccc-4ccc-8ccc-cccccccccccc", issuerTime: claims.verified_at, proofIdentities: []};
    });
    await expect(h.authority.refreshAccountAccess()).rejects.toThrow();
    expect(h.bridge.observeBenefits).not.toHaveBeenCalled();
  });
  it("refuses unconfirmed or absent account before native requests", async () => {
    const h = await setup();
    h.deps.readVerifiedAccount.mockResolvedValue({id: vectors.account, emailConfirmed: false});
    await expect(h.authority.refreshAccountAccess()).rejects.toThrow();
    expect(h.bridge.reconcileAccountAccess).not.toHaveBeenCalled();
  });
  it("does not publish a benefit read that finishes after a same-account replacement", async () => {
    const h = await setup();
    h.bridge.observeBenefits.mockImplementation(async () => { h.authority.invalidateAccount(); return h.snapshot; });
    await expect(h.authority.refreshAccountAccess()).rejects.toThrow();
  });
});

describe("Apple account session that Auth or the SDK has ended", () => {
  const held = (status: "session" | "none" | "unknown") => vi.fn(async () =>
    status === "session" ? {status, accessToken: "held-bearer"} as const : {status} as const);
  it("an SDK with no session ends the app session and asks native nothing", async () => {
    const h = await setup();
    const endSession = vi.fn(async () => {});
    const authority = createApplePurchaseAuthority({...h.deps, readSessionToken: held("none"), endSession});
    await expect(authority.refreshAccountAccess()).rejects.toThrow();
    expect(endSession).toHaveBeenCalledOnce();
    expect(h.deps.readVerifiedAccount).not.toHaveBeenCalled();
    expect(h.bridge.reconcileAccountAccess).not.toHaveBeenCalled();
  });
  it.each([["refused", null], ["threw", "throw"]] as const)("an account the SDK %s to confirm hands the held bearer to native, which alone decides", async (_label, outcome) => {
    const h = await setup();
    const endSession = vi.fn(async () => {});
    if (outcome === "throw") h.deps.readVerifiedAccount.mockRejectedValue(new Error("offline or refused"));
    else h.deps.readVerifiedAccount.mockResolvedValue(null as never);
    h.bridge.reconcileAccountAccess.mockRejectedValue(new Error("still: account session ended"));
    const authority = createApplePurchaseAuthority({...h.deps, readSessionToken: held("session"), endSession});
    await expect(authority.refreshAccountAccess()).rejects.toThrow();
    expect(h.bridge.reconcileAccountAccess).toHaveBeenCalledExactlyOnceWith("held-bearer");
    expect(endSession).not.toHaveBeenCalled();
    expect(h.bridge.observeBenefits).not.toHaveBeenCalled();
  });
  it("an unreadable SDK session neither ends the session nor asks native", async () => {
    const h = await setup();
    const endSession = vi.fn(async () => {});
    h.deps.readVerifiedAccount.mockRejectedValue(new Error("offline"));
    const authority = createApplePurchaseAuthority({...h.deps, readSessionToken: held("unknown"), endSession});
    await expect(authority.refreshAccountAccess()).rejects.toThrow();
    expect(endSession).not.toHaveBeenCalled();
    expect(h.bridge.reconcileAccountAccess).not.toHaveBeenCalled();
  });
  it("an account change during the bearer read does nothing", async () => {
    const h = await setup();
    const endSession = vi.fn(async () => {});
    const authority = createApplePurchaseAuthority({...h.deps, endSession,
      readSessionToken: vi.fn(async () => { authority.invalidateAccount(); return {status: "none"} as const; })});
    await expect(authority.refreshAccountAccess()).rejects.toThrow();
    expect(endSession).not.toHaveBeenCalled();
  });
  it("a held session that confirms reconciles exactly as before", async () => {
    const h = await setup();
    const authority = createApplePurchaseAuthority({...h.deps, readSessionToken: held("session"), endSession: vi.fn(async () => {})});
    expect(await authority.refreshAccountAccess()).toBe(h.snapshot);
    expect(h.bridge.reconcileAccountAccess).toHaveBeenCalledExactlyOnceWith("transient-bearer");
  });
});

describe("revoked session in the production SDK order", () => {
  it("still hands the held bearer to native when the SDK announces sign-out before rejecting", async () => {
    const h = await setup();
    const endSession = vi.fn(async () => {});
    // supabase-js getUser on session_not_found removes the session and fires SIGNED_OUT (which the
    // app maps to invalidateAccount) before the call rejects.
    const authority = createApplePurchaseAuthority({...h.deps, endSession,
      readSessionToken: vi.fn(async () => ({status: "session", accessToken: "held-bearer"}) as const),
      readVerifiedAccount: vi.fn(async () => { authority.invalidateAccount(); throw new Error("session_not_found"); })});
    h.bridge.reconcileAccountAccess.mockRejectedValue(new Error("still: account session ended"));
    await expect(authority.refreshAccountAccess()).rejects.toThrow();
    expect(h.bridge.reconcileAccountAccess).toHaveBeenCalledExactlyOnceWith("held-bearer");
    expect(h.bridge.observeBenefits).not.toHaveBeenCalled();
    expect(endSession).not.toHaveBeenCalled();
  });
});

// ISS-0105: positive provenance for the "Still Pro User" tag. Only the account's own verified
// paid_account proof in native's committed record counts; device-only proof or any doubt is false.
describe("readAccountHeldPro (display only)", () => {
  const ACCOUNT = vectors.account as string;
  async function proofs() {
    const sign = async (c: AccessClaims) => {
      const payload = canonicalAccessClaims(c);
      return JSON.stringify({payload: encodeAccessBase64(new TextEncoder().encode(payload)), kid: "synthetic-access", alg: "ed25519",
        signature: encodeAccessBase64(await ed.signAsync(accessSigningBytes(payload), new Uint8Array(32).fill(7)))});
    };
    return { account: await sign({...claims, kind: "paid_account", holder: ACCOUNT}), local: localText,
      otherHolder: await sign({...claims, kind: "paid_account", holder: "dddddddd-dddd-4ddd-8ddd-dddddddddddd"}) };
  }
  const clock = (overrides: Partial<{ revoked: boolean; expired: boolean; paused: boolean }> = {}) => ({
    proofIdentity: "x", verifiedAt: claims.verified_at, expiresAt: claims.expires_at!, issuerTimeAtReceipt: claims.verified_at,
    wallAtReceipt: 1, highWater: claims.verified_at, lastWall: 1, expired: false, revoked: false, paused: false, ...overrides,
  });
  async function read(record: unknown, account = ACCOUNT) {
    const h = await setup();
    const bridge = { ...h.bridge, observeAccess: vi.fn(async () => record as never) };
    return createApplePurchaseAuthority({ ...h.deps, bridge }).readAccountHeldPro(account);
  }
  const record = (rights: unknown[], extra: Record<string, unknown> = {}) =>
    ({ schema: 1, accountId: ACCOUNT, generation: 4, rights, revocations: [], ...extra });

  it("is true for the account's own verified proof in its current generation", async () => {
    const p = await proofs();
    expect(await read(record([{ envelope: p.account, clock: clock(), accountGeneration: 4 }]))).toBe(true);
  });

  it("is false for a device-only (paid_apple_local) proof", async () => {
    const p = await proofs();
    expect(await read(record([{ envelope: p.local, clock: clock(), accountGeneration: null }]))).toBe(false);
  });

  it.each([
    ["another holder's proof", async (p: Awaited<ReturnType<typeof proofs>>) => record([{ envelope: p.otherHolder, clock: clock(), accountGeneration: 4 }])],
    ["a record scoped to another account", async (p: Awaited<ReturnType<typeof proofs>>) => record([{ envelope: p.account, clock: clock(), accountGeneration: 4 }], { accountId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" })],
    ["an earlier session generation", async (p: Awaited<ReturnType<typeof proofs>>) => record([{ envelope: p.account, clock: clock(), accountGeneration: 3 }])],
    ["a revoked clock", async (p: Awaited<ReturnType<typeof proofs>>) => record([{ envelope: p.account, clock: clock({ revoked: true }), accountGeneration: 4 }])],
    ["an expired clock", async (p: Awaited<ReturnType<typeof proofs>>) => record([{ envelope: p.account, clock: clock({ expired: true }), accountGeneration: 4 }])],
    ["a revoked right", async (p: Awaited<ReturnType<typeof proofs>>) => record([{ envelope: p.account, clock: clock(), accountGeneration: 4 }], { revocations: [{ right: claims.right, revision: claims.ownership_revision }] })],
  ])("is false for %s", async (_name, make) => {
    expect(await read(await make(await proofs()))).toBe(false);
  });

  it("is false when native cannot answer or the bridge has no record read", async () => {
    const h = await setup();
    const failing = { ...h.bridge, observeAccess: vi.fn(async () => { throw new Error("unavailable"); }) };
    expect(await createApplePurchaseAuthority({ ...h.deps, bridge: failing }).readAccountHeldPro(ACCOUNT)).toBe(false);
    expect(await h.authority.readAccountHeldPro(ACCOUNT)).toBe(false);
  });
});
