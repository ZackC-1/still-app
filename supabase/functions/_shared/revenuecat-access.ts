import type { AccessEnvironment } from "@still/shared-types";
import type { ProviderRight } from "./access-issuer.ts";

export type ProviderAccess = { readonly status: "verified"; readonly rights: readonly ProviderRight[]; readonly complete?: boolean;
  /** Separate trial eligibility evidence. An unmatched purchase cannot grant, or prove no history. */
  readonly purchaseHistory?: "none" | "paid" | "uncertain";
  /** RevenueCat has no customer for this holder yet (first-page 404). Absence for the access check;
   * not proof that a refund has been recorded, so the refund webhook keeps retrying. */
  readonly customerMissing?: true }
  | { readonly status: "unavailable" };
export interface RevenueCatAccessClient {
  getRights(holder: string, environment: AccessEnvironment): Promise<ProviderAccess>;
}
interface LegacyAccessProductMapping {
  readonly product_id: string;
  readonly app_id: string;
  readonly store_identifier: "still_pro_v3" | "still_sync" | "still_sync_web";
  readonly entitlement_lookup_key: "still_pro_v3" | "still_sync";
  readonly store: "app_store" | "mac_app_store" | "rc_billing";
}
interface StripeAccessProductMapping {
  readonly product_id: string;
  readonly app_id: string;
  readonly store_identifier: string;
  readonly entitlement_lookup_key: "still_pro_v3";
  readonly store: "stripe";
  readonly benefit_product: "still_pro_v3";
}
export type AccessProductMapping = LegacyAccessProductMapping | StripeAccessProductMapping;
const ID = /^[A-Za-z0-9_-]{1,96}$/;
const STRIPE_STORE_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Further pages of one entitlement's product list (100 products each) read before giving up. */
const MAX_PRODUCT_PAGES = 5;
/** Distinct entitlement reads allowed in one getRights call; Still maps at most two lookup keys. */
const MAX_ENTITLEMENT_READS = 4;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
// RevenueCat v2 reports App Store and RevenueCat Billing lifetime products as one_time or
// non_consumable, and both must state is_consumable false. RevenueCat cannot record that flag for a
// Stripe price (its Stripe apps allow only subscription or one_time, and the flag stays null), so
// for an exactly mapped Stripe price (the active one or a listed retired one) an unknown flag is accepted; an explicit consumable never
// grants. Repeat purchases are refused by checkout (already_entitled), not by the provider.
function lifetimeProduct(product: Record<string, unknown>, store: AccessProductMapping["store"]): boolean {
  if (!object(product.one_time)) return false;
  const consumable = product.one_time.is_consumable;
  if (store === "stripe") return product.type === "one_time" && (consumable === false || consumable === null);
  return (product.type === "one_time" || product.type === "non_consumable") && consumable === false;
}

/** Most mapping entries accepted. Each Stripe price ever sold needs one entry, and the legacy Apple and
 * Web Billing products need theirs, so this leaves room for many price changes. */
export const MAX_ACCESS_PRODUCT_MAPPINGS = 64;
/** Most retired Stripe prices accepted alongside the active one. */
export const MAX_RETIRED_STRIPE_PRICES = 32;
const STRIPE_PRICE_ID = /^price_[A-Za-z0-9]{1,200}$/;

export type MappingCheck = { readonly mappings: readonly AccessProductMapping[]; readonly error?: undefined } |
  { readonly mappings?: undefined; readonly error: string };

/** The reason a mapping list is refused, by entry position and field only: never a value, because the
 * list is a staged secret. Any doubt refuses the whole list (fail closed); the caller logs the reason
 * so one bad entry is visible instead of silently turning purchases off. */
export function checkAccessProductMappings(text: string): MappingCheck {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { error: "not_json" }; }
  if (!Array.isArray(parsed)) return { error: "not_a_list" };
  if (parsed.length === 0) return { error: "empty" };
  if (parsed.length > MAX_ACCESS_PRODUCT_MAPPINGS) return { error: `too_many_entries:${parsed.length}>${MAX_ACCESS_PRODUCT_MAPPINGS}` };
  const products = new Set<string>();
  for (const [index, mapping] of parsed.entries()) {
    const at = `entry_${index}`;
    if (!object(mapping)) return { error: `${at}:not_an_object` };
    if (typeof mapping.product_id !== "string" || !ID.test(mapping.product_id)) return { error: `${at}:product_id` };
    if (typeof mapping.app_id !== "string" || !ID.test(mapping.app_id)) return { error: `${at}:app_id` };
    if (mapping.store === "stripe") {
      if (Object.keys(mapping).length !== 6) return { error: `${at}:stripe_keys` };
      if (typeof mapping.store_identifier !== "string" || !STRIPE_STORE_ID.test(mapping.store_identifier)) return { error: `${at}:stripe_store_identifier` };
      if (mapping.entitlement_lookup_key !== "still_pro_v3" || mapping.benefit_product !== "still_pro_v3") return { error: `${at}:stripe_benefit` };
    } else {
      if (!["app_store", "mac_app_store", "rc_billing"].includes(mapping.store as string)) return { error: `${at}:store` };
      // Live catalog read-back: the historical Web Billing SKU has a suffix, while its
      // entitlement and Still benefit remain still_sync. No other alias is accepted.
      const historicalWeb = mapping.store === "rc_billing" && mapping.store_identifier === "still_sync_web" &&
        mapping.entitlement_lookup_key === "still_sync";
      const sameIdentifier = ["still_pro_v3", "still_sync"].includes(mapping.store_identifier as string) &&
        mapping.entitlement_lookup_key === mapping.store_identifier;
      if (Object.keys(mapping).length !== 5) return { error: `${at}:keys` };
      if (!(historicalWeb || sameIdentifier)) return { error: `${at}:store_identifier_or_entitlement` };
    }
    if (products.has(mapping.product_id)) return { error: `${at}:duplicate_product_id` };
    products.add(mapping.product_id);
  }
  return { mappings: parsed as AccessProductMapping[] };
}

/** The list or null. A refusal is logged with its specific reason (position and field, no values). */
export function parseAccessProductMappings(text: string, log: (reason: string) => void = logRefusal("access product mappings")):
  readonly AccessProductMapping[] | null {
  const checked = checkAccessProductMappings(text);
  if (checked.error !== undefined) { log(checked.error); return null; }
  return checked.mappings;
}

function logRefusal(what: string): (reason: string) => void {
  return reason => console.error(`${what} refused; purchases and access checks that need it stay off until it is fixed`, { reason });
}

export type RetiredPriceCheck = { readonly ids: readonly string[]; readonly error?: undefined } |
  { readonly ids?: undefined; readonly error: string };

/** Comma-separated live Stripe price IDs that are no longer sold but whose buyers keep access forever.
 * Empty means none. Spaces around a comma are allowed; anything else unexpected refuses the list. */
export function checkRetiredStripePriceIds(text: string, activePriceId: string): RetiredPriceCheck {
  if (typeof text !== "string" || text.trim() === "") return { ids: [] };
  const ids = text.split(",").map(part => part.trim());
  if (ids.length > MAX_RETIRED_STRIPE_PRICES) return { error: `too_many_retired_prices:${ids.length}>${MAX_RETIRED_STRIPE_PRICES}` };
  for (const [index, id] of ids.entries()) {
    if (!STRIPE_PRICE_ID.test(id)) return { error: `retired_${index}:not_a_price_id` };
    if (id === activePriceId) return { error: `retired_${index}:is_the_active_price` };
    if (ids.indexOf(id) !== index) return { error: `retired_${index}:duplicate` };
  }
  return { ids: Object.freeze(ids) };
}

/** Every Stripe price whose buyers are recognised: the active one first, then the retired ones. */
export function acceptedStripePrices(activePriceId: string, retired: readonly string[]): readonly string[] {
  return Object.freeze([activePriceId, ...retired]);
}

/** RevenueCat identifies an imported Stripe item by its price ID, so every Stripe mapping must name
 * the active price or a listed retired price, and every retired price must keep exactly one mapping so
 * its buyers are still recognised. Another price on the same Stripe product never grants. The active
 * price may have at most one mapping here; the checkout route separately requires exactly one. */
export function checkStripeMappings(mappings: readonly AccessProductMapping[], activePriceId: string,
  retired: readonly string[] = []): MappingCheck {
  const accepted = acceptedStripePrices(activePriceId, retired);
  const counts = new Map<string, number>();
  for (const [index, mapping] of mappings.entries()) {
    if (mapping.store !== "stripe") continue;
    if (!accepted.includes(mapping.store_identifier)) return { error: `entry_${index}:stripe_price_not_active_or_retired` };
    counts.set(mapping.store_identifier, (counts.get(mapping.store_identifier) ?? 0) + 1);
  }
  if ((counts.get(activePriceId) ?? 0) > 1) return { error: "active_price_mapped_twice" };
  for (const [index, id] of retired.entries()) {
    const count = counts.get(id) ?? 0;
    if (count === 0) return { error: `retired_${index}:no_mapping` };
    if (count > 1) return { error: `retired_${index}:mapped_twice` };
  }
  return { mappings };
}

/** The mappings bound to the configured Stripe prices, or null (logged with the specific reason). */
export function stripeMappingsBoundTo(mappings: readonly AccessProductMapping[] | null,
  priceId: string, retired: readonly string[] = [],
  log: (reason: string) => void = logRefusal("Stripe price mappings")): readonly AccessProductMapping[] | null {
  if (!mappings) return null;
  const checked = checkStripeMappings(mappings, priceId, retired);
  if (checked.error !== undefined) { log(checked.error); return null; }
  return checked.mappings;
}

/** Parse and bind the provider mapping secrets the way every access route reads them: the product list,
 * the active Stripe price and the retired Stripe prices. Null (logged) when any of them is refused. */
export function readAccessProductMappings(productsJson: string, activePriceId: string, retiredPriceIds: string,
  log: (reason: string) => void = logRefusal("access product configuration")): readonly AccessProductMapping[] | null {
  const products = checkAccessProductMappings(productsJson);
  if (products.error !== undefined) { log(products.error); return null; }
  const retired = checkRetiredStripePriceIds(retiredPriceIds, activePriceId);
  if (retired.error !== undefined) { log(retired.error); return null; }
  const bound = checkStripeMappings(products.mappings, activePriceId, retired.ids);
  if (bound.error !== undefined) { log(bound.error); return null; }
  return bound.mappings;
}

/** RevenueCat v2's documented "customer not found": HTTP 404 whose error body has type
 * resource_missing (https://www.revenuecat.com/docs/api-v2#tag/Error-Handling). The request path is
 * built here from the fixed server project and the authenticated holder, and redirects are refused,
 * so the 404 can only be about this project's customer list for this account. RevenueCat documents
 * one resource_missing type for every missing ID, so the body cannot positively prove which ID was
 * missing; a body that names anything other than the customer (a `param` other than customer_id, or
 * a message mentioning the project) is refused. Residual risk: a misconfigured project ID that
 * RevenueCat answers with an indistinguishable resource_missing body would read as verified-none
 * for accounts with no recorded rights. That never grants or revokes anything (the reconciler only
 * answers "none" when the account's rights ledger is empty). The project ID is fixed server
 * configuration (a staged secret), never request input, and a wrong one already fails every
 * buyer's positive read, so it surfaces in the first purchase/restore test. */
async function customerNotFound(response: Response): Promise<boolean> {
  if (response.status !== 404) return false;
  let body: unknown;
  try { body = await response.json(); } catch { return false; }
  // Only the live-verified shape counts; a bare or message-less resource_missing stays unavailable.
  if (!object(body) || body.type !== "resource_missing" || body.object !== "error") return false;
  if (body.retryable === true) return false;
  if (body.param !== undefined && body.param !== null && body.param !== "customer_id") return false;
  // Observed 2026-10-10: "Could not find customer ID associated with this project". A wrong project
  // id is refused earlier with 403 authorization_error, so a present message must name the customer.
  if (typeof body.message !== "string" || !/\bcustomer\b/i.test(body.message)) return false;
  return true;
}

/** Unlike the legacy Boolean/V1 subscriber response, V2 purchases expose current owned/refunded
 * status, project/app/product mapping, environment, transaction identity and canonical revenue.
 * Only positive genuine payment is classified as paid; zero/unknown amount is recovery-required.
 * https://www.revenuecat.com/docs/api-v2/customer/resources
 * https://www.revenuecat.com/docs/api-v2/purchase */
export class HttpRevenueCatAccessClient implements RevenueCatAccessClient {
  constructor(private readonly secret: string, private readonly project: string,
    private readonly mappings: readonly AccessProductMapping[],
    private readonly stripeEnvironment: AccessEnvironment = "sandbox") {}

  async getRights(holder: string, environment: AccessEnvironment): Promise<ProviderAccess> {
    const unavailable = { status: "unavailable" } as const;
    if (!this.secret || !ID.test(this.project) || !this.mappings.length ||
        environment !== this.stripeEnvironment && this.mappings.some(mapping => mapping.store === "stripe")) return unavailable;
    const path = `/v2/projects/${this.project}/customers/${encodeURIComponent(holder)}/purchases`;
    let next = `${path}?environment=${environment}&limit=100`;
    const rights: ProviderRight[] = [];
    let complete = true, sawPurchase = false;
    const visited = new Set<string>();
    // One deadline covers every page; incomplete pagination is never authoritative absence.
    const signal = AbortSignal.timeout(8_000);
    // RevenueCat's purchases list names each granted entitlement but never embeds that entitlement's
    // products, and `expand` there accepts only items.redemption (verified live 2026-10-10). The
    // product binding is read from the entitlement itself (expand=product): once per entitlement per
    // call, under the same deadline, and never more than MAX_ENTITLEMENT_READS distinct entitlements.
    // A failed or malformed read is transient (null → unavailable), never absence.
    const entitlements = new Map<string, Record<string, unknown>>();
    // The embedded product list is paginated: RevenueCat documents its `next_page` as the URL of the
    // next page of the entitlement's products ("If not present / null, there is no next page"), served
    // by GET /projects/{project_id}/entitlements/{entitlement_id}/products (limit 1 to 100, default 20).
    // https://www.revenuecat.com/docs/api-v2/entitlement. Every Stripe Price ever sold keeps a product on
    // the Pro entitlement, so the list grows with each price change and must be read to its end. Pages
    // are followed only on that exact path, under the same deadline, for at most MAX_PRODUCT_PAGES.
    const productsPath = (id: string) => `/v2/projects/${this.project}/entitlements/${encodeURIComponent(id)}/products`;
    const lastPage = (list: Record<string, unknown>) => list.next_page === null || list.next_page === undefined;
    const readEntitlement = async (id: string): Promise<Record<string, unknown> | null> => {
      const known = entitlements.get(id);
      if (known) return known;
      if (entitlements.size >= MAX_ENTITLEMENT_READS) return null;
      const response = await fetch(
        `https://api.revenuecat.com/v2/projects/${this.project}/entitlements/${encodeURIComponent(id)}?expand=product`,
        { headers: { Authorization: `Bearer ${this.secret}` }, signal, redirect: "error" });
      if (!response.ok) return null;
      const body: unknown = await response.json();
      if (!object(body) || body.object !== "entitlement" || body.id !== id || body.project_id !== this.project ||
          body.state !== "active" || !object(body.products) || body.products.object !== "list" ||
          !(lastPage(body.products) || typeof body.products.next_page === "string") || !Array.isArray(body.products.items)) return null;
      const items: unknown[] = [...body.products.items];
      let page: Record<string, unknown> = body.products;
      const seen = new Set<string>();
      for (let pages = 0; !lastPage(page); pages++) {
        if (pages >= MAX_PRODUCT_PAGES) return null;
        const url = new URL(page.next_page as string, "https://api.revenuecat.com");
        if (url.origin !== "https://api.revenuecat.com" || url.pathname !== productsPath(id) || url.username || url.password || url.hash ||
            seen.has(url.search)) return null;
        seen.add(url.search);
        url.searchParams.set("limit", "100");
        const next = await fetch(url.href, { headers: { Authorization: `Bearer ${this.secret}` }, signal, redirect: "error" });
        if (!next.ok) return null;
        const list: unknown = await next.json();
        if (!object(list) || list.object !== "list" || !Array.isArray(list.items) || list.items.length > 100 ||
            !(lastPage(list) || typeof list.next_page === "string")) return null;
        items.push(...list.items);
        page = list;
      }
      const complete = { ...body, products: { ...body.products, items, next_page: null } };
      entitlements.set(id, complete);
      return complete;
    };
    try {
      for (let page = 0; page < 4; page++) {
        if (visited.has(next)) return unavailable;
        visited.add(next);
        const response = await fetch(`https://api.revenuecat.com${next}`, {
          headers: { Authorization: `Bearer ${this.secret}` }, signal, redirect: "error",
        });
        // Owner decision 2026-10-10: RevenueCat creates a customer only when it first records an
        // event for that App User ID, so an account that never bought answers its purchases list
        // with 404 resource_missing ("customer not found"). On the FIRST page only, that exact
        // answer is a complete, empty list (verified-none, so clients may offer Buy). No customer
        // is created. Every other non-OK answer — another 404 type, an empty or malformed body, a
        // retryable error, 403/429/5xx, or a 404 on a later page — stays unavailable.
        if (!response.ok) {
          if (page === 0 && await customerNotFound(response)) return { status: "verified", rights: [], complete: true, customerMissing: true, purchaseHistory: "none" };
          return unavailable;
        }
        const list: unknown = await response.json();
        if (!object(list) || list.object !== "list" || !Array.isArray(list.items) || list.items.length > 100 ||
            !(list.next_page === null || typeof list.next_page === "string")) return unavailable;
        for (const purchase of list.items) {
          if (!object(purchase) || purchase.object !== "purchase" || purchase.customer_id !== holder ||
              purchase.environment !== environment || typeof purchase.product_id !== "string") return unavailable;
          sawPurchase = true;
          const mapping = this.mappings.find(candidate => candidate.product_id === purchase.product_id);
          if (!mapping) continue;
          // The provider store identity is not the benefit written to Still's rights ledger.
          const benefit = mapping.entitlement_lookup_key;
          // Current Apple Pro has ONE canonical original-transaction ledger and explicit account link.
          // RevenueCat purchase.id is a second provider identifier, not proof of Apple's original ID.
          // Keep legacy purchased still_sync/web rights; do not mint duplicate current Apple rights.
          if (mapping.store_identifier !== "still_sync" &&
              (mapping.store === "app_store" || mapping.store === "mac_app_store")) continue;
          if (purchase.store !== mapping.store || typeof purchase.id !== "string" || !ID.test(purchase.id)) return unavailable;
          const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(["revenuecat", this.project, environment, purchase.id])));
          const key = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
          if (purchase.status === "refunded") {
            // No new paid classification: this negative observation only revokes an existing
            // transaction. Revenue may be zero and entitlement/product listings may disappear
            // after refund; the ledger must restrict revocation to an already-known key/product.
            rights.push({ key, product: benefit, state: "revoked" });
            continue;
          }
          if (purchase.status !== "owned" || purchase.ownership !== "purchased" || purchase.store !== mapping.store ||
              typeof purchase.id !== "string" || !ID.test(purchase.id) ||
              !Number.isSafeInteger(purchase.purchased_at) || (purchase.purchased_at as number) < 0 ||
              !object(purchase.revenue_in_usd) || purchase.revenue_in_usd.currency !== "USD" ||
              typeof purchase.revenue_in_usd.gross !== "number" || !Number.isFinite(purchase.revenue_in_usd.gross) ||
              purchase.revenue_in_usd.gross <= 0 || !object(purchase.entitlements) ||
              purchase.entitlements.object !== "list" || !Array.isArray(purchase.entitlements.items) ||
              purchase.entitlements.next_page !== null) { complete = false; continue; }
          const entitlement = purchase.entitlements.items.find(candidate => object(candidate) &&
            candidate.state === "active" && candidate.object === "entitlement" && candidate.project_id === this.project &&
            candidate.lookup_key === mapping.entitlement_lookup_key);
          if (!object(entitlement) || typeof entitlement.id !== "string" || !ID.test(entitlement.id)) { complete = false; continue; }
          // Any products embedded in the purchase item are ignored: the entitlement read is the one source.
          const granted = await readEntitlement(entitlement.id);
          if (!granted || granted.lookup_key !== mapping.entitlement_lookup_key) return unavailable;
          const product = (granted.products as { items: unknown[] }).items
            .find(candidate => object(candidate) && candidate.id === mapping.product_id);
          if (!object(product) || product.object !== "product" || product.state !== "active" ||
              product.app_id !== mapping.app_id || product.store_identifier !== mapping.store_identifier ||
              !lifetimeProduct(product, mapping.store)) { complete = false; continue; }
          rights.push({ key, product: benefit });
          if (rights.length > 16) return unavailable;
        }
        if (list.next_page === null) {
          if (rights.length > 16 || new Set(rights.map(right => right.key)).size !== rights.length) return unavailable;
          return { status: "verified", rights, complete,
            purchaseHistory: rights.length ? "paid" : sawPurchase ? "uncertain" : "none" };
        }
        // Provider pagination cannot redirect the secret to another host, project or account.
        const url = new URL(list.next_page as string, "https://api.revenuecat.com");
        if (url.origin !== "https://api.revenuecat.com" || url.pathname !== path ||
            url.searchParams.get("environment") !== environment || url.username || url.password || url.hash) return unavailable;
        next = url.pathname + url.search;
      }
    } catch { /* Canonical state unavailable; never infer refund/absence from failed transport. */ }
    return unavailable;
  }
}
