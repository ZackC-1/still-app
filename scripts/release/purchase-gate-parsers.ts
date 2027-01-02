// Dry-run the production server's own configuration parsers on proposed purchase values, for
// scripts/release/purchase-gate.mjs. Deno, because the parsers are the Edge Function sources:
//
//   deno run --config supabase/functions/deno.json --frozen --no-prompt --quiet \
//     scripts/release/purchase-gate-parsers.ts < proposed.json
//
// Input on stdin: one JSON object whose string values use the function secret names
// (ACCESS_PROVIDER_PRODUCTS_JSON, ACCESS_APPLE_PRODUCTS_JSON, STRIPE_PRICE_ID, STRIPE_PRODUCT_ID,
// STRIPE_PRICE_AMOUNT_MINOR, STRIPE_RETIRED_PRICE_IDS and optionally WEB_RETURN_ORIGIN,
// WEB_RETURN_PATHS_JSON, STRIPE_API_VERSION, REVENUECAT_PROJECT_ID, STRIPE_ACCOUNT_ID). Credentials
// are never an input: the checkout binding check fills the key slots with placeholders that only
// satisfy their shape, so it proves the product, price, amount and mapping values the server would
// accept, never a key. Output on stdout: {"checks":[{name,pass,reason?}]}. A refusal carries the
// server's own fixed reason code (setting, entry position and rule, the same text the server logs),
// never a value. No network, file or environment permission is needed beyond what the module graph
// itself asks for.
import { parseAppleProducts } from "../../supabase/functions/_shared/apple-access.ts";
import { readManagedCheckoutBindings } from "../../supabase/functions/_shared/managed-checkout-config.ts";
import { STRIPE_API_VERSION } from "../../supabase/functions/_shared/managed-checkout.ts";
import { checkAccessProductMappings, readAccessProductMappings } from "../../supabase/functions/_shared/revenuecat-access.ts";

export interface ParserCheck {
  readonly name: string;
  readonly pass: boolean;
  readonly reason?: string;
}

// Built at run time so no key-shaped literal sits in the repository (push protection).
const PLACEHOLDER_KEY = ["rk", "live", "PurchaseGatePlaceholder0"].join("_");
const PLACEHOLDERS: Readonly<Record<string, string>> = Object.freeze({
  STRIPE_SECRET_API_KEY: PLACEHOLDER_KEY,
  STRIPE_ACCOUNT_ID: "acct_PurchaseGatePlaceholder",
  REVENUECAT_STRIPE_PUBLIC_API_KEY: "purchasegateplaceholder",
  REVENUECAT_ACCESS_SECRET_API_KEY: "purchase-gate-placeholder",
  REVENUECAT_PROJECT_ID: "purchasegateplaceholder",
  WEB_RETURN_ORIGIN: "https://stillapp.fit",
  WEB_RETURN_PATHS_JSON: JSON.stringify({ success: "/pro/success", cancel: "/pro/cancel" }),
});
const CREDENTIALS = ["STRIPE_SECRET_API_KEY", "REVENUECAT_STRIPE_PUBLIC_API_KEY", "REVENUECAT_ACCESS_SECRET_API_KEY"];

/** Run one parser. `refuse` records the reason the server would log; a throw refuses with none. */
const attempt = (name: string, check: (refuse: (reason: string) => void) => boolean): ParserCheck => {
  let reason: string | undefined;
  try {
    if (check((r) => (reason ??= r)) === true) return { name, pass: true };
  } catch {
    // Fail closed: an exception is a refusal.
  }
  return reason === undefined ? { name, pass: false } : { name, pass: false, reason };
};

/** Run every parser the proposed values reach. A value that is absent is not checked, except the
 * amount and retired list, which the server reads as empty (no amount refuses checkout; no retired
 * list means no retired price). */
export function checkProposed(input: unknown): ParserCheck[] {
  const values: Record<string, string> = {};
  if (input && typeof input === "object" && !Array.isArray(input)) {
    for (const [name, value] of Object.entries(input)) if (typeof value === "string") values[name] = value;
  }
  const has = (name: string) => typeof values[name] === "string" && values[name] !== "";
  const checks: ParserCheck[] = [];
  const sandbox = values.sandboxPriceCheck === "true";
  // This check receives only test prices, never a live mapping or API credential.
  // Supply a synthetic lifetime row so the same runtime validates the complete price set.
  if (sandbox && has("STRIPE_PRICE_ID") && !has("ACCESS_PROVIDER_PRODUCTS_JSON")) {
    values.ACCESS_PROVIDER_PRODUCTS_JSON = JSON.stringify([{ product_id: "test", app_id: "test",
      store_identifier: values.STRIPE_PRICE_ID, store: "stripe", entitlement_lookup_key: "still_pro_v3",
      benefit_product: "still_pro_v3" }]);
  }
  if (has("ACCESS_PROVIDER_PRODUCTS_JSON"))
    checks.push(attempt("provider-mappings-parse", (refuse) => {
      const checked = checkAccessProductMappings(values.ACCESS_PROVIDER_PRODUCTS_JSON);
      if (checked.error !== undefined) refuse(checked.error);
      return checked.error === undefined;
    }));
  if (has("ACCESS_APPLE_PRODUCTS_JSON"))
    checks.push(attempt("apple-products-parse", () => parseAppleProducts(values.ACCESS_APPLE_PRODUCTS_JSON) !== null));
  // The binding every access route reads (reconcile-entitlement, revenuecat-webhook): the product list,
  // the active Stripe price and the retired Stripe prices, each retired price with exactly one entry.
  if (has("ACCESS_PROVIDER_PRODUCTS_JSON") && has("STRIPE_PRICE_ID"))
    checks.push(attempt("provider-mappings-bound", (refuse) =>
      readAccessProductMappings(values.ACCESS_PROVIDER_PRODUCTS_JSON, values.STRIPE_PRICE_ID, values.STRIPE_RETIRED_PRICE_IDS ?? "", refuse) !== null));
  if (has("ACCESS_PROVIDER_PRODUCTS_JSON") && has("STRIPE_PRICE_ID") && has("STRIPE_PRODUCT_ID")) {
    const get = (suffix: string): string => {
      if (sandbox && suffix === "STRIPE_SECRET_API_KEY") return ["rk", "test", "PurchaseGatePlaceholder0"].join("_");
      if (CREDENTIALS.includes(suffix)) return PLACEHOLDERS[suffix];
      if (suffix === "STRIPE_API_VERSION") return has(suffix) ? values[suffix] : STRIPE_API_VERSION;
      return has(suffix) ? values[suffix] : (PLACEHOLDERS[suffix] ?? "");
    };
    checks.push(attempt("checkout-bindings", (refuse) => readManagedCheckoutBindings(get, sandbox ? "sandbox" : "production", refuse) !== null));
  }
  return checks;
}

if (import.meta.main) {
  const text = await new Response(Deno.stdin.readable).text();
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    input = null;
  }
  console.log(JSON.stringify({ checks: checkProposed(input) }));
}
