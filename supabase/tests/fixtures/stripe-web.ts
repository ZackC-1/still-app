import { ManagedCheckout } from "../../functions/_shared/managed-checkout.ts";

export const SECRET = "whsec_SyntheticOnly";
export async function signed(value: unknown, timestamp = Math.floor(Date.now()/1000), secret = SECRET, raw?: string) {
  const text = raw ?? JSON.stringify(value), bytes = new TextEncoder().encode(`${timestamp}.${text}`);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes));
  return { text, signature: `t=${timestamp},v1=${Array.from(digest,b => b.toString(16).padStart(2,"0")).join("")}` };
}
export async function signedRequest(value: unknown, options: { timestamp?: number; secret?: string; header?: string | null; raw?: string } = {}) {
  const s = await signed(value,options.timestamp,options.secret,options.raw);
  return new Request("https://project.example.test/functions/v1/qa", { method: "POST", headers: options.header === null ? {} :
    { "Stripe-Signature": options.header ?? s.signature }, body: s.text });
}

export const OP = "11111111-1111-1111-1111-111111111111", HOLDER = "22222222-2222-2222-2222-222222222222";
export const TOKEN = "33333333-3333-3333-3333-333333333333", SUB = "sub_Bound", CUSTOMER = "cus_Member";
export const NOW = Math.floor(Date.now()/1000), HASH = "a".repeat(64);
export function stripeSubscription(live: boolean, holder = HOLDER) {
  const binding = { operation_id: OP, stripe_session_id: live ? "cs_live_Bound" : "cs_test_Bound",
    subscription_id: SUB, customer_id: CUSTOMER, term: "yearly" };
  const price = { object: "price", id: "price_Annual", currency: "usd", unit_amount: 1234, type: "recurring",
    recurring: { interval_count: 1, interval: "year" }, product: "prod_Still", livemode: live };
  const period = { start: NOW - 300, end: NOW + 3600 };
  const item = { object: "subscription_item", id: "si_Still", price, quantity: 1, current_period_start: period.start, current_period_end: period.end };
  const list = (entry: unknown) => ({ object: "list", data: [entry], has_more: false });
  const subscription = { object: "subscription", id: SUB, livemode: live, customer: CUSTOMER, metadata: { operation_id: OP },
    status: "active", items: list(item), cancel_at_period_end: false, cancel_at: null as number | null, ended_at: null as number | null };
  const charge = { object: "charge", id: "ch_Bound", customer: CUSTOMER, livemode: live, paid: true, status: "succeeded",
    payment_intent: "pi_Paid", amount: 1234, currency: "usd", refunded: false, amount_refunded: 0 };
  const line = { object: "line_item", id: "il_New", quantity: 1, amount: price.unit_amount, currency: "usd", period,
    parent: { type: "subscription_item_details", subscription_item_details: {
      subscription: SUB, subscription_item: item.id, proration: false, proration_details: { credited_items: null as unknown } } },
    pricing: { price_details: { price: price.id, product: price.product } } };
  const invoice = { object: "invoice", id: "in_Bound", customer: CUSTOMER, livemode: live, currency: "usd", status: "paid",
    total_taxes: [] as unknown[], amount_paid: 1234, amount_due: 1234, amount_remaining: 0, total: 1234, subtotal: 1234, starting_balance: 0, ending_balance: 0,
    parent: { type: "subscription_details", subscription_details: { subscription: SUB } },
    lines: list(line),
    payments: list({ object: "invoice_payment", status: "paid", payment: { type: "payment_intent", payment_intent: "pi_Paid" } }) };
  const previous = structuredClone(invoice);
  previous.id = "in_Old";
  const originalCharge = { ...charge, id: "ch_Old", payment_intent: "pi_Old" };
  const state = { committed: true, failCancel: false, immediate: false, pending: true, portal: "https://billing.stripe.com/p/session/fixture",
    binding: binding as unknown, token: TOKEN, tracking: true, session: {} as Record<string,unknown>,
    detached: { term: "yearly", configuration_hash: HASH, creation_started_at: new Date(NOW * 1000).toISOString() } as unknown };
  const requests: { path: string; method: string; body: unknown }[] = [];
  const fetcher = ((url: string, init: RequestInit) => {
    const path = new URL(url).pathname, method = init.method ?? "GET";
    requests.push({ path, method, body: init.body });
    const data = path.endsWith("/account") ? { object: "account", id: "acct_Test" } :
      path.endsWith("/subscriptions/" + SUB) ? method === "GET" ? subscription : state.failCancel ? null :
        method === "DELETE" ? { ...subscription, status: "canceled" } : { ...subscription, cancel_at_period_end: true } :
      path.endsWith("/checkout/sessions") ? { object: "list", url: path, has_more: false, data: [] } :
      path.endsWith("/invoice_payments") ? list({ ...invoice.payments.data[0]!, invoice }) :
      path.endsWith("/invoices") ? list(invoice) : path.endsWith("/invoices/in_Old") ? previous :
      path.endsWith("/charges/ch_Bound") ? charge : path.endsWith("/charges/ch_Old") ? originalCharge :
      path.endsWith("/payment_intents/pi_Old") ? { object: "payment_intent", id: "pi_Old", customer: CUSTOMER, livemode: live,
        status: "succeeded", currency: "usd", amount: originalCharge.amount, latest_charge: "ch_Old" } :
      path.endsWith("/payment_intents/pi_Paid") ? { object: "payment_intent", id: "pi_Paid", customer: CUSTOMER, livemode: live,
        status: "succeeded", currency: "usd", amount: charge.amount, latest_charge: "ch_Bound" } :
      path.endsWith("/billing_portal/sessions") ? { object: "billing_portal.session", customer: CUSTOMER, livemode: live, url: state.portal } :
      path.endsWith("/checkout/sessions/" + binding.stripe_session_id) ? { object: "checkout.session", id: binding.stripe_session_id,
        client_reference_id: holder, metadata: { operation_id: OP }, managed_payments: { enabled: true }, mode: "subscription",
        currency: "usd", livemode: live, customer: CUSTOMER, subscription: SUB, payment_status: "paid", status: "complete",
        amount_subtotal: 1234, amount_total: 1234, created: NOW, ...state.session } :
      path.endsWith("/line_items") ? list({ object: "item", quantity: 1, currency: "usd", amount_subtotal: 1234, amount_total: 1234,
        price: { ...price, product: { object: "product", id: price.product, livemode: live } } }) :
      path.endsWith("/receipts") && state.tracking ? {} : null;
    return Promise.resolve(Response.json(data, { status: data ? 200 : 503 }));
  }) as typeof fetch;
  const billing = new ManagedCheckout({ environment: live ? "production" : "sandbox",
    stripeSecretKey: live ? "sk_live_SyntheticFixture" : "sk_test_SyntheticFixture", stripeAccountId: "acct_Test",
    priceId: "price_Lifetime", priceAmountMinor: 789, productId: price.product, retiredPriceIds: [],
    recurringPrices: { monthly: { priceId: "price_Month", amountMinor: 200, currency: "usd" },
      yearly: { priceId: price.id, amountMinor: 1234, currency: "usd" } }, revenueCatStripePublicKey: "syntheticFixture",
    successUrl: "https://stillapp.fit/success", cancelUrl: "https://stillapp.fit/cancel" }, fetcher);
  return { billing, state, binding, requests, subscription, charge, period, item, price, invoice, line, previous, originalCharge };
}
