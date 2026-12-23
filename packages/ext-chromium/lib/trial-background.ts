import type { SupabaseClient } from "@supabase/supabase-js";
import { samePermission, type AnalyticsClient, type AnalyticsObservation, type AnalyticsWhere } from "@still/core/analytics";
import { isAccessUUID } from "@still/core/entitlement";
import { backendRouteEnvironmentMatches, backendRoutes, createSupabaseTrialStarter, type TrialOutcome, type TrialStarterDeps } from "@still/core/sync";
import { isExtensionPageSender, type SessionMessageListener, type SessionMessageSender } from "./session-messages.js";
import { TRIAL_MESSAGE, type ManagementOutcome, type ManagementReason, type OfferRequest } from "./trial-start.js";

type BrowserAnalytics = Pick<AnalyticsClient, "captureObservation" | "track" | "accountConfirmed" |
  "accountInForce" | "lettingGoOfNobody" | "isCurrent">;
type OfferAnalytics = BrowserAnalytics & Pick<AnalyticsClient, "trackTrialStarted" | "assignedVariant">;

interface BrowserTrialDeps extends Pick<TrialStarterDeps, "epoch" | "trust" | "routeProfile" | "build" | "install"> {
  readonly client: SupabaseClient;
  readonly surface: Promise<string | null>;
  // A trial can still start when the host has no offer analytics.
  readonly analytics: BrowserAnalytics | OfferAnalytics;
  readonly waitForStartupAccount: () => Promise<void>;
  readonly purchaseAllowed: () => Promise<boolean>;
  readonly open: (url: string) => Promise<{ id?: number }>;
  readonly close: (id: number) => Promise<void>;
}

function request(value: unknown): value is OfferRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const m = value as Record<string, unknown>;
  if (m.kind !== TRIAL_MESSAGE) return false;
  const keys = Object.keys(m).sort().join(",");
  if (m.action === "prepareTrial") return keys === "action,kind";
  if (m.action === "assign" || m.action === "expose") {
    if (m.experiment !== "E1" && m.experiment !== "E2") return false;
    return m.action === "assign" ? keys === "action,experiment,kind"
      : keys === "action,experiment,kind,ticket" && isAccessUUID(m.ticket);
  }
  if (!isAccessUUID(m.accountId)) return false;
  if (m.action === "startTrial") return keys === "accountId,action,kind";
  return m.action === "manage" && keys === "accountId,action,kind,reason" &&
    (m.reason === "manage" || m.reason === "lifetime_purchase" || m.reason === "account_deletion" || m.reason === "multiple_subscriptions");
}

function source(sender: SessionMessageSender, id: string, origin: string) {
  const tab = sender.tab as { id?: number; incognito?: boolean } | undefined;
  const { frameId: frame, documentId } = sender as { frameId?: number; documentId?: string };
  if (!isExtensionPageSender(sender, id, origin) || sender.incognito || tab?.incognito || (frame !== undefined && frame !== 0)) return;
  const page = sender.url!.slice(origin.length).split(/[?#]/)[0];
  if (page !== "popup.html" && page !== "options.html" && page !== "first-run.html") return;
  return { page, key: `${page}:${tab?.id ?? ""}:${documentId ?? ""}`, where: page === "popup.html" ? "popup" as const : "options" as const };
}

// A stalled storage or permission read must never leave Try free waiting indefinitely.
async function bounded<T>(read: () => Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 1_000); }),
    ]);
  } catch { return null; } finally { clearTimeout(timer); }
}

type TrialTap = { observation: AnalyticsObservation; signedOut: boolean };

function observeTap(analytics: BrowserTrialDeps["analytics"]) {
  return bounded(async (): Promise<TrialTap | null> => {
    if (!analytics.accountConfirmed) return null;
    const [observation, signedOut] = await Promise.all([analytics.captureObservation(), analytics.lettingGoOfNobody()]);
    if (!observation) return null;
    return analytics.accountConfirmed && analytics.isCurrent(observation.stamp) ? { observation, signedOut } : null;
  });
}

// A signed-out tap authorizes no reattribution. Observe the new grant under the confirmed
// subject only after one sign-in, with uninterrupted permission from that same tap.
async function grantObservation(analytics: BrowserTrialDeps["analytics"], account: string, tap: TrialTap | null) {
  if (!tap || await analytics.accountInForce() !== account) return null;
  const original = tap.observation;
  if (!tap.signedOut) return analytics.accountConfirmed && analytics.isCurrent(original.stamp) ? original : null;
  const fresh = await analytics.captureObservation();
  if (!fresh || !samePermission(original.permission, fresh.permission)) return null;
  const before = original.stamp, after = fresh.stamp;
  // holdForAccount fences once, confirmation continues the hold. A further fence
  // (opt-out, sign-out, deletion or account switch) makes this interaction ineligible.
  const held = after.generation === before.generation + 1;
  const confirmed = after.generation === before.generation + 2;
  if (before.holds === undefined || after.holds !== before.holds + 1 ||
      after.epoch !== before.epoch + 1 || (!held && !confirmed)) return null;
  // A held observation can become reportable only under that exact account's
  // confirmation. Access never waits for analytics identity issuance.
  return analytics.isCurrent(after) ? fresh : null;
}

async function manage(deps: BrowserTrialDeps, accountId: string, reason: ManagementReason,
  where: AnalyticsWhere, current: () => boolean): Promise<ManagementOutcome> {
  const { client, analytics } = deps;
  const observation = bounded(() => analytics.captureObservation());
  if (!(await deps.purchaseAllowed())) return "permission";
  const before = await client.auth.getSession();
  const session = before.data.session;
  if (!current() || before.error || !session || session.user.id !== accountId || !session.access_token) return "stale";
  const token = session.access_token;
  const verified = await client.auth.getClaims(token);
  if (verified.error || verified.data?.claims.sub !== accountId || !isAccessUUID(verified.data.claims.session_id)) return "stale";
  async function sameSession() {
    const live = await client.auth.getSession();
    return current() && !live.error && live.data.session?.user.id === accountId &&
      live.data.session.access_token === token;
  }
  if (!(await sameSession())) return "stale";
  const { data, error } = await client.functions.invoke(backendRoutes(deps.routeProfile).manageWebSubscription, {
    body: {}, headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(25_000),
  });
  if (error || typeof data?.url !== "string" || !/^https:\/\/billing\.stripe\.com\/p\/session\/[a-zA-Z0-9_-]{1,2048}$/.test(data.url)) return "unavailable";
  if (!(await sameSession())) return "stale";
  if (!(await deps.purchaseAllowed())) return "permission";
  if (!current()) return "stale";
  const tab = await deps.open(data.url);
  if (!current()) {
    if (tab.id !== undefined) await deps.close(tab.id).catch(() => {});
    return "stale";
  }
  if (deps.routeProfile === "production") void observation.then(original => {
    if (original && current()) return analytics.track("manage_subscriptions_opened", { reason, where }, { observation: original });
  }).catch(() => {});
  return "opened";
}

/** Dedicated paid-build listener. Capture consent synchronously with the tap. No analytics
 * permission, token or portal URL is sent to a page or persisted across worker restarts. */
export function createBrowserTrialRouter(deps: BrowserTrialDeps, runtimeId: string, origin: string): SessionMessageListener {
  const taps = new Map<string, { expires: number; tap: Promise<TrialTap | null> }>();
  const starts = new Map<string, { epoch: number; account: string; result: Promise<TrialOutcome> }>();
  const assignments = new Map<string, { ticket: string; exposed(): Promise<void>; expires: number }>();
  const starter = deps.surface.then(surface => {
    if ((surface !== "chrome_desktop" && surface !== "firefox_desktop") ||
        !backendRouteEnvironmentMatches(deps.routeProfile, deps.trust.environment)) return null;
    return createSupabaseTrialStarter({ client: deps.client, surface, trust: deps.trust, routeProfile: deps.routeProfile,
      epoch: deps.epoch, build: deps.build, install: deps.install });
  }).catch(() => null);
  async function handle(message: OfferRequest, page: NonNullable<ReturnType<typeof source>>) {
    const epoch = deps.epoch();
    const current = () => epoch === deps.epoch();
    const now = Date.now();
    for (const [key, entry] of taps) if (entry.expires <= now) taps.delete(key);
    for (const [key, entry] of assignments) if (entry.expires <= now) assignments.delete(key);
    if (message.action === "assign" || message.action === "expose") {
      if (deps.routeProfile !== "production" || page.page !== (message.experiment === "E1" ? "first-run.html" : "options.html")) return false;
      if (message.action === "expose") {
        const prior = assignments.get(page.key);
        if (prior?.ticket !== message.ticket) return false;
        assignments.delete(page.key);
        await prior.exposed();
        return true;
      }
      if (!await starter || !current() || !("assignedVariant" in deps.analytics)) return false;
      // The welcome tab can open before a newly started worker confirms who is signed in.
      // Bound only the offer wait. Never assign after a switch or an unresolved identity.
      if (!deps.analytics.accountConfirmed) {
        await bounded(deps.waitForStartupAccount);
        if (!current() || !deps.analytics.accountConfirmed) return false;
      }
      const result = await deps.analytics.assignedVariant(message.experiment);
      if (!current()) return false;
      const ticket = crypto.randomUUID();
      assignments.set(page.key, { ticket, exposed: result.exposed, expires: now + 60_000 });
      return { ticket, variant: result.variant };
    }
    if (message.action === "prepareTrial") {
      // A second tap can prepare again while the first proof is being installed.
      // Keep the existing grant and its original consent observation together.
      if (starts.get(page.key)?.epoch === epoch) return true;
      const tap = observeTap(deps.analytics);
      taps.set(page.key, { expires: now + 10 * 60_000, tap });
      await tap;
      return true;
    }
    if (message.action === "manage") {
      if (!await starter) return "unavailable";
      return current() ? manage(deps, message.accountId, message.reason, page.where, current) : "stale";
    }
    // Reserve the start before waiting for permission. A concurrent duplicate must
    // not win the grant with the first tap already consumed and no observation.
    const prior = starts.get(page.key);
    const account = message.accountId;
    if (prior?.epoch === epoch && prior.account === account) return prior.result;
    const entry = taps.get(page.key);
    taps.delete(page.key);
    const result: Promise<TrialOutcome> = (async (): Promise<TrialOutcome> => {
      const [start, observation] = await Promise.all([starter, entry &&
        bounded(async () => grantObservation(deps.analytics, account, await entry.tap))]);
      if (!current()) return { status: "stale" };
      if (!start) return { status: "failed", reason: "not_available" };
      return start({ accountId: account, ...(observation && "trackTrialStarted" in deps.analytics
        ? { measurement: { client: deps.analytics, observation, where: page.where } } : {}) });
    })().finally(() => {
      if (starts.get(page.key)?.result === result) starts.delete(page.key);
    });
    starts.set(page.key, { epoch, account, result });
    return result;
  }
  return (message, sender, reply) => {
    if (!request(message)) return false;
    const page = source(sender, runtimeId, origin);
    if (!page) return false;
    void handle(message, page).then(reply, () => reply(message.action === "manage"
      ? "unavailable" : { status: "failed", reason: "not_available" })).catch(() => {});
    return true;
  };
}
