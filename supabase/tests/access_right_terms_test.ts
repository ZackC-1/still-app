// Real writers and simultaneous transactions on a disposable GitHub runner only.
import { assertEquals, assertRejects } from "@std/assert";
import {
  connection,
  SYNTHETIC_PASSWORD,
} from "./synthetic_settings_helpers.ts";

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
