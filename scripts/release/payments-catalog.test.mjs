import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadRegistry } from "./customer-protection.mjs";
import { protectCatalog, readSubscriptionPrices, runCatalog } from "./payments-catalog.mjs";

const additions = JSON.parse(readFileSync(new URL("./fixtures/payments-catalog.json", import.meta.url), "utf8"));
const registry = loadRegistry();
registry.items = [...registry.items.filter((i) => i.term === "lifetime"), ...additions];
const env = {
  GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/main", GITHUB_SHA: "a".repeat(40),
  STRIPE_CATALOG_KEY: ["rk", "live", "fixture"].join("_"), REVENUECAT_CATALOG_KEY: "fixtureKey",
  STRIPE_LIVE_PRODUCT_ID: "prod_Fixture", STRIPE_LIVE_PRICE_ID: "price_Lifetime", STRIPE_RETIRED_PRICE_IDS: "price_Old",
};
const list = (items) => ({ items, next_page: null });
const apple = "appApple", stripe = "appStripe";
const product = (id, app_id, store_identifier, type = "non_consumable") => ({ id, app_id, store_identifier, type, state: "active" });
const price = (plan) => ({
  object: "price", id: "price_" + plan, lookup_key: "still_pro_" + plan, livemode: true, active: true,
  product: env.STRIPE_LIVE_PRODUCT_ID, type: "recurring", unit_amount: plan === "monthly" ? 99 : 599, currency: "usd",
  billing_scheme: "per_unit", recurring: { interval: plan === "monthly" ? "month" : "year", interval_count: 1, usage_type: "licensed" },
});

// Every request, including simulated mutations, terminates here. An unexpected path fails the test.
function fixture() {
  const db = {
    prices: [price("monthly"), price("yearly")], writes: [],
    products: [product("prodApple", apple, "still_pro_v3"), product("prodStripe", stripe, "price_Lifetime"),
      product("prodOld", stripe, "price_Old"), product("prodSync", apple, "still_sync"), product("prodWeb", "appWeb", "still_sync_web")],
    entitlements: [{ id: "entLife", lookup_key: "still_pro_v3", state: "active" }, { id: "entSync", lookup_key: "still_sync", state: "active" }],
    packages: [{ id: "pkgLife", lookup_key: "$rc_lifetime" }],
    links: { entLife: ["prodApple", "prodStripe", "prodOld"], entSync: ["prodSync", "prodWeb"], pkgLife: ["prodApple", "prodStripe"] },
  };
  async function fetcher(url, init) {
    const parsed = new URL(url);
    assert.equal(init.redirect, "error");
    const isStripe = parsed.hostname === "api.stripe.com";
    assert.equal(init.headers.Authorization, "Bearer " + (isStripe ? env.STRIPE_CATALOG_KEY : env.REVENUECAT_CATALOG_KEY));
    const path = parsed.pathname.replace("/v2/projects/projFixture", "");
    const ok = (obj) => Response.json(obj);
    if (init.method === "GET") {
      if (path === "/v1/prices") {
        assert.deepEqual(parsed.searchParams.getAll("lookup_keys[]"), ["still_pro_monthly", "still_pro_yearly"]);
        return ok({ data: db.prices.filter((p) => p.active === (parsed.searchParams.get("active") === "true")), has_more: false });
      }
      if (path === "/v2/projects") return ok(list([{ id: "projFixture" }]));
      if (path === "/apps") return ok(list([{ id: apple, type: "app_store" }, { id: stripe, type: "stripe" }]));
      if (path === "/products") return ok(list(db.products));
      if (path === "/entitlements") return ok(list(db.entitlements));
      if (path === "/offerings") return ok(list([{ id: "offPro", lookup_key: "still_pro_v3" }]));
      if (path === "/offerings/offPro/packages") return ok(list(db.packages));
      const match = path.match(/^\/(packages|entitlements)\/(\w+)\/products$/);
      if (match) return ok(list(db.links[match[2]].map((id) => {
        const item = db.products.find((p) => p.id === id);
        return match[1] === "packages" ? { product: item, eligibility_criteria: "all" } : item;
      })));
    } else {
      assert.equal(init.method, "POST");
      const data = isStripe ? Object.fromEntries(new URLSearchParams(init.body)) : JSON.parse(init.body);
      db.writes.push({ path, data, headers: init.headers });
      if (path === "/v1/prices") {
        const added = price(data.lookup_key.split("_").at(-1));
        db.prices.push(added);
        return ok(added);
      }
      const id = "added" + db.writes.length;
      const item = { id, ...data, state: "active" };
      if (path === "/products") db.products.push(item);
      else if (path === "/entitlements" || path === "/offerings/offPro/packages") {
        (path === "/entitlements" ? db.entitlements : db.packages).push(item);
        db.links[id] = [];
      } else if (path.endsWith("/actions/attach_products")) {
        db.links[path.split("/")[2]].push(...(data.product_ids ?? data.products.map((p) => p.product_id)));
      } else assert.fail(path);
      return ok(item);
    }
    assert.fail(path);
  }
  const opts = { env, fetcher, stripeVersion: "fixture", registry };
  const run = (operation, overrides = {}) => runCatalog({ ...opts, operation, mode: "plan", ...overrides });
  const apply = async (operation) => run(operation, { mode: "apply", digest: (await run(operation)).digest });
  return { db, run, apply, opts };
}

test("only the missing yearly price is planned and read back, preserving the lifetime price", async () => {
  const { db, run, apply } = fixture();
  db.prices.pop();
  const plan = await run("stripe");
  assert.deepEqual(plan.actions, ["create still_pro_yearly_stripe_price"]);
  assert.deepEqual(db.writes, []);
  assert.doesNotMatch(JSON.stringify(plan), /prod_Fixture|price_Lifetime|price_monthly|fixtureKey|price_Old/);
  await apply("stripe");
  assert.equal(db.writes.length, 1);
  const [{ path, data, headers }] = db.writes;
  assert.equal(path, "/v1/prices");
  assert.equal(data.product, env.STRIPE_LIVE_PRODUCT_ID);
  assert.equal(data.currency, "usd");
  assert.equal(data.unit_amount, "599");
  assert.equal(data["recurring[interval]"], "year");
  assert.ok(headers["Idempotency-Key"]);
  assert.deepEqual((await run("stripe")).actions, []);
});

test("the gate reads both verified price IDs, never an inactive, duplicate, retired or malformed price", async () => {
  assert.deepEqual(await readSubscriptionPrices(fixture().opts), { monthly: "price_monthly", yearly: "price_yearly" });
  for (const change of [{ active: false }, { livemode: false }, { unit_amount: 100 }, { product: "prod_Other" }, { id: "price_Old" },
    { id: "price_Lifetime" }, { type: "one_time" }, { recurring: { ...price("monthly").recurring, interval: "year" } }, { currency: "eur" }]) {
    const { db, opts } = fixture();
    Object.assign(db.prices[0], change);
    await assert.rejects(readSubscriptionPrices(opts));
    assert.deepEqual(db.writes, []);
  }
  const { db, opts } = fixture();
  db.prices.push(price("monthly"));
  await assert.rejects(readSubscriptionPrices(opts));
  db.prices.length = 1;
  await assert.rejects(readSubscriptionPrices(opts));
});

test("a stale plan, incorrect ref or missing registry items cannot authorize a write", async () => {
  const { db, run } = fixture();
  db.prices.pop();
  const plan = await run("stripe");
  for (const overrides of [{ digest: "" }, { env: { ...env, GITHUB_SHA: "b".repeat(40) } },
    { env: { ...env, GITHUB_REF: "refs/heads/other" } }, { registry: loadRegistryWithoutPlans() }]) {
    await assert.rejects(run("stripe", { mode: "apply", digest: plan.digest, ...overrides }));
  }
  db.prices.shift();
  await assert.rejects(run("stripe", { mode: "apply", digest: plan.digest }));
  assert.deepEqual(db.writes, []);
});

function loadRegistryWithoutPlans() {
  return { ...registry, items: registry.items.filter((i) => i.term === "lifetime") };
}

test("RevenueCat only adds subscriptions to the separate entitlement and the two new packages", async () => {
  const { db, run, apply } = fixture();
  const previous = structuredClone(db.links);
  const plan = await run("revenuecat");
  assert.ok(plan.actions.length);
  assert.deepEqual(db.writes, []);
  assert.doesNotMatch(JSON.stringify(plan), /price_(monthly|yearly|Old|Lifetime)|prodApple|appApple|projFixture|fixtureKey|trial_30d/);
  await apply("revenuecat");
  assert.deepEqual((await run("revenuecat")).actions, []);
  for (const [id, attached] of Object.entries(previous)) assert.deepEqual(db.links[id], attached);
  const subscriptions = db.products.filter((p) => p.type === "subscription");
  assert.deepEqual(subscriptions.map((p) => p.store_identifier).sort(), ["price_monthly", "price_yearly", "still_pro_monthly", "still_pro_yearly"]);
  const entitlement = db.entitlements.find((e) => e.lookup_key === "still_pro_subscription");
  assert.deepEqual(db.links[entitlement.id].sort(), subscriptions.map((p) => p.id).sort());
  for (const [key, planName] of [["$rc_monthly", "monthly"], ["$rc_annual", "yearly"]]) {
    const packageId = db.packages.find((p) => p.lookup_key === key).id;
    const attached = db.links[packageId];
    const sent = db.writes.filter(({ path }) => path === `/packages/${packageId}/actions/attach_products`)
      .flatMap(({ data }) => data.products);
    assert.deepEqual(sent.map((p) => p.eligibility_criteria), ["all", "all"]);
    assert.deepEqual(attached.sort(), subscriptions.filter((p) => p.store_identifier.endsWith(planName)).map((p) => p.id).sort());
  }
});

test("ambiguous parent-product mapping, lifetime leakage, missing old rights and a conflicting package stop planning", async () => {
  for (const change of [
    (db) => db.products.push(product("parent", stripe, env.STRIPE_LIVE_PRODUCT_ID)),
    (db) => { db.products.push(product("sub", stripe, "price_yearly", "subscription")); db.links.entLife.push("sub"); },
    (db) => db.links.entSync.pop(),
    (db) => db.links.entLife.pop(),
    (db) => db.links.pkgLife.shift(),
    (db) => { db.packages.push({ id: "conflict", lookup_key: "$rc_annual" }); db.links.conflict = ["prodApple"]; },
  ]) {
    const { db, run } = fixture();
    change(db);
    await assert.rejects(run("revenuecat"));
    assert.deepEqual(db.writes, []);
  }
});

test("no destructive action or shorter term on a lifetime item passes catalog protection", () => {
  for (const action of ["archive", "delete", "remap_entitlement", "remove_from_access_mapping", "revoke_access", "add_product", "update_display"]) {
    assert.throws(() => protectCatalog(registry, [{
      provider: "revenuecat", kind: "product", identifier: "still_pro_v3", action, benefit: "still_pro_v3", term: "subscription",
    }]), /customer-protection/);
  }
});

test("RevenueCat previews dependencies but cannot apply before Stripe", async () => {
  const { db, run } = fixture();
  db.prices = [];
  const plan = await run("revenuecat");
  assert.equal(plan.ready, false);
  assert.equal(plan.digest, null);
  await assert.rejects(run("revenuecat", { mode: "apply", digest: "a".repeat(64) }), /plan-stale/);
  assert.deepEqual(db.writes, []);
});

test("provider errors are sanitized and a failed readback never reports success", async () => {
  const { db, run, opts } = fixture();
  db.prices.pop();
  const { digest } = await run("stripe");
  const fetcher = async (url, init) => {
    if (init.method === "POST") return Response.json(price("yearly")); // Provider answered but never stored it.
    return opts.fetcher(url, init);
  };
  await assert.rejects(run("stripe", { digest, mode: "apply", fetcher }), /catalog-readback-failed/);
  await assert.rejects(run("stripe", { fetcher: async () => { throw new Error("private provider detail"); } }),
    (e) => e.message === "catalog-provider-unreadable");
});

test("an incomplete or foreign RevenueCat page, or app mismatch, aborts before writes", async () => {
  for (const result of [{ items: [], next_page: "https://other.test/" }, { items: [] }, list([{ id: stripe, type: "app_store" }])]) {
    const { db, run, opts } = fixture();
    const fetcher = (url, init) => url.includes("/apps?") ? Response.json(result) : opts.fetcher(url, init);
    await assert.rejects(run("stripe", { fetcher }));
    assert.deepEqual(db.writes, []);
  }
});

test("the dispatch is main-only, serialized, pinned and gated before any provider writes", () => {
  const source = readFileSync(new URL("../../.github/workflows/payments-catalog.yml", import.meta.url), "utf8");
  for (const check of ["if: github.ref == 'refs/heads/main'", "environment: payments-catalog", "cancel-in-progress: false",
    "default: plan", "persist-credentials: false", "commits/main", "protection --environment payments-catalog",
    "--only stripe,revenuecat --catalog-bootstrap --fail-skipped", "CATALOG_PLAN_SHA256", "node scripts/release/payments-catalog.mjs"]) {
    assert.ok(source.includes(check), check);
  }
  assert.ok(source.indexOf("protection --environment") < source.indexOf("secrets."));
  assert.ok(source.indexOf("--catalog-bootstrap") < source.indexOf("node scripts/release/payments-catalog.mjs"));
  assert.doesNotMatch(source, /pull_request|actions: write|contents: write|secrets\.PROD_/);
  for (const entry of source.matchAll(/uses: (\S+)/g)) assert.match(entry[1], /@[a-f0-9]{40}$/);
});

test("a changed partial attachment needs a fresh plan even when the public action label is unchanged", async () => {
  const { db, run, apply } = fixture();
  await apply("revenuecat");
  const pkg = db.packages.find((p) => p.lookup_key === "$rc_annual");
  const previous = db.links[pkg.id];
  db.links[pkg.id] = [previous[0]];
  const { digest } = await run("revenuecat");
  db.links[pkg.id] = [previous[1]];
  const count = db.writes.length;
  await assert.rejects(run("revenuecat", { mode: "apply", digest }), /plan-stale/);
  assert.equal(db.writes.length, count);
});

test("a provider returning a lifetime reference cannot authorize a subscription attachment", async () => {
  const { db, run, opts } = fixture();
  const { digest } = await run("revenuecat");
  const fetcher = async (url, init) => {
    if (init.method === "POST" && url.endsWith("/entitlements")) {
      return Response.json({ id: "entLife", state: "active", lookup_key: "still_pro_subscription" });
    }
    return opts.fetcher(url, init);
  };
  await assert.rejects(run("revenuecat", { mode: "apply", digest, fetcher }));
  assert.deepEqual(db.writes, []);
});
