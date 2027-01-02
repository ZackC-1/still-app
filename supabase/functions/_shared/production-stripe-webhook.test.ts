import { assert, assertEquals } from "@std/assert";
import { handleProductionStripeWebhook, readProductionStripeWebhookRuntime } from "./production-stripe-webhook.ts";
import type { ManagedStripeWebhookDeps } from "./managed-stripe-webhook.ts";
import { ManagedCheckout } from "./managed-checkout.ts";
import type { PurchaseOperation, PurchaseOperationStatus } from "./purchase-operation-store.ts";

const HOLDER = "11111111-1111-1111-1111-111111111111", OP = "22222222-2222-2222-2222-222222222222";
const HASH = "a".repeat(64), SESSION = "cs_live_Fixture", INTENT = "pi_Fixture", CHARGE = "ch_Fixture", SECRET = "whsec_SyntheticOnly";
const KEY = "b".repeat(64), LEGACY_KEY = "c".repeat(64), UNRELATED = "33333333-3333-3333-3333-333333333333", SECOND_KEY = "d".repeat(64), SECOND = "44444444-4444-4444-4444-444444444444", NOW = new Date().toISOString();
const CREATED = Math.floor(Date.parse(NOW)/1000);
function event(type = "checkout.session.completed", patch: Record<string, unknown> = {}) {
  return { object: "event", id: "evt_Fixture", type, livemode: true, data: { object: type === "charge.refunded" ?
    { object: "charge", id: CHARGE, livemode: true } : { object: "checkout.session", id: SESSION, livemode: true,
      metadata: { operation_id: OP }, client_reference_id: HOLDER, payment_status: "paid" } }, ...patch };
}
async function signed(value: unknown = event(), timestamp = Math.floor(Date.now()/1000), secret = SECRET, raw?: string) {
  const text = raw ?? JSON.stringify(value), bytes = new TextEncoder().encode(`${timestamp}.${text}`);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes));
  return { text, signature: `t=${timestamp},v1=${Array.from(digest,b => b.toString(16).padStart(2,"0")).join("")}` };
}
async function request(value: unknown = event(), options: { timestamp?: number; secret?: string; header?: string | null; raw?: string } = {}) {
  const s = await signed(value,options.timestamp,options.secret,options.raw);
  return new Request("https://project.example.test/functions/v1/qa", { method: "POST", headers: options.header === null ? {} :
    { "Stripe-Signature": options.header ?? s.signature }, body: s.text });
}
function setup() {
  const state = { row: { operation_id: OP, holder: HOLDER, environment: "production", configuration_hash: HASH, stripe_session_id: SESSION,
    status: "session_bound", creation_started_at: NOW, paid_at: null, created_at: NOW, updated_at: NOW } as PurchaseOperation<"production">,
    reads: 0, creates: 0, imports: 0, recoveries: 0, begins: 0, commits: 0, signs: 0, refunds: 0, enabled: false, confirmed: false,
    paid: true, pending: false, expired: false, unknown: false, importFails: false, rcUnavailable: false, customerMissing: false, active: false,
    negative: true, complete: true, known: true, stale: false, legacy: false, unrelated: false, conflict: false, secondOwned: false, full: true, partial: false, deleted: false, readFails: false, mutations: [] as string[], snapshots: [] as unknown[] };
  const deps: ManagedStripeWebhookDeps = { secret: SECRET, checkout: { configurationHash: HASH, environment: "production",
    operations: {
      prepare: () => { throw Error("must not prepare"); }, claimCreation: () => { throw Error("must not claim"); },
      read: (op, holder) => { state.reads++; if (state.readFails) return Promise.reject(Error("QA account unavailable"));
        return Promise.resolve(op === OP && holder === HOLDER && !state.deleted ? { ...state.row } : null); },
      bindSession: (op, holder, session, hash) => { assertEquals([op,holder,session,hash],[OP,HOLDER,SESSION,HASH]);
        assert(state.row.creation_started_at); state.row = { ...state.row,stripe_session_id: session,status: "session_bound" }; state.mutations.push("bind"); return Promise.resolve({ ...state.row }); },
      recordStatus: (op, session, status: PurchaseOperationStatus) => { assertEquals([op,session],[OP,SESSION]);
        assert(state.row.status !== "refunded" || status === "refunded");
        if (status === "closed_unpaid") assertEquals(state.row.paid_at,null);
        state.row = { ...state.row,status,paid_at: ["paid_verified","import_pending","imported","refunded"].includes(status) ? state.row.paid_at ?? NOW : state.row.paid_at };
        state.mutations.push(status); return Promise.resolve({ ...state.row }); },
      recordDeletedAccountRefund: (op, session) => { assertEquals([op,session],[OP,SESSION]); state.mutations.push("deleted-account-refunded");
        if (!state.deleted) throw Error("stored operation still names an account");
        state.row = { ...state.row,status: "refunded",paid_at: state.row.paid_at ?? NOW };
        return Promise.resolve({ ...state.row,holder: null,status: "refunded" as const }); },
    }, billing: {
      createCheckout: () => { state.creates++; throw Error("must not create"); },
      recoverCheckout: () => { state.recoveries++; return Promise.resolve(state.unknown ? { status: "unknown",sessionId: SESSION } :
        state.paid || state.pending || state.expired ? { status: "recovered",sessionId: SESSION,paymentState: state.expired ? "expired_unpaid" : state.pending ? "payment_pending" : "paid" } :
        { status: "created",sessionId: SESSION,subtotalMinor: 999, checkoutUrl: `https://checkout.stripe.com/c/pay/${SESSION}` }); },
      recoverUnknownCheckout: () => deps.checkout.billing.recoverCheckout({ operationId: OP,holderId: HOLDER },SESSION),
      trackCompletedPurchase: () => { state.imports++; return Promise.resolve({ status: state.importFails ? "unavailable" : "tracked" }); },
    }, access: {
      signer: { environment: "production",sign: () => { state.signs++; throw Error("must never sign"); } },
      provider: { getRights: (_holder,environment) => { assertEquals(environment,"production"); return Promise.resolve(state.rcUnavailable ? { status: "unavailable" } : state.customerMissing ? { status: "verified",complete: true,rights: [],customerMissing: true } : { status: "verified",complete: state.complete,
        rights: [...(state.legacy ? [{ key: LEGACY_KEY,product: "still_sync" as const }] : []),
          ...(state.secondOwned ? [{ key: SECOND_KEY,product: "still_pro_v3" as const }] : []),
          ...(state.active ? [{ key: KEY,product: "still_pro_v3" as const }] : state.negative ? [{ key: KEY,product: "still_pro_v3" as const,state: "revoked" as const }] : [])] }); } },
      rights: {
        begin: (_holder,environment) => { assertEquals(environment,"production"); state.begins++; return Promise.resolve(OP); },
        commit: (_holder,environment,_token,rights) => { assertEquals(environment,"production"); state.commits++; state.snapshots.push(rights);
          if (!state.known && rights.length) throw Error("unknown negative key");
          // A conflicting refunded key stays active. An unrelated right (legacy still_sync or a linked
          // Apple purchase) stays active in the ledger too.
          const unrelated = [...(state.unrelated ? [{ right: UNRELATED,holder: HOLDER,revision: 1,verified_at: Date.now() }] : []),
            ...(state.secondOwned ? [{ right: SECOND,holder: HOLDER,revision: 1,verified_at: Date.now() }] : [])];
          return Promise.resolve(state.stale ? { status: "stale" } : { status: state.conflict ? "conflict" : "committed",rights: [...(state.active || state.conflict || (state.known && !rights.length) ?
            [{ right: OP,holder: HOLDER,revision: 1,verified_at: Date.now() }] : []),...unrelated],revocations: [],issuer_time: Date.now() }); },
        confirm: () => { throw Error("must not confirm positive"); },
      },
    } }, ownership: { readSessionOwnership: () => Promise.resolve("still" as const) }, refunds: { readChargeRefund: (id) => { assertEquals(id,CHARGE); state.refunds++; return Promise.resolve({
      status: state.full ? "full_refund" : state.partial ? "partial_refund" : "not_refunded",operationId: OP,holderId: HOLDER,sessionId: SESSION,paymentIntentId: INTENT,createdAtMs: CREATED*1000,priceId: "price_Fixture",amountMinor: 999 }); } } };
  return { state,deps };
}
Deno.test("production webhook requires real raw signature and live event before any work", async () => {
  for (const options of [{ header:null },{ secret:"whsec_Other" },{ timestamp:Math.floor(Date.now()/1000)-301 }]) {
    const s=setup();
    assertEquals((await handleProductionStripeWebhook(await request(event(),options),s.deps)).status,400);
    assertEquals([s.state.reads,s.state.imports,s.state.refunds],[0,0,0]);
  }
  for (const value of [event(undefined,{ livemode:false }),event("charge.refunded",{ data:{ object:{ object:"charge",id:CHARGE,livemode:false } } }),
    event(undefined,{ data:{ object:{ ...event().data.object,id:"cs_test_Fixture" } } })]) {
    const s=setup(); assertEquals((await handleProductionStripeWebhook(await request(value),s.deps)).status,400);
    assertEquals([s.state.reads,s.state.imports,s.state.refunds],[0,0,0]);
  }
});
Deno.test("production webhook cannot use a sandbox runtime or QA-only signing secret", async () => {
  const s=setup(); Object.assign(s.deps.checkout,{ environment:"sandbox" });
  assertEquals((await handleProductionStripeWebhook(await request(),s.deps)).status,503);
  assertEquals(await readProductionStripeWebhookRuntime(name=>name==="STILL_QA_SANDBOX_STRIPE_WEBHOOK_SECRET" ? SECRET : undefined),null);
  assertEquals((await handleProductionStripeWebhook(new Request("https://example.test"),null)).status,405);
});
Deno.test("production paid notification retries import without creating checkout or minting access", async () => {
  const s=setup(); s.state.importFails=true;
  assertEquals((await handleProductionStripeWebhook(await request(),s.deps)).status,502);
  s.state.importFails=false;
  assertEquals((await handleProductionStripeWebhook(await request(),s.deps)).status,200);
  assertEquals([s.state.imports,s.state.creates,s.state.signs],[2,0,0]);
  assertEquals(s.state.row.status,"imported");
  assertEquals((await handleProductionStripeWebhook(await request(),s.deps)).status,200);
  assertEquals(s.state.imports,2);
});
Deno.test("production webhook rejects wrong ledger environment, holder and configuration", async () => {
  for (const patch of [{ environment:"sandbox" },{ holder:OP },{ configuration_hash:"b".repeat(64) }]) {
    const s=setup(); Object.assign(s.state.row,patch);
    assertEquals((await handleProductionStripeWebhook(await request(),s.deps)).status,502);
    assertEquals(s.state.imports,0);
  }
});
Deno.test("production full refund is terminal before negative reconciliation and safe on duplicate", async () => {
  const s=setup(); s.state.rcUnavailable=true;
  assertEquals((await handleProductionStripeWebhook(await request(event("charge.refunded")),s.deps)).status,502);
  assertEquals(s.state.row.status,"refunded"); assertEquals(s.state.mutations[0],"refunded");
  s.state.rcUnavailable=false;
  assertEquals((await handleProductionStripeWebhook(await request(event("charge.refunded")),s.deps)).status,200);
  assertEquals((await handleProductionStripeWebhook(await request(),s.deps)).status,200);
  assertEquals(s.state.snapshots,[[{ key:KEY,product:"still_pro_v3",state:"revoked" }]]);
  assertEquals([s.state.imports,s.state.creates,s.state.signs],[0,0,0]);
});
Deno.test("production refund after account deletion retains the payment and never recreates rights", async () => {
  const s=setup(); s.state.deleted=true;
  assertEquals((await handleProductionStripeWebhook(await request(event("charge.refunded")),s.deps)).status,200);
  assertEquals(s.state.mutations,["deleted-account-refunded"]);
  assertEquals([s.state.begins,s.state.commits,s.state.imports,s.state.signs],[0,0,0,0]);
});
Deno.test("production refund acknowledges once its own purchase is revoked, whatever unrelated rights remain", async () => {
  for (const patch of [{ legacy: true },{ unrelated: true },{ legacy: true,unrelated: true }]) {
    const s=setup(); Object.assign(s.state,patch);
    assertEquals((await handleProductionStripeWebhook(await request(event("charge.refunded")),s.deps)).status,200,JSON.stringify(patch));
    assertEquals(s.state.row.status,"refunded");
    assertEquals(s.state.snapshots,[[{ key:KEY,product:"still_pro_v3",state:"revoked" }]]);
    assertEquals([s.state.imports,s.state.creates,s.state.signs],[0,0,0]);
  }
});
Deno.test("production refund keeps retrying while a right tied to the refunded purchase may still be active", async () => {
  for (const patch of [
    // RevenueCat still lists the Stripe Pro purchase as owned, next to an unrelated legacy right.
    { active: true,legacy: true },{ active: true,unrelated: true },
    // The ledger refused to revoke the refunded key.
    { conflict: true },{ conflict: true,unrelated: true },
    // RevenueCat shows no refund for any Pro purchase, so an active ledger right cannot be excluded.
    { negative: false },{ negative: false,legacy: true,unrelated: true },
    { stale: true,legacy: true },{ complete: false,legacy: true },
  ]) {
    const s=setup(); Object.assign(s.state,patch);
    assertEquals((await handleProductionStripeWebhook(await request(event("charge.refunded")),s.deps)).status,502,JSON.stringify(patch));
    assertEquals(s.state.row.status,"refunded"); assertEquals(s.state.signs,0);
  }
});
Deno.test("production refund retries while another Pro purchase is still owned, even with this refund on record", async () => {
  // RevenueCat lists this refund AND a second owned Pro purchase that the ledger still holds active.
  // Which RevenueCat purchase is this Session cannot be told apart, so the owned one holds the retry.
  const s=setup(); s.state.secondOwned=true;
  assertEquals((await handleProductionStripeWebhook(await request(event("charge.refunded")),s.deps)).status,502);
  assertEquals(s.state.snapshots,[[{ key:KEY,product:"still_pro_v3",state:"revoked" }]]);
  assertEquals([s.state.row.status,s.state.signs],["refunded",0]);
});

// The live Stripe account is shared with another product whose own endpoint subscribes to the same
// event types, so this endpoint also receives that product's events. A signed event that is not
// provably Still's is acknowledged with 200 and touches nothing: no ledger, RevenueCat or Stripe write.
const FOREIGN_SESSION = "cs_live_Foreign", FOREIGN_INTENT = "pi_Foreign", FOREIGN_CHARGE = "ch_Foreign";
const STRANGER_OP = "55555555-5555-5555-5555-555555555555", STRANGER_HOLDER = "66666666-6666-6666-6666-666666666666";
const STILL_PRICE = "price_Fixture", STILL_PRODUCT = "prod_Fixture";
type StripeFixture = { metadata?: Record<string, unknown>; reference?: unknown; price?: string; product?: string; intent?: string | null;
  sessions?: "none" | "one"; currency?: string; lines?: "ok" | "fail"; sessionRead?: "ok" | "fail" };
function stripe(o: StripeFixture = {}) {
  const calls: string[] = [];
  const session = { object: "checkout.session", id: FOREIGN_SESSION, livemode: true, mode: "payment", payment_intent: FOREIGN_INTENT,
    metadata: o.metadata ?? {}, client_reference_id: o.reference ?? null, currency: o.currency ?? "usd", amount_subtotal: 2500, amount_total: 2500,
    status: "complete", payment_status: "paid", created: CREATED };
  const fetcher = ((url: string | URL | Request, init: RequestInit = {}) => {
    const target = String(url); calls.push(target);
    if (init.method && init.method !== "GET") throw Error("must not write to Stripe");
    if (target.includes("revenuecat.com")) throw Error("must not call RevenueCat");
    if (target.endsWith("/account")) return Promise.resolve(Response.json({ object: "account", id: "acct_Fixture" }));
    if (target.includes("/charges/")) return Promise.resolve(Response.json({ object: "charge", id: FOREIGN_CHARGE, livemode: true, paid: true,
      status: "succeeded", currency: o.currency ?? "usd", amount: 2500, amount_refunded: 2500, refunded: true,
      payment_intent: o.intent === undefined ? FOREIGN_INTENT : o.intent }));
    if (target.includes("?payment_intent=")) return Promise.resolve(Response.json({ object: "list", url: "/v1/checkout/sessions", has_more: false,
      data: o.sessions === "none" ? [] : [session] }));
    if (target.includes("/line_items?")) return Promise.resolve(o.lines === "fail" ? new Response("{}", { status: 503 }) : Response.json({
      object: "list", has_more: false, data: [{ object: "item", quantity: 1, currency: "usd", amount_subtotal: 2500, amount_total: 2500,
        price: { object: "price", id: o.price ?? "price_OtherProduct", currency: "usd", unit_amount: 2500, type: "one_time", recurring: null,
          livemode: true, product: { object: "product", id: o.product ?? "prod_OtherProduct", livemode: true } } }] }));
    return Promise.resolve(o.sessionRead === "fail" ? new Response("{}", { status: 503 }) : Response.json(session));
  }) as typeof fetch;
  const adapter = new ManagedCheckout({ environment: "production", stripeSecretKey: "rk_live_SyntheticSecret123", priceId: STILL_PRICE, priceAmountMinor: 999, retiredPriceIds: [], productId: STILL_PRODUCT,
    stripeAccountId: "acct_Fixture", revenueCatStripePublicKey: "syntheticPublic", successUrl: "https://stillapp.fit/success", cancelUrl: "https://stillapp.fit/cancel" }, fetcher);
  return { adapter, calls };
}
function composed(o: StripeFixture = {}) {
  const s = setup(), provider = stripe(o);
  const deps = { ...s.deps, ownership: provider.adapter, refunds: provider.adapter };
  return { state: s.state, deps, calls: provider.calls };
}
function foreignEvent(type: string, object: Record<string, unknown> = {}) {
  return event(type, { id: "evt_Foreign", data: { object: type === "charge.refunded" ? { object: "charge", id: FOREIGN_CHARGE, livemode: true } :
    { object: "checkout.session", id: FOREIGN_SESSION, livemode: true, payment_status: "paid", ...object } } });
}
function untouched(state: ReturnType<typeof setup>["state"], calls: string[]) {
  assertEquals([state.reads, state.recoveries, state.imports, state.creates, state.begins, state.commits, state.signs, state.refunds],
    [0, 0, 0, 0, 0, 0, 0, 0]);
  assertEquals(state.mutations, []);
  assertEquals(calls.some(call => call.includes("revenuecat.com")), false);
}
const CHECKOUT_TYPES = ["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed", "checkout.session.expired"];
Deno.test("production foreign checkout session without Still metadata is acknowledged and touches nothing, for every subscribed checkout type", async () => {
  for (const type of CHECKOUT_TYPES) {
    const c = composed();
    const response = await handleProductionStripeWebhook(await request(foreignEvent(type)), c.deps);
    assertEquals(response.status, 200, type); assertEquals(await response.json(), { received: true });
    untouched(c.state, c.calls);
    // Ownership is decided by one read of the Session's line items, never the ledger.
    assertEquals(c.calls.every(call => call.includes(`/checkout/sessions/${FOREIGN_SESSION}/line_items?`)), true, type);
  }
});
Deno.test("production foreign session with UUID-looking metadata but another Price is ignored before any ledger read", async () => {
  for (const shape of [{ reference: STRANGER_HOLDER }, { reference: STRANGER_HOLDER, metadata: { operation_id: STRANGER_OP } },
    // Even identifiers that would match a real Still operation are not enough without Still's Price.
    { reference: HOLDER, metadata: { operation_id: OP } }]) {
    for (const type of CHECKOUT_TYPES) {
      const c = composed(shape);
      assertEquals((await handleProductionStripeWebhook(await request(foreignEvent(type, { metadata: shape.metadata ?? {}, client_reference_id: shape.reference })), c.deps)).status, 200, type);
      untouched(c.state, c.calls);
    }
  }
});
Deno.test("production foreign charge.refunded is acknowledged without any ledger, RevenueCat or Stripe write", async () => {
  for (const shape of [{ intent: null }, { sessions: "none" as const }, {}, { reference: STRANGER_HOLDER, metadata: { operation_id: STRANGER_OP } },
    { reference: HOLDER, metadata: { operation_id: OP } }, { currency: "eur" }]) {
    const c = composed(shape);
    const response = await handleProductionStripeWebhook(await request(foreignEvent("charge.refunded")), c.deps);
    assertEquals(response.status, 200, JSON.stringify(shape)); assertEquals(await response.json(), { received: true });
    untouched(c.state, c.calls);
  }
});
Deno.test("production Still-priced session without Still metadata is never silently dropped", async () => {
  for (const type of [...CHECKOUT_TYPES, "charge.refunded"]) {
    const c = composed({ price: STILL_PRICE, product: STILL_PRODUCT });
    assertEquals((await handleProductionStripeWebhook(await request(foreignEvent(type)), c.deps)).status, 502, type);
    untouched(c.state, c.calls);
  }
  // Still's product under another Price is Still's too.
  const product = composed({ product: STILL_PRODUCT });
  assertEquals((await handleProductionStripeWebhook(await request(foreignEvent("checkout.session.completed")), product.deps)).status, 502);
});
Deno.test("production ownership that cannot be read yet retries instead of acknowledging", async () => {
  for (const type of [...CHECKOUT_TYPES, "charge.refunded"]) {
    const c = composed({ lines: "fail" });
    assertEquals((await handleProductionStripeWebhook(await request(foreignEvent(type)), c.deps)).status, 502, type);
    untouched(c.state, c.calls);
  }
});
Deno.test("production Still-owned refund that cannot complete still retries", async () => {
  const c = composed({ price: STILL_PRICE, product: STILL_PRODUCT, reference: HOLDER, metadata: { operation_id: OP }, sessionRead: "fail" });
  assertEquals((await handleProductionStripeWebhook(await request(foreignEvent("charge.refunded")), c.deps)).status, 502);
  untouched(c.state, c.calls);
});
Deno.test("production unsigned or malformed foreign payloads stay 400 with no provider work", async () => {
  for (const options of [{ header: null }, { secret: "whsec_Other" }]) {
    const c = composed();
    assertEquals((await handleProductionStripeWebhook(await request(foreignEvent("checkout.session.completed"), options), c.deps)).status, 400);
    assertEquals(c.calls, []); untouched(c.state, c.calls);
  }
  for (const value of [foreignEvent("checkout.session.completed", { object: "payment_intent" }), foreignEvent("checkout.session.completed", { id: "pi_Foreign" }),
    event("charge.refunded", { data: { object: { object: "charge", id: "pi_Foreign", livemode: true } } })]) {
    const c = composed();
    assertEquals((await handleProductionStripeWebhook(await request(value), c.deps)).status, 400);
    assertEquals(c.calls, []); untouched(c.state, c.calls);
  }
});

// ── Price switches and the move to per-operation Prices ─────────────────────────────────────────

Deno.test("an operation carrying the legacy fingerprint is still processed while it matches the current values", async () => {
  const LEGACY = "e".repeat(64);
  const s=setup(); Object.assign(s.state.row,{ configuration_hash:LEGACY });
  assertEquals((await handleProductionStripeWebhook(await request(),s.deps)).status,502);
  assertEquals(s.state.imports,0);
  const t=setup(); Object.assign(t.state.row,{ configuration_hash:LEGACY });
  Object.assign(t.deps.checkout,{ acceptedConfigurationHashes:[HASH,LEGACY] });
  assertEquals((await handleProductionStripeWebhook(await request(),t.deps)).status,200);
  assertEquals([t.state.imports,t.state.row.status],[1,"imported"]);
});

Deno.test("the webhook verifies a Session against the operation's recorded Price, and a refund must match it", async () => {
  const recorded = { priceId:"price_Fixture",amountMinor:999,currency:"usd" as const };
  const s=setup(); Object.assign(s.state.row,{ price:recorded });
  const seen: unknown[] = [];
  const recover = s.deps.checkout.billing.recoverCheckout;
  s.deps.checkout.billing.recoverCheckout = (operation, session) => { seen.push(operation.price); return recover(operation, session); };
  assertEquals((await handleProductionStripeWebhook(await request(),s.deps)).status,200);
  assertEquals(seen,[recorded]);
  // A refunded Session whose Price or amount differs from the recorded one is never settled silently.
  for (const patch of [{ priceId:"price_Other" },{ amountMinor:1500 }]) {
    const r=setup(); Object.assign(r.state.row,{ price:recorded });
    const read = r.deps.refunds.readChargeRefund;
    Object.assign(r.deps,{ refunds:{ readChargeRefund: async (id: string) => ({ ...await read(id),...patch }) } });
    assertEquals((await handleProductionStripeWebhook(await request(event("charge.refunded")),r.deps)).status,502);
    assertEquals(r.state.mutations,[]);
  }
  const ok=setup(); Object.assign(ok.state.row,{ price:recorded });
  assertEquals((await handleProductionStripeWebhook(await request(event("charge.refunded")),ok.deps)).status,200);
  assertEquals(ok.state.row.status,"refunded");
});

Deno.test("a Session for a checkout closed as never started is never acknowledged, so a payment is not dropped", async () => {
  for (const type of ["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.expired"]) {
    const s=setup(); Object.assign(s.state.row,{ status:"closed_unpaid",stripe_session_id:null,paid_at:null });
    assertEquals((await handleProductionStripeWebhook(await request(event(type)),s.deps)).status,502,type);
    assertEquals([s.state.mutations,s.state.imports,s.state.recoveries],[[],0,0],type);
  }
  // A checkout closed unpaid with its own Session is still acknowledged as before.
  const bound=setup(); Object.assign(bound.state.row,{ status:"closed_unpaid",paid_at:null });
  assertEquals((await handleProductionStripeWebhook(await request(event("checkout.session.expired")),bound.deps)).status,200);
});

Deno.test("verified subscription and invoice events only trigger a canonical read and retry pending cancellations", async () => {
  const f = setup(), ids: string[] = [];
  let retries = 0;
  const deps: ManagedStripeWebhookDeps = { ...f.deps, checkout: { ...f.deps.checkout, subscriptions: {
    environment: "production", refresh: id => { ids.push(id); return Promise.resolve(); },
    cancelDetachedCheckout: () => { throw Error("unexpected detached checkout"); },
    retryCancellations: () => { retries++; return Promise.resolve(false); },
    syncCheckout: () => { throw Error("new checkout"); }, portal: () => { throw Error("new portal"); },
  } } };
  const renewal = event("invoice.paid", { data: { object: { object: "invoice", id: "in_Member", livemode: true,
    parent: { type: "subscription_details", subscription_details: { subscription: "sub_Bound" } } } } });
  const old = event("customer.subscription.deleted", { data: { object: { object: "subscription", livemode: true, id: "sub_Bound", status: "canceled" } } });
  assertEquals((await handleProductionStripeWebhook(await request(renewal,{ secret: "whsec_Bad" }), deps)).status,400);
  for (const value of [renewal, old, old, renewal]) assertEquals((await handleProductionStripeWebhook(await request(value), deps)).status,200);
  assertEquals(ids, Array(4).fill("sub_Bound"));
  assertEquals(retries, 4);
  assertEquals([f.state.reads, f.state.imports, f.state.commits], [0,0,0]);
});

Deno.test("a slow cancellation does not delay the webhook or run twice before the purchase commits", async () => {
  const { deps, state } = setup();
  state.active = true;
  const commits: number[] = [];
  const retry = Promise.withResolvers<boolean>();
  const checkout: ManagedStripeWebhookDeps["checkout"] = { ...deps.checkout, subscriptions: {
    environment: "production",
    cancelDetachedCheckout: () => { throw Error("unexpected detached checkout"); },
    retryCancellations: () => { commits.push(state.commits); return retry.promise; },
    refresh: () => { throw Error("unexpected refresh"); },
    syncCheckout: () => { throw Error("unexpected subscription"); },
    portal: () => { throw Error("unexpected portal"); },
  } };
  const req = await request();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      handleProductionStripeWebhook(req, { ...deps, checkout }),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 1000); }),
    ]);
    assertEquals(result?.status, 200);
    assertEquals(commits, [1]);
  } finally {
    clearTimeout(timer);
    retry.resolve(false);
  }
});

Deno.test("late paid checkout after deletion must bind and queue the cancellation before acknowledgement", async () => {
  for (const type of ["checkout.session.completed", "checkout.session.async_payment_succeeded"]) {
    const { deps, state } = setup();
    state.deleted = true;
    state.readFails = type === "checkout.session.async_payment_succeeded";
    const calls: unknown[] = [];
    let queued = false;
    const checkout: ManagedStripeWebhookDeps["checkout"] = { ...deps.checkout, subscriptions: {
      environment: "production",
      cancelDetachedCheckout: (op, holder, session, accepts) => {
        calls.push([op, holder, session, accepts(HASH), accepts(LEGACY_KEY)]);
        return Promise.resolve(queued);
      },
      retryCancellations: () => { calls.push("retry"); return Promise.resolve(false); },
      refresh: () => { throw Error("unexpected refresh"); },
      syncCheckout: () => { throw Error("unexpected import"); },
      portal: () => { throw Error("unexpected portal"); },
    } };
    const send = async (kind = type) => (await handleProductionStripeWebhook(await request(event(kind)), { ...deps, checkout })).status;
    assertEquals(await send(), 502);
    queued = true;
    assertEquals(await send(), 200);
    assertEquals(await send(), 200);
    assertEquals(await send("checkout.session.expired"), 502);
    assertEquals(await send("checkout.session.async_payment_failed"), 502);
    const bound = [OP, HOLDER, SESSION, true, false];
    assertEquals(calls, [bound, "retry", bound, "retry", bound, "retry", "retry", "retry"]);
    assertEquals([state.imports, state.creates, state.begins, state.commits, state.signs, state.recoveries], [0,0,0,0,0,0]);
    assertEquals(state.mutations, []);
  }
});
