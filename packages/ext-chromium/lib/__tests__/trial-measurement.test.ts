import { generateKeyPairSync, sign } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { AnalyticsClient } from "@still/core/analytics";
import { accessSigningBytes, encodeAccessBase64 } from "@still/shared-types";
import { describe, expect, it, vi } from "vitest";
import vectors from "../../../../tests/access-proof/vectors.json";
import { TEST_PERMISSION, TEST_PRIVACY } from "../../../core/src/analytics/__tests__/privacy-fixture.js";
import { createBrowserTrialRouter } from "../trial-background.js";
import { prepareBrowserTrial, startBrowserTrial } from "../trial-start.js";

const account = vectors.account;
const subject = "74747474-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const origin = "chrome-extension://synthetic/";

// Re-sign only the synthetic vector. No real authority, provider endpoint or account.
function grant() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyHex = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url").toString("hex");
  const envelope = JSON.parse(vectors.vectors.find(v => v.name === "trial-account-12-days")!.envelope);
  const raw = Buffer.from(envelope.payload, "base64url").toString().replace('"sandbox"', '"production"');
  const signature = encodeAccessBase64(sign(null, accessSigningBytes(raw, 2), privateKey));
  const proof = JSON.stringify({ ...envelope, payload: encodeAccessBase64(new TextEncoder().encode(raw)), signature });
  return { publicKeyHex, data: { started: true, access: { schema: 2, status: "verified", environment: "production",
    proofs: [proof], issuer_time: vectors.verifiedAt, revocations: [],
    offer: { trial: "running", subscription: null, apple_backup_trial_enabled: false } } } };
}

function fixture() {
  const { publicKeyHex, data } = grant();
  const invoke = vi.fn().mockResolvedValue({ data, error: null });
  const install = vi.fn().mockResolvedValue("committed");
  const store = new Map<string, unknown>();
  const sent: {event: string; properties: Record<string, unknown>}[] = [];
  let enabled = true, epoch = 0, permission = TEST_PERMISSION;
  function worker() {
    const analytics = new AnalyticsClient({
      ...TEST_PRIVACY, envelope: {}, startsUnconfirmed: true, surface: "chrome", appVersion: "3.1.2.1524",
      config: { key: "phc_test", host: "https://metrics.invalid" },
      store: { get: async key => structuredClone(store.get(key)), set: async (key, value) => { store.set(key, structuredClone(value)); } },
      identity: async () => ({ installId: TEST_PERMISSION.provider.deviceId, anchorId: TEST_PERMISSION.provider.anonymousId,
        created: false, returning: false }),
      consent: async () => enabled, permission: async () => permission, now: Date.now, uuid: () => crypto.randomUUID(), schedule: () => {},
      fetch: async (_url, init) => {
        sent.push(...JSON.parse(String(init?.body)).batch);
        return Response.json({});
      },
    });
    const auth = {
      getSession: async () => ({ data: { session: { user: { id: account }, access_token: "synthetic" } } }),
      getClaims: async () => ({ data: { claims: { sub: account, session_id: other } } }),
    };
    const listener = createBrowserTrialRouter({
      analytics, waitForStartupAccount: async () => {}, epoch: () => epoch, install, routeProfile: "production", build: "3.1.2.1524",
      trust: { environment: "production", keys: [{ kid: "synthetic-access", publicKeyHex, environment: "production", purpose: "access" }] },
      surface: Promise.resolve("chrome_desktop"), client: { auth, functions: { invoke } } as unknown as SupabaseClient,
      purchaseAllowed: async () => true, open: async () => ({}), close: async () => {},
    }, "synthetic", origin);
    function page(documentId = "initial") {
      const sender = { id: "synthetic", url: origin + "options.html#still-pro", tab: { id: 5 }, documentId };
      return (message: unknown) => new Promise<unknown>(resolve => {
        if (!listener(message, sender, resolve)) resolve(undefined);
      });
    }
    async function signIn(id = account) {
      epoch++;
      await analytics.holdForAccount(id);
      await analytics.confirm(subject, { accountId: id });
    }
    return { analytics, page, signIn, setSharing(value: boolean) { enabled = value; analytics.permissionChanged(); } };
  }
  return { worker, invoke, install, sent,
    changePermission() { permission = { ...permission, generation: permission.generation + 1 }; },
    replay() { invoke.mockResolvedValue({ data: { ...data, started: false }, error: null }); } };
}

describe("browser trial reporting across sign-in and worker boundaries", () => {
  it("measures the verified grant under the new subject after one sign-in, without sending the account", async () => {
    const h = fixture(), w = h.worker();
    await w.analytics.confirm(null);
    await prepareBrowserTrial(w.page());
    await w.signIn();
    expect(await startBrowserTrial(account, w.page())).toEqual({ status: "active" });
    await w.analytics.flush();
    expect(h.install).toHaveBeenCalledOnce();
    expect(h.sent).toMatchObject([{ event: "trial_started", properties: { distinct_id: subject, where: "options" } }]);
    expect(JSON.stringify(h.sent)).not.toContain(account);
  });

  it.each(["confirmed", "withdrawn", "re-enabled", "permission changed", "switched", "signed out", "timeout"])(
    "access arrives before the held identity, then the identity is %s", async change => {
      const h = fixture(), w = h.worker();
      await w.analytics.confirm(null);
      await w.analytics.track("offer_tapped", { placement: "setup", action: "start_trial", where: "options" });
      await w.analytics.flush();
      const anonymous = h.sent[0]?.properties.distinct_id;
      expect(anonymous).toBeTypeOf("string");
      expect(anonymous).not.toBe(subject);
      await prepareBrowserTrial(w.page());
      await w.analytics.holdForAccount(account);
      if (change === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        expect(await startBrowserTrial(account, w.page())).toEqual({ status: "active" });
        expect(h.install).toHaveBeenCalledOnce();
        expect(h.sent.map(e => e.event)).toEqual(["offer_tapped"]);
        if (change === "timeout") await vi.advanceTimersByTimeAsync(15_001);
      } finally { if (change === "timeout") vi.useRealTimers(); }
      if (change === "withdrawn" || change === "re-enabled") w.setSharing(false);
      if (change === "re-enabled") w.setSharing(true);
      if (change === "permission changed") h.changePermission();
      if (change === "switched") await w.analytics.holdForAccount(other);
      if (change === "signed out") await w.analytics.confirm(null);
      await w.analytics.confirm(subject, { accountId: change === "switched" ? other : account });
      await w.analytics.flush();
      expect(h.sent[0]?.properties.distinct_id).toBe(anonymous);
      if (change === "confirmed") {
        expect(h.sent.slice(1)).toMatchObject([{ event: "trial_started", properties: { where: "options", distinct_id: subject } }]);
        expect(JSON.stringify(h.sent[1])).not.toContain(String(anonymous));
      } else expect(h.sent.map(e => e.event)).toEqual(["offer_tapped"]);
      expect(JSON.stringify(h.sent)).not.toContain(account);
    });

  it("reserves one observed start for simultaneous calls and ignores a replay after restart", async () => {
    const h = fixture(), w = h.worker();
    await w.signIn();
    await prepareBrowserTrial(w.page());
    const answers = await Promise.all([startBrowserTrial(account, w.page()), startBrowserTrial(account, w.page())]);
    expect(answers).toEqual([{ status: "active" }, { status: "active" }]);
    expect(h.invoke).toHaveBeenCalledOnce();
    await w.analytics.flush();
    h.replay();
    const next = h.worker();
    await next.signIn();
    await prepareBrowserTrial(next.page());
    expect(await startBrowserTrial(account, next.page())).toEqual({ status: "active" });
    await next.analytics.flush();
    expect(h.sent.map(e => e.event)).toEqual(["trial_started"]);
  });

  it("keeps the in-flight reservation when a second tap prepares again", async () => {
    const h = fixture(), w = h.worker();
    await w.signIn();
    await prepareBrowserTrial(w.page());
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    h.install.mockImplementationOnce(async () => { await pending; return "committed"; });
    const first = startBrowserTrial(account, w.page());
    await vi.waitFor(() => expect(h.install).toHaveBeenCalledOnce());
    await prepareBrowserTrial(w.page());
    const second = startBrowserTrial(account, w.page());
    release();
    expect(await Promise.all([first, second])).toEqual([{ status: "active" }, { status: "active" }]);
    expect(h.invoke).toHaveBeenCalledOnce();
    await w.analytics.flush();
    expect(h.sent.map(e => e.event)).toEqual(["trial_started"]);
  });

  it.each(["initially off", "withdrawn", "re-enabled", "new permission", "switched", "wrong account", "restart", "navigation"])(
    "grant stays available without borrowing analytics when %s", async reason => {
      const h = fixture();
      let w = h.worker();
      await w.analytics.confirm(null);
      if (reason === "initially off") w.setSharing(false);
      await prepareBrowserTrial(w.page());
      if (reason === "initially off") w.setSharing(true);
      if (reason === "withdrawn" || reason === "re-enabled") w.setSharing(false);
      if (reason === "re-enabled") w.setSharing(true);
      if (reason === "new permission") h.changePermission();
      if (reason === "switched") { await w.signIn(other); await w.analytics.confirm(null); }
      if (reason === "restart") w = h.worker();
      await w.signIn(reason === "wrong account" ? other : account);
      expect(await startBrowserTrial(account, w.page(reason === "navigation" ? "next" : "initial"))).toEqual({ status: "active" });
      await w.analytics.flush();
      expect(h.install).toHaveBeenCalledOnce();
      expect(h.sent).toEqual([]);
    });
});
