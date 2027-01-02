import { assertEquals } from "@std/assert";
import { mintHs256, TEST_EXPECTED_CLAIMS } from "../_shared/test-helpers.ts";
import type { AccountRightsSnapshot, ServerAccountRight } from "../_shared/account-rights.ts";
import type { ProviderAccess } from "../_shared/revenuecat-access.ts";
import { handleStartTrial, type TrialDeps } from "./handler.ts";

const holder = "11111111-1111-4111-8111-111111111111";
const right = "22222222-2222-4222-8222-222222222222";
const secret = "test-only-local-trial-authorization-32-characters";
const request = { access_schema: 2, surface: "chrome_desktop", build: "3.2.0" };
const verified_at = 1_800_000_000_000;
const trial: ServerAccountRight = { holder, right, revision: 1, verified_at, term: "trial",
  provider_source: "still", provider_product: "still_pro_v3", expires_at: verified_at + 30 * 86400000, auto_renew: null, billing_retry: null };
const paid: ServerAccountRight = { ...trial, term: "lifetime", provider_product: "still_sync", provider_source: "revenuecat", expires_at: null };
const proof = (r: ServerAccountRight) => [r.term, r.right, r.verified_at, r.expires_at].join(":");

function setup(environment: "production" | "sandbox" = "production") {
  const calls: string[] = [];
  const state = {
    enabled: true, confirmed: true, member: true, review: false, wait: 0, appleReady: true, collide: false, invalidate: false,
    provider: { status: "verified", complete: true, rights: [], purchaseHistory: "none" } as ProviderAccess,
    snapshot: { holder, environment, trial: "never", rights: [], issuer_time: verified_at } as AccountRightsSnapshot,
  };
  const deps: TrialDeps = {
    jwtSecret: secret, expected: TEST_EXPECTED_CLAIMS, environment,
    policy: { read(_n, e) {
      calls.push("policy:" + e);
      const channel = { enabled: true, offer: "still-pro-v3" };
      return Promise.resolve(JSON.stringify({ schema: 1, environment, revision: 1, salesEnabled: state.enabled,
        channels: { apple: channel, web: channel }, builds: ["chrome_desktop", "firefox_desktop", "apple_mobile_host", "apple_macos_host"]
          .map(surface => ({ surface, build: request.build })) }));
    } },
    accounts: { confirmed: (_token, subject) => { calls.push("confirm:" + subject); return Promise.resolve(state.confirmed); } },
    membership: environment === "sandbox" ? { enabled: () => Promise.resolve(state.member) } : undefined,
    limiter: { consume: (key) => { calls.push(key); return Promise.resolve(state.wait); } },
    access: {
      trialEnabled: true,
      signer: { environment, sign: () => Promise.reject(), signV2: (r) => Promise.resolve(proof(r)) },
      provider: { getRights: () => { calls.push("provider"); return Promise.resolve(state.provider); } },
      apple: { refresh: () => Promise.resolve({ ready: state.appleReady, rights: [] }) },
      rights: {
        begin: () => Promise.resolve("observation"),
        commit(_h, _e, _t, rows) {
          if (rows.some((r) => !r.state)) state.snapshot = { ...state.snapshot, trial: "used", rights: [paid] };
          return Promise.resolve({ status: "committed", rights: [], revocations: [], issuer_time: verified_at });
        },
        confirm: () => Promise.resolve(true),
        readAccountRights: () => Promise.resolve(state.snapshot),
        startAccountTrial(subject, env, appleKey) {
          calls.push("grant:" + subject + ":" + env + ":" + (appleKey ?? ""));
          state.snapshot = { ...state.snapshot, trial: "running", rights: [trial] };
          if (state.invalidate) state.confirmed = false;
          if (state.collide) return Promise.reject(Object.assign(new Error(), { code: "PT409" }));
          return Promise.resolve({ snapshot: state.snapshot, counted: environment === "production" && !state.review });
        },
      },
    },
  };
  async function run(body: unknown = request, ports = deps, auth: "ok" | "expired" | "missing" = "ok") {
    const headers = new Headers({ "cf-connecting-ip": "192.0.2.1" });
    if (auth !== "missing") headers.set("authorization", "Bearer " + await mintHs256({ sub: holder,
      exp: Math.floor(Date.now() / 1000) + (auth === "ok" ? 600 : -600) }, secret));
    const response = await handleStartTrial(new Request("http://localhost/start-trial", {
      method: "POST", body: JSON.stringify(body), headers,
    }), ports);
    return { status: response.status, body: await response.json(), wait: response.headers.get("retry-after") };
  }
  return { run, state, deps, calls, grants: () => calls.filter((call) => call.startsWith("grant:")) };
}

Deno.test("start-trial signs the original 30 days, then returns the same proof without a second grant", async () => {
  const { run, calls, grants } = setup();
  const first = await run();
  assertEquals(first.status, 200);
  assertEquals(first.body.access.proofs, [proof(trial)]);
  assertEquals(first.body.access.offer.trial, "running");
  assertEquals(first.body.access.environment, "production");
  assertEquals(first.body.access.schema, 2);
  assertEquals(first.body.access.revocations, []);
  assertEquals(first.body.access.issuer_time, verified_at);
  const repeated = await run();
  assertEquals(first.body.started, true);
  assertEquals(repeated.body.started, false);
  assertEquals(repeated.body.access.proofs, first.body.access.proofs);
  assertEquals(grants(), ["grant:" + holder + ":production:"]);
  assertEquals(calls.slice(0, 5), ["policy:production", "confirm:" + holder,
    "reconcile:user:" + holder, "reconcile:ip:192.0.2.1", "provider"]);
});

Deno.test("an expired trial, subscription and an unrecorded 1.x purchase cannot start a trial", async () => {
  const { run, state, grants } = setup();
  state.snapshot = { ...state.snapshot, trial: "used" };
  assertEquals((await run()).body.error, "already_used");
  const sub: ServerAccountRight = { ...paid, term: "subscription", provider_product: "still_pro_yearly",
    auto_renew: true, billing_retry: false, expires_at: verified_at + 10000 };
  state.snapshot = { ...state.snapshot, rights: [sub] };
  assertEquals((await run()).body.error, "not_eligible");
  state.snapshot = { ...state.snapshot, trial: "never", rights: [] };
  state.provider = { status: "verified", rights: [{ key: "a".repeat(64), product: "still_sync" }], complete: true };
  const result = await run();
  assertEquals(result.status, 409);
  assertEquals(result.body.error, "not_eligible");
  assertEquals(result.body.access.proofs, [proof(paid)]);
  assertEquals(grants(), []);
});

Deno.test("a provider outage, partial inventory or refund without a stored row never establishes eligibility", async () => {
  const { run, state, grants } = setup();
  for (const provider of [{ status: "unavailable" }, { status: "verified", rights: [], complete: false },
    { status: "verified", rights: [] }, { status: "verified", complete: true, rights: [] },
    { status: "verified", complete: true, rights: [{ key: "a".repeat(64), product: "still_sync", state: "revoked" }] }] as const) {
    state.provider = provider;
    assertEquals((await run()).status === 200, false);
  }
  state.provider = { status: "verified", complete: true, rights: [], customerMissing: true };
  state.appleReady = false;
  assertEquals((await run()).status, 503);
  assertEquals(grants(), []);
});

Deno.test("closed sales, disabled flag and unknown build refuse before any grant or rate counter", async () => {
  const { run, calls, deps, state } = setup();
  state.enabled = false;
  assertEquals((await run()).body.error, "not_available");
  state.enabled = true;
  assertEquals((await run({ ...request, build: "old" })).body.error, "not_available");
  assertEquals((await run(request, { ...deps, access: { ...deps.access!, trialEnabled: false } })).body.error, "not_available");
  assertEquals(calls.every((c) => c.startsWith("policy:")), true);
});

Deno.test("missing or expired JWT, foreign holder and old access schemas cannot trigger work", async () => {
  const { run, calls, deps } = setup();
  for (const auth of ["missing", "expired"] as const) assertEquals((await run(request, deps, auth)).status, 401);
  for (const body of [{ ...request, user_id: holder }, { ...request, access_schema: 1 }, { ...request, environment: "sandbox" }]) {
    assertEquals((await run(body)).status, 400);
  }
  assertEquals(calls, []);
});

Deno.test("limit and live account checks precede provider work, and loss of confirmation withholds the proof", async () => {
  const { state, run, calls } = setup();
  state.confirmed = false;
  assertEquals((await run()).status, 403);
  state.confirmed = true;
  state.wait = 23;
  const limited = await run();
  assertEquals(limited.status, 429);
  assertEquals(limited.wait, "23");
  assertEquals(calls.includes("provider"), false);
  state.wait = 0;
  state.invalidate = true;
  assertEquals((await run()).body.access, undefined);
});

Deno.test("sandbox requires membership and returns the winning trial after a racing PT409", async () => {
  const { run, state, grants, deps } = setup("sandbox");
  state.member = false;
  assertEquals((await run()).status, 403);
  assertEquals((await run(request, { ...deps, membership: undefined })).status, 403);
  state.member = true;
  state.collide = true;
  const result = await run({ ...request, surface: "firefox_desktop" });
  assertEquals(result.body.started, false);
  assertEquals(result.body.access.environment, "sandbox");
  assertEquals(result.body.access.proofs, [proof(trial)]);
  assertEquals(grants(), ["grant:" + holder + ":sandbox:"]);
});

Deno.test("Apple backup uses verified evidence only on enabled Apple builds", async () => {
  const { run, deps, grants } = setup();
  const apple = { ...request, surface: "apple_mobile_host" };
  const evidence = { ...apple, apple_transaction: { signedTransaction: "fixture" } };
  const flagged = { ...deps, access: { ...deps.access!, appleBackupTrialEnabled: true }, verifyBackup: () => Promise.resolve("b".repeat(64)) };
  assertEquals((await run(evidence)).status, 403);
  assertEquals((await run(apple, flagged)).status, 403);
  assertEquals((await run({ ...evidence, surface: "chrome_desktop" }, flagged)).status, 403);
  assertEquals((await run(evidence, { ...flagged, verifyBackup: () => Promise.resolve(null) })).status, 409);
  assertEquals(grants(), []);
  assertEquals((await run(evidence, flagged)).status, 200);
  assertEquals(grants(), ["grant:" + holder + ":production:" + "b".repeat(64)]);
});

Deno.test("a skipped purchase or a sales shutdown during the lookup cannot turn into a new trial", async () => {
  const { run, deps, grants, state } = setup();
  for (const purchaseHistory of ["paid", "uncertain"] as const) {
    const result = { status: "verified", complete: true, rights: [], purchaseHistory } as const;
    state.provider = result;
    assertEquals((await run()).status, purchaseHistory === "paid" ? 409 : 503);
  }
  const provider = { getRights: () => {
    state.enabled = false;
    return Promise.resolve({ status: "verified", complete: true, rights: [], purchaseHistory: "none" } as const);
  } };
  assertEquals((await run(request, { ...deps, access: { ...deps.access!, provider } })).status, 403);
  assertEquals(grants(), []);
});

Deno.test("sandbox cannot sign with a production key or use the production policy", async () => {
  const { run, deps, grants } = setup("sandbox");
  const production = setup().deps;
  assertEquals((await run(request, { ...deps, access: production.access })).status, 403);
  assertEquals((await run(request, { ...deps, policy: production.policy })).status, 403);
  assertEquals(grants(), []);
});

Deno.test("a failed web subscription refresh cannot establish eligibility", async () => {
  const { run, deps, grants } = setup();
  const web = { environment: "production" as const, refreshForHolder: () => Promise.reject(new Error()) };
  const reply = await run(request, { ...deps, access: { ...deps.access!, web } });
  assertEquals(reply.status, 503);
  assertEquals(grants(), []);
});

Deno.test("a review or sandbox trial grants the same access without a production start event", async () => {
  for (const environment of ["production", "sandbox"] as const) {
    const { state, run } = setup(environment);
    state.review = environment === "production";
    const result = await run();
    assertEquals(result.status, 200);
    assertEquals(result.body.started, false);
    assertEquals(result.body.access.proofs, [proof(trial)]);
  }
});
