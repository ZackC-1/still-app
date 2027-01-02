import type postgres from "postgres";
import { type CheckoutOperation, ManagedCheckout } from "./managed-checkout.ts";
import { customerId, subscriptionId, type WebBinding } from "./stripe-subscriptions.ts";
import { isUuid } from "./types.ts";

import { RECURRING_PRICE_INPUTS, readManagedCheckoutBindings } from "./managed-checkout-config.ts";

export interface WebSubscriptionRefresher {
  readonly environment: "production" | "sandbox";
  refreshForHolder(holder: string): Promise<void>;
}

/** Reuse the account writer. Missing Stripe configuration never disables other proof sources. */
export function readWebSubscriptionRefresher(sql: ReturnType<typeof postgres>, environment: WebSubscriptionRefresher["environment"],
  read: (name: string) => string | undefined): WebSubscriptionRefresher | undefined {
  const prefix = environment === "sandbox" ? "STILL_QA_SANDBOX_" : "";
  const get = (key: string) => read(prefix + key) ?? "";
  if (!RECURRING_PRICE_INPUTS.some(name => get(name))) return undefined;
  const bindings = readManagedCheckoutBindings(get, environment);
  if (!bindings?.billing.recurringPrices) {
    return { environment, refreshForHolder: () => Promise.reject(new Error("Web subscription provider unavailable")) };
  }
  return createWebSubscriptions(sql, new ManagedCheckout(bindings.billing));
}

export interface WebSubscriptions {
  readonly environment: "production" | "sandbox";
  syncCheckout(operation: CheckoutOperation, session: string): Promise<boolean>;
  cancelDetachedCheckout(operationId: string, holder: string, session: string, acceptsHash: (hash: string) => boolean): Promise<boolean>;
  refresh(subscription: string): Promise<void>;
  portal(holder: string): Promise<string | null>;
  retryCancellations(): Promise<boolean>;
}

function invalid(): never { throw new Error("Subscription store unavailable"); }
function uuid(value: unknown): string {
  if (typeof value !== "string" || !isUuid(value)) invalid();
  return value;
}
function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== keys.length ||
    !keys.every(k => Object.hasOwn(value, k))) invalid();
  return value as Record<string, unknown>;
}
function result(rows: unknown): unknown {
  if (!Array.isArray(rows) || rows.length !== 1) invalid();
  return record(rows[0], ["result"]).result;
}
function binding(value: unknown, live: boolean): WebBinding {
  const v = record(value, ["operation_id","stripe_session_id","subscription_id","customer_id","term"]);
  if (typeof v.stripe_session_id !== "string" ||
    !(live ? /^cs_live_[A-Za-z0-9]{1,200}$/ : /^cs_test_[A-Za-z0-9]{1,200}$/).test(v.stripe_session_id) ||
    (v.term !== "monthly" && v.term !== "yearly")) invalid();
  return { operation_id: uuid(v.operation_id), stripe_session_id: v.stripe_session_id,
    subscription_id: subscriptionId(v.subscription_id), customer_id: customerId(v.customer_id), term: v.term };
}

/** Only a bound, paid checkout may establish a new subscription. Later notifications can
 * refresh an existing binding but cannot supply its operation, customer, holder, price or dates. */
export function createWebSubscriptions(sql: ReturnType<typeof postgres>, billing: ManagedCheckout): WebSubscriptions & WebSubscriptionRefresher {
  const live = billing.environment === "production";
  if (!live && billing.environment !== "sandbox") invalid();
  async function observe(b: WebBinding) {
    const { operation_id: op, stripe_session_id: session, subscription_id: sub, customer_id: customer } = b;
    const token = uuid(result(live
      ? await sql`select public.production_begin_web_subscription(${sub}) as result`
      : await sql`select public.qa_sandbox_begin_web_subscription(${sub}) as result`));
    const { term, start, expires, renewing, retry, active, refunded } = await billing.subscriptions.read(b);
    const committed = result(live
      ? await sql`select public.production_commit_web_subscription(${token}::uuid, ${op}::uuid, ${session}, ${sub}, ${customer}, ${term}, ${start}::bigint, ${expires}::bigint, ${renewing}, ${retry}, ${active}, ${refunded}) as result`
      : await sql`select public.qa_sandbox_commit_web_subscription(${token}::uuid, ${op}::uuid, ${session}, ${sub}, ${customer}, ${term}, ${start}::bigint, ${expires}::bigint, ${renewing}, ${retry}, ${active}, ${refunded}) as result`);
    if (committed !== true) invalid();
    return !refunded;
  }
  async function forHolder(holder: string) {
    uuid(holder);
    const raw = result(live
      ? await sql`select public.production_read_web_subscription(${holder}::uuid) as result`
      : await sql`select public.qa_sandbox_read_web_subscription(${holder}::uuid) as result`);
    return raw === null ? null : binding(raw, live);
  }
  return {
    environment: billing.environment,
    async refreshForHolder(holder) {
      const b = await forHolder(holder);
      if (b) await observe(b);
    },
    async syncCheckout(operation, session) {
      const frozen = Object.freeze({ ...operation });
      const b = binding(await billing.paidSubscription(frozen, session), live);
      if (b.operation_id !== frozen.operationId || b.term !== frozen.term || b.stripe_session_id !== session) invalid();
      if (!await observe(b)) return true;
      // Stripe's paid period is authoritative even while receipt tracking retries.
      return await billing.trackSubscription(frozen.holderId, b.subscription_id);
    },
    async cancelDetachedCheckout(operationId, holder, session, acceptsHash) {
      uuid(operationId);
      uuid(holder);
      const raw = result(live
        ? await sql`select public.production_detached_web_checkout(${operationId}::uuid, ${session}) as result`
        : await sql`select public.qa_sandbox_detached_web_checkout(${operationId}::uuid, ${session}) as result`);
      if (raw === null) return false;
      const { term, configuration_hash: hash, creation_started_at: started } = record(raw, ["term","configuration_hash","creation_started_at"]);
      if ((term !== "monthly" && term !== "yearly") || typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash) ||
        !acceptsHash(hash) || typeof started !== "string" || !Number.isFinite(Date.parse(started))) invalid();
      // The former holder is compared with the canonical Session and never sent to the queue or RevenueCat.
      const paid = binding(await billing.paidSubscription({ operationId, holderId: holder, term }, session, Date.parse(started)), live);
      await billing.subscriptions.verifyBinding(paid);
      const { subscription_id: sub, customer_id: customer } = paid;
      return result(live
        ? await sql`select public.production_cancel_detached_web_checkout(${operationId}::uuid, ${session}, ${sub}, ${customer}, ${term}, ${hash}) as result`
        : await sql`select public.qa_sandbox_cancel_detached_web_checkout(${operationId}::uuid, ${session}, ${sub}, ${customer}, ${term}, ${hash}) as result`) === true;
    },
    async refresh(subscription) {
      const sub = subscriptionId(subscription);
      const raw = result(live
        ? await sql`select public.production_find_web_subscription(${sub}) as result`
        : await sql`select public.qa_sandbox_find_web_subscription(${sub}) as result`);
      if (raw === null) return;
      const b = binding(raw, live);
      if (b.subscription_id !== sub) invalid();
      await observe(b);
    },
    async portal(holder) {
      const b = await forHolder(holder);
      return b ? await billing.subscriptions.portal(b) : null;
    },
    async retryCancellations() {
      const pending = result(live
        ? await sql`select public.production_pending_subscription_cancellations() as result`
        : await sql`select public.qa_sandbox_pending_subscription_cancellations() as result`);
      if (!Array.isArray(pending)) invalid();
      let done = true;
      for (const entry of pending) {
        try {
          const value = record(entry, ["subscription_id", "immediate"]);
          const sub = subscriptionId(value.subscription_id), immediate = value.immediate;
          if (typeof immediate !== "boolean") invalid();
          await billing.subscriptions.cancel(sub, immediate);
          if (result(live
            ? await sql`select public.production_confirm_subscription_cancellation(${sub}, ${immediate}) as result`
            : await sql`select public.qa_sandbox_confirm_subscription_cancellation(${sub}, ${immediate}) as result`) !== true) done = false;
        } catch { done = false; }
      }
      return done;
    },
  };
}

/** A failed attempt cannot drop the pending row or invalidate a purchase. */
export async function retryPendingSubscriptionCancellations(subscriptions: WebSubscriptions): Promise<boolean> {
  try { return await subscriptions.retryCancellations(); } catch { return false; }
}

declare const EdgeRuntime: { waitUntil(task: Promise<unknown>): void } | undefined;

/** The database owns retries. A slow Stripe response must not delay an unrelated grant. */
export function scheduleCancellationRetry(subscriptions: WebSubscriptions): void {
  const task = retryPendingSubscriptionCancellations(subscriptions);
  if (typeof EdgeRuntime !== "undefined") {
    try { EdgeRuntime.waitUntil(task); } catch { /* The durable queue remains available. */ }
  }
}
