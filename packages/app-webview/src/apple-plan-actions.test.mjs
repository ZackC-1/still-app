import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import ts from "typescript";
import { backendRoutes } from "@still/core/sync/backend-route-profile";
import { createAppleAccountRefresh } from "./apple-account-refresh.ts";

// Real WebView action logic with in-memory Supabase, StoreKit and analytics ports.
const source = await readFile(new URL("./apple-plan-actions.ts", import.meta.url), "utf8");
const actions = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText.replace(/^import[\s\S]*?;\n/gm, "").replaceAll("export function", "function");
const account = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const session = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const eligible = { term: null, offer: { trial: "never", apple_backup_trial_enabled: false, subscription: null } };
const active = { term: "trial", accountHoldsProFor: account, endsAt: Date.now() + 86400000,
  offer: { ...eligible.offer, trial: "running" } };

function fixture(environment = "production") {
  const log = [];
  const state = { epoch: 1, account, session, access: eligible, installed: active, backup: { signedTransaction: "synthetic" } };
  const client = {
    auth: {
      getSession: async () => ({ data: { session: { user: { id: state.account }, access_token: "synthetic" } } }),
      getClaims: async () => ({ data: { claims: { session_id: state.session, sub: state.account } } }),
    },
    functions: { invoke: async name => { log.push(name); return { data: { url: "synthetic" } }; } },
  };
  const ports = {
    AbortSignal, setTimeout, clearTimeout, backendRoutes, isAccessUUID: value => value === session,
    openNativeDestination: async destination => { log.push(destination); return true; },
    createSupabaseTrialStarter: deps => async request => {
      log.push(backendRoutes(deps.routeProfile).startTrial);
      state.request = request;
      const result = await deps.install({ userId: account, sessionId: session }, null, () => true);
      return { status: result === "committed" ? "active" : result };
    },
  };
  vm.runInNewContext(actions, ports);
  const actionsHost = ports.createApplePlanActions({
    client, trust: { environment }, epoch: () => state.epoch,
    routeProfile: environment === "sandbox" ? "shared-hosted-sandbox" : "production",
    async refresh(afterGrant) {
      log.push(afterGrant ? "install" : "preflight");
      return afterGrant ? state.installed : state.access;
    },
    analytics: { async observeTrial(signedOut) {
      log.push(signedOut ? "signed-out tap" : "signed-in tap");
      return async holder => holder === account ? { client: {
        track: async (_name, props) => { log.push(props.reason); },
      }, observation: { synthetic: true } } : null;
    } },
    bridge: {
      proBuild: async () => ({ build: "3.2.0", surface: "apple_mobile_host" }),
      purchaseTrial: async () => { log.push("backup"); state.duringBackup?.(); return state.backup; },
      manageSubscriptionsAfterPurchase: async () => { log.push("handoff"); return true; },
      manageWebSubscription: async () => { log.push("portal"); return true; },
    },
  });
  return { host: actionsHost, log, state };
}

test("a restored trial code starts exactly the functional flow with no new analytics observation", async () => {
  const { host, state, log } = fixture();
  assert.equal((await host.prepare("resumed")(account)).status, "active");
  assert.deepEqual(log, ["preflight", "start-trial", "install"]);
  assert.equal(state.request.measurement, undefined);
  assert.equal(state.request.appleTransaction, undefined);
});

test("trial verification requires an installed right for this account, independent of measurement", async () => {
  const { host, state, log } = fixture();
  state.installed = { ...active, accountHoldsProFor: "another" };
  const resume = host.prepare("signed-out");
  assert.deepEqual(log, ["signed-out tap"]);
  assert.equal((await resume(account)).status, "unavailable");
  assert.equal(state.request.measurement.where, "app");
  assert.equal(state.request.measurement.observation.synthetic, true);
});

test("a stale account or a cancelled backup never dispatches a trial grant", async () => {
  for (const outcome of ["stale", "cancelled", "logout"]) {
    const { host, state, log } = fixture();
    state.access = { ...eligible, offer: { ...eligible.offer, apple_backup_trial_enabled: true } };
    if (outcome === "cancelled") state.backup = "cancelled";
    if (outcome === "stale") state.duringBackup = () => { state.session = "another"; };
    if (outcome === "logout") state.duringBackup = () => { state.epoch++; };
    assert.equal((await host.prepare("signed-in")(account)).status, "stale");
    assert.deepEqual(log, ["signed-in tap", "preflight", "backup"]);
  }
});

test("concurrent confirmations share the first tap, one backup sheet and one trial POST", async () => {
  const { host, state, log } = fixture();
  state.access = { ...eligible, offer: { ...eligible.offer, apple_backup_trial_enabled: true } };
  const confirm = host.prepare("signed-out");
  const first = confirm(account);
  assert.equal(confirm(account), first);
  assert.equal(host.prepare("resumed")(account), first);
  assert.equal((await first).status, "active");
  assert.deepEqual(log, ["signed-out tap", "preflight", "backup", "start-trial", "install"]);
  assert.equal(state.request.measurement.where, "app");
});

test("a resumed code never borrows consent from a competing prepared tap", async () => {
  const { host, state, log } = fixture();
  const first = host.prepare("resumed")(account);
  assert.equal(host.prepare("signed-in")(account), first);
  assert.equal((await first).status, "active");
  assert.equal(state.request.measurement, undefined);
  assert.equal(log.filter(item => item === "start-trial").length, 1);
});

test("an old pending grant cannot claim or clear a replacement account or auth generation", async () => {
  const { host, state, log } = fixture();
  const gate = Promise.withResolvers();
  const opened = Promise.withResolvers();
  state.access = { ...eligible, offer: { ...eligible.offer, apple_backup_trial_enabled: true } };
  state.backup = gate.promise;
  state.duringBackup = () => opened.resolve();
  const prior = host.prepare()(account);
  await opened.promise;
  assert.equal((await host.prepare()(session)).status, "stale");
  assert.equal(host.prepare()(account), prior);
  state.epoch++;
  const replacement = host.prepare("resumed")(account);
  assert.notEqual(replacement, prior);
  gate.resolve({ signedTransaction: "synthetic" });
  assert.equal((await prior).status, "stale");
  assert.equal(host.prepare()(account), replacement);
  assert.equal((await replacement).status, "active");
  assert.equal(log.filter(item => item === "start-trial").length, 1);
  assert.equal(state.request.measurement, undefined);
});

test("a rejected backup is reported once only to its current session and never grants a trial", async () => {
  for (const stale of [true, false]) {
    const { host, state, log } = fixture();
    state.access = { ...eligible, offer: { ...eligible.offer, apple_backup_trial_enabled: true } };
    state.duringBackup = () => {
      if (stale) state.session = "replaced";
      throw new Error("synthetic failure");
    };
    const run = host.prepare();
    const first = run(account);
    assert.equal(run(account), first);
    assert.equal((await first).status, stale ? "stale" : "failed");
    assert.deepEqual(log, ["signed-in tap", "preflight", "backup", ...(stale ? [] : ["not_available"])]);
    state.access = eligible;
    state.session = session;
    assert.equal((await host.prepare()(account)).status, "active");
  }
});

test("already-used preflight reports one failure without a purchase or grant", async () => {
  const { host, state, log } = fixture();
  state.access = { ...eligible, offer: { ...eligible.offer, trial: "used" } };
  assert.equal((await host.prepare("signed-in")(account)).reason, "already_used");
  assert.deepEqual(log, ["signed-in tap", "preflight", "already_used"]);
});

test("sandbox grants and portals stay on QA routes, Apple management uses the correct entry point", async () => {
  const { host, state, log } = fixture("sandbox");
  state.access = { ...eligible, offer: { ...eligible.offer, apple_backup_trial_enabled: true } };
  assert.equal((await host.prepare("signed-in")(account)).status, "active");
  assert.equal(state.request.appleTransaction, state.backup);
  assert.equal(state.request.measurement, undefined);
  assert.equal(await host.manage("web", account), true);
  assert.equal(await host.manage("apple", null, "manage"), true);
  assert.equal(await host.manage("apple", account, "lifetime_purchase"), true);
  assert.deepEqual(log, ["preflight", "backup", "qa-sandbox-start-trial", "install",
    "qa-sandbox-manage-web-subscription", "portal", "manageSubscriptions", "handoff"]);
});

test("same-session reads coalesce and a grant queues a fresh read after earlier observations", async () => {
  const first = Promise.withResolvers();
  let calls = 0;
  const refresh = createAppleAccountRefresh(() => ++calls === 1 ? first.promise : Promise.resolve(active), () => 1);
  const initial = refresh();
  assert.equal(refresh(), initial);
  const installed = refresh(true);
  assert.equal(refresh(), installed);
  assert.equal(calls, 1);
  first.resolve(eligible);
  assert.equal(await initial, eligible);
  assert.equal(await installed, active);
  assert.equal(calls, 2);
});

test("an old account can neither install nor displace the next session's in-flight read", async () => {
  let epoch = 1;
  const old = Promise.withResolvers(), next = Promise.withResolvers();
  const refresh = createAppleAccountRefresh(() => epoch === 1 ? old.promise : next.promise, () => epoch);
  const original = refresh();
  const grant = refresh(true);
  epoch++;
  const current = refresh();
  old.resolve(eligible);
  await assert.rejects(original, /Account changed/);
  await assert.rejects(grant, /Account changed/);
  assert.equal(refresh(), current);
  next.resolve(active);
  assert.equal(await current, active);
});
