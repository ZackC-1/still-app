import type postgres from "postgres";
import { PgQaPurchaseOperationStore } from "./qa-purchase-operation-store.ts";
import { QaSandboxAccessRightStore } from "./qa-sandbox-store.ts";
import { assert, assertEquals } from "@std/assert";
import { handleQaSandboxStripeWebhook, readQaSandboxStripeWebhookRuntime, type QaSandboxStripeWebhookDeps } from "./qa-sandbox-stripe-webhook.ts";
import type { QaPurchaseOperation, QaPurchaseOperationStatus } from "./qa-purchase-operation-store.ts";
import { QaSandboxManagedCheckout } from "./qa-sandbox-managed-checkout.ts";
import { HttpRevenueCatAccessClient } from "./revenuecat-access.ts";

const HOLDER = "11111111-1111-1111-1111-111111111111", OP = "22222222-2222-2222-2222-222222222222";
const HASH = "a".repeat(64), SESSION = "cs_test_Fixture", INTENT = "pi_Fixture", CHARGE = "ch_Fixture", SECRET = "whsec_SyntheticOnly";
const KEY = "b".repeat(64), LEGACY_KEY = "c".repeat(64), SECOND_KEY = "d".repeat(64), STRANGER_KEY = "e".repeat(64);
const UNRELATED = "33333333-3333-3333-3333-333333333333", SECOND = "44444444-4444-4444-4444-444444444444", NOW = new Date().toISOString();
const CREATED = Math.floor(Date.parse(NOW)/1000);
function event(type = "checkout.session.completed", patch: Record<string, unknown> = {}) {
  return { object: "event", id: "evt_Fixture", type, livemode: false, data: { object: type === "charge.refunded" ?
    { object: "charge", id: CHARGE, livemode: false } : { object: "checkout.session", id: SESSION, livemode: false,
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
  const state = { row: { operation_id: OP, holder: HOLDER, environment: "sandbox", configuration_hash: HASH, stripe_session_id: SESSION,
    status: "session_bound", creation_started_at: NOW, paid_at: null, created_at: NOW, updated_at: NOW } as QaPurchaseOperation,
    reads: 0, creates: 0, imports: 0, recoveries: 0, begins: 0, commits: 0, signs: 0, refunds: 0, enabled: false, confirmed: false,
    paid: true, pending: false, expired: false, unknown: false, importFails: false, rcUnavailable: false, customerMissing: false, active: false,
    negative: true, complete: true, known: true, stale: false, legacy: false, unrelated: false, mismatch: false, secondOwned: false, full: true, partial: false, deleted: false, readFails: false, mutations: [] as string[], snapshots: [] as unknown[] };
  const deps: QaSandboxStripeWebhookDeps = { secret: SECRET, checkout: { configurationHash: HASH, jwtSecret: "",
    accounts: { confirmed: () => Promise.resolve(state.confirmed) }, membership: { enabled: () => Promise.resolve(state.enabled) },
    limiter: { consume: () => { throw Error("webhooks do not use user/IP limiter"); } },
    operations: {
      prepare: () => { throw Error("must not prepare"); }, claimCreation: () => { throw Error("must not claim"); },
      read: (op, holder) => { state.reads++; if (state.readFails) return Promise.reject(Error("QA account unavailable"));
        return Promise.resolve(op === OP && holder === HOLDER && !state.deleted ? { ...state.row } : null); },
      bindSession: (op, holder, session, hash) => { assertEquals([op,holder,session,hash],[OP,HOLDER,SESSION,HASH]);
        assert(state.row.creation_started_at); state.row = { ...state.row,stripe_session_id: session,status: "session_bound" }; state.mutations.push("bind"); return Promise.resolve({ ...state.row }); },
      recordStatus: (op, session, status: QaPurchaseOperationStatus) => { assertEquals([op,session],[OP,SESSION]);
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
      signer: { environment: "sandbox",sign: () => { state.signs++; throw Error("must never sign"); } },
      provider: { getRights: () => Promise.resolve(state.rcUnavailable ? { status: "unavailable" } : state.customerMissing ? { status: "verified",complete: true,rights: [],customerMissing: true } : { status: "verified",complete: state.complete,
        rights: [
          // Legacy: an owned still_sync purchase plus a refunded still_sync key this holder's ledger never held.
          ...(state.legacy ? [{ key: LEGACY_KEY,product: "still_sync" as const },{ key: STRANGER_KEY,product: "still_sync" as const,state: "revoked" as const }] : []),
          ...(state.secondOwned ? [{ key: SECOND_KEY,product: "still_pro_v3" as const }] : []),
          ...(state.active ? [{ key: KEY,product: "still_pro_v3" as const }] : state.negative ? [{ key: KEY,product: "still_pro_v3" as const,state: "revoked" as const }] : [])] }) },
      rights: {
        begin: () => { state.begins++; return Promise.resolve(OP); },
        commit: (_holder,_env,_token,rights) => { state.commits++; state.snapshots.push(rights);
          if (!state.known && rights.length) throw Error("unknown negative key");
          // Like qa_sandbox_commit_access_observation (0021): a negative the holder's ledger never held is
          // dropped, and a known key stored under another product raises instead of committing.
          if (state.mismatch && rights.some(right => right.key === KEY)) throw Error("unknown QA negative transaction");
          const ledger = [...(state.active || (state.known && !rights.some(right => right.product === "still_pro_v3")) ? [{ right: OP,holder: HOLDER,revision: 1,verified_at: Date.now() }] : []),
            ...(state.unrelated ? [{ right: UNRELATED,holder: HOLDER,revision: 1,verified_at: Date.now() }] : []),
            ...(state.secondOwned ? [{ right: SECOND,holder: HOLDER,revision: 1,verified_at: Date.now() }] : [])];
          return Promise.resolve(state.stale ? { status: "stale" } : { status: "committed",rights: ledger,revocations: [],issuer_time: Date.now() }); },
        confirm: () => { throw Error("must not confirm positive"); },
      },
    } }, ownership: { readSessionOwnership: () => Promise.resolve("still" as const) }, refunds: { readChargeRefund: (id) => { assertEquals(id,CHARGE); state.refunds++; return Promise.resolve({
      status: state.full ? "full_refund" : state.partial ? "partial_refund" : "not_refunded",operationId: OP,holderId: HOLDER,sessionId: SESSION,paymentIntentId: INTENT,createdAtMs: CREATED*1000,priceId: "price_Fixture",amountMinor: 999 }); } } };
  return { state,deps };
}
Deno.test("real HMAC raw signature accepts exact bytes, no JWT and rotating multiple v1", async () => {
  const s = setup(), raw = ' {"object":"event","id":"evt_Unknown","type":"unknown.event","livemode":false,"data":{"object":{}}} ';
  const signedRaw = await signed({},undefined,undefined,raw);
  const req = new Request("https://example.test", { method: "POST", body: raw, headers: { "Stripe-Signature": `${signedRaw.signature},v1=${"0".repeat(64)},v0=abc` } });
  assertEquals((await handleQaSandboxStripeWebhook(req,s.deps)).status,200); assertEquals(s.state.reads,0);
});
Deno.test("missing wrong tampered stale future zero duplicate timestamp malformed signatures do no work", async () => {
  const s = setup();
  for (const options of [{ header: null }, { secret: "whsec_Wrong" }, { timestamp: 0 },
    { timestamp: Math.floor(Date.now()/1000)-3600 }, { timestamp: Math.floor(Date.now()/1000)+3600 },
    { header: `t=${Math.floor(Date.now()/1000)},t=1,v1=${"0".repeat(64)}` }, { header: "garbage" },
    { header: `t=${Math.floor(Date.now()/1000)},v1=bad` }, { header: "a".repeat(2049) }]) {
    assertEquals((await handleQaSandboxStripeWebhook(await request(event(),options),s.deps)).status,400);
  }
  const r = await signed();
  assertEquals((await handleQaSandboxStripeWebhook(new Request("https://example.test",{ method: "POST",headers: { "Stripe-Signature": r.signature },body: r.text+" " }),s.deps)).status,400);
  assertEquals([s.state.reads,s.state.refunds,s.state.begins,s.state.imports],[0,0,0,0]);
});
Deno.test("unconfigured signer refuses legacy tokens and unsupported methods before body work", async () => {
  const s = setup();
  assertEquals((await handleQaSandboxStripeWebhook(await request(),null)).status,503);
  assertEquals((await handleQaSandboxStripeWebhook(await request(),{ ...s.deps,secret: "legacy-shared-token" })).status,503);
  for (const method of ["GET","OPTIONS","PUT"]) assertEquals((await handleQaSandboxStripeWebhook(new Request("https://example.test",{ method }),s.deps)).status,405);
  const readNames: string[] = [];
  assertEquals(await readQaSandboxStripeWebhookRuntime(name => { readNames.push(name); return undefined; }),null);
  assertEquals(readNames,["STILL_QA_SANDBOX_STRIPE_WEBHOOK_SECRET"]);
});
Deno.test("live malformed event or hint never reaches SQL or provider", async () => {
  for (const value of [event(undefined,{ livemode: true }),event(undefined,{ id: "bad" }),event(undefined,{ object: "other" }),
    event(undefined,{ data: { object: { object: "checkout.session",id: "cs_live_X",livemode: false } } }),
    event(undefined,{ data: { object: { object: "charge",id: CHARGE,livemode: true } } }),null,[]]) {
    const s = setup(); assertEquals((await handleQaSandboxStripeWebhook(await request(value),s.deps)).status,400); assertEquals(s.state.reads,0);
  }
});
Deno.test("paid notification resumes import despite disabled membership and banned Auth, no proof or URL", async () => {
  const s = setup();
  const response = await handleQaSandboxStripeWebhook(await request(),s.deps);
  assertEquals(await response.json(),{ received: true }); assertEquals(response.status,200);
  assertEquals(s.state.row.status,"imported"); assertEquals([s.state.imports,s.state.creates,s.state.signs],[1,0,0]);
  assertEquals(s.state.snapshots,[[{ key: KEY,product: "still_pro_v3",state: "revoked" }]]);
});
Deno.test("interrupted paid import retries same Session without checkout creation", async () => {
  const s = setup(); s.state.importFails = true;
  assertEquals((await handleQaSandboxStripeWebhook(await request(),s.deps)).status,502); assertEquals(s.state.row.status,"recovery_required");
  s.state.importFails = false;
  assertEquals((await handleQaSandboxStripeWebhook(await request(),s.deps)).status,200);
  assertEquals([s.state.imports,s.state.creates,s.state.row.status],[2,0,"imported"]);
  await handleQaSandboxStripeWebhook(await request(),s.deps); assertEquals(s.state.imports,2);
});
Deno.test("snapshot paid never grants and canonical open pending or unknown remain safely held", async () => {
  for (const kind of ["open","pending","unknown"]) {
    const s = setup(); s.state.paid = false; s.state.pending = kind === "pending"; s.state.unknown = kind === "unknown";
    const response = await handleQaSandboxStripeWebhook(await request(),s.deps);
    assertEquals(response.status,kind === "unknown" ? 502 : 200); assertEquals(await response.json(),kind === "unknown" ? { error: "webhook_unavailable" } : { received: true });
    assertEquals([s.state.imports,s.state.creates,s.state.signs],[0,0,0]);
  }
});
Deno.test("async failure closes only canonical expired unpaid, never snapshot status", async () => {
  const s = setup(); s.state.paid = false; s.state.pending = true;
  assertEquals((await handleQaSandboxStripeWebhook(await request(event("checkout.session.async_payment_failed")),s.deps)).status,200);
  assertEquals(s.state.row.status,"session_bound");
  s.state.pending = false; s.state.expired = true;
  assertEquals((await handleQaSandboxStripeWebhook(await request(event("checkout.session.expired")),s.deps)).status,200);
  assertEquals(s.state.row.status,"closed_unpaid"); assertEquals(s.state.imports,0);
});
Deno.test("wrong config holder bound Session absent claim or unknown operation never imports", async () => {
  for (const patch of [{ configuration_hash: "c".repeat(64) },{ holder: "33333333-3333-3333-3333-333333333333" },
    { stripe_session_id: "cs_test_Other" },{ creation_started_at: null },{ operation_id: "33333333-3333-3333-3333-333333333333" }]) {
    const s = setup(); s.state.row = { ...s.state.row,...patch };
    assertEquals((await handleQaSandboxStripeWebhook(await request(),s.deps)).status,502);
    assertEquals([s.state.imports,s.state.recoveries,s.state.creates],[0,0,0]);
  }
});
Deno.test("claimed unbound notification uses canonical discovery before binding exact hinted Session", async () => {
  const s = setup(); s.state.row = { ...s.state.row,stripe_session_id: null,status: "prepared" };
  assertEquals((await handleQaSandboxStripeWebhook(await request(),s.deps)).status,200); assertEquals(s.state.mutations[0],"bind");
  assertEquals(s.state.creates,0);
  const wrong = setup(); wrong.state.row = { ...wrong.state.row,stripe_session_id: null,status: "prepared" };
  wrong.deps.checkout.billing.recoverUnknownCheckout = () => Promise.resolve({ status: "unknown",sessionId: "cs_test_Other" });
  assertEquals((await handleQaSandboxStripeWebhook(await request(),wrong.deps)).status,502); assertEquals(wrong.state.mutations,[]);
});
Deno.test("full refund terminalizes before canonical negative lookup and duplicate still retries", async () => {
  const s = setup(); s.state.rcUnavailable = true;
  assertEquals((await handleQaSandboxStripeWebhook(await request(event("charge.refunded")),s.deps)).status,502);
  assertEquals(s.state.row.status,"refunded"); assertEquals(s.state.begins,1);
  s.state.rcUnavailable = false;
  assertEquals((await handleQaSandboxStripeWebhook(await request(event("charge.refunded")),s.deps)).status,200);
  assertEquals([s.state.begins,s.state.commits,s.state.signs],[2,1,0]);
  assertEquals(s.state.mutations,["refunded"]);
});
Deno.test("refund for a customer RevenueCat has not created yet retries instead of acknowledging", async () => {
  const s = setup(); s.state.customerMissing = true;
  assertEquals((await handleQaSandboxStripeWebhook(await request(event("charge.refunded")),s.deps)).status,502);
  assertEquals([s.state.row.status,s.state.commits,s.state.signs],["refunded",0,0]);
  s.state.customerMissing = false;
  assertEquals((await handleQaSandboxStripeWebhook(await request(event("charge.refunded")),s.deps)).status,200);
  assertEquals(s.state.commits,1);
});
Deno.test("refund before import blocks delayed completed notification from importing or granting", async () => {
  const s = setup();
  assertEquals((await handleQaSandboxStripeWebhook(await request(event("charge.refunded")),s.deps)).status,200);
  assertEquals((await handleQaSandboxStripeWebhook(await request(),s.deps)).status,200);
  assertEquals([s.state.imports,s.state.creates,s.state.signs,s.state.row.status],[0,0,0,"refunded"]);
});
Deno.test("partial zero refund does not mutate ledger or observe access", async () => {
  for (const partial of [true,false]) {
    const s = setup(); s.state.full = false; s.state.partial = partial;
    assertEquals((await handleQaSandboxStripeWebhook(await request(event("charge.refunded")),s.deps)).status,200);
    assertEquals([s.state.reads,s.state.begins,s.state.commits,s.state.imports],[0,0,0,0]);
    assertEquals(s.state.row.status,"session_bound");
  }
});
Deno.test("refund current active partial incomplete stale and unknown negatives stay retryable without positive commits", async () => {
  for (const kind of ["active","incomplete","stale","unknown-negative","absent-known"]) {
    const s = setup(); s.state.active = kind === "active"; s.state.complete = kind !== "incomplete";
    s.state.stale = kind === "stale"; s.state.known = kind !== "unknown-negative"; s.state.negative = kind !== "absent-known";
    assertEquals((await handleQaSandboxStripeWebhook(await request(event("charge.refunded")),s.deps)).status,502);
    assertEquals(s.state.row.status,"refunded"); assertEquals(s.state.signs,0);
    assertEquals(s.state.snapshots.every(value => (value as { state?: string }[]).every(right => right.state === "revoked")),true);
  }
});
Deno.test("refund rejects wrong frozen config or creation window without mutating", async () => {
  for (const patch of [{ configuration_hash: "c".repeat(64) },{ creation_started_at: new Date(Date.parse(NOW)-301000).toISOString() },
    { creation_started_at: null },{ stripe_session_id: "cs_test_Other" },{ status: "closed_unpaid" as const }]) {
    const s = setup(); s.state.row = { ...s.state.row,...patch };
    assertEquals((await handleQaSandboxStripeWebhook(await request(event("charge.refunded")),s.deps)).status,502);
    assertEquals(s.state.mutations,[]); assertEquals(s.state.begins,0);
  }
});
Deno.test("oversized body advertised and actual bytes fail before signature provider work", async () => {
  const s = setup();
  const oversized = await request(event(),{ raw: "a".repeat(65537) });
  assertEquals((await handleQaSandboxStripeWebhook(oversized,s.deps)).status,400);
  const advertised = await request(); advertised.headers.set("content-length","65537");
  assertEquals((await handleQaSandboxStripeWebhook(advertised,s.deps)).status,400); assertEquals(s.state.reads,0);
});
Deno.test("stalled body deadline cancels without awaiting hostile cancellation", async () => {
  const s = setup();
  const body = new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => {}),cancel: () => new Promise<void>(() => {}) });
  const req = new Request("https://example.test",{ method: "POST",headers: { "Stripe-Signature": "t=1,v1=bad" },body });
  const start = performance.now(); assertEquals((await handleQaSandboxStripeWebhook(req,s.deps)).status,400);
  assert(performance.now()-start < 3000); assertEquals(s.state.reads,0);
});
Deno.test("signed refund composes actual managed Charge readback and RC negative mapping through existing RPC store", async () => {
  const s = setup(), calls: string[] = [], real = globalThis.fetch;
  const mapping = { product_id: "rc-product",app_id: "rc-app",store_identifier: "provider-product",store: "stripe",entitlement_lookup_key: "still_pro_v3",benefit_product: "still_pro_v3" } as const;
  const session = { object: "checkout.session",id: SESSION,livemode: false,mode: "payment",managed_payments: { enabled: true },
    client_reference_id: HOLDER,metadata: { operation_id: OP },currency: "usd",amount_subtotal: 999,amount_total: 1087,
    status: "complete",payment_status: "paid",payment_intent: INTENT,created: CREATED };
  const fetcher = ((url: string | URL | Request, init: RequestInit = {}) => {
    const target = String(url); calls.push(target); assert(init.method !== "POST");
    const payload = target.endsWith("/account") ? { object: "account",id: "acct_Fixture" } : target.includes("/charges/") ?
      { object: "charge",id: CHARGE,livemode: false,paid: true,status: "succeeded",currency: "usd",amount: 1087,amount_refunded: 1087,refunded: true,payment_intent: INTENT } :
      target.includes("?payment_intent=") ? { object: "list",url: "/v1/checkout/sessions",has_more: false,data: [session] } :
      target.includes("/line_items?") ? { object: "list",has_more: false,data: [{ object: "item",quantity: 1,currency: "usd",amount_subtotal: 999,amount_total: 1087,
        price: { object: "price",id: "price_Fixture",currency: "usd",unit_amount: 999,type: "one_time",recurring: null,livemode: false,
          product: { object: "product",id: "prod_Fixture",livemode: false } } }] } : target.includes("revenuecat.com") ?
      { object: "list",next_page: null,items: [{ object: "purchase",id: "purchase_Fixture",customer_id: HOLDER,product_id: mapping.product_id,
        environment: "sandbox",purchased_at: CREATED*1000,store: "stripe",ownership: "purchased",status: "refunded",revenue_in_usd: null }] } : session;
    return Promise.resolve(Response.json(payload));
  }) as typeof fetch;
  const adapter = new QaSandboxManagedCheckout({ stripeTestKey: "sk_test_SyntheticOnly",priceId: "price_Fixture",priceAmountMinor: 999,retiredPriceIds: [],productId: "prod_Fixture",stripeAccountId: "acct_Fixture",
    revenueCatStripePublicKey: "syntheticPublic",successUrl: "https://stillapp.fit/qa/success",cancelUrl: "https://stillapp.fit/qa/cancel" },fetcher);
  // Actual provider parser, not a canned verified/negative result.
  const rpcCalls: string[] = [];
  const sql = Object.assign(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?"); rpcCalls.push(text);
    assert(text.includes("public.qa_sandbox_"));
    if (text.includes("qa_sandbox_read_checkout_operation")) return [{ result: await s.deps.checkout.operations.read(values[0] as string,values[1] as string) }];
    if (text.includes("qa_sandbox_record_checkout_status")) return [{ result: await s.deps.checkout.operations.recordStatus(values[0] as string,values[1] as string,values[2] as QaPurchaseOperationStatus) }];
    if (text.includes("qa_sandbox_begin_access_observation")) return [{ token: await s.deps.checkout.access!.rights.begin(values[0] as string,"sandbox") }];
    if (text.includes("qa_sandbox_commit_access_observation")) return [{ result: await s.deps.checkout.access!.rights.commit(values[0] as string,"sandbox",values[1] as string,values[2] as never) }];
    throw Error("unapproved RPC");
  },{ json: (value: unknown) => value }) as unknown as ReturnType<typeof postgres>;
  const access = { ...s.deps.checkout.access!,rights: new QaSandboxAccessRightStore(sql),provider: new HttpRevenueCatAccessClient("syntheticSecret","project_Fixture",[mapping]) };
  const deps = { ...s.deps,refunds: adapter,checkout: { ...s.deps.checkout,operations: new PgQaPurchaseOperationStore(sql),billing: adapter,access } };
  globalThis.fetch = fetcher;
  try {
    assertEquals((await handleQaSandboxStripeWebhook(await request(event("charge.refunded")),deps)).status,200);
    assertEquals(calls.length,6); assertEquals(rpcCalls.length,4); assertEquals(s.state.row.status,"refunded");
    const snapshot = s.state.snapshots[0] as { key: string;product: string;state: string }[];
    assertEquals(snapshot.length,1); assertEquals(snapshot[0]!.key.length,64); assertEquals(snapshot[0]!.state,"revoked");
    assertEquals([s.state.signs,s.state.creates,s.state.imports],[0,0,0]);
  } finally { globalThis.fetch = real; }
});
Deno.test("refund for a deleted account marks the kept payment record refunded without recreating or observing the account", async () => {
  for (const readFails of [true,false]) {
    // A deleted account's scoped read fails (no Auth row or membership) or finds nothing.
    const s = setup(); s.state.deleted = true; s.state.readFails = readFails; s.state.row = { ...s.state.row,status: "access_observed",paid_at: NOW };
    assertEquals((await handleQaSandboxStripeWebhook(await request(event("charge.refunded")),s.deps)).status,200);
    assertEquals(s.state.mutations,["deleted-account-refunded"]); assertEquals(s.state.row.status,"refunded");
    assertEquals([s.state.begins,s.state.commits,s.state.imports,s.state.creates,s.state.signs],[0,0,0,0,0]);
    // Stripe retries are idempotent.
    assertEquals((await handleQaSandboxStripeWebhook(await request(event("charge.refunded")),s.deps)).status,200);
    assertEquals([s.state.begins,s.state.commits,s.state.signs],[0,0,0]);
  }
});
Deno.test("deleted-account refund path refuses an operation that still names an account, a foreign configuration or creation window", async () => {
  const live = setup(); live.state.readFails = true;
  assertEquals((await handleQaSandboxStripeWebhook(await request(event("charge.refunded")),live.deps)).status,502);
  assertEquals([live.state.begins,live.state.commits,live.state.signs],[0,0,0]);
  for (const patch of [{ configuration_hash: "c".repeat(64) },{ creation_started_at: new Date(Date.parse(NOW)-301000).toISOString() },{ creation_started_at: null }]) {
    const s = setup(); s.state.deleted = true; s.state.row = { ...s.state.row,...patch };
    assertEquals((await handleQaSandboxStripeWebhook(await request(event("charge.refunded")),s.deps)).status,502);
    assertEquals([s.state.begins,s.state.commits,s.state.signs],[0,0,0]);
  }
});
Deno.test("paid notification for a deleted account never imports, grants or recreates it", async () => {
  const s = setup(); s.state.deleted = true; s.state.readFails = true;
  assertEquals((await handleQaSandboxStripeWebhook(await request(),s.deps)).status,502);
  assertEquals([s.state.imports,s.state.creates,s.state.begins,s.state.signs,s.state.mutations.length],[0,0,0,0,0]);
});
Deno.test("refund acknowledges once its own purchase is revoked, whatever unrelated QA rights remain", async () => {
  for (const patch of [{ legacy: true },{ unrelated: true },{ legacy: true,unrelated: true }]) {
    const s = setup(); Object.assign(s.state,patch);
    assertEquals((await handleQaSandboxStripeWebhook(await request(event("charge.refunded")),s.deps)).status,200,JSON.stringify(patch));
    assertEquals([s.state.row.status,s.state.commits,s.state.signs],["refunded",1,0]);
    assertEquals(s.state.snapshots.every(value => (value as { state?: string }[]).every(right => right.state === "revoked")),true);
  }
});
Deno.test("refund retries on a QA product mismatch or another owned Pro purchase, unrelated rights or not", async () => {
  for (const patch of [{ mismatch: true },{ mismatch: true,unrelated: true,legacy: true },{ secondOwned: true },{ secondOwned: true,legacy: true }]) {
    const s = setup(); Object.assign(s.state,patch);
    assertEquals((await handleQaSandboxStripeWebhook(await request(event("charge.refunded")),s.deps)).status,502,JSON.stringify(patch));
    assertEquals([s.state.row.status,s.state.signs],["refunded",0]);
  }
});

// The live Stripe account is shared with another product whose own endpoint subscribes to the same
// event types, so this endpoint also receives that product's events. A signed event that is not
// provably Still's is acknowledged with 200 and touches nothing: no ledger, RevenueCat or Stripe write.
const FOREIGN_SESSION = "cs_test_Foreign", FOREIGN_INTENT = "pi_Foreign", FOREIGN_CHARGE = "ch_Foreign";
const STRANGER_OP = "55555555-5555-5555-5555-555555555555", STRANGER_HOLDER = "66666666-6666-6666-6666-666666666666";
const STILL_PRICE = "price_Fixture", STILL_PRODUCT = "prod_Fixture";
type StripeFixture = { metadata?: Record<string, unknown>; reference?: unknown; price?: string; product?: string; intent?: string | null;
  sessions?: "none" | "one"; currency?: string; lines?: "ok" | "fail"; sessionRead?: "ok" | "fail" };
function stripe(o: StripeFixture = {}) {
  const calls: string[] = [];
  const session = { object: "checkout.session", id: FOREIGN_SESSION, livemode: false, mode: "payment", payment_intent: FOREIGN_INTENT,
    metadata: o.metadata ?? {}, client_reference_id: o.reference ?? null, currency: o.currency ?? "usd", amount_subtotal: 2500, amount_total: 2500,
    status: "complete", payment_status: "paid", created: CREATED };
  const fetcher = ((url: string | URL | Request, init: RequestInit = {}) => {
    const target = String(url); calls.push(target);
    if (init.method && init.method !== "GET") throw Error("must not write to Stripe");
    if (target.includes("revenuecat.com")) throw Error("must not call RevenueCat");
    if (target.endsWith("/account")) return Promise.resolve(Response.json({ object: "account", id: "acct_Fixture" }));
    if (target.includes("/charges/")) return Promise.resolve(Response.json({ object: "charge", id: FOREIGN_CHARGE, livemode: false, paid: true,
      status: "succeeded", currency: o.currency ?? "usd", amount: 2500, amount_refunded: 2500, refunded: true,
      payment_intent: o.intent === undefined ? FOREIGN_INTENT : o.intent }));
    if (target.includes("?payment_intent=")) return Promise.resolve(Response.json({ object: "list", url: "/v1/checkout/sessions", has_more: false,
      data: o.sessions === "none" ? [] : [session] }));
    if (target.includes("/line_items?")) return Promise.resolve(o.lines === "fail" ? new Response("{}", { status: 503 }) : Response.json({
      object: "list", has_more: false, data: [{ object: "item", quantity: 1, currency: "usd", amount_subtotal: 2500, amount_total: 2500,
        price: { object: "price", id: o.price ?? "price_OtherProduct", currency: "usd", unit_amount: 2500, type: "one_time", recurring: null,
          livemode: false, product: { object: "product", id: o.product ?? "prod_OtherProduct", livemode: false } } }] }));
    return Promise.resolve(o.sessionRead === "fail" ? new Response("{}", { status: 503 }) : Response.json(session));
  }) as typeof fetch;
  const adapter = new QaSandboxManagedCheckout({ stripeTestKey: "sk_test_SyntheticOnly", priceId: STILL_PRICE, priceAmountMinor: 999, retiredPriceIds: [], productId: STILL_PRODUCT, stripeAccountId: "acct_Fixture",
    revenueCatStripePublicKey: "syntheticPublic", successUrl: "https://stillapp.fit/qa/success", cancelUrl: "https://stillapp.fit/qa/cancel" }, fetcher);
  return { adapter, calls };
}
function composed(o: StripeFixture = {}) {
  const s = setup(), provider = stripe(o);
  const deps = { ...s.deps, ownership: provider.adapter, refunds: provider.adapter };
  return { state: s.state, deps, calls: provider.calls };
}
function foreignEvent(type: string, object: Record<string, unknown> = {}) {
  return event(type, { id: "evt_Foreign", data: { object: type === "charge.refunded" ? { object: "charge", id: FOREIGN_CHARGE, livemode: false } :
    { object: "checkout.session", id: FOREIGN_SESSION, livemode: false, payment_status: "paid", ...object } } });
}
function untouched(state: ReturnType<typeof setup>["state"], calls: string[]) {
  assertEquals([state.reads, state.recoveries, state.imports, state.creates, state.begins, state.commits, state.signs, state.refunds],
    [0, 0, 0, 0, 0, 0, 0, 0]);
  assertEquals(state.mutations, []);
  assertEquals(calls.some(call => call.includes("revenuecat.com")), false);
}
const CHECKOUT_TYPES = ["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed", "checkout.session.expired"];
Deno.test("QA foreign checkout session without Still metadata is acknowledged and touches nothing, for every subscribed checkout type", async () => {
  for (const type of CHECKOUT_TYPES) {
    const c = composed();
    const response = await handleQaSandboxStripeWebhook(await request(foreignEvent(type)), c.deps);
    assertEquals(response.status, 200, type); assertEquals(await response.json(), { received: true });
    untouched(c.state, c.calls);
    // Ownership is decided by one read of the Session's line items, never the ledger.
    assertEquals(c.calls.every(call => call.includes(`/checkout/sessions/${FOREIGN_SESSION}/line_items?`)), true, type);
  }
});
Deno.test("QA foreign session with UUID-looking metadata but another Price is ignored before any ledger read", async () => {
  for (const shape of [{ reference: STRANGER_HOLDER }, { reference: STRANGER_HOLDER, metadata: { operation_id: STRANGER_OP } },
    // Even identifiers that would match a real Still operation are not enough without Still's Price.
    { reference: HOLDER, metadata: { operation_id: OP } }]) {
    for (const type of CHECKOUT_TYPES) {
      const c = composed(shape);
      assertEquals((await handleQaSandboxStripeWebhook(await request(foreignEvent(type, { metadata: shape.metadata ?? {}, client_reference_id: shape.reference })), c.deps)).status, 200, type);
      untouched(c.state, c.calls);
    }
  }
});
Deno.test("QA foreign charge.refunded is acknowledged without any ledger, RevenueCat or Stripe write", async () => {
  for (const shape of [{ intent: null }, { sessions: "none" as const }, {}, { reference: STRANGER_HOLDER, metadata: { operation_id: STRANGER_OP } },
    { reference: HOLDER, metadata: { operation_id: OP } }, { currency: "eur" }]) {
    const c = composed(shape);
    const response = await handleQaSandboxStripeWebhook(await request(foreignEvent("charge.refunded")), c.deps);
    assertEquals(response.status, 200, JSON.stringify(shape)); assertEquals(await response.json(), { received: true });
    untouched(c.state, c.calls);
  }
});
Deno.test("QA Still-priced session without Still metadata is never silently dropped", async () => {
  for (const type of [...CHECKOUT_TYPES, "charge.refunded"]) {
    const c = composed({ price: STILL_PRICE, product: STILL_PRODUCT });
    assertEquals((await handleQaSandboxStripeWebhook(await request(foreignEvent(type)), c.deps)).status, 502, type);
    untouched(c.state, c.calls);
  }
  // Still's product under another Price is Still's too.
  const product = composed({ product: STILL_PRODUCT });
  assertEquals((await handleQaSandboxStripeWebhook(await request(foreignEvent("checkout.session.completed")), product.deps)).status, 502);
});
Deno.test("QA ownership that cannot be read yet retries instead of acknowledging", async () => {
  for (const type of [...CHECKOUT_TYPES, "charge.refunded"]) {
    const c = composed({ lines: "fail" });
    assertEquals((await handleQaSandboxStripeWebhook(await request(foreignEvent(type)), c.deps)).status, 502, type);
    untouched(c.state, c.calls);
  }
});
Deno.test("QA Still-owned refund that cannot complete still retries", async () => {
  const c = composed({ price: STILL_PRICE, product: STILL_PRODUCT, reference: HOLDER, metadata: { operation_id: OP }, sessionRead: "fail" });
  assertEquals((await handleQaSandboxStripeWebhook(await request(foreignEvent("charge.refunded")), c.deps)).status, 502);
  untouched(c.state, c.calls);
});
Deno.test("QA unsigned or malformed foreign payloads stay 400 with no provider work", async () => {
  for (const options of [{ header: null }, { secret: "whsec_Other" }]) {
    const c = composed();
    assertEquals((await handleQaSandboxStripeWebhook(await request(foreignEvent("checkout.session.completed"), options), c.deps)).status, 400);
    assertEquals(c.calls, []); untouched(c.state, c.calls);
  }
  for (const value of [foreignEvent("checkout.session.completed", { object: "payment_intent" }), foreignEvent("checkout.session.completed", { id: "pi_Foreign" }),
    event("charge.refunded", { data: { object: { object: "charge", id: "pi_Foreign", livemode: false } } })]) {
    const c = composed();
    assertEquals((await handleQaSandboxStripeWebhook(await request(value), c.deps)).status, 400);
    assertEquals(c.calls, []); untouched(c.state, c.calls);
  }
});
