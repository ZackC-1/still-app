import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { PgPurchaseOperationStore, type PurchaseOperation } from "./purchase-operation-store.ts";

const OP = "11111111-1111-1111-1111-111111111111", HOLDER = "22222222-2222-2222-2222-222222222222";
const HASH = "a".repeat(64), SESSION = "cs_live_Synthetic", TIME = "2026-10-21T20:00:00Z";
const base: PurchaseOperation<"production"> = { operation_id: OP, holder: HOLDER, environment: "production", configuration_hash: HASH,
  stripe_session_id: null, status: "prepared", creation_started_at: null, paid_at: null, created_at: TIME, updated_at: TIME };
const bound = { ...base, stripe_session_id: SESSION, creation_started_at: TIME, status: "session_bound" as const };
type Sql = ConstructorParameters<typeof PgPurchaseOperationStore>[0];
function fixture(value: unknown, admission = { surface: "chrome_desktop" as const, build: "3.0.0.1" }) {
  const calls: { text: string; values: unknown[] }[] = [];
  const sql = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ text: strings.join("?").replace(/\s+/g, " ").trim(), values });
    return Promise.resolve([{ result: value }]);
  }) as unknown as Sql;
  return { store: new PgPurchaseOperationStore(sql, "production", admission), calls, sql };
}

const PRICE = { priceId: "price_SyntheticActive", amountMinor: 1500, currency: "usd" as const };
const RECORDED = { price_id: PRICE.priceId, amount_minor: PRICE.amountMinor, currency: "usd" };
const LEGACY = "b".repeat(64);

Deno.test("production prepare and creation claim use fixed production RPCs with frozen release admission", async () => {
  const admission = { surface: "chrome_desktop" as const, build: "3.0.0.1" };
  const f = fixture({ operation: base, price: null }, admission);
  admission.build = "unapproved";
  assertEquals(await f.store.prepare(OP, HOLDER, HASH), { ...base, price: null });
  assertEquals(f.calls, [{ text: "select public.production_prepare_checkout_operation_accepting(?::uuid, ?::uuid, ?, pg_catalog.string_to_array(?, ','), ?, ?) as result", values: [OP, HOLDER, HASH, HASH, "chrome_desktop", "3.0.0.1"] }]);
  // Without a Price (the reclaim fence after creation) the original claim RPC runs and records nothing.
  const claim = fixture({ operation: { ...base, creation_started_at: TIME }, claimed: true });
  assertEquals((await claim.store.claimCreation(OP, HOLDER, HASH)).claimed, true);
  assertEquals(claim.calls[0]!.text, "select public.production_claim_checkout_creation(?::uuid, ?::uuid, ?, ?, ?) as result");
});

Deno.test("production prepare accepts an unresolved operation under any accepted fingerprint, never another", async () => {
  const legacy = { ...bound, configuration_hash: LEGACY };
  const f = fixture({ operation: legacy, price: null });
  assertEquals(await f.store.prepare(OP, HOLDER, HASH, [HASH, LEGACY]), { ...legacy, price: null });
  assertEquals(f.calls[0]!.values[3], `${HASH},${LEGACY}`);
  await assertRejects(() => fixture({ operation: legacy, price: null }).store.prepare(OP, HOLDER, HASH));
  await assertRejects(() => fixture({ operation: { ...bound, configuration_hash: "c".repeat(64) }, price: null }).store.prepare(OP, HOLDER, HASH, [HASH, LEGACY]));
  // The current fingerprint must be accepted, every accepted value must be a fingerprint, and at most four.
  for (const accepted of [[LEGACY], [HASH, "not-a-hash"], [], [HASH, LEGACY, "c".repeat(64), "d".repeat(64), "e".repeat(64)]]) {
    const refused = fixture({ operation: base, price: null });
    await assertRejects(() => refused.store.prepare(OP, HOLDER, HASH, accepted));
    assertEquals(refused.calls, []);
  }
});

Deno.test("the winning production claim records the active Price in the same RPC; a lost claim returns the recorded one", async () => {
  const claimed = { ...base, creation_started_at: TIME };
  const f = fixture({ operation: claimed, claimed: true, price: RECORDED });
  assertEquals(await f.store.claimCreation(OP, HOLDER, HASH, PRICE), { operation: { ...claimed, price: PRICE }, claimed: true });
  assertEquals(f.calls, [{ text: "select public.production_claim_priced_checkout(?::uuid, ?::uuid, ?, ?, ?, ?, ?::bigint, ?, ?) as result",
    values: [OP, HOLDER, HASH, "chrome_desktop", "3.0.0.1", PRICE.priceId, PRICE.amountMinor, "usd", null] }]);
  // Another request already claimed it at the earlier (now retired) Price: that Price is returned as recorded.
  const older = { price_id: "price_SyntheticOld", amount_minor: 999, currency: "usd" };
  assertEquals((await fixture({ operation: bound, claimed: false, price: older }).store.claimCreation(OP, HOLDER, HASH, PRICE)).operation.price,
    { priceId: "price_SyntheticOld", amountMinor: 999, currency: "usd" });
  // A claim before Prices were recorded has none.
  assertEquals((await fixture({ operation: bound, claimed: false, price: null }).store.claimCreation(OP, HOLDER, HASH, PRICE)).operation.price, null);
  // A won claim that does not show the requested Price, or a malformed Price, is refused.
  for (const raw of [{ operation: claimed, claimed: true, price: null }, { operation: claimed, claimed: true, price: { ...RECORDED, amount_minor: 999 } },
    { operation: claimed, claimed: true, price: { ...RECORDED, currency: "eur" } }, { operation: claimed, claimed: true, price: { ...RECORDED, extra: 1 } },
    { operation: claimed, claimed: true }, { operation: base, claimed: false, price: RECORDED }]) {
    await assertRejects(() => fixture(raw).store.claimCreation(OP, HOLDER, HASH, PRICE));
  }
  // Analytics attribution rides on the same priced claim.
  const analytics = fixture({ operation: claimed, claimed: true, price: RECORDED });
  const store = new PgPurchaseOperationStore(analytics.sql, "production", { surface: "chrome_desktop", build: "3.0.0.1" }, "b".repeat(64));
  await store.claimCreation(OP, HOLDER, HASH, PRICE);
  assertEquals(analytics.calls[0]!.values.at(-1), "b".repeat(64));
  for (const price of [{ ...PRICE, priceId: "prod_Wrong" }, { ...PRICE, amountMinor: 0 }, { ...PRICE, amountMinor: 1.5 }, { ...PRICE, currency: "eur" }]) {
    const refused = fixture({ operation: claimed, claimed: true, price: RECORDED });
    await assertRejects(() => refused.store.claimCreation(OP, HOLDER, HASH, price as never));
    assertEquals(refused.calls, []);
  }
});

Deno.test("production read bind and status updates never invoke QA RPCs", async () => {
  const f = fixture({ operation: bound, price: RECORDED });
  assertEquals(await f.store.read(OP, HOLDER), { ...bound, price: PRICE });
  const g = fixture(bound);
  assertEquals(await g.store.bindSession(OP, HOLDER, SESSION, HASH), bound);
  assertEquals(await g.store.recordStatus(OP, SESSION, "session_bound"), bound);
  assertEquals([...f.calls, ...g.calls].map(call => call.text.split("(")[0]), ["select public.production_read_priced_checkout_operation", "select public.production_bind_checkout_session", "select public.production_record_checkout_status"]);
  assertEquals(await fixture(null).store.read(OP, HOLDER), null);
  // A Price on an unclaimed operation cannot exist.
  await assertRejects(() => fixture({ operation: base, price: RECORDED }).store.read(OP, HOLDER));
});

Deno.test("production store rejects sandbox receipts and session identifiers", async () => {
  for (const patch of [{ environment: "sandbox" }, { stripe_session_id: "cs_test_Synthetic" }]) {
    await assertRejects(() => fixture({ operation: { ...bound, ...patch }, price: null }).store.read(OP, HOLDER));
  }
  const f = fixture(bound);
  await assertRejects(() => f.store.bindSession(OP, HOLDER, "cs_test_Synthetic", HASH));
  await assertRejects(() => f.store.recordStatus(OP, "cs_test_Synthetic", "refunded"));
  assertEquals(f.calls, []);
});

Deno.test("production refund after account deletion preserves a detached receipt and cannot recreate its holder", async () => {
  const detached = { ...bound, holder: null, status: "refunded" as const, paid_at: TIME };
  const f = fixture(detached);
  assertEquals(await f.store.recordDeletedAccountRefund(OP, SESSION), detached);
  assertEquals(f.calls[0]!.text, "select public.production_record_checkout_status(?::uuid, ?, 'refunded') as result");
  await assertRejects(() => fixture({ ...detached, holder: HOLDER }).store.recordDeletedAccountRefund(OP, SESSION));
  await assertRejects(() => fixture({ operation: detached, price: null }).store.read(OP, HOLDER));
});

Deno.test("production admission refuses unsupported surfaces and malformed builds", () => {
  const sql = fixture(null).sql;
  for (const surface of ["firefox_android", "edge_desktop", "apple_mobile_host", "", undefined]) {
    assertThrows(() => new PgPurchaseOperationStore(sql, "production", { surface, build: "3.0.0" } as never));
  }
  for (const build of ["", "X", "3.0.0\n", "x".repeat(97)]) {
    assertThrows(() => new PgPurchaseOperationStore(sql, "production", { surface: "chrome_desktop", build }));
  }
});

Deno.test("original analytics is attached through the single atomic creation claim RPC",async () => {
  const f=fixture({ operation: { ...base,creation_started_at: TIME },claimed:true });
  const store=new PgPurchaseOperationStore(f.sql,"production",{ surface:"chrome_desktop",build:"3.0.0.1" },"b".repeat(64));
  assertEquals((await store.claimCreation(OP,HOLDER,HASH)).claimed,true);
  assertEquals(f.calls,[{ text:"select public.production_claim_checkout_with_analytics(?::uuid, ?::uuid, ?, ?, ?, ?) as result",values:[OP,HOLDER,HASH,"chrome_desktop","3.0.0.1","b".repeat(64)] }]);
});

Deno.test("closing a claim that never created a Session uses one fixed production RPC and returns a closed receipt without a Session", async () => {
  const closed = { ...base, creation_started_at: TIME, status: "closed_unpaid" as const };
  const f = fixture({ operation: closed, price: RECORDED });
  assertEquals(await f.store.closeUnstarted(OP, HOLDER, HASH), { ...closed, price: PRICE });
  assertEquals(f.calls, [{ text: "select public.production_close_unstarted_checkout(?::uuid, ?::uuid, ?) as result", values: [OP, HOLDER, HASH] }]);
  // The same closed receipt reads back.
  assertEquals((await fixture({ operation: closed, price: RECORDED }).store.read(OP, HOLDER))?.status, "closed_unpaid");
  // A reply that is not a closed, unbound, unpaid, claimed operation of this holder and fingerprint is refused.
  for (const reply of [{ ...closed, status: "recovery_required" }, { ...closed, stripe_session_id: SESSION }, { ...closed, creation_started_at: null },
    { ...closed, holder: OP }, { ...closed, configuration_hash: LEGACY }]) {
    await assertRejects(() => fixture({ operation: reply, price: null }).store.closeUnstarted(OP, HOLDER, HASH));
  }
  // Never for the QA ledger, which has no such transition.
  const calls: unknown[] = [];
  const qa = new PgPurchaseOperationStore(((...args: unknown[]) => { calls.push(args); return Promise.resolve([{ result: null }]); }) as unknown as Sql, "sandbox");
  await assertRejects(() => qa.closeUnstarted(OP, HOLDER, HASH));
  assertEquals(calls, []);
});

Deno.test("subscription checkout selects by exact stored term, and keeps QA and production RPCs separate", async () => {
  const yearly = { ...base, term: "yearly" };
  const f = fixture({ operation: yearly, price: null });
  assertEquals((await f.store.prepare(OP, HOLDER, HASH, [HASH, LEGACY], "yearly")).term, "yearly");
  assertEquals(f.calls[0]?.text.split("(")[0], "select public.production_prepare_term_checkout");
  assertEquals(f.calls[0]?.values, [OP, HOLDER, HASH, HASH + "," + LEGACY, "chrome_desktop", "3.0.0.1", "yearly"]);
  await assertRejects(() => f.store.prepare(OP, HOLDER, HASH, undefined, "monthly"));
  await assertRejects(() => f.store.prepare(OP, HOLDER, HASH));
  await assertRejects(() => fixture({ operation: { ...yearly, term: "trial" }, price: null }).store.read(OP, HOLDER));
  const qa = fixture({ ...yearly, environment: "sandbox" });
  assertEquals((await new PgPurchaseOperationStore(qa.sql, "sandbox").prepare(OP, HOLDER, HASH, undefined, "yearly")).term, "yearly");
  assertEquals(qa.calls[0]?.text.split("(")[0], "select public.qa_sandbox_prepare_term_checkout");
  assertEquals(qa.calls[0]?.values, [OP, HOLDER, HASH, "yearly"]);
});

Deno.test("subscription admission conflict remains detectable without forwarding database details", async () => {
  const sql = (() => { throw Object.assign(new Error("private"), { code: "PT409" }); }) as unknown as Sql;
  const store = new PgPurchaseOperationStore(sql, "production");
  for (const action of [() => store.prepare(OP, HOLDER, HASH, undefined, "monthly"), () => store.claimCreation(OP, HOLDER, HASH, PRICE)]) {
    const error = await assertRejects(action);
    assertEquals((error as Error & { code: string }).code, "PT409");
    assertEquals(String(error).includes("private"), false);
  }
});
