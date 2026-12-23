import { retryPendingSubscriptionCancellations, type WebSubscriptions } from "./web-subscriptions.ts";
import { jsonResponse } from "./store.ts";
import { type AccountFence, narrowFence } from "./auth.ts";
import type { CheckoutOperation, CheckoutPrice, CheckoutRecovery, CheckoutTerm } from "./managed-checkout.ts";
import type { CheckoutEnvironment, PurchaseOperation, PurchaseOperationStore } from "./purchase-operation-store.ts";
import { reconcileScopedAccess, type ScopedReconcileAccess } from "../reconcile-entitlement/handler.ts";

export interface ManagedCheckoutBilling {
  /** The Price NEW checkouts use, recorded on the operation by its creation claim. */
  readonly activePrice?: CheckoutPrice;
  verifyMerchant?(): Promise<boolean>;
  /** The active Price as the provider reports it matches configuration. Checked before every creation
   * claim, so a misconfigured amount refuses the checkout without spending the claim. */
  priceForTerm?(term: CheckoutTerm): CheckoutPrice | undefined;
  verifyActivePrice?(deadline?: number, term?: CheckoutTerm): Promise<boolean>;
  createCheckout(operation: CheckoutOperation, creationStartedAtMs: number): Promise<CheckoutRecovery | { readonly status: "unavailable" }>;
  recoverCheckout(operation: CheckoutOperation, session: string): Promise<CheckoutRecovery>;
  recoverUnknownCheckout(operation: CheckoutOperation, startedAtMs: number): Promise<CheckoutRecovery>;
  trackCompletedPurchase(operation: CheckoutOperation, session: string): Promise<{ readonly status: "tracked" | "unavailable" }>;
}
export interface ManagedCheckoutProcessingDeps {
  readonly environment: CheckoutEnvironment;
  /** The fingerprint NEW operations are created with. */
  readonly configurationHash: string;
  /** Every fingerprint an existing operation may carry and still be processed: the current one and,
   * during the move to per-operation Prices, the legacy one computed from the same current values.
   * Defaults to [configurationHash]. */
  readonly acceptedConfigurationHashes?: readonly string[];
  readonly operations: PurchaseOperationStore;
  readonly billing: ManagedCheckoutBilling;
  readonly access?: ScopedReconcileAccess;
  readonly accessSchema?: 1 | 2;
  readonly subscriptions?: WebSubscriptions;
}

/** The provider binding of an operation, with the Price recorded on it (null when none was recorded). */
export function checkoutIdentity(operation: PurchaseOperation, price: CheckoutPrice | null | undefined = operation.price): CheckoutOperation {
  return { ...(operation.term && operation.term !== "lifetime" ? { term: operation.term } : {}), operationId: operation.operation_id, holderId: operation.holder, price: price ?? null };
}
export function acceptsConfiguration(deps: Pick<ManagedCheckoutProcessingDeps, "configurationHash" | "acceptedConfigurationHashes">, hash: string): boolean {
  return (deps.acceptedConfigurationHashes ?? [deps.configurationHash]).includes(hash);
}
function scoped(operation: PurchaseOperation, holder: string, deps: ManagedCheckoutProcessingDeps): boolean {
  return operation.holder === holder && operation.environment === deps.environment && acceptsConfiguration(deps, operation.configuration_hash);
}
const samePrice = (a: CheckoutPrice | null, b: CheckoutPrice | null) =>
  a === b || (!!a && !!b && a.priceId === b.priceId && a.amountMinor === b.amountMinor && a.currency === b.currency);
const statusResponse = (operation: PurchaseOperation, extra: Record<string,unknown> = {}) => jsonResponse(200, {
  operation_id: operation.operation_id, status: operation.status, ...extra,
});
const unavailable = () => jsonResponse(502,{ error: "checkout_unavailable" });

export async function confirmedStatus(fence: AccountFence, operation: PurchaseOperation): Promise<Response> {
  return await fence.confirm() ? statusResponse(operation) : unavailable();
}

/** Shared processing of a server-owned operation and canonical provider readback. Notification
 * handlers may reuse this only AFTER signature and exact existing holder/Session binding checks.
 * Receipt ACK and operation states never create access; only scoped reconciliation can do so. */
export async function processManagedCheckout(operation: PurchaseOperation, recovery: CheckoutRecovery | { readonly status: "unavailable" },
  deps: ManagedCheckoutProcessingDeps, fence: AccountFence): Promise<Response> {
  if (!scoped(operation,operation.holder,deps) || (deps.access && deps.access.signer.environment !== deps.environment)) return unavailable();
  const term = operation.term ?? "lifetime";
  const recurring = term !== "lifetime";
  if (recurring && deps.subscriptions?.environment !== deps.environment) return unavailable();
  let current = operation;
  // The recorded Price is immutable once set; ledger writes that do not return it keep this copy.
  let price = operation.price;
  const refresh = async () => {
    const stored = await deps.operations.read(current.operation_id,current.holder);
    if (!stored || (stored.term ?? "lifetime") !== term || !scoped(stored,current.holder,deps) || stored.stripe_session_id !== current.stripe_session_id ||
      stored.configuration_hash !== current.configuration_hash) throw new Error("checkout binding changed");
    if (stored.price !== undefined) {
      if (price !== undefined && !samePrice(price,stored.price)) throw new Error("checkout Price changed");
      price = stored.price;
    }
    current = stored;
  };
  const accessFence = narrowFence(fence, async () => {
    await refresh();
    return ["imported","access_observed"].includes(current.status) && current.paid_at !== null;
  });
  try {
    if (recovery.status === "unavailable") return unavailable();
    if (recovery.sessionId) {
      // Preserve known IDs even if readback timed out, before recording uncertainty.
      if (current.stripe_session_id !== null && current.stripe_session_id !== recovery.sessionId) return unavailable();
      if (!current.stripe_session_id) current = await deps.operations.bindSession(current.operation_id,current.holder,recovery.sessionId,current.configuration_hash);
    }
    if ((current.term ?? "lifetime") !== term) return unavailable();
    if (["refunded","closed_unpaid"].includes(current.status)) return await confirmedStatus(fence, current);
    if (recovery.status === "absent") {
      // Proven: no Session was ever created for this claim. Close it unpaid so the holder can buy
      // again. A ledger that cannot close (QA), a bound Session or a payment keeps it unresolved.
      if (!deps.operations.closeUnstarted || current.stripe_session_id !== null || current.paid_at !== null) {
        current = await deps.operations.recordStatus(current.operation_id,current.stripe_session_id,"recovery_required");
      } else current = await deps.operations.closeUnstarted(current.operation_id,current.holder,current.configuration_hash);
      return await confirmedStatus(fence, current);
    }
    if (recovery.status === "unknown") {
      current = await deps.operations.recordStatus(current.operation_id,current.stripe_session_id,"recovery_required");
      return await confirmedStatus(fence, current);
    }
    if (recovery.status === "created") {
      if (current.paid_at !== null) return unavailable();
      if (!await fence.grant()) return await confirmedStatus(fence, current);
      // Reuse the fixed claim RPC as the last atomic membership/configuration fence. The
      // one-way claim already exists, so this can never dispatch another provider POST.
      const reclaim = await deps.operations.claimCreation(current.operation_id,current.holder,current.configuration_hash);
      if ((reclaim.operation.term ?? "lifetime") !== term || !scoped(reclaim.operation,current.holder,deps) || reclaim.operation.stripe_session_id !== recovery.sessionId ||
        reclaim.operation.paid_at !== null || !["session_bound","recovery_required"].includes(reclaim.operation.status) || !fence.current()) return unavailable();
      // A verified open Session can resume an uncertain operation. Keep the ledger
      // unchanged and report the verified binding to clients that require session_bound.
      return statusResponse({ ...reclaim.operation, status: "session_bound" },{ checkout_url: recovery.checkoutUrl });
    }
    if (recovery.paymentState === "payment_pending") return await confirmedStatus(fence, current);
    if (recovery.paymentState === "expired_unpaid") {
      // SQL also fences paid_at: a paid/refunded operation cannot be reclassified as unpaid.
      if (current.paid_at !== null) return unavailable();
      current = await deps.operations.recordStatus(current.operation_id,current.stripe_session_id,"closed_unpaid");
      return await confirmedStatus(fence, current);
    }
    if (current.status === "refunded" || current.status === "closed_unpaid") return statusResponse(current);
    // Resume at the persisted stage; do not regress an imported/observed operation.
    if (!["imported","access_observed"].includes(current.status)) {
      if (["session_bound","recovery_required"].includes(current.status)) current = await deps.operations.recordStatus(current.operation_id,current.stripe_session_id,"paid_verified");
      if (current.status === "paid_verified") current = await deps.operations.recordStatus(current.operation_id,current.stripe_session_id,"import_pending");
      // A refund may have committed while admission or provider readback was pending.
      // Read the same immutable operation before importing and before positive reconciliation.
      await refresh();
      if (!["imported","access_observed"].includes(current.status)) {
        if (current.status !== "import_pending") return await confirmedStatus(fence, current);
        const tracked = recurring
          ? await deps.subscriptions!.syncCheckout(checkoutIdentity(current,price), current.stripe_session_id!)
          : (await deps.billing.trackCompletedPurchase(checkoutIdentity(current,price),current.stripe_session_id!)).status === "tracked";
        await refresh();
        if (["refunded","closed_unpaid"].includes(current.status)) return await confirmedStatus(fence, current);
        if (!tracked) {
          current = await deps.operations.recordStatus(current.operation_id,current.stripe_session_id,"recovery_required");
          return await confirmedStatus(fence, current);
        }
        if (!["imported","access_observed"].includes(current.status)) current = await deps.operations.recordStatus(current.operation_id,current.stripe_session_id,"imported");
      }
    }
    // Begin before the current provider lookup. Keep canonical negative processing reachable
    // after membership disablement; positive commits and confirmation remain SQL fenced.
    const token = await deps.access?.rights.begin(current.holder,deps.environment) ?? null;
    const response = await reconcileScopedAccess(current.holder,deps.access,token,{},accessFence,deps.accessSchema,recurring ? "subscription" : "lifetime");
    const result = await response.json();
    if (!recurring && result.access?.status === "verified" && deps.subscriptions?.environment === deps.environment) {
      await retryPendingSubscriptionCancellations(deps.subscriptions);
    }
    // This is ACCOUNT access observed after this import ACK, not an invented correlation
    // from a Stripe Session to a particular RevenueCat purchase/right identity.
    if (current.status !== "access_observed" && result.access?.status === "verified" && await accessFence.grant()) {
      current = await deps.operations.recordStatus(current.operation_id,current.stripe_session_id,"access_observed");
    }
    if (!await fence.confirm()) return unavailable();
    if (result.access?.proofs?.length) {
      if (!await accessFence.grant() || !token || !await deps.access?.rights.confirm(current.holder,deps.environment,token)) {
        return statusResponse(current,{ access: { status: "unavailable" } });
      }
    }
    if (!fence.current()) return unavailable();
    return statusResponse(current,{ access: result.access ?? { status: "unavailable" } });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "PT409") {
      return jsonResponse(409, { error: "already_entitled" });
    }
    // Retain an already dispatched or paid attempt. No replacement operation/POST follows.
    try { await refresh(); } catch { return unavailable(); }
    if (current.creation_started_at !== null && !["refunded","closed_unpaid"].includes(current.status)) {
      try { current = await deps.operations.recordStatus(current.operation_id,current.stripe_session_id,"recovery_required"); } catch { /* Durable existing binding remains. */ }
    }
    return await confirmedStatus(fence, current);
  }
}
