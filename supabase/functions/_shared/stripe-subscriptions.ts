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
function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) invalid();
  return value;
}
function positive(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) invalid();
  return value;
}
export const subscriptionId = (value: unknown) => id(value, /^sub_[a-zA-Z0-9]{1,200}$/);
export const customerId = (value: unknown) => id(value, /^cus_[a-zA-Z0-9]{1,200}$/);
const MAX_INVOICE_CHAIN = 4;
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
    const term: RecurringTerm = recurring.interval === "month" ? "monthly" : recurring.interval === "year" ? "yearly" : invalid();
    const expected = this.config.recurringPrices?.[term];
    const start = positive(item.current_period_start), end = positive(item.current_period_end);
    if (!expected || item.object !== "subscription_item" || item.quantity !== 1 ||
      start > end || (start === end && current.status !== "canceled") || recurring.interval_count !== 1 ||
      price.object !== "price" || price.type !== "recurring" || price.livemode !== this.live || price.currency !== "usd" ||
      price.id !== expected.priceId || price.unit_amount !== expected.amountMinor || price.product !== this.config.productId) invalid();
    return { current, term, customer, operation, start, end, itemId: id(item.id, /^si_[A-Za-z0-9]{1,200}$/) };
  }

  private invoiceLine(value: unknown, sub: string, item: string) {
    const line = row(value), parent = row(line.parent), meta = row(parent.subscription_item_details);
    const price = row(row(line.pricing).price_details), period = row(line.period);
    const term = (["monthly", "yearly"] as const).find(t => this.config.recurringPrices?.[t].priceId === price.price);
    const amount = integer(line.amount), start = positive(period.start), end = positive(period.end);
    if (!term || !this.config.recurringPrices || line.object !== "line_item" || line.quantity !== 1 || line.currency !== "usd" ||
      price.product !== this.config.productId || parent.type !== "subscription_item_details" || meta.subscription !== sub ||
      meta.subscription_item !== item || typeof meta.proration !== "boolean" || start >= end || !Number.isSafeInteger(end * 1000)) invalid();
    const full = this.config.recurringPrices[term].amountMinor;
    if (meta.proration ? Math.abs(amount) > full : amount !== full) invalid();
    return { id: id(line.id, /^il_[A-Za-z0-9]{1,200}$/), term, amount, start, end, meta };
  }

  private async refunded(invoice: Row, customer: string) {
    const total = integer(invoice.total), paid = integer(invoice.amount_paid), balance = integer(invoice.starting_balance);
    const ending = integer(invoice.ending_balance);
    const taxes = invoice.total_taxes === null ? [] : invoice.total_taxes;
    if (!Array.isArray(taxes)) invalid();
    let due = integer(invoice.subtotal);
    for (const entry of taxes) {
      const tax = row(entry);
      if (tax.tax_behavior === "exclusive") due += integer(tax.amount);
      else if (tax.tax_behavior !== "inclusive") invalid();
    }
    if (total !== due || paid < 0 || invoice.amount_due !== paid || invoice.amount_remaining !== 0 ||
      total + balance !== paid + ending || ending > 0) invalid();
    if (paid === 0) {
      const payments = row(invoice.payments);
      if (payments.object !== "list" || payments.has_more !== false || !Array.isArray(payments.data) || payments.data.length ||
        (total >= 0 && balance >= 0 && integer(invoice.subtotal) > 0)) invalid();
      return false;
    }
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
    return charge.refunded;
  }

  private async paidPeriod(invoice: Row, sub: string, customer: string, item: string, seen = new Set<string>()) {
    const parent = row(invoice.parent), lines = row(invoice.lines);
    const invoiceId = id(invoice.id, /^in_[A-Za-z0-9]{1,200}$/);
    if (invoice.object !== "invoice" || invoice.livemode !== this.live ||
      invoice.status !== "paid" || invoice.customer !== customer || invoice.currency !== "usd" ||
      parent.type !== "subscription_details" || row(parent.subscription_details).subscription !== sub ||
      lines.object !== "list" || lines.has_more !== false || !Array.isArray(lines.data) || ![1, 2].includes(lines.data.length)) invalid();
    seen.add(invoiceId);
    const entries = lines.data.map(value => this.invoiceLine(value, sub, item));
    const debit = entries.find(line => line.amount > 0), credit = entries.find(line => line.amount < 0);
    if (!debit || (entries.length === 2 && !credit) || invoice.subtotal !== debit.amount + (credit?.amount ?? 0)) invalid();
    if (credit) {
      // Stripe can credit unused time even when the original invoice was never paid.
      // https://docs.stripe.com/billing/subscriptions/prorations#prorations-and-unpaid-invoices
      const source = row(row(credit.meta.proration_details).credited_items);
      const originalId = id(source.invoice, /^in_[A-Za-z0-9]{1,200}$/);
      if (!credit.meta.proration || credit.term === debit.term || credit.start !== debit.start || !Array.isArray(source.invoice_line_items) ||
        source.invoice_line_items.length !== 1 || seen.has(originalId) || seen.size >= MAX_INVOICE_CHAIN) invalid();
      const original = row(await this.request("invoices/" + originalId + "?expand%5B%5D=payments"));
      if (original.id !== originalId) invalid();
      const prior = await this.paidPeriod(original, sub, customer, item, seen);
      if (prior.refunded || prior.debit.id !== source.invoice_line_items[0] || prior.debit.term !== credit.term ||
        credit.start < prior.debit.start || credit.end > prior.debit.end || -credit.amount > prior.debit.amount) invalid();
    }
    return { debit, refunded: await this.refunded(invoice, customer) };
  }

  async verifyBinding(binding: WebBinding) {
    const sub = subscriptionId(binding.subscription_id);
    return this.verify(await this.request("subscriptions/" + sub), sub, binding);
  }

  /** Only the paid line supplies access dates. The current item supplies the plan, which
   * can change without changing the original checkout, customer or subscription. */
  async read(binding: WebBinding) {
    const sub = subscriptionId(binding.subscription_id);
    const { current, term, customer, start: periodStart, end, itemId } = await this.verifyBinding(binding);
    const invoice = one(await this.request("invoices?subscription=" + sub + "&status=paid&limit=1&expand%5B%5D=data.payments"), true);
    const { debit, refunded } = await this.paidPeriod(invoice, sub, customer, itemId);
    const { start, end: paidUntil } = debit;
    const shortened = current.status === "canceled" || current.cancel_at === end;
    if (debit.term !== term || (paidUntil > end && !shortened) ||
      (current.status === "active" && (start < periodStart || paidUntil < end))) invalid();
    const retry = current.status === "past_due" || current.status === "unpaid";
    const renewing = (current.status === "active" || current.status === "paused" || retry) &&
      !current.cancel_at_period_end && current.cancel_at === null;
    const ends = Math.max(start, Math.min(paidUntil, end, current.cancel_at == null ? paidUntil : positive(current.cancel_at),
      current.ended_at == null ? paidUntil : positive(current.ended_at)));
    const now = Date.now();
    const active = (current.status === "active" || retry) && !refunded && start * 1000 <= now && ends * 1000 > now;
    return { term, start: start * 1000, expires: ends * 1000, renewing, retry, active, refunded };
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
    const { customer } = await this.verifyBinding(binding);
    const session = row(await this.request("billing_portal/sessions", "POST",
      new URLSearchParams({ customer, return_url: this.config.cancelUrl })));
    if (session.object !== "billing_portal.session" || session.livemode !== this.live || session.customer !== customer) invalid();
    return id(session.url, /^https:\/\/billing\.stripe\.com\/p\/session\/[a-zA-Z0-9_-]{1,2048}$/);
  }
}
