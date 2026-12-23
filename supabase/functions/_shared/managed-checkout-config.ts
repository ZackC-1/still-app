import { ManagedCheckout, MAX_PRICE_AMOUNT_MINOR, STRIPE_API_VERSION, type ManagedCheckoutConfig } from "./managed-checkout.ts";
import { checkAccessProductMappings, checkRetiredStripePriceIds, checkStripeMappings } from "./revenuecat-access.ts";
import type { CheckoutEnvironment } from "./purchase-operation-store.ts";

export const RECURRING_PRICE_INPUTS = ["STRIPE_MONTHLY_PRICE_ID", "STRIPE_MONTHLY_PRICE_AMOUNT_MINOR",
  "STRIPE_YEARLY_PRICE_ID", "STRIPE_YEARLY_PRICE_AMOUNT_MINOR"] as const;
function recurringPrices(get: (suffix: string) => string) {
  if (!RECURRING_PRICE_INPUTS.some(name => get(name))) return undefined;
  const price = (term: "MONTHLY" | "YEARLY") => Object.freeze({ priceId: get(`STRIPE_${term}_PRICE_ID`),
    amountMinor: parsePriceAmountMinor(get(`STRIPE_${term}_PRICE_AMOUNT_MINOR`)) ?? 0, currency: "usd" as const });
  return Object.freeze({ monthly: price("MONTHLY"), yearly: price("YEARLY") });
}

function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }

/** STRIPE_PRICE_AMOUNT_MINOR: the active Price's unit amount in minor units (cents), digits only. */
export function parsePriceAmountMinor(text: string): number | null {
  if (typeof text !== "string" || !/^[1-9][0-9]{0,8}$/.test(text)) return null;
  const amount = Number(text);
  return Number.isSafeInteger(amount) && amount <= MAX_PRICE_AMOUNT_MINOR ? amount : null;
}

/** Why a checkout configuration is refused: a fixed code naming the setting and the rule, never a
 * value. Logged once per composition so a misconfiguration is visible instead of a silent "off". */
export function managedCheckoutConfigIssue(get: (suffix: string) => string): string | null {
  try {
    const origin = new URL(get("WEB_RETURN_ORIGIN"));
    if (origin.protocol !== "https:" || origin.username || origin.password || origin.port || origin.pathname !== "/" || origin.search || origin.hash ||
      origin.origin !== get("WEB_RETURN_ORIGIN")) return "WEB_RETURN_ORIGIN:invalid";
    const paths: unknown = JSON.parse(get("WEB_RETURN_PATHS_JSON"));
    if (!object(paths) || Object.keys(paths).length !== 2 || !Object.hasOwn(paths,"success") || !Object.hasOwn(paths,"cancel")) return "WEB_RETURN_PATHS_JSON:shape";
    for (const path of [paths.success,paths.cancel]) {
      if (typeof path !== "string" || path.length > 512 || !/^\/[A-Za-z0-9/_-]*$/.test(path) || path.includes("//") ||
        new URL(path,origin).pathname !== path) return "WEB_RETURN_PATHS_JSON:path";
    }
    if (paths.success === paths.cancel) return "WEB_RETURN_PATHS_JSON:same_paths";
  } catch { return "WEB_RETURN:unreadable"; }
  if (get("STRIPE_API_VERSION") !== STRIPE_API_VERSION) return "STRIPE_API_VERSION:not_pinned_version";
  if (parsePriceAmountMinor(get("STRIPE_PRICE_AMOUNT_MINOR")) === null) return "STRIPE_PRICE_AMOUNT_MINOR:missing_or_invalid";
  const retired = checkRetiredStripePriceIds(get("STRIPE_RETIRED_PRICE_IDS"), get("STRIPE_PRICE_ID"));
  if (retired.error !== undefined) return `STRIPE_RETIRED_PRICE_IDS:${retired.error}`;
  const prices = recurringPrices(get);
  if (prices && (prices.monthly.priceId === prices.yearly.priceId || [prices.monthly, prices.yearly].some(p =>
    !/^price_[A-Za-z0-9]{1,200}$/.test(p.priceId) || !p.amountMinor || p.priceId === get("STRIPE_PRICE_ID") ||
    retired.ids.includes(p.priceId)))) return "STRIPE_RECURRING_PRICES:invalid";
  const products = checkAccessProductMappings(get("ACCESS_PROVIDER_PRODUCTS_JSON"));
  if (products.error !== undefined) return `ACCESS_PROVIDER_PRODUCTS_JSON:${products.error}`;
  const bound = checkStripeMappings(products.mappings, get("STRIPE_PRICE_ID"), retired.ids);
  if (bound.error !== undefined) return `ACCESS_PROVIDER_PRODUCTS_JSON:${bound.error}`;
  if (!products.mappings.some(mapping => mapping.store === "stripe" && mapping.store_identifier === get("STRIPE_PRICE_ID"))) {
    return "ACCESS_PROVIDER_PRODUCTS_JSON:active_price_has_no_mapping";
  }
  if (!/^[A-Za-z0-9_-]{1,96}$/.test(get("REVENUECAT_PROJECT_ID"))) return "REVENUECAT_PROJECT_ID:invalid";
  if (!/^[!-~]{1,1024}$/.test(get("REVENUECAT_ACCESS_SECRET_API_KEY"))) return "REVENUECAT_ACCESS_SECRET_API_KEY:invalid";
  return null;
}

/** Parse a server-selected secret namespace. No HTTP input chooses these bindings. A refusal is logged
 * with its specific reason (setting and rule, never a value) and returns null: checkout stays off. */
export function readManagedCheckoutBindings(get: (suffix: string) => string, environment: CheckoutEnvironment,
  log: (reason: string) => void = reason => console.error("checkout configuration refused; checkout stays off until it is fixed", { environment, reason })) {
  const issue = managedCheckoutConfigIssue(get);
  if (issue) { log(issue); return null; }
  try {
    const origin = new URL(get("WEB_RETURN_ORIGIN"));
    const paths = JSON.parse(get("WEB_RETURN_PATHS_JSON")) as { success: string; cancel: string };
    const retiredPriceIds = checkRetiredStripePriceIds(get("STRIPE_RETIRED_PRICE_IDS"), get("STRIPE_PRICE_ID")).ids!;
    const mappings = checkAccessProductMappings(get("ACCESS_PROVIDER_PRODUCTS_JSON")).mappings!;
    const billing: ManagedCheckoutConfig = Object.freeze({ environment, recurringPrices: recurringPrices(get), stripeSecretKey: get("STRIPE_SECRET_API_KEY"), stripeAccountId: get("STRIPE_ACCOUNT_ID"),
      priceId: get("STRIPE_PRICE_ID"), priceAmountMinor: parsePriceAmountMinor(get("STRIPE_PRICE_AMOUNT_MINOR"))!, retiredPriceIds,
      productId: get("STRIPE_PRODUCT_ID"), revenueCatStripePublicKey: get("REVENUECAT_STRIPE_PUBLIC_API_KEY"),
      successUrl: origin.origin + paths.success, cancelUrl: origin.origin + paths.cancel });
    // Constructor is pure; validates the existing pinned managed contract, no provider requests.
    new ManagedCheckout(billing);
    return { billing, project: get("REVENUECAT_PROJECT_ID"), revenueCatSecret: get("REVENUECAT_ACCESS_SECRET_API_KEY"), mappings };
  } catch { log("STRIPE_BINDINGS:invalid"); return null; }
}
