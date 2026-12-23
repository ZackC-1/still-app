// RevenueCat tracks subscription receipts. Verified Stripe periods remain the
// authority for access. Never attach these QA products to an entitlement or package.
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { EXPECTED } from "./chrome-release.mjs";
import { loadRegistry } from "./customer-protection.mjs";
import { protectCatalog, revenueCatApi } from "./payments-catalog.mjs";
import { qaPricesSha256 } from "./qa-stripe-prices.mjs";

const APP = "Still Payments QA";
const OPERATION = "revenuecat-qa";
const TERMS = ["monthly", "yearly"];
const SHA = /^[a-f0-9]{64}$/;
const ID = /^[a-zA-Z0-9_-]{1,255}$/;
const PIN_FORMATS = {
  projectId: /^proj[a-zA-Z0-9_-]{1,240}$/, appId: /^app[a-zA-Z0-9_-]{1,240}$/,
  lifetimeProductId: /^prod[a-zA-Z0-9_-]{1,240}$/, stripeAccountId: /^acct_[a-zA-Z0-9]{1,200}$/,
  stripeProductId: /^prod_[a-zA-Z0-9]{1,200}$/, lifetimePriceId: /^price_[a-zA-Z0-9]{1,200}$/,
  monthlyPriceId: /^price_[a-zA-Z0-9]{1,200}$/, yearlyPriceId: /^price_[a-zA-Z0-9]{1,200}$/,
};

class Refusal extends Error {}
function check(condition, code) {
  if (!condition) throw new Refusal("qa-revenuecat-" + code);
}

function readPins(env) {
  check(env.GITHUB_ACTIONS === "true" && env.RUNNER_ENVIRONMENT === "github-hosted" &&
    env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.GITHUB_REF === EXPECTED.ref &&
    env.GITHUB_REPOSITORY === EXPECTED.repository && env.GITHUB_REPOSITORY_ID === EXPECTED.repositoryId &&
    env.GITHUB_WORKFLOW_REF === EXPECTED.repository + "/.github/workflows/payments-catalog.yml@" + EXPECTED.ref &&
    /^[a-f0-9]{40}$/.test(env.GITHUB_SHA) && env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA, "workflow-invalid");
  check(env.CATALOG_OPERATION === OPERATION && env.GH_TOKEN && env.REVENUECAT_CATALOG_KEY &&
    ((env.CATALOG_MODE === "plan" && env.CATALOG_PLAN_SHA256 === "") ||
      (env.CATALOG_MODE === "apply" && SHA.test(env.CATALOG_PLAN_SHA256))), "input-invalid");
  let pins;
  try { pins = JSON.parse(env.QA_REVENUECAT_CATALOG_PINS); }
  catch { throw new Refusal("qa-revenuecat-pins-invalid"); }
  check(pins && Object.keys(pins).length === Object.keys(PIN_FORMATS).length &&
    Object.entries(PIN_FORMATS).every(([key, pattern]) => typeof pins[key] === "string" && pattern.test(pins[key])) &&
    new Set(Object.values(pins)).size === Object.keys(pins).length &&
    (!env.REVENUECAT_PROJECT_ID || env.REVENUECAT_PROJECT_ID === pins.projectId), "pins-invalid");
  check(qaPricesSha256(pins) === env.QA_STRIPE_PRICES_SHA256, "test-prices-mismatch");
  return pins;
}

async function requireMain(env, fetcher) {
  const response = await fetcher("https://api.github.com/repos/" + EXPECTED.repository + "/git/ref/heads/main", {
    method: "GET", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { Authorization: "Bearer " + env.GH_TOKEN, Accept: "application/vnd.github+json" },
  });
  const tip = response.ok && await response.json();
  check(tip?.ref === EXPECTED.ref && tip.object?.type === "commit" && tip.object.sha === env.GITHUB_SHA, "main-moved");
}

function validSubscription(product, pins, term) {
  return product?.state === "active" && product.type === "subscription" && product.app_id === pins.appId &&
    product.store_identifier === pins[term + "PriceId"] && typeof product.id === "string" && ID.test(product.id);
}

async function inspect(list, pins, root) {
  const projects = await list("/v2/projects");
  const apps = await list(root + "/apps");
  const products = await list(root + "/products");
  for (const rows of [projects, apps, products]) {
    check(rows.every(row => typeof row?.id === "string" && ID.test(row.id)) &&
      new Set(rows.map(row => row.id)).size === rows.length, "catalog-ambiguous");
  }
  check(projects.some(project => project.id === pins.projectId && project.name === "Still App"), "project-mismatch");
  const app = apps.find(row => row.id === pins.appId);
  check(app?.type === "stripe" && app.name === APP && apps.filter(row => row.name === APP).length === 1 &&
    (!app.project_id || app.project_id === pins.projectId), "app-mismatch");
  const allowed = [pins.lifetimePriceId, pins.monthlyPriceId, pins.yearlyPriceId];
  const seen = new Set();
  for (const product of products) {
    check(typeof product.app_id === "string" && typeof product.store_identifier === "string", "product-invalid");
    check(product.store_identifier !== pins.stripeProductId, "product-level-binding");
    if (product.app_id !== pins.appId) {
      check(!allowed.includes(product.store_identifier), "foreign-price");
      continue;
    }
    check(allowed.includes(product.store_identifier) && !seen.has(product.store_identifier) &&
      (!product.project_id || product.project_id === pins.projectId), "unexpected-binding");
    seen.add(product.store_identifier);
  }
  const lifetime = products.find(row => row.id === pins.lifetimeProductId);
  check(lifetime?.state === "active" && lifetime.app_id === pins.appId && lifetime.store_identifier === pins.lifetimePriceId &&
    ["one_time", "non_consumable"].includes(lifetime.type), "lifetime-mismatch");
  const ids = TERMS.map(term => {
    const product = products.find(row => row.store_identifier === pins[term + "PriceId"]);
    check(!product || validSubscription(product, pins, term), "subscription-mismatch");
    return product?.id ?? null;
  });
  return { ids, products: new Set(products.map(row => row.id)) };
}

export async function runQaRevenueCat({ env, fetcher = fetch, registry = loadRegistry() }) {
  const pins = readPins(env);
  // These are the registry's logical product slots. No production secret is resolved.
  protectCatalog(registry, TERMS.map(term => ({
    action: "add_product", provider: "revenuecat", kind: "product", store: "stripe",
    term: "subscription", benefit: "still_pro_v3", identifier: "still_pro_" + term + "_stripe_price_in_revenuecat",
    secret: "PROD_STRIPE_" + term.toUpperCase() + "_PRICE_ID",
  })));
  await requireMain(env, fetcher);
  const { list, call } = revenueCatApi({ env, fetcher });
  const root = "/v2/projects/" + pins.projectId;
  let state = await inspect(list, pins, root);
  const actions = TERMS.map((term, i) => (state.ids[i] ? "reuse-" : "create-") + term);
  const digest = createHash("sha256").update(JSON.stringify([
    OPERATION, env.GITHUB_SHA, pins.projectId, pins.appId, pins.lifetimeProductId,
    env.QA_STRIPE_PRICES_SHA256, state.ids, actions,
  ])).digest("hex");
  const report = { operation: OPERATION, digest, actions };
  if (env.CATALOG_MODE === "plan") return report;
  check(env.CATALOG_PLAN_SHA256 === digest, "plan-stale");
  for (const [i, term] of TERMS.entries()) {
    if (state.ids[i]) continue;
    await requireMain(env, fetcher);
    const created = await call(root + "/products", {
      app_id: pins.appId, store_identifier: pins[term + "PriceId"], type: "subscription",
      display_name: "Still Pro QA " + term,
    });
    check(validSubscription(created, pins, term) && !state.products.has(created.id), "creation-mismatch");
    // A partial or ambiguous write stops here. Read a fresh plan before resuming.
    const after = await inspect(list, pins, root);
    check(after.ids[i] === created.id && after.ids[1 - i] === state.ids[1 - i], "readback-mismatch");
    state = after;
  }
  return { ...report, verified: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await runQaRevenueCat({ env: process.env })));
  } catch (error) {
    console.error(error instanceof Refusal ? error.message : "qa-revenuecat-refused");
    process.exitCode = 1;
  }
}
