import assert from "node:assert/strict";
import { inspect } from "node:util";
import test from "node:test";
import { offerValueIssues } from "../backend/deploy/qa-secrets.mjs";
import { serverStripeVersion } from "./purchase-gate.mjs";
import { runQaStripePrices } from "./qa-stripe-prices.mjs";

const sha = "a".repeat(40);
const lifetime = {
  object: "price", id: "price_Lifetime", type: "one_time", product: "prod_Test", active: true, livemode: false,
  unit_amount: 999, currency: "usd", billing_scheme: "per_unit", recurring: null, lookup_key: null,
};
const recurring = term => ({
  ...lifetime, id: "price_" + term, type: "recurring", lookup_key: "still_pro_" + term,
  unit_amount: term === "monthly" ? 99 : 599,
  recurring: { interval: term === "monthly" ? "month" : "year", interval_count: 1, usage_type: "licensed" },
});
const stage = {
  QA_STAGE_STRIPE_PRICE_AMOUNT_MINOR: "999",
  QA_STAGE_STRIPE_MONTHLY_PRICE_ID: "price_monthly", QA_STAGE_STRIPE_MONTHLY_PRICE_AMOUNT_MINOR: "99",
  QA_STAGE_STRIPE_YEARLY_PRICE_ID: "price_yearly", QA_STAGE_STRIPE_YEARLY_PRICE_AMOUNT_MINOR: "599",
};

function fixture(rows = []) {
  const env = {
    GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/main", GITHUB_SHA: sha,
    QA_STAGE_STRIPE_SECRET_API_KEY: ["rk", "test", "fixture"].join("_"), QA_STAGE_STRIPE_API_VERSION: serverStripeVersion(),
    QA_STAGE_STRIPE_ACCOUNT_ID: "acct_Test", QA_STAGE_STRIPE_PRODUCT_ID: "prod_Test", QA_STAGE_STRIPE_PRICE_ID: lifetime.id,
    QA_STAGE_STRIPE_RETIRED_PRICE_IDS: "price_Retired",
  };
  const db = {
    env, rows, calls: [], writes: [], inactive: [], hidden: [], lifetime: { ...lifetime },
    product: { object: "product", id: "prod_Test", active: true, livemode: false }, account: { object: "account", id: "acct_Test" },
  };
  const reply = value => ({ ok: true, json: async () => structuredClone(value) });
  const fetcher = async (url, init) => {
    const { pathname, searchParams, origin } = new URL(url);
    db.calls.push([init.method, pathname]);
    assert.equal(origin, "https://api.stripe.com");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, "Bearer " + env.QA_STAGE_STRIPE_SECRET_API_KEY);
    assert.equal(init.headers["Stripe-Version"], serverStripeVersion());
    assert.equal(init.headers["Stripe-Account"], undefined);
    if (init.method === "GET") {
      if (pathname === "/v1/account") return reply(db.account);
      if (pathname === "/v1/products/prod_Test") return reply(db.product);
      if (pathname === "/v1/prices/price_Lifetime") return reply(db.lifetime);
      if (pathname === "/v1/prices") {
        let data;
        if (searchParams.has("product")) {
          assert.equal(searchParams.get("product"), "prod_Test");
          assert.equal(searchParams.get("type"), "recurring");
          assert.equal(searchParams.get("active"), "true");
          data = db.rows;
        } else {
          assert.deepEqual(searchParams.getAll("lookup_keys[]"), ["still_pro_monthly", "still_pro_yearly"]);
          data = searchParams.get("active") === "false" ? db.inactive : [...db.rows.filter(row => row.lookup_key), ...db.hidden];
        }
        return reply({ object: "list", has_more: db.more ?? false, data });
      }
    }
    assert.equal(init.method, "POST");
    assert.equal(pathname, "/v1/prices");
    const body = Object.fromEntries(new URLSearchParams(init.body));
    db.writes.push({ body, idempotency: init.headers["Idempotency-Key"] });
    const term = body.lookup_key.replace("still_pro_", "");
    const created = { ...recurring(term), metadata: { still_qa_plan: body["metadata[still_qa_plan]"] } };
    if (!db.dropWrite) db.rows.push(created);
    if (db.afterWrite) return db.afterWrite(created);
    return reply(created);
  };
  const run = (mode, digest, options) => runQaStripePrices({ env, mode, digest, fetcher, mainSha: sha, ...options });
  return Object.assign(db, { plan: options => run("plan", undefined, options), apply: (digest, options) => run("apply", digest, options) });
}

test("plans only the two missing terms, then verifies each write and returns only in-memory QA fields", async () => {
  const f = fixture();
  const plan = await f.plan();
  assert.deepEqual(plan.actions, ["create-monthly", "create-yearly"]);
  assert.match(plan.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(plan), ["digest", "actions"]);
  assert.equal(f.writes.length, 0);
  const result = await f.apply(plan.digest);
  assert.deepEqual({ ...result }, { ...plan, verified: true });
  assert.deepEqual(result.staged, stage);
  assert.ok(Object.isFrozen(result.staged));
  const input = { ...f.env, ...result.staged };
  assert.deepEqual(offerValueIssues(key => input["QA_STAGE_" + key]), []);
  for (const rendered of [JSON.stringify(plan), JSON.stringify(result), inspect(result)]) {
    assert.doesNotMatch(rendered, /price_|prod_|acct_|_test_|STAGE_|AMOUNT|staged/);
  }
  assert.equal(f.writes.length, 2);
  for (const [index, term] of ["monthly", "yearly"].entries()) {
    const write = f.writes[index];
    assert.deepEqual(write.body, {
      product: "prod_Test", currency: "usd", unit_amount: index ? "599" : "99",
      lookup_key: "still_pro_" + term, "recurring[interval]": index ? "year" : "month",
      "metadata[still_qa_plan]": plan.digest,
    });
    assert.match(write.idempotency, /^still-qa-[a-f0-9]{64}$/);
  }
  assert.notEqual(f.writes[0].idempotency, f.writes[1].idempotency);
  assert.deepEqual((await f.apply(plan.digest)).staged, stage);
  assert.deepEqual((await f.apply(plan.digest, { env: input })).staged, stage);
  assert.equal(f.writes.length, 2);
  const reuse = await f.plan();
  assert.deepEqual(reuse.actions, ["reuse-monthly", "reuse-yearly"]);
  assert.deepEqual((await f.apply(reuse.digest)).staged, stage);
  assert.equal(f.writes.length, 2);
});

test("reuses distinct verified existing prices, including a unique pre-lookup price", async () => {
  const f = fixture([{ ...recurring("monthly"), lookup_key: null }, recurring("yearly")]);
  Object.assign(f.env, stage);
  f.env.QA_STAGE_STRIPE_SECRET_API_KEY = ["sk", "test", "fixture"].join("_");
  const plan = await f.plan();
  assert.deepEqual((await f.apply(plan.digest)).staged, stage);
  assert.equal(f.writes.length, 0);
});

test("rejects wrong main, malformed approvals, mixed config or non-test credentials before any request", async () => {
  for (const changes of [
    { GITHUB_ACTIONS: "false" }, { GITHUB_REF: "refs/heads/qa" }, { GITHUB_SHA: "b".repeat(40) },
    { QA_STAGE_STRIPE_API_VERSION: "other" }, { QA_STAGE_STRIPE_PRODUCT_ID: "../customers" },
    { QA_STAGE_STRIPE_PRICE_ID: "price_Lifetime?expand=customer" }, { QA_STAGE_STRIPE_ACCOUNT_ID: "invalid" },
    { QA_STAGE_STRIPE_SECRET_API_KEY: undefined }, { QA_STAGE_STRIPE_SECRET_API_KEY: ["rk", "live", "fixture"].join("_") },
    { QA_STAGE_STRIPE_SECRET_API_KEY: ["sk", "live", "fixture"].join("_") }, { QA_STAGE_STRIPE_SECRET_API_KEY: "pk_test_fixture" },
    { QA_STAGE_STRIPE_PRICE_AMOUNT_MINOR: "100" }, { QA_STAGE_STRIPE_RETIRED_PRICE_IDS: lifetime.id },
    { QA_STAGE_STRIPE_MONTHLY_PRICE_ID: "price_monthly" }, { ...stage, QA_STAGE_STRIPE_YEARLY_PRICE_AMOUNT_MINOR: "99" },
    { ...stage, QA_STAGE_STRIPE_YEARLY_PRICE_ID: "price_Retired" }, { ...stage, QA_STAGE_STRIPE_MONTHLY_PRICE_ID: lifetime.id },
  ]) {
    const f = fixture();
    Object.assign(f.env, changes);
    await assert.rejects(f.plan(), /qa-stripe-/);
    assert.deepEqual(f.calls, []);
  }
  const f = fixture();
  await assert.rejects(f.apply(), /approval-required/);
  await assert.rejects(f.apply("incorrect"), /approval-required/);
  await assert.rejects(f.plan({ mainSha: undefined }), /main-required/);
  assert.deepEqual(f.calls, []);
});

test("wrong account, product, mode or lifetime price never admits a recurring write", async () => {
  for (const [resource, changes, code] of [
    ["account", { id: "acct_Other" }], ["account", { livemode: true }],
    ["product", { id: "prod_Other" }], ["product", { livemode: true }], ["product", { active: false }],
    ["lifetime", { id: "price_Other" }], ["lifetime", { product: "prod_Other" }], ["lifetime", { livemode: true }],
    ["lifetime", { type: "recurring" }], ["lifetime", { active: false }],
    ["lifetime", { unit_amount: 199 }, /qa-stripe-lifetime-amount-mismatch/],
    ["lifetime", { currency: "gbp" }, /qa-stripe-lifetime-amount-mismatch/],
  ]) {
    const f = fixture();
    const plan = await f.plan();
    Object.assign(f[resource], changes);
    await assert.rejects(f.apply(plan.digest), code ?? /qa-stripe-/);
    assert.deepEqual(f.writes, []);
  }
});

test("rejects conflicting aliases and incomplete, repeated, live, retired or incompatible subscriptions", async () => {
  for (const change of [
    f => { f.more = true; }, f => f.inactive.push(recurring("monthly")), f => f.hidden.push(recurring("monthly")),
    f => f.rows.push(recurring("monthly"), recurring("monthly")),
    f => f.rows.push(recurring("monthly"), { ...recurring("yearly"), id: "price_monthly" }),
    ...[{ livemode: true }, { active: false }, { currency: "cad" }, { unit_amount: 599 }, { unit_amount_decimal: "99.1" },
      { id: "price_Retired" }, { id: lifetime.id }, { type: "one_time" }, { product: "prod_Other" },
      { lookup_key: "still_pro_yearly" }, { billing_scheme: "tiered" }, { transform_quantity: {} },
    ].map(overrides => f => f.rows.push({ ...recurring("monthly"), ...overrides })),
    ...[{ interval: "week" }, { interval_count: 2 }, { usage_type: "metered" }, { trial_period_days: 3 }].map(
      overrides => f => { const row = recurring("monthly"); Object.assign(row.recurring, overrides); f.rows.push(row); },
    ),
  ]) {
    const f = fixture();
    const plan = await f.plan();
    change(f);
    await assert.rejects(f.apply(plan.digest), /qa-stripe-/);
    assert.deepEqual(f.writes, []);
  }
});

test("approval binds the caller's revision, observed price identities and creation delta", async () => {
  const f = fixture([recurring("monthly")]);
  const plan = await f.plan();
  await assert.rejects(f.apply("0".repeat(64)), /plan-stale/);
  const next = "b".repeat(40);
  await assert.rejects(f.apply(plan.digest, { mainSha: next, env: { ...f.env, GITHUB_SHA: next } }), /plan-stale/);
  f.rows[0].id = "price_Replacement";
  await assert.rejects(f.apply(plan.digest), /plan-stale/);
  f.rows[0].id = "price_monthly";
  f.rows.push(recurring("yearly"));
  await assert.rejects(f.apply(plan.digest), /plan-stale/);
  assert.deepEqual(f.writes, []);
});

test("a lost write reply recovers only the approved creation, with no duplicate", async () => {
  const f = fixture();
  const plan = await f.plan();
  f.afterWrite = () => { throw new Error("private provider failure"); };
  await assert.rejects(f.apply(plan.digest), { message: "qa-stripe-unreachable" });
  f.afterWrite = undefined;
  assert.deepEqual((await f.apply(plan.digest)).staged, stage);
  assert.equal(f.writes.length, 2);
});

test("a failed readback or unsafe create reply never triggers the next write or returns stage data", async () => {
  for (const mutate of [
    f => { f.dropWrite = true; },
    f => { f.afterWrite = row => ({ ok: true, json: async () => ({ ...row, livemode: true }) }); },
    f => { f.afterWrite = row => ({ ok: true, json: async () => ({ ...row, metadata: {} }) }); },
    f => { f.afterWrite = () => ({ ok: false, status: 400, json: () => { throw new Error("sensitive"); } }); },
    f => { f.afterWrite = () => ({ ok: true, json: () => { throw new Error("sensitive"); } }); },
  ]) {
    const f = fixture();
    const plan = await f.plan();
    mutate(f);
    await assert.rejects(f.apply(plan.digest), /^Error: qa-stripe-[a-z-]+$/);
    assert.equal(f.writes.length, 1);
  }
});
