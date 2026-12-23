import type { SupabaseClient } from "@supabase/supabase-js";
import type { AnalyticsClient, AnalyticsObservation, AnalyticsWhere } from "@still/core/analytics";
import { isAccessUUID, type TrialStarterDeps } from "@still/core/entitlement";
import { backendRouteEnvironmentMatches, backendRoutes, createSupabaseTrialStarter } from "@still/core/sync";
import { isExtensionPageSender, type SessionMessageListener, type SessionMessageSender } from "./session-messages.js";
import { TRIAL_MESSAGE, type ManagementOutcome, type ManagementReason, type OfferRequest } from "./trial-start.js";

interface BrowserTrialDeps extends Pick<TrialStarterDeps, "epoch" | "trust" | "routeProfile" | "build" | "install"> {
  readonly client: SupabaseClient;
  readonly surface: Promise<string | null>;
  readonly analytics: Pick<AnalyticsClient, "captureObservation" | "track" | "trackTrialStarted" | "assignedVariant">;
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
  const frame = (sender as { frameId?: number }).frameId;
  if (!isExtensionPageSender(sender, id, origin) || sender.incognito || tab?.incognito || (frame !== undefined && frame !== 0)) return;
  const page = sender.url!.slice(origin.length).split(/[?#]/)[0];
  if (page !== "popup.html" && page !== "options.html" && page !== "first-run.html") return;
  return { page, key: `${page}:${tab?.id ?? ""}`, where: page === "popup.html" ? "popup" as const : "options" as const };
}

// A stalled storage or permission read must never leave Try free waiting indefinitely.
async function capture(analytics: BrowserTrialDeps["analytics"]): Promise<AnalyticsObservation | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      analytics.captureObservation(),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 1_000); }),
    ]);
  } catch { return null; } finally { clearTimeout(timer); }
}

async function manage(deps: BrowserTrialDeps, accountId: string, reason: ManagementReason,
  where: AnalyticsWhere, current: () => boolean): Promise<ManagementOutcome> {
  const { client, analytics } = deps;
  const observation = capture(analytics);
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
  const observations = new Map<string, { expires: number; observation: Promise<AnalyticsObservation | null> }>();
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
    for (const [key, entry] of observations) if (entry.expires <= now) observations.delete(key);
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
      if (!await starter || !current()) return false;
      const result = await deps.analytics.assignedVariant(message.experiment);
      if (!current()) return false;
      const ticket = crypto.randomUUID();
      assignments.set(page.key, { ticket, exposed: result.exposed, expires: now + 60_000 });
      return { ticket, variant: result.variant };
    }
    if (message.action === "prepareTrial") {
      observations.set(page.key, { expires: now + 10 * 60_000, observation: capture(deps.analytics) });
      return true;
    }
    if (message.action === "manage") {
      if (!await starter) return "unavailable";
      return current() ? manage(deps, message.accountId, message.reason, page.where, current) : "stale";
    }
    const entry = observations.get(page.key);
    observations.delete(page.key);
    const [start, observation] = await Promise.all([starter, entry?.observation]);
    if (!current()) return { status: "stale" };
    if (!start) return { status: "failed", reason: "not_available" };
    return start({ accountId: message.accountId, ...(observation
      ? { measurement: { client: deps.analytics, observation, where: page.where } } : {}) });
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
