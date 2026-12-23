import { assert, assertEquals, assertRejects } from "@std/assert";
import { ManagedCheckout } from "./managed-checkout.ts";
import { createWebSubscriptions, retryPendingSubscriptionCancellations } from "./web-subscriptions.ts";

const OP = "11111111-1111-1111-1111-111111111111", HOLDER = "22222222-2222-2222-2222-222222222222";
const TOKEN = "33333333-3333-3333-3333-333333333333", SUB = "sub_Bound", CUSTOMER = "cus_Member";
const NOW = Math.floor(Date.now()/1000);
function fixture(live = true) {
  const binding = { operation_id: OP, stripe_session_id: live ? "cs_live_Bound" : "cs_test_Bound",
    subscription_id: SUB, customer_id: CUSTOMER, term: "yearly" };
  const price = { object: "price", id: "price_Annual", currency: "usd", unit_amount: 1234, type: "recurring",
    recurring: { interval_count: 1, interval: "year" }, product: "prod_Still", livemode: live };
  const period = { start: NOW - 300, end: NOW + 3600 };
  const item = { object: "subscription_item", price, quantity: 1, current_period_start: period.start, current_period_end: period.end };
  const list = (entry: unknown) => ({ object: "list", data: [entry], has_more: false });
  const subscription = { object: "subscription", id: SUB, livemode: live, customer: CUSTOMER, metadata: { operation_id: OP },
    status: "active", items: list(item), cancel_at_period_end: false, cancel_at: null as number | null, ended_at: null as number | null };
  const charge = { object: "charge", id: "ch_Bound", customer: CUSTOMER, livemode: live, paid: true, status: "succeeded",
    payment_intent: "pi_Paid", amount: 1234, currency: "usd", refunded: false, amount_refunded: 0 };
  const invoice = { object: "invoice", id: "in_Bound", customer: CUSTOMER, livemode: live, currency: "usd", status: "paid",
    amount_paid: 1234, parent: { type: "subscription_details", subscription_details: { subscription: SUB } },
    lines: list({ object: "line_item", quantity: 1, period, pricing: { price_details: { price: price.id, product: price.product } } }),
    payments: list({ object: "invoice_payment", status: "paid", payment: { type: "payment_intent", payment_intent: "pi_Paid" } }) };
  const state = { committed: true, failCancel: false, immediate: false, pending: true, portal: "https://billing.stripe.com/p/session/fixture",
    binding: binding as unknown, token: TOKEN, tracking: true };
  const calls: { rpc: string; values: unknown[] }[] = [];
  const sql = ((parts: TemplateStringsArray, ...values: unknown[]) => {
    const rpc = parts[0]!.split("public.")[1]!.split("(")[0]!;
    calls.push({ rpc, values });
    if (!rpc.startsWith(live ? "production_" : "qa_sandbox_")) throw Error("cross-environment read");
    const result = rpc.endsWith("begin_web_subscription") ? state.token :
      rpc.endsWith("commit_web_subscription") ? state.committed :
      rpc.endsWith("pending_subscription_cancellations") ? (state.pending ? [{ subscription_id: SUB, immediate: state.immediate }] : []) :
      rpc.endsWith("confirm_subscription_cancellation") ? !(state.pending = false) : state.binding;
    return Promise.resolve([{ result }]);
  }) as unknown as Parameters<typeof createWebSubscriptions>[0];
  const requests: { path: string; method: string; body: unknown }[] = [];
  const fetcher = ((url: string, init: RequestInit) => {
    const path = new URL(url).pathname, method = init.method ?? "GET";
    requests.push({ path, method, body: init.body });
    const data = path.endsWith("/account") ? { object: "account", id: "acct_Test" } :
      path.endsWith("/subscriptions/" + SUB) ? method === "GET" ? subscription : state.failCancel ? null :
        method === "DELETE" ? { ...subscription, status: "canceled" } : { ...subscription, cancel_at_period_end: true } :
      path.endsWith("/invoices") ? list(invoice) : path.endsWith("/charges/ch_Bound") ? charge :
      path.endsWith("/payment_intents/pi_Paid") ? { object: "payment_intent", id: "pi_Paid", customer: CUSTOMER, livemode: live,
        status: "succeeded", currency: "usd", amount: 1234, latest_charge: "ch_Bound" } :
      path.endsWith("/billing_portal/sessions") ? { object: "billing_portal.session", customer: CUSTOMER, livemode: live, url: state.portal } :
      path.endsWith("/checkout/sessions/" + binding.stripe_session_id) ? { object: "checkout.session", id: binding.stripe_session_id,
        client_reference_id: HOLDER, metadata: { operation_id: OP }, managed_payments: { enabled: true }, mode: "subscription",
        currency: "usd", livemode: live, customer: CUSTOMER, subscription: SUB, payment_status: "paid", status: "complete",
        amount_subtotal: 1234, amount_total: 1234 } :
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
  return { service: createWebSubscriptions(sql, billing), state, binding, calls, requests, subscription, charge, period, item, price, invoice };
}

Deno.test("canonical web subscription uses only the paid invoice period and exact SQL binding in each environment", async () => {
  for (const live of [true, false]) {
    const f = fixture(live);
    f.subscription.status = "past_due";
    f.item.current_period_start = f.period.end;
    f.item.current_period_end = f.period.end + 3600;
    await f.service.refresh(SUB);
    const prefix = live ? "production_" : "qa_sandbox_";
    assertEquals(f.calls.map(c => c.rpc), ["find_web_subscription","begin_web_subscription","commit_web_subscription"].map(r => prefix + r));
    assertEquals(f.calls.at(-1)?.values, [TOKEN, OP, f.binding.stripe_session_id, SUB, CUSTOMER, "yearly",
      f.period.start * 1000, f.period.end * 1000, true, true, true, false]);
    f.period.end = NOW - 1;
    await f.service.refresh(SUB);
    assertEquals(f.calls.at(-1)?.values.slice(-2), [false, false]);
  }
});
Deno.test("stale, unbound, foreign, malformed and unverified subscriptions fail closed", async () => {
  for (const change of [(f: ReturnType<typeof fixture>) => { f.state.committed = false; },
    (f: ReturnType<typeof fixture>) => { f.state.token = "bad"; }, (f: ReturnType<typeof fixture>) => { f.binding.term = "trial"; },
    (f: ReturnType<typeof fixture>) => { f.binding.stripe_session_id = "cs_test_Foreign"; },
    (f: ReturnType<typeof fixture>) => { f.subscription.customer = "cus_Other"; },
    (f: ReturnType<typeof fixture>) => { f.subscription.status = "new_status"; },
    (f: ReturnType<typeof fixture>) => { f.invoice.parent.subscription_details.subscription = "sub_Other"; },
    (f: ReturnType<typeof fixture>) => { f.price.recurring.interval = "month"; },
    (f: ReturnType<typeof fixture>) => { f.charge.livemode = false; }]) {
    const f = fixture(); change(f);
    await assertRejects(() => f.service.refresh(SUB));
    if (f.state.committed) assert(!f.calls.some(c => c.rpc.endsWith("commit_web_subscription")));
  }
  const f = fixture(); f.state.binding = null;
  await f.service.refresh(SUB);
  assertEquals(f.requests, []);
  await assertRejects(() => f.service.refresh("sub_../foreign"));
  assertEquals(f.calls.length, 1);
});
Deno.test("full subscription refund revokes access, while cancellation at period end retains paid time", async () => {
  const f = fixture();
  f.subscription.cancel_at_period_end = true;
  await f.service.refresh(SUB);
  assertEquals(f.calls.at(-1)?.values.slice(-4), [false, false, true, false]);
  f.charge.refunded = true; f.charge.amount_refunded = f.charge.amount;
  await f.service.refresh(SUB);
  assertEquals(f.calls.at(-1)?.values.slice(-2), [false, true]);
});
Deno.test("verified checkout binds the Stripe subscription, not the RevenueCat acknowledgement", async () => {
  const f = fixture();
  f.state.tracking = false;
  await f.service.syncCheckout({ operationId: OP, holderId: HOLDER, term: "yearly" }, f.binding.stripe_session_id);
  assertEquals(f.calls.at(-1)?.values.slice(-2), [true,false]);
  assertEquals(JSON.parse(String(f.requests.find(r => r.path.endsWith("/receipts"))?.body)), { fetch_token: SUB, app_user_id: HOLDER });
});
Deno.test("failed renewal cancellation stays pending until Stripe confirms, deletion cancels immediately", async () => {
  for (const immediate of [false,true]) {
    const f = fixture();
    f.state.failCancel = true; f.state.immediate = immediate;
    assertEquals(await retryPendingSubscriptionCancellations(f.service), false);
    assert(f.state.pending);
    f.state.failCancel = false;
    assertEquals(await retryPendingSubscriptionCancellations(f.service), true);
    assertEquals(f.state.pending, false);
    assertEquals(f.calls.at(-1)?.values, [SUB, immediate]);
    const last = f.requests.filter(r => r.method !== "GET").at(-1)!;
    assertEquals(last.method, immediate ? "DELETE" : "POST");
    if (!immediate) assertEquals((last.body as URLSearchParams).get("cancel_at_period_end"), "true");
  }
});
Deno.test("portal uses only the holder's stored customer and trusted Stripe billing URL", async () => {
  const f = fixture();
  assertEquals(await f.service.portal(HOLDER), f.state.portal);
  assertEquals(f.calls[0], { rpc: "production_read_web_subscription", values: [HOLDER] });
  assertEquals((f.requests.at(-1)?.body as URLSearchParams).get("customer"), CUSTOMER);
  f.state.portal = "https://billing.stripe.com.attacker.example/p/session/fixture";
  await assertRejects(() => f.service.portal(HOLDER));
  f.state.binding = null;
  assertEquals(await f.service.portal(HOLDER), null);
});

Deno.test("periodic web refresh reads only the holder binding and Stripe, never starts checkout or imports a new receipt", async () => {
  for (const live of [true,false]) {
    const f = fixture(live);
    await f.service.refreshForHolder(HOLDER);
    assertEquals(f.calls[0]?.values, [HOLDER]);
    assertEquals(f.calls.map(c => c.rpc), ["read_web_subscription","begin_web_subscription","commit_web_subscription"]
      .map(r => (live ? "production_" : "qa_sandbox_") + r));
    assert(f.requests.every(r => r.method === "GET"));
    f.state.binding = null;
    const count = f.requests.length;
    await f.service.refreshForHolder(HOLDER);
    assertEquals(f.requests.length, count);
  }
});
