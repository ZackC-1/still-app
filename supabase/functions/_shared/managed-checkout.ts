// Environment-bound provider transport. Callers must freeze these bindings in the operation
// ledger and check confirmed identity/admission; this module never grants access rights.
// The caller must bind the operation to its complete immutable producer configuration
// hash and reject a mismatch BEFORE invoking this adapter. Do not rotate account,
// product, return URLs or RevenueCat app configuration while operations remain unresolved.
// Drain them first, or restore the exact preserved private config by hash and verify its
// provider bindings before recovery. This leaf has no config history.
// The Price is the exception: each operation records the Price and amount it was created with
// (production_checkout_prices), every check below compares a Session against that record, and a
// replaced Price stays accepted while it is listed in retiredPriceIds. So the active Price can change
// while Sessions are open, and a Session is only ever fulfilled at the active or a retired Price.
// Before a creation claim, the route reads the active Price from Stripe (verifyActivePrice) and
// refuses to claim unless its amount, currency, type, product and active flag match configuration,
// so a wrong STRIPE_PRICE_AMOUNT_MINOR never spends an operation's one-way claim. A Session that is
// provably this operation's but whose Price or amount disagrees with the operation's record is
// never fulfilled; while unpaid it is expired and reported expired_unpaid, so the holder's single
// open checkout is released (closed_unpaid) instead of staying recovery_required forever.
// Managed parameters: https://docs.stripe.com/payments/managed-payments/update-checkout
// Import contract: https://www.revenuecat.com/docs/web/integrations/stripe/track-external-purchases
// Session managed_payments.enabled: official stripe-java Session at
// ce9777b6af496ae8b7251c04597bd89209fbb140. Version: https://docs.stripe.com/changelog/endive
import { MAX_PRICE_AMOUNT_MINOR } from "./web-plan-prices.ts";
import { StripeSubscriptions, subscriptionId, customerId, type WebBinding } from "./stripe-subscriptions.ts";

export const STRIPE_API_VERSION = "2026-09-30.endive";
const STRIPE = "https://api.stripe.com/v1/checkout/sessions";
const RECEIPTS = "https://api.revenuecat.com/v1/receipts";
const MAX_RESPONSE_BYTES = 64 * 1024;
export { MAX_PRICE_AMOUNT_MINOR } from "./web-plan-prices.ts";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type CheckoutEnvironment = "sandbox" | "production";
const MODES = Object.freeze({
  sandbox: Object.freeze({ live: false, sessionId: /^cs_test_[A-Za-z0-9]{1,200}$/, key: /^(?:sk|rk)_test_[A-Za-z0-9]{8,240}$/, idempotency: "still-qa-managed-" }),
  production: Object.freeze({ live: true, sessionId: /^cs_live_[A-Za-z0-9]{1,200}$/, key: /^(?:sk|rk)_live_[A-Za-z0-9]{8,240}$/, idempotency: "still-production-managed-" }),
});
type CheckoutMode = typeof MODES[CheckoutEnvironment];
// Initial dispatch stays inside the timestamp window used for later GET-only discovery.
// This is not a replay permit: only the winner of the persisted one-way claim may create.
const MAX_CREATION_CLAIM_AGE_MS = 120_000;
// A successful provider account check is reused by this function instance for 10 minutes (#612).
// The secret key and expected account ID are frozen when the instance boots and a key belongs to one
// account for its whole life, so the answer cannot change while the instance runs; a revoked key
// fails the provider call that follows on its own. The bound only makes a long-lived instance look
// again now and then. A failed or unreadable check is never remembered.
const ACCOUNT_CHECK_REUSE_MS = 10 * 60_000;
// How long after its claim a Session-less operation may be declared absent. The single POST is sent
// only within MAX_CREATION_CLAIM_AGE_MS of the claim and gives up after 8 s, so no Session can be
// created later than about two minutes after it; the margin also covers list propagation and clock
// differences. SQL (production_close_unstarted_checkout) enforces a shorter floor of its own.
const ABSENT_AFTER_CLAIM_MS = 15 * 60_000;

/** The Stripe Price a checkout was (or will be) created with. Every Still purchase path assumes USD
 * (Stripe Charge and PaymentIntent reads, RevenueCat revenue in USD), so the currency is fixed. */
export interface CheckoutPrice {
  readonly priceId: string;
  readonly amountMinor: number;
  readonly currency: "usd";
}
export type CheckoutTerm = "lifetime" | "monthly" | "yearly";
export type RecurringTerm = Exclude<CheckoutTerm, "lifetime">;
export interface ManagedCheckoutConfig {
  readonly recurringPrices?: Readonly<Record<RecurringTerm, CheckoutPrice>>;
  readonly environment: CheckoutEnvironment;
  readonly stripeSecretKey: string;
  /** The active Price: every NEW checkout uses it. */
  readonly priceId: string;
  /** The active Price's unit amount in minor units, from configuration, checked against Stripe. */
  readonly priceAmountMinor: number;
  /** Prices no longer sold. Their open Sessions still complete and their refunds still settle. */
  readonly retiredPriceIds: readonly string[];
  readonly productId: string;
  readonly stripeAccountId: string;
  // Key syntax cannot prove the RevenueCat app/platform. Deployment requires an
  // independent configuration readback binding this public key to the matching environment's Stripe app.
  readonly revenueCatStripePublicKey: string;
  readonly successUrl: string;
  readonly cancelUrl: string;
}
export interface CheckoutOperation {
  readonly term?: CheckoutTerm;
  readonly operationId: string;
  readonly holderId: string;
  /** The Price recorded on the operation when its Session was created. Null for an operation created
   * before prices were recorded: its Session must then carry the active or a retired Price. */
  readonly price?: CheckoutPrice | null;
}
export type CheckoutCreated = {
  readonly status: "created";
  readonly sessionId: string;
  readonly checkoutUrl: string;
  /** Verified USD subtotal of the single Price line. Excludes any tax the provider adds. */
  readonly subtotalMinor: number;
};
export type CheckoutRecovered = {
  readonly status: "recovered";
  readonly sessionId: string;
  readonly paymentState: "paid" | "expired_unpaid" | "payment_pending";
};
export type CheckoutUnknown = { readonly status: "unknown"; readonly sessionId?: string };
/** A complete Stripe list for the claim's creation window proves no Session was ever created for the
 * operation, and that window has long passed (recoverUnknownCheckout). The only outcome that may close
 * a claim without a Session. */
export type CheckoutAbsent = { readonly status: "absent"; readonly sessionId?: undefined };
export type CheckoutRecovery = CheckoutCreated | CheckoutRecovered | CheckoutUnknown | CheckoutAbsent;
/** An outcome read from one Session, which can never be absent. */
type SessionRecovery = CheckoutCreated | CheckoutRecovered | CheckoutUnknown;
// "foreign": canonically readable and provably not a Still purchase. The live account is shared with
// another product, so its Charges reach this endpoint too and must be acknowledged, never retried.
export type ChargeRefund = { readonly status: "subscription"; readonly subscriptionId: string } | { readonly status: "unknown" } | { readonly status: "foreign" } | {
  readonly status: "full_refund" | "partial_refund" | "not_refunded";
  readonly operationId: string; readonly holderId: string; readonly sessionId: string;
  readonly paymentIntentId: string; readonly createdAtMs: number;
  /** The Session's Price and amount, for comparison with the operation's recorded Price. */
  readonly priceId: string; readonly amountMinor: number;
};
type Unavailable = { readonly status: "unavailable" };
type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}
function positiveAmount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function returnUrl(value: string): boolean {
  if (typeof value !== "string" || value.length > 2048 || !/^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9/_-]*$/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port &&
      !url.search && !url.hash && url.href === value && url.hostname.includes(".");
  } catch { return false; }
}
function binding(operation: CheckoutOperation): boolean {
  const price = operation.price;
  return (operation.term === undefined || operation.term === "lifetime" || operation.term === "monthly" || operation.term === "yearly") &&
    UUID.test(operation.operationId) && UUID.test(operation.holderId) && (price === undefined || price === null ||
    (typeof price.priceId === "string" && /^price_[A-Za-z0-9]{1,200}$/.test(price.priceId) && price.currency === "usd" &&
      Number.isSafeInteger(price.amountMinor) && price.amountMinor > 0 && price.amountMinor <= MAX_PRICE_AMOUNT_MINOR));
}
// Copy before awaiting: the caller cannot mutate an identity or Price binding mid-request.
function freeze(operation: CheckoutOperation): CheckoutOperation {
  const price = operation.price ? Object.freeze({ priceId: operation.price.priceId, amountMinor: operation.price.amountMinor, currency: operation.price.currency }) : null;
  return Object.freeze({ term: operation.term, operationId: operation.operationId, holderId: operation.holderId, price });
}
function freshCreationClaim(timestamp: number): boolean {
  const age = Date.now() - timestamp;
  return Number.isSafeInteger(timestamp) && timestamp > 0 && age >= 0 && age <= MAX_CREATION_CLAIM_AGE_MS;
}
function checkoutUrl(value: unknown, id: string): value is string {
  return typeof value === "string" && value.length <= 4096 &&
    new RegExp(`^https://checkout\\.stripe\\.com/[cg]/pay/${id}(?:#[A-Za-z0-9_%=+.-]{1,2048})?$`).test(value);
}
/** This operation's own Session (account mode, managed payments, holder and operation binding, usd),
 * whatever its Price. Never enough to fulfil; `session` adds the recorded Price's amount. */
function boundSession(value: unknown, operation: CheckoutOperation, mode: CheckoutMode, id?: string): JsonObject | null {
  const row = object(value);
  const metadata = object(row?.metadata);
  if (!row || typeof row.id !== "string" || !mode.sessionId.test(row.id) || (id !== undefined && row.id !== id) ||
    row.object !== "checkout.session" || row.livemode !== mode.live || row.mode !== (operation.term && operation.term !== "lifetime" ? "subscription" : "payment") ||
    object(row.managed_payments)?.enabled !== true || row.client_reference_id !== operation.holderId ||
    metadata?.operation_id !== operation.operationId || row.currency !== "usd" ||
    !positiveAmount(row.amount_subtotal) || !positiveAmount(row.amount_total)) return null;
  return row;
}
function session(value: unknown, operation: CheckoutOperation, mode: CheckoutMode, id?: string): JsonObject | null {
  const row = boundSession(value, operation, mode, id);
  // The subtotal is bound to the exact Price line in lineItems; a recorded Price also fixes it here.
  if (!row || (operation.price && row.amount_subtotal !== operation.price.amountMinor)) return null;
  return row;
}
/** A readable line-item list (the shape lineItems requires before it looks at the line). An unreadable
 * list is a transient failure; a readable one that lineItems refuses is a definite Price mismatch. */
function readableLines(value: unknown): boolean {
  const list = object(value);
  return list?.object === "list" && list.has_more === false && Array.isArray(list.data);
}
const accepted = (config: Readonly<ManagedCheckoutConfig>, priceId: unknown) =>
  typeof priceId === "string" && (priceId === config.priceId || config.retiredPriceIds.includes(priceId));
function priceType(price: JsonObject, term: CheckoutTerm): boolean {
  if (term === "lifetime") return price.type === "one_time" && price.recurring === null;
  const recurring = object(price.recurring);
  return price.type === "recurring" && recurring?.interval_count === 1 &&
    recurring.interval === (term === "yearly" ? "year" : "month");
}

function priceMismatch(price: JsonObject | null, expected: CheckoutPrice, term: CheckoutTerm, live: boolean, productId: string) {
  if (!price || price.object !== "price" || price.id !== expected.priceId) return "unreadable";
  if (price.active !== true) return "inactive";
  if (price.livemode !== live) return "livemode";
  if (!priceType(price, term)) return term === "lifetime" ? "not_one_time" : "interval";
  if (price.currency !== "usd") return "currency";
  const product = typeof price.product === "string" ? price.product : object(price.product)?.id;
  if (product !== productId) return "product";
  if (price.unit_amount !== expected.amountMinor) return "amount_differs_from_STRIPE_PRICE_AMOUNT_MINOR";
  return null;
}

/** Exactly one line of Still's product at a Price this server accepts. With a recorded Price the line
 * must carry exactly that Price and amount; without one (an operation from before prices were recorded)
 * the active or a retired Price at its own unit amount. The subtotal always equals that unit amount. */
function lineItems(value: unknown, config: Readonly<ManagedCheckoutConfig>, row: JsonObject, expected: CheckoutPrice | null | undefined, term: CheckoutTerm = "lifetime"): JsonObject | null {
  const list = object(value);
  if (list?.object !== "list" || list.has_more !== false || !Array.isArray(list.data) || list.data.length !== 1) return null;
  const line = object(list.data[0]);
  const price = object(line?.price);
  const product = object(price?.product);
  const valid = line?.object === "item" && line.quantity === 1 && line.currency === "usd" &&
    line.amount_subtotal === row.amount_subtotal && line.amount_total === row.amount_total &&
    price?.object === "price" && (term === "lifetime" ? accepted(config, price.id) :
      !!config.recurringPrices && config.recurringPrices[term].priceId === price.id &&
      config.recurringPrices[term].amountMinor === price.unit_amount) && price.currency === "usd" && price.livemode === MODES[config.environment].live &&
    priceType(price, term) && positiveAmount(price.unit_amount) && price.unit_amount === row.amount_subtotal &&
    (!expected || (price.id === expected.priceId && price.unit_amount === expected.amountMinor && expected.currency === "usd")) &&
    product?.object === "product" && product.id === config.productId && product.livemode === MODES[config.environment].live;
  return valid ? price : null;
}

export type SessionOwnership = "still" | "foreign" | "unknown";
/** Ownership only, never a purchase binding. A Session is Still's when any line carries one of Still's
 * Prices (active or retired) or its product. Still creates exactly one such line, so a Session whose visible lines carry neither can
 * never be a Still purchase (the strict lineItems check would refuse it anyway). An unreadable list is
 * unknown, so a transient provider failure is retried instead of being acknowledged. */
function ownership(value: unknown, config: Readonly<ManagedCheckoutConfig>): SessionOwnership {
  const list = object(value);
  if (list?.object !== "list" || typeof list.has_more !== "boolean" || !Array.isArray(list.data)) return "unknown";
  for (const entry of list.data) {
    const price = object(object(entry)?.price);
    const product = typeof price?.product === "string" ? price.product : object(price?.product)?.id;
    if (accepted(config, price?.id) || product === config.productId) return "still";
  }
  return "foreign";
}

export class ManagedCheckout {
  private readonly config: Readonly<ManagedCheckoutConfig>;
  readonly subscriptions: StripeSubscriptions;
  private readonly timeoutMs: number;
  private readonly mode: CheckoutMode;
  private accountConfirmedUntil = Number.NEGATIVE_INFINITY;
  private readonly priceConfirmedUntil = new Map<CheckoutTerm, number>();

  constructor(config: ManagedCheckoutConfig, private readonly fetcher: typeof fetch = fetch, timeoutMs = 8000,
    private readonly clock: () => number = () => performance.now()) {
    if ((config.environment !== "sandbox" && config.environment !== "production") ||
      !MODES[config.environment].key.test(config.stripeSecretKey) ||
      !/^price_[A-Za-z0-9]{1,200}$/.test(config.priceId) ||
      !Number.isSafeInteger(config.priceAmountMinor) || config.priceAmountMinor <= 0 || config.priceAmountMinor > MAX_PRICE_AMOUNT_MINOR ||
      !Array.isArray(config.retiredPriceIds) || config.retiredPriceIds.length > 32 ||
      config.retiredPriceIds.some((id, index) => typeof id !== "string" || !/^price_[A-Za-z0-9]{1,200}$/.test(id) ||
        id === config.priceId || config.retiredPriceIds.indexOf(id) !== index) ||
      !/^prod_[A-Za-z0-9]{1,200}$/.test(config.productId) ||
      !/^acct_[A-Za-z0-9]{1,200}$/.test(config.stripeAccountId) ||
      !/^[A-Za-z0-9_-]{1,1024}$/.test(config.revenueCatStripePublicKey) ||
      /^(?:appl_|goog_|amzn_|sk_|rk_|pk_)/.test(config.revenueCatStripePublicKey) ||
      !returnUrl(config.successUrl) || !returnUrl(config.cancelUrl) ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 8000) throw new Error(config.environment === "sandbox" ? "qa_checkout_unconfigured" : "checkout_unconfigured");
    const prices = config.recurringPrices;
    if (prices && ([prices.monthly, prices.yearly].some(price => !price || typeof price.priceId !== "string" ||
      !/^price_[A-Za-z0-9]{1,200}$/.test(price.priceId) || accepted(config, price.priceId) || price.currency !== "usd" ||
      !positiveAmount(price.amountMinor) || price.amountMinor > MAX_PRICE_AMOUNT_MINOR) ||
      prices.monthly.priceId === prices.yearly.priceId)) throw new Error("Invalid subscription price");
    this.config = Object.freeze({ ...config, ...(prices ? { recurringPrices: Object.freeze({
      monthly: Object.freeze({ ...prices.monthly }), yearly: Object.freeze({ ...prices.yearly }),
    }) } : {}), retiredPriceIds: Object.freeze([...config.retiredPriceIds]) });
    this.timeoutMs = timeoutMs;
    this.mode = MODES[this.config.environment];
    this.subscriptions = new StripeSubscriptions(this.config, async (path, method, body) => {
      if (!await this.accountMatches()) return null;
      return this.request("https://api.stripe.com/v1/" + path, { headers: this.stripeHeaders(), method, body });
    });
  }

  private async request(url: string, init: RequestInit, acknowledge = false, deadline?: number): Promise<unknown> {
    const remaining = deadline === undefined ? this.timeoutMs : Math.min(this.timeoutMs, Math.ceil(deadline - performance.now()));
    if (remaining <= 0) return null;
    const controller = new AbortController();
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        if (activeReader) void activeReader.cancel().catch(() => {});
        resolve(null);
      }, remaining);
    });
    try {
      return await Promise.race([expired, (async () => {
        const response = await this.fetcher(url, { ...init, redirect: "error", signal: controller.signal });
        if (!response.ok || response.redirected) {
          if (response.body) void response.body.cancel().catch(() => {});
          return null;
        }
        if (!response.body) return acknowledge ? true : null;
        const length = response.headers.get("content-length");
        if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES)) {
          void response.body.cancel().catch(() => {}); return null;
        }
        const reader = response.body.getReader();
        activeReader = reader;
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > MAX_RESPONSE_BYTES) { void reader.cancel().catch(() => {}); return null; }
            if (!acknowledge) chunks.push(value);
          }
          if (acknowledge) return true;
          const bytes = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
          return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
        } finally { activeReader = undefined; reader.releaseLock(); }
      })()]);
    } catch { return null; }
    finally { if (timer !== undefined) clearTimeout(timer); controller.abort(); }
  }

  /** The Price every NEW checkout uses. The claim records it on the operation before the provider POST. */
  get activePrice(): CheckoutPrice {
    return Object.freeze({ priceId: this.config.priceId, amountMinor: this.config.priceAmountMinor, currency: "usd" });
  }

  get environment(): CheckoutEnvironment { return this.config.environment; }
  priceForTerm(term: CheckoutTerm): CheckoutPrice | undefined {
    return term === "lifetime" ? this.activePrice : this.config.recurringPrices?.[term];
  }

  private stripeHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${this.config.stripeSecretKey}`, "Stripe-Version": STRIPE_API_VERSION };
  }

  private lineItems(id: string, deadline?: number): Promise<unknown> {
    return this.request(`${STRIPE}/${id}/line_items?limit=2&expand%5B%5D=data.price.product`, { headers: this.stripeHeaders() }, false, deadline);
  }

  // `items` reuses a line-item list this request already read for ownership instead of reading it twice.
  private async readSession(operation: CheckoutOperation, id: string, accountVerified = false, deadline?: number, items?: unknown): Promise<{ readonly row: JsonObject; readonly price: JsonObject } | null> {
    return (await this.inspectSession(operation, id, accountVerified, deadline, items)).read;
  }

  /** The verified Session, or, when it is provably this operation's own Session but its Price or amount
   * disagrees with what this operation accepts, `mismatched` with the bound row (never fulfillable). */
  private async inspectSession(operation: CheckoutOperation, id: string, accountVerified = false, deadline?: number, items?: unknown):
    Promise<{ readonly read: { readonly row: JsonObject; readonly price: JsonObject } | null; readonly mismatched: JsonObject | null }> {
    const none = { read: null, mismatched: null };
    if (!accountVerified && !await this.accountMatches(deadline)) return none;
    const bound = boundSession(await this.request(`${STRIPE}/${id}`, { headers: this.stripeHeaders() }, false, deadline), operation, this.mode, id);
    if (!bound) return none;
    const row = session(bound, operation, this.mode, id);
    const list = items !== undefined ? items : await this.lineItems(id, deadline);
    const price = row && lineItems(list, this.config, row, operation.price, operation.term);
    if (row && price) return { read: { row, price }, mismatched: null };
    // A wrong recorded amount is visible on the Session itself; a wrong line only on a readable list.
    return { read: null, mismatched: !row || readableLines(list) ? bound : null };
  }

  /** A Session this server will never fulfil (Price or amount mismatch). Unpaid, it is closed: an open
   * one is expired first, so no payment can follow, and the operation releases the holder's single
   * open checkout. Paid or pending stays unknown for an operator: never granted, never closed. */
  private async closeMismatched(row: JsonObject, operation: CheckoutOperation, deadline: number): Promise<SessionRecovery> {
    const id = row.id as string;
    const expired = (value: JsonObject | null) => value?.status === "expired" && value.payment_status === "unpaid";
    if (expired(row)) return { status: "recovered", sessionId: id, paymentState: "expired_unpaid" };
    if (row.status !== "open" || row.payment_status !== "unpaid") return { status: "unknown", sessionId: id };
    // https://docs.stripe.com/api/checkout/sessions/expire: only an open Session can be expired, after
    // which it cannot be paid. This never creates a Session or a payment.
    const reply = boundSession(await this.request(`${STRIPE}/${id}/expire`, { method: "POST", headers: this.stripeHeaders() }, false, deadline), operation, this.mode, id);
    return expired(reply) ? { status: "recovered", sessionId: id, paymentState: "expired_unpaid" } : { status: "unknown", sessionId: id };
  }

  /** One GET of the Session's line items. Decides only whether a webhook Session can be Still's;
   * fulfilment still re-reads and strictly verifies the Session before anything is recorded. */
  async readSessionOwnership(sessionId: string): Promise<SessionOwnership> {
    if (!this.mode.sessionId.test(sessionId)) return "unknown";
    return ownership(await this.lineItems(sessionId, performance.now() + this.timeoutMs), this.config);
  }

  // Check only our configured merchant. Never send a customer or operation.
  verifyMerchant(): Promise<boolean> { return this.accountMatches(); }

  /**
   * The active Price as Stripe reports it (https://docs.stripe.com/api/prices/retrieve) matches
   * configuration: active, live mode, one-time, usd, Still's product and exactly the configured amount.
   * The route calls this before the one-way creation claim, so a wrong STRIPE_PRICE_AMOUNT_MINOR (or a
   * Price ID of another product, currency or type) refuses the checkout without recording anything.
   * The configured amount is compared, not taken from this read: two independent sources must agree,
   * and the browser label is checked against the same configured amount. A match is reused for ten
   * minutes like the account check (a Stripe Price's amount never changes); a failure never is.
   */
  async verifyActivePrice(deadline?: number, term: CheckoutTerm = "lifetime"): Promise<boolean> {
    const expected = this.priceForTerm(term);
    if (!expected) return false;
    if (this.clock() < (this.priceConfirmedUntil.get(term) ?? -Infinity)) return true;
    const price = object(await this.request(`https://api.stripe.com/v1/prices/${expected.priceId}`, { headers: this.stripeHeaders() }, false, deadline));
    const failed = priceMismatch(price, expected, term, this.mode.live, this.config.productId);
    if (failed === null) { this.priceConfirmedUntil.set(term, this.clock() + ACCOUNT_CHECK_REUSE_MS); return true; }
    // A fixed reason only: no Price ID, amount, status or provider body. "unreadable" covers a missing
    // Price (404), a refused key and a Stripe outage alike: the reply is not read for a reason.
    if (failed === "unreadable") console.error("checkout refused: the active Stripe Price could not be read", { reason: failed });
    else console.error("checkout refused: the active Stripe Price does not match configuration", { reason: failed });
    return false;
  }

  private async accountMatches(deadline?: number): Promise<boolean> {
    if (this.clock() < this.accountConfirmedUntil) return true;
    const account = object(await this.request("https://api.stripe.com/v1/account", { headers: this.stripeHeaders() }, false, deadline));
    const matches = account?.object === "account" && account.id === this.config.stripeAccountId;
    if (matches) this.accountConfirmedUntil = this.clock() + ACCOUNT_CHECK_REUSE_MS;
    return matches;
  }

  private recovery(row: JsonObject): SessionRecovery {
    if (row.status === "open" && row.payment_status === "unpaid" && checkoutUrl(row.url, row.id as string)) {
      return { status: "created", sessionId: row.id as string, checkoutUrl: row.url, subtotalMinor: row.amount_subtotal as number };
    }
    const paymentState = row.status === "complete" && row.payment_status === "paid" ? "paid" :
      row.status === "expired" && row.payment_status === "unpaid" ? "expired_unpaid" :
      row.status === "complete" && row.payment_status === "unpaid" ? "payment_pending" : null;
    return paymentState ? { status: "recovered", sessionId: row.id as string, paymentState } : { status: "unknown", sessionId: row.id as string };
  }

  // After the ledger's one-way creation claim, routes use ONLY these GET methods.
  // Replaying createCheckout could create a second Session after Stripe prunes its
  // idempotency cache. Unknown/absence never releases the claim for another POST.
  async recoverCheckout(operation: CheckoutOperation, boundSessionId: string): Promise<CheckoutRecovery> {
    if (!binding(operation) || !this.mode.sessionId.test(boundSessionId)) return { status: "unknown" };
    const frozen = freeze(operation);
    const deadline = performance.now() + this.timeoutMs;
    const { read, mismatched } = await this.inspectSession(frozen, boundSessionId, false, deadline);
    if (read) return this.recovery(read.row);
    return mismatched ? this.closeMismatched(mismatched, frozen, deadline) : { status: "unknown", sessionId: boundSessionId };
  }

  async recoverUnknownCheckout(operation: CheckoutOperation, creationStartedAtMs: number): Promise<CheckoutRecovery> {
    const now = Date.now();
    // This timestamp comes from the persisted server claim, never a client request.
    // Age does not widen the bounded window: old unresolved purchases stay recoverable.
    if (!binding(operation) || !Number.isSafeInteger(creationStartedAtMs) || creationStartedAtMs <= 0 || creationStartedAtMs > now) {
      return { status: "unknown" };
    }
    const frozen = freeze(operation);
    const deadline = performance.now() + this.timeoutMs;
    if (!await this.accountMatches(deadline)) return { status: "unknown" };
    const lower = Math.max(0, Math.floor(creationStartedAtMs / 1000) - 300);
    const upper = Math.floor(creationStartedAtMs / 1000) + 300;
    const seen = new Set<string>();
    const matches: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      const query = new URLSearchParams({ "created[gte]": String(lower), "created[lte]": String(upper), limit: "100" });
      if (cursor) query.set("starting_after", cursor);
      const list = object(await this.request(`${STRIPE}?${query}`, { headers: this.stripeHeaders() }, false, deadline));
      if (list?.object !== "list" || list.url !== "/v1/checkout/sessions" || typeof list.has_more !== "boolean" ||
        !Array.isArray(list.data) || list.data.length > 100) return { status: "unknown" };
      for (const value of list.data) {
        const row = object(value);
        if (!row || row.object !== "checkout.session" || row.livemode !== this.mode.live || typeof row.id !== "string" ||
          !this.mode.sessionId.test(row.id) || seen.has(row.id) || typeof row.created !== "number" ||
          !Number.isSafeInteger(row.created) || row.created < lower || row.created > upper) return { status: "unknown" };
        seen.add(row.id);
        cursor = row.id;
        if (row.client_reference_id === frozen.holderId && object(row.metadata)?.operation_id === frozen.operationId) matches.push(row.id);
      }
      if (matches.length > 1 || (list.has_more && (list.data.length === 0 || page === 3))) return { status: "unknown" };
      if (!list.has_more) {
        // Every page of the window was read and none is this operation's: no Session exists. Only
        // once the creation window has long passed is that final (a claim whose single POST Stripe
        // refused); before then a Session may still appear, so it stays unknown.
        if (matches.length === 0 && now - creationStartedAtMs >= ABSENT_AFTER_CLAIM_MS) return { status: "absent" };
        if (matches.length !== 1) return { status: "unknown" };
        const { read, mismatched } = await this.inspectSession(frozen, matches[0]!, true, deadline);
        if (read) return this.recovery(read.row);
        return mismatched ? this.closeMismatched(mismatched, frozen, deadline) : { status: "unknown", sessionId: matches[0]! };
      }
    }
    return { status: "unknown" };
  }

  /** Canonical Charge -> PaymentIntent -> unique managed Session. Snapshot metadata is
   * never a purchase binding; refunds do not import receipts or authorize access. Ownership is
   * decided first, from canonical reads only: a Charge with no PaymentIntent, a PaymentIntent with
   * no Checkout Session, or a Session without Still's Price or product is "foreign". A Still-priced
   * Session that lacks Still's operation binding stays "unknown" (retried), never dropped. */
  async readChargeRefund(chargeId: string): Promise<ChargeRefund> {
    const unknown = { status: "unknown" } as const, foreign = { status: "foreign" } as const;
    if (!/^ch_[A-Za-z0-9]{1,200}$/.test(chargeId)) return unknown;
    const deadline = performance.now() + this.timeoutMs;
    if (!await this.accountMatches(deadline)) return unknown;
    const charge = object(await this.request(`https://api.stripe.com/v1/charges/${chargeId}`, { headers: this.stripeHeaders() }, false, deadline));
    if (!charge || charge.object !== "charge" || charge.id !== chargeId || charge.livemode !== this.mode.live) return unknown;
    // Every Still purchase is a Checkout Session payment, which always has a PaymentIntent.
    if (charge.payment_intent === null) return foreign;
    if (typeof charge.payment_intent !== "string" || !/^pi_[A-Za-z0-9]{1,200}$/.test(charge.payment_intent)) return unknown;
    const query = new URLSearchParams({ payment_intent: charge.payment_intent, limit: "2" });
    const list = object(await this.request(`${STRIPE}?${query}`, { headers: this.stripeHeaders() }, false, deadline));
    if (list?.object !== "list" || list.url !== "/v1/checkout/sessions" || list.has_more !== false || !Array.isArray(list.data)) return unknown;
    if (list.data.length === 0) {
      // A renewal invoice has a PaymentIntent but no payment-mode Checkout Session.
      if (!this.config.recurringPrices) return foreign;
      try {
        const sub = await this.subscriptions.subscriptionForPayment(charge.payment_intent);
        return sub ? { status: "subscription", subscriptionId: sub } : foreign;
      } catch { return unknown; }
    }
    if (list.data.length !== 1) return unknown;
    const hint = object(list.data[0]);
    if (typeof hint?.id !== "string" || !this.mode.sessionId.test(hint.id) || hint.object !== "checkout.session" || hint.livemode !== this.mode.live ||
      hint.payment_intent !== charge.payment_intent) return unknown;
    const items = await this.lineItems(hint.id, deadline);
    const owner = ownership(items, this.config);
    if (owner === "foreign") return foreign;
    if (owner !== "still") return unknown;
    const operationId = object(hint.metadata)?.operation_id, holderId = hint.client_reference_id;
    if (typeof operationId !== "string" || !UUID.test(operationId) || typeof holderId !== "string" || !UUID.test(holderId)) return unknown;
    if (charge.currency !== "usd" || charge.paid !== true || charge.status !== "succeeded" || !positiveAmount(charge.amount) ||
      typeof charge.amount_refunded !== "number" || !Number.isSafeInteger(charge.amount_refunded) || charge.amount_refunded < 0 ||
      charge.amount_refunded > (charge.amount as number) || typeof charge.refunded !== "boolean" ||
      charge.refunded !== (charge.amount_refunded === charge.amount)) return unknown;
    // The refund route compares the Session's Price with the operation's recorded Price afterwards.
    const read = await this.readSession({ operationId, holderId, price: null }, hint.id, true, deadline, items);
    const row = read?.row;
    if (!read || !row || row.payment_intent !== charge.payment_intent || row.status !== "complete" || row.payment_status !== "paid" ||
      row.amount_total !== charge.amount || typeof row.created !== "number" || !Number.isSafeInteger(row.created) || row.created <= 0 ||
      !Number.isSafeInteger(row.created * 1000)) return unknown;
    return { status: charge.refunded ? "full_refund" : charge.amount_refunded > 0 ? "partial_refund" : "not_refunded",
      operationId, holderId, sessionId: row.id as string, paymentIntentId: charge.payment_intent, createdAtMs: row.created * 1000,
      priceId: read.price.id as string, amountMinor: row.amount_subtotal as number };
  }

  /** Single initial dispatch by the SQL claim winner. Retries always use the GET recovery methods. */
  async createCheckout(operation: CheckoutOperation, creationStartedAtMs: number): Promise<CheckoutCreated | CheckoutRecovered | CheckoutUnknown | Unavailable> {
    if (!binding(operation)) return { status: "unavailable" };
    // A new Session always uses the active Price. The claim recorded that Price on the operation; a
    // different recorded Price (impossible unless the caller is wrong) is refused before any POST.
    const price = this.priceForTerm(operation.term ?? "lifetime");
    if (!price) return { status: "unavailable" };
    if (operation.price && (operation.price.priceId !== price.priceId || operation.price.amountMinor !== price.amountMinor)) return { status: "unavailable" };
    if (!freshCreationClaim(creationStartedAtMs)) return { status: "unknown" };
    // Copy before awaiting: the caller cannot mutate an identity binding mid-request.
    const frozen = Object.freeze({ ...freeze(operation), price });
    if (!await this.accountMatches()) return { status: "unavailable" };
    if (!freshCreationClaim(creationStartedAtMs)) return { status: "unknown" };
    const body = new URLSearchParams({
      mode: frozen.term && frozen.term !== "lifetime" ? "subscription" : "payment", "line_items[0][price]": price.priceId, "line_items[0][quantity]": "1",
      "managed_payments[enabled]": "true", client_reference_id: frozen.holderId,
      "metadata[operation_id]": frozen.operationId,
      success_url: this.config.successUrl, cancel_url: this.config.cancelUrl,
    });
    // The create reply carries the Session's line items with their Price and product, so the new
    // Session is verified from this one reply instead of two read-backs (#612). Recovery of an
    // existing Session still reads it back (readSession).
    if (frozen.term && frozen.term !== "lifetime") body.set("subscription_data[metadata][operation_id]", frozen.operationId);
    body.append("expand[]", "line_items");
    body.append("expand[]", "line_items.data.price.product");
    const reply = boundSession(await this.request(STRIPE, { method: "POST", headers: {
      ...this.stripeHeaders(), "Content-Type": "application/x-www-form-urlencoded",
      "Idempotency-Key": `${this.mode.idempotency}${frozen.operationId}`,
    }, body }), frozen, this.mode);
    // Once POST is dispatched, rejection/timeout cannot prove Stripe did not create
    // a Session. Keep the operation claimed, including its verified ID when known.
    if (!reply) return { status: "unknown" };
    const created = session(reply, frozen, this.mode);
    // Same strict line-item check as a read-back: exactly Still's one product at the active Price and
    // its configured amount. Only a reply that omits the expanded list falls back to one line-item read.
    const items = object(reply.line_items) ? reply.line_items : await this.lineItems(reply.id as string);
    if (created && lineItems(items, this.config, created, price, frozen.term)) return this.recovery(created);
    // A Session at another amount than configured (the pre-claim Price check normally prevents this) is
    // never handed to the customer: it is expired and the operation closes unpaid. Otherwise retain the
    // verified provider ID after a lost POST acknowledgement; recovery never authorizes access,
    // releases an unknown operation or chooses a fresh idempotency key.
    if (!created || readableLines(items)) return this.closeMismatched(reply, frozen, performance.now() + this.timeoutMs);
    return { status: "unknown", sessionId: reply.id as string };
  }

  async paidSubscription(operation: CheckoutOperation, sessionId: string, creationStartedAtMs?: number): Promise<WebBinding> {
    if (!binding(operation) || !this.mode.sessionId.test(sessionId) || !operation.term || operation.term === "lifetime") {
      throw new Error("Invalid subscription checkout");
    }
    const frozen = freeze(operation), term = operation.term;
    const row = (await this.readSession(frozen, sessionId, false, performance.now() + this.timeoutMs))?.row;
    if (!row || row.status !== "complete" || row.payment_status !== "paid") throw new Error("Subscription payment unavailable");
    if (creationStartedAtMs !== undefined && (!Number.isSafeInteger(creationStartedAtMs) || creationStartedAtMs <= 0 ||
      creationStartedAtMs > Date.now() || typeof row.created !== "number" || !Number.isSafeInteger(row.created) || row.created <= 0 ||
      Math.abs(row.created - Math.floor(creationStartedAtMs / 1000)) > 300)) throw new Error("Subscription creation window mismatch");
    return { operation_id: frozen.operationId, stripe_session_id: sessionId, term,
      subscription_id: subscriptionId(row.subscription), customer_id: customerId(row.customer) };
  }

  async trackSubscription(holder: string, subscription: string): Promise<boolean> {
    if (!UUID.test(holder)) return false;
    return await this.request(RECEIPTS, { method: "POST", headers: {
      "Content-Type": "application/json", "X-Platform": "stripe",
      Authorization: `Bearer ${this.config.revenueCatStripePublicKey}`,
    }, body: JSON.stringify({ fetch_token: subscriptionId(subscription), app_user_id: holder }) }, true) === true;
  }

  // A successful import is only a tracking acknowledgement. The caller must independently
  // reconcile RevenueCat's canonical purchase in this environment before issuing any access proof.
  async trackCompletedPurchase(operation: CheckoutOperation, sessionId: string): Promise<{ readonly status: "tracked" } | Unavailable> {
    if (!binding(operation) || (operation.term && operation.term !== "lifetime") || !this.mode.sessionId.test(sessionId)) return { status: "unavailable" };
    const frozen = freeze(operation);
    const deadline = performance.now() + this.timeoutMs;
    const row = (await this.readSession(frozen, sessionId, false, deadline))?.row;
    if (!row || row.status !== "complete" || row.payment_status !== "paid" || typeof row.payment_intent !== "string" ||
      !/^pi_[A-Za-z0-9]{1,200}$/.test(row.payment_intent)) return { status: "unavailable" };
    // Checkout Sessions retain paid status after refund. Canonical PaymentIntent/Charge
    // readback blocks already-refunded receipts before import, independently of webhook order.
    // A refund arriving AFTER this read remains a distributed provider consistency gate.
    const intent = object(await this.request(`https://api.stripe.com/v1/payment_intents/${row.payment_intent}`, { headers: this.stripeHeaders() }, false, deadline));
    if (!intent || intent.object !== "payment_intent" || intent.id !== row.payment_intent || intent.livemode !== this.mode.live ||
      intent.currency !== "usd" || intent.amount !== row.amount_total || intent.status !== "succeeded" ||
      typeof intent.latest_charge !== "string" || !/^ch_[A-Za-z0-9]{1,200}$/.test(intent.latest_charge)) return { status: "unavailable" };
    const charge = object(await this.request(`https://api.stripe.com/v1/charges/${intent.latest_charge}`, { headers: this.stripeHeaders() }, false, deadline));
    if (!charge || charge.object !== "charge" || charge.id !== intent.latest_charge || charge.payment_intent !== intent.id ||
      charge.livemode !== this.mode.live || charge.currency !== "usd" || charge.paid !== true || charge.amount !== row.amount_total ||
      typeof charge.amount_refunded !== "number" || !Number.isSafeInteger(charge.amount_refunded) || charge.amount_refunded < 0 ||
      charge.amount_refunded > (charge.amount as number) || typeof charge.refunded !== "boolean" ||
      charge.refunded !== (charge.amount_refunded === charge.amount) || charge.refunded) return { status: "unavailable" };
    const imported = await this.request(RECEIPTS, { method: "POST", headers: {
      "Content-Type": "application/json", "X-Platform": "stripe",
      Authorization: `Bearer ${this.config.revenueCatStripePublicKey}`,
    }, body: JSON.stringify({ fetch_token: sessionId, app_user_id: frozen.holderId }) }, true, deadline);
    return imported !== null ? { status: "tracked" } : { status: "unavailable" };
  }
}
