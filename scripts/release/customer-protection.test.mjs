// Customer protection: past buyers keep what they bought. These tests use the committed registry,
// so removing a protected item from config/protected-purchases.json fails here too.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  ACTIONS,
  CODE,
  checkCoverage,
  checkPlan,
  identifiersFromSources,
  identifiersFromTemplates,
  INVALID,
  loadRegistry,
  resolveRegistry,
  ROOT,
  templateFiles,
  validateRegistry,
} from "./customer-protection.mjs";

const registry = loadRegistry();
// Synthetic IDs only: real Stripe IDs are never committed.
const LIVE_PRICE = "price_SyntheticLive0001";
const LIVE_PRODUCT = "prod_SyntheticLive0001";
const catalogIds = {
  PROD_STRIPE_PRICE_ID: LIVE_PRICE, PROD_STRIPE_PRODUCT_ID: LIVE_PRODUCT,
  PROD_STRIPE_MONTHLY_PRICE_ID: "price_MonthlyFixture", PROD_STRIPE_YEARLY_PRICE_ID: "price_YearlyFixture",
};
const live = resolveRegistry(registry, catalogIds);
const codes = (result) => result.refusals.map((r) => r.code);
const one = (action, reg = live) => checkPlan({ actions: [action] }, reg);

test("the registry lists every product, entitlement and store identifier customers have bought", () => {
  assert.deepEqual(validateRegistry(registry), []);
  const has = (provider, kind, identifier) =>
    registry.items.some((i) => i.provider === provider && i.kind === kind && (i.identifier === identifier || i.logical_name === identifier));
  assert.ok(has("apple", "product", "still_sync"));
  assert.ok(has("apple", "product", "still_pro_v3"));
  assert.ok(has("revenuecat", "entitlement", "still_sync"));
  assert.ok(has("revenuecat", "entitlement", "still_pro_v3"));
  assert.ok(has("revenuecat", "product", "still_sync"));
  assert.ok(has("revenuecat", "product", "still_sync_web"));
  assert.ok(has("revenuecat", "product", "still_pro_v3"));
  assert.ok(has("stripe", "product", "still_pro_v3_stripe_product"));
  assert.ok(has("stripe", "price", "still_pro_v3_stripe_price"));
  assert.ok(has("revenuecat", "product", "still_pro_v3_stripe_price_in_revenuecat"));
  assert.equal(JSON.parse(readFileSync(join(ROOT, "config", "protected-purchases.json"), "utf8")).schema_version, 2);
  assert.deepEqual(registry.benefits.map((b) => b.id), ["still_sync", "still_pro_v3"]);
  assert.ok(registry.benefits.every((b) => !("term" in b)));
});

const lifetime = registry.items.filter((item) => item.term === "lifetime");
const yearly = { provider: "apple", kind: "product", identifier: "still_pro_yearly", benefit: "still_pro_v3", term: "subscription" };
const trial = { ...yearly, identifier: "still_pro_trial_30d", term: "trial" };

test("schema 1 is lifetime only and cannot be used to disguise a term change", () => {
  const legacy = {
    schema_version: 1,
    benefits: registry.benefits.map((b) => ({ ...b, term: "lifetime" })),
    items: lifetime.map(({ term: _term, ...item }) => item),
  };
  assert.deepEqual(validateRegistry(legacy), []);
  legacy.items[0].term = "trial";
  assert.ok(validateRegistry(legacy).some((p) => p.includes("still_sync") && p.includes("term")));
  delete legacy.items[0].term;
  legacy.benefits[0].term = "subscription";
  assert.ok(validateRegistry(legacy).some((p) => p.includes("still_sync") && p.includes("lifetime")));
});

test("each historical lifetime item must remain under its original benefit for life", () => {
  assert.ok(lifetime.length >= 10);
  for (const item of lifetime) {
    const label = [item.provider, item.kind, item.identifier ?? item.logical_name].join(":");
    const change = (values) => ({ ...registry, items: registry.items.map((i) => i === item ? { ...i, ...values } : i) });
    for (const term of ["trial", "subscription", undefined]) {
      assert.ok(validateRegistry(change({ term })).some((p) => p.includes(label) && p.includes("term")), label);
    }
    const benefit = item.benefit === "still_sync" ? "still_pro_v3" : "still_sync";
    assert.ok(validateRegistry(change({ benefit })).some((p) => p.includes(label) && p.includes("benefit")), label);
    const removed = { ...registry, items: registry.items.filter((i) => i !== item) };
    assert.ok(validateRegistry(removed).some((p) => p.includes(label) && p.includes("missing")), label);
  }
});

test("a lifetime mapping cannot lose a store, price secret, retired price list or restoration path", () => {
  for (const key of ["stores", "live_id_secret", "retired_ids_secret"]) {
    const changed = structuredClone(registry);
    const item = changed.items.find((i) => i[key]);
    item[key] = key === "stores" ? [] : "PROD_OTHER_ID";
    assert.ok(validateRegistry(changed).some((p) => p.includes(key)), key);
  }
  for (const key of ["restored_as", "granted_package", "server_access_product"]) {
    const changed = structuredClone(registry);
    delete changed.benefits.find((b) => b[key])[key];
    assert.ok(validateRegistry(changed).some((p) => p.includes(key)), key);
  }
});

test("subscriptions and trials share the Pro benefit and keep their own protected terms", () => {
  const added = { ...registry, items: [...lifetime, yearly, trial] };
  assert.deepEqual(validateRegistry(added), []);
  for (const item of [yearly, trial]) {
    assert.equal(one({ ...item, action: "add_product" }, added).ok, true);
    assert.deepEqual(codes(one({ ...item, action: "add_product", term: "lifetime" }, added)), [CODE]);
    assert.deepEqual(codes(one({ ...item, action: "add_to_access_mapping", term: "lifetime" }, added)), [CODE]);
    assert.deepEqual(codes(one({ ...item, action: "delete" }, added)), [CODE]);
    assert.deepEqual(codes(one({ ...item, action: "revoke_access" }, added)), [CODE]);
  }
  for (const term of [undefined, "monthly", "lifetime", "trial"]) {
    assert.ok(validateRegistry({ ...registry, items: [...lifetime, { ...yearly, term }] }).some((p) => p.includes("term")));
  }
  assert.deepEqual(codes(one({ action: "add_product", ...lifetime[0], term: "subscription" })), [CODE]);
});

test("literal product IDs require registration with their provider, even outside a type declaration", () => {
  const files = {
    "supabase/functions/_shared/apple-access.ts": "const plans = ['still_pro_yearly', 'still_pro_trial_30d', 'still_pro_future'];",
    "supabase/functions/_shared/revenuecat-access.ts": 'const sku = "still_pro_yearly";',
    "supabase/functions/_shared/managed-checkout.ts": 'const sku = "still_pro_monthly";',
    "apps/apple/StillKit/Sources/StillKit/ApplePurchaseCatalog.swift": 'let id = "still_pro_yearly"',
    "apps/apple/Still/Still.storekit": '{"productID": "still_pro_monthly"}',
  };
  const found = identifiersFromSources((p) => files[p] ?? "");
  const missing = (reg) => checkCoverage(reg, found).map((m) => m.identifier).sort();
  assert.deepEqual(missing({ ...registry, items: lifetime }), [
    "still_pro_future", "still_pro_monthly", "still_pro_monthly", "still_pro_trial_30d", "still_pro_yearly", "still_pro_yearly", "still_pro_yearly",
  ]);
  assert.deepEqual(missing({ ...registry, items: [...lifetime, yearly, trial] }),
    ["still_pro_future", "still_pro_monthly", "still_pro_monthly", "still_pro_yearly"]);
});

test("Stripe plan settings need the corresponding registered secret name and kind", () => {
  const found = identifiersFromSources((p) => p.endsWith("/managed-checkout-config.ts") ? 'get("STRIPE_YEARLY_PRICE_ID")' : "");
  const price = {
    provider: "stripe", kind: "price", identifier: null, logical_name: "still_pro_yearly_price", live_id_secret: "PROD_STRIPE_YEARLY_PRICE_ID",
    benefit: "still_pro_v3", term: "subscription",
  };
  const added = { ...registry, items: [...lifetime, price] };
  assert.deepEqual(validateRegistry(added), []);
  assert.deepEqual(checkCoverage({ ...registry, items: lifetime }, found).map((f) => f.identifier), [price.live_id_secret]);
  assert.deepEqual(checkCoverage(added, found), []);
  price.kind = "product";
  assert.equal(checkCoverage(added, found).length, 1);
  price.kind = "price";
  price.live_id_secret = "PROD_STRIPE_PRICE_ID";
  assert.ok(validateRegistry(added).some((p) => p.includes("lifetime")));
});

test("the registry holds identifiers only: no numbers, no committed Stripe IDs", () => {
  const text = readFileSync(join(ROOT, "config", "protected-purchases.json"), "utf8");
  assert.doesNotMatch(text, /"(price|prod|sk|rk|pk)_[A-Za-z0-9]{8,}"/);
  assert.ok(validateRegistry({ ...registry, items: [...registry.items, { ...registry.items[0], identifier: "x", price: 199 }] }).some((p) => /numbers are not allowed/.test(p)));
  for (const item of registry.items.filter((i) => i.identifier === null)) {
    assert.match(item.live_id_secret, item.term === "lifetime" ? /^PROD_STRIPE_(PRICE|PRODUCT)_ID$/ : /^PROD_STRIPE_[A-Z_]+_ID$/);
  }
});

test("deleting, archiving, renaming, remapping or unmapping a registered item is refused", () => {
  const cases = [
    { action: "delete", provider: "apple", kind: "product", identifier: "still_sync" },
    { action: "archive", provider: "apple", kind: "product", identifier: "still_pro_v3" },
    { action: "rename", provider: "revenuecat", kind: "product", identifier: "still_sync_web", new_identifier: "still_web" },
    { action: "remap_entitlement", provider: "revenuecat", kind: "product", identifier: "still_sync", to_entitlement: "still_pro_v3" },
    { action: "remove_from_access_mapping", provider: "access_mapping", identifier: "still_sync" },
    { action: "remove_from_access_mapping", provider: "access_mapping", identifier: "still_sync_web" },
    { action: "delete", provider: "revenuecat", kind: "entitlement", identifier: "still_pro_v3" },
    { action: "archive", provider: "stripe", kind: "price", identifier: LIVE_PRICE },
    { action: "archive", provider: "stripe", kind: "product", identifier: LIVE_PRODUCT },
    { action: "delete", provider: "revenuecat", kind: "product", identifier: LIVE_PRICE },
    { action: "remove_from_access_mapping", provider: "access_mapping", identifier: LIVE_PRICE },
  ];
  for (const action of cases) {
    const result = one(action);
    assert.equal(result.ok, false, JSON.stringify(action));
    assert.deepEqual(codes(result), [CODE], JSON.stringify(action));
    assert.equal(result.refusals[0].action_index, 0);
  }
});

test("revoking an access right is always refused", () => {
  assert.deepEqual(codes(one({ action: "revoke_access", identifier: "anything" })), [CODE]);
  assert.deepEqual(codes(one({ action: "revoke_access" })), [CODE]);
});

test("a retired Stripe price stays protected after the active price changes", () => {
  const withRetired = structuredClone(live);
  withRetired.items.find((i) => i.provider === "stripe" && i.kind === "price").retired_live_ids.push("price_SyntheticOld0001");
  assert.deepEqual(codes(one({ action: "archive", provider: "stripe", kind: "price", identifier: "price_SyntheticOld0001" }, withRetired)), [CODE]);
});

test("without the live Stripe IDs, destructive Stripe actions are refused because the target cannot be ruled out", () => {
  const unresolved = resolveRegistry(registry, {});
  assert.deepEqual(codes(one({ action: "archive", provider: "stripe", kind: "price", identifier: "price_Unrelated0001" }, unresolved)), [CODE]);
  assert.deepEqual(codes(one({ action: "delete", provider: "stripe", kind: "product", identifier: "prod_Unrelated0001" }, unresolved)), [CODE]);
  assert.deepEqual(codes(one({ action: "delete", provider: "revenuecat", kind: "product", identifier: "price_Unrelated0001" }, unresolved)), [CODE]);
  assert.match(one({ action: "archive", provider: "stripe", kind: "price", identifier: "price_Unrelated0001" }, unresolved).refusals[0].reason, /PROD_STRIPE_PRICE_ID is not set/);
});

test("destructive actions on items that were never sold are allowed", () => {
  assert.equal(one({ action: "archive", provider: "stripe", kind: "price", identifier: "price_NeverSold0001" }).ok, true);
  assert.equal(one({ action: "delete", provider: "revenuecat", kind: "offering", identifier: "spring_test" }).ok, true);
  assert.equal(one({ action: "rename", provider: "apple", kind: "product", identifier: "draft_product", new_identifier: "other" }).ok, true);
});

test("a new product must map onto an existing benefit and already be appended to the registry", () => {
  // Not registered yet: refused until the same change appends it.
  const draft = { action: "add_product", provider: "apple", kind: "product", identifier: "still_pro_lifetime_2027", benefit: "still_pro_v3" };
  assert.deepEqual(codes(one(draft)), [CODE]);
  assert.match(one(draft).refusals[0].reason, /append it under benefit still_pro_v3/);
  // Appended under the same benefit: allowed.
  const appended = structuredClone(live);
  appended.items.push({ term: "lifetime", provider: "apple", kind: "product", identifier: "still_pro_lifetime_2027", benefit: "still_pro_v3" });
  assert.equal(one(draft, appended).ok, true);
  // A benefit that does not exist: refused, even if registered.
  assert.deepEqual(codes(one({ ...draft, benefit: "still_pro_yearly" }, appended)), [CODE]);
  assert.deepEqual(codes(one({ ...draft, benefit: undefined }, appended)), [CODE]);
  // Registered under a different benefit: refused (a product never moves between benefits).
  assert.deepEqual(codes(one({ action: "add_product", provider: "apple", kind: "product", identifier: "still_sync", benefit: "still_pro_v3" })), [CODE]);
  // A Stripe price is registered by logical name before Stripe assigns its ID.
  const stripe = structuredClone(live);
  stripe.items.push({ term: "lifetime", provider: "stripe", kind: "price", logical_name: "still_pro_v3_price_2027", identifier: null, live_id_secret: "PROD_STRIPE_PRICE_ID", benefit: "still_pro_v3" });
  assert.equal(one({ action: "add_price", provider: "stripe", kind: "price", logical_name: "still_pro_v3_price_2027", benefit: "still_pro_v3" }, stripe).ok, true);
});

test("only registered items may be added to the access mapping", () => {
  assert.equal(one({ action: "add_to_access_mapping", identifier: "still_sync_web" }).ok, true);
  assert.equal(one({ action: "add_to_access_mapping", identifier: LIVE_PRICE }).ok, true);
  assert.deepEqual(codes(one({ action: "add_to_access_mapping", identifier: "unregistered" })), [CODE]);
});

test("adding and presenting actions pass; unknown actions and malformed plans fail closed", () => {
  for (const action of ["attach_to_offering", "update_display"]) assert.equal(one({ action, provider: "stripe", identifier: LIVE_PRICE }).ok, true, action);
  assert.deepEqual(codes(one({ action: "detach_from_entitlement", identifier: "still_sync" })), [INVALID]);
  assert.deepEqual(codes(one({ action: "delete", provider: "paypal", identifier: "x" })), [INVALID]);
  assert.deepEqual(codes(one({ action: "delete", provider: "apple" })), [INVALID]);
  assert.deepEqual(codes(checkPlan(null, live)), [INVALID]);
  assert.deepEqual(codes(checkPlan({ actions: "delete" }, live)), [INVALID]);
  assert.ok(ACTIONS.includes("remove_from_access_mapping"));
});

test("every action in a plan is checked and each refusal names its position", () => {
  const result = checkPlan(
    { actions: [
      { action: "update_display", provider: "stripe", identifier: "price_New0001" },
      { action: "archive", provider: "stripe", kind: "price", identifier: LIVE_PRICE },
      { action: "remove_from_access_mapping", provider: "access_mapping", identifier: "still_sync" },
    ] },
    live,
  );
  assert.equal(result.ok, false);
  assert.deepEqual(result.refusals.map((r) => [r.code, r.action_index]), [[CODE, 1], [CODE, 2]]);
});

test("the registry covers every product the access code, the Apple catalog and the product-list templates name", () => {
  const sources = identifiersFromSources((p) => readFileSync(join(ROOT, p), "utf8"));
  const templates = identifiersFromTemplates(templateFiles());
  // The sources must actually be read: both legacy and current products appear.
  for (const id of ["still_sync", "still_sync_web", "still_pro_v3"]) assert.ok(sources.some((f) => f.identifier === id), id);
  assert.ok(templates.length > 0, "at least one ACCESS_*_PRODUCTS_JSON template was read");
  assert.deepEqual(checkCoverage(registry, [...sources, ...templates]), []);
});

test("Swift catalog constants are checked against the provider of the field that uses them", () => {
  const catalog = `
    static let sharedID = "still_pro_subscription"
    static let unknownID = "still_unregistered"
    static let unrelatedID = "still_unlisted_product"
    let monthly = ApplePurchaseProduct(productID: "still_pro_monthly", entitlementID: sharedID)
    let yearly = ApplePurchaseProduct(productID: "still_pro_yearly", entitlementID: unknownID)
  `;
  const scan = (text) => identifiersFromSources((path) => path.endsWith("ApplePurchaseCatalog.swift") ? text : "");
  const found = scan(catalog);
  assert.deepEqual(checkCoverage(registry, found).map((f) => [f.field, f.identifier]), [
    ["entitlementID", "still_unregistered"], ["literal", "still_unlisted_product"],
  ]);
  const wrongKind = scan(catalog.replace('productID: "still_pro_monthly"', "productID: sharedID"));
  assert.ok(checkCoverage(registry, wrongKind).some((f) => f.field === "productID" && f.identifier === "still_pro_subscription"));
});

test("the coverage check reports a product the registry does not list", () => {
  const found = identifiersFromTemplates([
    ["example.env", 'ACCESS_PROVIDER_PRODUCTS_JSON=[{"product_id":"p","app_id":"a","store_identifier":"still_pro_yearly","entitlement_lookup_key":"still_pro_v3","store":"app_store"}]'],
    ["example2.env", 'ACCESS_APPLE_PRODUCTS_JSON=[{"bundleId":"com.example","appAppleId":1,"productId":"still_new_iap"}]'],
    ["example3.env", 'ACCESS_PROVIDER_PRODUCTS_JSON=[{"product_id":"p","app_id":"a","store":"stripe","store_identifier":"price_Any","entitlement_lookup_key":"still_pro_v3","benefit_product":"still_pro_v3"}]'],
  ]);
  assert.deepEqual(checkCoverage({ ...registry, items: lifetime }, found).map((m) => m.identifier), ["still_pro_yearly", "still_new_iap"]);
});

test("switching the live Stripe price is checked against the updated secrets: the new price is live and the outgoing one retired", () => {
  const NEW = "price_NewSynthetic0001", OLDER = "price_OlderSynthetic0001";
  const action = { action: "set_active_price", provider: "stripe", kind: "price", identifier: NEW, previous_identifier: LIVE_PRICE };
  // The consistent state after the runbook updates the secrets: NEW is live, LIVE_PRICE is appended to the retired list.
  const updated = resolveRegistry(registry, { PROD_STRIPE_PRICE_ID: NEW, PROD_STRIPE_PRODUCT_ID: LIVE_PRODUCT, PROD_STRIPE_RETIRED_PRICE_IDS: `${OLDER},${LIVE_PRICE}` });
  assert.deepEqual(one(action, updated), { ok: true, refusals: [] });
  // The first switch, with no earlier retired price.
  assert.deepEqual(one(action, resolveRegistry(registry, { PROD_STRIPE_PRICE_ID: NEW, PROD_STRIPE_PRODUCT_ID: LIVE_PRODUCT, PROD_STRIPE_RETIRED_PRICE_IDS: LIVE_PRICE })), { ok: true, refusals: [] });
  // The state before the update (LIVE_PRICE still live, not retired) is refused.
  const pre = resolveRegistry(registry, { ...catalogIds, PROD_STRIPE_RETIRED_PRICE_IDS: OLDER });
  assert.match(one(action, pre).refusals[0].reason, /not the live price in PROD_STRIPE_PRICE_ID; update the secrets/);
  assert.deepEqual(codes(one(action)), [CODE]);
  // The new price is live but the outgoing one was not appended to the retired list.
  assert.match(one(action, resolveRegistry(registry, { PROD_STRIPE_PRICE_ID: NEW, PROD_STRIPE_RETIRED_PRICE_IDS: OLDER })).refusals[0].reason, /not listed in PROD_STRIPE_RETIRED_PRICE_IDS/);
  assert.deepEqual(codes(one(action, resolveRegistry(registry, { PROD_STRIPE_PRICE_ID: NEW }))), [CODE]);
  // The live price cannot be read.
  assert.match(one(action, resolveRegistry(registry, { PROD_STRIPE_RETIRED_PRICE_IDS: LIVE_PRICE })).refusals[0].reason, /PROD_STRIPE_PRICE_ID is not set/);
  // Switching to a retired price, or to the same price, is refused.
  assert.deepEqual(codes(one({ ...action, identifier: OLDER, previous_identifier: LIVE_PRICE },
    resolveRegistry(registry, { PROD_STRIPE_PRICE_ID: OLDER, PROD_STRIPE_RETIRED_PRICE_IDS: `${OLDER},${LIVE_PRICE}` }))), [CODE]);
  assert.deepEqual(codes(one({ ...action, identifier: NEW, previous_identifier: NEW }, updated)), [CODE]);
  // Both identifiers are required.
  assert.deepEqual(codes(one({ action: "set_active_price", provider: "stripe", kind: "price", identifier: NEW }, updated)), [INVALID]);
  assert.deepEqual(codes(one({ ...action, identifier: undefined }, updated)), [INVALID]);
});

test("retired live price IDs from the secret are protected like the live one", () => {
  const OLDER = "price_OlderSynthetic0002";
  const retired = resolveRegistry(registry, { ...catalogIds, PROD_STRIPE_RETIRED_PRICE_IDS: OLDER });
  for (const provider of ["stripe", "access_mapping"]) {
    assert.deepEqual(codes(one({ action: "archive", provider, kind: "price", identifier: OLDER }, retired)), [CODE]);
  }
  assert.deepEqual(codes(one({ action: "delete", provider: "revenuecat", kind: "product", identifier: OLDER }, retired)), [CODE]);
  assert.deepEqual(codes(one({ action: "archive", provider: "stripe", kind: "price", identifier: "price_Unrelated0002" }, retired)), []);
});

test("destructive actions must name a known provider and kind, so the live-ID guard cannot be skipped", () => {
  const unresolved = resolveRegistry(loadRegistry(), {});
  for (const action of [
    { action: "archive", identifier: "prod_Synthetic0001" },
    { action: "archive", kind: "product", identifier: "prod_Synthetic0001" },
    { action: "archive", provider: "stripe", kind: "Product", identifier: "prod_Synthetic0001" },
    { action: "archive", provider: "stripe", kind: "prices", identifier: "price_Synthetic0001" },
  ])
    assert.deepEqual(codes(one(action, unresolved)), [INVALID], JSON.stringify(action));
  assert.deepEqual(codes(one({ action: "remove_from_access_mapping", provider: "access_mapping", identifier: "price_Synthetic0001" }, unresolved)), [CODE]);
});

test("protected identifiers are matched without regard to case, and padded identifiers are refused", () => {
  assert.deepEqual(codes(one({ action: "delete", provider: "apple", kind: "product", identifier: "Still_Pro_V3" })), [CODE]);
  assert.deepEqual(codes(one({ action: "delete", provider: "apple", kind: "product", identifier: " still_pro_v3" })), [INVALID]);
  assert.deepEqual(codes(one({ action: "remove_from_access_mapping", provider: "access_mapping", identifier: "STILL_SYNC_WEB" })), [CODE]);
});

// Owner rule, 21 Dec 2026: everyone who already bought keeps lifetime access to all of the Pro features.
const proFeaturesInRegistry = () => {
  const text = readFileSync(join(ROOT, "packages/shared-types/src/feature-registry.ts"), "utf8");
  return [...text.matchAll(/"id":"([^"]+)"[^}]*"tier":"pro"/g)].map((m) => m[1]).sort();
};
const packageBenefits = () => {
  const text = readFileSync(join(ROOT, "packages/shared-types/src/access.ts"), "utf8");
  const body = /STILL_PRO_V3_BENEFITS[^=]*=\s*Object\.freeze\(\[([\s\S]*?)\]\)/.exec(text)[1];
  return [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
};

test("past buyers keep every Pro feature they bought: the paid package still grants each one", () => {
  const sold = loadRegistry().benefits.find((b) => b.id === "still_pro_v3").pro_features;
  assert.ok(Array.isArray(sold) && sold.length > 0);
  const granted = packageBenefits();
  for (const feature of sold) assert.ok(granted.includes(feature), `${feature} was sold as Still Pro and must stay in STILL_PRO_V3_BENEFITS`);
});

test("the paid package grants every feature marked Pro, so past buyers have all of the Pro features", () => {
  // A new Pro feature that is not added to STILL_PRO_V3_BENEFITS would leave past buyers without it.
  // If this fails, add the feature to the package (and to pro_features in the registry) or ask the owner first.
  assert.deepEqual(proFeaturesInRegistry().filter((f) => !packageBenefits().includes(f)), []);
  assert.deepEqual(proFeaturesInRegistry(), [...loadRegistry().benefits.find((b) => b.id === "still_pro_v3").pro_features].sort());
});

test("the 1.x purchase still restores as Still Pro", () => {
  assert.equal(loadRegistry().benefits.find((b) => b.id === "still_sync").restored_as, "still_pro_v3");
});
