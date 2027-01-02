import { assert, assertEquals, assertRejects } from "@std/assert";
import { CUSTOMER, HASH, HOLDER, NOW, OP, stripeSubscription, SUB, TOKEN } from "../../tests/fixtures/stripe-web.ts";
import { createWebSubscriptions, retryPendingSubscriptionCancellations } from "./web-subscriptions.ts";

function fixture(live = true) {
  const provider = stripeSubscription(live);
  const { state, billing } = provider;
  const calls: { rpc: string; values: unknown[] }[] = [];
  const sql = ((parts: TemplateStringsArray, ...values: unknown[]) => {
    const rpc = parts[0]!.split("public.")[1]!.split("(")[0]!;
    calls.push({ rpc, values });
    if (!rpc.startsWith(live ? "production_" : "qa_sandbox_")) throw Error("cross-environment read");
    const result = rpc.endsWith("begin_web_subscription") ? state.token :
      rpc.endsWith("cancel_detached_web_checkout") ? state.committed :
      rpc.endsWith("detached_web_checkout") ? state.detached :
      rpc.endsWith("commit_web_subscription") ? state.committed :
      rpc.endsWith("pending_subscription_cancellations") ? (state.pending ? [{ subscription_id: SUB, immediate: state.immediate }] : []) :
      rpc.endsWith("confirm_subscription_cancellation") ? !(state.pending = false) : state.binding;
    return Promise.resolve([{ result }]);
  }) as unknown as Parameters<typeof createWebSubscriptions>[0];
  return { ...provider, service: createWebSubscriptions(sql, billing), calls };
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


Deno.test("detached payment rechecks Stripe and queues only the exact subscription in its own environment", async () => {
  for (const live of [true, false]) {
    const f = fixture(live);
    const prefix = live ? "production_" : "qa_sandbox_";
    const session = f.binding.stripe_session_id;
    const recover = () => f.service.cancelDetachedCheckout(OP, HOLDER, session, hash => hash === HASH);
    f.state.detached = null;
    assertEquals(await recover(), false);
    assertEquals(f.requests, []);
    assertEquals(f.calls, [{ rpc: prefix + "detached_web_checkout", values: [OP, session] }]);
    f.state.detached = { term: "yearly", configuration_hash: HASH, creation_started_at: new Date((NOW - 300) * 1000).toISOString() };
    f.calls.length = 0;
    f.state.committed = false;
    assertEquals(await recover(), false);
    f.state.committed = true;
    assertEquals(await recover(), true);
    const lookup = { rpc: prefix + "detached_web_checkout", values: [OP, session] };
    const enqueue = { rpc: prefix + "cancel_detached_web_checkout", values: [OP, session, SUB, CUSTOMER, "yearly", HASH] };
    assertEquals(f.calls, [lookup, enqueue, lookup, enqueue]);
    assert(f.requests.every(r => r.method === "GET" && !r.path.endsWith("/receipts")));
    assertEquals(f.requests.filter(r => r.path.endsWith("/subscriptions/" + SUB)).length, 2);
  }
});

Deno.test("detached cancellation rejects mismatches before enqueueing or importing the checkout", async () => {
  for (const patch of [
    { term: "lifetime" }, { term: "monthly" }, { configuration_hash: "b".repeat(64) }, { holder: HOLDER },
    { creation_started_at: "invalid" }, { creation_started_at: new Date((NOW - 301) * 1000).toISOString() },
  ]) {
    const f = fixture();
    Object.assign(f.state.detached as object, patch);
    await assertRejects(() => f.service.cancelDetachedCheckout(OP, HOLDER, f.binding.stripe_session_id, hash => hash === HASH));
    assertEquals(f.calls.length, 1);
    assert(f.requests.every(r => r.method === "GET"));
  }
  for (const patch of [
    { id: "cs_live_Other" }, { created: null }, { created: NOW + 301 }, { mode: "payment" }, { payment_status: "unpaid" },
    { status: "open" }, { customer: "cus_Other" }, { client_reference_id: TOKEN }, { metadata: { operation_id: TOKEN } },
    { subscription: "sub_Other" }, { amount_subtotal: 400 }, { livemode: false },
  ]) {
    const f = fixture();
    f.state.session = patch;
    await assertRejects(() => f.service.cancelDetachedCheckout(OP, HOLDER, f.binding.stripe_session_id, hash => hash === HASH));
    assertEquals(f.calls.length, 1);
    assert(f.requests.every(r => r.method === "GET"));
  }
  for (const change of [(f: ReturnType<typeof fixture>) => { f.subscription.metadata.operation_id = TOKEN; },
    (f: ReturnType<typeof fixture>) => { f.price.recurring.interval = "month"; },
    (f: ReturnType<typeof fixture>) => { f.price.product = "prod_Other"; },
    (f: ReturnType<typeof fixture>) => { f.price.id = "price_Other"; }]) {
    const f = fixture();
    change(f);
    await assertRejects(() => f.service.cancelDetachedCheckout(OP, HOLDER, f.binding.stripe_session_id, hash => hash === HASH));
    assertEquals(f.calls.length, 1);
    assert(f.requests.every(r => r.method === "GET"));
  }
});

function switched(to: "monthly" | "yearly", live = true) {
  const f = fixture(live);
  const { binding, item, line, invoice, charge, previous, originalCharge } = f;
  const monthly = to === "monthly";
  binding.term = monthly ? "yearly" : "monthly";
  const oldAmount = monthly ? 1234 : 200;
  const oldPrice = monthly ? "price_Annual" : "price_Month";
  const debit = monthly ? 200 : 1234;
  const credit = monthly ? -700 : -125;
  const net = debit + credit;
  item.price = { ...item.price, id: monthly ? "price_Month" : "price_Annual", unit_amount: debit,
    recurring: { interval_count: 1, interval: monthly ? "month" : "year" } };
  line.amount = debit;
  line.pricing.price_details.price = item.price.id;
  const oldLine = structuredClone(line);
  oldLine.id = "il_Old";
  oldLine.pricing.price_details.price = oldPrice;
  oldLine.amount = oldAmount;
  oldLine.period.start -= 3600;
  oldLine.period.end = line.period.start + 1800;
  previous.lines.data = [oldLine];
  previous.total = previous.subtotal = previous.amount_paid = previous.amount_due = originalCharge.amount = oldAmount;
  previous.payments.data = [{ object: "invoice_payment", status: "paid", payment: { type: "payment_intent", payment_intent: "pi_Old" } }];
  const creditLine = structuredClone(oldLine);
  creditLine.id = "il_Credit";
  creditLine.amount = credit;
  creditLine.period.start = line.period.start;
  Object.assign(creditLine.parent.subscription_item_details, { proration: true,
    proration_details: { credited_items: { invoice: previous.id, invoice_line_items: ["il_Old"] } } });
  invoice.lines.data = [creditLine, line];
  invoice.subtotal = invoice.total = net;
  charge.amount = invoice.amount_paid = invoice.amount_due = Math.max(net, 0);
  invoice.ending_balance = Math.min(0, net);
  if (net <= 0) invoice.payments.data = [];
  return { ...f, creditLine };
}

Deno.test("a switch follows the verified price on the same subscription and keeps its portal and original checkout binding", async () => {
  for (const live of [true, false]) for (const term of ["yearly", "monthly"] as const) {
    const f = switched(term, live);
    const original = structuredClone(f.binding);
    await f.service.refresh(SUB);
    assertEquals(f.calls.at(-1)?.values, [TOKEN, OP, original.stripe_session_id, SUB, CUSTOMER, term,
      f.period.start * 1000, f.period.end * 1000, true, false, true, false]);
    assertEquals(await f.service.portal(HOLDER), f.state.portal);
    assertEquals(f.binding, original);
    assert(f.requests.some(r => r.path.endsWith("/invoices/in_Old")));
    assertEquals(f.requests.filter(r => r.method !== "GET").map(r => r.path), ["/v1/billing_portal/sessions"]);
  }
});

Deno.test("unpaid, refunded, cross-account, unbound or ambiguous proration credits cannot extend access", async () => {
  const changes: ((f: ReturnType<typeof switched>) => void)[] = [
    f => { f.previous.status = "open"; },
    f => { f.previous.customer = "cus_Other"; },
    f => { f.previous.parent.subscription_details.subscription = "sub_Other"; },
    f => { f.previous.lines.data = []; },
    f => { f.originalCharge.refunded = true; f.originalCharge.amount_refunded = f.originalCharge.amount; },
    f => { f.invoice.amount_remaining = 1; },
    f => { f.invoice.total = f.invoice.amount_paid = f.invoice.amount_due = f.charge.amount = 1; },
    f => { f.creditLine.parent.subscription_item_details.proration_details.credited_items = { invoice: "in_Bound", invoice_line_items: ["il_Old"] }; },
    f => { f.creditLine.period.start++; },
    f => { f.creditLine.parent.subscription_item_details.proration = false; },
    f => { f.creditLine.parent.subscription_item_details.subscription_item = "si_Foreign"; },
    f => { f.creditLine.pricing.price_details.price = "price_Foreign"; },
    f => { f.line.pricing.price_details.product = "prod_Foreign"; },
    f => { f.invoice.lines.data.push(f.line); },
    f => { f.invoice.lines.has_more = true; },
    f => { f.invoice.status = "open"; },
    f => { f.invoice.amount_paid = 0; f.invoice.payments.data = []; f.invoice.amount_due = 0; f.invoice.ending_balance = 0; },
  ];
  for (const change of changes) {
    const f = switched("yearly"); change(f);
    await assertRejects(() => f.service.refresh(SUB));
    assert(!f.calls.some(c => c.rpc.endsWith("commit_web_subscription")));
  }
});

Deno.test("a cancellation effective at the period start never creates a positive window, and pause preserves the billing binding", async () => {
  const f = fixture();
  f.subscription.status = "canceled";
  f.subscription.ended_at = f.period.start;
  f.item.current_period_end = f.period.start;
  await f.service.refresh(SUB);
  assertEquals(f.calls.at(-1)?.values.slice(-6), [f.period.start * 1000, f.period.start * 1000, false, false, false, false]);
  const scheduled = fixture();
  scheduled.subscription.cancel_at = scheduled.item.current_period_end = NOW + 1_200;
  await scheduled.service.refresh(SUB);
  assertEquals(scheduled.calls.at(-1)?.values.slice(-5), [(NOW + 1_200) * 1000, false, false, true, false]);
  const paused = fixture();
  paused.subscription.status = "paused";
  await paused.service.refresh(SUB);
  assertEquals(paused.calls.at(-1)?.values.slice(-4), [true, false, false, false]);
});


Deno.test("post-switch renewal follows the new plan with tax and verified carryover credit, never an outstanding balance", async () => {
  const f = switched("monthly");
  f.invoice.lines.data = [f.line];
  f.invoice.subtotal = 200;
  f.invoice.total_taxes = [{ amount: 20, tax_behavior: "exclusive" }];
  f.invoice.total = 220;
  f.invoice.starting_balance = -500;
  f.invoice.ending_balance = -280;
  await f.service.refresh(SUB);
  assertEquals(f.calls.at(-1)?.values.slice(5), ["monthly", f.period.start * 1000, f.period.end * 1000, true, false, true, false]);
  f.invoice.starting_balance = -180;
  f.invoice.ending_balance = 40;
  await assertRejects(() => f.service.refresh(SUB));
  assertEquals(f.calls.filter(c => c.rpc.endsWith("commit_web_subscription")).length, 1);
});
