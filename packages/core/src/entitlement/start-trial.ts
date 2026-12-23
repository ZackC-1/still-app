import type { AnalyticsClient, AnalyticsObservation } from "../analytics/client.js";
import type { AnalyticsEventProps, AnalyticsWhere } from "../analytics/events.js";
import { backendRouteEnvironmentMatches, backendRoutes, type BackendRouteProfile } from "../sync/backend-route-profile.js";
import { isAccessUUID, type AccessTrust } from "./access-proof.js";
import { verifyAccountAccessResponse, type AccountAccessResult } from "./account-access-transport.js";

type TrialFailure = AnalyticsEventProps<"trial_start_failed">["reason"];
export type TrialOutcome = { status: "active" } | { status: "stale" } | { status: "failed"; reason: TrialFailure };
export interface TrialRequest {
  readonly accountId: string;
  readonly appleTransaction?: unknown;
  readonly measurement?: {
    readonly client: Pick<AnalyticsClient, "track" | "trackTrialStarted">;
    readonly where: AnalyticsWhere;
    /** Captured when Try free was tapped, before any sign-in or provider work. */
    readonly observation: AnalyticsObservation | null;
  };
}
type Session = { readonly userId: string; readonly sessionId: string };
type TrialSurface = "chrome_desktop" | "firefox_desktop" | "apple_mobile_host" | "apple_macos_host";
type TrialBody = { access_schema: 2; surface: TrialSurface; build: string; apple_transaction?: unknown };
export type VerifiedTrial = Extract<AccountAccessResult, { offer?: unknown }> & { status: "verified" };
export interface TrialStarterDeps {
  readonly trust: AccessTrust;
  readonly routeProfile: BackendRouteProfile;
  readonly surface: TrialSurface;
  readonly build: string;
  /** Bump synchronously on auth changes, including a same-subject re-login. */
  readonly epoch: () => number;
  readonly readSession: () => Promise<(Session & { accessToken: string }) | null>;
  readonly invoke: (name: string, options: { body: TrialBody; headers: { Authorization: string }; signal: AbortSignal }) =>
    Promise<{ data: unknown; error: unknown }>;
  readonly install: (session: Session, result: VerifiedTrial, current: () => boolean) =>
    Promise<"committed" | "stale" | "unavailable">;
}

async function failureReason(error: unknown): Promise<TrialFailure> {
  const response = (error as { context?: unknown } | null)?.context;
  if (!(response instanceof Response)) return "network";
  if (response.status === 429) return "rate_limited";
  if (response.status === 401) return "confirmed_account_required";
  if (response.status === 403 || response.status === 409) {
    const value: unknown = await response.json().catch(() => null);
    const reason = (value as { error?: unknown } | null)?.error;
    if (response.status === 403 && reason === "confirmed_account_required") return reason;
    if (response.status === 409 && (reason === "already_used" || reason === "not_eligible")) return reason;
  }
  return "not_available";
}

/** Only the trusted host owns the route, build, session and writer. The UI sees just an outcome.
 * Concurrent taps share the original request and observation. Never retry a timed-out grant. */
export function createTrialStarter(deps: TrialStarterDeps): (request: TrialRequest) => Promise<TrialOutcome> {
  let pending: { accountId: string; epoch: number; promise: Promise<TrialOutcome> } | undefined;
  async function run({ accountId, appleTransaction, measurement }: TrialRequest, epoch: number): Promise<TrialOutcome> {
    const current = () => deps.epoch() === epoch;
    const stale = { status: "stale" } as const;
    const fail = (reason: TrialFailure): TrialOutcome => {
      if (!current()) return stale;
      if (measurement?.observation && deps.trust.environment === "production") {
        void measurement.client.track("trial_start_failed", { reason }, { observation: measurement.observation }).catch(() => {});
      }
      return { status: "failed", reason };
    };
    const { routeProfile, trust, surface, build } = deps;
    if (!backendRouteEnvironmentMatches(routeProfile, trust.environment) || !isAccessUUID(accountId) ||
        !["chrome_desktop", "firefox_desktop", "apple_mobile_host", "apple_macos_host"].includes(surface) ||
        !/^[a-z0-9][a-z0-9._-]{0,95}$/.test(build) ||
        (appleTransaction !== undefined && surface !== "apple_mobile_host" && surface !== "apple_macos_host")) {
      return fail("not_available");
    }
    const session = await deps.readSession();
    if (!current() || !session || session.userId !== accountId || !isAccessUUID(session.sessionId) || !session.accessToken) return stale;
    const { data, error } = await deps.invoke(backendRoutes(routeProfile).startTrial, {
      body: { access_schema: 2, surface, build, ...(appleTransaction === undefined ? {} : { apple_transaction: appleTransaction }) },
      headers: { Authorization: `Bearer ${session.accessToken}` }, signal: AbortSignal.timeout(25_000),
    }).catch(() => ({ data: null, error: new Error("Trial request unavailable") }));
    if (!current()) return stale;
    const after = await deps.readSession();
    if (!current() || after?.userId !== accountId || after.sessionId !== session.sessionId || after.accessToken !== session.accessToken) return stale;
    if (error) return fail(await failureReason(error));
    const started = (data as { started?: unknown } | null)?.started;
    const result = await verifyAccountAccessResponse(data, accountId, trust);
    if (!current()) return stale;
    if (typeof started !== "boolean" || result.status !== "verified" || result.offer?.trial !== "running" ||
        result.offer.subscription !== null || result.proofs.length !== 1 || result.proofs[0]?.claims.kind !== "trial_account") {
      return fail("not_available");
    }
    // Measure the verified server grant even if the local disk write fails. A reread cannot
    // count it again, and storage failure is not a second failed grant.
    if (started && trust.environment === "production" && measurement?.observation) {
      void measurement.client.trackTrialStarted(data, measurement.where, measurement.observation).catch(() => {});
    }
    const installed = await deps.install({ userId: accountId, sessionId: session.sessionId }, { ...result, status: "verified" }, current);
    if (!current() || installed === "stale") return stale;
    return installed === "committed" ? { status: "active" } : { status: "failed", reason: "not_available" };
  }
  return request => {
    const epoch = deps.epoch();
    if (pending?.epoch === epoch && pending.accountId === request.accountId) return pending.promise;
    const promise = run(request, epoch).catch((): TrialOutcome => deps.epoch() === epoch
      ? { status: "failed", reason: "not_available" } : { status: "stale" })
      .finally(() => { if (pending?.promise === promise) pending = undefined; });
    pending = { accountId: request.accountId, epoch, promise };
    return promise;
  };
}
