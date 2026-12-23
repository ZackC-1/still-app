import { scheduleCancellationRetry, type WebSubscriptions } from "./web-subscriptions.ts";
import { hexToBytes } from "@noble/hashes/utils.js";
import { jsonResponse } from "./store.ts";
import { refusingFence } from "./auth.ts";
import { acceptsConfiguration, checkoutIdentity, processManagedCheckout, type ManagedCheckoutProcessingDeps } from "./managed-checkout-processor.ts";
import type { ManagedCheckout, ChargeRefund } from "./managed-checkout.ts";
import type { CheckoutEnvironment, PurchaseOperation } from "./purchase-operation-store.ts";

const MAX_BYTES = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TYPES = new Set(["checkout.session.completed", "checkout.session.expired", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed"]);
export interface ManagedStripeWebhookDeps {
  readonly secret: string;
  readonly checkout: ManagedCheckoutProcessingDeps;
  readonly refunds: Pick<ManagedCheckout, "readChargeRefund">;
  readonly ownership: Pick<ManagedCheckout, "readSessionOwnership">;
}
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
const reply = (status: number) => jsonResponse(status, status === 200 ? { received: true } : { error: status === 400 ? "invalid_webhook" : "webhook_unavailable" });
/** The Stripe account is shared with another product whose events reach this endpoint too. A signed
 * event that is provably not Still's is acknowledged so Stripe never retries or disables the endpoint.
 * Only the event id and type are logged: no customer, Session or Charge data. */
function ignored(event: { readonly id: string; readonly type: string }): Response {
  console.info("stripe webhook ignored another product's event", { event: event.id, type: event.type });
  return reply(200);
}
export const validManagedWebhookSecret = (secret: string) => /^whsec_[A-Za-z0-9]{1,240}$/.test(secret);

async function rawBody(req: Request): Promise<Uint8Array | null> {
  const length = req.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES)) { void req.body?.cancel().catch(() => {}); return null; }
  const reader = req.body?.getReader();
  if (!reader) return null;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const deadline = new Promise<{ done: true; value: undefined }>(resolve => { timer = setTimeout(() => {
    expired = true; void reader.cancel().catch(() => {}); resolve({ done: true, value: undefined });
  }, 2000); });
  try {
    while (true) {
      const chunk = await Promise.race([reader.read(), deadline]);
      if (expired) return null;
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_BYTES) { void reader.cancel().catch(() => {}); return null; }
      chunks.push(chunk.value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  } catch { return null; }
  finally { clearTimeout(timer); reader.releaseLock(); }
}
async function verifiedSignature(raw: Uint8Array, header: string | null, secret: string): Promise<boolean> {
  if (!header || header.length > 2048 || !validManagedWebhookSecret(secret)) return false;
  const fields = header.split(",");
  if (fields.length > 12) return false;
  const timestamps: string[] = [], signatures: Uint8Array[] = [];
  for (const field of fields) {
    const match = /^\s*([A-Za-z0-9]+)=([A-Za-z0-9]+)\s*$/.exec(field);
    if (!match) return false;
    if (match[1] === "t") timestamps.push(match[2]!);
    if (match[1] === "v1") {
      if (!/^[a-f0-9]{64}$/.test(match[2]!) || signatures.length === 5) return false;
      signatures.push(hexToBytes(match[2]!));
    }
  }
  if (timestamps.length !== 1 || !/^[1-9][0-9]{0,12}$/.test(timestamps[0]!) || !signatures.length) return false;
  const timestamp = Number(timestamps[0]);
  if (!Number.isSafeInteger(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 300) return false;
  const prefix = new TextEncoder().encode(`${timestamps[0]}.`);
  const signed = new Uint8Array(prefix.length + raw.length); signed.set(prefix); signed.set(raw, prefix.length);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  let valid = false;
  for (const signature of signatures) valid = await crypto.subtle.verify("HMAC", key, new Uint8Array(signature), signed) || valid;
  return valid;
}
function scoped(operation: PurchaseOperation | null, operationId: string, holder: string, checkout: ManagedCheckoutProcessingDeps, session: string, environment: CheckoutEnvironment): operation is PurchaseOperation {
  return !!operation && operation.operation_id === operationId && operation.holder === holder && operation.environment === environment &&
    acceptsConfiguration(checkout, operation.configuration_hash) && operation.creation_started_at !== null &&
    Number.isFinite(Date.parse(operation.creation_started_at)) && (operation.stripe_session_id === null || operation.stripe_session_id === session);
}
/**
 * Account deletion keeps the checkout operation with its account id cleared and has already
 * deactivated the account's rights (migration 0022), so a later canonical full refund only needs
 * the payment record marked refunded: no account is recreated, observed or granted anything. The
 * write is keyed by the exact operation and bound Session Stripe reported fully refunded. An
 * unknown or unbound operation is refused and retried, as before. If a transient read failure sends
 * a live account's operation here, the (true) refunded status is kept, the acknowledgement is
 * refused, and Stripe's retry completes the ordinary scoped path below.
 */
async function deletedAccountRefund(canonical: Extract<ChargeRefund, { operationId: string }>, checkout: ManagedStripeWebhookDeps["checkout"]): Promise<Response> {
  const settled = await checkout.operations.recordDeletedAccountRefund(canonical.operationId, canonical.sessionId);
  if (!acceptsConfiguration(checkout, settled.configuration_hash) || settled.creation_started_at === null ||
    Math.abs(Date.parse(settled.creation_started_at) - canonical.createdAtMs) > 300_000) return reply(502);
  return reply(200);
}
async function refund(event: { readonly id: string; readonly type: string }, chargeId: string, deps: ManagedStripeWebhookDeps): Promise<Response> {
  const canonical: ChargeRefund = await deps.refunds.readChargeRefund(chargeId);
  if (canonical.status === "subscription") {
    const subscriptions = deps.checkout.subscriptions;
    if (subscriptions?.environment !== deps.checkout.environment) return reply(502);
    await subscriptions.refresh(canonical.subscriptionId);
    return reply(200);
  }
  if (canonical.status === "foreign") return ignored(event);
  if (canonical.status === "unknown") return reply(502);
  if (canonical.status !== "full_refund") return reply(200);
  const checkout = deps.checkout;
  // A deleted account's scoped read fails (no Auth row, no membership) or finds nothing.
  let operation = await checkout.operations.read(canonical.operationId, canonical.holderId).catch(() => null);
  if (!operation) return await deletedAccountRefund(canonical, checkout);
  if (!scoped(operation, canonical.operationId, canonical.holderId, checkout, canonical.sessionId,checkout.environment) ||
    Math.abs(Date.parse(operation.creation_started_at!) - canonical.createdAtMs) > 300_000 || operation.status === "closed_unpaid") return reply(502);
  // The refunded Session must carry the Price recorded on its operation (when one was recorded).
  if (operation.price && (operation.price.priceId !== canonical.priceId || operation.price.amountMinor !== canonical.amountMinor)) return reply(502);
  if (!operation.stripe_session_id) operation = await checkout.operations.bindSession(operation.operation_id, operation.holder, canonical.sessionId, operation.configuration_hash);
  // Persist terminal state before receipt import can resume. Duplicates still retry RC negatives.
  if (operation.status !== "refunded") operation = await checkout.operations.recordStatus(operation.operation_id, canonical.sessionId, "refunded");
  const access = checkout.access;
  if (!access || access.signer.environment !== checkout.environment) return reply(502);
  // Start before provider latency; this invalidates earlier delayed positive observations.
  const token = await access.rights.begin(operation.holder, checkout.environment);
  const observation = await access.provider.getRights(operation.holder, checkout.environment);
  // A customer RevenueCat has not created yet cannot show the refund; retry until it can.
  if (observation.status !== "verified" || observation.customerMissing) return reply(502);
  const negatives = observation.rights.filter(right => right.state === "revoked");
  // Never invent a Session/RC purchase relation, revoke by absence or create an unknown right.
  // SQL accepts known negative keys only, including a disabled/banned former provider holder.
  const committed = await access.rights.commit(operation.holder, checkout.environment, token, negatives);
  // Retry only while a right that could be THIS purchase may still be active. A web purchase grants
  // still_pro_v3 (Apple Pro is not listed here), so an owned still_pro_v3 purchase or a ledger
  // conflict holds the retry. Legacy still_sync and linked Apple rights are independent and must not:
  // once RevenueCat shows a refunded Pro purchase and the ledger committed it, other active ledger
  // rows are unrelated. Without that refund on record, any active ledger row may still be this one.
  const pro = observation.rights.filter(right => right.product === "still_pro_v3");
  const refundObserved = pro.some(right => right.state === "revoked");
  if (committed.status !== "committed" || observation.complete === false ||
    pro.some(right => right.state !== "revoked") || (!refundObserved && committed.rights.length)) return reply(502);
  return reply(200);
}

/** Dedicated endpoint: signature is the authority. No JWT, shared webhook token, cross-environment fallback,
 * account proof or checkout URL crosses this boundary. Snapshot payment state is never trusted. */
export async function handleManagedStripeWebhook(req: Request, deps: ManagedStripeWebhookDeps | null): Promise<Response> {
  if (req.method !== "POST") return jsonResponse(405, { error: "method_not_allowed" });
  if (!deps || !validManagedWebhookSecret(deps.secret)) return reply(503);
  let retryQueue: WebSubscriptions | undefined;
  try {
    const live = deps.checkout.environment === "production";
    const sessionPattern = live ? /^cs_live_[A-Za-z0-9]{1,200}$/ : /^cs_test_[A-Za-z0-9]{1,200}$/;
    const raw = await rawBody(req);
    if (!raw || !await verifiedSignature(raw, req.headers.get("Stripe-Signature"), deps.secret)) return reply(400);
    const event: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    if (!object(event) || event.object !== "event" || typeof event.id !== "string" || !/^evt_[A-Za-z0-9]{1,200}$/.test(event.id) ||
      event.livemode !== live || typeof event.type !== "string" || event.type.length > 160 || !object(event.data) || !object(event.data.object)) return reply(400);
    const hint = event.data.object;
    const subscriptions = deps.checkout.subscriptions;
    if (subscriptions && subscriptions.environment !== deps.checkout.environment) return reply(502);
    retryQueue = subscriptions;
    if (event.type.startsWith("customer.subscription.") || event.type.startsWith("invoice.")) {
      if (hint.livemode !== live) return reply(400);
      let sub: unknown;
      if (event.type.startsWith("customer.subscription.")) {
        if (hint.object !== "subscription") return reply(400);
        sub = hint.id;
      } else {
        if (hint.object !== "invoice" || typeof hint.id !== "string" || !/^in_[A-Za-z0-9]{1,200}$/.test(hint.id)) return reply(400);
        const details = object(hint.parent) ? hint.parent.subscription_details : null;
        sub = object(details) ? details.subscription : hint.subscription;
        if (sub == null) return reply(200);
      }
      if (typeof sub !== "string" || !/^sub_[A-Za-z0-9]{1,200}$/.test(sub)) return reply(400);
      if (!subscriptions) return reply(502);
      await subscriptions.refresh(sub);
      return reply(200);
    }
    if (event.type === "charge.refunded") {
      if (hint.object !== "charge" || hint.livemode !== live || typeof hint.id !== "string" || !/^ch_[A-Za-z0-9]{1,200}$/.test(hint.id)) return reply(400);
      return await refund({ id: event.id, type: event.type }, hint.id, deps);
    }
    if (!TYPES.has(event.type)) return reply(200);
    if (hint.object !== "checkout.session" || hint.livemode !== live || typeof hint.id !== "string" || !sessionPattern.test(hint.id)) return reply(400);
    // Ownership before any ledger read: Still's Price or product on the Session's canonical line items.
    const owner = await deps.ownership.readSessionOwnership(hint.id);
    if (owner === "foreign") return ignored({ id: event.id, type: event.type });
    if (owner !== "still") return reply(502);
    const operationId = object(hint.metadata) ? hint.metadata.operation_id : null, holder = hint.client_reference_id;
    if (typeof operationId !== "string" || !UUID.test(operationId) || typeof holder !== "string" || !UUID.test(holder)) {
      // Still's Price without Still's binding: a Still bug or a hand-made Session. Never drop it silently.
      console.error("stripe webhook received a Still-priced Session without its operation binding", { event: event.id, type: event.type });
      return reply(502);
    }
    const checkout = deps.checkout;
    const operation = await checkout.operations.read(operationId, holder).catch(() => null);
    if (!operation && subscriptions &&
      (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded")) {
      const queued = await subscriptions.cancelDetachedCheckout(operationId, holder, hint.id, hash => acceptsConfiguration(checkout, hash));
      return reply(queued ? 200 : 502);
    }
    if (!scoped(operation, operationId, holder, checkout, hint.id,checkout.environment)) return reply(502);
    if (operation.status === "closed_unpaid" && operation.stripe_session_id === null) {
      // Closed because Stripe proved no Session existed for this claim. A Still-owned Session naming it
      // means that proof was wrong: never acknowledge it, so Stripe keeps retrying and an operator sees it.
      console.error("stripe webhook received a Session for a checkout closed as never started", { event: event.id, type: event.type });
      return reply(502);
    }
    if (operation.status === "refunded" || operation.status === "closed_unpaid") return reply(200);
    // Verified against the Price recorded on this operation, not the currently active Price.
    const identity = checkoutIdentity(operation);
    const recovery = operation.stripe_session_id ? await checkout.billing.recoverCheckout(identity, operation.stripe_session_id) :
      await checkout.billing.recoverUnknownCheckout(identity, Date.parse(operation.creation_started_at!));
    // Unknown outcomes keep their existing claim; hint IDs cannot bind unverified provider rows.
    if (recovery.sessionId !== hint.id) return reply(502);
    const response = await processManagedCheckout(operation, recovery, checkout, refusingFence);
    if (!response.ok) return reply(502);
    const result = await response.json();
    return reply(result.status === "recovery_required" || recovery.status === "unknown" ? 502 : 200);
  } catch { return reply(502); }
  finally {
    if (retryQueue) scheduleCancellationRetry(retryQueue);
  }
}
