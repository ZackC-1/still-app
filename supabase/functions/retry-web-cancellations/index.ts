import { createWriterSql } from "../_shared/pg-store.ts";
import { readProductionCheckoutRuntime } from "../_shared/production-checkout-runtime.ts";
import { readQaSandboxCheckoutRuntime } from "../_shared/qa-sandbox-checkout-runtime.ts";
import { retryPendingSubscriptionCancellations } from "../_shared/web-subscriptions.ts";
import { handleRetry } from "./handler.ts";

const read = (name: string) => Deno.env.get(name);
let sql: ReturnType<typeof createWriterSql> | undefined;
let live: ReturnType<typeof readProductionCheckoutRuntime> | undefined;
let qa: ReturnType<typeof readQaSandboxCheckoutRuntime> | undefined;
Deno.serve((request) => handleRetry(request, {
  async consume(token) {
    const url = read("ENTITLEMENT_WRITER_DB_URL");
    if (!url) return false;
    sql ??= createWriterSql(url);
    const rows = await sql`select public.consume_cancellation_retry(${token}) as accepted`;
    return rows.length === 1 && rows[0]?.accepted === true;
  },
  async drain() {
    const results = await Promise.allSettled([
      live ??= readProductionCheckoutRuntime(read),
      qa ??= readQaSandboxCheckoutRuntime(read),
    ].map(async (service) => {
      const queue = (await service)?.subscriptions;
      return queue ? await retryPendingSubscriptionCancellations(queue) : false;
    }));
    return results.every((result) => result.status === "fulfilled" && result.value);
  },
}));
