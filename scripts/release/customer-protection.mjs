#!/usr/bin/env node
// Customer protection: no job may take away anything an existing customer bought.
//
// Owner rule, 21 Dec 2026: existing customers keep everything they bought for its full term (a
// lifetime purchase is for life), whatever new pricing models are added. The registry of what has
// been sold is config/protected-purchases.json (identifiers only; the repository is public).
//
// Every job that changes a store, payment or access catalog builds a plan first and passes it to
// checkPlan() before any write. A refusal has the code "customer-protection" (or "plan-invalid" for
// a plan this check cannot read) and the job must stop.
//
//   node scripts/release/customer-protection.mjs check-plan --plan <plan.json>
//   node scripts/release/customer-protection.mjs coverage
//
// Plan shape (JSON):
//
//   { "actions": [ { "action": "<name>", "provider": "apple|revenuecat|stripe|access_mapping",
//                    "kind": "product|price|entitlement|offering|package", "identifier": "<id>", ... } ] }
//
// Actions:
//   delete, archive, rename (+ new_identifier), remap_entitlement (+ to_entitlement),
//   remove_from_access_mapping   refused when the target is in the registry
//   revoke_access                always refused: a job never takes an access right away
//   add_product, add_price       (+ benefit, and identifier or logical_name) allowed only when the
//                                benefit already exists and the registry at this commit already
//                                lists the new item under that same benefit. If supplied, term must match.
//   add_to_access_mapping        allowed only for an item already in the registry
//   set_active_price (+ previous_identifier)
//                                allowed only when previous_identifier is the current live price
//                                (PROD_STRIPE_PRICE_ID) and is already listed among the retired live
//                                prices (PROD_STRIPE_RETIRED_PRICE_IDS, a secret: never committed). The
//                                server accepts the active price and every retired one, so past web
//                                buyers stay recognised and open checkouts still complete.
//   attach_to_offering, update_display
//                                allowed: they add or present, and remove nothing
// Destructive actions must name a known provider, and (outside the access mapping) a known kind.
// Identifiers must be plain identifiers and are compared without regard to case, so a trimmed or
// re-cased form of a protected identifier is still protected.
// Any other action is refused as plan-invalid, so a new kind of change must be added here first.
//
// Stripe IDs are not committed. A registry item with "identifier": null names the GitHub secret
// that holds its live ID ("live_id_secret"); resolveRegistry() fills it in from the environment at
// run time. An item may also name the secret holding its retired live IDs ("retired_ids_secret", a
// comma-separated list); those stay protected exactly like the live ID. If that secret is absent, every destructive Stripe action of that kind is refused,
// because the check cannot prove the target is not the protected one.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const REGISTRY_PATH = join(ROOT, "config", "protected-purchases.json");
export const CODE = "customer-protection";
export const INVALID = "plan-invalid";

export const PROVIDERS = Object.freeze(["apple", "revenuecat", "stripe", "access_mapping"]);
export const KINDS = Object.freeze(["product", "price", "entitlement", "offering", "package"]);
export const DESTRUCTIVE = Object.freeze(["delete", "archive", "rename", "remap_entitlement", "remove_from_access_mapping"]);
export const ADDITIONS = Object.freeze(["add_product", "add_price"]);
export const HARMLESS = Object.freeze(["attach_to_offering", "update_display"]);
export const ACTIONS = Object.freeze([...DESTRUCTIVE, "revoke_access", "set_active_price", ...ADDITIONS, "add_to_access_mapping", ...HARMLESS]);

const SECRET_NAME = /^PROD_[A-Z0-9_]+$/;
const ID = /^[A-Za-z0-9_$.-]{1,128}$/;

// This minimum must be independent of the candidate file. A benefit with the same ID,
// or another provider selling the same SKU, cannot replace a historical purchase.
const priceSecrets = { live_id_secret: "PROD_STRIPE_PRICE_ID", retired_ids_secret: "PROD_STRIPE_RETIRED_PRICE_IDS" };
const lifetimeItems = new Map([
  ["apple:product:still_sync", { benefit: "still_sync" }],
  ["apple:product:still_pro_v3", { benefit: "still_pro_v3" }],
  ["revenuecat:entitlement:still_sync", { benefit: "still_sync" }],
  ["revenuecat:entitlement:still_pro_v3", { benefit: "still_pro_v3" }],
  ["revenuecat:product:still_sync", { benefit: "still_sync", stores: ["app_store"] }],
  ["revenuecat:product:still_sync_web", { benefit: "still_sync", stores: ["rc_billing"] }],
  ["revenuecat:product:still_pro_v3", { benefit: "still_pro_v3", stores: ["app_store"] }],
  ["revenuecat:product:still_pro_v3_stripe_price_in_revenuecat", { benefit: "still_pro_v3", stores: ["stripe"], ...priceSecrets }],
  ["stripe:product:still_pro_v3_stripe_product", { benefit: "still_pro_v3", live_id_secret: "PROD_STRIPE_PRODUCT_ID" }],
  ["stripe:price:still_pro_v3_stripe_price", { benefit: "still_pro_v3", ...priceSecrets }],
]);
const planTerms = new Map([
  ["still_pro_monthly", "subscription"],
  ["still_pro_yearly", "subscription"],
  ["still_pro_trial_30d", "trial"],
]);

export function loadRegistry(path = REGISTRY_PATH) {
  const registry = JSON.parse(readFileSync(path, "utf8"));
  const problems = validateRegistry(registry);
  if (problems.length) throw new Error(`Invalid customer-protection registry: ${problems.join("; ")}`);
  // Older releases put the lifetime term on the benefit. Normalize only after validation.
  if (registry.schema_version === 1) {
    registry.schema_version = 2;
    for (const benefit of registry.benefits) delete benefit.term;
    for (const item of registry.items) item.term = "lifetime";
  }
  return registry;
}

/** Shape checks, including that nothing but identifiers is recorded (the repository is public). */
export function validateRegistry(registry) {
  const problems = [];
  if (!registry || typeof registry !== "object") return ["registry is not an object"];
  const legacy = registry.schema_version === 1;
  if (!legacy && registry.schema_version !== 2) problems.push("schema_version must be 1 or 2");
  const benefits = Array.isArray(registry.benefits) ? registry.benefits : [];
  if (!benefits.length) problems.push("benefits must be a non-empty list");
  const benefitIds = new Set();
  for (const b of benefits) {
    if (!b || typeof b.id !== "string" || !ID.test(b.id)) problems.push("a benefit has no valid id");
    else if (benefitIds.has(b.id)) problems.push(`benefit ${b.id} is listed twice`);
    else benefitIds.add(b.id);
    if (legacy && b?.term !== "lifetime") problems.push(`benefit ${b?.id} must state term "lifetime" in schema 1`);
    if (!legacy && b?.term !== undefined) problems.push(`benefit ${b.id}: schema 2 requires term on each item only`);
  }
  for (const [id, required] of [
    ["still_sync", { server_access_product: "still_sync", restored_as: "still_pro_v3" }],
    ["still_pro_v3", { server_access_product: "still_pro_v3", granted_package: "still-pro-v3" }],
  ]) {
    const benefit = benefits.find((b) => b?.id === id);
    for (const [key, value] of Object.entries(required))
      if (benefit?.[key] !== value) problems.push(`benefit ${id}: must preserve ${key} as ${value}`);
  }
  const items = Array.isArray(registry.items) ? registry.items : [];
  if (!items.length) problems.push("items must be a non-empty list");
  const seen = new Set();
  const missing = new Set(lifetimeItems.keys());
  for (const item of items) {
    const label = `${item?.provider}:${item?.kind}:${item?.identifier ?? item?.logical_name}`;
    if (!PROVIDERS.includes(item?.provider) || item.provider === "access_mapping") problems.push(`${label}: unknown provider`);
    if (!KINDS.includes(item?.kind)) problems.push(`${label}: unknown kind`);
    if (!benefitIds.has(item?.benefit)) problems.push(`${label}: benefit is not registered`);
    if (item?.identifier === null) {
      if (typeof item.logical_name !== "string" || !ID.test(item.logical_name)) problems.push(`${label}: an item without an identifier needs a logical_name`);
      if (typeof item.live_id_secret !== "string" || !SECRET_NAME.test(item.live_id_secret)) problems.push(`${label}: an item without an identifier needs live_id_secret (a PROD_* secret name)`);
    } else if (typeof item?.identifier !== "string" || !ID.test(item.identifier)) problems.push(`${label}: identifier must be a string or null`);
    if (item?.retired_live_ids !== undefined && (!Array.isArray(item.retired_live_ids) || item.retired_live_ids.some((id) => typeof id !== "string" || !ID.test(id))))
      problems.push(`${label}: retired_live_ids must be a list of identifiers`);
    if (item?.retired_ids_secret !== undefined && (typeof item.retired_ids_secret !== "string" || !SECRET_NAME.test(item.retired_ids_secret)))
      problems.push(`${label}: retired_ids_secret must be a PROD_* secret name`);
    if (seen.has(norm(label))) problems.push(`${label}: listed twice`);
    seen.add(norm(label));
    const term = legacy ? "lifetime" : item?.term;
    if (legacy && item?.term !== undefined) problems.push(`${label}: schema 1 records term only on benefits`);
    if (!["lifetime", "subscription", "trial"].includes(term)) problems.push(`${label}: invalid or missing term`);
    if (term !== "lifetime" && [priceSecrets.live_id_secret, "PROD_STRIPE_PRODUCT_ID"].includes(item?.live_id_secret))
      problems.push(`${label}: cannot reuse a lifetime live_id_secret for a different term`);
    const plannedTerm = planTerms.get(norm(item?.identifier ?? item?.logical_name));
    if (plannedTerm && (term !== plannedTerm || item.benefit !== "still_pro_v3"))
      problems.push(`${label}: must have term ${plannedTerm} and benefit still_pro_v3`);
    const required = lifetimeItems.get(label);
    if (!required) continue;
    missing.delete(label);
    if (term !== "lifetime") problems.push(`${label}: cannot change lifetime term`);
    if ((item.identifier === null) !== Boolean(required.live_id_secret)) problems.push(`${label}: cannot change identifier binding`);
    for (const [key, value] of Object.entries(required)) {
      const kept = Array.isArray(value) ? Array.isArray(item[key]) && value.every((v) => item[key].includes(v)) : item[key] === value;
      if (!kept) problems.push(`${label}: must preserve ${key}`);
    }
  }
  for (const label of missing) problems.push(`${label}: missing protected lifetime item`);
  // Identifiers only: a number anywhere but schema_version would be a price, a count or revenue.
  const walk = (value, path) => {
    if (typeof value === "number" && path !== "schema_version") problems.push(`${path}: numbers are not allowed (identifiers only)`);
    else if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${path}[${i}]`));
    else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k);
  };
  walk(registry, "");
  return problems;
}

/** Copy of the registry with each live Stripe ID (and its retired live IDs) filled in from their
 * secrets, when set. */
export function resolveRegistry(registry, env = {}) {
  const copy = structuredClone(registry);
  for (const item of copy.items) {
    if (item.identifier === null && item.live_id_secret) {
      const value = String(env[item.live_id_secret] ?? "").trim();
      if (value && ID.test(value)) item.resolved_identifier = value;
    }
    if (item.retired_ids_secret) {
      item.resolved_retired_ids = String(env[item.retired_ids_secret] ?? "").split(",").map((id) => id.trim()).filter((id) => id && ID.test(id));
    }
  }
  return copy;
}

/** Every identifier an item answers to: its committed id, live id, retired live ids and logical name. */
function namesOf(item) {
  return [item.identifier, item.resolved_identifier, item.logical_name, ...(item.retired_live_ids ?? []), ...(item.resolved_retired_ids ?? [])]
    .filter((n) => typeof n === "string" && n)
    .map((n) => n.toLowerCase());
}

const norm = (id) => String(id).toLowerCase();

function isUnresolvedLiveItem(item) {
  return item.identifier === null && !item.resolved_identifier;
}

function providerMatches(action, item) {
  // The access mapping names store products and entitlements of every provider.
  if (action.provider === undefined || action.provider === "access_mapping" || action.action === "remove_from_access_mapping") return true;
  return action.provider === item.provider;
}

/** Registered items (and benefits) that a destructive action would touch. */
function protectedTargets(action, registry) {
  const id = norm(action.identifier);
  const hits = [];
  for (const benefit of registry.benefits) {
    const names = [benefit.id, benefit.server_access_product, benefit.granted_package].filter(Boolean).map(norm);
    if (names.includes(id)) hits.push(`benefit ${benefit.id}`);
  }
  for (const item of registry.items) {
    if (!providerMatches(action, item)) continue;
    if (namesOf(item).includes(id)) {
      hits.push(`${item.provider} ${item.kind} ${item.identifier ?? item.logical_name}`);
      continue;
    }
    // A live Stripe ID this run cannot see might be exactly the target: refuse rather than guess.
    if (isUnresolvedLiveItem(item)) {
      const stripeTarget =
        item.provider === "stripe"
          ? (action.provider === "stripe" && action.kind === item.kind) || action.provider === "access_mapping"
          : action.store === "stripe" || /^price_/.test(String(id));
      if (stripeTarget) hits.push(`${item.provider} ${item.kind} ${item.logical_name} (live ID unknown: ${item.live_id_secret} is not set)`);
    }
  }
  return hits;
}

/** Why a live Stripe price switch is unsafe, or null. Checked against the state AFTER the switch's
 * secrets are updated (the runbook updates them first, then runs this check): the new price is the
 * live price (PROD_STRIPE_PRICE_ID), the outgoing price is listed among the retired prices so the
 * server keeps recognising its buyers, and the new price is not a retired one. A plan checked before
 * the secrets are updated is refused, because the outgoing price is not yet retired. */
function activePriceRefusal(action, registry) {
  if (typeof action.identifier !== "string" || !ID.test(action.identifier) || typeof action.previous_identifier !== "string" || !ID.test(action.previous_identifier)) {
    return { code: INVALID, reason: "set_active_price needs the new price identifier and previous_identifier, the price it replaces" };
  }
  const price = registry.items.find((item) => item.provider === "stripe" && item.kind === "price" && item.live_id_secret === "PROD_STRIPE_PRICE_ID");
  if (!price) return { code: CODE, reason: "The registry has no live Stripe price item to switch" };
  if (!price.resolved_identifier) return { code: CODE, reason: `${price.live_id_secret} is not set, so the live price cannot be checked` };
  if (action.identifier === action.previous_identifier) {
    return { code: CODE, reason: "The new price must differ from the outgoing price" };
  }
  if (action.identifier !== price.resolved_identifier) {
    return { code: CODE, reason: `identifier is not the live price in ${price.live_id_secret}; update the secrets for the switch first, then check the plan` };
  }
  const retired = price.resolved_retired_ids ?? [];
  if (!price.retired_ids_secret || !retired.includes(action.previous_identifier)) {
    return { code: CODE, reason: `The outgoing price is not listed in ${price.retired_ids_secret ?? "the retired price secret"}; append it there in the same update so its buyers stay recognised` };
  }
  if (retired.includes(action.identifier)) {
    return { code: CODE, reason: "The new price must not be a retired price" };
  }
  return null;
}

function refusal(code, index, action, reason) {
  return { code, action_index: index, action: action?.action ?? null, identifier: action?.identifier ?? action?.logical_name ?? null, reason };
}

/**
 * Check a proposed plan against the registry. Pure: no file, network or environment access (pass
 * the result of resolveRegistry() to protect live Stripe IDs). Returns { ok, refusals }.
 */
export function checkPlan(plan, registry) {
  const refusals = [];
  if (!plan || typeof plan !== "object" || !Array.isArray(plan.actions)) {
    return { ok: false, refusals: [refusal(INVALID, null, null, "The plan must be an object with an actions list")] };
  }
  plan.actions.forEach((action, index) => {
    if (!action || typeof action !== "object" || !ACTIONS.includes(action.action)) {
      refusals.push(refusal(INVALID, index, action, `Unknown action ${JSON.stringify(action?.action)}; add it to customer-protection.mjs before any job uses it`));
      return;
    }
    if (action.provider !== undefined && !PROVIDERS.includes(action.provider)) {
      refusals.push(refusal(INVALID, index, action, `Unknown provider ${JSON.stringify(action.provider)}`));
      return;
    }
    if (action.action === "set_active_price") {
      const reason = activePriceRefusal(action, registry);
      if (reason) refusals.push(refusal(reason.code, index, action, reason.reason));
      return;
    }
    if (action.action === "revoke_access") {
      refusals.push(refusal(CODE, index, action, "A job never revokes an access right; customers keep what they bought for its full term"));
      return;
    }
    if (DESTRUCTIVE.includes(action.action)) {
      if (typeof action.identifier !== "string" || !ID.test(action.identifier)) {
        refusals.push(refusal(INVALID, index, action, `${action.action} needs the plain identifier it changes`));
        return;
      }
      if (!PROVIDERS.includes(action.provider)) {
        refusals.push(refusal(INVALID, index, action, `${action.action} must name its provider (${PROVIDERS.join(", ")})`));
        return;
      }
      if (action.provider !== "access_mapping" && !KINDS.includes(action.kind)) {
        refusals.push(refusal(INVALID, index, action, `${action.action} must name its kind (${KINDS.join(", ")})`));
        return;
      }
      const hits = protectedTargets(action, registry);
      if (hits.length)
        refusals.push(refusal(CODE, index, action, `${action.action} would touch what past customers bought: ${hits.join(", ")}`));
      return;
    }
    if (ADDITIONS.includes(action.action)) {
      const name = action.identifier ?? action.logical_name;
      if (typeof name !== "string" || !name) {
        refusals.push(refusal(INVALID, index, action, `${action.action} needs an identifier or logical_name`));
        return;
      }
      if (!registry.benefits.some((b) => b.id === action.benefit)) {
        refusals.push(refusal(CODE, index, action, `${action.action} must map onto an existing benefit (${registry.benefits.map((b) => b.id).join(", ")}), not ${JSON.stringify(action.benefit)}`));
        return;
      }
      const same = registry.items.filter((item) => (action.provider === undefined || item.provider === action.provider) && namesOf(item).includes(norm(name)));
      if (same.some((item) => item.benefit !== action.benefit)) {
        refusals.push(refusal(CODE, index, action, `${name} is already registered under another benefit; a product never moves between benefits`));
        return;
      }
      if (action.term !== undefined && same.some((item) => item.term !== action.term))
        refusals.push(refusal(CODE, index, action, `${name} cannot change its registered term`));
      if (!same.length)
        refusals.push(refusal(CODE, index, action, `${name} is not in config/protected-purchases.json; append it under benefit ${action.benefit} in the same change`));
      return;
    }
    if (action.action === "add_to_access_mapping") {
      const matches = registry.items.filter((item) => typeof action.identifier === "string" && namesOf(item).includes(norm(action.identifier)));
      if (!matches.length) refusals.push(refusal(CODE, index, action, `${action.identifier} is not registered; register it before it can grant access`));
      else if (action.term !== undefined && matches.some((item) => item.term !== action.term))
        refusals.push(refusal(CODE, index, action, "An access mapping cannot change a registered term"));
    }
  });
  return { ok: refusals.length === 0, refusals };
}

// ── Coverage: every product the server or apps recognise must be registered ───────────────────────

const SOURCES = Object.freeze({
  revenuecat: "supabase/functions/_shared/revenuecat-access.ts",
  apple: "supabase/functions/_shared/apple-access.ts",
  catalog: "apps/apple/StillKit/Sources/StillKit/ApplePurchaseCatalog.swift",
});

// Some products are compared directly or listed in constants instead of type declarations.
const literalSources = {
  apple: [
    SOURCES.apple, SOURCES.catalog,
    "supabase/functions/_shared/apple-edge-verifier.ts",
    "supabase/functions/_shared/apple-account-access.ts",
    "supabase/functions/_shared/apple-fulfillment.ts",
    "supabase/functions/_shared/apple-review-access-store.ts",
    "apps/apple/Still/Still.storekit",
    "apps/apple/Still/Shared (App)/Purchases/PurchaseManager.swift",
    "apps/apple/Still/Shared (App)/Purchases/AppStoreRestoreCheck.swift",
    "apps/apple/StillKit/Sources/StillKit/AppleOwnershipScan.swift",
  ],
  revenuecat: [SOURCES.revenuecat],
  stripe: [
    "supabase/functions/_shared/managed-checkout.ts",
    "supabase/functions/_shared/managed-checkout-processor.ts",
    "supabase/functions/_shared/managed-checkout-config.ts",
    "supabase/functions/_shared/managed-stripe-webhook.ts",
    "supabase/functions/create-web-checkout/index.ts",
    "supabase/functions/stripe-webhook/index.ts",
  ],
};

const literals = (text) => [...text.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

/** Product and entitlement identifiers named by the access-mapping code and the Apple catalog. */
export function identifiersFromSources(read) {
  const found = [];
  const texts = new Map(Object.values(literalSources).flat().map((source) => [source, read(source) ?? ""]));
  const rc = texts.get(SOURCES.revenuecat);
  for (const field of ["store_identifier", "entitlement_lookup_key", "benefit_product"])
    for (const m of rc.matchAll(new RegExp(`readonly ${field}:\\s*([^;]+);`, "g")))
      for (const id of literals(m[1])) found.push({ source: SOURCES.revenuecat, field, identifier: id });
  const apple = texts.get(SOURCES.apple);
  for (const m of apple.matchAll(/productId:\s*("[^"]+"(?:\s*\|\s*"[^"]+")*)/g))
    for (const id of literals(m[1])) found.push({ source: SOURCES.apple, field: "productId", identifier: id });
  const catalog = texts.get(SOURCES.catalog);
  // Swift can reuse one RevenueCat entitlement across several Apple product IDs.
  // Resolve each argument by its field so a product cannot masquerade as an entitlement.
  const constants = new Map();
  for (const [, name, id] of catalog.matchAll(/\bstatic\s+let\s+(\w+)\s*=\s*"([^"]+)"/g)) {
    constants.set(name, id);
  }
  for (const [, field, literal, name] of catalog.matchAll(/\b(productID|entitlementID):\s*(?:"([^"]+)"|(\w+)\s*(?=[,)]))/g)) {
    const identifier = literal ?? constants.get(name);
    if (identifier) found.push({ source: SOURCES.catalog, field, identifier });
  }
  for (const [provider, sources] of Object.entries(literalSources)) {
    for (const source of sources) {
      const text = texts.get(source);
      for (const m of text.matchAll(/(["'`])(still_[a-zA-Z0-9_.-]+)\1/g)) {
        const identifier = m[2];
        // The old products are already checked above and by the independent lifetime minimum.
        if (["still_sync", "still_sync_web", "still_pro_v3"].includes(identifier)) continue;
        if (found.some((f) => f.source === source && f.identifier === identifier)) continue;
        found.push({ source, field: "literal", identifier, provider });
      }
      if (provider === "stripe") {
        // Bind new price and product settings by secret name. Never read a live ID.
        for (const m of text.matchAll(/["'](STRIPE_[A-Z_]*(?:PRICE|PRODUCT)_ID(?:_[A-Z_]+)?)["']/g)) {
          if (["STRIPE_PRICE_ID", "STRIPE_PRODUCT_ID"].includes(m[1])) continue;
          found.push({ source, field: "live_id_secret", identifier: `PROD_${m[1]}` });
        }
      }
    }
  }
  return found;
}

const TEMPLATE = /(?:STILL_QA_SANDBOX_)?ACCESS_(?:PROVIDER|APPLE)_PRODUCTS_JSON\s*[=:]\s*['"`]?(\[.*\])/;

/** Identifiers in ACCESS_PROVIDER_PRODUCTS_JSON / ACCESS_APPLE_PRODUCTS_JSON templates and examples. */
export function identifiersFromTemplates(files) {
  const found = [];
  for (const [path, text] of files) {
    for (const line of text.split("\n")) {
      const m = TEMPLATE.exec(line);
      if (!m) continue;
      let list;
      try {
        // The match may run past the array's end into closing quotes or a comma; trim back to "]".
        list = JSON.parse(m[1].slice(0, m[1].lastIndexOf("]") + 1));
      } catch {
        found.push({ source: path, field: "unreadable", identifier: line.trim().slice(0, 80) });
        continue;
      }
      for (const entry of Array.isArray(list) ? list : []) {
        // Stripe store identifiers are live price IDs, covered by the live-ID items (never committed).
        if (entry?.store !== "stripe" && typeof entry?.store_identifier === "string")
          found.push({ source: path, field: "store_identifier", identifier: entry.store_identifier });
        for (const field of ["entitlement_lookup_key", "benefit_product", "productId"])
          if (typeof entry?.[field] === "string") found.push({ source: path, field, identifier: entry[field] });
      }
    }
  }
  return found;
}

const isTestPath = (path) =>
  /(^|\/)(tests?|fixtures|__tests__)\//.test(path) || /\.test\.|_test\.|\.spec\./.test(path) || path.startsWith("docs/release/history/") || path.startsWith("docs/build/");

/** Tracked, non-test files that could hold a product-list template. */
export function templateFiles(root = ROOT) {
  const listed = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
  const files = [];
  for (const path of listed) {
    if (isTestPath(path) || !/\.(mjs|js|ts|json|sh|ya?ml|toml|md)$|(^|\/)\.env[^/]*$|\.env\.example$/.test(path)) continue;
    let text;
    try {
      text = readFileSync(join(root, path), "utf8");
    } catch {
      continue;
    }
    if (TEMPLATE.test(text)) files.push([path, text]);
  }
  return files;
}

/** Returns the found identifiers that the registry does not list. Empty means covered. */
export function checkCoverage(registry, found) {
  const known = new Set();
  for (const b of registry.benefits) for (const n of [b.id, b.server_access_product, b.granted_package]) if (n) known.add(norm(n));
  for (const item of registry.items) for (const n of namesOf(item)) known.add(n);
  return found.filter(({ field, identifier, provider }) => {
    if (field === "live_id_secret") {
      const kind = identifier.includes("_PRICE_ID") ? "price" : "product";
      return !registry.items.some((i) => i.provider === "stripe" && i.kind === kind && i.live_id_secret === identifier);
    }
    if (field === "productId" || field === "productID") provider = "apple";
    if (field === "store_identifier" || field === "entitlement_lookup_key" || field === "entitlementID") provider = "revenuecat";
    if (!provider) return !known.has(norm(identifier));
    const kind = field === "entitlement_lookup_key" || field === "entitlementID" ? "entitlement" : "product";
    return !registry.items.some((item) => item.provider === provider && item.kind === kind && namesOf(item).includes(norm(identifier)));
  });
}

export function main(argv = process.argv.slice(2), env = process.env, out = process.stdout) {
  const [command, ...args] = argv;
  const registry = loadRegistry();
  if (command === "check-plan") {
    const at = args.indexOf("--plan");
    if (at < 0 || !args[at + 1]) throw new Error("check-plan needs --plan <file>");
    const result = checkPlan(JSON.parse(readFileSync(args[at + 1], "utf8")), resolveRegistry(registry, env));
    out.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  }
  if (command === "coverage") {
    const found = [...identifiersFromSources((p) => readFileSync(join(ROOT, p), "utf8")), ...identifiersFromTemplates(templateFiles())];
    const missing = checkCoverage(registry, found);
    out.write(missing.length ? `Not in config/protected-purchases.json:\n${missing.map((m) => `- ${m.identifier} (${m.field} in ${m.source})`).join("\n")}\n` : `Registry covers all ${found.length} product references.\n`);
    return missing.length ? 1 : 0;
  }
  throw new Error("Usage: customer-protection.mjs check-plan --plan <file> | coverage");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  }
}
