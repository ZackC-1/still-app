import { PAID_ACCESS_WINDOW_MS } from "@still/shared-types";
import { type AccountFence, accountFence, type AuthDeps, type ConfirmedAccountPort, pairedFence, refusingFence, withAuthenticatedUser } from "./auth.ts";
import { isUuid } from "./types.ts";
import { clientIp, limiterAddress, tooManyRequests, type RateLimiter } from "./rate-limit.ts";
import { jsonResponse, optionsResponse } from "./store.ts";
import { acceptsAppleProduct, isAppleSubscription } from "./apple-products.ts";
import { isAppleEvidence, sameAppleRight, sandboxHint, type AppleAccessVerifier, type AppleEvidence } from "./apple-access.ts";
import type { AppleAccessStore, AppleAccessLink } from "./apple-access-store.ts";
import type { AccessSigner } from "./access-issuer.ts";
import { hasErrorCode } from "./coded-error.ts";

export interface AppleFulfillmentDeps extends AuthDeps {
  readonly limiter: RateLimiter;
  readonly retryPendingCancellations?: () => Promise<void>;
  readonly accounts?: ConfirmedAccountPort;
  readonly access?: { readonly verifier: AppleAccessVerifier; readonly store: AppleAccessStore; readonly signer: AccessSigner };
  /** Separately composed production review store. Never available to account linking. */
  readonly reviewAccess?: AppleFulfillmentDeps["access"];
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const safe = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const unavailable = () => jsonResponse(200, { status: "unavailable" });
const invalid = () => jsonResponse(400, { error: "invalid_apple_access_request" });

/** Bound actual bytes, including chunked bodies. Never log receipts or authority tokens. */
async function readBody(req: Request): Promise<unknown> {
  const reader = req.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = []; let length = 0;
  let bodyTimer: ReturnType<typeof setTimeout> | undefined; let timedOut = false;
  const stalled = new Promise<{ readonly done: true; readonly value: undefined }>(resolve => {
    bodyTimer = setTimeout(() => { timedOut = true; void reader.cancel().catch(() => {}); resolve({ done: true, value: undefined }); }, 2_000);
  });
  try {
    for (;;) {
      const chunk = await Promise.race([reader.read(), stalled]); if (chunk.done) break;
      length += chunk.value.length;
      if (length > 36_000) { void reader.cancel().catch(() => {}); return null; }
      chunks.push(chunk.value);
    }
    if (timedOut) return null;
    const bytes = new Uint8Array(length); let at = 0;
    for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch { return null; } finally { clearTimeout(bodyTimer); reader.releaseLock(); }
}
async function deadline<T>(action: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([action, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 35_000); })]); }
  finally { clearTimeout(timer); }
}
async function limited(req: Request, deps: AppleFulfillmentDeps, holder?: string): Promise<Response | null> {
  const ip = clientIp(req);
  // This accountless expensive route cannot silently waive the limit on an unknown peer.
  if (!ip) return unavailable();
  const wait = await deps.limiter.consume(`apple-access:ip:${limiterAddress(ip)}`, 30, 60);
  if (wait > 0) return tooManyRequests(wait);
  if (holder) {
    const userWait = await deps.limiter.consume(`apple-access:user:${holder}`, 10, 60);
    if (userWait > 0) return tooManyRequests(userWait);
  }
  return null;
}
async function fulfill(evidence: AppleEvidence, deps: AppleFulfillmentDeps, link: AppleAccessLink | undefined, fence: AccountFence, review = false, schema: 1 | 2 = 1): Promise<Response> {
  const access = review ? deps.reviewAccess : deps.access;
  if (!access || !access.signer.signAppleBinding || !acceptsAppleProduct(evidence.productId, schema, "device")) return unavailable();
  if (review && (link || access.signer.environment !== "production")) return unavailable();
  const tx = await deadline(access.verifier.authenticate(evidence));
  if (!tx || tx.productId !== evidence.productId || tx.bundleId !== evidence.bundleId ||
    tx.environment !== (review ? "sandbox" : access.signer.environment)) return unavailable();
  if (link && tx.localOnly) return unavailable();
  const token = await access.store.begin(tx);
  const current = await deadline(access.verifier.refresh(tx));
  if (!current || !sameAppleRight(tx, current) || (link && current.localOnly)) return unavailable();
  // Canonical negative evidence removes access even when a link can no longer be authorized.
  // It must never carry the failed link intent or produce either proof.
  if (!current.active) {
    await access.store.commit(current, token);
    return unavailable();
  }
  // Token expiry, bans/deletion and account confirmation are rechecked after provider latency.
  if (!await fence.confirm() || !fence.current()) return unavailable();
  const result = await access.store.commit(current, token, link);
  if (result.status === "owned_elsewhere" || result.status === "stale") return jsonResponse(200, { status: result.status });
  if (!("right" in result)) return unavailable();
  const right = result.right;
  if (right.holder !== (link?.holder ?? right.right) || result.issuer_time !== right.verified_at ||
    (link && result.status === "verified") || (!link && result.status !== "verified")) return unavailable();
  const period = current.subscription;
  const productId = current.productId;
  if (productId === "still_pro_trial_30d" || (period && (schema !== 2 || period.expiresAt <= right.verified_at))) return unavailable();
  const facts = isAppleSubscription(productId) && period
    ? { term: "subscription", provider_source: "apple", provider_product: productId, expires_at: period.expiresAt,
        auto_renew: period.autoRenew, billing_retry: period.billingRetry } as const
    : productId === "still_pro_v3" && !period ? { term: "lifetime", provider_source: "apple", provider_product: productId,
        expires_at: null, auto_renew: null, billing_retry: null } as const : null;
  if (!facts || ("term" in right && right.term !== facts.term)) return unavailable();
  if (link && result.status === "linked" && facts.term === "lifetime" && deps.retryPendingCancellations) {
    // The committed queue survives a failed or slow attempt. Recheck account authority before returning proofs.
    try { await deadline(deps.retryPendingCancellations()); } catch { /* Retried by webhooks. */ }
  }
  const local = { ...right, holder: right.right };
  const localProof = schema === 2 ? await access.signer.signV2?.({ ...local, ...facts }, "apple_local")
    : await access.signer.sign(local, "paid_apple_local");
  if (!localProof) return unavailable();
  const nativeBinding = await access.signer.signAppleBinding({
    ...(review ? { schema: 2 as const, transactionEnvironment: "sandbox" as const } : { schema: 1 as const }),
    environment: access.signer.environment,
    appBundleId: current.bundleId, productId, originalTransactionId: current.originalTransactionId,
    right: right.right, ownershipRevision: right.revision, verifiedAt: right.verified_at,
    expiresAt: Math.min(right.verified_at + PAID_ACCESS_WINDOW_MS, period?.expiresAt ?? Infinity) });
  const accountProof = link ? schema === 2 ? await access.signer.signV2?.({ ...right, ...facts }) : await access.signer.sign(right) : null;
  if (link && !accountProof) return unavailable();
  // Signing is async: live account authority may disappear before the final SQL fence.
  if (!await fence.confirm() || !await access.store.confirm(current, token, right) || !fence.current()) return jsonResponse(200, { status: "stale" });
  if (link) return jsonResponse(200, { ...(schema === 2 ? { schema } : {}), status: result.status, ownershipRevision: right.revision,
    issuerTime: result.issuer_time, localProof, accountProof, nativeBinding });
  return jsonResponse(200, { schema, status: "verified", proofs: [localProof],
    issuerTime: result.issuer_time, localRight: right.right, nativeBinding });
}

export async function handleVerifyAppleAccess(req: Request, deps: AppleFulfillmentDeps): Promise<Response> {
  if (req.method === "OPTIONS") return optionsResponse();
  if (req.method !== "POST") return jsonResponse(405, { error: "method_not_allowed" });
  try {
    const limit = await limited(req, deps); if (limit) return limit;
    const body = await readBody(req);
    if (!object(body) || Object.keys(body).filter(k => k !== "access_schema").sort().join(",") !== "schema,transaction" ||
      (body.access_schema !== undefined && body.access_schema !== 1 && body.access_schema !== 2) ||
      body.schema !== 1 || !isAppleEvidence(body.transaction)) return invalid();
    // Untrusted hint selects one verifier, never grants authority. That verifier must authenticate
    // Apple's signature, bundle/product, environment and canonical current transaction in full.
    // No fallback after failed verification, and the account-link route never uses this selection.
    const review = deps.access?.signer.environment === "production" && sandboxHint(body.transaction);
    return await fulfill(body.transaction, deps, undefined, refusingFence, review, body.access_schema);
  } catch { return unavailable(); }
}

/** Deliberate first association. Free sign-in never calls this route. Transfer additionally
 * requires fresh project-authenticated source authority; client owner strings prove nothing. */
export function handleLinkAppleAccess(req: Request, deps: AppleFulfillmentDeps): Promise<Response> {
  return withAuthenticatedUser(req, deps, async holder => {
    try { return await linkAppleAccess(req, deps, holder); }
    catch (error) {
      // QA stores refuse an account without enabled QA membership (for example one deleted and
      // signed up again, which has a new id). That is a structured answer, not an outage. At the
      // limiter and the link commit the refusal rolls back in SQL before any write; at the later
      // confirm (membership removed mid-request) the commit is already saved and no proof is
      // returned, the same fail-closed outcome. No production store raises this code.
      if (hasErrorCode(error, "qa_subject_unavailable")) return unavailable();
      throw error;
    }
  });
}

async function linkAppleAccess(req: Request, deps: AppleFulfillmentDeps, holder: string): Promise<Response> {
  const limit = await limited(req, deps, holder); if (limit) return limit;
  const body = await readBody(req);
  const keys = object(body) ? Object.keys(body).filter(k => k !== "access_schema").sort().join(",") : "";
  const first = "evidence,expectedOwnershipRevision,intendedAccountId,operationId";
  const transfer = "evidence,expectedOwnershipRevision,intendedAccountId,operationId,sourceAccountId,sourceAuthority";
  if (!object(body) || (body.access_schema !== undefined && body.access_schema !== 1 && body.access_schema !== 2) ||
    (keys !== first && keys !== transfer) || body.intendedAccountId !== holder ||
    (typeof body.operationId !== "string" || !isUuid(body.operationId)) || !safe(body.expectedOwnershipRevision) || body.expectedOwnershipRevision >= Number.MAX_SAFE_INTEGER ||
    !isAppleEvidence(body.evidence)) return invalid();
  const bearer = req.headers.get("Authorization")!.slice(7);
  const holderFence = accountFence(deps, { token: bearer, holder });
  if (!await holderFence.confirm()) return jsonResponse(403, { error: "confirmed_account_required" });
  const link: AppleAccessLink = { holder, operation: body.operationId, expectedRevision: body.expectedOwnershipRevision };
  if (keys === transfer) {
    if ((typeof body.sourceAccountId !== "string" || !isUuid(body.sourceAccountId)) || body.sourceAccountId === holder || typeof body.sourceAuthority !== "string" ||
      body.sourceAuthority.length > 8_000) {
      return jsonResponse(403, { error: "source_authority_required" });
    }
    const source = body.sourceAccountId, sourceToken = body.sourceAuthority;
    const sourceFence = accountFence(deps, { token: sourceToken, holder: source });
    if (!await sourceFence.confirm()) return jsonResponse(403, { error: "source_authority_required" });
    return await fulfill(body.evidence, deps, { ...link, sourceHolder: source }, pairedFence(holderFence, sourceFence), false, body.access_schema);
  }
  return await fulfill(body.evidence, deps, link, holderFence, false, body.access_schema);
}

/** Live project Auth read: bans/deletion/anonymous or unconfirmed accounts cannot link rights. */
export class HttpConfirmedAppleAccounts implements ConfirmedAccountPort {
  constructor(private readonly supabaseUrl: string, private readonly publicApiKey: string) {}
  async confirmed(token: string, holder: string): Promise<boolean> {
    if (!this.publicApiKey || !/^https?:\/\//.test(this.supabaseUrl)) return false;
    try {
      const response = await fetch(`${this.supabaseUrl}/auth/v1/user`, {
        headers: { apikey: this.publicApiKey, Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(8_000), redirect: "error",
      });
      if (!response.ok) return false;
      const user: unknown = await response.json();
      return object(user) && user.id === holder && user.is_anonymous !== true &&
        typeof user.email_confirmed_at === "string" && Number.isFinite(Date.parse(user.email_confirmed_at));
    } catch { return false; }
  }
}
