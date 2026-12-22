// Tests for scripts/release/purchase-gate.mjs. Every outside read is a fake: no request reaches
// production, Stripe, RevenueCat or Apple. The Deno parser test runs the real server parsers when
// Deno is installed and is skipped otherwise (the Node CI job has no Deno; the gate workflow does).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadRegistry } from "./customer-protection.mjs";
import {
  CHECKS,
  GRAMMAR_PATHS,
  cachingPolicyFetch,
  checkAccessMappings,
  checkAppleIap,
  checkCheckoutProbe,
  checkRevenueCat,
  checkSalesList,
  checkShippedGrammars,
  checkStripe,
  checkoutRouteConfigured,
  combineReceipts,
  committedSalesBody,
  denoParsers,
  grammarVerdict,
  liveStripeIds,
  loadTsGrammar,
  main,
  parseArgs,
  proposedFromEnv,
  readGrammarRevisions,
  receiptOf,
  render,
  runGate,
  swiftGrammarSets,
  tsGrammarSets,
  unmappedRegistered,
  UsageError,
} from "./purchase-gate.mjs";
import { MAX_SALES_BUILDS, PRODUCTION_SALES_BUILDS } from "./sales-list.mjs";
import { isShallow, ROOT } from "./version.mjs";

const registry = loadRegistry();
const ORIGIN = "https://example-project.supabase.co";
const TS_SOURCE = readFileSync(join(ROOT, GRAMMAR_PATHS.ts), "utf8");
const SWIFT_SOURCE = readFileSync(join(ROOT, GRAMMAR_PATHS.swift), "utf8");
const work = mkdtempSync(join(tmpdir(), "purchase-gate-test-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true }));
const grammar = await loadTsGrammar(TS_SOURCE, work, "head");

const policyBody = (overrides = {}) => ({
  schema: 1,
  environment: "production",
  revision: 7,
  salesEnabled: true,
  channels: { apple: { enabled: true, offer: "still-pro-v3" }, web: { enabled: true, offer: "still-pro-v3" } },
  builds: PRODUCTION_SALES_BUILDS.map(({ surface, build }) => ({ surface, build })),
  ...overrides,
});
const bytes = (value) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));

/** A fetch fake: route(url, init) returns { status, body } or throws. Records every call. */
function fakeFetch(route) {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const answer = await route(String(url), init);
    const body = answer.body === undefined ? "" : typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body);
    return new Response(body, { status: answer.status ?? 200, headers: { "Content-Type": "application/json" } });
  };
  fetcher.calls = calls;
  return fetcher;
}
const policyFetch = (body, status = 200) => fakeFetch(() => ({ status, body }));
const codes = (r) => r.problems.map((p) => p.code);

// ── a. sales list ────────────────────────────────────────────────────────────────────────────────

test("sales-list passes when production sells and admits every listed version", async () => {
  const r = await checkSalesList({ fetcher: policyFetch(policyBody()), origin: ORIGIN });
  assert.equal(r.status, "pass");
  assert.match(r.notes.join(" "), /live sales revision 7/);
});

test("sales-list refuses a missing version, sales off, an unreadable policy and an over-cap list", async () => {
  const short = policyBody({ builds: policyBody().builds.slice(1) });
  assert.deepEqual(codes(await checkSalesList({ fetcher: policyFetch(short), origin: ORIGIN })), ["sales-list-not-admitted"]);
  assert.deepEqual(codes(await checkSalesList({ fetcher: policyFetch(policyBody({ salesEnabled: false })), origin: ORIGIN })), ["sales-off"]);
  assert.deepEqual(codes(await checkSalesList({ fetcher: policyFetch("oops", 500), origin: ORIGIN })), ["sales-list-unreadable"]);
  const many = Array.from({ length: MAX_SALES_BUILDS + 1 }, (_, i) => ({ surface: "chrome_desktop", build: `9.0.${i}` }));
  assert.ok(codes(await checkSalesList({ fetcher: policyFetch(policyBody()), origin: ORIGIN, builds: many })).includes("sales-list-over-cap"));
});

test("sales-list checks each --surface version against the live policy", async () => {
  const versions = { extension: "9.9.9", apple: "9.9", appleBuild: 1, paidTier: true };
  const r = await checkSalesList({ fetcher: policyFetch(policyBody()), origin: ORIGIN, versions, surfaces: [{ surface: "chrome_desktop" }] });
  assert.deepEqual(codes(r), ["sales-surface-not-admitted"]);
  const ok = await checkSalesList({ fetcher: policyFetch(policyBody()), origin: ORIGIN, versions, surfaces: [{ surface: "chrome_desktop", build: "3.1.2" }] });
  assert.equal(ok.status, "pass");
});

test("sales-list with a proposed body checks that body, not production", async () => {
  const fetcher = policyFetch("never", 500);
  const good = await checkSalesList({ fetcher, source: "proposed", proposedBodies: [{ label: "p", bytes: bytes(policyBody()) }] });
  assert.equal(good.status, "pass");
  assert.equal(fetcher.calls.length, 0);
  const dropped = await checkSalesList({ fetcher, source: "proposed", proposedBodies: [{ label: "p", bytes: bytes(policyBody({ builds: [] })) }] });
  assert.deepEqual(codes(dropped), ["proposed-body-drops-listed"]);
  const off = await checkSalesList({ fetcher, source: "proposed", proposedBodies: [{ label: "p", bytes: bytes(policyBody({ salesEnabled: false })) }] });
  assert.ok(codes(off).includes("proposed-body-sales-off"));
  const deliberateOff = await checkSalesList({ fetcher, source: "proposed", salesMode: "off", proposedBodies: [] });
  assert.equal(deliberateOff.status, "pass");
  assert.deepEqual(codes(await checkSalesList({ fetcher, source: "proposed", proposedBodies: [] })), ["proposed-body-missing"]);
});

test("the policy is read once per run and replayed to every check", async () => {
  const inner = policyFetch(policyBody());
  const fetcher = cachingPolicyFetch(inner);
  const live = await fetcher.liveBody(ORIGIN);
  const r = await checkSalesList({ fetcher, origin: ORIGIN });
  assert.equal(r.status, "pass");
  assert.equal(JSON.parse(new TextDecoder().decode(live)).revision, 7);
  assert.equal(inner.calls.length, 1);
});

// ── b. shipped clients' grammar ─────────────────────────────────────────────────────────────────

test("the TypeScript grammar loads from source and refuses a new offer id, too many builds and bad bytes", () => {
  assert.equal(grammarVerdict(grammar, bytes(policyBody())), null);
  assert.equal(grammarVerdict(grammar, bytes(policyBody({ channels: { apple: { enabled: true, offer: "still-pro-v4" }, web: { enabled: true, offer: "still-pro-v3" } } }))), "invalid");
  const many = Array.from({ length: 33 }, (_, i) => ({ surface: "chrome_desktop", build: `9.0.${i}` }));
  assert.equal(grammarVerdict(grammar, bytes(policyBody({ builds: many }))), "invalid");
  assert.equal(grammarVerdict(grammar, bytes(policyBody({ extra: true }))), "invalid");
  assert.equal(grammarVerdict(grammar, bytes(`${JSON.stringify(policyBody())}${" ".repeat(9000)}`)), "oversized");
});

test("a grammar revision that imports another module fails closed", async () => {
  await assert.rejects(loadTsGrammar(`import { x } from "./other.ts";\n${TS_SOURCE}`, work, "imports"), /imports other modules/);
});

test("the Swift and TypeScript grammars declare the same closed sets at HEAD", () => {
  assert.deepEqual(swiftGrammarSets(SWIFT_SOURCE), tsGrammarSets(grammar));
  assert.deepEqual(swiftGrammarSets(SWIFT_SOURCE).salesOffers, ["still-pro-v3"]);
});

const revision = (overrides = {}) => ({ commit: "a".repeat(40), ts: TS_SOURCE, swift: SWIFT_SOURCE, tsBlob: "t1", swiftBlob: "s1", ...overrides });
const load = (source, name) => loadTsGrammar(source, work, name);

test("shipped-grammars passes when every shipped grammar accepts every body", async () => {
  const r = await checkShippedGrammars({ bodies: [{ label: "live", bytes: bytes(policyBody()) }], revisions: [revision(), revision({ commit: "HEAD" })], load });
  assert.equal(r.status, "pass");
});

test("shipped-grammars refuses a body a shipped grammar rejects, naming the first commit", async () => {
  const body = bytes(policyBody({ channels: { apple: { enabled: true, offer: "still-pro-v4" }, web: { enabled: true, offer: "still-pro-v4" } } }));
  const r = await checkShippedGrammars({ bodies: [{ label: "proposed sales body", bytes: body }], revisions: [revision()], load });
  assert.deepEqual(codes(r), ["shipped-grammar-refuses"]);
  assert.match(r.problems[0].detail, /aaaaaaaa/);
});

test("an older shipped grammar that lacks a newer offer refuses it even when HEAD accepts it", async () => {
  // HEAD learns still-pro-v4 (in TypeScript and Swift); an installed client from before does not.
  const newer = TS_SOURCE.replace('SALES_OFFERS = Object.freeze(["still-pro-v3"]', 'SALES_OFFERS = Object.freeze(["still-pro-v3", "still-pro-v4"]');
  const newerSwift = SWIFT_SOURCE.replace('salesOffers = ["still-pro-v3"]', 'salesOffers = ["still-pro-v3", "still-pro-v4"]');
  assert.notEqual(newer, TS_SOURCE);
  assert.notEqual(newerSwift, SWIFT_SOURCE);
  const body = bytes(policyBody({ channels: { apple: { enabled: true, offer: "still-pro-v4" }, web: { enabled: true, offer: "still-pro-v3" } } }));
  const r = await checkShippedGrammars({
    bodies: [{ label: "proposed", bytes: body }],
    revisions: [revision({ commit: "b".repeat(40) }), revision({ commit: "HEAD", ts: newer, tsBlob: "t2", swift: newerSwift, swiftBlob: "s2" })],
    load,
  });
  assert.deepEqual(codes(r), ["shipped-grammar-refuses"]);
  assert.match(r.problems[0].detail, /bbbbbbbb/);
});

test("shipped-grammars refuses Swift drift, a missing grammar file and an unreadable Swift grammar", async () => {
  const drift = SWIFT_SOURCE.replace('salesOffers = ["still-pro-v3"]', 'salesOffers = ["still-pro-v3", "still-pro-v4"]');
  const body = [{ label: "live", bytes: bytes(policyBody()) }];
  assert.deepEqual(codes(await checkShippedGrammars({ bodies: body, revisions: [revision({ swift: drift })], load })), ["swift-grammar-drift"]);
  assert.deepEqual(codes(await checkShippedGrammars({ bodies: body, revisions: [revision({ ts: null, tsBlob: null })], load })), ["grammar-unreadable"]);
  assert.deepEqual(codes(await checkShippedGrammars({ bodies: body, revisions: [revision({ swift: null, swiftBlob: null })], load })), ["swift-grammar-unreadable"]);
  assert.deepEqual(codes(await checkShippedGrammars({ bodies: body, revisions: [revision({ swift: "enum ProductPolicy {}" })], load })), ["swift-grammar-unreadable"]);
  assert.equal((await checkShippedGrammars({ bodies: [], revisions: [revision()], load })).status, "skipped");
});

test("the committed production bodies parse with the HEAD grammar", async () => {
  for (const mode of ["on", "off"]) assert.equal(grammarVerdict(grammar, await committedSalesBody(mode, 12)), null, mode);
});

test("every paid version.json revision and HEAD are among the grammar revisions read from git", { skip: isShallow(ROOT) && "shallow clone" }, () => {
  const revisions = readGrammarRevisions(ROOT);
  assert.ok(revisions.length >= 10, "the paid history looks truncated");
  assert.equal(revisions.at(-1).commit, "HEAD");
  assert.ok(revisions.every((r) => r.ts && r.swift), "every shipped commit has both grammar files");
  assert.ok(revisions.some((r) => r.commit.startsWith("647ba03b")), "3.0.1 is a shipped commit");
});

// ── c. access mappings ──────────────────────────────────────────────────────────────────────────

const mapping = (extra = []) =>
  JSON.stringify([
    { product_id: "p1", app_id: "a1", store_identifier: "still_pro_v3", entitlement_lookup_key: "still_pro_v3", store: "app_store" },
    { product_id: "p2", app_id: "a1", store_identifier: "still_sync", entitlement_lookup_key: "still_sync", store: "app_store" },
    { product_id: "p3", app_id: "a2", store_identifier: "still_sync_web", entitlement_lookup_key: "still_sync", store: "rc_billing" },
    { product_id: "p4", app_id: "a3", store_identifier: "price_Live1", entitlement_lookup_key: "still_pro_v3", store: "stripe", benefit_product: "still_pro_v3" },
    ...extra,
  ]);
const proposed = (overrides = {}) => ({ ACCESS_PROVIDER_PRODUCTS_JSON: mapping(), STRIPE_PRICE_ID: "price_Live1", STRIPE_PRODUCT_ID: "prod_Live1", ...overrides });
const allPass = async (values) => ["provider-mappings-parse", "checkout-bindings"].filter(() => values).map((name) => ({ name, pass: true }));

test("access-mappings passes a full proposal the server parsers accept", async () => {
  const r = await checkAccessMappings({ registry, coverage: () => [], proposed: proposed(), runParsers: allPass });
  assert.equal(r.status, "pass");
});

test("access-mappings reports coverage gaps and skips the dry run without proposed values", async () => {
  const r = await checkAccessMappings({ registry, coverage: () => [{ identifier: "still_pro_v4", field: "productId", source: "x.ts" }], proposed: null, runParsers: allPass });
  assert.deepEqual(codes(r), ["coverage-missing"]);
  assert.match(r.notes.join(" "), /not dry-run/);
});

test("access-mappings maps each server parser refusal to its code", async () => {
  const runParsers = async () => [{ name: "provider-mappings-parse", pass: false }, { name: "apple-products-parse", pass: false }, { name: "checkout-bindings", pass: false }];
  const r = await checkAccessMappings({ registry, coverage: () => [], proposed: proposed(), runParsers });
  assert.deepEqual(codes(r), ["mapping-parse-refused", "apple-products-refused", "checkout-bindings-refused"]);
});

test("access-mappings fails closed when the parsers cannot run, and refuses a half-changed pair", async () => {
  const unavailable = await checkAccessMappings({ registry, coverage: () => [], proposed: proposed(), runParsers: async () => { throw new Error("deno is not installed"); } });
  assert.deepEqual(codes(unavailable), ["mapping-dry-run-unavailable"]);
  const half = await checkAccessMappings({ registry, coverage: () => [], proposed: { ACCESS_PROVIDER_PRODUCTS_JSON: mapping() }, runParsers: allPass });
  assert.ok(codes(half).includes("mapping-pair-incomplete"));
  const priceOnly = await checkAccessMappings({ registry, coverage: () => [], proposed: { STRIPE_PRICE_ID: "price_Live2", STRIPE_PRODUCT_ID: "prod_Live1" }, runParsers: allPass });
  assert.ok(codes(priceOnly).includes("mapping-pair-incomplete"));
});

test("every registered product, the configured price and every retired price must stay mapped", () => {
  assert.deepEqual(unmappedRegistered(registry, mapping(), "price_Live1"), []);
  const withoutLegacy = JSON.stringify(JSON.parse(mapping()).filter((e) => e.store_identifier !== "still_sync_web"));
  assert.deepEqual(unmappedRegistered(registry, withoutLegacy, "price_Live1"), ["still_sync_web"]);
  assert.equal(unmappedRegistered(registry, mapping(), "price_Live2").length, 1);
  assert.equal(unmappedRegistered(registry, mapping(), "price_Live1", ["price_Old1"]).length, 1);
  assert.deepEqual(unmappedRegistered(registry, "not json", "price_Live1"), ["(the proposed mapping is not JSON)"]);
});

test("access-mappings refuses a proposal that drops a past buyer's product", async () => {
  const dropped = JSON.stringify(JSON.parse(mapping()).filter((e) => e.store_identifier !== "still_sync"));
  const r = await checkAccessMappings({ registry, coverage: () => [], proposed: proposed({ ACCESS_PROVIDER_PRODUCTS_JSON: dropped }), runParsers: allPass });
  assert.deepEqual(codes(r), ["mapping-missing-protected-product"]);
  const retired = await checkAccessMappings({ registry, coverage: () => [], proposed: proposed(), runParsers: allPass, retiredPriceIds: ["price_Old1"] });
  assert.deepEqual(codes(retired), ["mapping-missing-protected-product"]);
});

test("proposed values come from PREFIX<NAME> environment variables, only the mapping names", () => {
  assert.equal(proposedFromEnv({}, "PROD_"), null);
  assert.deepEqual(proposedFromEnv({ PROD_STRIPE_PRICE_ID: "price_X", PROD_STRIPE_SECRET_API_KEY: "never", PROD_STRIPE_PRODUCT_ID: " " }, "PROD_"), { STRIPE_PRICE_ID: "price_X" });
});

const deno = spawnSync("deno", ["--version"], { stdio: "ignore" }).status === 0;
test("the real server parsers refuse duplicate, over-cap, malformed and unbound mappings", { skip: !deno && "deno is not installed" }, async () => {
  const run = denoParsers(ROOT);
  const verdicts = async (values) => Object.fromEntries((await run(values)).map(({ name, pass }) => [name, pass]));
  const apple = JSON.stringify([{ bundleId: "com.chartash.still", appAppleId: 1, productId: "still_pro_v3" }]);
  assert.deepEqual(await verdicts({ ...proposed(), ACCESS_APPLE_PRODUCTS_JSON: apple }), { "provider-mappings-parse": true, "apple-products-parse": true, "checkout-bindings": true });
  const entries = JSON.parse(mapping());
  const duplicate = JSON.stringify([...entries, { ...entries[0] }]);
  assert.equal((await verdicts(proposed({ ACCESS_PROVIDER_PRODUCTS_JSON: duplicate })))["provider-mappings-parse"], false);
  const overCap = JSON.stringify(Array.from({ length: 17 }, (_, i) => ({ ...entries[0], product_id: `p${i}` })));
  assert.equal((await verdicts(proposed({ ACCESS_PROVIDER_PRODUCTS_JSON: overCap })))["provider-mappings-parse"], false);
  const malformed = JSON.stringify([{ ...entries[0], store_identifier: "still_pro_v4", entitlement_lookup_key: "still_pro_v4" }]);
  assert.equal((await verdicts(proposed({ ACCESS_PROVIDER_PRODUCTS_JSON: malformed })))["provider-mappings-parse"], false);
  assert.equal((await verdicts(proposed({ ACCESS_PROVIDER_PRODUCTS_JSON: "[" })))["provider-mappings-parse"], false);
  // The mapping names another Stripe price than the configured one: the checkout binding refuses.
  assert.equal((await verdicts(proposed({ STRIPE_PRICE_ID: "price_Other1" })))["checkout-bindings"], false);
  assert.equal((await verdicts({ ACCESS_APPLE_PRODUCTS_JSON: JSON.stringify([{ bundleId: "com.chartash.still", appAppleId: 1, productId: "still_sync" }]) }))["apple-products-parse"], false);
});

// ── d. providers ────────────────────────────────────────────────────────────────────────────────

const STRIPE_KEY = ["rk", "live", "TestOnlyNotAKey123"].join("_");
const stripeEnv = { STRIPE_CATALOG_KEY: STRIPE_KEY, PROD_STRIPE_PRICE_ID: "price_Live1", PROD_STRIPE_PRODUCT_ID: "prod_Live1" };
const stripeRoute = (overrides = {}) => (url) => {
  if (url.endsWith("/prices/price_Live1")) return { body: { object: "price", active: true, product: "prod_Live1", type: "one_time", livemode: true, ...overrides.price } };
  if (url.endsWith("/products/prod_Live1")) return { body: { object: "product", active: true, ...overrides.product } };
  if (url.endsWith("/prices/price_Old1")) return overrides.old ?? { body: { object: "price", active: false, product: "prod_Live1" } };
  return { status: 404, body: { error: { type: "invalid_request_error" } } };
};

test("the live Stripe IDs come from the catalog names first, then the deploy's staged names", () => {
  assert.deepEqual(liveStripeIds({ STRIPE_LIVE_PRICE_ID: "price_A", PROD_STRIPE_PRICE_ID: "price_B", PROD_STRIPE_PRODUCT_ID: "prod_B", STRIPE_RETIRED_PRICE_IDS: "price_C, price_D" }), { price: "price_A", product: "prod_B", retired: ["price_C", "price_D"] });
  assert.deepEqual(liveStripeIds({ PROD_STRIPE_RETIRED_PRICE_IDS: '["price_E"]' }), { price: "", product: "", retired: ["price_E"] });
});

test("stripe is skipped without its key or the configured IDs", async () => {
  assert.equal((await checkStripe({ env: {}, fetcher: fakeFetch(stripeRoute()), registry })).status, "skipped");
  assert.equal((await checkStripe({ env: { STRIPE_CATALOG_KEY: STRIPE_KEY }, fetcher: fakeFetch(stripeRoute()), registry })).status, "skipped");
});

test("stripe passes an active one-time live price on its active product, read with the server's API version", async () => {
  const fetcher = fakeFetch(stripeRoute());
  const r = await checkStripe({ env: stripeEnv, fetcher, registry, stripeVersion: "2026-09-30.endive" });
  assert.equal(r.status, "pass");
  for (const call of fetcher.calls) {
    assert.equal(call.init.method, "GET");
    assert.equal(call.init.headers.Authorization, `Bearer ${STRIPE_KEY}`);
    assert.equal(call.init.headers["Stripe-Version"], "2026-09-30.endive");
    assert.match(call.url, /^https:\/\/api\.stripe\.com\/v1\/(prices|products)\//);
  }
});

test("stripe refuses an inactive, moved, recurring or test price, an inactive product and a lost retired price", async () => {
  const run = (overrides, env = stripeEnv) => checkStripe({ env, fetcher: fakeFetch(stripeRoute(overrides)), registry });
  assert.deepEqual(codes(await run({ price: { active: false } })), ["stripe-price-inactive"]);
  assert.deepEqual(codes(await run({ price: { product: "prod_Other" } })), ["stripe-product-mismatch"]);
  assert.deepEqual(codes(await run({ price: { type: "recurring" } })), ["stripe-price-not-one-time"]);
  assert.deepEqual(codes(await run({ price: { livemode: false } })), ["stripe-price-not-live"]);
  assert.deepEqual(codes(await run({ product: { active: false } })), ["stripe-product-inactive"]);
  const withRetired = { ...stripeEnv, PROD_STRIPE_RETIRED_PRICE_IDS: "price_Old1" };
  assert.equal((await run({}, withRetired)).status, "pass");
  assert.deepEqual(codes(await run({ old: { status: 404, body: {} } }, withRetired)), ["stripe-retired-price-missing"]);
  assert.deepEqual(codes(await run({ old: { status: 500, body: {} } }, withRetired)), ["stripe-unreadable"]);
  assert.deepEqual(codes(await run({}, { ...stripeEnv, PROD_STRIPE_PRICE_ID: "nope" })), ["stripe-config-invalid"]);
});

const RC_KEY = ["sk", "TestOnlyNotARevenueCatKey"].join("_");
function rcRoute({ attached = {}, projects = [{ id: "proj1" }], entitlements } = {}) {
  const ents = entitlements ?? [
    { id: "entl_pro", lookup_key: "still_pro_v3", state: "active" },
    { id: "entl_sync", lookup_key: "still_sync", state: "active" },
  ];
  const products = {
    entl_pro: attached.entl_pro ?? ["still_pro_v3", "price_Live1"],
    entl_sync: attached.entl_sync ?? ["still_sync", "still_sync_web"],
  };
  return (url) => {
    const path = new URL(url).pathname + new URL(url).search;
    if (path.startsWith("/v2/projects?")) return { body: { object: "list", items: projects } };
    if (path.startsWith("/v2/projects/proj1/entitlements?")) return { body: { object: "list", items: ents } };
    const m = /^\/v2\/projects\/proj1\/entitlements\/([^/]+)\/products\?(.*)$/.exec(path);
    if (m) {
      const ids = products[m[1]] ?? [];
      // Two pages, to prove next_page is followed.
      if (!m[2].includes("starting_after")) return { body: { object: "list", items: ids.slice(0, 1).map((s) => ({ store_identifier: s })), next_page: `/v2/projects/proj1/entitlements/${m[1]}/products?limit=100&starting_after=x` } };
      return { body: { object: "list", items: ids.slice(1).map((s) => ({ store_identifier: s })) } };
    }
    return { status: 404, body: {} };
  };
}
const rcEnv = { REVENUECAT_CATALOG_KEY: RC_KEY, PROD_STRIPE_PRICE_ID: "price_Live1" };

test("revenuecat is skipped without its key and passes when every registered product is attached", async () => {
  assert.equal((await checkRevenueCat({ env: {}, fetcher: fakeFetch(rcRoute()), registry })).status, "skipped");
  const fetcher = fakeFetch(rcRoute());
  const r = await checkRevenueCat({ env: rcEnv, fetcher, registry });
  assert.equal(r.status, "pass", JSON.stringify(r.problems));
  assert.ok(fetcher.calls.every((c) => c.init.method === "GET" && c.init.headers.Authorization === `Bearer ${RC_KEY}`));
});

test("revenuecat refuses a detached product, a missing or archived entitlement and an ambiguous project", async () => {
  const detached = await checkRevenueCat({ env: rcEnv, fetcher: fakeFetch(rcRoute({ attached: { entl_sync: ["still_sync"] } })), registry });
  assert.deepEqual(codes(detached), ["revenuecat-product-detached"]);
  const noPrice = await checkRevenueCat({ env: rcEnv, fetcher: fakeFetch(rcRoute({ attached: { entl_pro: ["still_pro_v3"] } })), registry });
  assert.deepEqual(codes(noPrice), ["revenuecat-product-detached"]);
  const missing = await checkRevenueCat({ env: rcEnv, fetcher: fakeFetch(rcRoute({ entitlements: [{ id: "entl_pro", lookup_key: "still_pro_v3", state: "active" }] })), registry });
  assert.deepEqual([...new Set(codes(missing))], ["revenuecat-entitlement-missing"]);
  const archived = await checkRevenueCat({ env: rcEnv, fetcher: fakeFetch(rcRoute({ entitlements: [{ id: "entl_pro", lookup_key: "still_pro_v3", state: "inactive" }, { id: "entl_sync", lookup_key: "still_sync", state: "active" }] })), registry });
  assert.deepEqual([...new Set(codes(archived))], ["revenuecat-entitlement-archived"]);
  const ambiguous = await checkRevenueCat({ env: rcEnv, fetcher: fakeFetch(rcRoute({ projects: [{ id: "proj1" }, { id: "proj2" }] })), registry });
  assert.deepEqual(codes(ambiguous), ["revenuecat-project-ambiguous"]);
  const chosen = await checkRevenueCat({ env: { ...rcEnv, REVENUECAT_PROJECT_ID: "proj1" }, fetcher: fakeFetch(rcRoute({ projects: [{ id: "proj1" }, { id: "proj2" }] })), registry });
  assert.equal(chosen.status, "pass");
  const unreadable = await checkRevenueCat({ env: rcEnv, fetcher: fakeFetch(() => ({ status: 403, body: {} })), registry });
  assert.deepEqual(codes(unreadable), ["revenuecat-unreadable"]);
});

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const ascEnv = { ASC_ISSUER_ID: "11111111-2222-4333-8444-555555555555", ASC_KEY_ID: "ABCDEFGHIJ", ASC_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }) };
const ascRoute = (state) => (url) => {
  assert.match(url, /^https:\/\/api\.appstoreconnect\.apple\.com\/v1\/apps\/\d+\/inAppPurchasesV2\?/);
  return { body: { data: [{ type: "inAppPurchases", id: "1", attributes: { productId: "still_pro_v3", state } }] } };
};

test("apple-iap is skipped without the key and passes only when still_pro_v3 is APPROVED", async () => {
  assert.equal((await checkAppleIap({ env: {}, fetcher: fakeFetch(ascRoute("APPROVED")) })).status, "skipped");
  const fetcher = fakeFetch(ascRoute("APPROVED"));
  assert.equal((await checkAppleIap({ env: ascEnv, fetcher })).status, "pass");
  assert.ok(fetcher.calls.every((c) => c.init.method === "GET"));
  assert.deepEqual(codes(await checkAppleIap({ env: ascEnv, fetcher: fakeFetch(ascRoute("WAITING_FOR_REVIEW")) })), ["apple-iap-not-approved"]);
  assert.deepEqual(codes(await checkAppleIap({ env: ascEnv, fetcher: fakeFetch(() => ({ status: 401, body: {} })) })), ["apple-unreadable"]);
});

// ── e. checkout probe ───────────────────────────────────────────────────────────────────────────

const CONFIG = readFileSync(join(ROOT, "supabase/config.toml"), "utf8");

test("the checkout route is configured with verify_jwt = true in supabase/config.toml", () => {
  assert.equal(checkoutRouteConfigured(CONFIG), true);
  assert.equal(checkoutRouteConfigured(CONFIG.replace(/(\[functions\.create-web-checkout\][^[]*?)verify_jwt = true/, "$1verify_jwt = false")), false);
  assert.equal(checkoutRouteConfigured("[functions.other]\nverify_jwt = true\n"), false);
});

test("checkout-probe passes only on 401 to an anonymous POST that carries no credential", async () => {
  const fetcher = fakeFetch(() => ({ status: 401, body: { msg: "Missing authorization header" } }));
  const r = await checkCheckoutProbe({ fetcher, origin: ORIGIN, configText: CONFIG });
  assert.equal(r.status, "pass");
  const [call] = fetcher.calls;
  assert.equal(call.url, `${ORIGIN}/functions/v1/create-web-checkout`);
  assert.equal(call.init.method, "POST");
  assert.deepEqual(Object.keys(call.init.headers), ["Content-Type"]);
  assert.equal(call.init.body, "{}");
  for (const status of [200, 404, 502]) assert.deepEqual(codes(await checkCheckoutProbe({ fetcher: fakeFetch(() => ({ status })), origin: ORIGIN, configText: CONFIG })), ["checkout-probe-unexpected"]);
  assert.deepEqual(codes(await checkCheckoutProbe({ fetcher: async () => { throw new Error("down"); }, origin: ORIGIN, configText: CONFIG })), ["checkout-probe-unreachable"]);
  assert.deepEqual(codes(await checkCheckoutProbe({ fetcher, origin: ORIGIN, configText: "" })), ["checkout-route-unconfigured"]);
});

// ── the command ─────────────────────────────────────────────────────────────────────────────────

test("parseArgs accepts the documented options and refuses anything else", () => {
  const o = parseArgs(["check", "--surface", "chrome_desktop=3.1.2", "--surface", "apple", "--surface", "server", "--advisory", "sales-list", "--only", "sales-list,stripe", "--offline"]);
  assert.deepEqual(o.surfaces, [{ surface: "chrome_desktop", build: "3.1.2" }, { surface: "apple_mobile_host", build: undefined }, { surface: "apple_macos_host", build: undefined }, { surface: "server" }]);
  assert.deepEqual(o.only, ["sales-list", "stripe"]);
  assert.equal(o.offline, true);
  for (const bad of [[], ["run"], ["check", "--surface", "edge"], ["check", "--surface", "chrome_desktop=A:B"], ["check", "--only", "nope"], ["check", "--sales-source", "maybe"], ["check", "--proposed-mappings-env", "prod"], ["check", "--proposed-mappings", "a", "--proposed-mappings-env", "PROD_"], ["check", "--receipt"]])
    assert.throws(() => parseArgs(bad), UsageError, bad.join(" "));
  assert.deepEqual(CHECKS, ["sales-list", "shipped-grammars", "access-mappings", "stripe", "revenuecat", "apple-iap", "checkout-probe"]);
});

/** Every outside answer in a world where everything is right. */
function defaultRoute(url, init) {
  if (url.endsWith("/functions/v1/product-policy")) return { body: policyBody() };
  if (url.endsWith("/functions/v1/create-web-checkout")) return { status: 401, body: {} };
  if (url.startsWith("https://api.stripe.com/")) return stripeRoute()(url, init);
  if (url.startsWith("https://api.revenuecat.com/")) return rcRoute()(url, init);
  if (url.startsWith("https://api.appstoreconnect.apple.com/")) return ascRoute("APPROVED")(url, init);
  throw new Error(`unexpected ${url}`);
}
/** A complete fake world in which every check passes. */
function world(overrides = {}) {
  return {
    fetch: fakeFetch(overrides.route ?? defaultRoute),
    env: { ...stripeEnv, ...rcEnv, ...ascEnv, ...(overrides.env ?? {}) },
    origin: ORIGIN,
    root: ROOT,
    registry,
    versions: { extension: "3.1.2", apple: "3.1.0", appleBuild: 17, paidTier: true },
    readGrammarRevisions: () => [revision(), revision({ commit: "HEAD" })],
    loadGrammar: load,
    coverage: () => [],
    runParsers: allPass,
    stripeVersion: "2026-09-30.endive",
    configText: CONFIG,
    noSummary: true,
    ...overrides,
  };
}
const sink = () => {
  let text = "";
  return { write: (s) => (text += s), get text() { return text; } };
};

test("a full run passes in a world where everything is right, and prints no key or live ID", async () => {
  const out = sink();
  const code = await main(["check", "--surface", "chrome_desktop=3.1.2"], { ...world(), out });
  assert.equal(code, 0, out.text);
  assert.match(out.text, /purchase-gate: passed/);
  for (const secret of [STRIPE_KEY, RC_KEY, "price_Live1", "prod_Live1", "proj1", "BEGIN PRIVATE KEY"]) assert.ok(!out.text.includes(secret), secret);
  for (const name of CHECKS) assert.match(out.text, new RegExp(`purchase-gate: ${name}: PASS`));
});

test("missing provider credentials are reported as SKIPPED and do not fail the run", async () => {
  const out = sink();
  const code = await main(["check"], { ...world(), env: {}, out });
  assert.equal(code, 0, out.text);
  for (const name of ["stripe", "revenuecat", "apple-iap"]) assert.match(out.text, new RegExp(`purchase-gate: ${name}: SKIPPED`));
});

test("any failure exits 1 with its code; --advisory turns that check into a warning", async () => {
  const deps = world({ route: (url, init) => (url.endsWith("/product-policy") ? { body: policyBody({ salesEnabled: false }) } : defaultRoute(url, init)) });
  const out = sink();
  assert.equal(await main(["check", "--only", "sales-list"], { ...deps, out }), 1);
  assert.match(out.text, /FAIL sales-off/);
  const out2 = sink();
  assert.equal(await main(["check", "--only", "sales-list", "--advisory", "sales-list"], { ...deps, out: out2 }), 0);
  assert.match(out2.text, /WARN sales-off \(advisory\)/);
  assert.equal(await main(["check", "--bogus"], { ...deps, out: sink(), err: sink() }), 2);
});

test("--offline makes no request and skips every live check", async () => {
  const deps = world({ route: () => { throw new Error("no network in offline mode"); } });
  const out = sink();
  const code = await main(["check", "--offline"], { ...deps, out });
  assert.equal(code, 0, out.text);
  assert.equal(deps.fetch.calls.length, 0);
  for (const name of ["sales-list", "stripe", "revenuecat", "apple-iap", "checkout-probe"]) assert.match(out.text, new RegExp(`${name}: SKIPPED`));
});

test("--sales-source proposed checks the committed body and never reads the live list for admission", async () => {
  const results = await runGate(parseArgs(["check", "--only", "sales-list,shipped-grammars", "--sales-source", "proposed", "--sales-mode", "on"]), world());
  assert.deepEqual(results.map((r) => [r.name, r.status]), [["sales-list", "pass"], ["shipped-grammars", "pass"]]);
});

test("a proposed body with an offer the shipped clients do not know is refused", async () => {
  const file = join(work, "body.json");
  writeFileSync(file, JSON.stringify(policyBody({ channels: { apple: { enabled: true, offer: "still-pro-yearly" }, web: { enabled: true, offer: "still-pro-v3" } } })));
  const results = await runGate(parseArgs(["check", "--only", "shipped-grammars", "--proposed-sales-body", file]), world());
  assert.deepEqual(codes(results[0]), ["shipped-grammar-refuses"]);
});

test("the receipt holds names, outcomes and codes only", async () => {
  const deps = world({ env: { ...stripeEnv, PROD_STRIPE_PRICE_ID: "price_Missing9" } });
  const file = join(work, "receipt.json");
  const code = await main(["check", "--only", "stripe", "--receipt", file], { ...deps, out: sink() });
  assert.equal(code, 1);
  const receipt = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(receipt, { schema: 1, tool: "purchase-gate", surfaces: [], outcome: "refused", checks: [{ name: "stripe", status: "fail", codes: ["stripe-price-missing"] }] });
  assert.ok(!JSON.stringify(receipt).includes("price_Missing9"));
  assert.deepEqual(receiptOf([]).checks, []);
  assert.match(render([]), /passed/);
});

test("the gate script stays within Node built-ins and the release scripts", () => {
  const text = readFileSync(join(ROOT, "scripts/release/purchase-gate.mjs"), "utf8");
  for (const [, spec] of text.matchAll(/^import .* from "([^"]+)";$/gm)) assert.ok(spec.startsWith("node:") || spec.startsWith("./"), spec);
  assert.ok(!/console\.log\(.*(?:KEY|SECRET)/.test(text));
  execFileSync(process.execPath, ["--check", join(ROOT, "scripts/release/purchase-gate.mjs")]);
});

test("combine merges the parts of one run and refuses a missing, refused or unexpected part", async () => {
  const dir = mkdtempSync(join(work, "parts-"));
  const part = (name, outcome, checks = [{ name: "stripe", status: "pass", codes: [] }]) => writeFileSync(join(dir, `${name}.json`), JSON.stringify({ schema: 1, tool: "purchase-gate", outcome, checks }));
  part("gate", "passed");
  part("providers", "passed");
  assert.deepEqual(combineReceipts(dir, ["gate", "providers", "apple"]).parts, { gate: "passed", providers: "passed", apple: "missing" });
  part("apple", "passed");
  const ok = combineReceipts(dir, ["gate", "providers", "apple"]);
  assert.equal(ok.outcome, "passed");
  assert.equal(ok.checks.length, 3);
  part("apple", "refused", [{ name: "apple-iap", status: "fail", codes: ["apple-iap-not-approved"] }]);
  assert.equal(combineReceipts(dir, ["gate", "providers", "apple"]).outcome, "refused");
  part("apple", "passed");
  writeFileSync(join(dir, "stray.json"), "{}");
  assert.equal(combineReceipts(dir, ["gate", "providers", "apple"]).outcome, "refused");
  const out = sink();
  assert.equal(await main(["combine", "--dir", dir, "--expect", "gate,providers,apple", "--out", join(dir, "..", "combined.json")], { out }), 1);
  assert.equal(await main(["combine"], { out: sink(), err: sink() }), 2);
});
