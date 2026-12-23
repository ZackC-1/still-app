import { assertEquals, assertRejects } from "@std/assert";
import type postgres from "postgres";
import type { VerifiedAppleTransaction } from "./apple-access.ts";
import { PgAppleAccessStore } from "./apple-access-store.ts";
import { PgAppleReviewAccessStore } from "./apple-review-access-store.ts";
import { QaSandboxAppleAccessStore } from "./qa-sandbox-store.ts";

const id = "11111111-1111-1111-1111-111111111111";
const tx: VerifiedAppleTransaction = { environment: "sandbox", key: "e".repeat(64), bundleId: "example.app",
  originalTransactionId: "100", productId: "still_pro_monthly", transactionId: "101", active: true,
  purchasedAt: 1000, subscription: { signedAt: 2000, expiresAt: 3000, refunded: false, autoRenew: true,
    billingRetry: false, renewal: true } };
function database() {
  const calls: unknown[][] = [];
  const sql = Object.assign((parts: TemplateStringsArray, ...values: unknown[]) => {
    calls.push([parts.join("?").match(/public\.(\w+)\(/)?.[1], ...values]);
    return Promise.resolve([{ result: { status: "verified", issuer_time: 2000,
      right: { right: id, holder: id, verified_at: 2000, revision: 0 } } }]);
  }, { json: (value: unknown) => value }) as unknown as ReturnType<typeof postgres>;
  return { calls, sql };
}
Deno.test("only canonical subscription periods reach their dedicated scoped commits", async () => {
  const { calls, sql } = database();
  for (const [store, transaction, rpc] of [
    [new PgAppleAccessStore(sql, "production"), { ...tx, environment: "production" }, "commit_apple_subscription_observation"],
    [new PgAppleReviewAccessStore(sql), tx, "commit_apple_sandbox_review_subscription"],
    [new QaSandboxAppleAccessStore(sql), tx, "qa_sandbox_commit_apple_subscription"],
  ] as const) {
    await assertRejects(() => store.commit({ ...transaction, subscription: undefined }, id));
    await assertRejects(() => store.commit({ ...transaction, productId: "still_pro_trial_30d" }, id));
    assertEquals(calls.length, 0);
    assertEquals((await store.commit(transaction, id)).status, "verified");
    const call = calls.pop()!;
    assertEquals(call[0], rpc);
    assertEquals(call.at(-1), { ...tx.subscription, purchasedAt: tx.purchasedAt, transaction: "101", product: tx.productId });
  }
  await assertRejects(() => new PgAppleReviewAccessStore(sql).commit(tx, id, { holder: id, operation: id, expectedRevision: 0 }));
  await assertRejects(() => new PgAppleAccessStore(sql, "production").commit(tx, id));
  assertEquals(calls.length, 0);
});
