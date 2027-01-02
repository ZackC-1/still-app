import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { EXPECTED } from "./chrome-release.mjs";
import { loadRegistry } from "./customer-protection.mjs";
import { runQaRevenueCat } from "./qa-revenuecat-catalog.mjs";
import { qaPricesSha256 } from "./qa-stripe-prices.mjs";

const pins = {
  projectId: "projFixture", appId: "appSandbox", lifetimeProductId: "prodLifetime",
  stripeAccountId: "acct_Fixture", stripeProductId: "prod_Fixture",
  lifetimePriceId: "price_Lifetime", monthlyPriceId: "price_Monthly", yearlyPriceId: "price_Yearly",
};
const root = "/v2/projects/" + pins.projectId;
const product = (id, store_identifier, type = "subscription") =>
  ({ id, store_identifier, app_id: pins.appId, type, state: "active" });
const monthly = product("prodMonthly", pins.monthlyPriceId);
const yearly = product("prodYearly", pins.yearlyPriceId);
const page = items => Response.json({ items, next_page: null });

function fixture() {
  const env = {
    GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted", GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: EXPECTED.ref, GITHUB_SHA: "a".repeat(40), GITHUB_WORKFLOW_SHA: "a".repeat(40),
    GITHUB_REPOSITORY: EXPECTED.repository, GITHUB_REPOSITORY_ID: EXPECTED.repositoryId,
    GITHUB_WORKFLOW_REF: EXPECTED.repository + "/.github/workflows/payments-catalog.yml@" + EXPECTED.ref,
    GH_TOKEN: "fixture-gh", REVENUECAT_CATALOG_KEY: "fixture-rc", REVENUECAT_PROJECT_ID: pins.projectId,
    CATALOG_OPERATION: "revenuecat-qa", QA_REVENUECAT_CATALOG_PINS: JSON.stringify(pins),
    QA_STRIPE_PRICES_SHA256: qaPricesSha256(pins),
  };
  const data = {
    env, main: env.GITHUB_SHA, writes: [], requests: [], registry: loadRegistry(),
    projects: [{ id: pins.projectId, name: "Still App" }],
    apps: [{ id: pins.appId, type: "stripe", name: "Still Payments QA" }, { id: "appLive", type: "stripe", name: "Still Payments Production" }],
    products: [product(pins.lifetimeProductId, pins.lifetimePriceId, "one_time"), { ...monthly, app_id: "appLive", id: "prodLive", store_identifier: "price_Live" }],
  };
  async function fetcher(url, init) {
    const { origin, pathname, search } = new URL(url);
    data.requests.push([origin, pathname, init.method]);
    assert.equal(init.redirect, "error");
    if (origin === "https://api.github.com") {
      assert.equal(pathname, "/repos/" + EXPECTED.repository + "/git/ref/heads/main");
      assert.equal(init.headers.Authorization, "Bearer fixture-gh");
      assert.equal(init.method, "GET");
      return Response.json({ ref: EXPECTED.ref, object: { type: "commit", sha: data.main } });
    }
    assert.equal(origin, "https://api.revenuecat.com");
    assert.equal(init.headers.Authorization, "Bearer fixture-rc");
    if (init.method === "GET") {
      if (pathname === "/v2/projects") return page(data.projects);
      if (pathname === root + "/apps") return page(data.apps);
      assert.equal(pathname, root + "/products");
      if (data.invalid) return Response.json(data.invalid);
      if (search === "?limit=100") return Response.json({ items: data.products.slice(0, 1), next_page: pathname + "?page=2" });
      assert.equal(search, "?page=2");
      return page(data.products.slice(1));
    }
    assert.equal(init.method, "POST");
    assert.equal(pathname, root + "/products");
    const body = JSON.parse(init.body);
    data.writes.push(body);
    const created = body.store_identifier === pins.monthlyPriceId ? { ...monthly } : { ...yearly };
    if (!data.drop) data.products.push(created);
    return data.after?.(created) ?? Response.json(created);
  }
  const run = (mode = "plan", digest = "") => runQaRevenueCat({
    env: { ...env, CATALOG_MODE: mode, CATALOG_PLAN_SHA256: digest }, fetcher, registry: data.registry,
  });
  return Object.assign(data, { run });
}

test("a protected plan is read-only, a digest authorizes only two receipt products and a clean repeat does nothing", async () => {
  const f = fixture();
  const before = structuredClone(f.products);
  const plan = await f.run();
  assert.deepEqual(plan.actions, ["create-monthly", "create-yearly"]);
  assert.deepEqual(f.writes, []);
  const receipt = await f.run("apply", plan.digest);
  assert.deepEqual(receipt, { ...plan, verified: true });
  assert.doesNotMatch(JSON.stringify(receipt), /price_|prod|appSandbox|projFixture|fixture-|acct_/);
  assert.deepEqual(f.products.slice(0, 2), before);
  assert.deepEqual(f.writes, ["monthly", "yearly"].map(term => ({
    app_id: pins.appId, store_identifier: pins[term + "PriceId"], type: "subscription", display_name: "Still Pro QA " + term,
  })));
  await assert.rejects(f.run("apply", plan.digest), /plan-stale/);
  const repeat = await f.run();
  assert.deepEqual(repeat.actions, ["reuse-monthly", "reuse-yearly"]);
  assert.equal((await f.run("apply", repeat.digest)).verified, true);
  assert.equal(f.writes.length, 2);
  assert.ok(f.requests.every(([, path]) => !/entitlement|package|offering|customer|receipt|attach/.test(path)));
});

test("wrong workflow, production operation, price fingerprint, extra pin or incomplete registry is rejected before any request", async () => {
  for (const mutation of [
    { GITHUB_REF: "refs/heads/other" }, { GITHUB_WORKFLOW_SHA: "b".repeat(40) }, { GITHUB_EVENT_NAME: "push" },
    { GITHUB_REPOSITORY_ID: "other" }, { GITHUB_WORKFLOW_REF: "other" }, { CATALOG_OPERATION: "revenuecat" },
    { REVENUECAT_PROJECT_ID: "projOther" }, { QA_STRIPE_PRICES_SHA256: "" }, { QA_REVENUECAT_CATALOG_PINS: "malformed" },
    { QA_REVENUECAT_CATALOG_PINS: JSON.stringify({ ...pins, unknown: "extra" }) },
    ...["stripeAccountId", "stripeProductId", "lifetimePriceId", "monthlyPriceId", "yearlyPriceId"].map(key =>
      ({ QA_REVENUECAT_CATALOG_PINS: JSON.stringify({ ...pins, [key]: pins[key] + "Wrong" }) })),
  ]) {
    const f = fixture();
    Object.assign(f.env, mutation);
    await assert.rejects(f.run(), /qa-revenuecat-/);
    assert.deepEqual(f.requests, []);
  }
  const f = fixture();
  for (const [mode, digest] of [["plan", "a".repeat(64)], ["apply", ""], ["apply", "A".repeat(64)], ["rotate", ""]])
    await assert.rejects(f.run(mode, digest), /input-invalid/);
  f.registry.items = f.registry.items.filter(item => item.logical_name !== "still_pro_monthly_stripe_price_in_revenuecat");
  await assert.rejects(f.run(), /customer-protection/);
  assert.deepEqual(f.requests, []);
});

test("catalog pin drift, ambiguous pages, cross-app prices and broad product mappings fail closed", async () => {
  for (const change of [
    f => { f.projects[0].name = "Other"; }, f => { f.apps[0].name = "Still Payments Production"; },
    f => { f.apps[0].type = "app_store"; }, f => { f.apps[0].project_id = "projOther"; },
    f => { f.apps.push({ ...f.apps[0], id: "appConflicting" }); },
    f => { f.products[0].type = "subscription"; }, f => { f.products[0].id = "prodChanged"; },
    f => { f.products[0].state = "archived"; }, f => { f.products[0].app_id = "appLive"; },
    f => f.products.push(product("productBroad", pins.stripeProductId)),
    f => f.products.push(product("productExtra", "price_Unknown")),
    f => f.products.push({ ...monthly, app_id: "appLive" }),
    f => f.products.push({ ...monthly, type: "one_time" }),
    f => f.products.push({ ...monthly, state: "archived" }),
    f => f.products.push(monthly, { ...monthly, id: "prodDuplicate" }),
    f => f.products.push({ ...monthly, id: "prodLive" }),
    f => { f.invalid = { items: [] }; },
    f => { f.invalid = { items: [], next_page: "https://unexpected.invalid/" }; },
    f => { f.invalid = { items: [], next_page: root + "/apps?page=2" }; },
  ]) {
    const f = fixture();
    const plan = await f.run();
    change(f);
    await assert.rejects(f.run("apply", plan.digest));
    assert.deepEqual(f.writes, []);
  }
});

test("the plan commits to main and the exact existing product IDs, even when labels are unchanged", async () => {
  const f = fixture();
  f.products.push({ ...monthly });
  const plan = await f.run();
  f.products.at(-1).id = "prodUpdated";
  await assert.rejects(f.run("apply", plan.digest), /plan-stale/);
  f.main = "c".repeat(40);
  await assert.rejects(f.run("apply", plan.digest), /main-moved/);
  assert.deepEqual(f.writes, []);
});

test("a lost response, changed main, bad readback, provider error or mismatched result cannot trigger the next POST", async () => {
  for (const change of [
    f => { f.drop = true; }, f => { f.after = () => { f.main = "d".repeat(40); }; },
    f => { f.after = item => Response.json({ ...item, id: "prodLive" }); },
    f => { f.after = item => Response.json({ ...item, app_id: "appLive" }); },
    f => { f.after = item => Response.json({ ...item, id: "prodChanged" }); },
    f => { f.after = () => { throw new Error("fixture-rc price_Monthly"); }; },
    f => { f.after = () => new Response("fixture-rc price_Monthly", { status: 409 }); },
  ]) {
    const f = fixture();
    const { digest } = await f.run();
    change(f);
    await assert.rejects(f.run("apply", digest), error => !/fixture-rc|price_Monthly/.test(error.message));
    assert.equal(f.writes.length, 1);
  }
});

test("the QA dispatch is separate from live keys, staging credentials and the production catalog operation", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/payments-catalog.yml", import.meta.url), "utf8");
  assert.match(workflow, /options: \[stripe, revenuecat, revenuecat-qa\]/);
  const qa = workflow.slice(workflow.indexOf("- name: Verify or add the two QA"), workflow.indexOf("- name: Verify existing purchases"));
  assert.match(qa, /if: inputs.operation == 'revenuecat-qa'/);
  assert.deepEqual([...qa.matchAll(/secrets\.([A-Z0-9_]+)/g)].map(match => match[1]), ["REVENUECAT_CATALOG_KEY", "QA_REVENUECAT_CATALOG_PINS"]);
  assert.match(qa, /vars\.QA_STRIPE_PRICES_SHA256/);
  assert.doesNotMatch(qa, /STRIPE_CATALOG_KEY|QA_STAGE_|PROD_|SUPABASE|GITHUB_ENV|GITHUB_OUTPUT|upload-artifact/);
  assert.match(qa, /run: node scripts\/release\/qa-revenuecat-catalog\.mjs/);
  assert.match(workflow, /Verify existing purchases[^\n]*\n +if: inputs.operation == 'stripe' \|\| inputs.operation == 'revenuecat'/);
  assert.ok(workflow.indexOf("protection --environment payments-catalog") < workflow.indexOf(qa));
});
