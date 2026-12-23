import { MAX_PRICE_AMOUNT_MINOR } from "./web-plan-prices.ts";
import { withAuthenticatedUser, accountFence, type AuthDeps, type ConfirmedAccountPort } from "./auth.ts";
import { scheduleCancellationRetry } from "./web-subscriptions.ts";
import { isUuid } from "./types.ts";
import { jsonResponse } from "./store.ts";
import { enforceRateLimit, type RateLimiter } from "./rate-limit.ts";
import type { CheckoutEnvironment, CheckoutAdmission, PurchaseOperation, PurchaseOperationStore } from "./purchase-operation-store.ts";
import type { CheckoutRecovery, CheckoutTerm } from "./managed-checkout.ts";
import { acceptsConfiguration, checkoutIdentity as identity, confirmedStatus, processManagedCheckout, type ManagedCheckoutProcessingDeps } from "./managed-checkout-processor.ts";
import { reconcileScopedAccess } from "../reconcile-entitlement/handler.ts";
import { createStepTimer, timedPort, type StepTimer } from "./checkout-timing.ts";

export interface ManagedCheckoutRequestDeps extends AuthDeps, Omit<ManagedCheckoutProcessingDeps, "operations"> {
  readonly accounts: ConfirmedAccountPort;
  readonly limiter: RateLimiter;
  readonly operationStore: (admission?: CheckoutAdmission, analytics?: { originProof: string; projectKeySha256: string }) => PurchaseOperationStore;
  readonly canGrant: (holder: string) => Promise<boolean>;
  readonly admissionError: "qa_membership_required" | "sales_unavailable";
}
export const CHECKOUT_RATE = { maxPerUser: 5, maxPerIp: 20, windowSeconds: 60 };
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }

export async function checkoutJson(req: Request): Promise<unknown> {
  const reader = req.body?.getReader();
  if (!reader) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const chunks: Uint8Array[] = []; let size = 0;
  const deadline = new Promise<{ done: true; value: undefined }>(resolve => { timer = setTimeout(() => {
    expired = true; void reader.cancel().catch(() => {}); resolve({ done: true, value: undefined });
  }, 2000); });
  try {
    while (true) {
      const chunk = await Promise.race([reader.read(),deadline]);
      if (expired) return null;
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 4096) { void reader.cancel().catch(() => {}); return null; }
      chunks.push(chunk.value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk,offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder("utf-8",{ fatal: true }).decode(bytes));
  } catch { return null; }
  finally { clearTimeout(timer); reader.releaseLock(); }
}

export async function parseCheckoutRequest(req: Request, complete: boolean, environment: CheckoutEnvironment): Promise<{ schema: 1 | 2; term?: CheckoutTerm; displayedAmount?: number; operation?: string; admission?: CheckoutAdmission; analytics?: { originProof: string; projectKeySha256: string } } | null> {
  const value = await checkoutJson(req);
  if (!object(value) || (value.access_schema !== 1 && value.access_schema !== 2) || (Object.hasOwn(value,"term") && (value.access_schema !== 2 ||
      (value.term !== "monthly" && value.term !== "yearly" && value.term !== "lifetime"))) ||
    (Object.hasOwn(value,"displayed_amount_minor") && (complete || value.term === undefined ||
      typeof value.displayed_amount_minor !== "number" || !Number.isSafeInteger(value.displayed_amount_minor) ||
      value.displayed_amount_minor <= 0 || value.displayed_amount_minor > MAX_PRICE_AMOUNT_MINOR)) ||
    Object.keys(value).some(key => key !== "term" && key !== "displayed_amount_minor" && !(environment === "production" ? ["access_schema","operation_id","surface","build","analytics"] : ["access_schema","operation_id"]).includes(key)) ||
    (complete && !Object.hasOwn(value,"operation_id")) ||
    (Object.hasOwn(value,"operation_id") && (typeof value.operation_id !== "string" || !isUuid(value.operation_id)))) return null;
  let admission: CheckoutAdmission | undefined;
  if (environment === "production") {
    if ((value.surface !== "chrome_desktop" && value.surface !== "firefox_desktop") ||
      typeof value.build !== "string" || !/^[a-z0-9][a-z0-9._-]{0,95}$/.test(value.build)) return null;
    admission = { surface: value.surface, build: value.build };
  }
  // An invalid optional analytics value is ignored, never a reason to refuse payment.
  const a = value.analytics;
  const analytics = environment === "production" && !complete && object(a) &&
    Object.keys(a).sort().join(",") === "originProof,projectKeySha256" &&
    typeof a.originProof === "string" && /^[0-9a-f]{64}$/.test(a.originProof) &&
    typeof a.projectKeySha256 === "string" && /^[0-9a-f]{64}$/.test(a.projectKeySha256)
    ? { originProof: a.originProof, projectKeySha256: a.projectKeySha256 } : undefined;
  return { schema: value.access_schema, ...(typeof value.displayed_amount_minor === "number" ? { displayedAmount: value.displayed_amount_minor } : {}), ...(value.term !== undefined ? { term: value.term as CheckoutTerm } : {}), ...(analytics ? { analytics } : {}), ...(admission ? { admission } : {}), ...(typeof value.operation_id === "string" ? { operation: value.operation_id.toLowerCase() } : {}) };
}
function scoped(operation: PurchaseOperation, holder: string, deps: ManagedCheckoutProcessingDeps): boolean {
  return operation.holder === holder && operation.environment === deps.environment && acceptsConfiguration(deps, operation.configuration_hash);
}
const unavailable = () => jsonResponse(502,{ error: "checkout_unavailable" });

// Fixed step names for the create-web-checkout timing line (checkout-timing.ts).
const OPERATION_STEPS = { prepare: "db.prepare", read: "db.read", claimCreation: "db.claim", bindSession: "db.bind", recordStatus: "db.status" } as const;
const BILLING_STEPS = { verifyMerchant: "provider.merchant", verifyActivePrice: "provider.price", createCheckout: "provider.create", recoverCheckout: "provider.recover", recoverUnknownCheckout: "provider.discover", trackCompletedPurchase: "provider.import" } as const;
const RIGHTS_STEPS = { begin: "access.begin", commit: "access.commit", confirm: "access.confirm", removals: "access.removals" } as const;

function timedRuntime(runtime: ManagedCheckoutRequestDeps, timer: StepTimer): ManagedCheckoutRequestDeps {
  const access = runtime.access && { ...runtime.access,
    rights: timedPort(timer, runtime.access.rights, RIGHTS_STEPS),
    provider: timedPort(timer, runtime.access.provider, { getRights: "access.rights_lookup" }),
    ...(runtime.access.apple ? { apple: timedPort(timer, runtime.access.apple, { refresh: "access.apple_refresh" }) } : {}) };
  return { ...runtime,
    accounts: timedPort(timer, runtime.accounts, { confirmed: "auth.confirm" }),
    limiter: timedPort(timer, runtime.limiter, { consume: "db.rate_limit" }),
    operationStore: (admission, analytics) => timedPort(timer, runtime.operationStore(admission, analytics), OPERATION_STEPS),
    billing: timedPort(timer, runtime.billing, BILLING_STEPS),
    canGrant: holder => timer.time("sales_gate", () => runtime.canGrant(holder)),
    ...(access ? { access } : {}) };
}

// Whether this function instance has served any request yet, a warm-up OPTIONS included.
const thisInstance = { served: false };

export async function handleManagedCheckout(req: Request, runtime: ManagedCheckoutRequestDeps, complete: boolean,
  instance: { served: boolean } = thisInstance): Promise<Response> {
  const firstRequest = !instance.served;
  instance.served = true;
  // The completion route is unchanged; create-web-checkout logs one timing line per request.
  if (complete || req.method !== "POST") return checkout(req, runtime, complete);
  const timer = createStepTimer(firstRequest);
  let status = 500;
  try {
    const response = await checkout(req, timedRuntime(runtime, timer), complete, timer);
    status = response.status;
    return response;
  } finally { console.log(JSON.stringify(timer.summary(status))); }
}

function checkout(req: Request, runtime: ManagedCheckoutRequestDeps, complete: boolean, timer?: StepTimer): Promise<Response> {
  const gateStarted = timer?.now();
  const step = <T>(name: string, run: () => Promise<T>) => timer ? timer.time(name, run) : run();
  return withAuthenticatedUser(req,runtime,async holder => {
    // The shared gate's token verification (a key fetch on a cold instance) is its own step.
    if (timer && gateStarted !== undefined) timer.record("auth.jwt", gateStarted);
    const limited = await enforceRateLimit(runtime.limiter,"checkout",holder,req,CHECKOUT_RATE);
    if (limited) return limited;
    const input = await parseCheckoutRequest(req,complete,runtime.environment);
    if (!input) return jsonResponse(400,{ error: "invalid_checkout_request" });
    const deps = { ...runtime,accessSchema: input.schema,operations: runtime.operationStore(input.admission,input.analytics) };
    const bearer = req.headers.get("Authorization")!.slice(7);
    // A failed live confirmation makes every later reused check fail. A later live confirmation
    // asks again, and the latest result wins.
    const fence = accountFence(deps, { token: bearer, holder }, () => runtime.canGrant(holder));
    // A NEW checkout confirms the account live six times: here at the start; inside the
    // existing-purchase check, before it records what it observed and again before it confirms that
    // observation (so an already_entitled refusal rests on a live confirmation); before the one-way
    // creation claim, which is never released (a claim left without a payment session would leave the
    // account's one open checkout unrecoverable); immediately before the payment session is created;
    // and after it is created, before its address is returned (in processManagedCheckout). Only the
    // two checks before preparing the operation and before starting the existing-purchase check reuse
    // the confirmation this same request made a moment earlier; nothing is shared across requests.
    // The sales gate itself still runs every time.
    if (!await fence.confirm()) return jsonResponse(403,{ error: "confirmed_account_required" });
    try {
      // An amount from the page may only veto a changed price. It never selects one.
      if (input.displayedAmount !== undefined) {
        const selected = input.term === "monthly" || input.term === "yearly"
          ? deps.billing.priceForTerm?.(input.term) : deps.billing.activePrice;
        if (selected?.currency !== "usd" || selected.amountMinor !== input.displayedAmount ||
            !deps.billing.verifyActivePrice) return unavailable();
      }
      // Production records the immutable Price at claim. QA RPCs return unpriced receipts,
      // so their open Session must prove the subtotal before any checkout URL is released.
      const matchesDisplay = (row: PurchaseOperation) => input.displayedAmount === undefined ||
        (deps.environment === "sandbox" && row.price === undefined) ||
        (row.price?.currency === "usd" && row.price.amountMinor === input.displayedAmount);
      let operation = input.operation ? await deps.operations.read(input.operation,holder) : null;
      if (input.operation && !operation) return jsonResponse(404,{ error: "checkout_operation_not_found" });
      if (!operation) {
        if (complete || !await fence.grantReusing()) return jsonResponse(403,{ error: runtime.admissionError });
        operation = await deps.operations.prepare(crypto.randomUUID(),holder,deps.configurationHash,deps.acceptedConfigurationHashes ?? [deps.configurationHash],input.term ?? "lifetime");
      }
      if (!scoped(operation,holder,deps)) return unavailable();
      const term = operation.term ?? "lifetime";
      const recurring = term !== "lifetime";
      if ((recurring && input.schema !== 2) || (input.term !== undefined && input.term !== term) ||
        (!complete && (input.term ?? "lifetime") !== term)) return jsonResponse(400,{ error: "invalid_checkout_request" });
      if (recurring && (!deps.access || deps.subscriptions?.environment !== deps.environment)) return unavailable();
      if (["refunded","closed_unpaid"].includes(operation.status)) return await confirmedStatus(fence, operation);
      if ((operation.stripe_session_id || operation.creation_started_at) && !matchesDisplay(operation)) return unavailable();
      let recovery: CheckoutRecovery | { readonly status: "unavailable" };
      if (operation.stripe_session_id) recovery = await deps.billing.recoverCheckout(identity(operation),operation.stripe_session_id);
      else if (operation.creation_started_at) recovery = await deps.billing.recoverUnknownCheckout(identity(operation),Date.parse(operation.creation_started_at));
      else {
        if (complete || !await fence.grantReusing()) return await confirmedStatus(fence, operation);
        // The active Price as Stripe reports it must match configuration BEFORE the one-way claim
        // records it: a wrong amount must refuse the checkout, never spend the claim (managed-checkout.ts).
        const price = recurring ? deps.billing.priceForTerm?.(term) : deps.billing.activePrice;
        if (recurring && (!price || !deps.billing.verifyActivePrice)) return unavailable();
        const priceMatches = () => deps.billing.verifyActivePrice ? deps.billing.verifyActivePrice(undefined, term).catch(() => false) : Promise.resolve(true);
        // Refuse a known current account purchase before a NEW payment handoff. An unknown
        // first-customer RC lookup cannot prove absence and supplies no grant, but is not a
        // blanket first-purchase prohibition. The one-open operation still fences retries.
        if (deps.access) {
          const observation = await deps.access.rights.begin(holder,deps.environment);
          // Live checks: the observation is committed and an already_entitled answer given only on a
          // confirmation made inside this check. Its lookups run together, so it is timed as one step.
          const access = deps.access;
          // Start only reads of our merchant identity and active Price alongside the access lookup.
          // createCheckout still enforces its own existing merchant check and TTL.
          const [existing, merchant, priced] = await step("access.check", () => Promise.all([
            reconcileScopedAccess(holder,access,observation,{}, fence,input.schema,"lifetime").then(response => response.json()),
            deps.billing.verifyMerchant?.().catch(() => false) ?? true,
            priceMatches(),
          ]));
          if ((existing.access?.status === "verified" && existing.access.proofs?.length) || (recurring && existing.access?.offer?.subscription)) return jsonResponse(409,{ error: "already_entitled", operation_id: operation.operation_id });
          if (recurring && (existing.access?.status !== "none" || existing.access.offer?.subscription !== null)) return unavailable();
          if (!merchant || !priced) return unavailable();
        } else if (!await priceMatches()) return unavailable();
        // Live confirmation before the one-way claim. The check above ends with a database write after
        // its last confirmation, so this one cannot reuse it.
        if (!await fence.grant()) return await confirmedStatus(fence, operation);
        // The claim records the active Price on the operation in the same transaction that wins it, so
        // the Session, its recovery and its fulfilment all check against that Price, even after a switch.
        const claim = await deps.operations.claimCreation(operation.operation_id,holder,operation.configuration_hash,price);
        if ((claim.operation.term ?? "lifetime") !== term || claim.operation.configuration_hash !== operation.configuration_hash) return unavailable();
        operation = claim.operation;
        if (!scoped(operation,holder,deps) || !matchesDisplay(operation)) return unavailable();
        if (claim.claimed) {
          // Live confirmation immediately before the payment session is created.
          if (!await fence.grant()) return await confirmedStatus(fence, operation);
          recovery = await deps.billing.createCheckout(identity(operation),Date.parse(operation.creation_started_at!));
        } else if (operation.stripe_session_id) recovery = await deps.billing.recoverCheckout(identity(operation),operation.stripe_session_id);
        else recovery = await deps.billing.recoverUnknownCheckout(identity(operation),Date.parse(operation.creation_started_at!));
      }
      if (input.displayedAmount !== undefined && recovery.status === "created" &&
        recovery.subtotalMinor !== input.displayedAmount) return unavailable();
      return processManagedCheckout(operation,recovery,deps,fence,scheduleCancellationRetry);
    } catch (error) {
      if (object(error) && error.code === "PT409") return jsonResponse(409, { error: "already_entitled" });
      return unavailable();
    }
  });
}
