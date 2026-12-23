import { assert, assertEquals } from "@std/assert";
import { adopting, bindingAdopter, readProductionCheckoutConfig, readProductionCheckoutRuntime, handleProductionCheckout, handleProductionCheckoutUnavailable } from "./production-checkout-runtime.ts";
import { handleProductionStripeWebhook, readProductionStripeWebhookRuntime } from "./production-stripe-webhook.ts";
import { handleManagedCheckout, type ManagedCheckoutRequestDeps } from "./managed-checkout-handler.ts";
import type { PurchaseOperation, PurchaseOperationStatus, PurchaseOperationStore } from "./purchase-operation-store.ts";
import { authenticatedClaims, signHs256 } from "./jwt.ts";

const HOLDER="11111111-1111-4111-8111-111111111111", OP="22222222-2222-4222-8222-222222222222";
const HASH="a".repeat(64), SESSION="cs_live_Synthetic", SECRET="synthetic-jwt", URL="https://project.example.test";
const ADMISSION={ surface:"chrome_desktop",build:"3.0.0.1" } as const;
function b64(value: ArrayBuffer): string { return btoa(String.fromCharCode(...new Uint8Array(value))); }
async function request(body: unknown = { access_schema:1,...ADMISSION }) {
  const token=await signHs256({ sub:HOLDER,...authenticatedClaims(URL),exp:Math.floor(Date.now()/1000)+600 },SECRET);
  return new Request(URL,{ method:"POST",headers:{ Authorization:`Bearer ${token}`,"content-type":"application/json" },body:JSON.stringify(body) });
}
async function configurationInputs(): Promise<Record<string,string>> {
  const keys = await crypto.subtle.generateKey("Ed25519",true,["sign","verify"]); assert("privateKey" in keys);
  const apple = await crypto.subtle.generateKey({ name:"ECDSA",namedCurve:"P-256" },true,["sign","verify"]);
  return { ACCESS_PROOF_ENVIRONMENT:"production", SUPABASE_URL:URL,SUPABASE_ANON_KEY:"synthetic-public",SUPABASE_JWT_SECRET:SECRET,
    ENTITLEMENT_WRITER_DB_URL:"postgres://still_entitlement_writer:synthetic@db.example.test/postgres",
    ACCESS_PROOF_KEY_ID:"prod-synthetic",
    ACCESS_PROOF_PRIVATE_KEY_PKCS8_BASE64:b64(await crypto.subtle.exportKey("pkcs8",keys.privateKey)),
    ACCESS_PROOF_PUBLIC_KEY_HEX:Array.from(new Uint8Array(await crypto.subtle.exportKey("raw",keys.publicKey)),b => b.toString(16).padStart(2,"0")).join(""),
    ACCESS_APPLE_PRODUCTS_JSON:JSON.stringify([{ bundleId:"com.example.still",appAppleId:1234,productId:"still_pro_v3" }]),
    APP_STORE_SERVER_PRIVATE_KEY:`-----BEGIN PRIVATE KEY-----\n${b64(await crypto.subtle.exportKey("pkcs8",apple.privateKey))}\n-----END PRIVATE KEY-----`,
    APP_STORE_SERVER_KEY_ID:"TESTKEY123",APP_STORE_SERVER_ISSUER_ID:HOLDER,
    STRIPE_SECRET_API_KEY:"sk_live_synthetic123",STRIPE_ACCOUNT_ID:"acct_synthetic",
    STRIPE_API_VERSION:"2026-09-30.endive",STRIPE_PRICE_ID:"price_synthetic",STRIPE_PRICE_AMOUNT_MINOR:"999",STRIPE_PRODUCT_ID:"prod_synthetic",
    REVENUECAT_STRIPE_PUBLIC_API_KEY:"syntheticStripePublic",WEB_RETURN_ORIGIN:"https://return.example.test",
    WEB_RETURN_PATHS_JSON:JSON.stringify({ success:"/checkout/success",cancel:"/checkout/cancel" }),
    REVENUECAT_PROJECT_ID:"proj_synthetic",REVENUECAT_ACCESS_SECRET_API_KEY:"synthetic-live-server",
    ACCESS_PROVIDER_PRODUCTS_JSON:JSON.stringify([{ product_id:"product_rc",app_id:"app_live",store:"stripe",store_identifier:"price_synthetic",entitlement_lookup_key:"still_pro_v3",benefit_product:"still_pro_v3" }]),
  };
}
function setup() {
  const now = () => new Date().toISOString();
  const state = { row: null as PurchaseOperation<"production"> | null, creates: 0, imports: 0, paid: false, saleEnabled: true, confirmed: true };
  const operations: PurchaseOperationStore<"production"> = {
    prepare: () => {
      if (!state.saleEnabled) throw new Error("SQL sales admission refused");
      state.row ??= { operation_id:OP,holder:HOLDER,environment:"production",configuration_hash:HASH,stripe_session_id:null,
        status:"prepared",creation_started_at:null,paid_at:null,created_at:now(),updated_at:now() };
      return Promise.resolve({ ...state.row });
    },
    read: (op,holder) => Promise.resolve(state.row?.operation_id===op && state.row.holder===holder ? { ...state.row } : null),
    claimCreation: () => {
      if (!state.saleEnabled) throw new Error("SQL sales admission refused");
      assert(state.row); const claimed=state.row.creation_started_at===null;
      state.row={ ...state.row,creation_started_at:state.row.creation_started_at ?? now() };
      return Promise.resolve({ operation:{ ...state.row },claimed });
    },
    bindSession: (_op,_holder,session) => { assert(state.row); state.row={ ...state.row,stripe_session_id:session,status:"session_bound" }; return Promise.resolve({ ...state.row }); },
    recordStatus: (_op,_session,status) => { assert(state.row); state.row={ ...state.row,status,paid_at:state.paid ? state.row.paid_at ?? now() : null }; return Promise.resolve({ ...state.row }); },
    recordDeletedAccountRefund: () => { throw new Error("not a refund route"); },
  };
  const recovery = () => state.paid ? { status:"recovered" as const,sessionId:SESSION,paymentState:"paid" as const } :
    { status:"created" as const,sessionId:SESSION,subtotalMinor: state.row?.price?.amountMinor ?? 999, checkoutUrl:`https://checkout.stripe.com/c/pay/${SESSION}` };
  const deps: ManagedCheckoutRequestDeps = { jwtSecret:SECRET,expected:authenticatedClaims(URL),environment:"production",configurationHash:HASH,
    limiter:{ consume:() => Promise.resolve(0) },accounts:{ confirmed:() => Promise.resolve(state.confirmed) },
    operationStore: admission => { assertEquals(admission,ADMISSION); return operations; },canGrant:() => Promise.resolve(true),admissionError:"sales_unavailable",
    billing:{ createCheckout:() => { state.creates++; return Promise.resolve(recovery()); },recoverCheckout:() => Promise.resolve(recovery()),
      recoverUnknownCheckout:() => Promise.resolve({ status:"unknown" }),trackCompletedPurchase:() => { state.imports++; return Promise.resolve({ status:"tracked" }); } } };
  return { state,deps };
}

Deno.test("production config binds live provider, real key pairs and complete private configuration", async () => {
  const values=await configurationInputs(); const config=await readProductionCheckoutConfig(name=>values[name]); assert(config);
  assertEquals(config.billing.environment,"production"); assertEquals(config.apple.environment,"production");
  for (const key of ["STRIPE_SECRET_API_KEY","REVENUECAT_ACCESS_SECRET_API_KEY","REVENUECAT_STRIPE_PUBLIC_API_KEY","SUPABASE_JWT_SECRET"]) {
    const changed=await readProductionCheckoutConfig(name=>name===key ? values[name]+"changed" : values[name]);
    assert(changed); assert(changed.configurationHash!==config.configurationHash);
  }
});

Deno.test("production composes its project-bound Supabase pooler writer without SQL calls", async () => {
  const values = await configurationInputs();
  const project = "abcdefghijklmnopqrst";
  values.SUPABASE_URL = `https://${project}.supabase.co`;
  let queries = 0;
  const sql = Object.assign(() => { queries++; throw new Error("must not query SQL during composition"); },
    { json: (value: unknown) => value }) as unknown as ReturnType<NonNullable<Parameters<typeof readProductionCheckoutRuntime>[1]>>;
  for (const port of ["", ":5432", ":6543"]) {
    values.ENTITLEMENT_WRITER_DB_URL = `postgresql://still_entitlement_writer.${project}:synthetic@aws-0-us-west-2.pooler.supabase.com${port}/postgres?sslmode=require`;
    assert(await readProductionCheckoutRuntime(name => values[name], () => sql), `pooler port ${port || "default"}`);
  }
  assertEquals(queries, 0);
});

Deno.test("production pooler writer rejects other roles, projects, suffixes and host spoofs", async () => {
  const values = await configurationInputs();
  const project = "abcdefghijklmnopqrst";
  values.SUPABASE_URL = `https://${project}.supabase.co`;
  const host = "aws-0-us-west-2.pooler.supabase.com";
  for (const [user, endpoint] of [
    [`postgres.${project}`, host], [`still_entitlement_writer.otherproject`, host],
    [`still_entitlement_writer.${project}.extra`, host], [`still_entitlement_writer.${project}`, "db.example.test"],
    [`still_entitlement_writer.${project}`, `${host}.evil.test`], [`still_entitlement_writer.${project}`, "evil-pooler.supabase.com"],
    [`still_entitlement_writer.${project}`, "aws-0-us-west-2.pooler.supabase.com.evil"],
    [`still_entitlement_writer.${project}`, `${host}:80`],
  ]) {
    values.ENTITLEMENT_WRITER_DB_URL = `postgresql://${user}:synthetic@${endpoint}/postgres`;
    assertEquals(await readProductionCheckoutConfig(name => values[name]), null, `${user}@${endpoint}`);
  }
  values.ENTITLEMENT_WRITER_DB_URL = `postgresql://still_entitlement_writer.${project}:synthetic@${host}/postgres`;
  for (const origin of [URL, `https://${project}.supabase.co.evil.test`, `https://${project}.supabase.co:8443`]) {
    values.SUPABASE_URL = origin;
    assertEquals(await readProductionCheckoutConfig(name => values[name]), null, origin);
  }
});

Deno.test("production cannot borrow QA secrets, sandbox signer, test key or elevated SQL role", async () => {
  const values=await configurationInputs(); let sqlCalls=0;
  for (const key of Object.keys(values).filter(key=>key!=="SUPABASE_JWT_SECRET")) {
    assertEquals(await readProductionCheckoutRuntime(name=>name===key ? undefined : values[name],()=>{ sqlCalls++; throw new Error("must not compose SQL"); }),null,key);
  }
  const patches: Record<string,string>[] = [{ ACCESS_PROOF_ENVIRONMENT:"sandbox" },{ STRIPE_SECRET_API_KEY:"sk_test_synthetic123" },
    { ENTITLEMENT_WRITER_DB_URL:"postgres://postgres:synthetic@db.example.test/postgres" }];
  for (const patch of patches) {
    assertEquals(await readProductionCheckoutConfig(name=>({ ...values,...patch })[name]),null);
  }
  assertEquals(await readProductionCheckoutConfig(name=>values[`STILL_QA_SANDBOX_${name}`]),null);
  assertEquals(sqlCalls,0);
});

Deno.test("production requires closed release metadata and verified confirmed holder", async () => {
  const s=setup();
  for (const body of [{ access_schema:1 },{ access_schema:1,...ADMISSION,holder:HOLDER },{ access_schema:1,...ADMISSION,surface:"safari_ios" },
    { access_schema:1,...ADMISSION,build:"../other" },{ access_schema:1,...ADMISSION,environment:"sandbox" }]) {
    assertEquals((await handleProductionCheckout(await request(body),s.deps,false)).status,400);
  }
  s.state.confirmed=false;
  assertEquals((await handleProductionCheckout(await request(),s.deps,false)).status,403);
  assertEquals(s.state.creates,0);
});

Deno.test("production creates once and recovers the same paid operation after sales stop", async () => {
  const s=setup();
  const first=await (await handleProductionCheckout(await request(),s.deps,false)).json();
  assertEquals(first.operation_id,OP); assertEquals(s.state.creates,1);
  s.state.saleEnabled=false; s.state.paid=true;
  const completed=await (await handleProductionCheckout(await request({ access_schema:1,...ADMISSION,operation_id:OP }),s.deps,true)).json();
  assertEquals(s.state.creates,1); assertEquals(s.state.imports,1); assertEquals(completed.status,"imported");
  assertEquals(completed.access.status,"unavailable"); // Import ACK alone grants nothing.
  assertEquals((await handleProductionCheckout(await request(),s.deps,false)).status,502);
});

Deno.test("production refuses sandbox operation or signer before provider import", async () => {
  for (const mismatch of ["operation","signer"]) {
    const s=setup(); await handleProductionCheckout(await request(),s.deps,false); assert(s.state.row); s.state.paid=true;
    if (mismatch==="operation") Object.assign(s.state.row,{ environment:"sandbox" });
    else Object.assign(s.deps,{ access:{ signer:{ environment:"sandbox" } } });
    assertEquals((await handleProductionCheckout(await request({ access_schema:1,...ADMISSION,operation_id:OP }),s.deps,true)).status,502);
    assertEquals(s.state.imports,0);
  }
});

Deno.test("missing production composition keeps authenticated route behavior", async () => {
  const read=(name:string)=>({ SUPABASE_URL:URL,SUPABASE_JWT_SECRET:SECRET } as Record<string,string>)[name];
  assertEquals((await handleProductionCheckoutUnavailable(new Request(URL,{ method:"POST" }),read)).status,401);
  assertEquals((await handleProductionCheckoutUnavailable(await request(),read)).status,502);
});

const FOREIGN="33333333-3333-4333-8333-333333333333", CHECKOUT=`https://checkout.stripe.com/c/pay/${SESSION}`;
const now=() => new Date().toISOString();
/** GET /v1/prices/{id} as Stripe answers it for the synthetic Prices (the pre-claim Price check). */
const STRIPE_AMOUNTS: Record<string,number> = { price_synthetic:999,price_syntheticnew:1500 };
function stripePrice(url: string, patch: Record<string,unknown> = {}) {
  const id = url.slice(url.lastIndexOf("/") + 1);
  return { object:"price",id,active:true,livemode:true,type:"one_time",recurring:null,currency:"usd",unit_amount:STRIPE_AMOUNTS[id] ?? 999,product:"prod_synthetic",...patch };
}
Deno.test("actual composed runtime uses fixed production RPCs, live readback, RC import and real signed production proof", async () => {
  const values = await configurationInputs(); const originalFetch = globalThis.fetch;
  const rpcCalls: string[] = []; let operation: PurchaseOperation<"production"> | null = null, paid = false, imported = false, creates = 0;
  let price: { price_id: string; amount_minor: number; currency: string } | null = null;
  const sql = Object.assign((strings: TemplateStringsArray,...parameters: unknown[]) => {
    const rpc = /public\.([a-z_]+)\(/.exec(strings.join("?"))?.[1] ?? ""; rpcCalls.push(rpc); assert(!rpc.startsWith("qa_sandbox_"));
    if (rpc === "consume_rate_limit") { assert(String(parameters[0]).startsWith("checkout:")); return Promise.resolve([{ wait:0 }]); }
    if (rpc === "production_prepare_checkout_operation_accepting") {
      assertEquals(parameters.slice(4),[ADMISSION.surface,ADMISSION.build]);
      // The current fingerprint first, then the legacy one computed from the same values.
      assertEquals(String(parameters[3]).split(",").length,2); assertEquals(String(parameters[3]).split(",")[0],parameters[2]);
      operation ??= { operation_id:parameters[0] as string,holder:parameters[1] as string,environment:"production",configuration_hash:parameters[2] as string,
        stripe_session_id:null,status:"prepared",creation_started_at:null,paid_at:null,created_at:now(),updated_at:now() };
      return Promise.resolve([{ result:{ operation:{ ...operation },price } }]);
    }
    if (rpc === "production_claim_priced_checkout") {
      assertEquals(parameters.slice(3),[ADMISSION.surface,ADMISSION.build,"price_synthetic",999,"usd",null]);
      assert(operation); const claimed = operation.creation_started_at === null;
      operation = { ...operation,creation_started_at:operation.creation_started_at ?? now() };
      if (claimed) price = { price_id:parameters[5] as string,amount_minor:parameters[6] as number,currency:"usd" };
      return Promise.resolve([{ result:{ operation:{ ...operation },claimed,price } }]);
    }
    if (rpc === "production_claim_checkout_creation") {
      assert(operation?.creation_started_at); return Promise.resolve([{ result:{ operation:{ ...operation },claimed:false } }]);
    }
    if (rpc === "production_bind_checkout_session") {
      assert(operation); operation = { ...operation,stripe_session_id:parameters[2] as string,status:"session_bound" }; return Promise.resolve([{ result:{ ...operation } }]);
    }
    if (rpc === "production_read_priced_checkout_operation") return Promise.resolve([{ result:operation ? { operation:{ ...operation },price } : null }]);
    if (rpc === "production_record_checkout_status") {
      assert(operation); const status = parameters[2] as PurchaseOperationStatus;
      operation = { ...operation,status,paid_at:["paid_verified","import_pending","imported","access_observed"].includes(status) ? operation.paid_at ?? now() : operation.paid_at };
      return Promise.resolve([{ result:{ ...operation } }]);
    }
    if (rpc === "begin_access_observation") { assertEquals(parameters[1],"production"); return Promise.resolve([{ token:FOREIGN }]); }
    if (rpc === "read_linked_apple_transactions") { assertEquals(parameters[1],"production"); return Promise.resolve([{ result:[] }]); }
    if (rpc === "commit_access_observation") {
      assertEquals(parameters[1],"production"); const hasRights = (parameters[3] as unknown[]).length > 0, time = Date.now();
      const rights = hasRights ? [{ right:OP,holder:HOLDER,revision:1,verified_at:time }] : [];
      return Promise.resolve([{ result:{ status:"committed",rights,observed_rights:rights,revocations:[],issuer_time:time } }]);
    }
    if (rpc === "confirm_access_observation") { assertEquals(parameters[1],"production"); return Promise.resolve([{ confirmed:true }]); }
    throw new Error("Unexpected production RPC");
  },{ json:(value: unknown) => value }) as unknown as ReturnType<NonNullable<Parameters<typeof readProductionCheckoutRuntime>[1]>>;
  globalThis.fetch = (input,init) => {
    const url = String(input), respond = (value: unknown) => Promise.resolve(new Response(JSON.stringify(value),{ headers:{"content-type":"application/json"} }));
    if (url === `${URL}/auth/v1/user`) return respond({ id:HOLDER,is_anonymous:false,email_confirmed_at:now() });
    if (url.startsWith("https://api.stripe.com")) {
      assertEquals(new Headers(init?.headers).get("Stripe-Version"),"2026-09-30.endive");
      assertEquals(new Headers(init?.headers).get("Authorization"),"Bearer sk_live_synthetic123");
      if (url.endsWith("/v1/account")) return respond({ object:"account",id:"acct_synthetic" });
      if (url.includes("/v1/prices/")) return respond(stripePrice(url));
      if (url.endsWith("/v1/payment_intents/pi_synthetic")) return respond({ object:"payment_intent",id:"pi_synthetic",livemode:true,currency:"usd",amount:999,status:"succeeded",latest_charge:"ch_synthetic" });
      if (url.endsWith("/v1/charges/ch_synthetic")) return respond({ object:"charge",id:"ch_synthetic",payment_intent:"pi_synthetic",livemode:true,currency:"usd",paid:true,status:"succeeded",amount:999,amount_refunded:0,refunded:false });
      assert(operation);
      if (init?.method === "POST") {
        creates++; const body = new URLSearchParams(init.body as string);
        assertEquals(body.get("managed_payments[enabled]"),"true"); assertEquals(body.get("metadata[operation_id]"),operation.operation_id);
      }
      if (url.includes("/line_items?")) return respond({ object:"list",has_more:false,data:[{ object:"item",quantity:1,currency:"usd",amount_subtotal:999,amount_total:999,
        price:{ object:"price",id:"price_synthetic",currency:"usd",livemode:true,type:"one_time",recurring:null,unit_amount:999,
          product:{ object:"product",id:"prod_synthetic",livemode:true } } }] });
      return respond({ object:"checkout.session",id:SESSION,livemode:true,mode:"payment",managed_payments:{ enabled:true },client_reference_id:HOLDER,
        metadata:{ operation_id:operation.operation_id },payment_intent:"pi_synthetic",currency:"usd",amount_subtotal:999,amount_total:999,status:paid ? "complete" : "open",payment_status:paid ? "paid" : "unpaid",url:CHECKOUT });
    }
    if (url === "https://api.revenuecat.com/v1/receipts") {
      assertEquals(JSON.parse(init?.body as string),{ fetch_token:SESSION,app_user_id:HOLDER });
      assertEquals(new Headers(init?.headers).get("X-Platform"),"stripe"); imported = true; return Promise.resolve(new Response(null,{ status:204 }));
    }
    // Real RevenueCat shape: the purchase names its entitlement; products come from the entitlement read.
    const entitlement = { object:"entitlement",id:"entl_synthetic",state:"active",project_id:"proj_synthetic",lookup_key:"still_pro_v3" };
    if (url === "https://api.revenuecat.com/v2/projects/proj_synthetic/entitlements/entl_synthetic?expand=product") {
      return respond({ ...entitlement,products:{ object:"list",next_page:null,items:[{ object:"product",id:"product_rc",state:"active",app_id:"app_live",store_identifier:"price_synthetic",type:"one_time",one_time:{ is_consumable:null } }] } });
    }
    assert(url.startsWith(`https://api.revenuecat.com/v2/projects/proj_synthetic/customers/${HOLDER}/purchases?environment=production`));
    return respond({ object:"list",next_page:null,items:imported ? [{ object:"purchase",id:"purchase_synthetic",customer_id:HOLDER,environment:"production",
      product_id:"product_rc",store:"stripe",status:"owned",ownership:"purchased",purchased_at:Date.now(),revenue_in_usd:{ currency:"USD",gross:9.99 },
      entitlements:{ object:"list",next_page:null,items:[entitlement] } }] : [] });
  };
  try {
    const runtime = await readProductionCheckoutRuntime(name => values[name],() => sql); assert(runtime);
    const first = await (await handleProductionCheckout(await request(),runtime,false)).json();
    assertEquals(first.checkout_url,CHECKOUT); assertEquals(first.status,"session_bound"); paid = true;
    const result = await (await handleProductionCheckout(await request({ access_schema:1,...ADMISSION,operation_id:first.operation_id }),runtime,true)).json();
    assertEquals(result.status,"access_observed"); assertEquals(result.access.status,"verified"); assertEquals(creates,1);
    const decode = (text: string) => Uint8Array.from(atob(text.replace(/-/g,"+").replace(/_/g,"/")),b => b.charCodeAt(0));
    const envelope = JSON.parse(result.access.proofs[0]), canonical = new TextDecoder().decode(decode(envelope.payload)), claims = JSON.parse(canonical);
    assertEquals([claims.holder,claims.environment,claims.kind],[HOLDER,"production","paid_account"]);
    const publicKey = await crypto.subtle.importKey("raw",Uint8Array.from(values.ACCESS_PROOF_PUBLIC_KEY_HEX.match(/../g)!,b => parseInt(b,16)),"Ed25519",false,["verify"]);
    assert(await crypto.subtle.verify("Ed25519",publicKey,decode(envelope.signature),new TextEncoder().encode("still-access-proof-v1\n"+canonical)));
    assertEquals(rpcCalls.some(rpc => rpc === "set_entitlement" || rpc.startsWith("qa_sandbox_")),false);
  } finally { globalThis.fetch = originalFetch; }
});

Deno.test("optional checkout attribution is closed and malformed analytics never prevents functional checkout",async () => {
  const origin = "d".repeat(64), project = "e".repeat(64);
  for (const analytics of [null,{ originProof: origin,projectKeySha256: project },{ originProof: origin,projectKeySha256: project,event: "purchase_recorded" },{ originProof: "bad",projectKeySha256: project }]) {
    const s = setup(); let captured: unknown;
    const baseStore = s.deps.operationStore;
    const deps = { ...s.deps,operationStore: (admission: Parameters<typeof baseStore>[0],attribution: Parameters<typeof baseStore>[1]) => {
      captured=attribution; return baseStore(admission);
    } };
    const response=await handleProductionCheckout(await request({ access_schema:1,...ADMISSION,analytics }),deps,false);
    assertEquals(response.status,200); assertEquals(s.state.creates,1);
    assertEquals(captured,analytics && Object.keys(analytics).length===2 && analytics.originProof===origin ? analytics : undefined);
  }
});

Deno.test("switch redeployment refreshes a warmed checkout attribution gate in both directions",async () => {
  const values=await configurationInputs(); values.POSTHOG_PROJECT_KEY="synthetic-project";
  values.ANALYTICS_SUBJECTS_ENABLED="false";
  const projectKeySha256=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(values.POSTHOG_PROJECT_KEY))),b=>b.toString(16).padStart(2,"0")).join("");
  const calls:{ rpc:string; parameters:unknown[] }[]=[];
  const sql=Object.assign((strings:TemplateStringsArray,...parameters:unknown[])=>{
    calls.push({ rpc:/public\.([a-z_]+)\(/.exec(strings.join("?"))?.[1] ?? "",parameters });
    return Promise.resolve([{ result:null }]);
  },{ json:(value:unknown)=>value }) as unknown as ReturnType<NonNullable<Parameters<typeof readProductionCheckoutRuntime>[1]>>;
  const compose=()=>readProductionCheckoutRuntime(name=>values[name],()=>sql);
  const warmed=await compose(); assert(warmed);
  const probe=async (runtime:NonNullable<Awaited<ReturnType<typeof compose>>>)=>{
    await runtime.operationStore(ADMISSION,{ originProof:"d".repeat(64),projectKeySha256 }).claimCreation(OP,HOLDER,HASH).catch(()=>{});
    return calls.at(-1)!;
  };
  assertEquals((await probe(warmed)).rpc,"production_claim_checkout_creation");
  values.ANALYTICS_SUBJECTS_ENABLED="true";
  assertEquals((await probe(warmed)).rpc,"production_claim_checkout_creation","secret alone cannot refresh a cached runtime");
  const enabled=await compose(); assert(enabled);
  assertEquals((await probe(enabled)).rpc,"production_claim_checkout_with_analytics");
  assertEquals(calls.at(-1)!.parameters.at(-1),"d".repeat(64));
  values.ANALYTICS_SUBJECTS_ENABLED="false";
  assertEquals((await probe(enabled)).rpc,"production_claim_checkout_with_analytics","disable must also refresh checkout");
  const disabled=await compose(); assert(disabled);
  assertEquals((await probe(disabled)).rpc,"production_claim_checkout_creation");
  assertEquals(disabled.configurationHash,enabled.configurationHash,"optional analytics does not change functional payment binding");
});

// #612: the composed production runtime with fake SQL and a fake network, counting every account
// confirmation, provider call and database call one new checkout makes.
type Composed = { runtime: ManagedCheckoutRequestDeps; counts: { auth: number; stripe: number; posts: number; revenuecat: number; sql: number };
  rpcCalls: string[]; logs: string[]; forgetOperation: () => void; committed: number[] };
async function withComposed(options: { wrongMerchant?: boolean; owned?: boolean; confirmations?: number; salesRefused?: boolean; lookupDelayMs?: number;
  checkoutUrl?: () => string; lineItems?: (items: Record<string, unknown>) => Record<string, unknown>; price?: Record<string, unknown> }, run: (composed: Composed) => Promise<void>) {
  const values = await configurationInputs(); const originalFetch = globalThis.fetch, originalLog = console.log;
  const counts = { auth: 0, stripe: 0, posts: 0, revenuecat: 0, sql: 0 }, rpcCalls: string[] = [], logs: string[] = [], committed: number[] = [];
  const pause = () => options.lookupDelayMs ? new Promise(resolve => setTimeout(resolve,options.lookupDelayMs)) : Promise.resolve();
  let operation: PurchaseOperation<"production"> | null = null;
  let price: { price_id: string; amount_minor: number; currency: string } | null = null, expired = false;
  const sql = Object.assign((strings: TemplateStringsArray,...parameters: unknown[]) => {
    const rpc = /public\.([a-z_]+)\(/.exec(strings.join("?"))?.[1] ?? ""; rpcCalls.push(rpc); counts.sql++;
    if (rpc === "consume_rate_limit") return Promise.resolve([{ wait:0 }]);
    if (rpc === "production_adopt_checkout_binding") return Promise.resolve([{ result:{ moved:0 } }]);
    if (rpc === "production_prepare_checkout_operation_accepting" || rpc === "production_claim_priced_checkout") {
      // Stands in for production_checkout_admission: an unlisted surface/build is refused in SQL.
      if (options.salesRefused) return Promise.reject(Object.assign(new Error("sales admission refused"),{ code:"P0001" }));
    }
    if (rpc === "production_prepare_checkout_operation_accepting") {
      operation ??= { operation_id:parameters[0] as string,holder:parameters[1] as string,environment:"production",configuration_hash:parameters[2] as string,
        stripe_session_id:null,status:"prepared",creation_started_at:null,paid_at:null,created_at:now(),updated_at:now() };
      return Promise.resolve([{ result:{ operation:{ ...operation },price } }]);
    }
    if (rpc === "production_claim_priced_checkout" || rpc === "production_claim_checkout_creation") {
      assert(operation); const claimed = operation.creation_started_at === null;
      operation = { ...operation,creation_started_at:operation.creation_started_at ?? now() };
      if (claimed && rpc === "production_claim_priced_checkout") price = { price_id:parameters[5] as string,amount_minor:parameters[6] as number,currency:"usd" };
      return Promise.resolve([{ result:rpc === "production_claim_priced_checkout" ? { operation:{ ...operation },claimed,price } : { operation:{ ...operation },claimed } }]);
    }
    if (rpc === "production_bind_checkout_session") {
      assert(operation); operation = { ...operation,stripe_session_id:parameters[2] as string,status:"session_bound" }; return Promise.resolve([{ result:{ ...operation } }]);
    }
    if (rpc === "production_read_priced_checkout_operation") return Promise.resolve([{ result:operation ? { operation:{ ...operation },price } : null }]);
    if (rpc === "production_record_checkout_status") {
      assert(operation); operation = { ...operation,status:parameters[2] as PurchaseOperationStatus }; return Promise.resolve([{ result:{ ...operation } }]);
    }
    if (rpc === "begin_access_observation") return Promise.resolve([{ token:FOREIGN }]);
    if (rpc === "read_linked_apple_transactions") return pause().then(() => [{ result:[] }]);
    if (rpc === "commit_access_observation") {
      committed.push((parameters[3] as unknown[]).length);
      const hasRights = (parameters[3] as unknown[]).length > 0, time = Date.now();
      const rights = hasRights ? [{ right:OP,holder:HOLDER,revision:1,verified_at:time }] : [];
      return Promise.resolve([{ result:{ status:"committed",rights,observed_rights:rights,revocations:[],issuer_time:time } }]);
    }
    if (rpc === "confirm_access_observation") return Promise.resolve([{ confirmed:true }]);
    throw new Error("Unexpected production RPC");
  },{ json:(value: unknown) => value }) as unknown as ReturnType<NonNullable<Parameters<typeof readProductionCheckoutRuntime>[1]>>;
  const items = () => (options.lineItems ?? (value => value))({ object:"list",has_more:false,data:[{ object:"item",quantity:1,currency:"usd",amount_subtotal:999,amount_total:999,
    price:{ object:"price",id:"price_synthetic",currency:"usd",livemode:true,type:"one_time",recurring:null,unit_amount:999,
      product:{ object:"product",id:"prod_synthetic",livemode:true } } }] });
  globalThis.fetch = (input,init) => {
    const url = String(input), respond = (value: unknown) => Promise.resolve(new Response(JSON.stringify(value),{ headers:{"content-type":"application/json"} }));
    if (url === `${URL}/auth/v1/user`) {
      counts.auth++;
      // A sign-out (or account change) after the given number of confirmations: Auth stops confirming.
      const confirmed = counts.auth <= (options.confirmations ?? Infinity);
      return confirmed ? respond({ id:HOLDER,is_anonymous:false,email_confirmed_at:now() }) : Promise.resolve(new Response("{}",{ status:401 }));
    }
    if (url.startsWith("https://api.stripe.com")) {
      counts.stripe++;
      if (url.endsWith("/v1/account")) return respond({ object:"account",id:options.wrongMerchant ? "acct_other" : "acct_synthetic" });
      if (url.includes("/v1/prices/")) return respond(stripePrice(url,options.price));
      assert(operation);
      // An expired Session (POST .../expire) stays expired; `posts` counts Session creations only.
      if (init?.method === "POST" && url.endsWith(`/${SESSION}/expire`)) expired = true;
      const session = { object:"checkout.session",id:SESSION,livemode:true,mode:"payment",managed_payments:{ enabled:true },client_reference_id:HOLDER,
        metadata:{ operation_id:operation.operation_id },payment_intent:"pi_synthetic",currency:"usd",amount_subtotal:999,amount_total:999,
        status:expired ? "expired" : "open",payment_status:"unpaid",url:expired ? null : options.checkoutUrl?.() ?? CHECKOUT };
      if (init?.method === "POST" && expired) return respond(session);
      if (init?.method === "POST") { counts.posts++; return respond({ ...session,line_items:items() }); }
      if (url.includes("/line_items?")) return respond(items());
      return respond(session);
    }
    counts.revenuecat++;
    const lookup = () => {
    const entitlement = { object:"entitlement",id:"entl_synthetic",state:"active",project_id:"proj_synthetic",lookup_key:"still_pro_v3" };
    if (url.includes("/entitlements/entl_synthetic?expand=product")) {
      return respond({ ...entitlement,products:{ object:"list",next_page:null,items:[{ object:"product",id:"product_rc",state:"active",app_id:"app_live",store_identifier:"price_synthetic",type:"one_time",one_time:{ is_consumable:null } }] } });
    }
    assert(url.startsWith(`https://api.revenuecat.com/v2/projects/proj_synthetic/customers/${HOLDER}/purchases?environment=production`));
    return respond({ object:"list",next_page:null,items:options.owned ? [{ object:"purchase",id:"purchase_synthetic",customer_id:HOLDER,environment:"production",
      product_id:"product_rc",store:"stripe",status:"owned",ownership:"purchased",purchased_at:Date.now(),revenue_in_usd:{ currency:"USD",gross:9.99 },
      entitlements:{ object:"list",next_page:null,items:[entitlement] } }] : [] });
    };
    return pause().then(lookup);
  };
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try {
    const runtime = await readProductionCheckoutRuntime(name => values[name],() => sql); assert(runtime);
    await run({ runtime,counts,rpcCalls,logs,committed,forgetOperation: () => { operation = null; price = null; } });
  } finally { globalThis.fetch = originalFetch; console.log = originalLog; }
}
const reset = (c: Composed) => { for (const key of Object.keys(c.counts) as (keyof Composed["counts"])[]) c.counts[key] = 0; c.rpcCalls.length = 0; c.logs.length = 0; };

Deno.test("#612 a new checkout makes 6 account confirmations, 3 payment provider calls (1 once warm) and 9 database calls (10 on an instance's first)", async () => {
  await withComposed({},async c => {
    const first = await (await handleProductionCheckout(await request(),c.runtime,false)).json();
    assertEquals(first.checkout_url,CHECKOUT);
    // The merchant and active Price reads run alongside the existing-purchase check; then one POST.
    // The instance's first operation read also runs the legacy-fingerprint adoption sweep, once.
    assertEquals(c.counts,{ auth:6,stripe:3,posts:1,revenuecat:1,sql:10 });
    assertEquals(c.rpcCalls,["consume_rate_limit","production_adopt_checkout_binding","production_prepare_checkout_operation_accepting","begin_access_observation","read_linked_apple_transactions",
      "commit_access_observation","confirm_access_observation","production_claim_priced_checkout","production_bind_checkout_session","production_claim_checkout_creation"]);
  });
  // A second new checkout served by the same warm instance reuses the provider account and Price checks.
  await withComposed({},async c => {
    await handleProductionCheckout(await request(),c.runtime,false);
    c.forgetOperation(); reset(c);
    assertEquals((await (await handleProductionCheckout(await request(),c.runtime,false)).json()).checkout_url,CHECKOUT);
    assertEquals(c.counts,{ auth:6,stripe:1,posts:1,revenuecat:1,sql:9 });
  });
});

// The SQL admission itself (production_checkout_admission refusing an unlisted surface or build) is
// proven against a real database in supabase/tests/production_purchase_operations_test.ts.
Deno.test("#612 a refused prepare (sales admission) returns 502 before any claim or provider call", async () => {
  await withComposed({ salesRefused:true },async c => {
    const response = await handleProductionCheckout(await request({ access_schema:1,surface:"chrome_desktop",build:"9.9.9" }),c.runtime,false);
    assertEquals(response.status,502);
    assertEquals([c.counts.stripe,c.counts.posts],[0,0]);
    assertEquals(c.rpcCalls.includes("production_claim_priced_checkout"),false);
  });
});

Deno.test("#612 an account that already owns Still Pro is refused before a new payment handoff", async () => {
  await withComposed({ owned:true },async c => {
    const response = await handleProductionCheckout(await request(),c.runtime,false);
    assertEquals(response.status,409);
    assertEquals((await response.json()).error,"already_entitled");
    // Only the merchant and active Price GETs, with no customer data.
    assertEquals([c.counts.stripe,c.counts.posts],[2,0]);
    assertEquals(c.rpcCalls.includes("production_claim_priced_checkout"),false);
  });
});

Deno.test("#612 a sign-out or account change at any point stops the checkout at the next kept confirmation", async () => {
  // confirmations = how many live confirmations succeed before Auth stops confirming the account.
  // Live confirmations: 1 start, 2 before the existing-purchase check commits, 3 before it confirms,
  // 4 before the one-way claim, 5 immediately before the payment session is created, 6 after it is
  // created and before its address is returned.
  for (const [confirmations,status,claims,posts] of [[0,403,0,0],[1,502,0,0],[2,502,0,0],[3,502,0,0],[4,502,1,0],[5,502,1,1]] as const) {
    await withComposed({ confirmations },async c => {
      const response = await handleProductionCheckout(await request(),c.runtime,false);
      assertEquals(response.status,status,`after ${confirmations}`);
      assertEquals("checkout_url" in await response.json(),false,`after ${confirmations}`);
      assertEquals(c.rpcCalls.filter(rpc => rpc === "production_claim_priced_checkout").length,claims,`after ${confirmations}`);
      assertEquals(c.counts.posts,posts,`after ${confirmations}`);
    });
  }
  await withComposed({ confirmations:6 },async c => {
    assertEquals((await (await handleProductionCheckout(await request(),c.runtime,false)).json()).checkout_url,CHECKOUT);
  });
});

Deno.test("#612 an owner signed out during the existing-purchase check: nothing recorded, no already_entitled, no claim", async () => {
  // Revoked after the start check: the check's live confirmation before its commit fails, so no
  // right is recorded (the shared check still commits an empty observation, which grants nothing).
  await withComposed({ owned:true,confirmations:1 },async c => {
    const response = await handleProductionCheckout(await request(),c.runtime,false);
    assertEquals(response.status,502);
    assertEquals(c.committed.every(count => count === 0),true);
    assertEquals(c.rpcCalls.includes("confirm_access_observation"),false);
    assertEquals(c.rpcCalls.includes("production_claim_priced_checkout"),false);
    assertEquals(c.counts.posts,0);
  });
  // Revoked after the commit: the live confirmation before confirming the observation fails, so the
  // owner gets no already_entitled answer and still no claim.
  await withComposed({ owned:true,confirmations:2 },async c => {
    const response = await handleProductionCheckout(await request(),c.runtime,false);
    assertEquals(response.status,502);
    assertEquals(c.rpcCalls.includes("confirm_access_observation"),false);
    assertEquals(c.rpcCalls.includes("production_claim_priced_checkout"),false);
    assertEquals(c.counts.posts,0);
  });
  await withComposed({ owned:true,confirmations:3 },async c => {
    assertEquals((await handleProductionCheckout(await request(),c.runtime,false)).status,409);
  });
});

Deno.test("#612 one open checkout per account: a retry resumes the same operation and never creates a second session", async () => {
  await withComposed({},async c => {
    const first = await (await handleProductionCheckout(await request(),c.runtime,false)).json();
    const retry = await (await handleProductionCheckout(await request(),c.runtime,false)).json();
    assertEquals(retry.operation_id,first.operation_id);
    assertEquals(retry.checkout_url,CHECKOUT);
    assertEquals(c.counts.posts,1);
  });
});

Deno.test("#612 the returned session is verified as Still's own product and price from the create reply", async () => {
  const line = (items: Record<string,unknown>) => (items.data as Record<string,unknown>[])[0]!;
  const price = (items: Record<string,unknown>) => line(items).price as Record<string,unknown>;
  for (const patch of [
    (items: Record<string,unknown>) => ({ ...items,data:[{ ...line(items),price:{ ...price(items),id:"price_other" } }] }),
    (items: Record<string,unknown>) => ({ ...items,data:[{ ...line(items),price:{ ...price(items),product:{ object:"product",id:"prod_other",livemode:true } } }] }),
    (items: Record<string,unknown>) => ({ ...items,data:[{ ...line(items),price:{ ...price(items),unit_amount:1 } }] }),
    (items: Record<string,unknown>) => ({ ...items,data:[line(items),line(items)] }),
  ]) {
    await withComposed({ lineItems:patch },async c => {
      const result = await (await handleProductionCheckout(await request(),c.runtime,false)).json();
      assertEquals("checkout_url" in result,false);
      // Never handed out: the Session is expired, so the account's one open checkout is released.
      assertEquals(result.status,"closed_unpaid");
      assertEquals(c.counts.posts,1);
    });
  }
});

Deno.test("#612 create-web-checkout logs one timing line of step names and milliseconds, and nothing identifying", async () => {
  await withComposed({},async c => {
    const token = (await request()).headers.get("Authorization")!.slice(7);
    const first = await (await handleProductionCheckout(await request(),c.runtime,false)).json();
    const lines = c.logs.filter(line => line.includes("checkout_timing"));
    assertEquals(lines.length,1);
    const summary = JSON.parse(lines[0]!);
    assertEquals(Object.keys(summary).sort(),["event","first_request","inner","status","steps","total_ms"]);
    assertEquals([summary.event,summary.status,typeof summary.total_ms,typeof summary.first_request],["checkout_timing",200,"number","boolean"]);
    assertEquals(summary.inner["provider.merchant"].n,1);
    // Four top-level confirmations; the two inside the existing-purchase check are listed as inner.
    assertEquals([summary.steps["auth.confirm"].n,summary.inner["auth.confirm"].n],[4,2]);
    assertEquals([summary.steps["auth.jwt"].n,summary.steps["access.check"].n,summary.steps["provider.create"].n],[1,1,1]);
    for (const part of [summary.steps,summary.inner] as Record<string,{ n: number; ms: number }>[]) {
      for (const [step,total] of Object.entries(part)) {
        assert(/^[a-z_]+(?:\.[a-z_]+)?$/.test(step),step);
        assertEquals(Object.keys(total).sort(),["ms","n"]);
      }
    }
    for (const secret of [HOLDER,first.operation_id,SESSION,CHECKOUT,token,"acct_synthetic","price_synthetic","prod_synthetic"]) {
      assertEquals(lines[0]!.includes(secret),false);
    }
    // The completion route is unchanged and adds no timing line.
    c.logs.length = 0;
    await handleProductionCheckout(await request({ access_schema:1,...ADMISSION,operation_id:first.operation_id }),c.runtime,true);
    assertEquals(c.logs.some(line => line.includes("checkout_timing")),false);
  });
});

Deno.test("#612 an unsigned OPTIONS warm-up is answered at once, before auth, rate limit, database or providers", async () => {
  await withComposed({},async c => {
    const response = await handleProductionCheckout(new Request(URL,{ method:"OPTIONS" }),c.runtime,false);
    assertEquals(response.status,204);
    assertEquals(response.headers.get("access-control-allow-origin") !== null,true);
    assertEquals(c.counts,{ auth:0,stripe:0,posts:0,revenuecat:0,sql:0 });
    assertEquals(c.rpcCalls.includes("consume_rate_limit"),false);
    assertEquals(c.logs.length,0);
  });
});

Deno.test("#612 lookups run together are counted once: top-level steps never add up to more than total_ms", async () => {
  await withComposed({ lookupDelayMs:40 },async c => {
    await handleProductionCheckout(await request(),c.runtime,false);
    const summary = JSON.parse(c.logs.find(line => line.includes("checkout_timing"))!);
    const steps = Object.values(summary.steps as Record<string,{ ms: number }>).reduce((sum,step) => sum + step.ms,0);
    assert(steps <= summary.total_ms,`${steps} > ${summary.total_ms}`);
    // The two 40 ms lookups overlap: each is listed as inner, inside the one access.check step.
    assert(summary.inner["access.rights_lookup"].ms >= 39 && summary.inner["access.apple_refresh"].ms >= 39);
    assert(summary.steps["access.check"].ms < summary.inner["access.rights_lookup"].ms + summary.inner["access.apple_refresh"].ms);
    assertEquals(summary.steps["access.rights_lookup"],undefined);
  });
});

Deno.test("#612 the timing line says whether a request is the instance's first, a warm-up OPTIONS included", async () => {
  await withComposed({},async c => {
    const firstLines = async (warm: boolean) => {
      const instance = { served: false }; // A fresh function instance.
      if (warm) assertEquals((await handleManagedCheckout(new Request(URL,{ method:"OPTIONS" }),c.runtime,false,instance)).status,204);
      for (let i = 0; i < 2; i++) { c.forgetOperation(); await handleManagedCheckout(await request(),c.runtime,false,instance); }
      const flags = c.logs.filter(line => line.includes("checkout_timing")).map(line => JSON.parse(line).first_request);
      c.logs.length = 0;
      return flags;
    };
    assertEquals(await firstLines(false),[true,false]);
    assertEquals(await firstLines(true),[false,false]);
  });
});

Deno.test("an open Stripe g/pay session resumes after an uncertain reply without another POST", async () => {
  const valid = CHECKOUT.replace("/c/pay/", "/g/pay/") + "#abc_123%2B";
  let url = valid.replace(SESSION, SESSION + "other");
  await withComposed({ checkoutUrl: () => url }, async c => {
    const first = await (await handleProductionCheckout(await request(), c.runtime, false)).json();
    assertEquals(first.status, "recovery_required");
    assertEquals(first.checkout_url, undefined);
    url = valid;
    const retry = await (await handleProductionCheckout(await request(), c.runtime, false)).json();
    assertEquals(retry.operation_id, first.operation_id);
    assertEquals(retry.status, "session_bound");
    assertEquals(retry.checkout_url, valid);
    assertEquals(c.counts.posts, 1);
    assertEquals(c.logs.join("").includes(valid), false);
  });
  await withComposed({ checkoutUrl: () => valid }, async c => {
    const first = await (await handleProductionCheckout(await request(), c.runtime, false)).json();
    assertEquals(first.checkout_url, valid);
    assertEquals(first.status, "session_bound");
  });
});

Deno.test("a wrong STRIPE_PRICE_AMOUNT_MINOR refuses the checkout before the claim: nothing is recorded or spent, and a fix resumes", async () => {
  // Stripe says the active Price charges 1500; configuration says 999.
  for (const price of [{ unit_amount:1500 },{ currency:"eur" },{ active:false },{ type:"recurring",recurring:{ interval:"month" } },{ product:"prod_other" },{ livemode:false }]) {
    await withComposed({ price },async c => {
      const original = console.error, logged: unknown[][] = []; console.error = (...args: unknown[]) => { logged.push(args); };
      try { assertEquals((await handleProductionCheckout(await request(),c.runtime,false)).status,502,JSON.stringify(price)); }
      finally { console.error = original; }
      // No claim RPC (so no Price recorded) and no Session created: the one-way claim is not spent.
      assertEquals(c.rpcCalls.includes("production_claim_priced_checkout"),false);
      assertEquals(c.counts.posts,0);
      // The refusal names a fixed reason, never an amount or an ID.
      assert(logged.length === 1 && !JSON.stringify(logged).includes("1500") && !JSON.stringify(logged).includes("price_synthetic"));
    });
  }
  // A failed check is never remembered: once Stripe and configuration agree, the same prepared operation proceeds.
  let price: Record<string,unknown> = { unit_amount:1500 };
  const original = console.error; console.error = () => {};
  try {
    await withComposed({ get price() { return price; } },async c => {
      assertEquals((await handleProductionCheckout(await request(),c.runtime,false)).status,502);
      price = {};
      const resumed = await (await handleProductionCheckout(await request(),c.runtime,false)).json();
      assertEquals(resumed.checkout_url,CHECKOUT);
      assertEquals(c.counts.posts,1);
    });
  } finally { console.error = original; }
});

Deno.test("merchant mismatch leaves the operation unclaimed and retryable", async () => {
  await withComposed({ wrongMerchant:true },async c => {
    assertEquals((await handleProductionCheckout(await request(),c.runtime,false)).status,502);
    assertEquals(c.rpcCalls.includes("production_claim_priced_checkout"),false);
    assertEquals(c.counts.posts,0);
  });
});

// ── Price switches ──────────────────────────────────────────────────────────────────────────────

const OLD_PRICE = "price_synthetic", NEW_PRICE = "price_syntheticnew";
const stripeMapping = (price: string, product: string) => ({ product_id:product,app_id:"app_live",store:"stripe",store_identifier:price,entitlement_lookup_key:"still_pro_v3",benefit_product:"still_pro_v3" });
async function switchedInputs(base?: Record<string,string>): Promise<Record<string,string>> {
  const values = base ?? await configurationInputs();
  return { ...values, STRIPE_PRICE_ID:NEW_PRICE, STRIPE_PRICE_AMOUNT_MINOR:"1500", STRIPE_RETIRED_PRICE_IDS:OLD_PRICE,
    ACCESS_PROVIDER_PRODUCTS_JSON:JSON.stringify([stripeMapping(OLD_PRICE,"product_rc"),stripeMapping(NEW_PRICE,"product_rc_new")]) };
}

Deno.test("switching the active Price leaves the configuration fingerprint unchanged; other settings still change it", async () => {
  const before = await configurationInputs();
  const after = await switchedInputs();
  for (const key of Object.keys(after)) if (!["STRIPE_PRICE_ID","STRIPE_PRICE_AMOUNT_MINOR","STRIPE_RETIRED_PRICE_IDS","ACCESS_PROVIDER_PRODUCTS_JSON"].includes(key)) after[key] = before[key]!;
  const a = await readProductionCheckoutConfig(name => before[name]); const b = await readProductionCheckoutConfig(name => after[name]);
  assert(a && b);
  assertEquals(b.configurationHash,a.configurationHash);
  assertEquals([b.billing.priceId,b.billing.priceAmountMinor,b.billing.retiredPriceIds],[NEW_PRICE,1500,[OLD_PRICE]]);
  // The legacy fingerprint (what operations created before this change carry) follows the old formula exactly.
  const legacyNames = ["STRIPE_SECRET_API_KEY","STRIPE_ACCOUNT_ID","STRIPE_API_VERSION","STRIPE_PRICE_ID","STRIPE_PRODUCT_ID","REVENUECAT_STRIPE_PUBLIC_API_KEY","WEB_RETURN_ORIGIN",
    "WEB_RETURN_PATHS_JSON","REVENUECAT_PROJECT_ID","REVENUECAT_ACCESS_SECRET_API_KEY","ACCESS_PROVIDER_PRODUCTS_JSON","ACCESS_PROOF_ENVIRONMENT","ACCESS_PROOF_KEY_ID",
    "ACCESS_PROOF_PRIVATE_KEY_PKCS8_BASE64","ACCESS_PROOF_PUBLIC_KEY_HEX","ACCESS_APPLE_PRODUCTS_JSON","APP_STORE_SERVER_PRIVATE_KEY","APP_STORE_SERVER_KEY_ID",
    "APP_STORE_SERVER_ISSUER_ID","ENTITLEMENT_WRITER_DB_URL","SUPABASE_URL","SUPABASE_ANON_KEY","SUPABASE_JWT_SECRET"];
  const old = Object.fromEntries(legacyNames.map(name => [name,before[name] ?? ""]));
  const legacy = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(["still-production-checkout-binding-v1","production","2026-09-30.endive",999,old]))))
    ,x => x.toString(16).padStart(2,"0")).join("");
  assertEquals(a.acceptedConfigurationHashes,[a.configurationHash,legacy]);
  // Non-price settings, including a non-Stripe mapping entry, still change the fingerprint.
  for (const patch of [{ STRIPE_SECRET_API_KEY:"sk_live_synthetic456" },{ STRIPE_PRODUCT_ID:"prod_other" },
    { ACCESS_PROVIDER_PRODUCTS_JSON:JSON.stringify([...JSON.parse(after.ACCESS_PROVIDER_PRODUCTS_JSON!),{ product_id:"apple_rc",app_id:"app_ios",store_identifier:"still_pro_v3",entitlement_lookup_key:"still_pro_v3",store:"app_store" }]) }] as Record<string,string>[]) {
    const changed = await readProductionCheckoutConfig(name => ({ ...after,...patch } as Record<string,string>)[name]);
    assert(changed); assert(changed.configurationHash !== a.configurationHash, Object.keys(patch)[0]);
  }
});

Deno.test("a refused checkout configuration logs the specific setting and rule, never a value", async () => {
  const values = await switchedInputs(); const original = console.error; const logged: unknown[][] = [];
  console.error = (...args: unknown[]) => { logged.push(args); };
  try {
    for (const [patch,reason] of [
      [{ STRIPE_PRICE_AMOUNT_MINOR:"" },"STRIPE_PRICE_AMOUNT_MINOR:missing_or_invalid"],
      [{ STRIPE_PRICE_AMOUNT_MINOR:"15.00" },"STRIPE_PRICE_AMOUNT_MINOR:missing_or_invalid"],
      [{ STRIPE_RETIRED_PRICE_IDS:`${OLD_PRICE},${NEW_PRICE}` },"STRIPE_RETIRED_PRICE_IDS:retired_1:is_the_active_price"],
      [{ STRIPE_RETIRED_PRICE_IDS:"" },"ACCESS_PROVIDER_PRODUCTS_JSON:entry_0:stripe_price_not_active_or_retired"],
      [{ ACCESS_PROVIDER_PRODUCTS_JSON:JSON.stringify([stripeMapping(NEW_PRICE,"product_rc_new")]) },"ACCESS_PROVIDER_PRODUCTS_JSON:retired_0:no_mapping"],
      [{ ACCESS_PROVIDER_PRODUCTS_JSON:JSON.stringify([stripeMapping(OLD_PRICE,"product_rc")]) },"ACCESS_PROVIDER_PRODUCTS_JSON:active_price_has_no_mapping"],
      [{ ACCESS_PROVIDER_PRODUCTS_JSON:"[null]" },"ACCESS_PROVIDER_PRODUCTS_JSON:entry_0:not_an_object"],
    ] as const) {
      logged.length = 0;
      assertEquals(await readProductionCheckoutConfig(name => ({ ...values,...patch } as Record<string,string>)[name]),null,reason);
      assertEquals(logged.map(args => (args[1] as { reason: string }).reason),[reason]);
      assert(!JSON.stringify(logged).includes("sk_live") && !JSON.stringify(logged).includes(NEW_PRICE));
    }
  } finally { console.error = original; }
});

Deno.test("a checkout opened before a Price switch completes after it, fulfilled at its own recorded Price", async () => {
  const before = await configurationInputs(); const after = await switchedInputs(before); const originalFetch = globalThis.fetch;
  let operation: PurchaseOperation<"production"> | null = null, recorded: Record<string,unknown> | null = null, paid = false, imported = false, creates = 0;
  const sql = Object.assign((strings: TemplateStringsArray,...parameters: unknown[]) => {
    const rpc = /public\.([a-z_]+)\(/.exec(strings.join("?"))?.[1] ?? "";
    if (rpc === "consume_rate_limit") return Promise.resolve([{ wait:0 }]);
    if (rpc === "production_prepare_checkout_operation_accepting") {
      operation ??= { operation_id:parameters[0] as string,holder:parameters[1] as string,environment:"production",configuration_hash:parameters[2] as string,
        stripe_session_id:null,status:"prepared",creation_started_at:null,paid_at:null,created_at:now(),updated_at:now() };
      return Promise.resolve([{ result:{ operation:{ ...operation },price:recorded } }]);
    }
    if (rpc === "production_claim_priced_checkout" || rpc === "production_claim_checkout_creation") {
      assert(operation); assertEquals(parameters[2],operation.configuration_hash); const claimed = operation.creation_started_at === null;
      operation = { ...operation,creation_started_at:operation.creation_started_at ?? now() };
      if (claimed) recorded = { price_id:parameters[5],amount_minor:parameters[6],currency:parameters[7] };
      return Promise.resolve([{ result:rpc === "production_claim_priced_checkout" ? { operation:{ ...operation },claimed,price:recorded } : { operation:{ ...operation },claimed } }]);
    }
    if (rpc === "production_bind_checkout_session") { assert(operation); operation = { ...operation,stripe_session_id:parameters[2] as string,status:"session_bound" }; return Promise.resolve([{ result:{ ...operation } }]); }
    if (rpc === "production_read_priced_checkout_operation") return Promise.resolve([{ result:operation ? { operation:{ ...operation },price:recorded } : null }]);
    if (rpc === "production_record_checkout_status") {
      assert(operation); const status = parameters[2] as PurchaseOperationStatus;
      operation = { ...operation,status,paid_at:["paid_verified","import_pending","imported","access_observed"].includes(status) ? operation.paid_at ?? now() : operation.paid_at };
      return Promise.resolve([{ result:{ ...operation } }]);
    }
    if (rpc === "begin_access_observation") return Promise.resolve([{ token:FOREIGN }]);
    if (rpc === "read_linked_apple_transactions") return Promise.resolve([{ result:[] }]);
    if (rpc === "commit_access_observation") {
      const time = Date.now(), rights = (parameters[3] as unknown[]).length ? [{ right:OP,holder:HOLDER,revision:1,verified_at:time }] : [];
      return Promise.resolve([{ result:{ status:"committed",rights,observed_rights:rights,revocations:[],issuer_time:time } }]);
    }
    if (rpc === "confirm_access_observation") return Promise.resolve([{ confirmed:true }]);
    throw new Error(`Unexpected production RPC ${rpc}`);
  },{ json:(value: unknown) => value }) as unknown as ReturnType<NonNullable<Parameters<typeof readProductionCheckoutRuntime>[1]>>;
  // Stripe always answers with the OLD Price at the old amount: the Session was created before the switch.
  globalThis.fetch = (input,init) => {
    const url = String(input), respond = (value: unknown) => Promise.resolve(new Response(JSON.stringify(value),{ headers:{"content-type":"application/json"} }));
    if (url === `${URL}/auth/v1/user`) return respond({ id:HOLDER,is_anonymous:false,email_confirmed_at:now() });
    if (url.startsWith("https://api.stripe.com")) {
      if (url.endsWith("/v1/account")) return respond({ object:"account",id:"acct_synthetic" });
      if (url.includes("/v1/prices/")) return respond(stripePrice(url));
      if (url.endsWith("/v1/payment_intents/pi_synthetic")) return respond({ object:"payment_intent",id:"pi_synthetic",livemode:true,currency:"usd",amount:999,status:"succeeded",latest_charge:"ch_synthetic" });
      if (url.endsWith("/v1/charges/ch_synthetic")) return respond({ object:"charge",id:"ch_synthetic",payment_intent:"pi_synthetic",livemode:true,currency:"usd",paid:true,status:"succeeded",amount:999,amount_refunded:0,refunded:false });
      assert(operation); if (init?.method === "POST") { creates++; assertEquals(new URLSearchParams(init.body as string).get("line_items[0][price]"),OLD_PRICE); }
      const items = { object:"list",has_more:false,data:[{ object:"item",quantity:1,currency:"usd",amount_subtotal:999,amount_total:999,
        price:{ object:"price",id:OLD_PRICE,currency:"usd",livemode:true,type:"one_time",recurring:null,unit_amount:999,product:{ object:"product",id:"prod_synthetic",livemode:true } } }] };
      if (url.includes("/line_items?")) return respond(items);
      return respond({ object:"checkout.session",id:SESSION,livemode:true,mode:"payment",managed_payments:{ enabled:true },client_reference_id:HOLDER,
        metadata:{ operation_id:operation.operation_id },payment_intent:"pi_synthetic",currency:"usd",amount_subtotal:999,amount_total:999,
        status:paid ? "complete" : "open",payment_status:paid ? "paid" : "unpaid",url:CHECKOUT,...(init?.method === "POST" ? { line_items:items } : {}) });
    }
    if (url === "https://api.revenuecat.com/v1/receipts") { imported = true; return Promise.resolve(new Response(null,{ status:204 })); }
    const entitlement = { object:"entitlement",id:"entl_synthetic",state:"active",project_id:"proj_synthetic",lookup_key:"still_pro_v3" };
    if (url.includes("/entitlements/entl_synthetic?expand=product")) {
      return respond({ ...entitlement,products:{ object:"list",next_page:null,items:[
        { object:"product",id:"product_rc",state:"active",app_id:"app_live",store_identifier:OLD_PRICE,type:"one_time",one_time:{ is_consumable:null } },
        { object:"product",id:"product_rc_new",state:"active",app_id:"app_live",store_identifier:NEW_PRICE,type:"one_time",one_time:{ is_consumable:null } }] } });
    }
    return respond({ object:"list",next_page:null,items:imported ? [{ object:"purchase",id:"purchase_synthetic",customer_id:HOLDER,environment:"production",
      product_id:"product_rc",store:"stripe",status:"owned",ownership:"purchased",purchased_at:Date.now(),revenue_in_usd:{ currency:"USD",gross:9.99 },
      entitlements:{ object:"list",next_page:null,items:[entitlement] } }] : [] });
  };
  try {
    const old = await readProductionCheckoutRuntime(name => before[name],() => sql); assert(old);
    const first = await (await handleProductionCheckout(await request(),old,false)).json();
    assertEquals(first.checkout_url,CHECKOUT); assertEquals(recorded,{ price_id:OLD_PRICE,amount_minor:999,currency:"usd" });
    // The Price switch: a new runtime with the new active Price and the old one retired.
    paid = true;
    const switched = await readProductionCheckoutRuntime(name => after[name],() => sql); assert(switched);
    assertEquals(switched.configurationHash,old.configurationHash);
    const result = await (await handleProductionCheckout(await request({ access_schema:1,...ADMISSION,operation_id:first.operation_id }),switched,true)).json();
    assertEquals(result.status,"access_observed"); assertEquals(result.access.status,"verified"); assertEquals(creates,1); assertEquals(imported,true);
    // Had the old Price not been listed as retired, the configuration itself would be refused (checkout off).
    const original = console.error; console.error = () => {};
    try { assertEquals(await readProductionCheckoutRuntime(name => ({ ...after,STRIPE_RETIRED_PRICE_IDS:"" } as Record<string,string>)[name],() => sql),null); }
    finally { console.error = original; }
  } finally { globalThis.fetch = originalFetch; }
});

// ── Operations created before 0030 (legacy fingerprint) after a Price switch ──────────────────────

/** A ledger that follows the 0026/0030 SQL rules the scenarios depend on: the accepted-fingerprint
 * prepare, one open operation per holder, the creation claim with its recorded Price, and adoption. */
function legacyLedger() {
  type Row = PurchaseOperation<"production">;
  const rows = new Map<string,Row>(), prices = new Map<string,Record<string,unknown>>(), adopted = new Set<string>();
  const terminal = (row: Row) => row.status === "refunded" || row.status === "closed_unpaid";
  const priced = (row: Row) => ({ operation:{ ...row },price:prices.get(row.operation_id) ?? null });
  const sql = Object.assign((strings: TemplateStringsArray,...parameters: unknown[]) => {
    const rpc = /public\.([a-z_]+)\(/.exec(strings.join("?"))?.[1] ?? "";
    const one = (result: unknown) => Promise.resolve([{ result }]);
    if (rpc === "consume_rate_limit") return Promise.resolve([{ wait:0 }]);
    if (rpc === "production_adopt_checkout_binding") {
      const [current,legacy] = parameters as string[];
      if (adopted.has(legacy!)) return Promise.reject(new Error("invalid production checkout binding"));
      adopted.add(current!); let moved = 0;
      for (const [id,row] of rows) if (row.configuration_hash === legacy) { rows.set(id,{ ...row,configuration_hash:current! }); moved++; }
      return one({ moved });
    }
    if (rpc === "production_prepare_checkout_operation_accepting") {
      const [op,holder,hash,accepted] = parameters as string[]; const list = accepted!.split(",");
      const existing = rows.get(op!);
      if (existing) { if (existing.holder !== holder || !list.includes(existing.configuration_hash)) return Promise.reject(new Error("checkout retry changed")); return one(priced(existing)); }
      const open = [...rows.values()].find(row => row.holder === holder && !terminal(row));
      if (open) return list.includes(open.configuration_hash) ? one(priced(open)) : Promise.reject(new Error("unresolved checkout configuration changed"));
      const row: Row = { operation_id:op!,holder:holder!,environment:"production",configuration_hash:hash!,stripe_session_id:null,status:"prepared",creation_started_at:null,paid_at:null,created_at:now(),updated_at:now() };
      rows.set(op!,row); return one(priced(row));
    }
    if (rpc === "production_claim_priced_checkout" || rpc === "production_claim_checkout_creation") {
      const row = rows.get(parameters[0] as string); assert(row && row.configuration_hash === parameters[2]);
      const claimed = row.creation_started_at === null; const next = { ...row,creation_started_at:row.creation_started_at ?? now() }; rows.set(row.operation_id,next);
      if (claimed && rpc === "production_claim_priced_checkout") prices.set(row.operation_id,{ price_id:parameters[5],amount_minor:parameters[6],currency:parameters[7] });
      return one(rpc === "production_claim_priced_checkout" ? { ...priced(next),claimed } : { operation:{ ...next },claimed });
    }
    if (rpc === "production_bind_checkout_session") {
      const row = rows.get(parameters[0] as string); assert(row && row.configuration_hash === parameters[3]);
      const next = { ...row,stripe_session_id:parameters[2] as string,status:row.status === "prepared" ? "session_bound" as const : row.status }; rows.set(row.operation_id,next); return one({ ...next });
    }
    if (rpc === "production_close_unstarted_checkout") {
      // 0030: only a claimed, unbound, unpaid, unresolved operation of this holder and fingerprint, ten minutes after its claim.
      const row = rows.get(parameters[0] as string);
      if (!row || row.holder !== parameters[1] || row.configuration_hash !== parameters[2] || row.stripe_session_id !== null || row.paid_at !== null ||
        row.creation_started_at === null || Date.parse(row.creation_started_at) > Date.now() - 600_000 || !["prepared","recovery_required"].includes(row.status)) {
        return Promise.reject(new Error("production checkout operation is not unstarted"));
      }
      const next = { ...row,status:"closed_unpaid" as const }; rows.set(row.operation_id,next); return one(priced(next));
    }
    if (rpc === "production_read_priced_checkout_operation") { const row = rows.get(parameters[0] as string); return one(row && row.holder === parameters[1] ? priced(row) : null); }
    if (rpc === "production_record_checkout_status") {
      const row = rows.get(parameters[0] as string); assert(row && row.stripe_session_id === parameters[1] && !terminal(row));
      const status = parameters[2] as PurchaseOperationStatus;
      const next = { ...row,status,paid_at:["paid_verified","import_pending","imported","access_observed","refunded"].includes(status) ? row.paid_at ?? now() : row.paid_at };
      rows.set(row.operation_id,next); return one({ ...next });
    }
    if (rpc === "begin_access_observation") return Promise.resolve([{ token:FOREIGN }]);
    if (rpc === "read_linked_apple_transactions") return one([]);
    if (rpc === "commit_access_observation") return one({ status:"committed",rights:[],observed_rights:[],revocations:[],issuer_time:Date.now() });
    if (rpc === "confirm_access_observation") return Promise.resolve([{ confirmed:true }]);
    throw new Error(`Unexpected production RPC ${rpc}`);
  },{ json:(value: unknown) => value }) as unknown as ReturnType<NonNullable<Parameters<typeof readProductionCheckoutRuntime>[1]>>;
  return { sql,rows,prices,adopted };
}

const BUYER="44444444-4444-4444-8444-444444444444", BUYER_OP="55555555-5555-4555-8555-555555555555", BUYER_SESSION="cs_live_SyntheticBuyer";
const WAITING="66666666-6666-4666-8666-666666666666", WAITING_OP="77777777-7777-4777-8777-777777777777", WAITING_SESSION="cs_live_SyntheticWaiting";
const WEBHOOK_SECRET="whsec_SyntheticOnly";
async function requestAs(holder: string, body: unknown = { access_schema:1,...ADMISSION }) {
  const token=await signHs256({ sub:holder,...authenticatedClaims(URL),exp:Math.floor(Date.now()/1000)+600 },SECRET);
  return new Request(URL,{ method:"POST",headers:{ Authorization:`Bearer ${token}`,"content-type":"application/json" },body:JSON.stringify(body) });
}
async function signedRefund(): Promise<Request> {
  const text = JSON.stringify({ object:"event",id:"evt_SyntheticRefund",type:"charge.refunded",livemode:true,data:{ object:{ object:"charge",id:"ch_SyntheticBuyer",livemode:true } } });
  const timestamp = Math.floor(Date.now()/1000);
  const key = await crypto.subtle.importKey("raw",new TextEncoder().encode(WEBHOOK_SECRET),{ name:"HMAC",hash:"SHA-256" },false,["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(`${timestamp}.${text}`)));
  return new Request(`${URL}/functions/v1/stripe-webhook`,{ method:"POST",headers:{ "Stripe-Signature":`t=${timestamp},v1=${Array.from(digest,b => b.toString(16).padStart(2,"0")).join("")}` },body:text });
}

/** Two customers from before 0030 deployed: BUYER paid (imported) at the old Price; WAITING has an
 * unresolved (recovery_required) checkout whose Session expired unpaid. Both rows carry the legacy
 * fingerprint of the pre-switch configuration. */
async function withLegacyCustomers(run: (h: { ledger: ReturnType<typeof legacyLedger>; before: Record<string,string>; after: Record<string,string>; legacy: string; refunded: () => void }) => Promise<void>) {
  const before: Record<string,string> = { ...await configurationInputs(),STRIPE_WEBHOOK_SECRET:WEBHOOK_SECRET };
  const after = await switchedInputs(before);
  const config = await readProductionCheckoutConfig(name => before[name]); assert(config);
  const legacy = config.acceptedConfigurationHashes[1]!;
  const ledger = legacyLedger(); const created = new Date(Date.now() - 3_600_000).toISOString();
  const row = (operation_id: string, holder: string, stripe_session_id: string, status: PurchaseOperationStatus, paid: boolean): PurchaseOperation<"production"> =>
    ({ operation_id,holder,environment:"production",configuration_hash:legacy,stripe_session_id,status,creation_started_at:created,paid_at:paid ? created : null,created_at:created,updated_at:created });
  ledger.rows.set(BUYER_OP,row(BUYER_OP,BUYER,BUYER_SESSION,"imported",true));
  ledger.rows.set(WAITING_OP,row(WAITING_OP,WAITING,WAITING_SESSION,"recovery_required",false));
  let refunded = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input,init) => {
    const url = String(input), respond = (value: unknown) => Promise.resolve(new Response(JSON.stringify(value),{ headers:{"content-type":"application/json"} }));
    if (url === `${URL}/auth/v1/user`) {
      const sub = JSON.parse(atob(new Headers(init?.headers).get("Authorization")!.split(".")[1]!.replace(/-/g,"+").replace(/_/g,"/"))).sub;
      return respond({ id:sub,is_anonymous:false,email_confirmed_at:now() });
    }
    if (url.startsWith("https://api.stripe.com")) {
      if (url.endsWith("/v1/account")) return respond({ object:"account",id:"acct_synthetic" });
      if (url.includes("/v1/prices/")) return respond(stripePrice(url));
      const line = (price: string, amount: number) => ({ object:"list",has_more:false,data:[{ object:"item",quantity:1,currency:"usd",amount_subtotal:amount,amount_total:amount,
        price:{ object:"price",id:price,currency:"usd",livemode:true,type:"one_time",recurring:null,unit_amount:amount,product:{ object:"product",id:"prod_synthetic",livemode:true } } }] });
      const session = (id: string, holder: string, op: string, status: string, payment: string, amount = 999) => ({ object:"checkout.session",id,livemode:true,mode:"payment",
        managed_payments:{ enabled:true },client_reference_id:holder,metadata:{ operation_id:op },payment_intent:id === BUYER_SESSION ? "pi_SyntheticBuyer" : null,
        currency:"usd",amount_subtotal:amount,amount_total:amount,created:Math.floor(Date.parse(created)/1000),status,payment_status:payment,url:status === "open" ? `https://checkout.stripe.com/c/pay/${id}` : null });
      if (url.endsWith("/v1/charges/ch_SyntheticBuyer")) return respond({ object:"charge",id:"ch_SyntheticBuyer",livemode:true,payment_intent:"pi_SyntheticBuyer",currency:"usd",paid:true,status:"succeeded",amount:999,amount_refunded:999,refunded:true });
      if (url.includes("/v1/checkout/sessions?payment_intent=pi_SyntheticBuyer")) return respond({ object:"list",url:"/v1/checkout/sessions",has_more:false,data:[session(BUYER_SESSION,BUYER,BUYER_OP,"complete","paid")] });
      if (url.includes(`/${BUYER_SESSION}/line_items?`) || url.includes(`/${WAITING_SESSION}/line_items?`)) return respond(line(OLD_PRICE,999));
      if (url.endsWith(`/${BUYER_SESSION}`)) return respond(session(BUYER_SESSION,BUYER,BUYER_OP,"complete","paid"));
      if (url.endsWith(`/${WAITING_SESSION}`)) return respond(session(WAITING_SESSION,WAITING,WAITING_OP,"expired","unpaid"));
      // A new checkout after the switch is created at the new Price.
      assert(init?.method === "POST" && url === "https://api.stripe.com/v1/checkout/sessions");
      const body = new URLSearchParams(init.body as string); assertEquals(body.get("line_items[0][price]"),NEW_PRICE);
      return respond({ ...session(SESSION,body.get("client_reference_id")!,body.get("metadata[operation_id]")!,"open","unpaid",1500),line_items:line(NEW_PRICE,1500) });
    }
    // RevenueCat: BUYER's purchase is refunded; nobody else owns anything.
    if (url.includes(`/customers/${BUYER}/purchases`)) return respond({ object:"list",next_page:null,items:refunded ? [{ object:"purchase",id:"purchase_buyer",customer_id:BUYER,environment:"production",
      product_id:"product_rc",store:"stripe",status:"refunded",ownership:"purchased",purchased_at:Date.parse(created),revenue_in_usd:{ currency:"USD",gross:0 },entitlements:{ object:"list",next_page:null,items:[] } }] : [] });
    if (url.includes("/purchases?")) return respond({ object:"list",next_page:null,items:[] });
    throw new Error(`unexpected request ${url}`);
  };
  try { await run({ ledger,before,after,legacy,refunded: () => { refunded = true; } }); }
  finally { globalThis.fetch = originalFetch; }
}

Deno.test("after a Price switch, a refund of a purchase made before 0030 deployed still settles", async () => {
  await withLegacyCustomers(async ({ ledger,before,after,legacy,refunded }) => {
    // Before the switch, any request served by the new code runs the adoption sweep once.
    const old = await readProductionCheckoutRuntime(name => before[name],() => ledger.sql); assert(old);
    assertEquals((await handleProductionCheckout(await requestAs(HOLDER),old,false)).status,200);
    assertEquals(ledger.rows.get(BUYER_OP)!.configuration_hash,old.configurationHash);
    assertEquals(ledger.adopted.has(old.configurationHash),true);
    // The switch changes the legacy fingerprint: the old one no longer matches anything the server computes.
    const webhook = await readProductionStripeWebhookRuntime(name => after[name],() => ledger.sql); assert(webhook);
    assert(!webhook.checkout.acceptedConfigurationHashes!.includes(legacy));
    refunded();
    const response = await handleProductionStripeWebhook(await signedRefund(),webhook);
    assertEquals(response.status,200);
    assertEquals(ledger.rows.get(BUYER_OP)!.status,"refunded");
  });
});

Deno.test("after a Price switch, a customer with an unresolved checkout from before 0030 can buy again", async () => {
  await withLegacyCustomers(async ({ ledger,before,after }) => {
    const old = await readProductionCheckoutRuntime(name => before[name],() => ledger.sql); assert(old);
    assertEquals((await handleProductionCheckout(await requestAs(HOLDER),old,false)).status,200);
    const switched = await readProductionCheckoutRuntime(name => after[name],() => ledger.sql); assert(switched);
    // The first request resolves the old checkout (its Session expired unpaid), releasing the open slot...
    const first = await handleProductionCheckout(await requestAs(WAITING),switched,false);
    assertEquals(first.status,200);
    assertEquals((await first.json()).status,"closed_unpaid");
    assertEquals(ledger.rows.get(WAITING_OP)!.status,"closed_unpaid");
    // ...and the next one opens a new checkout at the new Price.
    const second = await (await handleProductionCheckout(await requestAs(WAITING),switched,false)).json();
    assertEquals(second.checkout_url,CHECKOUT);
    assert(second.operation_id !== WAITING_OP);
    assertEquals(ledger.prices.get(second.operation_id),{ price_id:NEW_PRICE,amount_minor:1500,currency:"usd" });
  });
});

Deno.test("the adoption sweep runs on an instance's first operation read, then at most every ten minutes; a failure is retried and never fails the request", async () => {
  let now = 0, calls = 0, fail = true;
  const sql = Object.assign(() => { calls++; return fail ? Promise.reject(new Error("unavailable")) : Promise.resolve([{ result:{ moved:0 } }]); },
    { json:(value: unknown) => value }) as unknown as Parameters<typeof bindingAdopter>[0];
  const adopt = bindingAdopter(sql,"a".repeat(64),"b".repeat(64),() => now);
  await adopt(); await adopt();
  assertEquals(calls,2); // A failure is never remembered.
  fail = false;
  await Promise.all([adopt(),adopt()]);
  assertEquals(calls,3); // Concurrent first uses share one sweep.
  now = 10 * 60_000 - 1; await adopt(); assertEquals(calls,3);
  now = 10 * 60_000 + 1; await adopt(); assertEquals(calls,4);
});

Deno.test("a request through the adopting store still reads and prepares when the adoption sweep throws", async () => {
  const row: PurchaseOperation<"production"> = { operation_id:OP,holder:HOLDER,environment:"production",configuration_hash:HASH,stripe_session_id:null,
    status:"prepared",creation_started_at:null,paid_at:null,created_at:now(),updated_at:now() };
  const store = { prepare:() => Promise.resolve(row),read:() => Promise.resolve(row) } as unknown as PurchaseOperationStore<"production">;
  let sweeps = 0;
  for (const adopt of [() => { sweeps++; throw new Error("sweep failed"); }, () => { sweeps++; return Promise.reject(new Error("sweep failed")); }]) {
    const wrapped = adopting(store,adopt as () => Promise<void>);
    assertEquals(await wrapped.read(OP,HOLDER),row);
    assertEquals(await wrapped.prepare(OP,HOLDER,HASH),row);
  }
  assertEquals(sweeps,4);
});

Deno.test("a claim whose Session Stripe never created is closed once its creation window has passed, and the customer can buy again", async () => {
  const inputs = await configurationInputs();
  const config = await readProductionCheckoutConfig(name => inputs[name]); assert(config);
  const ledger = legacyLedger();
  const claimedAt = (ago: number) => new Date(Date.now() - ago).toISOString();
  const stuck = (ago: number): PurchaseOperation<"production"> => ({ operation_id:WAITING_OP,holder:WAITING,environment:"production",configuration_hash:config.configurationHash,
    stripe_session_id:null,status:"recovery_required",creation_started_at:claimedAt(ago),paid_at:null,created_at:claimedAt(ago),updated_at:claimedAt(ago) });
  let listed: unknown[] = [], hasMore = false, lists = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input,init) => {
    const url = String(input), respond = (value: unknown) => Promise.resolve(new Response(JSON.stringify(value),{ headers:{"content-type":"application/json"} }));
    if (url === `${URL}/auth/v1/user`) {
      const sub = JSON.parse(atob(new Headers(init?.headers).get("Authorization")!.split(".")[1]!.replace(/-/g,"+").replace(/_/g,"/"))).sub;
      return respond({ id:sub,is_anonymous:false,email_confirmed_at:now() });
    }
    if (url.endsWith("/v1/account")) return respond({ object:"account",id:"acct_synthetic" });
    if (url.includes("/v1/prices/")) return respond(stripePrice(url));
    if (url.startsWith("https://api.stripe.com/v1/checkout/sessions?")) { lists++; return respond({ object:"list",url:"/v1/checkout/sessions",has_more:hasMore,data:listed }); }
    if (url === "https://api.stripe.com/v1/checkout/sessions" && init?.method === "POST") {
      const body = new URLSearchParams(init.body as string);
      const line = { object:"list",has_more:false,data:[{ object:"item",quantity:1,currency:"usd",amount_subtotal:999,amount_total:999,
        price:{ object:"price",id:"price_synthetic",currency:"usd",livemode:true,type:"one_time",recurring:null,unit_amount:999,product:{ object:"product",id:"prod_synthetic",livemode:true } } }] };
      return respond({ object:"checkout.session",id:SESSION,livemode:true,mode:"payment",managed_payments:{ enabled:true },client_reference_id:body.get("client_reference_id"),
        metadata:{ operation_id:body.get("metadata[operation_id]") },currency:"usd",amount_subtotal:999,amount_total:999,status:"open",payment_status:"unpaid",
        url:`https://checkout.stripe.com/c/pay/${SESSION}`,line_items:line });
    }
    if (url.includes("/purchases?") || url.includes("/purchases")) return respond({ object:"list",next_page:null,items:[] });
    throw new Error(`unexpected request ${url}`);
  };
  try {
    const runtime = await readProductionCheckoutRuntime(name => inputs[name],() => ledger.sql); assert(runtime);
    // Within the creation window, or with an incomplete list, or with an unrelated Session listed but
    // none of its own, nothing is closed: a Session may still exist.
    for (const [ago, more] of [[60_000, false], [3_600_000, true]] as const) {
      ledger.rows.set(WAITING_OP,stuck(ago)); hasMore = more;
      const response = await handleProductionCheckout(await requestAs(WAITING),runtime,false);
      assertEquals((await response.json()).status,"recovery_required");
      assertEquals(ledger.rows.get(WAITING_OP)!.status,"recovery_required");
    }
    // A complete list for a claim an hour old shows no Session of this operation: closed unpaid...
    ledger.rows.set(WAITING_OP,stuck(3_600_000)); hasMore = false;
    listed = [{ object:"checkout.session",id:"cs_live_SomeoneElse",livemode:true,created:Math.floor(Date.now()/1000) - 3600,client_reference_id:BUYER,metadata:{ operation_id:BUYER_OP } }];
    const before = lists;
    const first = await handleProductionCheckout(await requestAs(WAITING),runtime,false);
    assertEquals(first.status,200);
    assertEquals((await first.json()).status,"closed_unpaid");
    assert(lists > before);
    assertEquals([ledger.rows.get(WAITING_OP)!.status,ledger.rows.get(WAITING_OP)!.stripe_session_id],["closed_unpaid",null]);
    // ...and the next request opens a new checkout.
    const second = await (await handleProductionCheckout(await requestAs(WAITING),runtime,false)).json();
    assertEquals(second.checkout_url,CHECKOUT);
    assert(second.operation_id !== WAITING_OP);
  } finally { globalThis.fetch = originalFetch; }
});

Deno.test("subscription prices are configured as a pair, separate from lifetime and its fingerprints", async () => {
  const inputs = await configurationInputs();
  const values: Record<string,string> = { ...inputs, STRIPE_MONTHLY_PRICE_ID: "price_Month", STRIPE_MONTHLY_PRICE_AMOUNT_MINOR: "123",
    STRIPE_YEARLY_PRICE_ID: "price_Year", STRIPE_YEARLY_PRICE_AMOUNT_MINOR: "1256" };
  const before = await readProductionCheckoutConfig(name => inputs[name]);
  const ready = await readProductionCheckoutConfig(name => values[name]);
  assert(before && ready);
  assertEquals(ready.billing.recurringPrices?.yearly.amountMinor, 1256);
  assertEquals(ready.configurationHash, before.configurationHash);
  assertEquals(ready.legacyConfigurationHash, before.legacyConfigurationHash);
  for (const patch of [{ STRIPE_MONTHLY_PRICE_ID: "price_Year" }, { STRIPE_MONTHLY_PRICE_ID: values.STRIPE_PRICE_ID },
    { STRIPE_YEARLY_PRICE_AMOUNT_MINOR: "0" }, { STRIPE_MONTHLY_PRICE_AMOUNT_MINOR: "" }]) {
    assertEquals(await readProductionCheckoutConfig(name => ({ ...values, ...patch } as Record<string,string | undefined>)[name]), null);
  }
});

Deno.test("schema 2 subscription admission refuses lifetime and both stores, and only fresh eligible accounts can claim the yearly price", async () => {
  for (const source of ["apple","web","lifetime","none","unavailable","conflict"]) {
    const { state, deps } = setup();
    const existing = deps.operationStore(ADMISSION);
    const yearly = { priceId: "price_Annual", amountMinor: 234, currency: "usd" as const };
    const claims: unknown[] = [];
    const runtime: ManagedCheckoutRequestDeps = { ...deps,
      subscriptions: { environment: "production", retryCancellations: () => Promise.resolve(true),
        cancelDetachedCheckout: () => { throw Error("unexpected detached checkout"); },
        syncCheckout: () => Promise.resolve(true), refresh: () => Promise.resolve(), portal: () => Promise.resolve(null) },
      operationStore: () => ({ ...existing, prepare: async (...args) => {
        const operation = await existing.prepare(...args);
        if (source === "conflict") throw Object.assign(new Error(), { code: "PT409" });
        state.row = { ...operation, environment: "production", term: args[4] };
        return state.row;
      }, claimCreation: (...args) => { claims.push(args[3]); return existing.claimCreation(...args); } }),
      billing: { ...deps.billing, priceForTerm: term => term === "yearly" ? yearly : undefined,
        verifyActivePrice: (_deadline,term) => Promise.resolve(term === "yearly") },
      access: { signer: { environment: "production", sign: () => Promise.resolve("v1"), signV2: () => Promise.resolve("v2") },
        provider: { getRights: () => Promise.resolve(source === "unavailable" ? { status: "unavailable" } : { status: "verified", rights: [] }) },
        rights: { begin: () => Promise.resolve(OP), confirm: () => Promise.resolve(true),
          commit: () => Promise.resolve({ status: "committed", rights: [], revocations: [], issuer_time: 1500 }),
          readAccountRights: () => Promise.resolve({ holder: HOLDER, environment: "production", trial: "used", issuer_time: 1500,
            rights: source === "none" || source === "unavailable" ? [] : [{
              right: OP, holder: HOLDER, verified_at: 1000, revision: 1, provider_source: source === "apple" ? "apple" : "revenuecat",
              ...(source === "lifetime" ? { term: "lifetime", provider_product: "still_pro_v3", expires_at: null, auto_renew: null, billing_retry: null } :
                { term: "subscription", provider_product: "still_pro_yearly", expires_at: 3500, auto_renew: true, billing_retry: false }),
            }] }) } },
    };
    const response = await handleProductionCheckout(await request({ access_schema: 2, term: "yearly", ...ADMISSION }), runtime, false);
    assertEquals(response.status, source === "none" ? 200 : source === "unavailable" ? 502 : 409,source);
    assertEquals(state.creates, source === "none" ? 1 : 0);
    assertEquals(claims, source === "none" ? [yearly, undefined] : []);
    if (source === "none") {
      // A generic lifetime retry cannot silently open this account's subscription Session.
      assertEquals((await handleProductionCheckout(await request({ access_schema: 2, operation_id: OP, ...ADMISSION }),runtime,false)).status,400);
      assertEquals((await handleProductionCheckout(await request({ access_schema: 2, operation_id: OP, ...ADMISSION }),runtime,true)).status,200);
      assertEquals((await handleProductionCheckout(await request({ access_schema: 1, operation_id: OP, ...ADMISSION }),runtime,true)).status,400);
      assertEquals((await handleProductionCheckout(await request({ access_schema: 2, operation_id: OP, term: "monthly", ...ADMISSION }),runtime,true)).status,400);
    }
  }
});

Deno.test("displayed amount can veto but never choose or replace the configured checkout price", async () => {
  const { state, deps } = setup();
  const existing = deps.operationStore(ADMISSION);
  const activePrice = { priceId: "price_Active", amountMinor: 1299, currency: "usd" as const };
  let verified = 0;
  const runtime: ManagedCheckoutRequestDeps = { ...deps,
    operationStore: () => ({ ...existing, claimCreation(...args) {
      if (args[3] && state.row) state.row = { ...state.row, price: args[3] };
      return existing.claimCreation(...args);
    } }),
    billing: { ...deps.billing, activePrice, verifyActivePrice: () => { verified++; return Promise.resolve(true); } },
  };
  const create = async (amount: number, term = "lifetime", operation?: string) => handleProductionCheckout(
    await request({ access_schema: 2, ...ADMISSION, term, displayed_amount_minor: amount, operation_id: operation }), runtime, false);
  assertEquals((await create(999)).status, 502);
  assertEquals((await create(1299, "monthly")).status, 502);
  assertEquals(state.row, null);
  assertEquals(verified, 0);
  assertEquals((await create(1299)).status, 200);
  assertEquals(state.creates, 1);
  assertEquals(verified, 1);
  assertEquals((await create(1299, "lifetime", OP)).status, 200);
  assertEquals((await create(999, "lifetime", OP)).status, 502);
  assert(state.row);
  // The QA exception for unpriced operations must never apply to production.
  state.row = { ...state.row, price: null };
  assertEquals((await create(1299, "lifetime", OP)).status, 502);
  state.row = { ...state.row, price: undefined };
  assertEquals((await create(1299, "lifetime", OP)).status, 502);
  state.row = { ...state.row, price: { ...activePrice, amountMinor: 1499 } };
  assertEquals((await create(1299, "lifetime", OP)).status, 502);
  assertEquals(state.creates, 1);
});
