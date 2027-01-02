import { assertEquals, assertRejects } from "@std/assert";
import { PgAccessRightStore } from "./pg-access-store.ts";
type Sql = ConstructorParameters<typeof PgAccessRightStore>[0];
const A = "11111111-1111-1111-1111-111111111111";
const TOKEN = "33333333-3333-3333-3333-333333333333";
const sql = (rows: unknown[]) => Object.assign(() => Promise.resolve(rows), { json: (value: unknown) => ({ value, type: 3802 }) }) as unknown as Sql;

Deno.test("missing/malformed observation receipt cannot authorize a provider lookup", async () => {
  for (const rows of [[], [{ token: null }], [{ token: "anything" }]]) {
    await assertRejects(() => new PgAccessRightStore(sql(rows)).begin(A, "sandbox"));
  }
  assertEquals(await new PgAccessRightStore(sql([{ token: TOKEN }])).begin(A, "sandbox"), TOKEN);
});
Deno.test("malformed commit receipt and wrong holder cannot escape the server adapter", async () => {
  for (const result of [null, { status: "success" }, { status: "committed", rights: [], issuer_time: -1, revocations: [] },
    { status: "committed", rights: [{ holder: TOKEN }], issuer_time: 1000, revocations: [] }]) {
    await assertRejects(() => new PgAccessRightStore(sql([{ result }])).commit(A, "sandbox", TOKEN, []));
  }
});
Deno.test("confirmation must be an actual Boolean, never missing/truthy data", async () => {
  for (const rows of [[], [{ confirmed: "true" }]]) {
    await assertRejects(() => new PgAccessRightStore(sql(rows)).confirm(A, "sandbox", TOKEN));
  }
  assertEquals(await new PgAccessRightStore(sql([{ confirmed: false }])).confirm(A, "sandbox", TOKEN), false);
});
Deno.test("current provider receipts must be an exact subset of committed account/revision/time rows", async () => {
  const right = { right: TOKEN, holder: A, revision: 1, verified_at: 1000 };
  for (const observed of [{ ...right, holder: TOKEN }, { ...right, revision: 0 }, { ...right, verified_at: 999 }]) {
    const result = { status: "committed", rights: [right], observed_rights: [observed], issuer_time: 1000, revocations: [] };
    await assertRejects(() => new PgAccessRightStore(sql([{ result }])).commit(A, "sandbox", TOKEN, []));
  }
  const result = { status: "committed" as const, rights: [right], observed_rights: [right], issuer_time: 1000, revocations: [] };
  assertEquals(await new PgAccessRightStore(sql([{ result }])).commit(A, "sandbox", TOKEN, []), result);
});

Deno.test("removal-only RPC validates account/environment, exact closed metadata and current-token null outcome", async () => {
  const valid = { holder: A, environment: "sandbox" as const, issuer_time: 1000, revocations: [{ right: TOKEN, revision: 2 }] };
  assertEquals(await new PgAccessRightStore(sql([{ result: valid }])).removals(A, "sandbox", TOKEN), valid);
  assertEquals(await new PgAccessRightStore(sql([{ result: null }])).removals(A, "sandbox", TOKEN), null);
  for (const result of [undefined, { ...valid, holder: TOKEN }, { ...valid, environment: "production" },
    { ...valid, issuer_time: -1 }, { ...valid, proofs: [] }, { ...valid, revocations: [] },
    { ...valid, revocations: [{ right: TOKEN, revision: -1 }] },
    { ...valid, revocations: [valid.revocations[0], valid.revocations[0]] },
    { ...valid, revocations: [{ right: TOKEN, revision: 2, extra: true }] }]) {
    await assertRejects(() => new PgAccessRightStore(sql([{ result }])).removals(A, "sandbox", TOKEN));
  }
});

Deno.test("current rights and trial RPCs reject foreign holders, duplicate rows and cross-environment data", async () => {
  const right = { right: TOKEN, holder: A, revision: 0, verified_at: 1000, term: "trial", expires_at: 6000,
    provider_source: "still", provider_product: "still_pro_v3", auto_renew: null, billing_retry: null } as const;
  const snapshot = { holder: A, environment: "production", issuer_time: 2000, trial: "running", rights: [right] } as const;
  for (const method of ["readAccountRights", "startAccountTrial"] as const) {
    const grant = method === "startAccountTrial";
    const store = new PgAccessRightStore(sql([{ result: grant ? { ...snapshot, counted: true } : snapshot }]));
    assertEquals(await store[method](A, "production"), grant ? { snapshot, counted: true } : snapshot);
    await assertRejects(() => store[method](A, "sandbox"));
    for (const result of [null, { ...snapshot, holder: TOKEN }, { ...snapshot, environment: "sandbox" },
      { ...snapshot, rights: [right,right] }, { ...snapshot, rights: [{ ...right, holder: TOKEN }] },
      { ...snapshot, rights: [{ ...right, verified_at: 2001 }] }, { ...snapshot, trial: "never" },
      { ...snapshot, rights: [{ ...right, term: "lifetime" }] }]) {
      await assertRejects(() => new PgAccessRightStore(sql([{ result: grant && result ? { ...result, counted: true } : result }]))[method](A, "production"));
    }
  }
});
