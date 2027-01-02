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
import { checkInputs, PLATFORM_CHOICES } from "./apple-release.mjs";
import { SALES_SURFACE } from "./apple-store.mjs";
import { loadRegistry } from "./customer-protection.mjs";
import {
  CHECKS,
  GRAMMAR_PATHS,
  appleSurfaces,
  cachingPolicyFetch,
  changedMappingIds,
  checkAccessMappings,
  webPriceLabelAmount,
  webPriceLabelCheck,
  WEB_PRICE_LABEL_PATH,
  checkAppleIap,
  checkCheckoutProbe,
  checkRevenueCat,
  checkSalesList,
  checkShippedGrammars,
  checkStripe,
  checkoutRouteConfigured,
  combineReceipts,
  committedSalesBody,
  denoEnv,
  denoParsers,
  evaluateTsGrammar,
  grammarVerdict,
  liveStripeIds,
  loadTsGrammar,
  main,
  parseArgs,
  proposedFromEnv,
  readEnvironmentProtection,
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

const fullRegistry = loadRegistry();
const registry = { ...fullRegistry, items: fullRegistry.items.filter((i) => i.term === "lifetime") };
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
  const dropped = await checkSalesList({ fetcher, source: "proposed", proposedBodies: [{ label: "p", bytes: bytes(policyBody({ builds: [] })), fromFile: true }] });
  assert.deepEqual(codes(dropped), ["proposed-body-drops-listed"]);
  const off = await checkSalesList({ fetcher, source: "proposed", proposedBodies: [{ label: "p", bytes: bytes(policyBody({ salesEnabled: false })) }] });
  assert.ok(codes(off).includes("proposed-body-sales-off"));
  const deliberateOff = await checkSalesList({ fetcher, source: "proposed", salesMode: "off", proposedBodies: [] });
  assert.equal(deliberateOff.status, "pass");
  assert.deepEqual(codes(await checkSalesList({ fetcher, source: "proposed", proposedBodies: [] })), ["proposed-body-missing"]);
});

test("a committed body is not compared with the list it is rendered from, but still with each --surface version", async () => {
  const fetcher = policyFetch("never", 500);
  // Rendered from PRODUCTION_SALES_BUILDS, so the comparison is circular: only a --proposed-sales-body is.
  const committed = await checkSalesList({ fetcher, source: "proposed", proposedBodies: [{ label: "committed on sales body", bytes: bytes(policyBody({ builds: [] })) }] });
  assert.equal(committed.status, "pass");
  assert.match(committed.notes.join(" "), /rendered from the reviewed list/);
  const surface = await checkSalesList({ fetcher, source: "proposed", surfaces: [{ surface: "chrome_desktop", build: "9.9.9" }], proposedBodies: [{ label: "committed on sales body", bytes: bytes(policyBody()) }] });
  assert.deepEqual(codes(surface), ["sales-surface-not-admitted"]);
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
  await assert.rejects(evaluateTsGrammar(`import { x } from "./other.ts";\n${TS_SOURCE}`, work, "imports2", []), /imports other modules/);
});

test("a historical grammar runs isolated: no environment, no network globals, no module import", async () => {
  process.env.PURCHASE_GATE_TEST_SECRET = "must-not-leak";
  try {
    // A grammar that reports what it can reach through its refusal kind.
    const probe = `${TS_SOURCE.replaceAll("export function parseProductPolicy(", "function parseProductPolicyOriginal(")}
export const PROBE = [process.env.PURCHASE_GATE_TEST_SECRET ?? "no-env", typeof fetch, typeof process.getBuiltinModule].join(" ");
export function parseProductPolicy() { throw Object.assign(new Error("probe"), { kind: PROBE }); }`;
    const { sets, verdicts } = await evaluateTsGrammar(probe, work, "probe", [bytes(policyBody())]);
    assert.deepEqual(verdicts, ["no-env undefined undefined"]);
    assert.deepEqual(sets, tsGrammarSets(grammar));
    // A dynamic import of a network module is refused, so the revision cannot be loaded.
    await assert.rejects(evaluateTsGrammar(`${TS_SOURCE}\nawait import("node:net");`, work, "net", []), /did not run in isolation/);
    // The same revision run in this process would see the secret: the isolation is what keeps it out.
    const inProcess = await loadTsGrammar(probe, work, "probe-in-process");
    assert.equal(grammarVerdict(inProcess, bytes(policyBody())).split(" ")[0], "must-not-leak");
  } finally {
    delete process.env.PURCHASE_GATE_TEST_SECRET;
  }
});

test("the Swift and TypeScript grammars declare the same closed sets at HEAD", () => {
  assert.deepEqual(swiftGrammarSets(SWIFT_SOURCE), tsGrammarSets(grammar));
  assert.deepEqual(swiftGrammarSets(SWIFT_SOURCE).salesOffers, ["still-pro-v3"]);
});

const revision = (overrides = {}) => ({ commit: "a".repeat(40), ts: TS_SOURCE, swift: SWIFT_SOURCE, tsBlob: "t1", swiftBlob: "s1", ...overrides });
// The real isolated runner, as the gate uses it.
const evaluate = (source, name, bodies) => evaluateTsGrammar(source, work, name, bodies);

test("shipped-grammars passes when every shipped grammar accepts every body", async () => {
  const r = await checkShippedGrammars({ bodies: [{ label: "live", bytes: bytes(policyBody()) }], revisions: [revision(), revision({ commit: "HEAD" })], evaluate });
  assert.equal(r.status, "pass");
});

test("shipped-grammars refuses a body a shipped grammar rejects, naming the first commit", async () => {
  const body = bytes(policyBody({ channels: { apple: { enabled: true, offer: "still-pro-v4" }, web: { enabled: true, offer: "still-pro-v4" } } }));
  const r = await checkShippedGrammars({ bodies: [{ label: "proposed sales body", bytes: body }], revisions: [revision()], evaluate });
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
    evaluate,
  });
  assert.deepEqual(codes(r), ["shipped-grammar-refuses"]);
  assert.match(r.problems[0].detail, /bbbbbbbb/);
});

test("shipped-grammars refuses Swift drift, a missing grammar file and an unreadable Swift grammar", async () => {
  const drift = SWIFT_SOURCE.replace('salesOffers = ["still-pro-v3"]', 'salesOffers = ["still-pro-v3", "still-pro-v4"]');
  const body = [{ label: "live", bytes: bytes(policyBody()) }];
  assert.deepEqual(codes(await checkShippedGrammars({ bodies: body, revisions: [revision({ swift: drift })], evaluate })), ["swift-grammar-drift"]);
  assert.deepEqual(codes(await checkShippedGrammars({ bodies: body, revisions: [revision({ ts: null, tsBlob: null })], evaluate })), ["grammar-unreadable"]);
  assert.deepEqual(codes(await checkShippedGrammars({ bodies: body, revisions: [revision({ swift: null, swiftBlob: null })], evaluate })), ["swift-grammar-unreadable"]);
  assert.deepEqual(codes(await checkShippedGrammars({ bodies: body, revisions: [revision({ swift: "enum ProductPolicy {}" })], evaluate })), ["swift-grammar-unreadable"]);
  assert.equal((await checkShippedGrammars({ bodies: [], revisions: [revision()], evaluate })).status, "skipped");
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

// A full proposal: one entry per store each registered RevenueCat product lists (still_pro_v3 and
// still_sync on app_store, which carries iPhone, iPad and Mac purchases in RevenueCat), the historical
// web product and the configured price.
const mapping = (extra = []) =>
  JSON.stringify([
    { product_id: "p1", app_id: "a1", store_identifier: "still_pro_v3", entitlement_lookup_key: "still_pro_v3", store: "app_store" },
    { product_id: "p2", app_id: "a1", store_identifier: "still_sync", entitlement_lookup_key: "still_sync", store: "app_store" },
    { product_id: "p3", app_id: "a2", store_identifier: "still_sync_web", entitlement_lookup_key: "still_sync", store: "rc_billing" },
    { product_id: "p4", app_id: "a3", store_identifier: "price_Live1", entitlement_lookup_key: "still_pro_v3", store: "stripe", benefit_product: "still_pro_v3" },
    ...extra,
  ]);
const without = (predicate) => JSON.stringify(JSON.parse(mapping()).filter((e) => !predicate(e)));
const proposed = (overrides = {}) => ({ ACCESS_PROVIDER_PRODUCTS_JSON: mapping(), STRIPE_PRICE_ID: "price_Live1", STRIPE_PRODUCT_ID: "prod_Live1", STRIPE_PRICE_AMOUNT_MINOR: "999", ...overrides });
/** A Stripe mapping entry for `price` (a retired or unknown price), as the server's list holds it. */
const stripeEntry = (price, productId = "p7") => ({ product_id: productId, app_id: "a3", store_identifier: price, entitlement_lookup_key: "still_pro_v3", store: "stripe", benefit_product: "still_pro_v3" });
const allPass = async (values) => ["provider-mappings-parse", "checkout-bindings"].filter(() => values).map((name) => ({ name, pass: true }));
const deno = spawnSync("deno", ["--version"], { stdio: "ignore" }).status === 0;
const NO_DENO = !deno && "deno is not installed";
/** A copy of the registry whose Stripe price has been replaced once. */
const registryWithRetiredPrice = () => {
  const copy = structuredClone(registry);
  for (const item of copy.items) if (item.live_id_secret === "PROD_STRIPE_PRICE_ID") item.retired_live_ids = ["price_Old1"];
  return copy;
};

test("access-mappings passes a full proposal the server parsers accept", async () => {
  const r = await checkAccessMappings({ registry, coverage: () => [], proposed: proposed(), runParsers: allPass });
  assert.equal(r.status, "pass");
});

test("access-mappings compares the browser price label with the staged amount: a charge above the label fails", async () => {
  const run = (amount, label) => checkAccessMappings({ registry, coverage: () => [], proposed: proposed({ STRIPE_PRICE_AMOUNT_MINOR: amount }), runParsers: allPass, webPriceLabel: () => label });
  assert.equal((await run("999", 999)).status, "pass");
  assert.match((await run("999", 999)).notes.join(" "), /label equals the staged/);
  // Charged more than the released label shows: refused.
  assert.deepEqual(codes(await run("1500", 999)), ["web-price-label-below-charge"]);
  // Below the label: a failure only in a price switch (the deployed commit must carry the new label).
  // Outside one (an increase whose label is released first, or a mistyped correction the server
  // refuses at checkout) it passes with a note; unknown (the deploy) says the rotation decides.
  const below = (priceSwitch) => checkAccessMappings({ registry, coverage: () => [], proposed: proposed({ STRIPE_PRICE_AMOUNT_MINOR: "999" }), runParsers: allPass, webPriceLabel: () => 1500, priceSwitch });
  assert.deepEqual(codes(await below(true)), ["web-price-label-above-new-price"]);
  const correction = await below(false);
  assert.equal(correction.status, "pass");
  assert.match(correction.notes.join(" "), /not a price switch/);
  const window = await run("999", 1500);
  assert.equal(window.status, "pass");
  assert.match(window.notes.join(" "), /refused by the purchase-secrets rotation/);
  // Above the label fails whether or not it is a switch.
  for (const priceSwitch of [true, false, null]) assert.deepEqual(webPriceLabelCheck("1500", 999, priceSwitch).problems.map((p) => p.code), ["web-price-label-below-charge"]);
  assert.doesNotMatch(JSON.stringify([await below(true), correction, window]), /1500|999|15\.00|9\.99/);
  assert.deepEqual(codes(await run("999", null)), ["web-price-label-invalid"]);
  // No amount, no price is printed.
  assert.doesNotMatch(JSON.stringify(await run("1500", 999)), /1500|999|15\.00|9\.99/);
  // The committed label (this commit's next extension release) is the default.
  assert.equal(webPriceLabelAmount(), JSON.parse(readFileSync(join(ROOT, WEB_PRICE_LABEL_PATH), "utf8"))["still-pro-v3"].amountMinor);
  const committed = webPriceLabelAmount();
  assert.equal((await checkAccessMappings({ registry, coverage: () => [], proposed: proposed({ STRIPE_PRICE_AMOUNT_MINOR: String(committed) }), runParsers: allPass })).status, "pass");
  assert.deepEqual(codes(await checkAccessMappings({ registry, coverage: () => [], proposed: proposed({ STRIPE_PRICE_AMOUNT_MINOR: String(committed + 1) }), runParsers: allPass })), ["web-price-label-below-charge"]);
  assert.deepEqual(webPriceLabelCheck("", 999), { problems: [], notes: ["no valid proposed STRIPE_PRICE_AMOUNT_MINOR; the browser price label was not compared"] });
});

test("access-mappings reports coverage gaps and skips the dry run without proposed values", async () => {
  const r = await checkAccessMappings({ registry, coverage: () => [{ identifier: "still_pro_v4", field: "productId", source: "x.ts" }], proposed: null, runParsers: allPass });
  assert.deepEqual(codes(r), ["coverage-missing"]);
  assert.match(r.notes.join(" "), /not dry-run/);
});

test("access-mappings maps each server parser refusal to its code", async () => {
  const runParsers = async () => [
    { name: "provider-mappings-parse", pass: false },
    { name: "apple-products-parse", pass: false },
    { name: "provider-mappings-bound", pass: false, reason: "retired_0:no_mapping" },
    { name: "checkout-bindings", pass: false, reason: "price_LeakedValue1 is not a code\n" },
  ];
  const r = await checkAccessMappings({ registry, coverage: () => [], proposed: proposed(), runParsers });
  assert.deepEqual(codes(r), ["mapping-parse-refused", "apple-products-refused", "mapping-binding-refused", "checkout-bindings-refused"]);
  // The server's fixed reason code is shown; anything not shaped like one is dropped, never printed.
  assert.match(r.problems[2].detail, /\(provider-mappings-bound: retired_0:no_mapping\)/);
  assert.match(r.problems[3].detail, /\(checkout-bindings\)$/);
  assert.doesNotMatch(JSON.stringify(r), /LeakedValue/);
});

test("access-mappings fails closed when the parsers cannot run, and refuses a price or product changed without the mapping", async () => {
  const unavailable = await checkAccessMappings({ registry, coverage: () => [], proposed: proposed(), runParsers: async () => { throw new Error("deno is not installed"); } });
  assert.deepEqual(codes(unavailable), ["mapping-dry-run-unavailable"]);
  const priceOnly = await checkAccessMappings({ registry, coverage: () => [], proposed: { STRIPE_PRICE_ID: "price_Live2", STRIPE_PRODUCT_ID: "prod_Live1" }, runParsers: allPass });
  assert.ok(codes(priceOnly).includes("mapping-pair-incomplete"));
  const productOnly = await checkAccessMappings({ registry, coverage: () => [], proposed: { ACCESS_PROVIDER_PRODUCTS_JSON: mapping(), STRIPE_PRODUCT_ID: "prod_Live2" }, runParsers: allPass });
  assert.ok(codes(productOnly).includes("mapping-pair-incomplete"));
});

test("a mapping-only rotation passes: the price and product are not changed", async () => {
  const r = await checkAccessMappings({ registry, coverage: () => [], proposed: { ACCESS_PROVIDER_PRODUCTS_JSON: mapping() }, runParsers: allPass });
  assert.equal(r.status, "pass", JSON.stringify(r.problems));
  assert.match(r.notes.join(" "), /mapping-only proposal/);
});

test("every registered product stays mapped on every store it lists, and the configured price stays mapped", () => {
  assert.deepEqual(unmappedRegistered(registry, mapping(), "price_Live1"), []);
  assert.deepEqual(unmappedRegistered(registry, without((e) => e.store_identifier === "still_sync_web"), "price_Live1"), ["still_sync_web on rc_billing"]);
  assert.deepEqual(unmappedRegistered(registry, mapping(), "price_Live2"), ["still_pro_v3_stripe_price_in_revenuecat (the configured Stripe price)"]);
  // Mapped on the wrong store does not count.
  const moved = JSON.stringify(JSON.parse(mapping()).map((e) => (e.store_identifier === "still_sync_web" ? { ...e, store: "app_store" } : e)));
  assert.deepEqual(unmappedRegistered(registry, moved, "price_Live1"), ["still_sync_web on rc_billing"]);
  assert.deepEqual(unmappedRegistered(registry, "not json", "price_Live1"), ["(the proposed mapping is not JSON)"]);
});

test("dropping still_sync's app_store row is refused even though rc_billing still maps the benefit", async () => {
  const dropped = without((e) => e.store_identifier === "still_sync" && e.store === "app_store");
  assert.deepEqual(unmappedRegistered(registry, dropped, "price_Live1"), ["still_sync on app_store"]);
  const r = await checkAccessMappings({ registry, coverage: () => [], proposed: proposed({ ACCESS_PROVIDER_PRODUCTS_JSON: dropped }), runParsers: allPass });
  assert.deepEqual(codes(r), ["mapping-missing-protected-product"]);
});

test("access-mappings refuses a proposal that drops a past buyer's product, with the real server parsers", { skip: NO_DENO }, async () => {
  const dropped = without((e) => e.store_identifier === "still_sync");
  const r = await checkAccessMappings({ registry, coverage: () => [], proposed: proposed({ ACCESS_PROVIDER_PRODUCTS_JSON: dropped }), runParsers: denoParsers(ROOT) });
  assert.deepEqual([...new Set(codes(r))], ["mapping-missing-protected-product"]);
  assert.match(r.notes.join(" "), /provider-mappings-parse accepts, provider-mappings-bound accepts, checkout-bindings accepts/);
});

test("every retired Stripe price keeps exactly one mapping entry, with the real server parsers", { skip: NO_DENO }, async () => {
  const run = denoParsers(ROOT);
  const check = (values, reg = registry) => checkAccessMappings({ registry: reg, coverage: () => [], proposed: proposed(values), runParsers: run });
  const kept = mapping([stripeEntry("price_Old1")]);
  // A retired price listed and kept: the server accepts it and the gate passes it.
  const pass = await check({ ACCESS_PROVIDER_PRODUCTS_JSON: kept, STRIPE_RETIRED_PRICE_IDS: "price_Old1" });
  assert.equal(pass.status, "pass", JSON.stringify(pass.problems));
  assert.match(pass.notes.join(" "), /provider-mappings-bound accepts, checkout-bindings accepts/);
  assert.match(pass.notes.join(" "), /1 retired Stripe price\(s\) required/);
  // The same when the retired price is also registered (retired_live_ids).
  assert.equal((await check({ ACCESS_PROVIDER_PRODUCTS_JSON: kept, STRIPE_RETIRED_PRICE_IDS: "price_Old1" }, registryWithRetiredPrice())).status, "pass");
  // A retired price whose entry is dropped: its buyers would no longer be recognised.
  const dropped = await check({ STRIPE_RETIRED_PRICE_IDS: "price_Old1" });
  assert.deepEqual(codes(dropped), ["mapping-binding-refused", "checkout-bindings-refused", "mapping-missing-protected-product"]);
  assert.match(dropped.problems[0].detail, /provider-mappings-bound: retired_0:no_mapping/);
  assert.match(dropped.problems[1].detail, /checkout-bindings: ACCESS_PROVIDER_PRODUCTS_JSON:retired_0:no_mapping/);
  assert.match(dropped.problems[2].detail, /retired Stripe price 1 of 1\) is no longer mapped exactly once/);
  assert.doesNotMatch(JSON.stringify(dropped), /price_Old1/, "a live price ID is never printed");
  // Kept twice: the server refuses, and so does the gate.
  const twice = await check({ ACCESS_PROVIDER_PRODUCTS_JSON: mapping([stripeEntry("price_Old1"), stripeEntry("price_Old1", "p8")]), STRIPE_RETIRED_PRICE_IDS: "price_Old1" });
  assert.deepEqual(codes(twice), ["mapping-binding-refused", "checkout-bindings-refused", "mapping-missing-protected-product"]);
  assert.match(twice.problems[0].detail, /retired_0:mapped_twice/);
  assert.match(twice.problems[2].detail, /mapped 2 times instead of once/);
  // A second Stripe price that is neither active nor retired never grants: refused.
  const unknown = await check({ ACCESS_PROVIDER_PRODUCTS_JSON: kept });
  assert.deepEqual(codes(unknown), ["mapping-binding-refused", "checkout-bindings-refused"]);
  assert.match(unknown.problems[0].detail, /entry_4:stripe_price_not_active_or_retired/);
  // A registered retired price missing from the staged list: the server would refuse its entry.
  const unlisted = await check({ ACCESS_PROVIDER_PRODUCTS_JSON: kept }, registryWithRetiredPrice());
  assert.deepEqual(codes(unlisted), ["mapping-binding-refused", "checkout-bindings-refused", "retired-price-not-listed"]);
  // ...and the registered retired price dropped from both is refused as well.
  const lost = await check({}, registryWithRetiredPrice());
  assert.deepEqual(codes(lost), ["retired-price-not-listed", "mapping-missing-protected-product"]);
});

test("the checkout binding needs the configured amount, with the server's reason", { skip: NO_DENO }, async () => {
  const run = denoParsers(ROOT);
  // The browser label is compared in its own test; here it always shows the proposed amount.
  const check = (values) => checkAccessMappings({ registry, coverage: () => [], proposed: proposed(values), runParsers: run,
    webPriceLabel: () => Number(proposed(values).STRIPE_PRICE_AMOUNT_MINOR) || 999 });
  for (const amount of [undefined, "9.99", "0", "100000001"]) {
    const r = await check({ STRIPE_PRICE_AMOUNT_MINOR: amount });
    assert.deepEqual(codes(r), ["checkout-bindings-refused"], String(amount));
    assert.match(r.problems[0].detail, /\(checkout-bindings: STRIPE_PRICE_AMOUNT_MINOR:missing_or_invalid\)/);
    assert.doesNotMatch(JSON.stringify(r), /9\.99|100000001/, "the amount is never printed");
  }
  assert.equal((await check({ STRIPE_PRICE_AMOUNT_MINOR: "1500" })).status, "pass");
  // The retired list follows the server's rules too: never the active price, never twice.
  const self = await check({ STRIPE_RETIRED_PRICE_IDS: "price_Live1" });
  assert.match(self.problems.map((p) => p.detail).join(" "), /retired_0:is_the_active_price/);
});

test("proposed values come from PREFIX<NAME> environment variables, only the mapping names", () => {
  assert.equal(proposedFromEnv({}, "PROD_"), null);
  assert.deepEqual(denoEnv({ PATH: "/bin", HOME: "/h", PROD_STRIPE_PRICE_ID: "price_X", GH_TOKEN: "t" }), { PATH: "/bin", HOME: "/h" });
  assert.deepEqual(proposedFromEnv({ PROD_STRIPE_PRICE_ID: "price_X", PROD_STRIPE_SECRET_API_KEY: "never", PROD_STRIPE_PRODUCT_ID: " " }, "PROD_"), { STRIPE_PRICE_ID: "price_X" });
});

test("the real server parsers refuse duplicate, over-cap, malformed and unbound mappings", { skip: NO_DENO }, async () => {
  const run = denoParsers(ROOT);
  const verdicts = async (values) => Object.fromEntries((await run(values)).map(({ name, pass }) => [name, pass]));
  const apple = JSON.stringify([{ bundleId: "com.chartash.still", appAppleId: 1, productId: "still_pro_v3" }]);
  assert.deepEqual(await verdicts({ ...proposed(), ACCESS_APPLE_PRODUCTS_JSON: apple }), { "provider-mappings-parse": true, "apple-products-parse": true, "provider-mappings-bound": true, "checkout-bindings": true });
  const entries = JSON.parse(mapping());
  const duplicate = JSON.stringify([...entries, { ...entries[0] }]);
  assert.equal((await verdicts(proposed({ ACCESS_PROVIDER_PRODUCTS_JSON: duplicate })))["provider-mappings-parse"], false);
  const reasons = async (values) => Object.fromEntries((await run(values)).filter((c) => !c.pass).map(({ name, reason }) => [name, reason]));
  assert.equal((await reasons(proposed({ ACCESS_PROVIDER_PRODUCTS_JSON: duplicate })))["provider-mappings-parse"], "entry_4:duplicate_product_id");
  // The cap is 64 entries (MAX_ACCESS_PRODUCT_MAPPINGS), room for many price changes.
  const sized = (length) => JSON.stringify(Array.from({ length }, (_, i) => ({ ...entries[0], product_id: `p${i}` })));
  assert.equal((await verdicts(proposed({ ACCESS_PROVIDER_PRODUCTS_JSON: sized(64) })))["provider-mappings-parse"], true);
  assert.equal((await reasons(proposed({ ACCESS_PROVIDER_PRODUCTS_JSON: sized(65) })))["provider-mappings-parse"], "too_many_entries:65>64");
  const malformed = JSON.stringify([{ ...entries[0], store_identifier: "still_pro_v4", entitlement_lookup_key: "still_pro_v4" }]);
  assert.equal((await reasons(proposed({ ACCESS_PROVIDER_PRODUCTS_JSON: malformed })))["provider-mappings-parse"], "entry_0:store_identifier_or_entitlement");
  assert.equal((await reasons(proposed({ ACCESS_PROVIDER_PRODUCTS_JSON: "[" })))["provider-mappings-parse"], "not_json");
  // The mapping names another Stripe price than the configured one: both bindings refuse.
  assert.deepEqual(await reasons(proposed({ STRIPE_PRICE_ID: "price_Other1" })), {
    "provider-mappings-bound": "entry_3:stripe_price_not_active_or_retired",
    "checkout-bindings": "ACCESS_PROVIDER_PRODUCTS_JSON:entry_3:stripe_price_not_active_or_retired",
  });
  assert.equal((await verdicts({ ACCESS_APPLE_PRODUCTS_JSON: JSON.stringify([{ bundleId: "com.chartash.still", appAppleId: 1, productId: "still_sync" }]) }))["apple-products-parse"], false);
});

// ── d. providers ────────────────────────────────────────────────────────────────────────────────

const STRIPE_KEY = ["rk", "live", "TestOnlyNotAKey123"].join("_");
const stripeEnv = { STRIPE_CATALOG_KEY: STRIPE_KEY, PROD_STRIPE_PRICE_ID: "price_Live1", PROD_STRIPE_PRODUCT_ID: "prod_Live1" };
const stripeRoute = (overrides = {}) => (url) => {
  if (url.endsWith("/prices/price_Live1"))
    return { body: { object: "price", active: true, product: "prod_Live1", type: "one_time", livemode: true, currency: "usd", unit_amount: 999, ...overrides.price } };
  if (url.endsWith("/products/prod_Live1")) return { body: { object: "product", active: true, ...overrides.product } };
  if (url.endsWith("/prices/price_Old1")) return overrides.old ?? { body: { object: "price", active: false, product: "prod_Live1" } };
  return { status: 404, body: { error: { type: "invalid_request_error" } } };
};

test("the live Stripe IDs come from the catalog names first, then the deploy's staged names", () => {
  assert.deepEqual(liveStripeIds({ STRIPE_LIVE_PRICE_ID: "price_A", PROD_STRIPE_PRICE_ID: "price_B", PROD_STRIPE_PRODUCT_ID: "prod_B", STRIPE_RETIRED_PRICE_IDS: "price_C, price_D", PROD_STRIPE_PRICE_AMOUNT_MINOR: "999" }), { price: "price_A", product: "prod_B", retired: ["price_C", "price_D"], amount: "999" });
  assert.deepEqual(liveStripeIds({ PROD_STRIPE_RETIRED_PRICE_IDS: '["price_E"]', STRIPE_LIVE_PRICE_AMOUNT_MINOR: "1500", PROD_STRIPE_PRICE_AMOUNT_MINOR: "999" }), { price: "", product: "", retired: ["price_E"], amount: "1500" });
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

test("stripe compares the price's unit amount with the configured amount, and refuses another currency", async () => {
  const run = (overrides, env = stripeEnv) => checkStripe({ env, fetcher: fakeFetch(stripeRoute(overrides)), registry });
  // No configured amount: not compared, and the note says so.
  const unknown = await run({ price: { unit_amount: 1500 } });
  assert.equal(unknown.status, "pass");
  assert.match(unknown.notes.join(" "), /unit amount was not compared/);
  for (const env of [{ ...stripeEnv, STRIPE_LIVE_PRICE_AMOUNT_MINOR: "999" }, { ...stripeEnv, PROD_STRIPE_PRICE_AMOUNT_MINOR: "999" }]) {
    const same = await run({}, env);
    assert.equal(same.status, "pass", JSON.stringify(same.problems));
    assert.match(same.notes.join(" "), /compared with the configured amount/);
    const other = await run({ price: { unit_amount: 1500 } }, env);
    assert.deepEqual(codes(other), ["stripe-price-amount-mismatch"]);
    assert.doesNotMatch(JSON.stringify(other), /999|1500/, "no amount is printed");
  }
  const invalid = await run({}, { ...stripeEnv, STRIPE_LIVE_PRICE_AMOUNT_MINOR: "9.99" });
  assert.deepEqual(codes(invalid), ["stripe-config-invalid"]);
  assert.match(invalid.problems[0].detail, /STRIPE_PRICE_AMOUNT_MINOR:missing_or_invalid/);
  assert.deepEqual(codes(await run({ price: { currency: "eur" } })), ["stripe-price-not-usd"]);
});

const RC_KEY = ["sk", "TestOnlyNotARevenueCatKey"].join("_");
function rcRoute({ attached = {}, projects = [{ id: "proj1" }], entitlements, apps = [] } = {}) {
  const ents = entitlements ?? [
    { id: "entl_pro", lookup_key: "still_pro_v3", state: "active" },
    { id: "entl_sync", lookup_key: "still_sync", state: "active" },
  ];
  const products = {
    entl_subscription: attached.entl_subscription ?? [],
    entl_pro: attached.entl_pro ?? ["still_pro_v3", "price_Live1"],
    entl_sync: attached.entl_sync ?? ["still_sync", "still_sync_web"],
  };
  return (url) => {
    const path = new URL(url).pathname + new URL(url).search;
    if (path.startsWith("/v2/projects?")) return { body: { object: "list", items: projects } };
    if (path.startsWith("/v2/projects/proj1/entitlements?")) return { body: { object: "list", items: ents } };
    if (path.startsWith("/v2/projects/proj1/apps?")) return { body: { object: "list", items: apps } };
    const m = /^\/v2\/projects\/proj1\/entitlements\/([^/]+)\/products\?(.*)$/.exec(path);
    if (m) {
      const ids = products[m[1]] ?? [];
      // Two pages, to prove next_page is followed.
      const item = (s) => (typeof s === "string" ? { store_identifier: s } : s);
      if (!m[2].includes("starting_after")) return { body: { object: "list", items: ids.slice(0, 1).map(item), next_page: `/v2/projects/proj1/entitlements/${m[1]}/products?limit=100&starting_after=x` } };
      return { body: { object: "list", items: ids.slice(1).map(item) } };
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

test("revenuecat requires every retired Stripe price in STRIPE_RETIRED_PRICE_IDS to stay attached", async () => {
  const env = { ...rcEnv, STRIPE_RETIRED_PRICE_IDS: "price_Old1" };
  const attached = await checkRevenueCat({ env, fetcher: fakeFetch(rcRoute({ attached: { entl_pro: ["still_pro_v3", "price_Live1", "price_Old1"] } })), registry });
  assert.equal(attached.status, "pass", JSON.stringify(attached.problems));
  const detached = await checkRevenueCat({ env, fetcher: fakeFetch(rcRoute()), registry });
  assert.deepEqual(codes(detached), ["revenuecat-product-detached"]);
  assert.doesNotMatch(JSON.stringify(detached), /price_Old1/, "a live price ID is never printed");
});

test("revenuecat surfaces a proposed mapping whose product_id is not RevenueCat's product", async () => {
  // RevenueCat's products, as GET .../entitlements/{id}/products returns them (id, store_identifier, app_id).
  const attached = {
    entl_pro: [{ id: "p1", store_identifier: "still_pro_v3", app_id: "a1" }, { id: "p4", store_identifier: "price_Live1", app_id: "a3" }],
    entl_sync: [{ id: "p2", store_identifier: "still_sync", app_id: "a1" }, { id: "p3", store_identifier: "still_sync_web", app_id: "a2" }],
  };
  const same = await checkRevenueCat({ env: rcEnv, fetcher: fakeFetch(rcRoute({ attached })), registry, mapping: mapping() });
  assert.equal(same.status, "pass", JSON.stringify(same.problems));
  const changed = JSON.stringify(JSON.parse(mapping()).map((e) => (e.product_id === "p2" ? { ...e, product_id: "p9" } : e)));
  const r = await checkRevenueCat({ env: rcEnv, fetcher: fakeFetch(rcRoute({ attached })), registry, mapping: changed });
  assert.deepEqual(codes(r), ["revenuecat-mapping-id-changed"]);
  assert.match(r.problems[0].detail, /still_sync on app_store/);
  assert.ok(!r.problems[0].detail.includes("p9"));
  assert.deepEqual(changedMappingIds("not json", attached.entl_pro), []);
  const stripe = changedMappingIds(JSON.stringify([{ product_id: "px", app_id: "a3", store_identifier: "price_Live1", store: "stripe" }]), attached.entl_pro);
  assert.ok(!stripe[0].detail.includes("price_Live1"), "the live price is never printed");
});

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const ascEnv = { ASC_ISSUER_ID: "11111111-2222-4333-8444-555555555555", ASC_KEY_ID: "ABCDEFGHIJ", ASC_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }) };
const ascRoute = (state) => (url) => {
  if (new URL(url).pathname.endsWith("/subscriptionGroups")) return { body: { data: [] } };
  assert.match(url, /^https:\/\/api\.appstoreconnect\.apple\.com\/v1\/apps\/\d+\/inAppPurchasesV2\?/);
  return { body: { data: [{ type: "inAppPurchases", id: "1", attributes: { productId: "still_pro_v3", state, inAppPurchaseType: "NON_CONSUMABLE" } }] } };
};

test("apple-iap is skipped without the key and passes only when still_pro_v3 is APPROVED", async () => {
  assert.equal((await checkAppleIap({ env: {}, fetcher: fakeFetch(ascRoute("APPROVED")) })).status, "skipped");
  const fetcher = fakeFetch(ascRoute("APPROVED"));
  const before = await checkAppleIap({ env: ascEnv, fetcher });
  assert.equal(before.status, "pass");
  for (const product of ["still_pro_monthly", "still_pro_yearly", "still_pro_trial_30d"])
    assert.ok(before.notes.some(note => note.includes(product) && note.includes("planned")));
  assert.ok(fetcher.calls.every((c) => c.init.method === "GET"));
  assert.deepEqual(codes(await checkAppleIap({ env: ascEnv, fetcher: fakeFetch(ascRoute("WAITING_FOR_REVIEW")) })), ["apple-iap-not-approved"]);
  assert.deepEqual(codes(await checkAppleIap({ env: ascEnv, fetcher: fakeFetch(() => ({ status: 401, body: {} })) })), ["apple-unreadable"]);
});

// Apple marks a submitted item READY_FOR_REVIEW. Its subscription and subscription
// version, the containing submission and the exact app version must all be WAITING_FOR_REVIEW.
const submitEnv = { ...ascEnv, RELEASE_MODE: "submit", RELEASE_VERSION: "3.2.0", RELEASE_BUILD: "19", RELEASE_PLATFORMS: "both" };
function appleReviewWorld(options = {}) {
  const waiting = "WAITING_FOR_REVIEW";
  const { states = [waiting, waiting], version = "3.2.0", build = "19", appState = waiting, linkedVersion = "v19",
    submissionVersion = "v19", revisionState = waiting, missing, sent = true, extra = [], itemState = "READY_FOR_REVIEW" } = options;
  const item = (name, id) => ({ attributes: { state: itemState }, relationships: { [name]: { data: { id, type: name + "s" } } } });
  return fakeFetch((url, init) => {
    assert.equal(init.method, "GET");
    const { pathname: path } = new URL(url);
    const rows = (data, included = []) => ({ body: { data, included } });
    if (path.endsWith("/inAppPurchasesV2")) return rows([
      ...ascRoute("APPROVED")(url).body.data,
      { id: "old", attributes: { productId: "still_sync", state: "DEVELOPER_REMOVED_FROM_SALE", inAppPurchaseType: "NON_CONSUMABLE" } },
      { id: "trial", attributes: { productId: "still_pro_trial_30d", state: "MISSING_METADATA", familySharable: false, inAppPurchaseType: "NON_CONSUMABLE" } },
      ...extra,
    ]);
    if (path.endsWith("/subscriptionGroups")) return rows([{ id: "group", attributes: { referenceName: "Still Pro" } }]);
    if (path.endsWith("/group/subscriptions")) return rows(states.map((state, i) => ({ id: i ? "year" : "month", attributes: {
      productId: i ? "still_pro_yearly" : "still_pro_monthly", subscriptionPeriod: i ? "ONE_YEAR" : "ONE_MONTH", familySharable: false, state,
    } })));
    if (path.endsWith("/appStoreVersions")) return rows([{ id: "v19", attributes: { versionString: version, platform: "IOS", appVersionState: appState },
      relationships: { build: { data: { id: "build19" } } } }], [{ type: "builds", id: "build19", attributes: { version: build } }]);
    if (path === "/v1/reviewSubmissions") return rows([{ id: "review19", attributes: { platform: "IOS", state: waiting,
      submittedDate: sent ? "2026-12-23T00:00:00Z" : null }, relationships: { appStoreVersionForReview: { data: { id: submissionVersion } } } }]);
    if (path === "/v1/reviewSubmissions/review19/items") return rows([
      item("appStoreVersion", linkedVersion), ...["month", "year"].filter(id => id !== missing).map(id => item("subscriptionVersion", id + "-revision")),
    ]);
    if (path.endsWith("/versions")) return rows([{ id: path.split("/")[3] + "-revision", attributes: { state: revisionState } }]);
    throw new Error("Unexpected Apple read");
  });
}

test("apple-iap matches the submitted iOS build, version and two subscription revisions in one submission", async () => {
  for (const env of [submitEnv, ascEnv]) {
    const report = await checkAppleIap({ env, fetcher: appleReviewWorld() });
    assert.equal(report.status, "pass");
    assert.match(report.notes.join(" "), /WAITING_FOR_REVIEW/);
  }
  for (const wrong of [{ version: "3.1.2" }, { build: "18" }, { appState: "READY_FOR_REVIEW" },
    { linkedVersion: "different" }, { submissionVersion: "different" }, { missing: "year" }, { sent: false },
    { itemState: "REMOVED" }, { revisionState: "READY_FOR_REVIEW" }, { states: ["WAITING_FOR_REVIEW", "READY_TO_SUBMIT"] },
    { states: ["READY_TO_SUBMIT", "READY_TO_SUBMIT"] }, { states: ["WAITING_FOR_REVIEW"] }]) {
    const report = await checkAppleIap({ env: submitEnv, fetcher: appleReviewWorld(wrong) });
    assert.deepEqual(codes(report), ["apple-submission-mismatch"], JSON.stringify(wrong));
  }
});

test("apple-iap permits prepared products before sending and requires sandbox support for any submitted product", async () => {
  const before = appleReviewWorld({ states: ["READY_TO_SUBMIT", "READY_TO_SUBMIT"], appState: "PREPARE_FOR_SUBMISSION",
    revisionState: "PREPARE_FOR_SUBMISSION" });
  assert.equal((await checkAppleIap({ env: submitEnv, fetcher: before })).status, "pass");
  assert.equal(before.calls.some(c => c.url.includes("/reviewSubmissions")), false);
  const unsupported = { id: "future", attributes: { productId: "future", state: "WAITING_FOR_REVIEW", inAppPurchaseType: "NON_CONSUMABLE" } };
  for (const productId of ["future", "still_pro_monthly"]) {
    const extra = [{ ...unsupported, attributes: { ...unsupported.attributes, productId } }];
    assert.deepEqual(codes(await checkAppleIap({ env: ascEnv, fetcher: appleReviewWorld({ extra }) })), ["apple-sandbox-unsupported"]);
  }
  const approved = appleReviewWorld({ states: ["APPROVED", "APPROVED"] });
  assert.equal((await checkAppleIap({ env: submitEnv, fetcher: approved })).status, "pass");
  assert.equal(approved.calls.some(c => c.url.includes("/reviewSubmissions")), false);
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
  for (const bad of [[], ["run"], ["check", "--surface", "edge"], ["check", "--surface", "chrome_desktop=A:B"], ["check", "--only", "nope"], ["check", "--sales-source", "maybe"], ["check", "--proposed-mappings-env", "prod"], ["check", "--proposed-mappings", "a", "--proposed-mappings-env", "PROD_"], ["check", "--receipt"], ["check", "--sales-mode", "off"], ["check", "--apple-platforms", "ios"], ["check", "--surface", "apple", "--apple-platforms", "watchos"]])
    assert.throws(() => parseArgs(bad), UsageError, bad.join(" "));
  assert.deepEqual(CHECKS, ["sales-list", "shipped-grammars", "access-mappings", "stripe", "revenuecat", "apple-iap", "checkout-probe"]);
  const flags = parseArgs(["check", "--live-body-advisory", "--fail-skipped", "--sales-source", "proposed", "--sales-mode", "off"]);
  assert.deepEqual([flags.liveBodyAdvisory, flags.failSkipped, flags.salesMode], [true, true, "off"]);
});

test("--apple-platforms narrows --surface apple exactly as release-apple.yml's platforms input does", () => {
  assert.deepEqual(appleSurfaces("both"), ["apple_mobile_host", "apple_macos_host"]);
  assert.deepEqual(appleSurfaces("ios"), ["apple_mobile_host"]);
  assert.deepEqual(appleSurfaces("macos"), ["apple_macos_host"]);
  assert.deepEqual(parseArgs(["check", "--apple-platforms", "ios", "--surface", "apple=3.1.3"]).surfaces, [{ surface: "apple_mobile_host", build: "3.1.3" }]);
  assert.deepEqual(parseArgs(["check", "--surface", "apple=3.1.3", "--apple-platforms", "macos"]).surfaces, [{ surface: "apple_macos_host", build: "3.1.3" }]);
  // The same surfaces apple-release.mjs asks the sales list about for each platforms choice.
  for (const choice of PLATFORM_CHOICES)
    assert.deepEqual(appleSurfaces(choice), checkInputs({ RELEASE_MODE: "status", RELEASE_PLATFORMS: choice }).platforms.map((p) => SALES_SURFACE[p]), choice);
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
    evaluateGrammar: evaluate,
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

test("an iOS-only Apple release passes when production lists only apple_mobile_host for its version", async () => {
  const listed = policyBody({ builds: [...policyBody().builds, { surface: "apple_mobile_host", build: "3.1.3" }] });
  const deps = world({ route: (url, init) => (url.endsWith("/product-policy") ? { body: listed } : defaultRoute(url, init)) });
  const ios = await runGate(parseArgs(["check", "--only", "sales-list", "--surface", "apple=3.1.3", "--apple-platforms", "ios"]), deps);
  assert.equal(ios[0].status, "pass", JSON.stringify(ios[0].problems));
  // Without the platforms input both hosts are required, and the Mac one is not listed.
  const both = await runGate(parseArgs(["check", "--only", "sales-list", "--surface", "apple=3.1.3"]), deps);
  assert.deepEqual(codes(both[0]), ["sales-surface-not-admitted"]);
});

/** A live body every shipped client refuses (an offer id they do not know) and whose list is short. */
const brokenLive = policyBody({ builds: [], channels: { apple: { enabled: true, offer: "still-pro-yearly" }, web: { enabled: true, offer: "still-pro-v3" } } });
const SECRET_FREE = "sales-list,shipped-grammars,access-mappings,checkout-probe";

test("a production-sales-policy repair passes while the live body is broken: the live body is advisory", async () => {
  const deps = world({ route: (url, init) => (url.endsWith("/product-policy") ? { body: brokenLive } : defaultRoute(url, init)) });
  const out = sink();
  const code = await main(["check", "--only", SECRET_FREE, "--surface", "server", "--sales-source", "proposed", "--sales-mode", "on", "--advisory", "checkout-probe"], { ...deps, out });
  assert.equal(code, 0, out.text);
  assert.match(out.text, /shipped-grammars: WARN shipped-grammar-refuses \(advisory\)/);
  assert.match(out.text, /refuse the live production sales body \(invalid\); .*advisory: this run does not publish that body/);
  // The same repair with the live body unreadable also passes.
  const down = world({ route: (url, init) => (url.endsWith("/product-policy") ? { status: 503, body: "" } : defaultRoute(url, init)) });
  assert.equal(await main(["check", "--only", SECRET_FREE, "--surface", "server", "--sales-source", "proposed", "--sales-mode", "on"], { ...down, out: sink() }), 0);
});

test("an off run always passes the gate, whatever else is broken", async () => {
  const deps = world({
    coverage: () => [{ identifier: "still_pro_v4", field: "productId", source: "x.ts" }],
    route: (url, init) => {
      if (url.endsWith("/product-policy")) return { body: brokenLive };
      if (url.endsWith("/create-web-checkout")) throw new Error("Supabase is down");
      return defaultRoute(url, init);
    },
    // Even the committed off body is refused by a shipped grammar here.
    committedSalesBody: async () => bytes(brokenLive),
  });
  const out = sink();
  const code = await main(["check", "--only", SECRET_FREE, "--surface", "server", "--sales-source", "proposed", "--sales-mode", "off"], { ...deps, out });
  assert.equal(code, 0, out.text);
  assert.doesNotMatch(out.text, /: FAIL/);
  for (const name of ["shipped-grammars", "access-mappings", "checkout-probe"]) assert.match(out.text, new RegExp(`${name}: WARN`));
});

test("a purchase operation is not blocked by the live body or a checkout outage, but still by its committed bodies", async () => {
  const route = (url, init) => {
    if (url.endsWith("/product-policy")) return { body: brokenLive };
    if (url.endsWith("/create-web-checkout")) return { status: 503, body: "" };
    return defaultRoute(url, init);
  };
  const args = ["check", "--only", "sales-list,shipped-grammars,checkout-probe", "--surface", "server", "--advisory", "sales-list", "--advisory", "checkout-probe", "--live-body-advisory"];
  const out = sink();
  assert.equal(await main(args, { ...world({ route }), out }), 0, out.text);
  // Without --live-body-advisory the live body's refusal blocks, as on a release.
  assert.equal(await main(args.filter((a) => a !== "--live-body-advisory"), { ...world({ route }), out: sink() }), 1);
  // A committed body the shipped clients refuse still blocks.
  assert.equal(await main(args, { ...world({ route, committedSalesBody: async () => bytes(brokenLive) }), out: sink() }), 1);
});

test("--fail-skipped turns a check that could not run into a refusal", async () => {
  const out = sink();
  assert.equal(await main(["check", "--only", "apple-iap", "--fail-skipped"], { ...world(), env: {}, out }), 1);
  assert.match(out.text, /apple-iap: FAIL check-skipped/);
  assert.equal(await main(["check", "--only", "apple-iap", "--fail-skipped"], { ...world(), out: sink() }), 0);
  assert.equal(await main(["check", "--only", "stripe,revenuecat"], { ...world(), env: {}, out: sink() }), 0, "skipped stays a pass without the flag");
});

/** GitHub's environment answers (GET /repos/{repo}/environments/{name} and its branch policies). */
function githubRoute({ bypass = false, custom = true, branches = ["main"], status = 200 } = {}) {
  return (url) => {
    if (status !== 200) return { status, body: {} };
    const env = /\/environments\/([a-z-]+)(\/deployment-branch-policies)?/.exec(new URL(url).pathname);
    if (!env) return { status: 404, body: {} };
    if (env[2]) return { body: { total_count: branches.length, branch_policies: branches.map((name) => ({ name, type: "branch" })) } };
    return { body: { id: 1, name: env[1], can_admins_bypass: bypass, protection_rules: [], deployment_branch_policy: { protected_branches: !custom, custom_branch_policies: custom } } };
  };
}

test("protection reads the environment read-only and refuses anything but main-only with no admin bypass", async () => {
  const fetcher = fakeFetch(githubRoute());
  assert.deepEqual(await readEnvironmentProtection("payments-catalog", { env: { GH_TOKEN: "t" }, fetcher }), []);
  assert.ok(fetcher.calls.every((c) => c.init.method === "GET" && c.url.startsWith("https://api.github.com/repos/ZackC-1/still-app/environments/payments-catalog")));
  assert.deepEqual(await readEnvironmentProtection("apple-release", { env: {}, fetcher: fakeFetch(githubRoute({ bypass: true })) }), ["admin-bypass-not-disabled"]);
  assert.deepEqual(await readEnvironmentProtection("apple-release", { env: {}, fetcher: fakeFetch(githubRoute({ custom: false })) }), ["deployment-branches-not-main-only"]);
  assert.deepEqual(await readEnvironmentProtection("apple-release", { env: {}, fetcher: fakeFetch(githubRoute({ branches: ["main", "release/*"] })) }), ["deployment-branches-not-main-only"]);
  assert.deepEqual(await readEnvironmentProtection("payments-catalog", { env: {}, fetcher: fakeFetch(githubRoute({ status: 403 })) }), ["github-unavailable"]);
  await assert.rejects(readEnvironmentProtection("chrome-release", { env: {}, fetcher }), UsageError);
  const out = sink();
  assert.equal(await main(["protection", "--environment", "payments-catalog"], { env: {}, fetch: fakeFetch(githubRoute({ bypass: true })), out }), 1);
  assert.match(out.text, /admin-bypass-not-disabled/);
  for (const environment of ["payments-catalog", "apple-release", "supabase-production", "posthog-config", "cancellation-relay"]) assert.equal(await main(["protection", "--environment", environment], { env: {}, fetch: fakeFetch(githubRoute()), out: sink() }), 0);
  assert.equal(await main(["protection"], { out: sink(), err: sink() }), 2);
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

test("the gate imports only Node built-ins, release scripts and the pure Apple product guard", () => {
  const text = readFileSync(join(ROOT, "scripts/release/purchase-gate.mjs"), "utf8");
  for (const [, spec] of text.matchAll(/^import .* from "([^"]+)";$/gm)) assert.ok(spec.startsWith("node:") || spec.startsWith("./") || spec === "../../supabase/functions/_shared/apple-products.ts", spec);
  assert.doesNotMatch(readFileSync(join(ROOT, "supabase/functions/_shared/apple-products.ts"), "utf8"), /^(?:import|export .* from )/m);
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

test("revenuecat store coverage reports which stores carry each registered product (report only)", async () => {
  const attached = {
    entl_sync: [{ store_identifier: "still_sync", app_id: "app_ios" }, { store_identifier: "still_sync_web", app_id: "app_web" }],
    entl_pro: [{ store_identifier: "still_pro_v3", app_id: "app_ios" }, { store_identifier: "still_pro_v3", app_id: "app_mac" }, "price_Live1"],
  };
  const apps = [{ id: "app_ios", type: "app_store" }, { id: "app_mac", type: "mac_app_store" }, { id: "app_web", type: "rc_billing" }];
  const r = await checkRevenueCat({ env: rcEnv, fetcher: fakeFetch(rcRoute({ attached, apps })), registry });
  const notes = r.notes.join("\n");
  assert.match(notes, /still_sync is on app_store; registry expects app_store(?!;)/);
  assert.match(notes, /still_pro_v3 is on app_store, mac_app_store; registry expects app_store(?!;)/);
  const noMac = await checkRevenueCat({ env: rcEnv, fetcher: fakeFetch(rcRoute({ attached: { ...attached, entl_sync: [{ store_identifier: "still_sync_web", app_id: "app_web" }] }, apps })), registry });
  assert.match(noMac.notes.join("\n"), /still_sync is on no store; registry expects app_store; not in RevenueCat: app_store/);
  assert.match(notes, /still_sync_web is on rc_billing; registry expects rc_billing(?!;)/);
  assert.ok(!r.problems.some((p) => p.code.includes("store")), "coverage is a report, never a refusal");
});

test("catalog bootstrap checks both lifetime providers and cannot issue a release receipt", async () => {
  const flags = ["check", "--catalog-bootstrap", "--only", "stripe,revenuecat", "--fail-skipped"];
  const options = parseArgs(flags);
  assert.equal(options.catalogBootstrap, true);
  for (const args of [flags.slice(0, 2), flags.slice(0,-1), [...flags,"--receipt","bad.json"], [...flags,"--advisory","stripe"], [...flags,"--offline"]]) {
    assert.throws(() => parseArgs(args), UsageError);
  }
  const results = await runGate(options, {
    env: {...stripeEnv, ...rcEnv},
    registry: fullRegistry,
    fetch: fakeFetch((url) => url.startsWith("https://api.stripe.com/") ? stripeRoute()(url) : rcRoute()(url)),
  });
  assert.deepEqual(results.map((r) => [r.name, r.status]), [["stripe","pass"],["revenuecat","pass"]]);
});

const recurring = { monthly: "price_Month", yearly: "price_Year" };
const subscriptionProducts = ["still_pro_monthly", "still_pro_yearly", recurring.monthly, recurring.yearly];
function subscriptionRead({ products = subscriptionProducts, lifetime = ["still_pro_v3", "price_Live1"], prices = recurring } = {}) {
  const fetcher = fakeFetch(rcRoute({
    entitlements: [
      { id: "entl_sync", lookup_key: "still_sync" },
      { id: "entl_pro", lookup_key: "still_pro_v3" },
      { id: "entl_subscription", lookup_key: "still_pro_subscription" },
    ],
    attached: { entl_subscription: products, entl_pro: lifetime },
  }));
  return checkRevenueCat({ env: rcEnv, fetcher, registry: fullRegistry, subscriptionPrices: prices });
}

test("RevenueCat separates subscription and lifetime products even for the same benefit", async () => {
  assert.equal((await subscriptionRead()).status, "pass");
  for (const product of subscriptionProducts) {
    const detached = await subscriptionRead({ products: subscriptionProducts.filter((p) => p !== product) });
    assert.deepEqual(codes(detached), ["revenuecat-product-detached"]);
    const leaked = await subscriptionRead({ lifetime: ["still_pro_v3", "price_Live1", product] });
    assert.ok(codes(leaked).includes("revenuecat-term-conflict"));
    assert.ok(!JSON.stringify(leaked).includes("price_"));
  }
  assert.ok(codes(await subscriptionRead({ products: [...subscriptionProducts, "still_pro_v3"] })).includes("revenuecat-term-conflict"));
  assert.ok(codes(await subscriptionRead({ prices: { monthly: "price_Live1", yearly: recurring.yearly } })).includes("revenuecat-term-conflict"));
});

test("subscription prices use separate bindings and cannot grant lifetime access", { skip: NO_DENO }, async () => {
  const recurring = {
    STRIPE_MONTHLY_PRICE_ID: "price_Month1", STRIPE_MONTHLY_PRICE_AMOUNT_MINOR: "99",
    STRIPE_YEARLY_PRICE_ID: "price_Year1", STRIPE_YEARLY_PRICE_AMOUNT_MINOR: "599",
  };
  const entries = Object.fromEntries(Object.entries(recurring).map(([k, v]) => ["PROD_" + k, v]));
  assert.deepEqual(proposedFromEnv(entries, "PROD_"), recurring);
  const run = (values, sandbox = false) => checkAccessMappings({
    registry: fullRegistry, coverage: () => [], proposed: values, sandbox, runParsers: denoParsers(ROOT),
  });
  const full = proposed(recurring);
  assert.equal((await run(full)).status, "pass");
  assert.equal((await run(proposed())).status, "pass");
  const { ACCESS_PROVIDER_PRODUCTS_JSON: _mapping, ...qa } = full;
  assert.equal((await run(qa, true)).status, "pass");
  assert.equal((await run(qa)).status, "fail");
  for (const patch of [{ STRIPE_YEARLY_PRICE_ID: "" }, { STRIPE_MONTHLY_PRICE_ID: qa.STRIPE_PRICE_ID },
    { STRIPE_YEARLY_PRICE_ID: recurring.STRIPE_MONTHLY_PRICE_ID }, { STRIPE_MONTHLY_PRICE_AMOUNT_MINOR: "599" },
    { STRIPE_YEARLY_PRICE_AMOUNT_MINOR: "99" }, { STRIPE_MONTHLY_PRICE_ID: "invalid" }]) {
    for (const sandbox of [false, true]) {
      const result = await run({ ...(sandbox ? qa : full), ...patch }, sandbox);
      assert.equal(result.status, "fail");
      assert.doesNotMatch(JSON.stringify(result), /price_(Month1|Year1|Live1)/);
    }
  }
});
