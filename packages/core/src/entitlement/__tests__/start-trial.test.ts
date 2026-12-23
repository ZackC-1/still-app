import * as ed from "@noble/ed25519";
import { bytesToHex } from "@noble/hashes/utils.js";
import { describe, expect, it, vi } from "vitest";
import vectors from "../../../../../tests/access-proof/vectors.json";
import type { AnalyticsObservation } from "../../analytics/client.js";
import { accessSigningBytes, encodeAccessBase64, type AccessTrust } from "../access-proof.js";
import { createAccountAccessReconciler } from "../account-access-transport.js";
import { createTrialStarter, type TrialStarterDeps } from "../start-trial.js";

const accountId = vectors.account;
const session = { userId: accountId, sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", accessToken: "synthetic" };
const trust: AccessTrust = { environment: "sandbox", keys: [{ kid: "synthetic-access", publicKeyHex: vectors.publicKeyHex,
  environment: "sandbox", purpose: "access" }] };
const vector = (name: string) => vectors.vectors.find(v => v.name === name)!.envelope;
const reply = () => ({ started: false, access: { schema: 2, status: "verified", environment: "sandbox",
  proofs: [vector("trial-account-12-days")], issuer_time: vectors.verifiedAt, revocations: [],
  offer: { trial: "running", subscription: null, apple_backup_trial_enabled: false } } });

async function productionFixture() {
  // Re-sign the test vector with an ephemeral test key for production routing. No provider requests.
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const publicKeyHex = bytesToHex(await ed.getPublicKeyAsync(secret));
  const production: AccessTrust = { environment: "production", keys: [{ kid: "synthetic-access", publicKeyHex,
    environment: "production", purpose: "access" }] };
  const envelope = JSON.parse(vector("trial-account-12-days"));
  const payload = Buffer.from(envelope.payload, "base64url").toString().replace('"sandbox"', '"production"');
  const signature = encodeAccessBase64(await ed.signAsync(accessSigningBytes(payload, 2), secret));
  const proof = JSON.stringify({ ...envelope, payload: encodeAccessBase64(new TextEncoder().encode(payload)), signature });
  const data = { started: true, access: { ...reply().access, environment: "production", proofs: [proof] } };
  return { trust: production, data };
}

function fixture(overrides: Partial<TrialStarterDeps> = {}) {
  const observation: AnalyticsObservation = { stamp: { epoch: 3, generation: 1 }, permission: {
    schemaVersion: 1, state: "granted", version: "test", origin: "test", generation: 1,
    provider: { anonymousId: "test", deviceId: "test" }, purposes: { usage: true, email: true, ai: true },
  } };
  const client = { track: vi.fn().mockResolvedValue(undefined), trackTrialStarted: vi.fn().mockResolvedValue(undefined) };
  const request = { accountId, measurement: { client, where: "app" as const, observation } };
  const readSession = vi.fn().mockResolvedValue(session);
  const invoke = vi.fn().mockResolvedValue({ data: reply(), error: null });
  const install = vi.fn().mockResolvedValue("committed");
  const start = createTrialStarter({ trust, surface: "chrome_desktop", build: "3.2.0", routeProfile: "shared-hosted-sandbox",
    epoch: () => 1, readSession, invoke, install, ...overrides });
  return { start, request, client, readSession, invoke, install, observation };
}

describe("account trial grant", () => {
  it("pins QA routing and bearer, coalesces taps and installs only the verified account trial", async () => {
    const t = fixture();
    const first = t.start(t.request);
    expect(t.start(t.request)).toBe(first);
    expect(await first).toEqual({ status: "active" });
    expect(t.invoke).toHaveBeenCalledTimes(1);
    expect(t.invoke).toHaveBeenCalledWith("qa-sandbox-start-trial", {
      body: { access_schema: 2, surface: "chrome_desktop", build: "3.2.0" },
      headers: { Authorization: "Bearer synthetic" }, signal: expect.any(AbortSignal),
    });
    expect(t.install).toHaveBeenCalledWith({ userId: accountId, sessionId: session.sessionId },
      expect.objectContaining({ status: "verified", proofs: [expect.objectContaining({ claims: expect.objectContaining({ kind: "trial_account" }) })] }),
      expect.any(Function));
    expect(t.client.trackTrialStarted).not.toHaveBeenCalled();
  });

  it("keeps the click observation and counts just the new production grant, including when storage fails", async () => {
    const prod = await productionFixture();
    const t = fixture({ trust: prod.trust, routeProfile: "production", surface: "apple_mobile_host" });
    t.invoke.mockResolvedValue({ data: prod.data, error: null });
    t.install.mockResolvedValueOnce("unavailable");
    expect(await t.start({ ...t.request, appleTransaction: "synthetic-backup" })).toEqual({ status: "failed", reason: "not_available" });
    expect(t.invoke).toHaveBeenCalledWith("start-trial", expect.objectContaining({ body: {
      access_schema: 2, surface: "apple_mobile_host", build: "3.2.0", apple_transaction: "synthetic-backup" } }));
    t.invoke.mockResolvedValue({ data: { ...prod.data, started: false }, error: null });
    expect(await t.start(t.request)).toEqual({ status: "active" });
    expect(t.client.trackTrialStarted).toHaveBeenCalledTimes(1);
    expect(t.client.trackTrialStarted).toHaveBeenCalledWith(prod.data, "app", t.observation);
    expect(t.client.track).not.toHaveBeenCalled();
  });

  it("an absent original observation cannot be replaced after the request", async () => {
    const prod = await productionFixture();
    const t = fixture({ trust: prod.trust, routeProfile: "production" });
    const request = { accountId, measurement: { ...t.request.measurement, observation: null } };
    t.invoke.mockResolvedValueOnce({ data: prod.data, error: null }).mockRejectedValueOnce(new Error("offline"));
    expect(await t.start(request)).toEqual({ status: "active" });
    expect(await t.start(request)).toEqual({ status: "failed", reason: "network" });
    expect(t.client.trackTrialStarted).not.toHaveBeenCalled();
    expect(t.client.track).not.toHaveBeenCalled();
  });

  it("rejects a missing confirmation, incorrect route, malformed build or browser Apple evidence before invocation", async () => {
    for (const t of [fixture({ routeProfile: "production" }), fixture({ build: " " }), fixture({ readSession: async () => null }),
      fixture({ readSession: async () => ({ ...session, userId: session.sessionId }) })]) {
      expect((await t.start(t.request)).status).not.toBe("active");
      expect(t.invoke).not.toHaveBeenCalled();
    }
    const t = fixture();
    await t.start({ ...t.request, appleTransaction: "not-allowed" });
    expect(t.invoke).not.toHaveBeenCalled();
  });

  it("drops replies for changed accounts, sessions, bearers or auth epochs", async () => {
    for (const after of [null, { ...session, userId: session.sessionId }, { ...session, sessionId: accountId }, { ...session, accessToken: "new" }]) {
      const t = fixture();
      t.readSession.mockResolvedValueOnce(session).mockResolvedValueOnce(after);
      expect(await t.start(t.request)).toEqual({ status: "stale" });
      expect(t.install).not.toHaveBeenCalled();
    }
    let epoch = 0;
    const t = fixture({ epoch: () => epoch });
    t.invoke.mockImplementation(async () => { epoch++; return { data: reply(), error: null }; });
    expect(await t.start(t.request)).toEqual({ status: "stale" });
    expect(t.install).not.toHaveBeenCalled();
  });

  it("does not accept a Boolean, an expired, forged or paid proof, or an inconsistent offer", async () => {
    const t = fixture();
    const { access } = reply();
    for (const data of [{ started: true }, { access }, { started: "yes", access }, ...[
      { status: "conflict" }, { environment: "production" }, { issuer_time: vectors.expiresAt },
      { proofs: ["fake"] }, { proofs: [vector("lifetime-account-v2")] }, { proofs: [vector("subscription-account")] },
      { offer: { ...access.offer, trial: "used" } },
    ].map(patch => ({ started: true, access: { ...access, ...patch } }))]) {
      t.invoke.mockResolvedValueOnce({ data, error: null });
      expect(await t.start(t.request)).toEqual({ status: "failed", reason: "not_available" });
    }
    expect(t.install).not.toHaveBeenCalled();
    expect(t.client.trackTrialStarted).not.toHaveBeenCalled();
  });

  it("maps only documented HTTP errors and never sends arbitrary server text to analytics", async () => {
    const t = fixture({ trust: { ...trust, environment: "production" }, routeProfile: "production" });
    for (const [status, error, reason] of [[409, "already_used", "already_used"], [409, "not_eligible", "not_eligible"],
      [403, "confirmed_account_required", "confirmed_account_required"], [401, "", "confirmed_account_required"],
      [403, "already_used", "not_available"], [503, "unknown", "not_available"], [429, "", "rate_limited"]] as const) {
      t.invoke.mockResolvedValueOnce({ error: { context: Response.json({ error }, { status }) } });
      expect(await t.start(t.request)).toEqual({ status: "failed", reason });
      expect(t.client.track).toHaveBeenLastCalledWith("trial_start_failed", { reason }, { observation: t.observation });
    }
    expect(t.install).not.toHaveBeenCalled();
  });

  it("retires prior absence and fences stale writers through the account reconciler", async () => {
    let epoch = 1;
    const commit = vi.fn().mockResolvedValue("committed");
    const scoped = createAccountAccessReconciler({ trust, routeProfile: "shared-hosted-sandbox", epoch: () => epoch,
      readSession: async () => session, commit, invoke: async () => ({ data: { access: { ...reply().access, status: "none", proofs: [],
        offer: { ...reply().access.offer, trial: "never" } } }, error: null }) });
    expect(await scoped.reconcile()).toBe("ok");
    expect(scoped.evidenceStatus(session)).toBe("absent");
    const t = fixture({ epoch: () => epoch, install: scoped.installTrial });
    expect(await t.start(t.request)).toEqual({ status: "active" });
    expect(scoped.evidenceStatus(session)).toBe("unknown");
    expect(scoped.read()).toBe("entitled");
    commit.mockImplementationOnce(async (_session, _result, current) => {
      epoch++;
      expect(current()).toBe(false);
      return "committed";
    });
    expect(await t.start(t.request)).toEqual({ status: "stale" });
    expect(scoped.read()).toBe("unknown");
  });
});
