// Real writers and simultaneous transactions on a disposable GitHub runner only.
import { assertEquals, assertRejects } from "@std/assert";
import {
  connection,
  SYNTHETIC_PASSWORD,
} from "./synthetic_settings_helpers.ts";

import { handleQaSandboxStripeWebhook } from "../functions/_shared/qa-sandbox-stripe-webhook.ts";
import { PgQaPurchaseOperationStore } from "../functions/_shared/qa-purchase-operation-store.ts";
import { createWebSubscriptions } from "../functions/_shared/web-subscriptions.ts";
import { HASH, NOW, OP, SECRET, signedRequest, stripeSubscription } from "./fixtures/stripe-web.ts";

// Only the provider transport is synthetic. Use the same restricted writer as the QA checkout.
async function verifySandboxWebhooks(admin: ReturnType<typeof connection>, qa: ReturnType<typeof connection>, holder: string) {
  const f = stripeSubscription(false, holder);
  const operations = new PgQaPurchaseOperationStore(qa);
  const service = createWebSubscriptions(qa, f.billing);
  const { stripe_session_id: session } = f.binding;
  const rights = async () => (await qa`select public.qa_sandbox_read_account_rights(${holder}::uuid) as result`)[0]!.result.rights;
  const unexpected = (): never => { throw Error("webhook used an account-session check"); };
  async function deliver(type: string, object: unknown, id: string, expected = 200) {
    const req = await signedRequest({ object: "event", id: "evt_" + id, type, livemode: false, data: { object } });
    let pending: Promise<boolean> | undefined;
    const res = await handleQaSandboxStripeWebhook(req, {
      secret: SECRET, refunds: f.billing, ownership: f.billing,
      checkout: {
        configurationHash: HASH, jwtSecret: "", accounts: { confirmed: unexpected }, membership: { enabled: unexpected },
        limiter: { consume: unexpected }, operations, billing: f.billing,
        subscriptions: { ...service, retryCancellations: () => pending = service.retryCancellations() },
      },
    });
    const drained = await pending;
    assertEquals(res.status, expected, type);
    assertEquals(drained, true, type);
  }

  const since = (await admin`select clock_timestamp()::text as started`)[0]!.started;
  await operations.prepare(OP, holder, HASH, [HASH], "yearly");
  await operations.claimCreation(OP, holder, HASH);
  await operations.bindSession(OP, holder, session, HASH);
  const checkout = { object: "checkout.session", id: session, livemode: false, metadata: { operation_id: OP }, client_reference_id: holder };
  f.state.session = { payment_status: "unpaid" };
  await deliver("checkout.session.async_payment_failed", checkout, "Pending");
  assertEquals((await rights()).map((r: { term: string }) => r.term), ["trial"]);
  f.state.session = {};
  await deliver("checkout.session.completed", checkout, "Paid");
  await deliver("checkout.session.completed", checkout, "Paid");
  const paidRights = await rights();
  assertEquals(paidRights.map((r: { term: string }) => r.term), ["subscription"]);
  const [paid] = paidRights;

  const old = structuredClone(f.invoice);
  f.subscription.status = "past_due";
  f.item.current_period_start = f.period.end;
  f.item.current_period_end += 3600;
  await deliver("invoice.payment_failed", old, "Failure");
  assertEquals((await rights())[0].billing_retry, true);
  f.subscription.status = "active";
  f.invoice.id = "in_Renew";
  f.period.start = f.item.current_period_start = NOW - 90;
  f.period.end = f.item.current_period_end = NOW + 7200;
  await deliver("invoice.paid", f.invoice, "Renewal");
  await deliver("invoice.paid", f.invoice, "Renewal");
  await deliver("customer.subscription.deleted", { ...f.subscription, status: "canceled" }, "DelayedStop");
  await deliver("invoice.payment_failed", old, "Failure");
  const [renewed] = await rights();
  assertEquals([renewed.right, renewed.expires_at, renewed.billing_retry, renewed.auto_renew], [paid.right, f.period.end * 1000, false, true]);

  f.subscription.cancel_at_period_end = true;
  await deliver("customer.subscription.updated", f.subscription, "Stop");
  const [stopped] = await rights();
  assertEquals([stopped.right, stopped.auto_renew], [paid.right, false]);
  f.charge.refunded = true;
  f.charge.amount_refunded = f.charge.amount;
  await deliver("charge.refunded", f.charge, "Refund");
  assertEquals(await rights(), []);
  await deliver("charge.refunded", f.charge, "Refund");
  await deliver("invoice.paid", old, "Delayed");
  f.charge.refunded = false;
  f.charge.amount_refunded = 0;
  await deliver("invoice.paid", f.invoice, "StaleRead", 502);
  assertEquals(await rights(), []);
  const events = await admin`select kind from private.access_lifecycle_events
    where environment='sandbox' and channel='web' and occurred_at >= ${since}::timestamptz order by kind`;
  assertEquals(events.map(r => r.kind), ["billing_failure", "cancellation", "purchase", "refund", "renewal", "trial_converted"]);
}

const url = Deno.env.get("STILL_ACCESS_RIGHT_TERMS_TEST_DATABASE_URL");
const readSql = (path: string) =>
  Deno.readTextFile(new URL(path, import.meta.url));
const gate = "../../scripts/backend/deploy/verify/";

Deno.test({
  name:
    "0031 protects historical rights and serializes isolated account trials",
  ignore: !url,
  fn: async () => {
    if (
      Deno.env.get("GITHUB_ACTIONS") !== "true" ||
      Deno.env.get("RUNNER_ENVIRONMENT") !== "github-hosted"
    ) {
      throw new Error("Disposable hosted runner required");
    }
    const admin = connection(url!);
    const prod = connection(
      url!,
      "still_entitlement_writer",
      SYNTHETIC_PASSWORD,
    );
    const qa = connection(url!, "still_qa_sandbox_writer", SYNTHETIC_PASSWORD);
    try {
      assertEquals(
        (await admin.unsafe(
          await readSql(gate + "0031_access_right_terms.sql"),
        ))[0]!.issues,
        [],
      );
      const qaGate = await readSql(gate + "qa-sandbox-access.sql");
      assertEquals((await admin.unsafe(qaGate))[0]!.coalesce, []);
      // The fixture uses explicit transaction boundaries to roll back synthetic
      // receipts. Keep each script on one connection and leave the pool for races.
      const fixtures = await admin.reserve();
      try {
        await fixtures.unsafe(await readSql("access_right_terms_cases.sql"));
      } finally {
        fixtures.release();
      }
      await admin`alter role still_entitlement_writer login password 'u3-synthetic-settings-only'`;
      await admin`alter role still_qa_sandbox_writer login password 'u3-synthetic-settings-only'`;
      const qaFixtures = await qa.reserve();
      try {
        await qaFixtures.unsafe(await readSql("access_right_terms_qa_cases.sql"));
      } finally {
        qaFixtures.release();
      }
      const holder = crypto.randomUUID();
      await admin`insert into auth.users(id,email,email_confirmed_at) values(${holder}::uuid,'terms-race@example.invalid',now())`;
      const start = () =>
        prod`select public.start_account_trial(${holder}::uuid,'production') as result`;
      const startQA = () =>
        qa`select public.qa_sandbox_start_account_trial(${holder}::uuid) as result`;
      const readQA = () =>
        qa`select public.qa_sandbox_read_account_rights(${holder}::uuid) as result`;
      await assertRejects(startQA);
      await assertRejects(readQA);
      await assertRejects(() =>
        prod`select public.start_account_trial(${holder}::uuid,'sandbox')`
      );
      await assertRejects(() =>
        prod`select public.qa_sandbox_read_account_rights(${holder}::uuid)`
      );
      await assertRejects(() =>
        qa`select public.start_account_trial(${holder}::uuid,'production')`
      );
      await assertRejects(() =>
        qa`select public.read_account_rights(${holder}::uuid,'production')`
      );
      for (const writer of [qa, prod]) {
        await assertRejects(() => writer`select * from private.access_rights`);
        await assertRejects(() =>
          writer`select * from private.access_lifecycle_events`
        );
        await assertRejects(() =>
          writer`select * from private.pending_subscription_cancellations`
        );
      }
      await admin`insert into private.qa_sandbox_subjects(holder,enabled) values(${holder}::uuid,true)`;
      for (const grant of [start, startQA]) {
        const results = await Promise.allSettled([grant(), grant()]);
        assertEquals(results.filter((r) => r.status === "fulfilled").length, 1);
        assertEquals(
          results.filter((r) => r.status === "rejected").map((r) =>
            r.reason.code
          ),
          ["PT409"],
        );
      }
      const live =
        (await prod`select public.read_account_rights(${holder}::uuid,'production') as result`)[
          0
        ]!.result;
      const sandbox = (await readQA())[0]!.result;
      assertEquals([live.environment, sandbox.environment], [
        "production",
        "sandbox",
      ]);
      for (const snapshot of [live, sandbox]) {
        assertEquals([
          snapshot.trial,
          snapshot.rights.length,
          snapshot.rights[0].term,
        ], ["running", 1, "trial"]);
      }
      assertEquals(live.rights[0].right === sandbox.rights[0].right, false);
      await verifySandboxWebhooks(admin, qa, holder);
      assertEquals((await prod`select public.read_account_rights(${holder}::uuid,'production') as result`)[0]!.result.rights, live.rights);
      await admin`update private.qa_sandbox_subjects set enabled=false where holder=${holder}::uuid`;
      await assertRejects(readQA);
      await assertRejects(startQA);
      await admin`delete from auth.users where id=${holder}::uuid`;
      await assertRejects(start);
      assertEquals(
        (await admin`select from private.access_rights where right_id in (${
          live.rights[0].right
        }::uuid,${sandbox.rights[0].right}::uuid)`).length,
        0,
      );
    } finally {
      await Promise.all([qa.end(), prod.end(), admin.end()]);
    }
  },
});
