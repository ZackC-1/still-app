import { assert, assertEquals, assertRejects } from "@std/assert";
import { connection, SYNTHETIC_PASSWORD } from "./synthetic_settings_helpers.ts";

const url = Deno.env.get("STILL_RETRY_RELAY_TEST_DATABASE_URL");
const read = (file: string) => Deno.readTextFile(new URL(file, import.meta.url));

Deno.test({
  name: "0033 authorizes only one relay redemption, with no application data access",
  ignore: !url && Deno.env.get("STILL_REQUIRE_CLOUD_TESTS") !== "1",
  async fn() {
    if (!url || Deno.env.get("GITHUB_ACTIONS") !== "true" ||
        Deno.env.get("RUNNER_ENVIRONMENT") !== "github-hosted") {
      throw new Error("Disposable hosted runner required");
    }
    const admin = connection(url);
    const relay = connection(url, "still_cancellation_relay", SYNTHETIC_PASSWORD);
    const gate = await read("../../scripts/backend/deploy/verify/0033_cancellation_retry_relay.sql");
    const rotation = await read("../../scripts/backend/deploy/verify/0034_cancellation_retry_rotation.sql");
    const redeem = async () => (await relay`select still_retry.redeem() as token`)[0]!.token;
    const authorize = async () => (await admin`select private.authorize_cancellation_retry() as ok`)[0]!.ok;
    const consume = async (token: string) =>
      (await admin`select public.consume_cancellation_retry(${token}) as ok`)[0]!.ok;
    // Advance the synthetic slot without waiting for the real scheduler.
    const next = () => admin`update private.cancellation_retry_relay set
      last_slot=clock_timestamp()-interval '30 minutes',authorized_until=null`;
    let activated = false;
    try {
      assertEquals((await admin.unsafe(gate))[0]!.issues, []);
      assertEquals((await admin.unsafe(rotation))[0]!.issues, []);
      for (const [change, code] of [
        ["revoke usage on schema private from still_qa_sandbox_owner", "rotation_reader_access"],
        ["revoke select on private.pending_subscription_cancellations from still_qa_sandbox_owner", "rotation_reader_access"],
        ["revoke usage on sequence private.qa_sandbox_cancellation_turn from still_qa_sandbox_owner", "rotation_privilege"],
      ] as const) {
        await admin.begin(async tx => {
          await tx`savepoint clean`;
          await tx.unsafe(change);
          assert((await tx.unsafe(rotation))[0]!.issues.includes(code));
          await tx`rollback to savepoint clean`;
        });
      }
      const fixtures = await admin.reserve();
      try {
        await fixtures.unsafe(await read("cancellation_retry_relay_cases.sql"));
      } finally {
        fixtures.release();
      }
      for (const [change, code] of [
        ["grant select (immediate) on private.pending_subscription_cancellations to still_cancellation_relay", "relay_extra_access"],
        ["create function public.rls_auto_enable(integer) returns boolean language sql as 'select true'; " +
          "grant usage on schema public to still_cancellation_relay; " +
          "grant execute on function public.rls_auto_enable(integer) to still_cancellation_relay", "relay_extra_access"],
        ["grant execute on function still_retry.redeem() to anon", "relay_routine_grant"],
        ["grant still_cancellation_relay to still_lifecycle_reader", "relay_role"],
        ["grant select on private.cancellation_retry_relay to authenticated", "relay_storage"],
        ["grant usage on schema still_retry to service_role", "relay_schema"],
      ] as const) {
        await admin.begin(async tx => {
          await tx`savepoint clean`;
          await tx.unsafe(change);
          assert((await tx.unsafe(gate))[0]!.issues.includes(code));
          assertEquals((await tx`select private.cancellation_retry_relay_status(repeat('r',20)) as state`)[0]!.state, "relay-unsafe");
          await tx`rollback to savepoint clean`;
        });
      }
      // The hosted suite resets to an isolated fixture. Never discard an existing
      // binding or a real work item to open this test.
      assertEquals((await admin`select not exists(select from private.pending_subscription_cancellations) as empty`)[0]!.empty, true);
      await admin.begin(async tx => {
        await tx`alter role still_cancellation_relay login password 'u3-synthetic-settings-only'`;
        await tx`select private.activate_cancellation_retry_relay(repeat('r',20))`;
      });
      activated = true;
      assertEquals((await admin.unsafe(gate))[0]!.issues, []);
      assertEquals(await redeem(), null);
      assertEquals(await authorize(), false);
      await assertRejects(() => admin`select still_retry.redeem()`);
      for (const query of [
        "select * from private.pending_subscription_cancellations",
        "select * from private.cancellation_retry_nonce",
        "select * from private.cancellation_retry_relay",
        "select * from still_lifecycle.daily",
        "select private.authorize_cancellation_retry()",
        "select private.activate_cancellation_retry_relay(repeat('r',20))",
        "select public.consume_cancellation_retry(repeat('a',64))",
        "select still_retry.redeem('foreign')",
        "set role still_entitlement_writer",
      ]) await assertRejects(() => relay.unsafe(query));

      const enqueue = () => admin`insert into private.pending_subscription_cancellations(environment,subscription_id,immediate)
        values ('sandbox','sub_RelayFixture',true)`;
      await enqueue();
      assertEquals((await Promise.all([authorize(), authorize()])).filter(Boolean).length, 1);
      const grants = await Promise.all([redeem(), redeem()]);
      assertEquals(grants.filter(x => x === null).length, 1);
      const token = grants.find(x => x !== null);
      assert(typeof token === "string" && /^[a-f0-9]{64}$/.test(token));
      assertEquals((await admin`select token_hash=sha256(convert_to(${token}::text,'UTF8'))
        and expires_at>clock_timestamp() and expires_at<=clock_timestamp()+interval '2 minutes' as valid
        from private.cancellation_retry_nonce`)[0]!.valid, true);
      assertEquals((await Promise.all([consume(token), consume(token)])).filter(Boolean).length, 1);
      assertEquals(await redeem(), null);
      assertEquals(await authorize(), false);

      await next();
      assertEquals(await authorize(), true);
      await admin`update private.cancellation_retry_relay set last_slot=now()-interval '16 minutes',
        authorized_until=now()-interval '1 minute'`;
      assertEquals(await redeem(), null);
      assertEquals(await authorize(), true);
      await admin`delete from private.pending_subscription_cancellations where environment='sandbox' and subscription_id='sub_RelayFixture'`;
      assertEquals(await redeem(), null);
      await enqueue();
      assertEquals(await redeem(), null);
      await next();
      assertEquals(await authorize(), true);
      const expiring = await redeem();
      assert(typeof expiring === "string");
      await admin`update private.cancellation_retry_nonce set expires_at=clock_timestamp()-interval '1 second'`;
      assertEquals(await consume(expiring), false);
      await next();
      assertEquals(await authorize(), true);
      // An in-flight transaction owns the only slot. Aborting it leaves the
      // authorization redeemable and makes that uncommitted nonce unusable.
      const rollback = new Error("abort synthetic redemption");
      let aborted = "";
      await assertRejects(() => relay.begin(async tx => {
        aborted = (await tx`select still_retry.redeem() as token`)[0]!.token;
        assert(typeof aborted === "string");
        assertEquals(await redeem(), null);
        throw rollback;
      }), Error, rollback.message);
      assertEquals(await consume(aborted), false);
      assert(typeof await redeem() === "string");
    } finally {
      await relay.end({ timeout: 2 });
      if (activated) {
        await admin.begin(async tx => {
          await tx`alter role still_cancellation_relay nologin password null`;
          await tx`select cron.unschedule(job_id) from private.cancellation_retry_relay where project_ref=repeat('r',20)`;
          await tx`delete from private.cancellation_retry_relay where project_ref=repeat('r',20)`;
          await tx`delete from private.cancellation_retry_nonce`;
          await tx`delete from private.pending_subscription_cancellations where environment='sandbox' and subscription_id='sub_RelayFixture'`;
        });
      }
      await admin.end({ timeout: 2 });
    }
  },
});
