import type { SupabaseClient } from "@supabase/supabase-js";
import type { AppAnalytics } from "@still/core/analytics";
import { isAccessUUID, type AccessTrust } from "@still/core/entitlement";
import { createSupabaseTrialStarter, type TrialOutcome } from "@still/core/sync";
import { backendRoutes, type BackendRouteProfile } from "@still/core/sync/backend-route-profile";
import { openNativeDestination, type NativeBridge } from "@still/core/native";
import type { BenefitAccessSnapshot } from "@still/shared-types";
import type { ApplePlanActions } from "@still/core/ui/v3/apple-pro-host";

/** Failure or delay in optional attribution must never strand a functional trial. */
async function optional<T>(read: () => Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read(), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 300); })]);
  } catch { return null; }
  finally { clearTimeout(timer); }
}

/** Functional access uses the verified Supabase session, independently of usage sharing. */
export function createApplePlanActions(deps: {
  client: SupabaseClient;
  bridge: Pick<NativeBridge, "proBuild" | "purchaseTrial" | "manageWebSubscription" | "manageSubscriptionsAfterPurchase">;
  analytics: Pick<AppAnalytics, "observeTrial" | "assignedVariant">;
  trust: AccessTrust;
  routeProfile: BackendRouteProfile;
  epoch(): number;
  refresh(afterGrant?: boolean): Promise<BenefitAccessSnapshot>;
}): ApplePlanActions {
  const { client, bridge, analytics, trust, routeProfile, epoch } = deps;
  const stale = { status: "stale" } as const;
  const starts = new Map<string, { boundary: number; result: Promise<TrialOutcome> }>();
  async function sessionFor(account: string) {
    const held = await client.auth.getSession();
    const session = held.data.session;
    if (held.error || !session || session.user.id !== account) return null;
    const verified = await client.auth.getClaims(session.access_token);
    const id = verified.data?.claims.session_id;
    if (verified.error || verified.data?.claims.sub !== account || !isAccessUUID(id)) return null;
    const after = await client.auth.getSession();
    if (after.error || after.data.session?.access_token !== session.access_token) return null;
    return { id, token: session.access_token };
  }

  return {
    prepare(mode = "signed-in") {
      // A restored OTP carries the requested action only. Never infer previous consent.
      const capture = mode !== "resumed" && trust.environment === "production" && analytics.observeTrial
        ? optional(() => analytics.observeTrial!(mode === "signed-out")) : Promise.resolve(null);
      async function run(accountId: string, boundary: number): Promise<TrialOutcome> {
        const current = () => boundary === epoch();
        const [build, session] = await Promise.all([bridge.proBuild(), sessionFor(accountId)]);
        if (!current() || !session) return stale;
        const access = build ? await deps.refresh().catch(() => null) : null;
        if (!current()) return stale;
        const bind = await capture;
        const observation = bind ? await optional(() => bind(accountId)) : null;
        if (!current()) return stale;
        const fail = (reason: "already_used" | "not_eligible" | "not_available") => {
          if (observation) void observation.client.track("trial_start_failed", { reason }, {
            observation: observation.observation,
          }).catch(() => {});
          return { status: "failed", reason } as const;
        };
        if (!build || !access) return fail("not_available");
        if (access.offer?.trial === "used") return fail("already_used");
        if (access.term === "lifetime" || (access.term === "subscription" && (access.endsAt ?? 0) > Date.now()))
          return fail("not_eligible");
        if (access.offer?.trial === "running" && access.term === "trial" && (access.endsAt ?? 0) > Date.now())
          return access.accountHoldsProFor === accountId ? { status: "active" } : fail("not_available");
        if (access.offer?.trial !== "never" || access.offer.subscription !== null) return fail("not_available");
        if ((await sessionFor(accountId))?.id !== session.id || !current()) return stale;
        const transaction = access.offer.apple_backup_trial_enabled
          ? await bridge.purchaseTrial(accountId, session.id).catch(() => null) : undefined;
        if (!current() || transaction === "cancelled") return stale;
        if (transaction !== undefined && ((await sessionFor(accountId))?.id !== session.id || !current())) return stale;
        if (transaction === null) return fail("not_available");
        const start = createSupabaseTrialStarter({
          client, trust, routeProfile, epoch, ...build,
          async install(held, _result, valid) {
            if (!current() || !valid() || held.sessionId !== session.id || held.userId !== accountId) return "stale";
            const snapshot = await deps.refresh(true);
            if (!current() || !valid() || (await sessionFor(accountId))?.id !== session.id || !current()) return "stale";
            return snapshot.term === "trial" && (snapshot.endsAt ?? 0) > Date.now() &&
              snapshot.offer?.trial === "running" && snapshot.accountHoldsProFor === accountId ? "committed" : "unavailable";
          },
        });
        return start({ accountId, ...(transaction ? { appleTransaction: transaction } : {}),
          ...(observation ? { measurement: { ...observation, where: "app" } } : {}) });
      }
      return accountId => {
        // Share the whole operation, including the optional StoreKit sheet. The first
        // interaction owns measurement. Replays and later sign-ins cannot replace it.
        const boundary = epoch();
        const pending = starts.get(accountId);
        if (pending?.boundary === boundary) return pending.result;
        const result: Promise<TrialOutcome> = run(accountId, boundary).finally(() => {
          if (starts.get(accountId)?.result === result) starts.delete(accountId);
        });
        starts.set(accountId, { boundary, result });
        return result;
      };
    },
    async manage(store, account, reason) {
      if (store === "apple") return reason === "lifetime_purchase"
        ? bridge.manageSubscriptionsAfterPurchase() : openNativeDestination("manageSubscriptions");
      if (!account) return false;
      const boundary = epoch();
      const session = await sessionFor(account);
      if (!session || boundary !== epoch()) return false;
      const result = await client.functions.invoke(backendRoutes(routeProfile).manageWebSubscription, {
        body: {}, headers: { Authorization: `Bearer ${session.token}` }, signal: AbortSignal.timeout(25_000),
      });
      if (result.error || typeof result.data?.url !== "string" || boundary !== epoch()) return false;
      if ((await sessionFor(account))?.token !== session.token || boundary !== epoch()) return false;
      return bridge.manageWebSubscription(result.data.url);
    },
    assign: () => analytics.assignedVariant?.("E2") ?? Promise.resolve({ variant: "control", exposed: async () => {} }),
  };
}
