import { describe, expect, it, vi } from "vitest";
import vectors from "../../../../../tests/access-proof/vectors.json";
import { reconcileAccountAccess, verifyAccountAccessResponse } from "../account-access-transport.js";
import type { AccessTrust } from "../access-proof.js";

const trust: AccessTrust = { environment: "sandbox", keys: [{ kid: "synthetic-access", publicKeyHex: vectors.publicKeyHex,
  environment: "sandbox", purpose: "access" }] };
const proof = vectors.vectors.find(vector => vector.name === "paid-account")!.envelope;
const response = () => ({ still_sync: true, access: { status: "verified", environment: "sandbox", proofs: [proof],
  revocations: [], issuer_time: vectors.verifiedAt } });

describe("authenticated scoped account transport", () => {
  it("admits only verified account proof through the existing grammar", async () => {
    const result = await verifyAccountAccessResponse(response(), vectors.account, trust);
    expect(result.status).toBe("verified");
    if (result.status === "unavailable") throw new Error("Expected proof");
    expect(result.proofs[0]?.claims.holder).toBe(vectors.account);
    expect(result.issuerTime).toBe(vectors.verifiedAt);
  });
  it("ignores the legacy Boolean, provider success text and missing evidence", async () => {
    for (const value of [{ still_sync: true }, { success: true }, null, { access: { status: "unavailable" } }]) {
      expect(await verifyAccountAccessResponse(value, vectors.account, trust)).toEqual({ status: "unavailable" });
    }
  });
  it("wrong account/environment, duplicate, forged and local proof cannot grant account access", async () => {
    expect(await verifyAccountAccessResponse(response(), "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", trust)).toEqual({ status: "unavailable" });
    expect(await verifyAccountAccessResponse(response(), vectors.account, { ...trust, environment: "production" })).toEqual({ status: "unavailable" });
    for (const proofs of [[proof, proof], [proof.replace("synthetic-access", "fake-access")],
      [vectors.vectors.find(vector => vector.name === "paid-local")?.envelope ?? "forged"]]) {
      expect(await verifyAccountAccessResponse({ access: { ...response().access, proofs } }, vectors.account, trust)).toEqual({ status: "unavailable" });
    }
  });
  it("exact deadline and future issuer mismatch reject proof without fabricating absent rights", async () => {
    for (const issuer_time of [vectors.expiresAt, vectors.verifiedAt - 1]) {
      expect(await verifyAccountAccessResponse({ access: { ...response().access, issuer_time } }, vectors.account, trust)).toEqual({ status: "unavailable" });
    }
  });
  it("conclusive none and affected revision revocation stay explicit", async () => {
    const revocations = [{ right: "11111111-1111-4111-8111-111111111111", revision: 2 }];
    expect(await verifyAccountAccessResponse({ access: { ...response().access, status: "none", proofs: [], revocations } }, vectors.account, trust))
      .toMatchObject({ status: "none", proofs: [], revocations });
    expect(await verifyAccountAccessResponse({ access: { ...response().access, revocations } }, vectors.account, trust)).toEqual({ status: "unavailable" });
  });
  it("transport uses fixed schema and errors never become no-right", async () => {
    const invoke = vi.fn().mockResolvedValue({ data: response(), error: null });
    expect((await reconcileAccountAccess(invoke, vectors.account, trust, "shared-hosted-sandbox")).status).toBe("verified");
    expect(invoke).toHaveBeenCalledWith("qa-sandbox-reconcile-entitlement", { body: { access_schema: 2 } });
    invoke.mockResolvedValue({ data: response(), error: new Error("offline") });
    expect(await reconcileAccountAccess(invoke, vectors.account, trust, "shared-hosted-sandbox")).toEqual({ status: "unavailable" });
  });
  it("never invokes a live route for sandbox trust, or QA for production trust", async () => {
    const invoke = vi.fn();
    expect(await reconcileAccountAccess(invoke, vectors.account, trust)).toEqual({ status: "unavailable" });
    expect(await reconcileAccountAccess(invoke, vectors.account, { ...trust, environment: "production" }, "shared-hosted-sandbox"))
      .toEqual({ status: "unavailable" });
    expect(invoke).not.toHaveBeenCalled();
  });
  it("unavailable with authenticated removals remains removals-only, never a grant or verified-none", async () => {
    const revocations = [{ right: "11111111-1111-4111-8111-111111111111", revision: 2 }];
    const access = { ...response().access, status: "unavailable", proofs: [], revocations };
    expect(await verifyAccountAccessResponse({ access }, vectors.account, trust))
      .toEqual({ status: "unavailable", proofs: [], revocations, issuerTime: vectors.verifiedAt });
    for (const patch of [{ proofs: [proof] }, { environment: "production" }, { issuer_time: -1 }, { issuer_time: NaN },
      { revocations: [] }, { revocations: [{ ...revocations[0], revision: -1 }] },
      { revocations: [{ ...revocations[0], right: "not-a-right" }] }, { revocations: [revocations[0], revocations[0]] },
      { revocations: [{ ...revocations[0], extra: true }] }, { extra: "unknown" }]) {
      expect(await verifyAccountAccessResponse({ access: { ...access, ...patch } }, vectors.account, trust)).toEqual({ status: "unavailable" });
    }
  });
});

describe("removal-only unavailable account evidence", () => {
  const revocations = [{ right: "11111111-1111-4111-8111-111111111111", revision: 2 }];
  const removal = () => ({ access: { status: "unavailable", environment: "sandbox", proofs: [], revocations, issuer_time: vectors.verifiedAt } });
  it("retains unavailable while admitting exact bounded removals and no grants", async () => {
    expect(await verifyAccountAccessResponse(removal(), vectors.account, trust)).toEqual({ status: "unavailable", proofs: [], revocations, issuerTime: vectors.verifiedAt });
  });
  it("plain unavailable has no removal authority and malformed envelopes cannot remove", async () => {
    const invalid = [ { status: "unavailable", revocations }, { ...removal().access, proofs: [proof] },
      { ...removal().access, environment: "production" }, { ...removal().access, issuer_time: -1 },
      { ...removal().access, holder: vectors.account }, { ...removal().access, revocations: [revocations[0], revocations[0]] },
      { ...removal().access, revocations: [{ ...revocations[0], revision: -1 }] },
      { ...removal().access, revocations: [{ ...revocations[0], extra: true }] } ];
    for (const access of invalid) expect(await verifyAccountAccessResponse({ access }, vectors.account, trust)).toEqual({ status: "unavailable" });
    expect(await verifyAccountAccessResponse(removal(), "invalid-account", trust)).toEqual({ status: "unavailable" });
  });
});

describe("dated account proofs", () => {
  const trial = vectors.vectors.find(v => v.name === "trial-account-12-days")!.envelope;
  const offer = { trial: "running", apple_backup_trial_enabled: false, subscription: null };
  const access = { ...response().access, schema: 2, proofs: [trial], offer };
  it("keeps offer information separate from authority and requires the right account", async () => {
    const verified = await verifyAccountAccessResponse({ access }, vectors.account, trust);
    expect(verified).toMatchObject({ status: "verified", offer, proofs: [{ claims: { term: "trial" } }] });
    const subscription = { store: "web", term: "monthly", expires_at: vectors.expiresAt, auto_renew: true, billing_retry: false };
    const none = { ...access, status: "none", proofs: [], offer: { ...offer, subscription } };
    expect(await verifyAccountAccessResponse({ access: none }, vectors.account, trust)).toMatchObject({
      status: "none", proofs: [], offer: { subscription },
    });
    expect(await verifyAccountAccessResponse({ access }, vectors.localRight, trust)).toEqual({ status: "unavailable" });
    for (const invalid of [{ ...access, proofs: [proof] }, { ...response().access, proofs: [trial] },
      { ...access, offer: { ...offer, extra: 1 } }, { ...access, offer: { ...offer, trial: "enabled" } },
      { ...access, proofs: [vectors.vectors.find(v => v.name === "subscription-apple-local")!.envelope] },
      { ...access, offer: { ...offer, subscription: { ...subscription, auto_renew: 1 } } },
      { ...access, offer: { ...offer, subscription: { ...subscription, term: "lifetime" } } },
      { ...access, issuer_time: vectors.verifiedAt + 12 * 86_400_000 }]) {
      expect(await verifyAccountAccessResponse({ access: invalid }, vectors.account, trust)).toEqual({ status: "unavailable" });
    }
  });
});
