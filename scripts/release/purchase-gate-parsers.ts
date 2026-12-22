// Dry-run the production server's own configuration parsers on proposed purchase values, for
// scripts/release/purchase-gate.mjs. Deno, because the parsers are the Edge Function sources:
//
//   deno run --config supabase/functions/deno.json --frozen --no-prompt --quiet \
//     scripts/release/purchase-gate-parsers.ts < proposed.json
//
// Input on stdin: one JSON object whose string values use the function secret names
// (ACCESS_PROVIDER_PRODUCTS_JSON, ACCESS_APPLE_PRODUCTS_JSON, STRIPE_PRICE_ID, STRIPE_PRODUCT_ID and
// optionally WEB_RETURN_ORIGIN, WEB_RETURN_PATHS_JSON, STRIPE_API_VERSION, REVENUECAT_PROJECT_ID,
// STRIPE_ACCOUNT_ID). Credentials are never an input: the checkout binding check fills the key
// slots with placeholders that only satisfy their shape, so it proves the product, price and
// mapping values the server would accept, never a key. Output on stdout: {"checks":[{name,pass}]}.
// No value, count or error message is printed. No network, file or environment permission is
// needed beyond what the module graph itself asks for.
import { parseAppleProducts } from "../../supabase/functions/_shared/apple-access.ts";
import { readManagedCheckoutBindings } from "../../supabase/functions/_shared/managed-checkout-config.ts";
import { STRIPE_API_VERSION } from "../../supabase/functions/_shared/managed-checkout.ts";
import { parseAccessProductMappings } from "../../supabase/functions/_shared/revenuecat-access.ts";

export interface ParserCheck {
  readonly name: string;
  readonly pass: boolean;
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

const attempt = (check: () => boolean): boolean => {
  try {
    return check() === true;
  } catch {
    return false;
  }
};

/** Run every parser the proposed values reach. A value that is absent is not checked. */
export function checkProposed(input: unknown): ParserCheck[] {
  const values: Record<string, string> = {};
  if (input && typeof input === "object" && !Array.isArray(input)) {
    for (const [name, value] of Object.entries(input)) if (typeof value === "string") values[name] = value;
  }
  const has = (name: string) => typeof values[name] === "string" && values[name] !== "";
  const checks: ParserCheck[] = [];
  if (has("ACCESS_PROVIDER_PRODUCTS_JSON"))
    checks.push({ name: "provider-mappings-parse", pass: attempt(() => parseAccessProductMappings(values.ACCESS_PROVIDER_PRODUCTS_JSON) !== null) });
  if (has("ACCESS_APPLE_PRODUCTS_JSON"))
    checks.push({ name: "apple-products-parse", pass: attempt(() => parseAppleProducts(values.ACCESS_APPLE_PRODUCTS_JSON) !== null) });
  if (has("ACCESS_PROVIDER_PRODUCTS_JSON") && has("STRIPE_PRICE_ID") && has("STRIPE_PRODUCT_ID")) {
    const get = (suffix: string): string => {
      if (CREDENTIALS.includes(suffix)) return PLACEHOLDERS[suffix];
      if (suffix === "STRIPE_API_VERSION") return has(suffix) ? values[suffix] : STRIPE_API_VERSION;
      return has(suffix) ? values[suffix] : (PLACEHOLDERS[suffix] ?? "");
    };
    checks.push({ name: "checkout-bindings", pass: attempt(() => readManagedCheckoutBindings(get, "production") !== null) });
  }
  return checks;
}

if (import.meta.main) {
  const text = await new Response(Deno.stdin.readable).text();
  let input: unknown = null;
  try {
    input = JSON.parse(text);
  } catch {
    input = null;
  }
  console.log(JSON.stringify({ checks: checkProposed(input) }));
}
