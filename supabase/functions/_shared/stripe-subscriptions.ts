import type { ManagedCheckoutConfig, RecurringTerm } from "./managed-checkout.ts";
import { isUuid } from "./types.ts";

export interface WebBinding {
  readonly operation_id: string;
  readonly stripe_session_id: string;
  readonly subscription_id: string;
  readonly customer_id: string;
  readonly term: RecurringTerm;
}
type Row = Record<string, unknown>;
function invalid(): never { throw new Error("Web subscription unavailable"); }
function row(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Row;
}
function one(value: unknown, latest = false): Row {
  const list = row(value);
  if (list.object !== "list" || typeof list.has_more !== "boolean" || (!latest && list.has_more) ||
    !Array.isArray(list.data) || list.data.length !== 1) invalid();
  return row(list.data[0]);
}
function id(value: unknown, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) invalid();
  return value;
}
function positive(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) invalid();
  return value;
}
export const subscriptionId = (value: unknown) => id(value, /^sub_[a-zA-Z0-9]{1,200}$/);
export const customerId = (value: unknown) => id(value, /^cus_[a-zA-Z0-9]{1,200}$/);
const states = ["active", "past_due", "unpaid", "canceled", "paused", "incomplete", "incomplete_expired"];

/** Fixed Stripe API paths only. The checkout transport pins the account, secret, mode and version. */
export class StripeSubscriptions {
  private readonly live: boolean;
  constructor(private readonly config: ManagedCheckoutConfig,
    private readonly request: (path: string, method?: "POST" | "DELETE", body?: URLSearchParams) => Promise<unknown>) {
    this.live = config.environment === "production";
  }

  private verify(value: unknown, sub: string, binding?: WebBinding) {
    const current = row(value);
    const customer = customerId(current.customer), operation = row(current.metadata).operation_id;
    if (current.object !== "subscription" || current.id !== sub || current.livemode !== this.live ||
      typeof operation !== "string" || !isUuid(operation) || typeof current.status !== "string" || !states.includes(current.status) ||
      typeof current.cancel_at_period_end !== "boolean" ||
      (binding && (binding.subscription_id !== sub || binding.operation_id !== operation || binding.customer_id !== customer))) invalid();
    const item = one(current.items), price = row(item.price), recurring = row(price.recurring);
    const term = recurring.interval === "month" ? "monthly" : recurring.interval === "year" ? "yearly" : invalid();
    const expected = this.config.recurringPrices?.[term];
    if (!expected || (binding && binding.term !== term) || item.object !== "subscription_item" || item.quantity !== 1 ||
      positive(item.current_period_start) >= positive(item.current_period_end) || recurring.interval_count !== 1 ||
      price.object !== "price" || price.type !== "recurring" || price.livemode !== this.live || price.currency !== "usd" ||
      price.id !== expected.priceId || price.unit_amount !== expected.amountMinor || price.product !== this.config.productId) invalid();
    return { current, expected, customer, operation, end: positive(item.current_period_end) };
  }

  /** In dunning, current_period_end may already point into a new, unpaid period. Only a paid
   * invoice can advance the right. A paid invoice remains paid after a refund, so read the charge. */
  async read(binding: WebBinding) {
    const sub = subscriptionId(binding.subscription_id);
    const { current, expected, customer, end } = this.verify(await this.request("subscriptions/" + sub), sub, binding);
    const invoice = one(await this.request("invoices?subscription=" + sub + "&status=paid&limit=1&expand%5B%5D=data.payments"), true);
    const parent = row(invoice.parent), line = one(invoice.lines), details = row(row(line.pricing).price_details);
    if (invoice.object !== "invoice" || invoice.livemode !== this.live || invoice.status !== "paid" ||
      invoice.customer !== customer || invoice.currency !== "usd" || positive(invoice.amount_paid) < expected.amountMinor ||
      parent.type !== "subscription_details" || row(parent.subscription_details).subscription !== sub ||
      line.object !== "line_item" || line.quantity !== 1 || details.price !== expected.priceId || details.product !== this.config.productId) invalid();
    const period = row(line.period), start = positive(period.start), paidUntil = positive(period.end);
    if (paidUntil <= start || paidUntil > end || !Number.isSafeInteger(paidUntil * 1000)) invalid();
    const payment = one(invoice.payments), source = row(payment.payment);
    if (payment.object !== "invoice_payment" || payment.status !== "paid" || source.type !== "payment_intent") invalid();
    const pi = id(source.payment_intent, /^pi_[A-Za-z0-9]{1,200}$/);
    const intent = row(await this.request("payment_intents/" + pi));
    if (intent.object !== "payment_intent" || intent.id !== pi || intent.livemode !== this.live ||
      intent.customer !== customer || intent.status !== "succeeded" || intent.amount !== invoice.amount_paid || intent.currency !== "usd") invalid();
    const chargeId = id(intent.latest_charge, /^ch_[A-Za-z0-9]{1,200}$/);
    const charge = row(await this.request("charges/" + chargeId));
    if (charge.object !== "charge" || charge.id !== chargeId || charge.livemode !== this.live || charge.payment_intent !== pi ||
      charge.customer !== customer || charge.status !== "succeeded" || charge.paid !== true || charge.amount !== invoice.amount_paid ||
      charge.currency !== "usd" || typeof charge.amount_refunded !== "number" || !Number.isSafeInteger(charge.amount_refunded) ||
      charge.amount_refunded < 0 || charge.amount_refunded > positive(charge.amount) || typeof charge.refunded !== "boolean" ||
      charge.refunded !== (charge.amount_refunded === charge.amount)) invalid();
    const retry = current.status === "past_due" || current.status === "unpaid";
    const renewing = (current.status === "active" || retry) && !current.cancel_at_period_end && current.cancel_at === null;
    const ends = Math.min(paidUntil, current.cancel_at == null ? paidUntil : positive(current.cancel_at),
      current.ended_at == null ? paidUntil : positive(current.ended_at));
    const active = (current.status === "active" || retry) && !charge.refunded && start * 1000 <= Date.now() && ends * 1000 > Date.now();
    return { start: start * 1000, expires: ends * 1000, renewing, retry, active, refunded: charge.refunded };
  }

  /** Find a renewal refund's subscription from Stripe, never from webhook metadata. */
  async subscriptionForPayment(intent: string): Promise<string | null> {
    id(intent, /^pi_[A-Za-z0-9]{1,200}$/);
    const list = row(await this.request("invoice_payments?" + new URLSearchParams({
      "payment[type]": "payment_intent", "payment[payment_intent]": intent, limit: "2", "expand[]": "data.invoice",
    })));
    if (list.object === "list" && list.has_more === false && Array.isArray(list.data) && !list.data.length) return null;
    const entry = one(list), invoice = row(entry.invoice);
    if (entry.object !== "invoice_payment" || row(entry.payment).payment_intent !== intent ||
      invoice.object !== "invoice" || invoice.livemode !== this.live) invalid();
    if (invoice.parent == null || row(invoice.parent).type !== "subscription_details") return null;
    return subscriptionId(row(row(invoice.parent).subscription_details).subscription);
  }

  async cancel(subscription: string, immediate: boolean) {
    const sub = subscriptionId(subscription), path = "subscriptions/" + sub;
    const before = this.verify(await this.request(path), sub);
    if (before.current.status === "canceled" || (!immediate && before.current.cancel_at_period_end === true)) return;
    const after = this.verify(await this.request(path, immediate ? "DELETE" : "POST",
      immediate ? undefined : new URLSearchParams({ cancel_at_period_end: "true" })), sub);
    if (after.customer !== before.customer || after.operation !== before.operation ||
      (after.current.status !== "canceled" && (immediate || after.current.cancel_at_period_end !== true))) invalid();
  }

  async portal(binding: WebBinding): Promise<string> {
    const sub = subscriptionId(binding.subscription_id);
    const { customer } = this.verify(await this.request("subscriptions/" + sub), sub, binding);
    const session = row(await this.request("billing_portal/sessions", "POST",
      new URLSearchParams({ customer, return_url: this.config.cancelUrl })));
    if (session.object !== "billing_portal.session" || session.livemode !== this.live || session.customer !== customer) invalid();
    return id(session.url, /^https:\/\/billing\.stripe\.com\/p\/session\/[a-zA-Z0-9_-]{1,2048}$/);
  }
}
