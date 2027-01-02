import type { WebSubscriptionRefresher } from "../_shared/web-subscriptions.ts";
import { accountRightsSnapshot, proofDeadline, signedAccountRights } from "../_shared/account-rights.ts";
import { type AccountFence, type AuthDeps, tokenOnlyFence, withAuthenticatedUser } from "../_shared/auth.ts";
import { enforceRateLimit, type RateLimiter, type RateLimitPolicy } from "../_shared/rate-limit.ts";
import { type RevenueCatClient, stillProActive } from "../_shared/revenuecat.ts";
import { type EntitlementStore, jsonResponse } from "../_shared/store.ts";
import { isAccountAccessRemovals, type AccessRightStore, type AccessSigner } from "../_shared/access-issuer.ts";
import type { AppleAccountAccessRefresher } from "../_shared/apple-account-access.ts";
import type { RevenueCatAccessClient } from "../_shared/revenuecat-access.ts";

// Reconcile (verify_jwt=true). The subject UUID is taken ONLY from the verified JWT (auth.uid()),
// NEVER the request body — so a user can reconcile only their own entitlement (KTD5 IDOR defense,
// enforced by the shared withAuthenticatedUser gate). Triggered on every sign-in/restore (all
// hosts) so a dropped webhook self-heals. Each accepted request triggers a RevenueCat subscriber
// lookup, so requests are rate-limited per user and per IP first.

/** Reconcile fires on every sign-in/restore across a user's devices; allow bursts, stop hammering. */
export const RECONCILE_RATE_LIMIT: RateLimitPolicy = { maxPerUser: 10, maxPerIp: 60, windowSeconds: 60 };

export interface ReconcileDeps extends AuthDeps {
  readonly store: EntitlementStore;
  readonly rc: RevenueCatClient;
  readonly limiter: RateLimiter;
  readonly access?: ScopedReconcileAccess;
}

export function handleReconcile(req: Request, deps: ReconcileDeps): Promise<Response> {
  return withAuthenticatedUser(req, deps, async (userId) => {
    const limited = await enforceRateLimit(deps.limiter, "reconcile", userId, req, RECONCILE_RATE_LIMIT);
    if (limited) return limited;
    const request = await accessRequest(req);
    if (request === "invalid") return jsonResponse(400, { error: "invalid_access_request" });
    // Begin before canonical lookup, so a later request/refund/transfer wins delayed completions.
    const access = request === "legacy" ? undefined : deps.access;
    let token: string | null = null;
    if (access) {
      try { token = await access.rights.begin(userId, access.signer.environment); }
      catch { /* Free sync and legacy reconciliation do not depend on scoped storage readiness. */ }
    }
    // The subject is the verified token's sub. Any user_id in the request body is ignored.
    const subscriber = await deps.rc.getSubscriber(userId).catch(error => {
      if (request !== 2) throw error;
      return undefined;
    });
    // A provider outage cannot erase the legacy projection or suppress a server-owned trial.
    if (subscriber === undefined) return reconcileScopedAccess(userId, access, token, {}, tokenOnlyFence, 2);
    const active = stillProActive(subscriber);
    await deps.store.setEntitlement(userId, active, "reconcile", subscriber?.original_app_user_id ?? null);

    if (request === "legacy") return jsonResponse(200, { still_sync: active });
    return reconcileScopedAccess(userId, access, token, { still_sync: active }, tokenOnlyFence, request);
  });
}

/** Completed legacy bodies remain ignored. Incomplete/errored input never falls through. */
export async function accessRequest(req: Request): Promise<"legacy" | 1 | 2 | "invalid"> {
  const reader = req.body?.getReader();
  if (!reader) return "legacy";
  const chunks: Uint8Array[] = [];
  let bytes = 0, timedOut = false;
  let bodyTimer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<{ done: true; value: undefined }>(resolve => {
    bodyTimer = setTimeout(() => { timedOut = true; void reader.cancel().catch(() => {}); resolve({ done: true, value: undefined }); }, 2_000);
  });
  try {
    while (true) {
      const chunk = await Promise.race([reader.read(), stalled]);
      if (timedOut) return "invalid";
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 4096) { void reader.cancel().catch(() => {}); return "invalid"; }
      chunks.push(chunk.value);
    }
    const complete = new Uint8Array(bytes); let offset = 0;
    for (const chunk of chunks) { complete.set(chunk, offset); offset += chunk.byteLength; }
    const text = new TextDecoder().decode(complete);
    let body: unknown;
    try { body = JSON.parse(text); } catch { return "legacy"; }
    if (!body || typeof body !== "object" || Array.isArray(body) || !Object.hasOwn(body, "access_schema")) return "legacy";
    const schema = (body as { access_schema: unknown }).access_schema;
    return (schema === 1 || schema === 2) && Object.keys(body).length === 1 ? schema : "invalid";
  } catch { return "invalid"; }
  finally { clearTimeout(bodyTimer); reader.releaseLock(); }
}

export interface ScopedReconcileAccess {
  readonly signer: AccessSigner;
  readonly rights: AccessRightStore;
  readonly provider: RevenueCatAccessClient;
  readonly apple?: AppleAccountAccessRefresher;
  readonly web?: WebSubscriptionRefresher;
  readonly trialEnabled?: boolean;
  readonly appleBackupTrialEnabled?: boolean;
}

/** Shared current-right engine. QA callers supply no legacy store/subscriber and add live gates. */
export async function reconcileScopedAccess(userId: string, access: ScopedReconcileAccess | undefined,
  token: string | null, response: { readonly still_sync?: boolean }, fence: AccountFence, schema: 1 | 2 = 1,
  checkoutTerm?: "lifetime" | "subscription"): Promise<Response> {
  const authorized = async () => { try { return await fence.confirm() && fence.current(); } catch { return false; } };
  const unavailable = async () => {
    if (!await authorized()) return jsonResponse(200, { ...response, access: { status: "unavailable" } });
    // A failed/stale positive lookup cannot suppress a separately committed refund.
    // This read changes no clock/row and requires this account/environment's current token.
    if (access?.rights.removals && token) {
      try {
        const removals = await access.rights.removals(userId, access.signer.environment, token);
        if (isAccountAccessRemovals(removals, userId, access.signer.environment) && await authorized()) {
          return jsonResponse(200, { ...response, access: { status: "unavailable", environment: access.signer.environment,
            proofs: [], revocations: removals.revocations, issuer_time: removals.issuer_time } });
        }
      } catch { /* No authenticated removal receipt: keep prior rights. */ }
    }
    return jsonResponse(200, { ...response, access: { status: "unavailable" } });
  };
  if (!access || !token) return unavailable();
  try {
    // Sources settle independently. A thrown lookup must not return before a
    // different linked transaction has persisted its cryptographically verified refund.
    const refreshWeb = async () => {
      if (schema !== 2 || checkoutTerm || !access.web) return true;
      if (access.web.environment !== access.signer.environment || !await fence.grantReusing()) return false;
      await access.web.refreshForHolder(userId);
      return true;
    };
    const [provider, apple, webReady] = await Promise.all([
      access.provider.getRights(userId, access.signer.environment).catch(() => ({ status: "unavailable" as const })),
      access.apple ? access.apple.refresh(userId, access.signer.environment).catch(() => ({ ready: false, rights: [] })) : Promise.resolve(true),
      refreshWeb().catch(() => false),
    ]);
    // An RC refresh cannot renew Apple rows. Only the canonical Apple API can advance that clock.
    const appleReady = typeof apple === "boolean" ? apple : apple.ready;
    const freshApple = typeof apple === "boolean" ? [] : apple.rights;
    if (schema === 1 && !appleReady && !freshApple.length && provider.status !== "verified") return unavailable();
    let granting = true;
    try { granting = await fence.grant(); } catch { granting = false; }
    const observations = provider.status === "verified" ? provider.rights.filter(right => granting || right.state === "revoked") : [];
    const result = await access.rights.commit(userId, access.signer.environment, token, observations);
    if (result.status === "stale") return unavailable();
    // Validate store scope even though only the narrow RPC is expected to produce it.
    if (result.rights.some(right => right.holder !== userId)) return unavailable();
    // Sign only independently current rows. RC failure/404 must not block an explicit Apple
    // association or reissue unrelated historical RC rows with their old/expired deadline.
    if (!granting) return unavailable();
    if (schema === 2) {
      const environment = access.signer.environment;
      const read = access.rights.readAccountRights?.bind(access.rights);
      if (!read) return unavailable();
      const snapshot = accountRightsSnapshot(await read(userId, environment), userId, environment);
      const { proofs, offer } = await signedAccountRights(snapshot, access.signer, {
        trialEnabled: access.trialEnabled === true, appleBackupTrialEnabled: access.appleBackupTrialEnabled === true, checkoutTerm,
      });
      // A provider outage cannot establish absence. An expired offline window cannot renew itself.
      if (!proofs.length && (snapshot.rights.some(r => !checkoutTerm || r.term === checkoutTerm) || result.rights.length || !appleReady || !webReady ||
          provider.status !== "verified" || provider.complete === false)) return unavailable();
      if (!await authorized() || !await access.rights.confirm(userId, environment, token)) return unavailable();
      // The schema-1 observation fence only covers lifetime rows. Re-read dated rows after signing
      // to reject account deletion, expiry, transfer and superseding renewal/refund observations.
      const final = accountRightsSnapshot(await read(userId, environment), userId, environment);
      if (final.issuer_time < snapshot.issuer_time || final.trial !== snapshot.trial ||
          JSON.stringify(final.rights) !== JSON.stringify(snapshot.rights) ||
          snapshot.rights.some(r => proofDeadline(r) > snapshot.issuer_time && proofDeadline(r) <= final.issuer_time) ||
          !fence.current()) return unavailable();
      return jsonResponse(200, { ...response, access: { schema, status: result.status === "conflict" ? "conflict" :
        proofs.length ? "verified" : "none", environment, proofs, revocations: result.revocations, issuer_time: final.issuer_time, offer } });
    }
    const current = [...(provider.status === "verified" ? result.observed_rights ?? [] : []), ...freshApple].filter(right =>
      (!("term" in right) || right.term === "lifetime") && right.holder === userId && result.rights.some(stored => stored.right === right.right && stored.holder === userId &&
        stored.revision === right.revision && stored.verified_at === right.verified_at));
    const rightIds = new Set<string>();
    const signable = current.filter(right => { if (rightIds.has(right.right)) return false; rightIds.add(right.right); return true; });
    // Confirmed removals still reach the cache when another provider observation is unknown.
    // This variant NEVER grants, establishes verified-none, or removes unobserved rights.
    if (!signable.length && (!appleReady || provider.status !== "verified" || provider.complete === false || result.rights.length > 0)) {
      if (!isAccountAccessRemovals({ holder: userId, environment: access.signer.environment, revocations: result.revocations,
        issuer_time: result.issuer_time }, userId, access.signer.environment) ||
        !await authorized() || !await access.rights.confirm(userId, access.signer.environment, token) || !fence.current()) return unavailable();
      return jsonResponse(200, { ...response, access: { status: "unavailable", environment: access.signer.environment,
        proofs: [], revocations: result.revocations, issuer_time: result.issuer_time } });
    }
    const proofs = await Promise.all(signable.map(right => access.signer.sign(right)));
    if (!await authorized() || !await access.rights.confirm(userId, access.signer.environment, token) || !fence.current()) return unavailable();
    return jsonResponse(200, { ...response, access: {
      status: result.status === "conflict" ? "conflict" : proofs.length ? "verified" : "none",
      environment: access.signer.environment, proofs, revocations: result.revocations, issuer_time: result.issuer_time,
    } });
  } catch { return unavailable(); }
}
