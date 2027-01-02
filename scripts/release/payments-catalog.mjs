#!/usr/bin/env node
// The dispatcher chooses a provider, never a URL, amount, destination or list of mutations.
// Only the two approved plans can be added. The digest binds the reviewed delta to main.
import { APPLE_BACKUP_ID } from "./apple-store.mjs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkPlan, loadRegistry, validateRegistry } from "./customer-protection.mjs";

const PLANS = [
  { name: "monthly", interval: "month", amount: 99, package: "$rc_monthly" },
  { name: "yearly", interval: "year", amount: 599, package: "$rc_annual" },
].map((p) => ({
  ...p, sku: "still_pro_" + p.name, price: "still_pro_" + p.name + "_stripe_price",
  secret: "PROD_STRIPE_" + p.name.toUpperCase() + "_PRICE_ID",
}));
const PRO = "still_pro_v3";
const ENTITLEMENT = "still_pro_subscription";
const PRICE = /^price_[a-zA-Z0-9]+$/;
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

class CatalogError extends Error {}
function requireThat(condition, message = "customer-protection") {
  if (!condition) throw new CatalogError(message);
}

function unique(items, key, value, required = true) {
  const matches = items.filter((i) => i?.[key] === value);
  requireThat(matches.length <= 1 && (!required || matches.length === 1), "catalog-missing-or-ambiguous");
  return matches[0];
}

function id(item) {
  requireThat(typeof item?.id === "string" && /^[a-zA-Z0-9_-]{1,255}$/.test(item.id), "invalid-provider-reference");
  return item.id;
}

// Reject redirects and never include a provider response, URL, header or body in an error.
async function request(fetcher, url, headers, body) {
  try {
    const response = await fetcher(url, {
      method: body ? "POST" : "GET", headers, body, redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    requireThat(response.ok, "catalog-provider-http-" + response.status);
    return await response.json();
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    throw new CatalogError("catalog-provider-unreadable");
  }
}

function stripeApi({ env, fetcher, stripeVersion }) {
  requireThat(/^rk_live_/.test(env.STRIPE_CATALOG_KEY) && stripeVersion, "stripe-catalog-config");
  const headers = { Authorization: "Bearer " + env.STRIPE_CATALOG_KEY, "Stripe-Version": stripeVersion };
  return (path, data) => request(fetcher, "https://api.stripe.com/v1/" + path,
    data ? { ...headers, "Content-Type": "application/x-www-form-urlencoded", "Idempotency-Key": "still-" + hash(data) } : headers,
    data && new URLSearchParams(data).toString());
}

function checkPrice(price, plan, product) {
  requireThat(price?.object === "price" && PRICE.test(price.id) && price.active === true && price.livemode === true &&
    price.type === "recurring" && price.lookup_key === plan.sku && price.product === product && price.currency === "usd" &&
    price.unit_amount === plan.amount && price.billing_scheme === "per_unit" && !price.transform_quantity &&
    price.recurring?.interval === plan.interval && price.recurring.interval_count === 1 &&
    price.recurring.usage_type === "licensed" && !price.recurring.trial_period_days, "stripe-subscription-mismatch");
}

async function inspectPrices(options) {
  const { env } = options;
  const stripe = stripeApi(options);
  const product = env.STRIPE_LIVE_PRODUCT_ID ?? env.PROD_STRIPE_PRODUCT_ID;
  const current = env.STRIPE_LIVE_PRICE_ID ?? env.PROD_STRIPE_PRICE_ID;
  const retired = (env.STRIPE_RETIRED_PRICE_IDS ?? env.PROD_STRIPE_RETIRED_PRICE_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  requireThat(/^prod_[a-zA-Z0-9]+$/.test(product) && PRICE.test(current) && retired.every((s) => PRICE.test(s)), "stripe-catalog-config");
  const query = new URLSearchParams(PLANS.map((p) => ["lookup_keys[]", p.sku]));
  const prices = {};
  for (const active of [true, false]) {
    const page = await stripe("prices?" + query + "&active=" + active);
    requireThat(page?.has_more === false && Array.isArray(page.data), "stripe-list-incomplete");
    for (const price of page.data) {
      const plan = unique(PLANS, "sku", price.lookup_key);
      requireThat(active && !prices[plan.name] && ![current, ...retired, ...Object.values(prices)].includes(price.id));
      checkPrice(price, plan, product);
      prices[plan.name] = price.id;
    }
  }
  return { product, current, retired, prices };
}

// Read-only contract used by purchase-gate when the deployment values are unavailable.
export async function readSubscriptionPrices(options) {
  const { prices } = await inspectPrices(options);
  requireThat(PLANS.every((p) => prices[p.name]), "stripe-subscription-missing");
  return prices;
}

export function revenueCatApi({ env, fetcher }) {
  requireThat(env.REVENUECAT_CATALOG_KEY, "revenuecat-catalog-config");
  const headers = { Authorization: "Bearer " + env.REVENUECAT_CATALOG_KEY, "Content-Type": "application/json" };
  const call = (path, data) => request(fetcher, "https://api.revenuecat.com" + path, headers, data && JSON.stringify(data));
  async function list(path) {
    const items = [];
    let next = path + "?limit=100";
    for (let i = 0; next; i += 1) {
      requireThat(i < 20 && typeof next === "string" && next.startsWith(path + "?"), "revenuecat-pagination-invalid");
      const page = await call(next);
      requireThat(Array.isArray(page?.items) && (page.next_page === null || typeof page.next_page === "string"), "revenuecat-list-incomplete");
      items.push(...page.items);
      next = page.next_page;
    }
    return items;
  }
  return { call, list };
}

async function inspectRevenueCat(options, stripe) {
  const { list } = revenueCatApi(options);
  const projects = await list("/v2/projects");
  const wanted = options.env.REVENUECAT_PROJECT_ID;
  const project = wanted ? unique(projects, "id", wanted) : projects.length === 1 && projects[0];
  const root = "/v2/projects/" + id(project);
  const products = await list(root + "/products");
  const entitlements = await list(root + "/entitlements");
  const offering = unique(await list(root + "/offerings"), "lookup_key", PRO);
  const packagesPath = root + "/offerings/" + id(offering) + "/packages";
  const packages = await list(packagesPath);
  const existingIds = new Set();
  for (const resource of [...products, ...entitlements, ...packages]) {
    requireThat(!existingIds.has(id(resource)), "duplicate-catalog-reference");
    existingIds.add(resource.id);
  }
  const linked = async (entitlement) => {
    requireThat(entitlement.state === "active");
    return list(root + "/entitlements/" + id(entitlement) + "/products");
  };
  const packaged = async (pkg) => (await list(root + "/packages/" + id(pkg) + "/products")).map((link) => {
    requireThat(link?.eligibility_criteria === "all" && link.product);
    return link.product;
  });

  // Older Stripe catalogs can use a product-level mapping. Only a verified price-level
  // integration can safely put recurring prices under the active Stripe product.
  requireThat(!products.some((p) => p.store_identifier === stripe.product));
  const app = unique(products, "store_identifier", PRO);
  const web = unique(products, "store_identifier", stripe.current);
  const apps = await list(root + "/apps");
  requireThat(unique(apps, "id", app.app_id).type === "app_store" && unique(apps, "id", web.app_id).type === "stripe");
  const lifetime = await linked(unique(entitlements, "lookup_key", PRO));
  const legacy = await linked(unique(entitlements, "lookup_key", "still_sync"));
  const lifetimePackage = await packaged(unique(packages, "lookup_key", "$rc_lifetime"));
  for (const [group, required] of [[legacy, ["still_sync", "still_sync_web"]], [lifetime, [PRO, stripe.current, ...stripe.retired]],
    [lifetimePackage, [PRO, stripe.current]]]) {
    for (const sku of required) {
      const entry = unique(group, "store_identifier", sku);
      const original = unique(products, "store_identifier", sku);
      requireThat(id(entry) === id(original) && original.state === "active" && ["one_time", "non_consumable"].includes(original.type));
    }
    requireThat(group.every((p) => p.type !== "subscription" && p.store_identifier !== APPLE_BACKUP_ID &&
      p.store_identifier !== stripe.product && !Object.values(stripe.prices).includes(p.store_identifier) &&
      !PLANS.some((plan) => plan.sku === p.store_identifier)));
  }
  const entitlement = unique(entitlements, "lookup_key", ENTITLEMENT, false);
  const attached = entitlement ? await linked(entitlement) : [];
  const plans = [];
  for (const plan of PLANS) {
    const pkg = unique(packages, "lookup_key", plan.package, false);
    const links = pkg ? await packaged(pkg) : [];
    const targets = [
      { label: plan.sku, app_id: app.app_id, store_identifier: plan.sku },
      { label: plan.price + "_in_revenuecat", app_id: web.app_id, store_identifier: stripe.prices[plan.name] },
    ];
    for (const target of targets) {
      const existing = target.store_identifier && unique(products, "store_identifier", target.store_identifier, false);
      if (existing) {
        checkSubscription(existing, target);
        target.id = id(existing);
      }
    }
    requireThat(links.every((p) => targets.some((t) => t.id === id(p))));
    plans.push({ plan, pkg, links, targets });
  }
  requireThat(attached.every((p) => plans.some(({ targets }) => targets.some((t) => t.id === id(p)))));
  return { root, packagesPath, entitlement, attached, plans, existingIds };
}

function checkSubscription(product, target) {
  requireThat(product?.state === "active" && product.type === "subscription" &&
    product.app_id === target.app_id && product.store_identifier === target.store_identifier, "revenuecat-subscription-mismatch");
}

// Every creatable object must already have the exact provider, kind, benefit and term.
// checkPlan also enforces the shared ban on removal, remapping and revocation.
export function protectCatalog(registry, actions) {
  requireThat(!validateRegistry(registry).length && checkPlan({ actions }, registry).ok);
  for (const action of actions) {
    requireThat(["add_price", "add_product", "attach_to_offering", "add_to_access_mapping"].includes(action.action));
    const item = registry.items.find((i) => i.provider === action.provider && i.kind === action.kind &&
      (i.identifier ?? i.logical_name) === action.identifier);
    requireThat(item?.term === "subscription" && item.benefit === PRO &&
      item.live_id_secret === action.secret && (!action.store || item.stores?.includes(action.store)));
  }
}

function catalogActions() {
  const item = (provider, kind, identifier, secret, store) => ({
    action: kind === "price" ? "add_price" : "add_product", provider, kind, identifier, secret, store, term: "subscription", benefit: PRO,
  });
  return [item("revenuecat", "entitlement", ENTITLEMENT), ...PLANS.flatMap((p) => [
    item("stripe", "price", p.price, p.secret),
    item("revenuecat", "product", p.sku, undefined, "app_store"),
    item("revenuecat", "product", p.price + "_in_revenuecat", p.secret, "stripe"),
    item("revenuecat", "package", p.package),
  ])];
}

function stripeSteps(options, stripe) {
  const steps = [];
  for (const plan of PLANS) {
    if (stripe.prices[plan.name]) continue;
    const data = {
      product: stripe.product, currency: "usd", unit_amount: String(plan.amount),
      "recurring[interval]": plan.interval, lookup_key: plan.sku,
    };
    steps.push({ label: "create " + plan.price, execute: async () => {
      const created = await stripeApi(options)("prices", data);
      checkPrice(created, plan, stripe.product);
    } });
  }
  return steps;
}

function revenueCatSteps(options, state) {
  const { call } = revenueCatApi(options);
  const steps = [];
  const add = (label, execute) => steps.push({ label, execute });
  // Never use a create response as the target of a later attachment if it names an
  // existing resource, even when its returned lookup key matches our request.
  function newId(resource) {
    requireThat(!state.existingIds.has(id(resource)), "duplicate-catalog-reference");
    state.existingIds.add(resource.id);
    return resource.id;
  }
  let entitlement = state.entitlement;
  if (!entitlement) add("create " + ENTITLEMENT, async () => {
    entitlement = await call(state.root + "/entitlements", { lookup_key: ENTITLEMENT, display_name: "Still Pro subscription" });
    requireThat(entitlement.lookup_key === ENTITLEMENT && entitlement.state === "active" && newId(entitlement));
  });
  for (const { plan, targets, links, pkg } of state.plans) {
    const display_name = "Still Pro " + plan.name;
    for (const target of targets) {
      if (target.id) continue;
      add("create " + target.label, async () => {
        const created = await call(state.root + "/products", {
          store_identifier: target.store_identifier, app_id: target.app_id, type: "subscription", display_name,
        });
        checkSubscription(created, target);
        target.id = newId(created);
      });
    }
    const missing = targets.filter((t) => !state.attached.some((p) => id(p) === t.id));
    if (missing.length) add("attach " + plan.name + " to " + ENTITLEMENT, () =>
      call(state.root + "/entitlements/" + id(entitlement) + "/actions/attach_products", { product_ids: missing.map(id) }));
    let pack = pkg;
    if (!pack) add("create " + plan.package, async () => {
      pack = await call(state.packagesPath, { lookup_key: plan.package, display_name });
      requireThat(pack.lookup_key === plan.package && newId(pack));
    });
    const unpackaged = targets.filter((t) => !links.some((p) => id(p) === t.id));
    if (unpackaged.length) add("attach " + plan.name + " to " + plan.package, () =>
      call(state.root + "/packages/" + id(pack) + "/actions/attach_products", {
        products: unpackaged.map((p) => ({ product_id: id(p), eligibility_criteria: "all" })),
      }));
  }
  return steps;
}

async function inspect(options) {
  const stripe = await inspectPrices(options);
  const rc = await inspectRevenueCat(options, stripe);
  const steps = options.operation === "stripe" ? stripeSteps(options, stripe) : revenueCatSteps(options, rc);
  const actions = steps.map((s) => s.label);
  const ready = options.operation === "stripe" || PLANS.every((p) => stripe.prices[p.name]);
  // Hash only the stable inputs used by the writes. No provider values go to the log.
  const targets = rc.plans.map(({ targets, pkg, links }) => [targets, pkg?.id, links.map(id).sort()]);
  const digest = ready ? hash([options.env.GITHUB_SHA, options.operation, PLANS, stripe.product, stripe.current, stripe.retired,
    rc.packagesPath, rc.entitlement?.id, rc.attached.map(id).sort(), targets, actions]) : null;
  return { steps, report: { operation: options.operation, actions, digest, ready } };
}

export async function runCatalog(options) {
  const { env, registry, mode, operation, digest } = options;
  requireThat(["plan", "apply"].includes(mode) && ["stripe", "revenuecat"].includes(operation), "catalog-input-invalid");
  requireThat(env.GITHUB_ACTIONS === "true" && env.GITHUB_REF === "refs/heads/main" && /^[a-f0-9]{40}$/.test(env.GITHUB_SHA), "main-required");
  protectCatalog(registry, catalogActions());
  const { report, steps } = await inspect(options);
  if (mode === "plan") return report;
  requireThat(report.ready && digest && digest === report.digest, "catalog-plan-stale-or-missing");
  for (const step of steps) await step.execute();
  const after = await inspect(options);
  requireThat(after.report.ready && !after.steps.length, "catalog-readback-failed");
  return { ...report, verified: true };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { serverStripeVersion } = await import("./purchase-gate.mjs");
    const env = process.env;
    const report = await runCatalog({
      env, registry: loadRegistry(), fetcher: fetch, stripeVersion: serverStripeVersion(),
      operation: env.CATALOG_OPERATION, mode: env.CATALOG_MODE, digest: env.CATALOG_PLAN_SHA256,
    });
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error instanceof CatalogError ? error.message : "catalog-check-failed");
    process.exitCode = 1;
  }
}
