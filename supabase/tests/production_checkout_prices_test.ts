// Real SQL rehearsal of migration 0030, disposable GitHub runner only. A skipped local run is not
// database proof. Synthetic accounts, fingerprints and Stripe IDs only; no provider traffic.
import { assert, assertEquals, assertRejects } from "@std/assert";
import { connection } from "./synthetic_settings_helpers.ts";
import { adoptProductionCheckoutBinding, PgPurchaseOperationStore } from "../functions/_shared/purchase-operation-store.ts";

const url = Deno.env.get("STILL_PRODUCTION_CHECKOUT_TEST_DATABASE_URL");
const HASH = "1".repeat(64), LEGACY = "2".repeat(64), PASSWORD = "production-checkout-prices-synthetic-only";
const admission = { surface: "chrome_desktop" as const, build: "3.0.0.1" };
const OLD = { priceId: "price_SyntheticOld", amountMinor: 999, currency: "usd" as const };
const NEW = { priceId: "price_SyntheticNew", amountMinor: 1500, currency: "usd" as const };
const OPERATION_KEYS = ["configuration_hash", "created_at", "creation_started_at", "environment", "holder", "operation_id", "paid_at", "status", "stripe_session_id", "updated_at"];

Deno.test({ name: "production checkout prices: recorded once by the winning claim, legacy fingerprints accepted, released RPCs unchanged", ignore: !url, fn: async () => {
  if (Deno.env.get("GITHUB_ACTIONS") !== "true" || Deno.env.get("RUNNER_ENVIRONMENT") !== "github-hosted") throw new Error("Disposable hosted runner required");
  const admin = connection(url!);
  let writer: ReturnType<typeof connection> | undefined, qa: ReturnType<typeof connection> | undefined;
  try {
    const gate = await Deno.readTextFile(new URL("../../scripts/backend/deploy/verify/0030_production_checkout_prices.sql", import.meta.url));
    assertEquals((await admin.unsafe(gate))[0]!.issues, []);
    await admin`alter role still_entitlement_writer login password 'production-checkout-prices-synthetic-only'`;
    await admin`alter role still_qa_sandbox_writer login password 'production-checkout-prices-synthetic-only'`;
    writer = connection(url!, "still_entitlement_writer", PASSWORD);
    qa = connection(url!, "still_qa_sandbox_writer", PASSWORD);
    const store = new PgPurchaseOperationStore(writer, "production", admission);
    const holder = crypto.randomUUID(), other = crypto.randomUUID();
    await admin`insert into auth.users(id,email,email_confirmed_at) values
      (${holder}::uuid,'prices-one@example.invalid',clock_timestamp()),(${other}::uuid,'prices-two@example.invalid',clock_timestamp())`;
    // Publish synthetic admission in this disposable database; existing test ordering does not matter.
    const revision = Number((await admin`select coalesce(max(revision),0)+1 as next from private.product_policy_revisions where namespace='sales' and environment='production'`)[0]!.next);
    const policyOp = crypto.randomUUID();
    const policy = { schema: 1, environment: "production", revision, salesEnabled: true,
      channels: { apple: { enabled: false, offer: "still-pro-v3" }, web: { enabled: true, offer: "still-pro-v3" } }, builds: [admission] };
    await admin.begin(async tx => {
      const rendered = (await tx`select private.product_policy_render('sales',${tx.json(policy)}) as body`)[0]!.body;
      await tx`insert into private.product_policy_operations(operation_id,kind,namespace,environment,owner_subject,expected_revision,body,preview_hash,created_at,expires_at,status,applied_revision,applied_at)
        values(${policyOp}::uuid,'apply','sales','production',${holder}::uuid,${revision - 1},${rendered},${HASH},now(),now(),'applied',${revision},now())`;
      await tx`insert into private.product_policy_revisions(namespace,environment,revision,body,operation_id,published_at)
        values('sales','production',${revision},${rendered},${policyOp}::uuid,now())`;
      await tx`insert into private.paid_cutoff(environment,product,benefits,sales_revision,operation_id,activated_at)
        values('production','still-free-v2',array['facebook.reels','instagram.reels','tiktok.all','youtube.shorts'],${revision},${policyOp}::uuid,now()) on conflict do nothing`;
    });

    // Role isolation: only the production writer may call the new RPCs; nobody reads the table directly.
    for (const signature of ["public.production_prepare_checkout_operation_accepting(uuid,uuid,text,text[],text,text)",
      "public.production_claim_priced_checkout(uuid,uuid,text,text,text,text,bigint,text,text)", "public.production_read_priced_checkout_operation(uuid,uuid)",
      "public.production_adopt_checkout_binding(text,text)", "public.production_close_unstarted_checkout(uuid,uuid,text)"]) {
      for (const role of ["anon", "authenticated", "service_role", "still_qa_sandbox_writer", "still_analytics_eraser"]) {
        assertEquals((await admin`select has_function_privilege(${role},${signature},'execute') as allowed`)[0]!.allowed, false, `${role} ${signature}`);
      }
      assertEquals((await admin`select has_function_privilege('still_entitlement_writer',${signature},'execute') as allowed`)[0]!.allowed, true);
    }
    await assertRejects(() => writer!`select * from private.production_checkout_prices`);
    await assertRejects(() => writer!`select * from private.production_checkout_bindings`);
    await assertRejects(() => adoptProductionCheckoutBinding(qa!, HASH, LEGACY));
    await assertRejects(() => new PgPurchaseOperationStore(qa!, "production", admission).prepare(crypto.randomUUID(), holder, HASH, [HASH, LEGACY]));
    // The precondition the purchase-secrets rotation checks before a Price switch: refused until the
    // checkout server has run its adoption sweep at least once.
    const unadopted = await Deno.readTextFile(new URL("../../scripts/backend/deploy/sql/purchase-unadopted-operations.sql", import.meta.url));
    const precondition = async () => JSON.parse((await admin.unsafe(unadopted))[0]!.result);
    assertEquals(await precondition(), { swept: false, unadopted: 0 });

    // A new operation gets the current fingerprint and no Price until its creation is claimed.
    const prepared = await store.prepare(crypto.randomUUID(), holder, HASH, [HASH, LEGACY]);
    assertEquals([prepared.configuration_hash, prepared.price], [HASH, null]);
    const op = prepared.operation_id;
    // Invalid Prices are refused before anything is claimed (the whole call rolls back).
    for (const [price, amount, currency] of [["prod_Wrong", 999, "usd"], [OLD.priceId, 0, "usd"], [OLD.priceId, 999, "eur"], [OLD.priceId, 100_000_001, "usd"]] as const) {
      await assertRejects(() => writer!`select public.production_claim_priced_checkout(${op}::uuid,${holder}::uuid,${HASH},'chrome_desktop','3.0.0.1',${price},${amount}::bigint,${currency},null)`);
    }
    assertEquals((await store.read(op, holder))?.creation_started_at, null);
    // Concurrent claims: exactly one wins and records its Price; the loser sees the winner's Price.
    const claims = await Promise.all([store.claimCreation(op, holder, HASH, OLD), store.claimCreation(op, holder, HASH, NEW)]);
    assertEquals(claims.filter(claim => claim.claimed).length, 1);
    const winner = claims.find(claim => claim.claimed)!.operation.price!;
    for (const claim of claims) assertEquals(claim.operation.price, winner);
    assertEquals((await store.read(op, holder))?.price, winner);
    // Recorded once: a later claim attempt (any Price) never replaces it.
    assertEquals((await store.claimCreation(op, holder, HASH, winner.priceId === OLD.priceId ? NEW : OLD)).operation.price, winner);
    assertEquals(Number((await admin`select count(*) from private.production_checkout_prices where operation_id=${op}::uuid`)[0]!.count), 1);
    // The unresolved operation resumes, with its Price, for a retry with a fresh operation id.
    assertEquals((await store.prepare(crypto.randomUUID(), holder, HASH, [HASH, LEGACY])).price, winner);

    // An operation created by the released code (old RPCs) carries a legacy fingerprint and no Price.
    const legacyOp = crypto.randomUUID();
    const legacy = (await writer`select public.production_prepare_checkout_operation(${legacyOp}::uuid,${other}::uuid,${LEGACY},'chrome_desktop','3.0.0.1') as result`)[0]!.result;
    // The released RPCs' replies keep exactly their keys, so the released code keeps working after the migration.
    assertEquals(Object.keys(legacy).sort(), OPERATION_KEYS);
    const oldClaim = (await writer`select public.production_claim_checkout_creation(${legacyOp}::uuid,${other}::uuid,${LEGACY},'chrome_desktop','3.0.0.1') as result`)[0]!.result;
    assertEquals([Object.keys(oldClaim).sort(), Object.keys(oldClaim.operation).sort()], [["claimed", "operation"], OPERATION_KEYS]);
    assertEquals(Object.keys((await writer`select public.production_read_checkout_operation(${legacyOp}::uuid,${other}::uuid) as result`)[0]!.result).sort(), OPERATION_KEYS);
    // The new code resumes it under the accepted legacy fingerprint, but never with only the current one.
    const resumed = await store.prepare(crypto.randomUUID(), other, HASH, [HASH, LEGACY]);
    assertEquals([resumed.operation_id, resumed.configuration_hash, resumed.price], [legacyOp, LEGACY, null]);
    await assertRejects(() => store.prepare(crypto.randomUUID(), other, HASH));
    // Adoption moves every operation on the legacy fingerprint (whatever its status) to the current
    // one, records the current one, changes nothing else and never moves anything back.
    const before = (await admin`select status,stripe_session_id,paid_at,creation_started_at,holder from private.production_purchase_operations where operation_id=${legacyOp}::uuid`)[0];
    assertEquals(await adoptProductionCheckoutBinding(writer, HASH, LEGACY), 1);
    assertEquals((await store.read(legacyOp, other))?.configuration_hash, HASH);
    assertEquals((await admin`select status,stripe_session_id,paid_at,creation_started_at,holder from private.production_purchase_operations where operation_id=${legacyOp}::uuid`)[0], before);
    assertEquals((await admin`select array_agg(configuration_hash||':'||legacy_hash) as pairs from private.production_checkout_bindings`)[0]!.pairs, [`${HASH}:${LEGACY}`]);
    assertEquals((await store.prepare(crypto.randomUUID(), other, HASH)).operation_id, legacyOp);
    assertEquals(await adoptProductionCheckoutBinding(writer, HASH, LEGACY), 0);
    // An adopted fingerprint is never treated as legacy; malformed or equal fingerprints are refused.
    for (const [current, legacyHash] of [[LEGACY, HASH], [HASH, HASH], ["not-a-hash", LEGACY], [HASH, "not-a-hash"]]) {
      await assertRejects(() => adoptProductionCheckoutBinding(writer!, current, legacyHash));
    }
    // After a sweep: nothing unresolved is on the recorded legacy fingerprint.
    assertEquals(await precondition(), { swept: true, unadopted: 0 });
    // An unresolved operation stranded long ago on an unrelated fingerprint (an earlier secret change)
    // does not block: a Price switch changes nothing for it.
    const third = crypto.randomUUID(), fourth = crypto.randomUUID(), fifth = crypto.randomUUID();
    await admin`insert into auth.users(id,email,email_confirmed_at) values (${third}::uuid,'prices-three@example.invalid',clock_timestamp()),
      (${fourth}::uuid,'prices-four@example.invalid',clock_timestamp()),(${fifth}::uuid,'prices-five@example.invalid',clock_timestamp())`;
    await writer`select public.production_prepare_checkout_operation(${crypto.randomUUID()}::uuid,${third}::uuid,${"6".repeat(64)},'chrome_desktop','3.0.0.1')`;
    assertEquals(await precondition(), { swept: true, unadopted: 0 });
    // An unresolved operation the old code wrote on the recorded legacy fingerprint after the sweep
    // blocks: a switch would strand it.
    const late = crypto.randomUUID();
    await writer`select public.production_prepare_checkout_operation(${late}::uuid,${fourth}::uuid,${LEGACY},'chrome_desktop','3.0.0.1')`;
    assertEquals(await precondition(), { swept: true, unadopted: 1 });
    // A resolved (terminal) one does not.
    await admin`update private.production_purchase_operations set creation_started_at=clock_timestamp(),stripe_session_id='cs_live_SyntheticLate',status='closed_unpaid' where operation_id=${late}::uuid`;
    assertEquals(await precondition(), { swept: true, unadopted: 0 });

    // A claim whose Session was never created closes unpaid once its creation window has passed,
    // freeing the holder's one open checkout; nothing else qualifies.
    const unstarted = (await store.prepare(crypto.randomUUID(), fifth, HASH, [HASH, LEGACY])).operation_id;
    await store.claimCreation(unstarted, fifth, HASH, OLD);
    await assertRejects(() => store.closeUnstarted(unstarted, fifth, HASH)); // Too recent: a creation may still be in flight.
    await admin`update private.production_purchase_operations set creation_started_at=clock_timestamp()-interval '11 minutes' where operation_id=${unstarted}::uuid`;
    await assertRejects(() => store.closeUnstarted(unstarted, fifth, LEGACY)); // Another fingerprint.
    await assertRejects(() => store.closeUnstarted(unstarted, other, HASH)); // Another holder.
    await assertRejects(() => new PgPurchaseOperationStore(qa!, "production", admission).closeUnstarted(unstarted, fifth, HASH));
    const closed = await store.closeUnstarted(unstarted, fifth, HASH);
    assertEquals([closed.status, closed.stripe_session_id, closed.paid_at, closed.price], ["closed_unpaid", null, null, OLD]);
    assertEquals((await store.closeUnstarted(unstarted, fifth, HASH)).status, "closed_unpaid");
    assertEquals((await store.read(unstarted, fifth))?.status, "closed_unpaid");
    const again = await store.prepare(crypto.randomUUID(), fifth, HASH, [HASH, LEGACY]);
    assert(again.operation_id !== unstarted);
    // An operation with a bound Session, or one never claimed, is never closed this way.
    await store.bindSession(op, holder, "cs_live_SyntheticBound", HASH);
    await admin`update private.production_purchase_operations set creation_started_at=clock_timestamp()-interval '11 minutes' where operation_id=${op}::uuid`;
    await assertRejects(() => store.closeUnstarted(op, holder, HASH));
    await assertRejects(() => store.closeUnstarted(again.operation_id, fifth, HASH));

    // Malformed accepted lists are refused in SQL too.
    for (const accepted of ["", `${LEGACY}`, `${HASH},not-a-hash`, `${HASH},${LEGACY},${"3".repeat(64)},${"4".repeat(64)},${"5".repeat(64)}`]) {
      await assertRejects(() => writer!`select public.production_prepare_checkout_operation_accepting(${crypto.randomUUID()}::uuid,${other}::uuid,${HASH},pg_catalog.string_to_array(${accepted},','),'chrome_desktop','3.0.0.1')`);
    }

    // Account deletion keeps the payment record and its recorded Price.
    await admin`delete from auth.users where id=${holder}::uuid`;
    assertEquals(Number((await admin`select count(*) from private.production_checkout_prices where operation_id=${op}::uuid`)[0]!.count), 1);
    assertEquals((await admin.unsafe(gate))[0]!.issues, []);
  } finally {
    await writer?.end(); await qa?.end(); await admin.end();
  }
} });
