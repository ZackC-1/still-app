// Called in-process by the protected QA operation. There is deliberately no CLI,
// ambient secret lookup, production mode, or endpoint override.
import { createHash } from "node:crypto";
import { STRIPE_API, serverStripeVersion } from "./purchase-gate.mjs";

const TERMS = [
  { term: "monthly", interval: "month", amount: 99, lookup: "still_pro_monthly" },
  { term: "yearly", interval: "year", amount: 599, lookup: "still_pro_yearly" },
];
const PRICE = /^price_[A-Za-z0-9]{1,200}$/;
const LIFETIME = 999;
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const field = (plan, suffix) => "QA_STAGE_STRIPE_" + plan.term.toUpperCase() + "_PRICE_" + suffix;

// Public identifiers only, in a fixed order. The two protected environments supply
// their own values independently. The digest is neither a credential nor an approval.
export function qaPricesSha256({ stripeAccountId, stripeProductId, lifetimePriceId, monthlyPriceId, yearlyPriceId }) {
  return hash(["still-qa-prices-v1", stripeAccountId, stripeProductId, lifetimePriceId, monthlyPriceId, yearlyPriceId]);
}

function check(condition, code) {
  if (!condition) throw new Error("qa-stripe-" + code);
}

function configuration(env, mainSha) {
  check(env?.GITHUB_ACTIONS === "true" && env.GITHUB_REF === "refs/heads/main" &&
    typeof mainSha === "string" && /^[a-f0-9]{40}$/.test(mainSha) && env.GITHUB_SHA === mainSha, "main-required");
  const get = key => env["QA_STAGE_STRIPE_" + key];
  const key = get("SECRET_API_KEY");
  check(typeof key === "string" && /^(?:rk|sk)_test_[A-Za-z0-9]{1,1024}$/.test(key), "test-key-required");
  const account = get("ACCOUNT_ID"), product = get("PRODUCT_ID"), lifetime = get("PRICE_ID");
  check(typeof account === "string" && /^acct_[A-Za-z0-9]{1,200}$/.test(account) &&
    typeof product === "string" && /^prod_[A-Za-z0-9]{1,200}$/.test(product) &&
    typeof lifetime === "string" && PRICE.test(lifetime), "pins-invalid");
  const version = serverStripeVersion();
  check(get("API_VERSION") === version, "api-version-mismatch");
  const amount = get("PRICE_AMOUNT_MINOR");
  check(amount === undefined || amount === "" || amount === String(LIFETIME), "lifetime-amount-mismatch");
  const previous = get("RETIRED_PRICE_IDS") ?? "";
  check(typeof previous === "string", "pins-invalid");
  const retired = previous ? previous.split(",").map(id => id.trim()) : [];
  check(retired.every(id => PRICE.test(id)) && new Set([lifetime, ...retired]).size === retired.length + 1, "pins-invalid");
  const pins = TERMS.map(plan => env[field(plan, "ID")] || null);
  if (TERMS.some((plan, i) => pins[i] || env[field(plan, "AMOUNT_MINOR")])) {
    check(TERMS.every((plan, i) => PRICE.test(pins[i]) && env[field(plan, "AMOUNT_MINOR")] === String(plan.amount)) &&
      new Set([lifetime, ...retired, ...pins]).size === retired.length + 3, "recurring-pins-invalid");
  }
  return { key, binding: { mainSha, version, account, product, lifetime, retired, pins } };
}

// The only write this module can issue is creation of one of the fixed test Prices.
function stripe(fetcher, key, binding) {
  const headers = { Authorization: "Bearer " + key, "Stripe-Version": binding.version };
  async function call(path, options) {
    let response;
    try {
      response = await fetcher(STRIPE_API + "/" + path, {
        redirect: "error", signal: AbortSignal.timeout(15_000), ...options,
      });
    } catch { throw new Error("qa-stripe-unreachable"); }
    check(response?.ok === true, "request-refused");
    try { return await response.json(); }
    catch { throw new Error("qa-stripe-response-invalid"); }
  }
  return {
    get: path => call(path, { method: "GET", headers }),
    create(plan, digest) {
      const body = new URLSearchParams({
        product: binding.product, currency: "usd", unit_amount: String(plan.amount), lookup_key: plan.lookup,
        "recurring[interval]": plan.interval, "metadata[still_qa_plan]": digest,
      }).toString();
      return call("prices", {
        method: "POST", body, headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded",
          "Idempotency-Key": "still-qa-" + hash([digest, body]) },
      });
    },
  };
}

function priceShape(price, binding) {
  check(price?.object === "price" && typeof price.id === "string" && PRICE.test(price.id) &&
    price.livemode === false && price.active === true && price.product === binding.product &&
    !binding.retired.includes(price.id) && price.billing_scheme === "per_unit" &&
    price.custom_unit_amount == null && price.transform_quantity == null && price.tiers_mode == null, "price-mismatch");
}

function exactAmount(price, amount) {
  return price.currency === "usd" && price.unit_amount === amount &&
    (price.unit_amount_decimal == null || price.unit_amount_decimal === String(amount));
}

function recurring(price, plan, binding) {
  priceShape(price, binding);
  check(price.id !== binding.lifetime && price.type === "recurring" &&
    (price.lookup_key == null || price.lookup_key === plan.lookup) && exactAmount(price, plan.amount) &&
    price.recurring?.interval === plan.interval && price.recurring.interval_count === 1 &&
    price.recurring.usage_type === "licensed" && price.recurring.trial_period_days == null &&
    price.recurring.meter == null, "recurring-price-mismatch");
}

async function inspect(api, binding) {
  const account = await api.get("account");
  // The Account resource normally omits livemode. The key and every Product and Price must be test-only.
  check(account?.object === "account" && account.id === binding.account && !account.deleted &&
    (account.livemode === undefined || account.livemode === false), "account-mismatch");
  const product = await api.get("products/" + binding.product);
  check(product?.object === "product" && product.id === binding.product && product.livemode === false &&
    product.active === true && !product.deleted, "product-mismatch");
  const lifetime = await api.get("prices/" + binding.lifetime);
  priceShape(lifetime, binding);
  check(lifetime.id === binding.lifetime && lifetime.type === "one_time" && lifetime.recurring == null, "lifetime-mismatch");
  check(exactAmount(lifetime, LIFETIME), "lifetime-amount-mismatch");

  async function list(query) {
    const page = await api.get("prices?" + query + "&limit=100");
    check(page?.object === "list" && page.has_more === false && Array.isArray(page.data), "list-incomplete");
    return page.data;
  }
  // Reuse a unique matching price even if it predates lookup keys. Never create a competing price
  // when the product contains an ambiguous or incompatible subscription.
  const rows = await list(new URLSearchParams({ product: binding.product, active: "true", type: "recurring" }));
  const found = TERMS.map(() => null);
  for (const row of rows) {
    const i = TERMS.findIndex(plan => plan.interval === row?.recurring?.interval);
    check(i !== -1 && !found[i] && !found.some(other => other?.id === row.id), "ambiguous-catalog");
    recurring(row, TERMS[i], binding);
    found[i] = row;
  }
  const query = new URLSearchParams(TERMS.map(plan => ["lookup_keys[]", plan.lookup]));
  const aliases = await list(query + "&active=true");
  check((await list(query + "&active=false")).length === 0, "inactive-lookup");
  const seen = new Set();
  for (const alias of aliases) {
    const i = TERMS.findIndex(plan => plan.lookup === alias?.lookup_key);
    check(i !== -1 && !seen.has(i) && found[i]?.id === alias.id && found[i].lookup_key === alias.lookup_key, "lookup-conflict");
    recurring(alias, TERMS[i], binding);
    seen.add(i);
  }
  found.forEach((row, i) => {
    check(!row?.lookup_key || seen.has(i), "lookup-conflict");
    check(!binding.pins[i] || row?.id === binding.pins[i], "staged-price-mismatch");
  });
  return found;
}

function proposal(binding, rows, approved) {
  // An interrupted or repeated apply can replay only this digest's exact, tagged creations.
  const before = rows.map((row, i) => {
    if (!row || (approved && row.lookup_key === TERMS[i].lookup && row.metadata?.still_qa_plan === approved)) return null;
    return [row.id, row.lookup_key ?? null];
  });
  // The optional staged recurring pins are checked against the readback itself. Filling
  // those same fields from a successful apply must not invalidate an otherwise identical retry.
  const { mainSha, version, account, product, lifetime, retired } = binding;
  const digest = hash(["qa-test-prices-v1", mainSha, version, account, product, lifetime, retired, LIFETIME, TERMS, before]);
  const actions = TERMS.map((plan, i) => (before[i] ? "reuse-" : "create-") + plan.term);
  return { digest, actions };
}

/** mainSha must be the current protected branch head resolved by the workflow caller. */
export async function runQaStripePrices({ env, mode, digest, mainSha, fetcher = fetch }) {
  check(mode === "plan" || mode === "apply", "mode-invalid");
  if (mode === "apply") check(typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest), "approval-required");
  const { key, binding } = configuration(env, mainSha);
  const api = stripe(fetcher, key, binding);
  let rows = await inspect(api, binding);
  const report = proposal(binding, rows, mode === "apply" ? digest : undefined);
  if (mode === "plan") return report;
  check(digest === report.digest, "plan-stale");
  for (const [i, plan] of TERMS.entries()) {
    if (rows[i]) continue;
    const created = await api.create(plan, digest);
    recurring(created, plan, binding);
    check(created.lookup_key === plan.lookup && created.metadata?.still_qa_plan === digest &&
      !rows.some(row => row?.id === created.id), "creation-mismatch");
    const next = await inspect(api, binding);
    check(next[i]?.id === created.id && rows.every((row, j) => !row || next[j]?.id === row.id) &&
      proposal(binding, next, digest).digest === digest, "readback-mismatch");
    rows = next;
  }
  const staged = { QA_STAGE_STRIPE_PRICE_AMOUNT_MINOR: String(LIFETIME) };
  TERMS.forEach((plan, i) => {
    staged[field(plan, "ID")] = rows[i].id;
    staged[field(plan, "AMOUNT_MINOR")] = String(plan.amount);
  });
  // Never put staged identifiers or amounts into the serializable report.
  return Object.defineProperty({ ...report, verified: true }, "staged", { value: Object.freeze(staged) });
}
