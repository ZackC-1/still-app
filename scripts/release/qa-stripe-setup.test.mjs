import assert from "node:assert/strict";
import test from "node:test";
import { canonical, sha256 } from "../backend/deploy/deploy.mjs";
import { REQUIRED_SECRETS } from "../backend/deploy/qa-functions.mjs";
import { PRODUCTION_SUPABASE_REF } from "./access-trust.mjs";
import { EXPECTED as REPOSITORY } from "./chrome-release.mjs";
import { runGate, serverStripeVersion } from "./purchase-gate.mjs";
import { setup, validateSetup } from "./qa-stripe-setup.mjs";

const sha = "a".repeat(40);
const qa = name => "STILL_QA_SANDBOX_" + name;
const flag = qa("TRIAL_ENABLED");
const expected = {
  [qa("STRIPE_PRICE_AMOUNT_MINOR")]: "999",
  [qa("STRIPE_MONTHLY_PRICE_AMOUNT_MINOR")]: "99",
  [qa("STRIPE_YEARLY_PRICE_AMOUNT_MINOR")]: "599",
  [qa("STRIPE_MONTHLY_PRICE_ID")]: "price_month",
  [qa("STRIPE_YEARLY_PRICE_ID")]: "price_year",
  [flag]: "true",
  [qa("APPLE_BACKUP_TRIAL_ENABLED")]: "false",
};
const lifetime = {
  object: "price", id: "price_Test", product: "prod_Test", livemode: false, type: "one_time",
  active: true, currency: "usd", unit_amount: 999, billing_scheme: "per_unit",
};
const reply = value => ({ ok: true, json: async () => structuredClone(value) });

const candidate = sha256(JSON.stringify([{ kid: "qa-test", publicKeyHex: "12".repeat(32), environment: "sandbox", purpose: "access" }]));
function fixture() {
  const env = {
    GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted", GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REPOSITORY: REPOSITORY.repository, GITHUB_REPOSITORY_ID: REPOSITORY.repositoryId,
    GITHUB_WORKFLOW_REF: REPOSITORY.repository + "/.github/workflows/supabase-production-deploy.yml@refs/heads/main",
    GITHUB_REF: "refs/heads/main", GITHUB_SHA: sha, GITHUB_WORKFLOW_SHA: sha, GH_TOKEN: "fixture-gh",
    DEPLOY_OPERATION: "qa-sandbox-secrets", DEPLOY_MODE: "plan-only", DEPLOY_SHA: sha, DEPLOY_POLICY_MODE: "none",
    DEPLOY_MIGRATIONS: "", DEPLOY_FUNCTIONS: "", DEPLOY_POLICY_EXPECTED_REVISION: "", DEPLOY_BASELINE_SHA256: "", DEPLOY_SUBJECTS_SHA256: "",
    SUPABASE_PRODUCTION_PROJECT_REF: PRODUCTION_SUPABASE_REF, SUPABASE_QA_SECRETS_ACCESS_TOKEN: "fixture-management",
    QA_STRIPE_SETUP: "preview." + candidate, QA_STAGE_STRIPE_SECRET_API_KEY: ["rk", "test", "fixture"].join("_"),
    QA_STAGE_STRIPE_ACCOUNT_ID: "acct_Test", QA_STAGE_STRIPE_PRODUCT_ID: lifetime.product,
    QA_STAGE_STRIPE_PRICE_ID: lifetime.id, QA_STAGE_STRIPE_API_VERSION: serverStripeVersion(),
    QA_STAGE_ACCESS_PROOF_KEY_ID: "qa-test", QA_STAGE_ACCESS_PROOF_PUBLIC_KEY_HEX: "12".repeat(32),
    ...Object.fromEntries(Object.keys(expected).map(key => [key.replace("STILL_QA_SANDBOX_", "QA_STAGE_"), ""])),
  };
  const secrets = new Map(REQUIRED_SECRETS.map(name => [name, sha256(env[name.replace("STILL_QA_SANDBOX_", "QA_STAGE_")] || "fixture")]));
  secrets.delete(qa("STRIPE_PRICE_AMOUNT_MINOR"));
  secrets.set(flag, sha256("false"));
  secrets.set("UNRELATED", sha256("unchanged"));
  const state = { env, secrets, main: sha, rows: [], writes: [], calls: 0, gates: 0 };
  const fetcher = async (url, init) => {
    state.calls++;
    const { origin, pathname, searchParams } = new URL(url);
    assert.equal(init.redirect, "error");
    if (origin === "https://api.github.com") {
      assert.equal(init.method, "GET");
      assert.equal(init.headers.Authorization, "Bearer fixture-gh");
      if (pathname.endsWith("/git/ref/heads/main")) return reply({ ref: "refs/heads/main", object: { type: "commit", sha: state.main } });
      if (pathname.endsWith("/deployment-branch-policies")) return reply({ total_count: 1, branch_policies: [{ name: "main" }] });
      return reply({ id: 1, name: "supabase-production", can_admins_bypass: state.bypass ?? false,
        deployment_branch_policy: { custom_branch_policies: true, protected_branches: false } });
    }
    if (origin === "https://api.supabase.com") {
      assert.equal(pathname, "/v1/projects/" + PRODUCTION_SUPABASE_REF + "/secrets");
      assert.equal(init.headers.Authorization, "Bearer fixture-management");
      if (init.method === "GET") return reply([...secrets].map(([name, value]) => ({ name, value })));
      assert.equal(init.method, "POST");
      const changes = JSON.parse(init.body);
      state.writes.push(changes);
      for (const { name, value } of changes) secrets.set(name, sha256(value));
      state.afterWrite?.();
      return reply(null);
    }
    assert.equal(origin, "https://api.stripe.com");
    assert.equal(init.headers.Authorization, "Bearer " + env.QA_STAGE_STRIPE_SECRET_API_KEY);
    if (pathname === "/v1/account") return reply({ object: "account", id: env.QA_STAGE_STRIPE_ACCOUNT_ID });
    if (pathname === "/v1/products/prod_Test") return reply({ object: "product", id: lifetime.product, active: true, livemode: false });
    if (pathname === "/v1/prices/price_Test") return reply(lifetime);
    assert.equal(pathname, "/v1/prices");
    if (init.method === "GET") return reply({ object: "list", has_more: false, data: searchParams.get("active") === "true" ? state.rows : [] });
    assert.equal(init.method, "POST");
    const body = new URLSearchParams(init.body);
    const interval = body.get("recurring[interval]");
    const row = { ...lifetime, id: "price_" + interval, lookup_key: body.get("lookup_key"), type: "recurring",
      unit_amount: Number(body.get("unit_amount")), recurring: { interval, interval_count: 1, usage_type: "licensed" },
      metadata: { still_qa_plan: body.get("metadata[still_qa_plan]") } };
    state.rows.push(row);
    state.afterPrice?.();
    return reply(row);
  };
  const gate = async (options, deps) => {
    state.gates++;
    assert.equal(Object.keys(deps.env).length, 9);
    assert.ok(Object.keys(deps.env).every(name => name.startsWith("QA_STAGE_STRIPE_") && !name.includes("SECRET")));
    state.onGate?.();
    return runGate(options, { ...deps, registry: { items: [] }, versions: {}, coverage: () => [], runParsers: async values => {
      assert.equal(values.sandboxPriceCheck, "true");
      assert.equal(values.STRIPE_MONTHLY_PRICE_ID, "price_month");
      assert.equal(values.STRIPE_YEARLY_PRICE_ID, "price_year");
      return [{ name: "checkout-bindings", pass: !state.reject }];
    } });
  };
  const run = async (approval, overrides = {}, trust = candidate) => {
    env.QA_STRIPE_SETUP = (approval ?? "preview") + "." + trust;
    env.DEPLOY_MODE = approval ? "apply" : "plan-only";
    const manifest = { mode: env.DEPLOY_MODE, operation: "qa-sandbox-secrets", environment: "supabase-production",
      kind: "supabase-qa-secrets", revision: sha, workflowRevision: sha, projectRef: PRODUCTION_SUPABASE_REF };
    env.EXPECTED_PLAN_DIGEST = sha256(canonical(manifest));
    return setup({ env, platform: "linux", fetcher, gate, plan: { ...manifest, digest: env.EXPECTED_PLAN_DIGEST }, ...overrides });
  };
  return Object.assign(state, { run });
}

test("the optional input cannot modify the meaning of any ordinary deployment or broaden QA scope", async () => {
  const { env, run } = fixture();
  assert.equal(validateSetup({ QA_STRIPE_SETUP: "" }), "ordinary");
  for (const key of ["DEPLOY_OPERATION", "DEPLOY_MODE", "DEPLOY_SHA", "DEPLOY_MIGRATIONS", "DEPLOY_FUNCTIONS",
    "DEPLOY_POLICY_MODE", "DEPLOY_POLICY_EXPECTED_REVISION", "DEPLOY_SUBJECTS_SHA256", "DEPLOY_BASELINE_SHA256",
    "SUPABASE_PRODUCTION_PROJECT_REF", "QA_STRIPE_SETUP"]) {
    assert.throws(() => validateSetup({ ...env, [key]: " " }), /qa-setup-/);
  }
  for (const input of ["preview", "a".repeat(63), "A".repeat(64), "a".repeat(64) + " "]) await assert.rejects(run(input), /approval-invalid/);
  assert.throws(() => validateSetup({ ...env, DEPLOY_MODE: "plan-only", QA_STRIPE_SETUP: "a".repeat(64) }), /approval-invalid/);
});

test("missing, partial and different candidate trust cannot inspect Stripe or write settings", async () => {
  const f = fixture();
  for (const input of ["preview", "preview.", "preview." + candidate.slice(1), "preview." + candidate + ".extra"]) {
    assert.throws(() => validateSetup({ ...f.env, QA_STRIPE_SETUP: input }), /approval-invalid/);
  }
  const { digest } = await f.run();
  for (const approval of [undefined, digest]) {
    await assert.rejects(f.run(approval, {}, "f".repeat(64)), /candidate-trust-mismatch/);
    assert.deepEqual([f.rows.length, f.writes.length, f.gates], [0, 0, 0]);
  }
});

test("protected preview checks the full candidate fingerprint without logging keys or fingerprints", async () => {
  const f = fixture();
  const plan = await f.run();
  assert.deepEqual(plan.actions, ["create-monthly", "create-yearly"]);
  assert.equal(plan.candidateTrustMatched, true);
  assert.deepEqual(Object.keys(plan), ["mode", "digest", "actions", "candidateTrustMatched"]);
  assert.ok(!JSON.stringify(plan).includes(candidate));
  assert.doesNotMatch(JSON.stringify(plan), /price_|prod_|acct_|fixture|qa-test/);
  assert.deepEqual([f.rows.length, f.writes.length, f.gates], [0, 0, 0]);
});

test("approved test prices survive empty workflow mappings and the real QA gate, with an idempotent seven-field install", async () => {
  const f = fixture();
  const { digest } = await f.run();
  const receipt = await f.run(digest);
  assert.deepEqual([receipt.verified, receipt.changed, f.gates], [true, 7, 1]);
  assert.doesNotMatch(JSON.stringify(receipt), /price_|prod_|acct_|fixture|qa-test/);
  assert.equal(receipt.qaPricesSha256, sha256(JSON.stringify([
    "still-qa-prices-v1", "acct_Test", "prod_Test", "price_Test", "price_month", "price_year",
  ])));
  assert.deepEqual(Object.fromEntries(f.writes[0].map(({ name, value }) => [name, value])), expected);
  assert.equal(f.writes[0].length, 7);
  assert.equal((await f.run(digest)).changed, 0);
  const reuse = await f.run();
  assert.deepEqual(reuse.actions, ["reuse-monthly", "reuse-yearly"]);
  assert.equal((await f.run(reuse.digest)).changed, 0);
  assert.deepEqual([f.rows.length, f.writes.length], [2, 1]);
});

test("wrong deployment, signer, provider, pre-existing login, main or digest cannot start a write", async () => {
  for (const change of [
    f => { f.env.GITHUB_WORKFLOW_SHA = "b".repeat(40); }, f => { f.main = "b".repeat(40); },
    f => { f.env.GITHUB_REPOSITORY_ID = "1"; }, f => { f.env.GITHUB_EVENT_NAME = "push"; }, f => { f.bypass = true; },
    f => f.secrets.delete("SETTINGS_WRITER_DB_URL"),
    ...["ACCESS_PROOF_PUBLIC_KEY_HEX", "ACCESS_PROOF_KEY_ID", "STRIPE_SECRET_API_KEY", "STRIPE_ACCOUNT_ID",
      "STRIPE_PRICE_ID", "STRIPE_PRODUCT_ID", "STRIPE_PRICE_AMOUNT_MINOR"].map(name => f => f.secrets.set(qa(name), sha256("other"))),
  ]) {
    const f = fixture();
    const { digest } = await f.run();
    change(f);
    await assert.rejects(f.run(digest));
    assert.deepEqual([f.rows.length, f.writes.length], [0, 0]);
  }
  const f = fixture();
  await assert.rejects(f.run("f".repeat(64)), /plan-stale/);
  await assert.rejects(f.run(undefined, { plan: {} }), /differs/);
  assert.deepEqual([f.rows.length, f.writes.length], [0, 0]);
});

test("each write rechecks main and hosted state, and a failed parser cannot install prices or switches", async () => {
  const f = fixture();
  const { digest } = await f.run();
  f.afterPrice = () => { f.main = "b".repeat(40); };
  await assert.rejects(f.run(digest));
  assert.deepEqual([f.rows.length, f.writes.length], [1, 0]);
  f.main = sha;
  f.afterPrice = undefined;
  f.reject = true;
  await assert.rejects(f.run(digest), /mapping-refused/);
  f.reject = false;
  f.onGate = () => f.secrets.set("UNRELATED", sha256("changed"));
  await assert.rejects(f.run(digest), /baseline-changed/);
  f.onGate = () => { f.main = "b".repeat(40); };
  await assert.rejects(f.run(digest), /main-moved/);
  assert.deepEqual([f.rows.length, f.writes.length], [2, 0]);
});

test("conflicting hosted prices are preserved and readback verifies unrelated secrets too", async () => {
  const f = fixture();
  const { digest } = await f.run();
  f.secrets.set(qa("STRIPE_MONTHLY_PRICE_ID"), sha256("different"));
  await assert.rejects(f.run(digest));
  assert.deepEqual([f.rows.length, f.writes.length], [0, 0]);
  f.secrets.delete(qa("STRIPE_MONTHLY_PRICE_ID"));
  f.afterWrite = () => f.secrets.delete("UNRELATED");
  await assert.rejects(f.run(digest), /readback-mismatch/);
  assert.equal(f.writes.length, 1);
  f.secrets.set(qa("STRIPE_MONTHLY_PRICE_ID"), sha256("different"));
  await assert.rejects(f.run(digest), /price-conflict/);
  assert.equal(f.writes.length, 1);
});
