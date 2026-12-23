import { assert, assertEquals, assertRejects } from "@std/assert";
import { connection, SYNTHETIC_PASSWORD } from "./synthetic_settings_helpers.ts";

const url = Deno.env.get("STILL_LIFECYCLE_TEST_DATABASE_URL");
const read = (path: string) => Deno.readTextFile(new URL(path, import.meta.url));

Deno.test({
  name: "0032 exposes only UTC lifecycle aggregates through the restricted role",
  ignore: !url && Deno.env.get("STILL_REQUIRE_CLOUD_TESTS") !== "1",
  async fn() {
    if (!url || Deno.env.get("GITHUB_ACTIONS") !== "true" || Deno.env.get("RUNNER_ENVIRONMENT") !== "github-hosted") {
      throw new Error("Disposable hosted runner required");
    }
    const sql = connection(url);
    const gate = await read("../../scripts/backend/deploy/verify/0032_lifecycle_daily_view.sql");
    try {
      assertEquals((await sql.unsafe(gate))[0]!.issues, []);
      const fixtures = await sql.reserve();
      try {
        await fixtures.unsafe(await read("lifecycle_daily_view_cases.sql"));
      } finally {
        fixtures.release();
      }
      await sql`alter role still_lifecycle_reporter login password 'u3-synthetic-settings-only'`;
      const reporter = connection(url, "still_lifecycle_reporter", SYNTHETIC_PASSWORD);
      try {
        await assertRejects(() => reporter`select * from still_lifecycle.daily`);
        await reporter.begin("read only", async tx => {
          await tx`set local role still_lifecycle_reader`;
          assertEquals((await tx`select current_user as name`)[0]!.name, "still_lifecycle_reader");
          await tx`select overdue from still_lifecycle.cancellation_watch`;
          await tx`select * from still_lifecycle.daily`;
          await tx`select * from still_lifecycle.trial_cohorts`;
        });
        await assertRejects(() => reporter`select * from private.pending_subscription_cancellations`);
      } finally {
        await reporter.end({ timeout: 2 });
        await sql`alter role still_lifecycle_reporter nologin password null`;
      }
      await sql.begin("read only", async tx => {
        await tx`set local role still_lifecycle_reader`;
        for (const view of ["daily", "trial_cohorts", "cancellation_watch"]) {
          const rows = await tx.unsafe("select * from still_lifecycle." + view + " limit 1");
          assertEquals(rows.length, 1);
          for (const key of Object.keys(rows[0]!)) {
            assert(!/email|holder|subject|provider|key|(^|_)id($|_)|occurred_at/.test(key));
          }
        }
      });
      for (const statement of [
        "delete from still_lifecycle.coverage",
        "insert into still_lifecycle.daily default values",
        "select * from still_lifecycle.trial_windows",
        "select * from private.access_lifecycle_events",
      ]) {
        await assertRejects(() => sql.begin(async tx => {
          await tx`set local role still_lifecycle_reader`;
          await tx.unsafe(statement);
        }));
      }
      for (const [statement, code] of [
        ["grant select on still_lifecycle.daily to anon", "reporting_grant"],
        ["grant select on still_lifecycle.trial_windows to still_lifecycle_reader", "reader_extra_access"],
        ["grant select (start_day) on still_lifecycle.trial_cohorts to authenticated", "reporting_column_grant"],
        ["grant usage on schema still_lifecycle to authenticated", "reporting_schema"],
        ["alter view still_lifecycle.daily reset (security_barrier)", "reporting_view"],
      ] as const) {
        await sql.begin(async tx => {
          await tx`savepoint before_drift`;
          await tx.unsafe(statement);
          assert((await tx.unsafe(gate))[0]!.issues.includes(code));
          await tx`rollback to savepoint before_drift`;
        });
      }
      assertEquals((await sql.unsafe(gate))[0]!.issues, []);
    } finally {
      await sql.end({ timeout: 2 });
    }
  },
});
