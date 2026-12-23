import {
  OFFER_ANALYTICS_ENABLED,
  isDeviceClass,
  isVersion,
  storeForSurface,
  validateEvent,
  canonicalEvent,
  isAppClientEvent,
  ANALYTICS_SURFACES,
  ANALYTICS_OS,
  ANALYTICS_BUILD_CHANNELS,
  ANALYTICS_PLANS,
  type AnalyticsPlan,
  type AnalyticsEventName,
  type AnalyticsEventProps,
  type AnalyticsDevice,
  type AnalyticsSurface,
  type AnalyticsWhere,
} from "./events.js";
import {
  isAnalyticsId,
  type AnalyticsIdentity,
  type AnalyticsKeyValue,
} from "./identity.js";
import {
  privacyPolicyReady,
  readAnalyticsPermission,
  samePermission,
  type AnalyticsPermission,
  type AnalyticsPrivacyPolicy,
} from "./consent.js";
import { ANON_INDEX_LIMIT, deriveAnonymousId, holdTag } from "./derive.js";
import { readAppleCanonicalPayload } from "./apple-canonical-receipt.js";

// Still's own PostHog client. It exists instead of posthog-js for three reasons:
//
//   * Browser-extension stores refuse remotely hosted code, and posthog-js loads parts of itself
//     (the recorder, surveys, the toolbar) from PostHog's servers at runtime.
//   * posthog-js records pages automatically. Still runs next to YouTube and Instagram, so an SDK
//     that captures page views by default is the wrong starting point for a product that promises
//     never to record browsing history.
//   * It has to run in an MV3 service worker, which has no DOM and no localStorage.
//
// This client queues events from the fixed schema in `events.ts`, persists the
// queue so a sleeping worker or a closed popup loses nothing, and posts batches to PostHog's
// `/batch/` endpoint. The same consent gates the two fixed experiment flags. Nothing is queued
// or sent while the person has analytics turned off. Unconfigured builds send nothing.
//
// One operation chain owns queue/account writes. Request-time stamps and abort signals fence
// asynchronous work immediately when permission or the confirmed account changes. A failed
// cross-store purge remains durable debt until the raw queue is verifiably empty, including after
// restart. No request leaves before the host confirms the account; timeouts are never confirmation.
//
// Fresh combined permission and all required capability evidence gate observation, identity,
// admission, optional email attach and transport. Each permission origin owns independent provider
// IDs; functional installation/shared-anchor IDs are never merged into provider history. Earlier
// account generations stay ineligible even if the same account returns. Pre-consent history,
// arbitrary person updates, aliases and farewell events are never emitted.

export const STATE_KEY = "still:analytics:state";
export const QUEUE_KEY = "still:analytics:queue";
/** Oldest events are dropped beyond this, so an install that is offline for weeks stays small. */
export const MAX_QUEUE = 300;
/** Events per request. */
export const BATCH_SIZE = 50;
/** How long after the last event to wait before sending, so a burst goes out as one request. */
export const FLUSH_DELAY_MS = 1_500;
/** Longest one request may take; a stuck network must never hold the queue. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** Late-arrival fence: an event older than this when its send comes is dropped, never sent. An
 * offline device must not deliver history after a deletion could have run (U5-W2). */
export const MAX_EVENT_AGE_MS = 30 * 86_400_000;

export interface AnalyticsConfig {
  /** PostHog project API key (public by design: it can only send events). */
  readonly key?: string;
  /** PostHog ingestion host, e.g. https://us.i.posthog.com. */
  readonly host?: string;
}

export interface AnalyticsClientDeps {
  readonly config: AnalyticsConfig;
  readonly surface: AnalyticsSurface;
  /** Phone, tablet or desktop. A value that is not one of those is not sent. */
  readonly device?: AnalyticsDevice;
  readonly appVersion: string;
  /** Where the account, markers and anonymous id persist (small, rarely written). */
  readonly store: AnalyticsKeyValue;
  /** Where queued events wait. Defaults to `store`. The browser extensions pass IndexedDB storage
   * private to the background (idb.ts), so the pages Still runs on never receive storage-change
   * broadcasts carrying the queue. */
  readonly queueStore?: AnalyticsKeyValue;
  /** This install's ids (see identity.ts). Read for every event, so a host can change them
   * (the Safari extension follows the app's record); hosts cache it themselves. */
  readonly identity: () => Promise<AnalyticsIdentity>;
  /** Whether this person currently allows analytics. Checked on every track and flush. */
  readonly consent: () => Promise<boolean>;
  /** Fresh combined permission from the same per-device authority. Legacy boolean On is insufficient. */
  readonly permission?: () => Promise<unknown>;
  /** Actual approved disclosure/capability evidence. Missing evidence holds optional collection. */
  readonly privacyPolicy?: AnalyticsPrivacyPolicy;
  /** Packaged/proven context only. No user-agent, geometry or provider-boolean inference. */
  readonly envelope?: {
    readonly os?: (typeof ANALYTICS_OS)[number];
    readonly build_channel?: (typeof ANALYTICS_BUILD_CHANNELS)[number];
    readonly rule_version?: string;
  };
  /** Confirmed device plan now. A background host may wait for its bounded authority read.
   * Unknown access omits the property. */
  readonly plan?: (accountId: string | null | undefined) =>
    AnalyticsPlan | undefined | Promise<AnalyticsPlan | undefined>;
  /** Firefox checks usage and purchase grants together for plans, paid checkout results and subscription management. */
  readonly purchaseDataAllowed?: () => Promise<boolean>;
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly uuid: () => string;
  /** Timer seam; defaults to setTimeout. */
  readonly schedule?: (run: () => void, ms: number) => void;
  /**
   * Start with the account unconfirmed (the extension and Apple hosts): until the host calls
   * `confirm`, events are queued without a person and nothing is sent (rules 2 and 4 above).
   */
  readonly startsUnconfirmed?: boolean;
}

interface QueuedEvent {
  readonly event: string;
  readonly uuid: string;
  readonly timestamp: string;
  readonly properties: Record<string, unknown>;
  /**
   * Recorded before the host confirmed who is signed in: no person yet. The confirmation gives it
   * one, in storage, before it can ever be sent (rule 2). Never sent while set.
   */
  readonly attributeLater?: boolean;
  /** Private admission authority; never included in the provider envelope. */
  readonly permission?: AnalyticsPermission;
  readonly accountGeneration?: number;
}

type AnalyticsPayload = Pick<QueuedEvent, "event" | "properties">;
// Opening subscription management can itself disclose ownership, even without a plan property.
const carriesCheckoutResult = (event: AnalyticsPayload): boolean =>
  event.event === "purchase_completed" ||
  (event.event === "checkout_returned" && event.properties.outcome === "success");
const carriesPurchaseOutcome = OFFER_ANALYTICS_ENABLED
  ? (event: AnalyticsPayload) => event.event === "manage_subscriptions_opened" || carriesCheckoutResult(event)
  : carriesCheckoutResult;

function withoutPurchaseOutcomes<T extends AnalyticsPayload>(events: readonly T[]): T[] {
  return events.flatMap((event) => (OFFER_ANALYTICS_ENABLED && event.event === "manage_subscriptions_opened") || event.event === "purchase_completed" ? []
    : [carriesPurchaseOutcome(event)
      ? { ...event, properties: { ...event.properties, outcome: "unknown" } }
      : event]);
}

interface ClientState {
  /** The signed-in account this install currently reports as, or null. */
  readonly userId: string | null;
  /** Legacy alias marker, cleared during migration and never emitted. */
  readonly identifiedAs: string | null;
  /** Marker → local calendar day it last fired, for once-a-day events; `once:` markers → "done". */
  readonly daily: Readonly<Record<string, string>>;
  /** The anonymous id after a sign-out: a new id per sign-out, so the device is never attributed
   * to the person who signed out. Derived from the permission origin at `anonIndex` (derive.ts), so
   * the device can always name every anonymous id it used when it asks for erasure. */
  readonly anonId: string | null;
  /** Index of `anonId` under the current permission origin: 0 at Share, +1 per sign-out. Null when
   * unknown (missing or corrupt in storage): never guessed as 0. */
  readonly anonIndex: number | null;
  /** The account behind the confirmed provider identity, when the host named it. Never sent: a
   * queued event whose person is this account id is refused at send. */
  readonly accountRef: string | null;
  /** Accounts that were forgotten (deleted) whose waiting events have not yet verifiably been
   * dropped. Recorded before the drop, in the state store, because the queue lives in a different
   * store (IndexedDB in the extensions) that can refuse a write on its own; nothing is sent while
   * this is non-empty (rule 2). */
  readonly forgotten: readonly string[];
  readonly permission: AnalyticsPermission | null;
  readonly stopPending: boolean;
  readonly accountGeneration: number;
  readonly stoppedOrigin: string | null;
  /** An account is signed in but no identity was confirmed for it (`holdForAccount`): what waits
   * unattributed was recorded while it was signed in, and belongs to that account. The value is
   * the account's hold tag (derive.ts `holdTag`, a one-way tag keyed by the private origin; never
   * the account id), or HELD_UNKNOWN when the owner cannot be named. Kept here as well as in memory
   * so that a restart cannot let those events go to nobody or to another account (`dropHeld`). */
  readonly heldFor: string | null;
}

const EMPTY_STATE: ClientState = {
  userId: null,
  identifiedAs: null,
  daily: {},
  anonId: null,
  anonIndex: null,
  accountRef: null,
  forgotten: [],
  permission: null,
  stopPending: false,
  accountGeneration: 0,
  stoppedOrigin: null,
  heldFor: null,
};

/** A hold whose account cannot be named: whatever waits under it is dropped at the next confirmation. */
const HELD_UNKNOWN = "unknown";

function parseHeldFor(v: Record<string, unknown>): string | null {
  if (typeof v.heldFor === "string") return /^[0-9a-f]{64}$/.test(v.heldFor) ? v.heldFor : HELD_UNKNOWN;
  return v.held === true ? HELD_UNKNOWN : null;
}

function parseState(value: unknown): ClientState {
  if (typeof value !== "object" || value === null) return EMPTY_STATE;
  const v = value as Record<string, unknown>;
  return {
    userId: typeof v.userId === "string" ? v.userId : null,
    identifiedAs: typeof v.identifiedAs === "string" ? v.identifiedAs : null,
    daily: typeof v.daily === "object" && v.daily !== null ? (v.daily as Record<string, string>) : {},
    anonId: typeof v.anonId === "string" ? v.anonId : null,
    anonIndex:
      Number.isSafeInteger(v.anonIndex) && (v.anonIndex as number) >= 0 && (v.anonIndex as number) <= ANON_INDEX_LIMIT
        ? (v.anonIndex as number)
        : null,
    accountRef: isAnalyticsId(v.accountRef) ? v.accountRef : null,
    forgotten: Array.isArray(v.forgotten) ? v.forgotten.filter((id): id is string => typeof id === "string") : [],
    permission: readAnalyticsPermission(v.permission),
    stopPending: v.stopPending === true,
    stoppedOrigin: isAnalyticsId(v.stoppedOrigin) ? v.stoppedOrigin : null,
    heldFor: parseHeldFor(v),
    accountGeneration:
      Number.isSafeInteger(v.accountGeneration) && (v.accountGeneration as number) >= 0
        ? (v.accountGeneration as number)
        : 0,
  };
}

/** Waiting (unattributed) events past the send-time age limit can never be sent: a long hold drops
 * them as new ones arrive instead of letting them fill the queue. */
function withoutStaleWaiting(queue: readonly QueuedEvent[], now: number): QueuedEvent[] {
  const oldest = now - MAX_EVENT_AGE_MS;
  return queue.filter((e) => !(e.attributeLater && Date.parse(e.timestamp) < oldest));
}

/**
 * The queue with `next` appended, within MAX_QUEUE. Eviction order: the oldest waiting
 * (unattributed) events go first, `next` included if it is the only one waiting, and only then the
 * oldest attributed events. Use that is already attributed (for example signed-out use from before
 * a sign-in) is never pushed out by events held for an account that may never get an identity.
 */
function bounded(queue: readonly QueuedEvent[], next: QueuedEvent): QueuedEvent[] {
  const all = [...queue, next];
  let excess = all.length - MAX_QUEUE;
  if (excess <= 0) return all;
  const evicted = new Set<QueuedEvent>();
  for (const e of all) {
    if (excess === 0) break;
    if (e.attributeLater) {
      evicted.add(e);
      excess -= 1;
    }
  }
  return all.filter((e) => !evicted.has(e)).slice(-MAX_QUEUE);
}

function parseQueue(value: unknown): QueuedEvent[] {
  return Array.isArray(value)
    ? value
        .slice(-MAX_QUEUE)
        .filter(
          (v): v is QueuedEvent =>
            v !== null &&
            typeof v === "object" &&
            !Array.isArray(v) &&
            typeof v.event === "string" &&
            typeof v.uuid === "string" &&
            typeof v.timestamp === "string" &&
            v.properties !== null &&
            typeof v.properties === "object" &&
            !Array.isArray(v.properties),
        )
    : [];
}

/** True when a build carries a usable PostHog configuration. */
export function analyticsConfigured(config: AnalyticsConfig): boolean {
  const key = config.key?.trim();
  const host = config.host?.trim();
  if (!key || !host) return false;
  try {
    return new URL(host).protocol === "https:";
  } catch {
    return false;
  }
}

/** The person's local calendar day, `YYYY-MM-DD`. */
function localDay(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * How an event is recorded.
 *
 * `quiet` is for events that happen when a background wakes, which is usually because the person
 * just opened YouTube, Instagram, Facebook or TikTok. A precise timestamp, or sending right then,
 * would say when they visited one of those sites. So a quiet event carries only its local day
 * (midnight), and it does not trigger a send: it waits for the next ordinary send (the person opening
 * Still) or the host's randomly timed flush.
 *
 * Legacy `at` input is ignored: an earlier pre-consent action cannot be reconstructed.
 */
export interface TrackOptions {
  readonly quiet?: boolean;
  /** A quiet event's stamp is raised to this time (ms) when it falls later on the same day and not
   * after now. Only for a time that was already sent (the Apple app's `installed` stamp), so the
   * stamp still says nothing about when a site was visited. */
  readonly notBefore?: number;
  readonly at?: number;
  /** Derived work retains the permission and account that observed the originating action. */
  readonly observation?: AnalyticsObservation;
  /** Trusted checkout producer only. Keeps the verified result under its original account and session. */
  readonly checkoutScope?: { readonly accountId: string; readonly current: () => Promise<boolean> };
}

/** When work was asked: the account generation, the consent epoch and the holds asked so far. */
export interface AnalyticsStamp {
  readonly generation: number;
  readonly epoch: number;
  readonly holds?: number;
}

/** Local immutable identity scope. Never sent as an analytics property or backend identity. */
export interface AppleAnalyticsIdentityScope {
  readonly accountGeneration: number;
  readonly subject: string | null;
  readonly account: string | null;
  readonly anonIndex: number | null;
}

export interface AnalyticsObservation {
  readonly stamp: AnalyticsStamp;
  readonly permission: AnalyticsPermission;
}

/** Local midnight of the day containing `ms`, as an ISO timestamp. */
function localMidnightIso(ms: number): string {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).toISOString();
}

/** Who the host has established is signed in: an account id, or nobody. */
export type ConfirmedAccount = string | null;

interface Confirmation {
  readonly account: ConfirmedAccount;
  readonly options: ConfirmOptions;
  /** `holds` when this was asked: a hold that came later is never released by it. */
  readonly holds: number;
  /** What waited under the hold was already dropped (or kept for its owner) and attributed, and only
   * releasing the stored hold is still owed: a retry must not drop again what was recorded since. */
  readonly releaseOwed?: boolean;
  /** A sign-out's fence, or a fresh start's identity's: the stamp just before it was asked (for the
   * identity, before the start's hold) and just after (see `revive`). */
  readonly fence?: SameOwnerFence;
}

/** A confirmation that left the owner of earlier work as it was: a sign-out that let go of nobody
 * (no one was reported as, no sign-in was held for or being confirmed), or a fresh start's
 * confirmation of the identity already stored for the same account. It fenced the work observed
 * before it (`before`) although that work could belong to no one but that same device or identity. */
interface SameOwnerFence {
  readonly before: AnalyticsStamp;
  readonly after: AnalyticsStamp;
}

function sameStamp(a: AnalyticsStamp, b: AnalyticsStamp): boolean {
  return a.generation === b.generation && a.epoch === b.epoch && (a.holds ?? 0) === (b.holds ?? 0);
}

export interface ConfirmOptions {
  /** The account that was signed in has gone (deleted, or its session ended elsewhere): abandon
   * any send under it and drop the events waiting under it, so nothing recreates a person the
   * server deleted. */
  readonly forget?: boolean;
  /** A background start: do not send now (see TrackOptions.quiet). */
  readonly quiet?: boolean;
  /** The account UUID behind a confirmed per-device subject (U5-W2). Never sent: a confirmation
   * whose identity equals it is refused, and so is any queued event attributed to it. */
  readonly accountId?: string;
}

// Daily and once-only markers use a date or "done". Only dedicated offer producers
// can request an account generation, which is read inside the serialized operation.
const ACCOUNT_MARKER = "account-generation";
const FLAG_KEYS = { E1: "still-pro-setup-offer", E2: "still-pro-paywall-emphasis" } as const;
type Experiment = keyof typeof FLAG_KEYS;
type Variant = AnalyticsEventProps<"experiment_exposed">["variant"];
interface Assignment {
  readonly variant: Variant;
  /** Call after the surface applies this assignment, including an intentional holdout. */
  exposed(): Promise<void>;
}
const CONTROL: Assignment = /* @__PURE__ */ Object.freeze({ variant: "control", exposed: async () => {} });

function newProductionTrial(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { started, access } = value as { started?: unknown; access?: {
    schema?: unknown; environment?: unknown; status?: unknown;
    offer?: { trial?: unknown; subscription?: unknown };
  } };
  return started === true && access?.schema === 2 && access.environment === "production" &&
    access.status === "verified" && access.offer?.trial === "running" && access.offer.subscription === null;
}

/** The shared queue has no experiment or trial producers in a dormant extension. */
export class AnalyticsQueue {
  private readonly configured: boolean;
  private chain: Promise<unknown> = Promise.resolve();
  private flushScheduled = false;
  private checkoutDataDropOwed = false;
  /** Bumped synchronously whenever sharing is switched off or an account is forgotten, so a flush
   * in progress stops before its next request and one still waiting its turn never starts (rule
   * 1's only exception). */
  private epoch = 0;
  /** Bumped when the host asks to confirm a different account than it last asked for, even if
   * storage later refuses it. Work that waits outside the client (the server attach) must not act
   * on an earlier confirmation; asking for the same account again changes nothing it relies on. */
  private generation = 0;
  private lastAsked: ConfirmedAccount | undefined;
  /** Rule 4. Only \`confirm\` sets it, and only after installing the account (rule 3). */
  protected confirmed: boolean;
  /** Latest ask to reach the operation chain, retained until installation AND attribution succeed. */
  private pending: Confirmation | null = null;
  /** A newer account answer cannot replace a forget that has not reached durable state yet. */
  private forgetPending = false;
  /** The account the client is held for, in memory only (never stored: storage keeps its tag), so a
   * repeated sign-in to the same account can be told apart without waiting for storage. */
  protected heldAccount: string | null = null;
  /** One in-memory grant may arrive while the device subject is being issued. */
  declare protected trialConfirmation?: (account?: string) => void;
  /** In-memory twin of `ClientState.heldFor`, for when storage refuses to record it. */
  private heldTag: string | null = null;
  /** Counts holds, so a confirmation asked before a hold, but run after it, cannot release it. */
  private holds = 0;
  /** Set when the held account's own identity continued its hold (`confirm`): stamps asked under
   * that hold stay current for that one generation, and no later one. */
  private continued: { readonly generation: number; readonly holds: number } | null = null;
  /** The latest confirmations that left the owner of earlier work as it was, oldest first (`revive`). */
  private sameOwnerFences: SameOwnerFence[] = [];
  /** A fresh start's hold: the stamp just before it and just after, so the identity that continues
   * it can fence from before the hold (`revive`). */
  private freshHold: SameOwnerFence | null = null;
  /** Counts account asks (every confirmation, sign-out and hold, and every identify a host
   * reserves), so a host's identify can tell that something was asked after it (`isLatestAsk`). */
  private asks = 0;
  /** The request in flight, so switching sharing off can abandon it instead of waiting. */
  private inflight: AbortController | null = null;
  /** Set when an account change could not be saved: reporting stops for the life of this client
   * rather than risk sending under an account that should have been let go. */
  private blocked = false;
  private permission: AnalyticsPermission | null = null;
  private scopeAbort = new AbortController();

  constructor(protected readonly deps: AnalyticsClientDeps & (InactiveSurface | GuardedSurface)) {
    // A malformed version (for example from a bad native reply) would ride along on every event;
    // refuse to run rather than send it.
    this.configured =
      analyticsConfigured(deps.config) &&
      isVersion(deps.appVersion) &&
      (ANALYTICS_SURFACES as readonly string[]).includes(deps.surface);
    this.confirmed = !deps.startsUnconfirmed;
  }

  get enabled(): boolean {
    return this.configured;
  }

  get accountConfirmed(): boolean {
    return this.confirmed;
  }

  /** Snapshot only an already-confirmed Apple identity; never borrow a later sign-in answer. */
  applePurchaseScope(observation: AnalyticsObservation): Promise<AppleAnalyticsIdentityScope | null> {
    return this.run(async () => {
      if (!this.confirmed || !["app-ios", "app-macos"].includes(this.deps.surface) ||
        this.deps.envelope?.build_channel === "test" || !this.isCurrent(observation.stamp) ||
        !(await this.allowed(observation.permission))) return null;
      const state = await this.read();
      if (!state || !this.isCurrent(observation.stamp) || !(await this.allowed(observation.permission)) ||
        (state.userId === null && state.anonIndex === null)) return null;
      return { accountGeneration: state.accountGeneration, subject: state.userId,
        account: state.accountRef, anonIndex: state.userId === null ? state.anonIndex : null };
    });
  }

  /** Only the Apple canonical-server adapter calls this. No queue, delayed attribution or
   * caller-selected event facts: failed delivery is retried with the server's same UUID/time. */
  deliverAppleCanonicalReceipt(value: unknown, observation: AnalyticsObservation,
    originalScope: AppleAnalyticsIdentityScope): Promise<boolean> {
    const receipt = readAppleCanonicalPayload(value);
    return this.run(async () => {
      const at = receipt ? Date.parse(receipt.timestamp) : NaN;
      if (!receipt || !this.confirmed || this.deps.envelope?.build_channel === "test" ||
        !["app-ios", "app-macos"].includes(this.deps.surface) ||
        receipt.properties.purchase_origin !== (this.deps.surface === "app-ios" ? "app_store" : "mac_app_store") ||
        at < this.deps.now() - MAX_EVENT_AGE_MS || at > this.deps.now() ||
        !this.isCurrent(observation.stamp) || !(await this.allowed(observation.permission))) return false;
      const identity = await this.identity();
      const state = await this.read();
      const plan = this.deps.plan && state ? await this.eventPlan(state) : undefined;
      if (!identity || !state || !this.isCurrent(observation.stamp) || !(await this.allowed(observation.permission)) ||
        state.accountGeneration !== originalScope.accountGeneration || state.userId !== originalScope.subject ||
        state.accountRef !== originalScope.account || (state.userId === null ? state.anonIndex : null) !== originalScope.anonIndex) return false;
      return await this.post([{ ...receipt, permission: observation.permission,
        accountGeneration: state.accountGeneration,
        properties: { ...receipt.properties, ...this.envelope(state, identity, plan), signed_in: state.userId !== null },
      }], observation.stamp.epoch, true) === "done";
    });
  }

  // ── Recording ────────────────────────────────────────────────────────────────────────────────

  /** Queue one event. Invalid events and events while analytics is off are dropped silently. */
  track<E extends AnalyticsEventName>(
    name: E,
    props: AnalyticsEventProps<E>,
    options: TrackOptions = {},
  ): Promise<void> {
    return this.trackUnchecked(name, props, options);
  }

  /** `track` for input that arrived untyped (a runtime message); validated the same way. */
  trackUnchecked(
    name: unknown,
    props: unknown,
    options: TrackOptions = {},
  ): Promise<void> {
    if (OFFER_ANALYTICS_ENABLED && (name === "trial_started" || name === "experiment_exposed")) return Promise.resolve();
    const requested = options.observation?.stamp ?? this.stamp();
    const admission = options.observation
      ? Promise.resolve(options.observation.permission)
      : this.readPermission();
    const event = canonicalEvent(name, props);
    return this.run(async () => {
      const permission = await admission;
      if (
        !event ||
        !isAppClientEvent(event.name) ||
        !permission ||
        !this.isCurrent(requested) ||
        !(await this.allowed(permission))
      )
        return;
      await this.enqueue(
        event.name,
        event.props,
        options,
        requested,
        permission,
      );
    });
  }

  /** Queue an event at most once per local calendar day for `marker`. */
  async trackDaily<E extends AnalyticsEventName>(
    marker: string,
    name: E,
    props: AnalyticsEventProps<E>,
    options: TrackOptions = {},
  ): Promise<void> {
    await this.trackMarked(
      marker,
      localDay(this.deps.now()),
      name,
      props,
      options,
    );
  }

  /** Queue an event once in the life of this install for `marker` (setup milestones). */
  trackOnce<E extends AnalyticsEventName>(
    marker: string,
    name: E,
    props: AnalyticsEventProps<E>,
    options: TrackOptions = {},
  ): Promise<string | undefined> {
    return this.trackMarked(`once:${marker}`, "done", name, props, options);
  }

  /** Whether a once-marker has already fired (a host deciding whether to keep a pending record).
   * Unreadable state answers no, so the host keeps its record and asks again later. */
  hasTrackedOnce(marker: string): Promise<boolean> {
    return this.run(
      async () => (await this.read())?.daily[`once:${marker}`] !== undefined,
    );
  }

  /** Whether a flush now could do anything: while confirmed, send an attributed event; while
   * unconfirmed, retry a confirmation that storage refused. Unconfirmed with nothing asked (a hold
   * waiting for its identity) a flush does nothing, so a host need not schedule one. */
  flushWorthwhile(): Promise<boolean> {
    return this.run(async () =>
      this.confirmed ? (await this.readQueue()).some((e) => !e.attributeLater) : this.pending !== null,
    );
  }

  /** How many events are waiting (a host deciding whether a later flush is needed). */
  queuedCount(): Promise<number> {
    return this.run(async () => (await this.readQueue()).length);
  }

  // ── The account (rule 3) ─────────────────────────────────────────────────────────────────────

  /**
   * The host has established who is signed in (`userId`), or that nobody is (`null`). In one
   * operation: install that account (or let the previous one go, with a fresh anonymous id), drop
   * what a forgotten account still owns, give every waiting unattributed event its person, then
   * mark the account confirmed and, unless quiet, send what is waiting. Undone only by a later
   * confirmation that cannot be installed: then nothing is attributed or sent until one succeeds.
   *
   * With `forget`, the account is fenced the moment this is called, before anything waits its turn:
   * the request in flight is abandoned and every flush asked for before now sends nothing, so
   * nothing under the account can leave from here on, even if the host stops waiting for this
   * (account deletion waits a bounded time) and the server deletes the person meanwhile.
   */
  confirm(
    account: ConfirmedAccount,
    options: ConfirmOptions = {},
  ): Promise<void> {
    if (!this.configured || (account !== null && !isAnalyticsId(account)))
      return Promise.resolve();
    // A per-device subject is never the account id (owner decision 50).
    if (
      account !== null &&
      options.accountId !== undefined &&
      (!isAnalyticsId(options.accountId) || account.toLowerCase() === options.accountId.toLowerCase())
    )
      return Promise.resolve();
    // Defence in depth: while held for one account, no other account's subject is confirmed.
    if (
      account !== null &&
      options.accountId !== undefined &&
      this.heldAccount !== null &&
      this.heldAccount !== options.accountId.toLowerCase()
    )
      return Promise.resolve();
    const before = this.stamp();
    // Nobody signed in was asked for or held before this (a sign-in asked but never installed counts).
    const askedForNobody =
      account === null &&
      (this.lastAsked ?? null) === null &&
      this.heldAccount === null &&
      (this.pending?.account ?? null) === null;
    this.asks += 1;
    if (options.forget) this.cancel();
    const holds = this.holds;
    // The held account's own identity, with nothing asked since the hold, continues the hold: what
    // was observed under the hold (since it was asked) belongs to this identity and stays current,
    // or an event observed under the hold but recorded just after this lands would be dropped
    // (ISS-0108). Everything else is fenced as for any account change: what was observed before the
    // hold (a fresh start's included, whose hold fences nothing itself), and every later change.
    // A fresh start's hold with nothing changed since is remembered (`revive`, ISS-0127).
    let fresh: AnalyticsStamp | null = null;
    if (
      !options.forget &&
      account !== null &&
      this.lastAsked === undefined &&
      this.heldAccount !== null &&
      this.heldAccount === options.accountId?.toLowerCase()
    ) {
      if (this.freshHold && sameStamp(this.freshHold.after, this.stamp())) fresh = this.freshHold.before;
      this.generation += 1;
      this.continued = { generation: this.generation, holds: this.holds };
      this.lastAsked = account;
    }
    if (account !== this.lastAsked) {
      this.cancel();
      this.generation += 1;
      this.lastAsked = account;
    }
    this.confirmed = false;
    const fence = askedForNobody
      ? { before, after: this.stamp() }
      : fresh
        ? { before: fresh, after: this.stamp() }
        : undefined;
    return this.run(async () => {
      this.confirmed = false;
      this.pending = { account, options, holds, ...(fence ? { fence } : {}) };
      this.forgetPending ||= options.forget === true;
      await this.establish();
    });
  }

  /** The body of a confirmation; also how `flush` retries the host's latest ask (`retrying`). */
  private async establish(retrying = false): Promise<void> {
    if (!this.pending) return;
    const { account, options, holds, releaseOwed, fence } = this.pending;
    if (!options.forget && !(await this.allowed())) return;
    // Whether this leaves the owner of earlier work as it was, judged before anything is installed
    // (`revive`): a sign-out that lets go of nobody, or the identity already stored for this account.
    let sameOwner = false;
    // Letting go to nobody after someone was signed in here, with no hold: what waits was recorded
    // with no hold (a restart whose session could not be read yet), possibly that person's use. An
    // unnamed hold is stored first, before anything is installed, so the drop below is owed on this
    // run, on a retry after a refused drop, and after a restart in between, and is never given a
    // fresh anonymous id. When storage refuses the hold, the ask stays pending (fail closed).
    if (account === null) {
      const state = await this.read();
      if (!state) return;
      sameOwner =
        state.userId === null &&
        this.heldNow(state) === null &&
        this.heldAccount === null &&
        state.forgotten.length === 0;
      if (state.userId !== null && this.heldNow(state) === null) {
        await this.write({ ...state, heldFor: HELD_UNKNOWN });
        if ((await this.read())?.heldFor !== HELD_UNKNOWN) return;
      }
    } else if (fence) {
      const state = await this.read();
      sameOwner =
        !!state &&
        state.userId === account &&
        state.accountRef === (options.accountId?.toLowerCase() ?? null) &&
        state.forgotten.length === 0;
    }
    if (this.forgetPending) {
      // Persist the old account's drop before installing any newer account. Once recorded, the
      // existing durable `forgotten` list owns recovery, including after a restart.
      if (!(await this.installAccount(null, { forget: true }))) return;
      this.forgetPending = false;
    }
    if (!(await this.installAccount(account, options))) return;
    await this.dropForgotten(); // tried here; `flush` is the gate that refuses to send until it is done
    if (!(await this.allowed())) return;
    // What waited under a hold goes only to that account's own identity: letting go (nobody) or any
    // other identity drops it first.
    const owner =
      account !== null && options.accountId !== undefined ? await this.holdTagOf(options.accountId) : null;
    if (!releaseOwed && !(await this.dropHeld(owner))) return;
    if (!(await this.attributeWaiting())) return;
    // The stored hold must be gone before this counts as confirmed: a hold left in storage would drop
    // use recorded later (after a restart, as if it were the held account's). When storage refuses
    // the release, the ask stays pending (nothing is confirmed or sent) and the next flush retries
    // only the release; what waits meanwhile is attributed then, never dropped.
    if (holds === this.holds && !(await this.releaseHold())) {
      if (this.pending) this.pending = { ...this.pending, releaseOwed: true };
      return;
    }
    this.pending = null;
    this.confirmed = true;
    if (OFFER_ANALYTICS_ENABLED) this.trialConfirmation?.(options.accountId?.toLowerCase());
    if (sameOwner && fence) this.sameOwnerFences = [...this.sameOwnerFences, fence].slice(-8);
    if (!retrying && !options.quiet && (await this.readQueue()).length > 0) this.scheduleFlush();
  }

  /**
   * `account` is signed in and no identity is confirmed for it yet (or ever, without per-device
   * subjects). Stop reporting as anyone else and bind what is recorded from now on to this account. Those events wait unattributed; they go only to this account's own
   * identity when one is confirmed (`confirm` with `accountId`), and are dropped if the client is
   * let go of (a sign-out or a deletion) or confirmed as anyone else, so signed-in use is never
   * reported under the anonymous id or another account. Moving the hold to another account drops
   * what waited for the earlier one.
   *
   * Withdrawing (cancel: the request in flight is abandoned and every earlier observation goes
   * stale) happens whenever the client is confirmed, has a confirmation asked, or is held for
   * another account: an earlier account's subject reply arriving late, or a page event observed
   * under the earlier hold, can then never land under this one. Nothing is cancelled when the
   * client is already held for this same account with nothing asked (its work in progress is kept),
   * nor when it is unconfirmed, unheld and has nothing asked (a fresh start: no request can be in
   * flight, since any request follows a hold).
   */
  holdForAccount(account: string, ask?: number): Promise<void> {
    if (!isAnalyticsId(account)) return Promise.resolve();
    // A hold made for a reserved ask is that ask; one superseded by a later ask holds nothing.
    if (ask !== undefined ? ask !== this.asks : ((this.asks += 1), false)) return Promise.resolve();
    const key = account.toLowerCase();
    if (!this.confirmed && this.lastAsked === undefined && this.heldAccount === key) return Promise.resolve();
    const withdrawn =
      this.confirmed || this.lastAsked !== undefined || (this.heldAccount !== null && this.heldAccount !== key);
    const prior = this.heldAccount !== null ? (this.heldTag ?? HELD_UNKNOWN) : null;
    const before = this.stamp();
    if (withdrawn) {
      this.cancel();
      this.generation += 1;
      this.lastAsked = undefined;
      this.confirmed = false;
    }
    this.heldAccount = key;
    this.heldTag = null; // until recorded below: an unnamed hold drops everything waiting
    this.holds += 1;
    this.freshHold = withdrawn ? null : { before, after: this.stamp() };
    return this.run(async () => {
      if (withdrawn) {
        this.confirmed = false;
        this.pending = null;
      }
      await this.recordHold(key, prior);
    });
  }

  /**
   * A host's identify reserves its ask at once, before any wait. Anything asked later (a sign-out,
   * a deletion, another account, another identify) supersedes it: `isLatestAsk` turns false, and
   * a hold made for it holds nothing. Reserving changes nothing else.
   */
  reserveAccountAsk(): number {
    this.asks += 1;
    return this.asks;
  }

  isLatestAsk(ask: number): boolean {
    return ask === this.asks;
  }

  /** The hold tag of `account` under the permission in force, or null when there is none. */
  private async holdTagOf(account: string): Promise<string | null> {
    // The device's permission record as stored (a pure read): the tag must not depend on whether
    // this process has loaded the permission yet. A new permission has a new origin, so a hold made
    // under an earlier one never matches (its events are dropped, as a new grant drops the queue).
    const origin = (await this.readAuthority()).raw?.origin ?? this.permission?.origin;
    if (!origin || !isAnalyticsId(account)) return null;
    try {
      return await holdTag(origin, account);
    } catch {
      return null;
    }
  }

  /** The hold in force: in memory first (storage may have refused it), then the stored one. */
  private heldNow(state: ClientState): string | null {
    if (this.heldAccount !== null) return this.heldTag ?? HELD_UNKNOWN;
    return state.heldFor;
  }

  private async recordHold(account: string, prior: string | null): Promise<void> {
    let tag = (await this.holdTagOf(account)) ?? HELD_UNKNOWN;
    const state = await this.read();
    // With no hold anywhere but a stored identity (a restart whose session could not be read yet),
    // what waits may be that earlier identity's use: an unnamed previous hold, dropped below.
    const previous = prior ?? (state ? (state.heldFor ?? (state.userId !== null ? HELD_UNKNOWN : null)) : HELD_UNKNOWN);
    // What waited for another account (before a restart, or under an unnamed hold) is never carried
    // over to this one. If it cannot be verifiably dropped, the hold stays unnamed, so the next
    // confirmation drops it instead.
    if (previous !== null && previous !== tag && !(await this.dropWaiting())) tag = HELD_UNKNOWN;
    if (this.heldAccount === account) this.heldTag = tag;
    // Best effort: when storage refuses, the in-memory hold still covers this process.
    if (state && state.heldFor !== tag) await this.write({ ...state, heldFor: tag });
  }

  /**
   * Before a waiting (unattributed) event is queued under this process's hold: the hold must be in
   * storage, not only in memory, or a restart would find the event waiting with no hold and a
   * sign-out would give it to the anonymous id. Fails closed: when the hold cannot be stored after
   * one retry, the event is not queued.
   */
  private async heldRecorded(state: ClientState): Promise<boolean> {
    if (this.heldAccount === null) return true;
    const wanted = this.heldTag ?? HELD_UNKNOWN;
    if (state.heldFor === wanted) return true;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const current = await this.read();
      if (!current) return false;
      if (current.heldFor === wanted) return true;
      await this.write({ ...current, heldFor: wanted });
      if ((await this.read())?.heldFor === wanted) return true;
    }
    return false;
  }

  /** A confirmation succeeded: what waited was attributed to it, so nothing is held any more. True
   * only when storage reads back with no hold. */
  private async releaseHold(): Promise<boolean> {
    this.heldAccount = null;
    this.heldTag = null;
    const state = await this.read();
    if (!state) return false;
    if (state.heldFor === null) return true;
    await this.write({ ...state, heldFor: null });
    return (await this.read())?.heldFor === null;
  }

  /**
   * Before attributing under a hold: unless `owner` is the held account's own tag, drop every
   * waiting unattributed event, verified. They were recorded while that account was signed in with
   * no identity confirmed, so neither nobody nor another account can own them; for a deletion they
   * are the deleted account's use. False when the queue or state cannot be read or the drop cannot
   * be verified: nothing is attributed or sent, and the confirmation is retried.
   */
  private async dropHeld(owner: string | null): Promise<boolean> {
    const state = await this.read();
    if (!state) return false;
    const held = this.heldNow(state);
    if (held === null || (owner !== null && held === owner)) return true;
    return await this.dropWaiting();
  }

  /** Drop every waiting unattributed event and verify none remains. */
  private async dropWaiting(): Promise<boolean> {
    const queue = await this.loadQueue();
    if (queue === null) return false;
    if (queue.some((e) => e.attributeLater) && !(await this.writeQueue(queue.filter((e) => !e.attributeLater))))
      return false;
    const remaining = await this.loadQueue();
    return remaining !== null && !remaining.some((e) => e.attributeLater);
  }

  /** A sign-in: shorthand for `confirm(userId)`. */
  identify(userId: string, options: TrackOptions = {}): Promise<void> {
    return this.confirm(userId, { quiet: options.quiet });
  }

  /** A sign-out (or, with `forgetAccount`, an account deletion): shorthand for `confirm(null)`. */
  reset(options: { readonly forgetAccount?: boolean } = {}): Promise<void> {
    return this.confirm(null, { forget: options.forgetAccount });
  }

  /**
   * Install the host's latest account ask now, if it is still owed, without sending anything. An
   * ask made while sharing was off cannot be installed then (a sign-out with the switch off), so it
   * waits for the next flush. A host turning sharing back on calls this before recording the
   * choice: otherwise the choice would wait unattributed beside the owed sign-out, which then drops
   * it as possibly the departed account's use (ISS-0113). The same step a flush takes first.
   */
  settleAccount(): Promise<void> {
    return this.run(async () => {
      if (!this.confirmed) await this.establish(true);
      // A sign-in hold that spans a permission change (made while sharing was off, or still waiting
      // for its identity when sharing went off) is tagged under the earlier origin. Tag it under the
      // permission now in force, or the identity confirmed later would not own what waits under it.
      if (this.heldAccount !== null) await this.recordHold(this.heldAccount, null);
    });
  }

  /** The account this device is signed in as for analytics, or null: the account it is held for,
   * else the account whose identity it reports under. Never sent; a host re-identifies with it
   * when sharing is turned back on (a new origin needs its own identity). */
  accountInForce(): Promise<string | null> {
    return this.run(async () => {
      // A sign-out owed (asked, or not yet installed) means nobody: never re-identify past it.
      if (this.lastAsked === null || this.pending?.account === null) return null;
      if (this.heldAccount !== null) return this.heldAccount;
      const state = await this.read();
      return state && state.userId !== null ? state.accountRef : null;
    });
  }

  /**
   * `observation` if it is still current; otherwise a fresh observation in its place, but only when
   * nothing fenced it except confirmations that left its owner as it was, and the permission is the
   * very one it was observed under. Else null: the work is dropped, as before. Those confirmations
   * are sign-outs that let go of nobody (no one reported as, no sign-in held or being confirmed,
   * nothing forgotten), and a fresh start's hold continued by the identity already stored for that
   * same account (nothing forgotten, nothing changed between the hold and the identity).
   *
   * A background woken by a Still screen confirms the account at its start; that confirmation
   * fences everything observed before it, including the screen's own `opened`, which then could
   * never be sent (ISS-0115 signed out, ISS-0127 signed in). Such work can belong to no one but this
   * anonymous device, or the identity this install already reported as, so it is kept. Any other
   * change since it was observed (a sign-in, a sign-out of someone, another identity, a deletion,
   * sharing turned off or on) still drops it.
   */
  async revive(observation: AnalyticsObservation | null): Promise<AnalyticsObservation | null> {
    if (!observation) return null;
    if (await this.observationCurrent(observation)) return observation;
    let stamp = observation.stamp;
    for (const fence of this.sameOwnerFences) if (sameStamp(stamp, fence.before)) stamp = fence.after;
    if (stamp === observation.stamp || !sameStamp(stamp, this.stamp())) return null;
    const now = await this.captureObservation();
    return now &&
      sameStamp(now.stamp, stamp) &&
      samePermission(now.permission, observation.permission) &&
      (await this.observationCurrent(now))
      ? now
      : null;
  }

  /** Whether a sign-out confirmed now would let go of nobody: no one is reported as, no hold is in
   * force (in memory or the one saved before a restart) and no sign-in is being confirmed. False
   * when the state cannot be read. The Safari host asks it before keeping work whose account
   * check a newer check overtook (ISS-0115): only signed-out work may be kept then. */
  lettingGoOfNobody(): Promise<boolean> {
    return this.run(async () => {
      const state = await this.read();
      return (
        !!state &&
        state.userId === null &&
        this.heldNow(state) === null &&
        this.heldAccount === null &&
        (this.pending?.account ?? null) === null
      );
    });
  }

  /** The account this install reports as, or null (also when the state cannot be read: work that
   * needs the account, such as the server attach, then does nothing). */
  signedInAs(): Promise<string | null> {
    return this.run(async () => (await this.read())?.userId ?? null);
  }

  /** For the device-erasure service only, never the envelope: the last anonymous id index used
   * under `origin`, or null when it is not known: the state is unreadable, belongs to another
   * origin, has no valid index, or its anonymous id is not the one derived at that index. The caller
   * then erases every index (it never guesses 0). */
  erasureIndex(origin: string): Promise<number | null> {
    return this.run(async () => {
      const state = await this.read();
      if (!state || state.anonIndex === null) return null;
      if (state.permission?.origin !== origin && state.stoppedOrigin !== origin) return null;
      if (state.anonId !== null) {
        try {
          if (state.anonId.toLowerCase() !== (await deriveAnonymousId(origin, state.anonIndex))) return null;
        } catch {
          return null;
        }
      }
      return state.anonIndex;
    });
  }

  /** A snapshot of the account generation and consent epoch, for work that waits and then acts. */
  stamp(): AnalyticsStamp {
    return { generation: this.generation, epoch: this.epoch, holds: this.holds };
  }

  /** Whether nothing about the account or sharing has changed since `stamp`. The one exception is
   * the held account's own identity continuing its hold: work asked under that hold stays current. */
  isCurrent(stamp: AnalyticsStamp): boolean {
    if (stamp.epoch !== this.epoch) return false;
    if (stamp.generation === this.generation) return true;
    const continued = this.continued;
    return (
      continued !== null &&
      continued.generation === this.generation &&
      stamp.generation === this.generation - 1 &&
      stamp.holds !== undefined &&
      stamp.holds >= continued.holds
    );
  }

  /** Optional server work shares the same synchronous revocation/account fence as batching. */
  cancellationSignal(): AbortSignal {
    return this.scopeAbort.signal;
  }

  // ── Sending ──────────────────────────────────────────────────────────────────────────────────

  /** Capture eligibility at observation time, before any native/startup wait. */
  async captureObservation(): Promise<{
    readonly stamp: ReturnType<AnalyticsClient["stamp"]>;
    readonly permission: AnalyticsPermission;
  } | null> {
    const stamp = this.stamp();
    const permission = await this.readPermission();
    return permission && this.isCurrent(stamp) ? { stamp, permission } : null;
  }
  /** Like `captureObservation`, but kept even when something changed while the permission was read:
   * only for `revive`, which keeps it solely when that change let go of nobody. */
  async observe(): Promise<AnalyticsObservation | null> {
    const stamp = this.stamp();
    const permission = await this.readPermission();
    return permission ? { stamp, permission } : null;
  }

  /** Collect checkout proof only under the current usage origin and any separate purchase grant. */
  async observeCheckoutMeasurement(): Promise<AnalyticsObservation | null> {
    if (!this.enabled) return null;
    const observation = await this.observe();
    if (!observation || (this.deps.purchaseDataAllowed && !(await this.checkPurchaseDataGrant()))) return null;
    return this.revive(observation);
  }

  async observationCurrent(
    observation: Awaited<ReturnType<AnalyticsClient["captureObservation"]>>,
  ): Promise<boolean> {
    return (
      !!observation &&
      this.isCurrent(observation.stamp) &&
      samePermission(observation.permission, await this.readPermission()) &&
      this.isCurrent(observation.stamp)
    );
  }

  /** Send what is queued, once the account is confirmed. Keeps events on a network or server
   * failure so the next flush retries them, with the person they were given. */
  flush(observation?: AnalyticsObservation): Promise<void> {
    // The epoch this flush was asked under. A cancellation between now and its turn (an account
    // forgotten, sharing switched off) means it must send nothing when it runs (rule 1).
    const epoch = observation?.stamp.epoch ?? this.epoch;
    return this.run(async () => {
      if (
        epoch !== this.epoch ||
        (observation && !this.isCurrent(observation.stamp))
      )
        return; // cancelled work must not change attribution either
      // A confirmation that failed on storage is tried again here, so reporting resumes on its own
      // once the store recovers, without waiting for the host to confirm again (rule 3).
      if (!this.confirmed) await this.establish(true);
      if (!this.confirmed || epoch !== this.epoch) return; // rule 4; rule 1
      if (!(await this.dropForgotten())) return; // rule 2: a forgotten account's events never leave
      for (;;) {
        if (!(await this.allowed(observation?.permission))) return;
        const state = await this.read();
        if (!state) return;
        const queue = await this.retireObsolete(state.accountGeneration);
        if (!queue || epoch !== this.epoch) return;
        const batch = queue
          .filter(
            (e) =>
              !e.attributeLater &&
              e.accountGeneration === state.accountGeneration &&
              samePermission(e.permission ?? null, this.permission),
          )
          .slice(0, BATCH_SIZE);
        if (batch.length === 0) return;
        // Sharing is re-read immediately before every request; `post` re-checks cancellation.
        if (!(await this.allowed())) return;
        if ((await this.post(batch, epoch)) === "retry") return;
        // Sent, or rejected as malformed (retrying a 400 forever would block the queue).
        const sent = new Set(batch.map((e) => e.uuid));
        // Storage that will not take the write would hand back the same batch forever.
        const remaining = await this.loadQueue();
        if (remaining === null || !(await this.writeQueue(remaining.filter((e) => !sent.has(e.uuid))))) return;
        if ((await this.readQueue()).some((e) => sent.has(e.uuid))) return;
      }
    });
  }

  /** Drop everything waiting to be sent: the person turned analytics off. */
  clearQueue(retireOrigin = true): Promise<void> {
    this.cancel();
    return this.run(() => this.discardQueue(retireOrigin));
  }

  /** A choice/context change fences already waiting work synchronously, before persistence. */
  permissionChanged(): void {
    this.cancel();
    this.permission = null;
  }

  /** Existing trusted server-attach seam uses the same permission/capability boundary. */
  canReport(): Promise<boolean> {
    return this.run(() => this.allowed());
  }

  /** Compatibility with older hosts: withdrawal only stops and clears, with no farewell. */
  sendOptOut(_timeoutMs = 3_000): Promise<void> {
    // Compatibility with old hosts: stop and clear only; withdrawal never authorizes a farewell.
    return this.clearQueue();
  }

  // ── internals ────────────────────────────────────────────────────────────────────────────────

  protected run<T>(op: () => Promise<T>): Promise<T> {
    const next = this.chain.then(op, op);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Synchronous: stop a running flush before its next request, abandon its request, and fence
   * every flush and opt-out asked for before this moment (they check the epoch at their turn). */
  private cancel(): void {
    this.epoch += 1;
    this.inflight?.abort();
    this.scopeAbort.abort();
    this.scopeAbort = new AbortController();
  }

  protected trackMarked<E extends AnalyticsEventName>(
    marker: string,
    value: string,
    name: E,
    props: AnalyticsEventProps<E>,
    options: TrackOptions,
  ): Promise<string | undefined> {
    // Only the dedicated producers can request a per-account marker.
    if (OFFER_ANALYTICS_ENABLED && value !== ACCOUNT_MARKER && (name === "trial_started" || name === "experiment_exposed")) return Promise.resolve(undefined);
    const requested = options.observation?.stamp ?? this.stamp();
    const admission = options.observation
      ? Promise.resolve(options.observation.permission)
      : this.readPermission();
    const event = canonicalEvent(name, props);
    return this.run(async () => {
      const permission = await admission;
      if (
        !event ||
        !isAppClientEvent(event.name) ||
        !permission ||
        !this.isCurrent(requested) ||
        !(await this.allowed(permission))
      )
        return;
      const state = await this.read();
      // Reuse durable markers without retaining a person or account identifier.
      if (OFFER_ANALYTICS_ENABLED && value === ACCOUNT_MARKER) {
        if (!this.confirmed || !state || (name === "trial_started" && !state.userId)) return;
        value = String(state.accountGeneration);
      }
      if (!state || state.daily[marker] === value) return;
      // The event first, the marker only once it is safely queued: a marker must never stand for
      // an event that was lost, and a host clears its own record (a pending install) on the marker.
      const timestamp = await this.enqueue(event.name, event.props, options, requested, permission);
      if (!timestamp) return;
      // Re-read rather than overwrite newer lifecycle or erasure state with the marker snapshot.
      const latest = await this.read();
      if (latest && this.isCurrent(requested) && (await this.allowed(permission)))
        await this.write({
          ...latest,
          daily: { ...latest.daily, [marker]: value },
        });
      return timestamp;
    });
  }

  /** Install the account named by a confirmation. False when the change could not be saved. A
   * forgotten account is recorded as such here, durably, before its events are dropped
   * (`dropForgotten`), so the drop is owed even if this process ends first. */
  private async installAccount(
    account: ConfirmedAccount,
    options: ConfirmOptions,
  ): Promise<boolean> {
    const state = await this.read();
    // Who is signed in cannot be known: nothing changes, the confirmation stands withdrawn, and the
    // ask (a forget included: its sends are already fenced) is tried again before the next send.
    if (!state) return false;
    if (state.userId !== account && state.accountGeneration === Number.MAX_SAFE_INTEGER) {
      this.blocked = true;
      return false;
    }
    if (account !== null) {
      const accountRef = options.accountId?.toLowerCase() ?? null;
      if (state.userId === account && state.accountRef === accountRef) return true;
      const saved = await this.saveAccount({
        ...state,
        userId: account,
        accountRef,
        identifiedAs: null,
        accountGeneration: state.userId === account ? state.accountGeneration : state.accountGeneration + 1,
      });
      if (!saved) this.blocked = true;
      return saved;
    }
    if (state.userId === null) return true; // nobody, as before: keep the same anonymous id
    const forgotten =
      options.forget && !state.forgotten.includes(state.userId) ? [...state.forgotten, state.userId] : state.forgotten;
    // The next derived anonymous id under this permission's origin. Past the last index the
    // device stops reporting rather than reuse or invent an id it could not later erase.
    // An unknown index cannot be continued without risking a reused or unerasable id: the sign-out is
    // recorded with no anonymous id and an unknown index, and nothing is sent signed out until a
    // fresh permission starts again at index 0 (see post).
    const anonIndex = state.permission ? (state.anonIndex === null ? null : state.anonIndex + 1) : 0;
    if (anonIndex !== null && anonIndex > ANON_INDEX_LIMIT) {
      this.blocked = true;
      if (options.forget) await this.dropEventsOf(new Set(forgotten));
      return false;
    }
    let anonId: string | null;
    try {
      anonId = state.permission && anonIndex !== null ? await deriveAnonymousId(state.permission.origin, anonIndex) : null;
    } catch {
      this.blocked = true;
      return false;
    }
    const saved = await this.saveAccount({
      ...state,
      userId: null,
      accountRef: null,
      identifiedAs: null,
      anonId,
      anonIndex,
      forgotten,
      accountGeneration: state.accountGeneration + 1,
    });
    if (!saved) {
      this.blocked = true;
      // The forget could not be recorded, so drop what can be dropped now: this process sends
      // nothing more, and the next one should find as little of the account as possible.
      if (options.forget) await this.dropEventsOf(new Set(forgotten));
    }
    return saved;
  }

  /**
   * Drop every event still attributed to a forgotten account, and verify the queue no longer holds
   * one, before anything may be sent (rule 2). False when the queue store refuses to give up the
   * events or to be read: the accounts stay recorded as forgotten and this runs again at the next
   * confirmation or flush, in this process or the next, and nothing is sent until it succeeds.
   */
  private async dropForgotten(): Promise<boolean> {
    const state = await this.read();
    if (!state) return false; // what is owed cannot be known: nothing leaves
    if (state.forgotten.length === 0) return true;
    if (!(await this.dropEventsOf(new Set(state.forgotten)))) return false;
    // Verified gone. If this write fails the drop simply runs again later and finds nothing.
    await this.write({ ...state, forgotten: [] });
    return true;
  }

  /** An acknowledged write is insufficient when storage silently fails to retain it. */
  private async saveAccount(next: ClientState): Promise<boolean> {
    if (!(await this.write(next))) return false;
    const stored = await this.read();
    return (
      !!stored &&
      stored.userId === next.userId &&
      stored.accountRef === next.accountRef &&
      stored.accountGeneration === next.accountGeneration &&
      stored.anonId === next.anonId &&
      stored.anonIndex === next.anonIndex &&
      stored.stoppedOrigin === next.stoppedOrigin &&
      JSON.stringify(stored.forgotten) === JSON.stringify(next.forgotten)
    );
  }

  /** Drop every queued event attributed to one of `gone`, and verify it. False when the queue store
   * refuses to give up the events or to be read (a refused read must not count as "nothing left"). */
  private async dropEventsOf(gone: ReadonlySet<string>): Promise<boolean> {
    const keep = (value: unknown): boolean => {
      if (!value || typeof value !== "object" || Array.isArray(value))
        return false;
      const e = value as Record<string, unknown>;
      if (
        !e.properties ||
        typeof e.properties !== "object" ||
        Array.isArray(e.properties)
      )
        return false;
      const id = (e.properties as Record<string, unknown>).distinct_id;
      if (isAnalyticsId(id)) return !gone.has(id);
      // Keep classifiable unconfirmed work; malformed ownership is never proof of erasure.
      return e.attributeLater === true && parseQueue([value]).length === 1;
    };
    const queue = await this.loadRawQueue();
    if (queue === null) return false;
    if (
      queue.some((e) => !keep(e)) &&
      !(await this.writeQueue(queue.filter(keep)))
    )
      return false;
    const remaining = await this.loadRawQueue();
    return remaining !== null && remaining.every(keep);
  }

  /** Already-attributed events cannot acquire a later account; verify their durable retirement. */
  private async retireObsolete(
    generation: number,
  ): Promise<QueuedEvent[] | null> {
    const queue = await this.loadQueue();
    if (!queue) return null;
    const obsolete = (e: QueuedEvent) =>
      !e.attributeLater && e.accountGeneration !== generation;
    if (!queue.some(obsolete)) return queue;
    if (!(await this.writeQueue(queue.filter((e) => !obsolete(e)))))
      return null;
    const remaining = await this.loadQueue();
    return remaining && !remaining.some(obsolete) ? remaining : null;
  }

  /** Give every waiting unattributed event the person now installed, in storage (rule 2). */
  private async attributeWaiting(): Promise<boolean> {
    const stamp = this.stamp();
    const permission = this.permission;
    if (!permission || !(await this.allowed(permission))) return false;
    const queue = await this.loadQueue();
    if (queue === null) return false;
    if (!queue.some((e) => e.attributeLater)) return true;
    const identity = await this.identity();
    if (!identity) return false;
    const state = await this.read();
    if (!state || !this.isCurrent(stamp) || !(await this.allowed(permission))) return false;
    const signedIn = state.userId !== null;
    const distinctId = state.userId ?? this.anonymousId(state, identity);
    if (
      !(await this.writeQueue(
        queue.map((e) => {
          if (!e.attributeLater) return e;
          return {
            event: e.event,
            uuid: e.uuid,
            timestamp: e.timestamp,
            permission: e.permission,
            accountGeneration: state.accountGeneration,
            properties: {
              ...e.properties,
              distinct_id: distinctId,
              signed_in: signedIn,
            },
          };
        }),
      ))
    )
      return false;
    const remaining = await this.loadQueue();
    return (
      remaining !== null &&
      !remaining.some((e) => e.attributeLater) &&
      this.isCurrent(stamp) &&
      (await this.allowed(permission))
    );
  }

  /** Whether reporting may happen now. Fails closed, and when sharing turns out to be off (it can
   * be withdrawn outside Still: Firefox's add-on manager, the Apple app's switch) anything still
   * waiting is discarded. */
  private async readPermission(): Promise<AnalyticsPermission | null> {
    return (await this.readAuthority()).granted;
  }

  private async readAuthority(): Promise<{
    raw: AnalyticsPermission | null;
    granted: AnalyticsPermission | null;
  }> {
    try {
      const [value, enabled] = await Promise.all([
        this.deps.permission?.(),
        this.deps.consent().catch(() => false),
      ]);
      const permission = readAnalyticsPermission(value);
      return {
        raw: permission,
        granted:
          privacyPolicyReady(this.deps.privacyPolicy) &&
          enabled === true &&
          permission?.state === "granted" &&
          permission.version === this.deps.privacyPolicy?.permissionVersion
            ? permission
            : null,
      };
    } catch {
      return { raw: null, granted: null };
    }
  }

  protected async allowed(expected?: AnalyticsPermission): Promise<boolean> {
    if (!this.configured || this.blocked) return false;
    const stamp = this.stamp();
    const authority = await this.readAuthority();
    const permission = authority.granted;
    if (!this.isCurrent(stamp)) return false;
    if (!permission) {
      this.cancel();
      this.permission = null;
      await this.discardQueue(authority.raw ?? false);
      return false;
    }
    if (expected && !samePermission(expected, permission)) return false;
    const state = await this.read();
    if (!state || !this.isCurrent(stamp)) return false;
    if (state.stoppedOrigin === permission.origin) {
      await this.discardQueue();
      return false;
    }
    if (state.stopPending || !samePermission(state.permission, permission)) {
      // Retire legacy/previous-permission waiting data before installing a fresh lifecycle.
      if (!(await this.write({ ...state, stopPending: true }))) {
        this.blocked = true;
        return false;
      }
      if (!(await this.writeQueue([])) || !(await this.queueCleared())) return false;
      if (!this.isCurrent(stamp) || !samePermission(permission, await this.readPermission())) return false;
      if (
        !(await this.write({
          ...state,
          permission,
          stopPending: false,
          identifiedAs: null,
          daily: {},
          anonId: permission.provider.anonymousId,
          anonIndex: 0,
        }))
      )
        return false;
      const installed = await this.read();
      if (!installed || installed.stopPending || !samePermission(installed.permission, permission)) return false;
    }
    this.permission = permission;
    return this.isCurrent(stamp);
  }

  /** Verify raw queue removal and retain minimal stopped-origin authority. */
  private async discardQueue(
    retire: boolean | AnalyticsPermission = true,
  ): Promise<void> {
    const state = await this.read();
    const waiting = await this.loadRawQueue(true);
    const endedOrigin =
      retire === true
        ? state?.permission?.origin
        : typeof retire === "object"
          ? retire.state === "stopped"
            ? retire.origin
            : state?.permission && !samePermission(retire, state.permission)
              ? state.permission.origin
              : null
          : null;
    const stoppedOrigin = endedOrigin ?? state?.stoppedOrigin;
    // Undecided installs do not allocate optional state, identity or an empty backlog.
    if (
      state &&
      !state.permission &&
      !state.stopPending &&
      state.userId === null &&
      state.identifiedAs === null &&
      state.forgotten.length === 0 &&
      waiting?.length === 0
    )
      return;
    if (
      !state ||
      !(await this.write({
        ...state,
        stopPending: true,
        identifiedAs: null,
        stoppedOrigin: stoppedOrigin ?? null,
      }))
    ) {
      this.blocked = true;
      return;
    }
    if (!(await this.writeQueue([])) || !(await this.queueCleared())) return;
    await this.write({
      ...state,
      permission: endedOrigin ? null : state.permission,
      stopPending: false,
      identifiedAs: null,
      stoppedOrigin: stoppedOrigin ?? null,
    });
  }

  /** This install's ids, refusing anything that is not a Still id. */
  private async identity(): Promise<AnalyticsIdentity | null> {
    try {
      const identity = await this.deps.identity();
      if (!isAnalyticsId(identity.installId) || !isAnalyticsId(identity.anchorId)) return null;
      return identity;
    } catch {
      return null;
    }
  }

  /** The state, or null when the store refuses to answer. Never an empty state in its place: a
   * reader that took "unreadable" for "nothing there" would send what is owed a drop, and a writer
   * that built on it would erase the account and the record of that debt. */
  protected async read(): Promise<ClientState | null> {
    try {
      return parseState(await this.deps.store.get(STATE_KEY));
    } catch {
      return null;
    }
  }

  private async write(state: ClientState): Promise<boolean> {
    try {
      await this.deps.store.set(STATE_KEY, state);
      return true;
    } catch {
      return false; // A failed write costs these events, never a working surface.
    }
  }

  private get queueStore(): AnalyticsKeyValue {
    return this.deps.queueStore ?? this.deps.store;
  }

  /** The queue, or null when the queue store refuses to answer (a drop must not count that as empty). */
  private async loadQueue(): Promise<QueuedEvent[] | null> {
    try {
      return parseQueue(await this.queueStore.get(QUEUE_KEY));
    } catch {
      return null;
    }
  }

  private async readQueue(): Promise<QueuedEvent[]> {
    return (await this.loadQueue()) ?? [];
  }

  /** Erasure verification examines the raw store; malformed entries must not look deleted. */
  private async queueCleared(): Promise<boolean> {
    try {
      const value = await this.queueStore.get(QUEUE_KEY);
      return Array.isArray(value) && value.length === 0;
    } catch {
      return false;
    }
  }

  /** False when the queue store refused the write. */
  private async writeQueue(queue: readonly unknown[]): Promise<boolean> {
    try {
      await this.queueStore.set(QUEUE_KEY, queue.slice(-MAX_QUEUE));
      return true;
    } catch {
      return false; // A failed write costs these events, never a working surface.
    }
  }

  /** Inspect all raw records. Only allocation preflight accepts missing-key null as empty;
   * erasure verification must not take it as proof that a purge was persisted. */
  private async loadRawQueue(allocationPreflight = false): Promise<unknown[] | null> {
    try {
      const value = await this.queueStore.get(QUEUE_KEY);
      return value === undefined || (allocationPreflight && value === null)
        ? []
        : Array.isArray(value)
          ? value
          : [value];
    } catch {
      return null;
    }
  }

  /** Queue one event. False when the queue store refused it. */
  private async push(
    event: QueuedEvent,
    options: TrackOptions = {},
  ): Promise<boolean> {
    const stamp = this.stamp();
    const permission = this.permission;
    if (!permission) return false;
    const state = await this.read();
    if (!state) return false;
    if (event.attributeLater && !(await this.heldRecorded(state))) return false;
    const queue = await this.loadQueue();
    if (
      queue === null ||
      !this.isCurrent(stamp) ||
      !(await this.allowed(permission)) ||
      (OFFER_ANALYTICS_ENABLED && event.event === "manage_subscriptions_opened" && requiresPurchaseGrant(this.deps) &&
        (!(await this.checkPurchaseDataGrant()) || !this.isCurrent(stamp))) ||
      !(await this.writeQueue(
        bounded(
          event.attributeLater ? withoutStaleWaiting(queue, this.deps.now()) : queue,
          { ...event, permission, accountGeneration: state.accountGeneration },
        ),
      ))
    )
      return false;
    if (
      !(await this.loadQueue())?.some(
        (stored) => stored.uuid === event.uuid && samePermission(stored.permission ?? null, permission),
      )
    )
      return false;
    if (!options.quiet) this.scheduleFlush();
    return true;
  }

  private timestamp(options: TrackOptions): string {
    // Earlier install/setup evidence is not an eligible post-consent action.
    const at = this.deps.now();
    if (!options.quiet) return new Date(at).toISOString();
    const day = localMidnightIso(at);
    const floor = options.notBefore;
    return floor !== undefined && floor >= Date.parse(day) && floor <= at ? new Date(floor + 1).toISOString() : day;
  }

  /** The anonymous id this install reports under while signed out. */
  private anonymousId(state: ClientState, identity: AnalyticsIdentity): string {
    return state.anonId ?? identity.anchorId;
  }

  /** The properties every product event carries. */
  private envelope(
    state: ClientState,
    identity: AnalyticsIdentity,
    plan?: AnalyticsPlan,
  ): Record<string, unknown> {
    const { surface, appVersion } = this.deps;
    return {
      distinct_id: state.userId ?? this.anonymousId(state, identity),
      $device_id: this.permission!.provider.deviceId,
      $lib: "still",
      // Location is never derived from the connection (the privacy label declares none).
      $geoip_disable: true,
      surface,
      store: storeForSurface(surface),
      ...(isDeviceClass(this.deps.device) ? { device: this.deps.device } : {}),
      app_version: appVersion,
      ...(this.deps.envelope?.os && ANALYTICS_OS.includes(this.deps.envelope.os) ? { os: this.deps.envelope.os } : {}),
      ...(this.deps.envelope?.build_channel && ANALYTICS_BUILD_CHANNELS.includes(this.deps.envelope.build_channel)
        ? { build_channel: this.deps.envelope.build_channel }
        : {}),
      ...(isVersion(this.deps.envelope?.rule_version) ? { rule_version: this.deps.envelope!.rule_version } : {}),
      ...(plan !== undefined && ANALYTICS_PLANS.includes(plan) ? { plan } : {}),
    };
  }

  /** Queue one product event. Return the timestamp of the admitted event. */
  private async enqueue(
    name: string,
    props: Record<string, boolean | string>,
    options: TrackOptions = {},
    requested = this.stamp(),
    permission = this.permission,
  ): Promise<string | undefined> {
    if (!permission || !this.isCurrent(requested) || !(await this.allowed(permission))) return;
    if (OFFER_ANALYTICS_ENABLED && name === "manage_subscriptions_opened" && requiresPurchaseGrant(this.deps) && !(await this.checkPurchaseDataGrant())) return;
    const identity = await this.identity();
    if (!identity || !this.isCurrent(requested) || !(await this.allowed(permission))) return;
    const state = await this.read();
    if (!state || !this.isCurrent(requested)) return;
    const plan = this.deps.plan ? await this.eventPlan(state) : undefined;
    const scope = options.checkoutScope;
    if (scope && (!this.confirmed || state.accountRef?.toLowerCase() !== scope.accountId.toLowerCase() ||
        !(await scope.current().catch(() => false)) ||
        (this.deps.purchaseDataAllowed && !(await this.checkPurchaseDataGrant())))) return;
    if (!this.isCurrent(requested) || !(await this.allowed(permission)) || !this.isCurrent(requested)) return;
    const { distinct_id: distinctId, ...common } = this.envelope(state, identity, plan);
    const timestamp = this.timestamp(options);
    const queued = await this.push({
      event: name,
      uuid: this.deps.uuid(),
      timestamp,
      ...(!this.confirmed ? { attributeLater: true as const } : {}),
      properties: this.confirmed
        ? { ...props, ...common, distinct_id: distinctId, signed_in: state.userId !== null }
        : { ...props, ...common },
    }, options);
    return queued ? timestamp : undefined;
  }

  private async eventPlan(state: ClientState): Promise<AnalyticsPlan | undefined> {
    // Capture once, before any host read. Undefined is an unconfirmed account, not signed out.
    const account = this.heldAccount ?? (this.confirmed &&
      (state.userId === null || state.accountRef !== null) ? state.accountRef : undefined);
    try {
      if (this.deps.purchaseDataAllowed && !(await this.checkPurchaseDataGrant())) return;
      const plan = await this.deps.plan?.(account);
      if (plan !== undefined && this.deps.purchaseDataAllowed && !(await this.checkPurchaseDataGrant())) return;
      return plan;
    } catch {
      // Access is unknown if its observation failed.
    }
  }

  private async checkPurchaseDataGrant(): Promise<boolean> {
    try {
      return (await this.deps.purchaseDataAllowed?.()) === true;
    } catch {
      return false;
    }
  }

  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    const schedule = this.deps.schedule ?? ((run, ms) => void setTimeout(run, ms));
    schedule(() => {
      this.flushScheduled = false;
      void this.flush();
    }, FLUSH_DELAY_MS);
  }

  /** One request, for a caller that was asked under `epoch`. Refused, synchronously and before
   * anything else, when a cancellation has overtaken that caller since: this is the last check
   * before the network, after every awaited read a caller does (rule 1). */
  private async post(
    batch: readonly QueuedEvent[],
    epoch: number,
    canonicalApple = false,
  ): Promise<"done" | "retry"> {
    const permission = this.permission;
    if (epoch !== this.epoch || !permission || !(await this.allowed(permission)) || epoch !== this.epoch)
      return "retry";
    const state = await this.read();
    if (!state || epoch !== this.epoch) return "retry";
    const oldest = this.deps.now() - MAX_EVENT_AGE_MS;
    let outbound = batch.flatMap((event) => {
      if (!samePermission(event.permission ?? null, permission) || (!isAppClientEvent(event.event) &&
        !(canonicalApple && ["purchase_recorded", "purchase_refunded"].includes(event.event)))) return [];
      const props = event.properties;
      const envelopeKeys = [
        "distinct_id",
        "$device_id",
        "$lib",
        "$geoip_disable",
        "surface",
        "store",
        "device",
        "app_version",
        "signed_in",
        "os",
        "build_channel",
        "rule_version",
        "plan",
      ];
      const specific = Object.fromEntries(
        Object.entries(props).filter(([key]) => !envelopeKeys.includes(key)),
      );
      if (
        !validateEvent(event.event, specific) ||
        !isAnalyticsId(event.uuid) ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(
          event.timestamp,
        ) ||
        !Number.isFinite(Date.parse(event.timestamp)) ||
        Date.parse(event.timestamp) < oldest ||
        (state.userId === null && state.anonIndex === null) ||
        !isAnalyticsId(props.distinct_id) ||
        (state.accountRef !== null && String(props.distinct_id).toLowerCase() === state.accountRef) ||
        !isAnalyticsId(props.$device_id) ||
        props.$device_id !== permission.provider.deviceId ||
        props.distinct_id !== (state.userId ?? state.anonId ?? permission.provider.anonymousId) ||
        props.signed_in !== (state.userId !== null) ||
        props.$lib !== "still" ||
        props.$geoip_disable !== true ||
        props.surface !== this.deps.surface ||
        props.store !== storeForSurface(this.deps.surface) ||
        !isVersion(props.app_version) ||
        (props.device !== undefined && !isDeviceClass(props.device)) ||
        (props.signed_in !== undefined && typeof props.signed_in !== "boolean") ||
        (props.os !== undefined && !(ANALYTICS_OS as readonly unknown[]).includes(props.os)) ||
        (props.build_channel !== undefined &&
          !(ANALYTICS_BUILD_CHANNELS as readonly unknown[]).includes(
            props.build_channel,
          )) ||
        (props.rule_version !== undefined && !isVersion(props.rule_version)) ||
        (props.plan !== undefined && !(ANALYTICS_PLANS as readonly unknown[]).includes(props.plan))
      )
        return [];
      // Strip all private permission/origin data; validate persisted records again at actual send.
      return [
        {
          event: event.event,
          uuid: event.uuid,
          timestamp: event.timestamp,
          // PostHog reads a custom exposure's arm from $feature/<flag>. Derive it only
          // after the closed event has passed validation, never from a producer key.
          properties: OFFER_ANALYTICS_ENABLED && event.event === "experiment_exposed"
            ? { ...props, [`$feature/${FLAG_KEYS[specific.experiment as Experiment]}`]: specific.variant }
            : props,
        },
      ];
    });
    if (outbound.length === 0) return "done";
    if (!samePermission(permission, await this.readPermission()) || epoch !== this.epoch) return "retry";
    const hasPurchaseOutcome = outbound.some(carriesPurchaseOutcome);
    const hasPlan = outbound.some((event) => event.properties.plan !== undefined);
    if (this.deps.purchaseDataAllowed && (hasPurchaseOutcome || hasPlan)) {
      // One final Firefox read covers both usage and purchase data. An interrupted queue
      // repair must finish before a later grant can send anything it was meant to remove.
      const permitted = !(hasPurchaseOutcome && this.checkoutDataDropOwed) &&
        await this.checkPurchaseDataGrant();
      if (epoch !== this.epoch) return "retry";
      if (!permitted) {
        if (hasPurchaseOutcome) {
          this.checkoutDataDropOwed = true;
          const queued = await this.loadQueue();
          if (!queued || epoch !== this.epoch ||
              !(await this.writeQueue(withoutPurchaseOutcomes(queued)))) return "retry";
          const persisted = await this.loadQueue();
          if (!persisted || persisted.some(carriesPurchaseOutcome) || epoch !== this.epoch) return "retry";
          this.checkoutDataDropOwed = false;
          outbound = withoutPurchaseOutcomes(outbound);
          if (!outbound.length) return "done";
        }
        if (hasPlan) {
          outbound = outbound.map(({ properties: { plan: _plan, ...properties }, ...event }) =>
            ({ ...event, properties }));
        }
        if (!samePermission(permission, await this.readPermission()) || epoch !== this.epoch) return "retry";
      }
    }
    const host = this.deps.config.host!.trim().replace(/\/+$/, "");
    // Every request is bounded, and abandonable: switching sharing off aborts it (cancel), so a
    // stuck network can never hold the queue, the switch, or anything behind them.
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    this.inflight = controller;
    const timer = setTimeout(() => controller?.abort(), REQUEST_TIMEOUT_MS);
    const aborted = new Promise<never>((_, reject) =>
      controller?.signal.addEventListener(
        "abort",
        () => reject(new Error("aborted")),
        { once: true },
      ),
    );
    try {
      const response = await Promise.race([
        this.deps.fetch(`${host}/batch/`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            api_key: this.deps.config.key!.trim(),
            batch: outbound,
          }),
          signal: controller?.signal,
        }),
        aborted,
      ]);
      if (response.ok) return "done";
      // A request PostHog will never accept: drop it rather than block everything behind it.
      if (response.status === 400 || response.status === 413) return "done";
      return "retry";
    } catch {
      return "retry";
    } finally {
      clearTimeout(timer);
      if (this.inflight === controller) this.inflight = null;
    }
  }
}

function requiresPurchaseGrant(deps: FinancialSurface): boolean {
  return deps.purchaseDataAllowed !== undefined || deps.surface === "firefox" || deps.surface === "firefox-android";
}

type FinancialSurface = Pick<AnalyticsClientDeps, "surface" | "purchaseDataAllowed">;
export type GuardedSurface = { readonly surface: Exclude<AnalyticsSurface, "firefox" | "firefox-android"> }
  | { readonly purchaseDataAllowed: NonNullable<AnalyticsClientDeps["purchaseDataAllowed"]> };
export type InactiveSurface = { readonly permission?: never; readonly privacyPolicy?: never; readonly plan?: never };

/** Never snapshot the Firefox permission reader. A queued purchase must still lose its
 * financial fields if the reader disappears or the grant changes before delivery. */
export function withPurchaseGuard<T extends FinancialSurface>(deps: T): T & GuardedSurface {
  if (!requiresPurchaseGrant(deps)) return deps as T & GuardedSurface;
  // Inherit the live surface and device getters. Platform detection can settle after startup.
  return Object.create(deps, {
    purchaseDataAllowed: { value: async () => (await deps.purchaseDataAllowed?.()) === true },
  });
}

/** Offer methods live only on the client selected by trial-capable hosts. */
export class AnalyticsClient extends AnalyticsQueue {
  constructor(deps: AnalyticsClientDeps) {
    super(withPurchaseGuard(deps));
  }

  /** The trial host supplies its verified start reply and the observation from before the request.
   * A successful reread returns started=false and must never count as a second grant. */
  async trackTrialStarted(reply: unknown, where: AnalyticsWhere, observation: AnalyticsObservation | null): Promise<void> {
    if (!OFFER_ANALYTICS_ENABLED || !observation || !newProductionTrial(reply) || this.deps.envelope?.build_channel === "test") return;
    const report = () => this.trackMarked("trial_started", ACCOUNT_MARKER, "trial_started", { where }, { observation });
    if (!this.confirmed && this.heldAccount && this.isCurrent(observation.stamp)) {
      // Wait outside the queue for this hold only. Keep no grant response, start no
      // identity request, and drop the callback on withdrawal, switch or timeout.
      if (this.trialConfirmation) return;
      const holder = this.heldAccount;
      const scope = this.cancellationSignal();
      const abandon = () => finish();
      const wait = 15_000;
      const expires = this.deps.now() + wait;
      const timer = setTimeout(abandon, wait);
      const finish = (account?: string) => {
        clearTimeout(timer);
        scope.removeEventListener("abort", abandon);
        this.trialConfirmation = undefined;
        if (account === holder && !scope.aborted && this.deps.now() < expires && this.isCurrent(observation.stamp))
          void report().catch(() => {});
      };
      this.trialConfirmation = finish;
      scope.addEventListener("abort", abandon, { once: true });
      return;
    }
    await report();
  }

  /** Read only the requested flag. No network wait holds the queue or the account switch. */
  async assignedVariant(experiment: Experiment): Promise<Assignment> {
    if (!OFFER_ANALYTICS_ENABLED || !this.enabled || !this.confirmed || this.deps.envelope?.build_channel === "test" ||
        !Object.hasOwn(FLAG_KEYS, experiment)) return CONTROL;
    const observation = await this.captureObservation();
    if (!observation) return CONTROL;
    const subject = await this.run(async () => {
      if (!this.confirmed || !this.isCurrent(observation.stamp) || !(await this.allowed(observation.permission))) return;
      const state = await this.read();
      const id = state?.userId ?? state?.anonId;
      if (!state || !isAnalyticsId(id) || (state.userId === null && state.anonIndex === null) ||
          state.accountRef === id.toLowerCase() || state.forgotten.length || state.heldFor !== null) return;
      return id;
    });
    if (!subject || !(await this.observationCurrent(observation)) || !this.confirmed) return CONTROL;

    const key = FLAG_KEYS[experiment];
    const host = this.deps.config.host!.trim().replace(/\/+$/, "");
    const scope = this.cancellationSignal();
    const controller = new AbortController();
    const abort = () => controller.abort();
    scope.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, 1500);
    const aborted = new Promise<never>((_, reject) =>
      controller.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
    );
    try {
      const request = this.deps.fetch(`${host}/flags?v=2`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "omit", referrerPolicy: "no-referrer", redirect: "error",
        body: JSON.stringify({
          api_key: this.deps.config.key!.trim(), distinct_id: subject,
          flag_keys_to_evaluate: [key], geoip_disable: true,
        }),
        signal: controller.signal,
      });
      const response = await Promise.race([request, aborted]);
      if (!response.ok) return CONTROL;
      const body = await Promise.race([response.json(), aborted]);
      const flag = body?.flags?.[key];
      const variant: unknown = flag?.variant;
      if (body?.errorsWhileComputingFlags !== false || flag?.enabled !== true ||
          !validateEvent("experiment_exposed", { experiment, variant }) ||
          !(await this.observationCurrent(observation)) || !this.confirmed || controller.signal.aborted) return CONTROL;
      const props = { experiment, variant: variant as Variant };
      return {
        variant: props.variant,
        exposed: async () => {
          await this.trackMarked(`experiment:${experiment}`, ACCOUNT_MARKER, "experiment_exposed", props, { observation });
        },
      };
    } catch {
      return CONTROL;
    } finally {
      clearTimeout(timer);
      scope.removeEventListener("abort", abort);
    }
  }
}
