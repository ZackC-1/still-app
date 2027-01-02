import { assert, assertEquals, assertThrows } from "@std/assert";
import { ManagedCheckout, type ManagedCheckoutConfig } from "./managed-checkout.ts";

const OP = { operationId: "22222222-2222-2222-2222-222222222222", holderId: "11111111-1111-1111-1111-111111111111" };
const ID = "cs_live_Fixture123";
const CONFIG: ManagedCheckoutConfig = {
  environment: "production", stripeSecretKey: "sk_live_SyntheticSecret123", stripeAccountId: "acct_Fixture",
  priceId: "price_Fixture", priceAmountMinor: 999, retiredPriceIds: [], productId: "prod_Fixture", revenueCatStripePublicKey: "syntheticStripePublic123",
  successUrl: "https://stillapp.fit/checkout/success", cancelUrl: "https://stillapp.fit/checkout/cancel",
};
type Payload = Record<string, unknown>;
function fixture(options: { recurringPrices?: ManagedCheckoutConfig["recurringPrices"]; paid?: boolean; refund?: boolean; patch?: (kind: string, value: Payload) => Payload } = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const started = Date.now();
  const session = { object: "checkout.session", id: ID, livemode: true, mode: "payment", managed_payments: { enabled: true },
    client_reference_id: OP.holderId, metadata: { operation_id: OP.operationId }, currency: "usd", amount_subtotal: 999, amount_total: 1087,
    payment_intent: "pi_Fixture", created: Math.floor(started / 1000), status: options.paid ? "complete" : "open",
    payment_status: options.paid ? "paid" : "unpaid", url: options.paid ? null : `https://checkout.stripe.com/c/pay/${ID}` };
  const apply = (kind: string, value: Payload): Payload => options.patch?.(kind, value) ?? value;
  const fetcher = ((url: string | URL | Request, init: RequestInit = {}) => {
    const target = String(url);
    calls.push({ url: target, init });
    const product = apply("product", { object: "product", id: CONFIG.productId, livemode: true });
    const price = apply("price", { object: "price", id: CONFIG.priceId, currency: "usd", unit_amount: 999, type: "one_time", recurring: null, livemode: true, product });
    const items = { object: "list", has_more: false, data: [{ object: "item", quantity: 1, currency: "usd", amount_subtotal: 999, amount_total: 1087, price }] };
    const payload = target.endsWith("/account") ? apply("account", { object: "account", id: CONFIG.stripeAccountId }) :
      target.includes("/line_items?") ? items : init.method === "POST" ? { ...apply("session", session), line_items: items } :
      target.includes("/payment_intents/") ? apply("intent", { object: "payment_intent", id: "pi_Fixture", livemode: true, currency: "usd", amount: 1087, status: "succeeded", latest_charge: "ch_Fixture" }) :
      target.includes("/charges/") ? apply("charge", { object: "charge", id: "ch_Fixture", livemode: true, currency: "usd", amount: 1087, status: "succeeded", paid: true,
        payment_intent: "pi_Fixture", amount_refunded: options.refund ? 1087 : 0, refunded: options.refund ?? false }) :
      target.includes("/sessions?") ? { object: "list", url: "/v1/checkout/sessions", has_more: false, data: [apply("session", session)] } :
      target.includes("revenuecat.com") ? {} : apply("session", session);
    return Promise.resolve(new Response(JSON.stringify(payload)));
  }) as typeof fetch;
  return { client: new ManagedCheckout({ ...CONFIG, recurringPrices: options.recurringPrices }, fetcher), calls, started };
}

Deno.test("production creates the fixed managed offer and keeps a separate idempotency namespace", async () => {
  const { client, calls } = fixture();
  assertEquals(await client.createCheckout(OP, Date.now()), { status: "created", sessionId: ID, subtotalMinor: 999, checkoutUrl: `https://checkout.stripe.com/c/pay/${ID}` });
  const create = calls.find(call => call.init.method === "POST")!;
  const body = create.init.body as URLSearchParams;
  assertEquals(body.get("managed_payments[enabled]"), "true");
  assertEquals(body.get("line_items[0][price]"), CONFIG.priceId);
  assertEquals(body.get("client_reference_id"), OP.holderId);
  assertEquals(new Headers(create.init.headers).get("Idempotency-Key"), `still-production-managed-${OP.operationId}`);
  assertEquals(new Headers(create.init.headers).get("Authorization"), `Bearer ${CONFIG.stripeSecretKey}`);
  assertEquals(body.getAll("expand[]"), ["line_items", "line_items.data.price.product"]);
  // Account check and create only: the reply's expanded line items replace both read-backs (#612).
  assertEquals(calls.map(call => call.init.method ?? "GET"), ["GET", "POST"]);
});

Deno.test("environment and credential mode must agree before any request", () => {
  for (const patch of [{ environment: undefined }, { environment: "live" }, { environment: "sandbox" },
    { stripeSecretKey: "sk_test_SyntheticSecret123" }, { stripeSecretKey: "pk_live_SyntheticSecret123" }]) {
    assertThrows(() => new ManagedCheckout({ ...CONFIG, ...patch } as ManagedCheckoutConfig));
  }
  assertEquals(new ManagedCheckout({ ...CONFIG, stripeSecretKey: "rk_live_SyntheticSecret123" }) instanceof ManagedCheckout, true);
});

Deno.test("production rejects test-mode IDs before contacting providers", async () => {
  const { client, calls } = fixture();
  assertEquals(await client.recoverCheckout(OP, "cs_test_Fixture123"), { status: "unknown" });
  assertEquals(await client.trackCompletedPurchase(OP, "cs_test_Fixture123"), { status: "unavailable" });
  assertEquals(calls.length, 0);
});

Deno.test("production receipt import verifies live mode at every provider layer and binds the holder", async () => {
  const { client, calls } = fixture({ paid: true });
  assertEquals(await client.trackCompletedPurchase(OP, ID), { status: "tracked" });
  const imported = calls.filter(call => call.url.includes("revenuecat.com"));
  assertEquals(imported.length, 1);
  assertEquals(JSON.parse(imported[0]!.init.body as string), { fetch_token: ID, app_user_id: OP.holderId });
  for (const kind of ["session", "price", "product", "intent", "charge"]) {
    for (const livemode of [false, undefined, "true"]) {
      const wrong = fixture({ paid: true, patch: (name, value) => name === kind ? { ...value, livemode } : value });
      assertEquals(await wrong.client.trackCompletedPurchase(OP, ID), { status: "unavailable" }, `${kind}: ${livemode}`);
      assertEquals(wrong.calls.some(call => call.url.includes("revenuecat.com")), false);
    }
  }
});

Deno.test("production unknown-session recovery is read-only and rejects sandbox results", async () => {
  const { client, calls, started } = fixture({ paid: true });
  assertEquals(await client.recoverUnknownCheckout(OP, started), { status: "recovered", sessionId: ID, paymentState: "paid" });
  assertEquals(calls.every(call => !call.init.method || call.init.method === "GET"), true);
  for (const patch of [{ livemode: false }, { id: "cs_test_Fixture123" }]) {
    const wrong = fixture({ paid: true, patch: (name, value) => name === "session" ? { ...value, ...patch } : value });
    assertEquals(await wrong.client.recoverUnknownCheckout(OP, wrong.started), { status: "unknown" });
  }
});

Deno.test("production refunds require canonical live binding and never import a refunded receipt", async () => {
  const { client, calls, started } = fixture({ paid: true, refund: true });
  assertEquals(await client.readChargeRefund("ch_Fixture"), { status: "full_refund", ...OP, sessionId: ID, paymentIntentId: "pi_Fixture", createdAtMs: Math.floor(started / 1000) * 1000, priceId: CONFIG.priceId, amountMinor: 999 });
  assertEquals(await client.trackCompletedPurchase(OP, ID), { status: "unavailable" });
  assertEquals(calls.some(call => call.url.includes("revenuecat.com")), false);
  for (const kind of ["charge", "session", "price", "product"]) {
    const wrong = fixture({ paid: true, refund: true, patch: (name, value) => name === kind ? { ...value, livemode: false } : value });
    assertEquals(await wrong.client.readChargeRefund("ch_Fixture"), { status: "unknown" }, kind);
  }
});

// Adaptive Pricing (https://docs.stripe.com/payments/currencies/localize-prices/adaptive-pricing):
// Session and PaymentIntent stay in the integration currency (usd, 999 subtotal); the customer's
// local currency appears only in presentment_details. The Charge's presentment_details likewise
// describes conversion "from the integration currency" (https://docs.stripe.com/api/charges/object).
const EUR = { presentment_amount: 899, presentment_currency: "eur" };
const adaptive = (kind: string, value: Payload): Payload =>
  ["session", "intent", "charge"].includes(kind) ? { ...value, presentment_details: EUR } : value;

Deno.test("Adaptive Pricing: a usd session presented in EUR still recovers by bound ID and by window search", async () => {
  const bound = fixture({ paid: true, patch: adaptive });
  assertEquals(await bound.client.recoverCheckout(OP, ID), { status: "recovered", sessionId: ID, paymentState: "paid" });
  const open = fixture({ patch: adaptive });
  assertEquals(await open.client.recoverCheckout(OP, ID), { status: "created", sessionId: ID, subtotalMinor: 999, checkoutUrl: `https://checkout.stripe.com/c/pay/${ID}` });
  const unknown = fixture({ paid: true, patch: adaptive });
  assertEquals(await unknown.client.recoverUnknownCheckout(OP, unknown.started), { status: "recovered", sessionId: ID, paymentState: "paid" });
  assertEquals(unknown.calls.every(call => !call.init.method || call.init.method === "GET"), true);
});

Deno.test("Adaptive Pricing: a usd charge presented in EUR is imported once and its refund stays canonical", async () => {
  const { client, calls } = fixture({ paid: true, patch: adaptive });
  assertEquals(await client.trackCompletedPurchase(OP, ID), { status: "tracked" });
  const imported = calls.filter(call => call.url.includes("revenuecat.com"));
  assertEquals(imported.length, 1);
  assertEquals(JSON.parse(imported[0]!.init.body as string), { fetch_token: ID, app_user_id: OP.holderId });
  const refunded = fixture({ paid: true, refund: true, patch: adaptive });
  assertEquals((await refunded.client.readChargeRefund("ch_Fixture")).status, "full_refund");
});

Deno.test("Adaptive Pricing control: a session actually settled in a non-usd currency is still refused", async () => {
  for (const kind of ["session", "intent", "charge"]) {
    const wrong = fixture({ paid: true, patch: (name, value) => name === kind ? { ...adaptive(name, value), currency: "eur" } : value });
    assertEquals(await wrong.client.trackCompletedPurchase(OP, ID), { status: "unavailable" }, kind);
    assertEquals(wrong.calls.some(call => call.url.includes("revenuecat.com")), false, kind);
  }
  const subtotal = fixture({ paid: true, patch: (name, value) => name === "session" ? { ...adaptive(name, value), amount_subtotal: 899 } : value });
  assertEquals(await subtotal.client.recoverCheckout(OP, ID), { status: "unknown", sessionId: ID });
});

Deno.test("refund readback refuses a charge that did not settle in usd", async () => {
  for (const currency of ["eur", "USD", undefined]) {
    const wrong = fixture({ paid: true, refund: true, patch: (name, value) => name === "charge" ? { ...adaptive(name, value), currency } : value });
    assertEquals(await wrong.client.readChargeRefund("ch_Fixture"), { status: "unknown" }, String(currency));
  }
});

Deno.test("a successful account check is reused for ten minutes by one instance; a failed one never is", async () => {
  let now = 0, account = "acct_Other";
  const calls: string[] = [];
  const session = { object: "checkout.session", id: ID, livemode: true, mode: "payment", managed_payments: { enabled: true },
    client_reference_id: OP.holderId, metadata: { operation_id: OP.operationId }, currency: "usd", amount_subtotal: 999, amount_total: 1087,
    status: "open", payment_status: "unpaid", url: `https://checkout.stripe.com/c/pay/${ID}` };
  const lines = { object: "list", has_more: false, data: [{ object: "item", quantity: 1, currency: "usd", amount_subtotal: 999, amount_total: 1087,
    price: { object: "price", id: CONFIG.priceId, currency: "usd", unit_amount: 999, type: "one_time", recurring: null, livemode: true,
      product: { object: "product", id: CONFIG.productId, livemode: true } } }] };
  const fetcher = ((url: string | URL | Request, init: RequestInit = {}) => {
    const target = String(url); calls.push(target);
    const payload = target.endsWith("/account") ? { object: "account", id: account } : target.includes("/line_items?") ? lines :
      init.method === "POST" ? { ...session, line_items: lines } : session;
    return Promise.resolve(new Response(JSON.stringify(payload)));
  }) as typeof fetch;
  const client = new ManagedCheckout(CONFIG, fetcher, 8000, () => now);
  const accountReads = () => calls.filter(url => url.endsWith("/account")).length;
  assertEquals(await client.createCheckout(OP, Date.now()), { status: "unavailable" });
  assertEquals(await client.createCheckout(OP, Date.now()), { status: "unavailable" });
  assertEquals(accountReads(), 2); // A failed check is never remembered.
  account = CONFIG.stripeAccountId;
  assertEquals((await client.createCheckout(OP, Date.now())).status, "created");
  now = 10 * 60_000 - 1;
  assertEquals((await client.recoverCheckout(OP, ID)).status, "created");
  assertEquals((await client.createCheckout(OP, Date.now())).status, "created");
  assertEquals(accountReads(), 3); // Reused inside the window, by creation and recovery alike.
  now = 10 * 60_000 + 1;
  account = "acct_Other";
  assertEquals(await client.createCheckout(OP, Date.now()), { status: "unavailable" });
  assertEquals(accountReads(), 4); // Looked again after the window, and a mismatch is refused.
  assertEquals(new ManagedCheckout(CONFIG, fetcher) instanceof ManagedCheckout, true); // Default clock.
});

// ── Price switches: each operation is checked against its own recorded Price ──────────────────────

const OLD = "price_SyntheticOld", NEW = "price_SyntheticNew";
// After the switch: NEW is active at a higher synthetic amount and OLD is retired.
const SWITCHED: ManagedCheckoutConfig = { ...CONFIG, priceId: NEW, priceAmountMinor: 1500, retiredPriceIds: [OLD] };
function priced(config: ManagedCheckoutConfig, line: { price: string; amount: number }, paid = true, refund = false) {
  const calls: { url: string; init: RequestInit }[] = [];
  const started = Date.now();
  const session = { object: "checkout.session", id: ID, livemode: true, mode: "payment", managed_payments: { enabled: true },
    client_reference_id: OP.holderId, metadata: { operation_id: OP.operationId }, currency: "usd", amount_subtotal: line.amount, amount_total: line.amount,
    payment_intent: "pi_Fixture", created: Math.floor(started / 1000), status: paid ? "complete" : "open",
    payment_status: paid ? "paid" : "unpaid", url: paid ? null : `https://checkout.stripe.com/c/pay/${ID}` };
  const items = { object: "list", has_more: false, data: [{ object: "item", quantity: 1, currency: "usd", amount_subtotal: line.amount, amount_total: line.amount,
    price: { object: "price", id: line.price, currency: "usd", unit_amount: line.amount, type: "one_time", recurring: null, livemode: true,
      product: { object: "product", id: config.productId, livemode: true } } }] };
  const fetcher = ((url: string | URL | Request, init: RequestInit = {}) => {
    const target = String(url);
    calls.push({ url: target, init });
    const payload = target.endsWith("/account") ? { object: "account", id: config.stripeAccountId } :
      target.includes("/line_items?") ? items : init.method === "POST" && target.includes("stripe.com") ? { ...session, line_items: items } :
      target.includes("/payment_intents/") ? { object: "payment_intent", id: "pi_Fixture", livemode: true, currency: "usd", amount: line.amount, status: "succeeded", latest_charge: "ch_Fixture" } :
      target.includes("/charges/") ? { object: "charge", id: "ch_Fixture", livemode: true, currency: "usd", amount: line.amount, status: "succeeded", paid: true,
        payment_intent: "pi_Fixture", amount_refunded: refund ? line.amount : 0, refunded: refund } :
      target.includes("/sessions?") ? { object: "list", url: "/v1/checkout/sessions", has_more: false, data: [session] } :
      target.includes("revenuecat.com") ? {} : session;
    return Promise.resolve(new Response(JSON.stringify(payload)));
  }) as typeof fetch;
  return { client: new ManagedCheckout(config, fetcher), calls, started };
}
const at = (priceId: string, amountMinor: number) => ({ ...OP, price: { priceId, amountMinor, currency: "usd" as const } });

Deno.test("a checkout opened at the old Price completes after the switch, checked against its own recorded Price", async () => {
  const opened = at(OLD, 999);
  const f = priced(SWITCHED, { price: OLD, amount: 999 });
  assertEquals(await f.client.recoverCheckout(opened, ID), { status: "recovered", sessionId: ID, paymentState: "paid" });
  assertEquals(await f.client.recoverUnknownCheckout(opened, f.started), { status: "recovered", sessionId: ID, paymentState: "paid" });
  assertEquals(await f.client.trackCompletedPurchase(opened, ID), { status: "tracked" });
  assertEquals(f.calls.filter(call => call.url.includes("revenuecat.com")).length, 1);
  // Before Prices were recorded (price null), a retired Price is accepted at its own unit amount.
  assertEquals(await priced(SWITCHED, { price: OLD, amount: 999 }).client.recoverCheckout({ ...OP, price: null }, ID), { status: "recovered", sessionId: ID, paymentState: "paid" });
  assertEquals(await priced(SWITCHED, { price: OLD, amount: 999 }).client.readSessionOwnership(ID), "still");
});

Deno.test("a Session at a Price that is neither active nor retired is never fulfilled", async () => {
  for (const operation of [at("price_SyntheticUnknown", 999), { ...OP, price: null }, OP]) {
    const f = priced(SWITCHED, { price: "price_SyntheticUnknown", amount: 999 });
    assertEquals(await f.client.recoverCheckout(operation, ID), { status: "unknown", sessionId: ID });
    assertEquals(await f.client.trackCompletedPurchase(operation, ID), { status: "unavailable" });
    assertEquals(f.calls.some(call => call.url.includes("revenuecat.com")), false);
  }
  // Once a Price is dropped from the retired list (which the deploy guard forbids) it is refused too.
  const dropped = priced({ ...SWITCHED, retiredPriceIds: [] }, { price: OLD, amount: 999 });
  assertEquals(await dropped.client.recoverCheckout(at(OLD, 999), ID), { status: "unknown", sessionId: ID });
});

Deno.test("a Session must carry exactly the Price and amount recorded on its operation", async () => {
  // Recorded NEW, but the Session carries OLD (or NEW at another amount): refused.
  for (const line of [{ price: OLD, amount: 999 }, { price: NEW, amount: 999 }]) {
    const f = priced(SWITCHED, line);
    assertEquals(await f.client.recoverCheckout(at(NEW, 1500), ID), { status: "unknown", sessionId: ID });
    assertEquals(await f.client.trackCompletedPurchase(at(NEW, 1500), ID), { status: "unavailable" });
  }
  assertEquals(await priced(SWITCHED, { price: OLD, amount: 999 }).client.recoverCheckout(at(OLD, 1000), ID), { status: "unknown", sessionId: ID });
});

Deno.test("a new checkout uses the active Price; a create reply at another amount is expired, never handed out, so the claim does not strand", async () => {
  const f = priced(SWITCHED, { price: NEW, amount: 1500 }, false);
  assertEquals(await f.client.createCheckout(at(NEW, 1500), Date.now()), { status: "created", sessionId: ID, subtotalMinor: 1500, checkoutUrl: `https://checkout.stripe.com/c/pay/${ID}` });
  assertEquals((f.calls.find(call => call.init.method === "POST")!.init.body as URLSearchParams).get("line_items[0][price]"), NEW);
  assertEquals(f.client.activePrice, { priceId: NEW, amountMinor: 1500, currency: "usd" });
  // Configured 1500 but the Stripe Price charges 999 (the pre-claim verifyActivePrice check normally
  // stops this first): no checkout URL; the Session is expired and reported expired_unpaid, so the
  // operation closes unpaid instead of holding the account's one open checkout forever.
  const mismatch = closable(SWITCHED, { price: NEW, amount: 999 });
  assertEquals(await mismatch.client.createCheckout(at(NEW, 1500), Date.now()), { status: "recovered", sessionId: ID, paymentState: "expired_unpaid" });
  assertEquals(mismatch.calls.filter(call => call.init.method === "POST").map(call => call.url), [STRIPE_SESSIONS, `${STRIPE_SESSIONS}/${ID}/expire`]);
  // A recorded Price other than the active one is refused before any provider request.
  const stale = priced(SWITCHED, { price: OLD, amount: 999 }, false);
  assertEquals(await stale.client.createCheckout(at(OLD, 999), Date.now()), { status: "unavailable" });
  assertEquals(stale.calls.length, 0);
});

const STRIPE_SESSIONS = "https://api.stripe.com/v1/checkout/sessions";
/** A provider whose Session (this operation's own) is at `line`, and which honours POST .../expire. */
function closable(config: ManagedCheckoutConfig, line: { price: string; amount: number }, state: "open" | "expired" | "paid" | "pending" = "open",
  options: { linesFail?: boolean; expireFails?: boolean } = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const started = Date.now();
  let status = state === "paid" || state === "pending" ? "complete" : state;
  const items = { object: "list", has_more: false, data: [{ object: "item", quantity: 1, currency: "usd", amount_subtotal: line.amount, amount_total: line.amount,
    price: { object: "price", id: line.price, currency: "usd", unit_amount: line.amount, type: "one_time", recurring: null, livemode: true,
      product: { object: "product", id: config.productId, livemode: true } } }] };
  const session = () => ({ object: "checkout.session", id: ID, livemode: true, mode: "payment", managed_payments: { enabled: true },
    client_reference_id: OP.holderId, metadata: { operation_id: OP.operationId }, currency: "usd", amount_subtotal: line.amount, amount_total: line.amount,
    payment_intent: "pi_Fixture", created: Math.floor(started / 1000), status, payment_status: state === "paid" ? "paid" : "unpaid",
    url: status === "open" ? `https://checkout.stripe.com/c/pay/${ID}` : null });
  const fetcher = ((url: string | URL | Request, init: RequestInit = {}) => {
    const target = String(url);
    calls.push({ url: target, init });
    if (target.endsWith("/expire")) {
      if (options.expireFails) return Promise.resolve(new Response("{}", { status: 500 }));
      if (status === "open") status = "expired";
      return Promise.resolve(new Response(JSON.stringify(session())));
    }
    if (target.includes("/line_items?") && options.linesFail) return Promise.resolve(new Response("{}", { status: 503 }));
    const payload = target.endsWith("/account") ? { object: "account", id: config.stripeAccountId } : target.includes("/line_items?") ? items :
      init.method === "POST" ? { ...session(), line_items: items } :
      target.includes("/sessions?") ? { object: "list", url: "/v1/checkout/sessions", has_more: false, data: [session()] } : session();
    return Promise.resolve(new Response(JSON.stringify(payload)));
  }) as typeof fetch;
  return { client: new ManagedCheckout(config, fetcher), calls, started };
}

Deno.test("an operation whose recorded Price disagrees with its Session resolves: unpaid closes, paid is never granted", async () => {
  const expiredUnpaid = { status: "recovered", sessionId: ID, paymentState: "expired_unpaid" } as const;
  // Recorded at 1500 (a wrong STRIPE_PRICE_AMOUNT_MINOR), Stripe charges 999. Open: expired first, then closed.
  const open = closable(SWITCHED, { price: NEW, amount: 999 });
  assertEquals(await open.client.recoverCheckout(at(NEW, 1500), ID), expiredUnpaid);
  assertEquals(open.calls.filter(call => call.init.method === "POST").map(call => call.url), [`${STRIPE_SESSIONS}/${ID}/expire`]);
  // Found by the creation-window search too (no Session bound yet).
  const found = closable(SWITCHED, { price: NEW, amount: 999 });
  assertEquals(await found.client.recoverUnknownCheckout(at(NEW, 1500), found.started), expiredUnpaid);
  // Already expired (for example by Stripe after 24 hours): closed without any write.
  const expired = closable(SWITCHED, { price: NEW, amount: 999 }, "expired");
  assertEquals(await expired.client.recoverCheckout(at(NEW, 1500), ID), expiredUnpaid);
  assertEquals(expired.calls.some(call => call.init.method === "POST"), false);
  // A Price that is neither active nor retired, on an operation without a recorded Price, closes the same way.
  assertEquals(await closable(SWITCHED, { price: "price_SyntheticUnknown", amount: 999 }).client.recoverCheckout({ ...OP, price: null }, ID), expiredUnpaid);
  // Paid or pending at a mismatched Price: never fulfilled and never closed (an operator refunds it).
  for (const state of ["paid", "pending"] as const) {
    const f = closable(SWITCHED, { price: NEW, amount: 999 }, state);
    assertEquals(await f.client.recoverCheckout(at(NEW, 1500), ID), { status: "unknown", sessionId: ID }, state);
    assertEquals(await f.client.trackCompletedPurchase(at(NEW, 1500), ID), { status: "unavailable" }, state);
    assertEquals(f.calls.some(call => call.init.method === "POST"), false, state);
  }
  // A transient line-item failure is not a mismatch: a matching open Session is never expired for it.
  const flaky = closable(SWITCHED, { price: NEW, amount: 1500 }, "open", { linesFail: true });
  assertEquals(await flaky.client.recoverCheckout(at(NEW, 1500), ID), { status: "unknown", sessionId: ID });
  assertEquals(flaky.calls.some(call => call.init.method === "POST"), false);
  // An expiry the provider does not confirm stays unknown and is retried later.
  assertEquals(await closable(SWITCHED, { price: NEW, amount: 999 }, "open", { expireFails: true }).client.recoverCheckout(at(NEW, 1500), ID), { status: "unknown", sessionId: ID });
  // A matching Session is untouched.
  assertEquals(await closable(SWITCHED, { price: NEW, amount: 1500 }).client.recoverCheckout(at(NEW, 1500), ID),
    { status: "created", sessionId: ID, subtotalMinor: 1500, checkoutUrl: `https://checkout.stripe.com/c/pay/${ID}` });
});

Deno.test("the active Price is read from Stripe before a claim and must match configuration exactly; a match is reused for ten minutes", async () => {
  let now = 0, price: Record<string, unknown> = {};
  const calls: string[] = [];
  const fetcher = ((url: string | URL | Request) => {
    calls.push(String(url));
    return Promise.resolve(new Response(JSON.stringify({ object: "price", id: NEW, active: true, livemode: true, type: "one_time", recurring: null,
      currency: "usd", unit_amount: 1500, product: SWITCHED.productId, ...price })));
  }) as typeof fetch;
  const client = new ManagedCheckout(SWITCHED, fetcher, 8000, () => now);
  const original = console.error, logged: unknown[][] = [];
  console.error = (...args: unknown[]) => { logged.push(args); };
  try {
    for (const patch of [{ unit_amount: 999 }, { unit_amount: "1500" }, { currency: "eur" }, { active: false }, { livemode: false },
      { type: "recurring" }, { recurring: { interval: "month" } }, { product: "prod_Other" }, { product: { id: "prod_Other" } }, { id: OLD }, { object: "product" }]) {
      price = patch;
      assertEquals(await client.verifyActivePrice(), false, JSON.stringify(patch));
    }
    // Fixed reasons only, never an amount or ID.
    assertEquals(logged.map(args => (args[1] as { reason: string }).reason).slice(0, 3), ["amount_differs_from_STRIPE_PRICE_AMOUNT_MINOR", "amount_differs_from_STRIPE_PRICE_AMOUNT_MINOR", "currency"]);
    assert(!JSON.stringify(logged).includes(NEW) && !JSON.stringify(logged).includes("999"));
  } finally { console.error = original; }
  assertEquals(calls.length, 11); // A failed check is never remembered.
  assertEquals(calls[0], `https://api.stripe.com/v1/prices/${NEW}`);
  price = { product: { object: "product", id: SWITCHED.productId } };
  assertEquals(await client.verifyActivePrice(), true);
  price = {};
  now = 10 * 60_000 - 1;
  assertEquals(await client.verifyActivePrice(), true);
  assertEquals(calls.length, 12); // Reused inside the window.
  now = 10 * 60_000 + 1;
  price = { unit_amount: 999 };
  console.error = () => {};
  try { assertEquals(await client.verifyActivePrice(), false); } finally { console.error = original; }
  assertEquals(calls.length, 13);
});

Deno.test("a refund of a retired-Price purchase is read with that Price, for comparison with the operation", async () => {
  const f = priced(SWITCHED, { price: OLD, amount: 999 }, true, true);
  const refund = await f.client.readChargeRefund("ch_Fixture");
  assertEquals(refund.status === "full_refund" && [refund.priceId, refund.amountMinor], [OLD, 999]);
  assertEquals(await priced(SWITCHED, { price: "price_SyntheticUnknown", amount: 999 }, true, true).client.readChargeRefund("ch_Fixture"), { status: "unknown" });
});

Deno.test("price configuration is validated: amount bounds and distinct retired prices that exclude the active one", () => {
  for (const patch of [{ priceAmountMinor: 0 }, { priceAmountMinor: 9.99 }, { priceAmountMinor: 100_000_001 }, { priceAmountMinor: undefined },
    { retiredPriceIds: [NEW] }, { retiredPriceIds: [OLD, OLD] }, { retiredPriceIds: ["prod_Wrong"] }, { retiredPriceIds: undefined },
    { retiredPriceIds: Array.from({ length: 33 }, (_, i) => `price_R${i}`) }]) {
    assertThrows(() => new ManagedCheckout({ ...SWITCHED, ...patch } as ManagedCheckoutConfig));
  }
});

Deno.test("an unreadable active Price (404, refused key, Stripe outage) refuses the checkout and logs one fixed reason, no value", async () => {
  for (const reply of [() => new Response(JSON.stringify({ error: { type: "invalid_request_error", message: `No such price: '${NEW}'` } }), { status: 404 }),
    () => new Response("upstream unavailable", { status: 503 }), () => new Response(JSON.stringify({ object: "list" }))]) {
    const client = new ManagedCheckout(SWITCHED, (() => Promise.resolve(reply())) as typeof fetch);
    const original = console.error, logged: unknown[][] = [];
    console.error = (...args: unknown[]) => { logged.push(args); };
    try { assertEquals(await client.verifyActivePrice(), false); } finally { console.error = original; }
    assertEquals(logged, [["checkout refused: the active Stripe Price could not be read", { reason: "unreadable" }]]);
  }
});

Deno.test("discovery declares a claim absent only from a complete list without its Session, long after the creation window", async () => {
  const hourAgo = Date.now() - 3_600_000;
  const lists = (pages: Record<string, unknown>[]) => {
    const calls: { url: string; init: RequestInit }[] = [];
    let page = 0;
    const fetcher = ((url: string | URL | Request, init: RequestInit = {}) => {
      const target = String(url);
      calls.push({ url: target, init });
      if (target.endsWith("/account")) return Promise.resolve(new Response(JSON.stringify({ object: "account", id: CONFIG.stripeAccountId })));
      return Promise.resolve(new Response(JSON.stringify(pages[page++] ?? null)));
    }) as typeof fetch;
    return { client: new ManagedCheckout(CONFIG, fetcher), calls };
  };
  const list = (data: unknown[], has_more = false) => ({ object: "list", url: "/v1/checkout/sessions", has_more, data });
  const other = (id: string, at = hourAgo) => ({ object: "checkout.session", id, livemode: true, created: Math.floor(at / 1000),
    client_reference_id: OP.holderId, metadata: { operation_id: "33333333-3333-3333-3333-333333333333" } });
  // Complete (every page read, the last with has_more false) and none is this operation's: absent.
  for (const pages of [[list([])], [list([other("cs_live_A")], true), list([other("cs_live_B")])]]) {
    const f = lists(pages);
    assertEquals(await f.client.recoverUnknownCheckout(OP, hourAgo), { status: "absent" });
    assertEquals(f.calls.every(call => !call.init.method), true);
  }
  // Inside the creation window (a Session may still appear), or with an incomplete, malformed or
  // over-long list, it is never absent.
  assertEquals(await lists([list([])]).client.recoverUnknownCheckout(OP, Date.now() - 60_000), { status: "unknown" });
  assertEquals(await lists([list([])]).client.recoverUnknownCheckout(OP, Date.now() - 14 * 60_000), { status: "unknown" });
  for (const pages of [[list([], true)], [list([other("cs_live_A")], true)], [{ ...list([]), has_more: "false" }], [{ ...list([]), url: "/v1/other" }],
    [list([{ ...other("cs_live_A"), created: Math.floor(hourAgo / 1000) + 301 }])],
    Array.from({ length: 4 }, (_, index) => list([other(`cs_live_Page${index}`)], true))]) {
    assertEquals(await lists(pages).client.recoverUnknownCheckout(OP, hourAgo), { status: "unknown" }, JSON.stringify(pages).slice(0, 80));
  }
  // The wrong account is never listed, so never absent.
  const wrong = new ManagedCheckout({ ...CONFIG, stripeAccountId: "acct_Other" }, (() => Promise.resolve(new Response(JSON.stringify({ object: "account", id: "acct_Fixture" })))) as typeof fetch);
  assertEquals(await wrong.recoverUnknownCheckout(OP, hourAgo), { status: "unknown" });
});

Deno.test("a yearly subscription selects the configured recurring price and never resumes as lifetime", async () => {
  const recurringPrices = {
    monthly: { priceId: "price_Month", amountMinor: 123, currency: "usd" as const },
    yearly: { priceId: "price_Year", amountMinor: 999, currency: "usd" as const },
  };
  const f = fixture({ recurringPrices, patch(kind, value) {
    if (kind === "session") return { ...value, mode: "subscription" };
    if (kind === "price") return { ...value, id: "price_Year", type: "recurring", recurring: { interval: "year", interval_count: 1 } };
    return value;
  } });
  assertEquals((await f.client.createCheckout({ ...OP, term: "yearly" }, Date.now())).status,"created");
  const body = f.calls.find(c => c.init.method === "POST")!.init.body as URLSearchParams;
  assertEquals(body.get("mode"), "subscription");
  assertEquals(body.get("subscription_data[metadata][operation_id]"), OP.operationId);
  assertEquals(body.get("line_items[0][price]"), "price_Year");
  assertEquals((await f.client.recoverCheckout(OP, ID)).status, "unknown");
  assertEquals((await f.client.recoverCheckout({ ...OP, term: "yearly" }, ID)).status, "created");
  assertEquals((await f.client.recoverCheckout({ ...OP, term: "monthly" }, ID)).status, "unknown");
  assertThrows(() => new ManagedCheckout({ ...CONFIG, recurringPrices: { ...recurringPrices, yearly: recurringPrices.monthly } }));
  assertEquals((await fixture().client.createCheckout({ ...OP, term: "yearly" }, Date.now())).status, "unavailable");
});
