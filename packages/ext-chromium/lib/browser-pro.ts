import {
  browserProOwnership,
  proAccessVerdict,
  type BrowserProOwnership,
} from "@still/core/ui/v3/pro-access-verdict";
import type { AccessRecheck, UiAnalytics, UiCheckout, UiController } from "@still/core/ui";
import type { RestoreStatusCardProps } from "@still/core/ui/v3/extension-settings-presentation";
import type { DataPermission } from "@still/core/ui/data-permission";
import { isWebPlanTerm, type PlanCheckout, type WebPlanTerm } from "./checkout-plan.js";
import { fetchWebPlanQuote, type WebPlanPrices } from "./still-pro-price.js";
import type { CheckoutReturnObservation } from "./analytics.js";

// The Chrome and Firefox settings page's Still Pro card in paid-tier builds. Plan checkout
// requires a fresh server price matching the displayed amount. The earlier lifetime-only
// host keeps its checkout and Restore behavior. Imported by the lazily loaded paid
// Settings chunk (browser-pro-page.svelte.ts, the page-lived flow), which only builds compiled with
// the paid tier on can load.
//
// Authority stays where it was: what the card shows as Still Pro comes from the committed access
// observation (`access.states`), never from a reconcile's own answer. Free blocking, free sync and
// the free controls never wait on anything here.
//
// Bundle note: this module takes no value from modules that only the free-period RestoreSettings
// wrapper uses (such as browser-settings-restore). Builds with the paid tier off still emit this
// card's chunk, unreferenced; sharing a module with RestoreSettings would split it into a new
// chunk and change the shipped V3 settings page. Restore therefore has its own small flow below,
// with the same rules and the same RestoreStatusCard states.

/** Equal to SESSION_MESSAGE_KIND and CHECKOUT_AVAILABLE_ACTION (pinned by test). Spelled here so
 * this page module takes no value from the background's message modules. */
export const BROWSER_PRO_SESSION_KIND = "still:session";
export const BROWSER_PRO_AVAILABLE_ACTION = "checkoutAvailable";

/**
 * A page shown or focused again re-checks at most this often, and not at all while Still Pro shows
 * as owned (the page-open check and Restore still re-check an owner). Coming back from an open
 * checkout always re-checks: that return is when a purchase completes.
 */
export const VISIBLE_RECHECK_SPACING_MS = 30_000;
/**
 * A visible page that showed "Purchased" re-checks quietly when that answer lapses into "verify
 * again" (the background's account evidence lasts some minutes), so the card does not flash
 * "needs to be verified again" with nothing having failed (ISS-0077).
 *
 * While a visible page shows Buy, the short-lived "known none" evidence (about a minute) is
 * renewed shortly before it lapses, so the card does not fall back to "verify again" under a
 * person reading it (ISS-0072). The allowance covers about an hour since the page was last shown
 * or focused, and starts again each time it is; a page left untouched for longer stops asking the
 * server, and showing it again, focusing it or Restore re-checks.
 */
export const KEEP_ALIVE_MS = 45_000;
export const KEEP_ALIVE_LIMIT = 80;
/**
 * ISS-0090: a check that fails while the browser is offline, or within this long after it came
 * back online (the network often answers only after DNS or a sign-in portal settles), is "Still
 * can't check right now", never "verify again" or "can't be bought here".
 */
export const RECONNECT_GRACE_MS = 15_000;
/** After the browser comes back online, what is still waiting on the network asks again after
 * these delays (the first requests often fail). They start within RECONNECT_GRACE_MS. */
export const RECONNECT_RETRY_MS: readonly number[] = Object.freeze([1_000, 3_000, 6_000]);

export interface BrowserProRuntime {
  sendMessage(message: unknown): Promise<unknown>;
}

/** The same choice wxt's `browser` makes: Firefox's `browser`, else Chrome's `chrome`. */
function extensionRuntime(): BrowserProRuntime {
  const scope = globalThis as unknown as {
    browser?: { runtime?: BrowserProRuntime & { id?: string } };
    chrome: { runtime: BrowserProRuntime };
  };
  return scope.browser?.runtime?.id ? scope.browser.runtime : scope.chrome.runtime;
}

/** Whether the background says Buy may be offered. Missing listener, torn worker or any reply
 * but `true` is "no". */
export async function askCheckoutAvailable(runtime: BrowserProRuntime = extensionRuntime()): Promise<boolean> {
  try {
    return (await runtime.sendMessage({ kind: BROWSER_PRO_SESSION_KIND, action: BROWSER_PRO_AVAILABLE_ACTION })) === true;
  } catch {
    return false;
  }
}

/** The background's checkout-pending record, as the session protocol carries it. */
export interface CheckoutPendingLike {
  readonly startedAt?: number;
  readonly tabId?: number;
}

/**
 * The background's checkout-pending record, read and written through the session protocol and
 * awaited (unlike the popup's fire-and-forget setter), so a write has landed before the next read.
 * Its tab is closed on sign-out or an account switch, and supported-site visits reconcile while it
 * exists. The background clears it on a confirmed purchase or a checkout that finished unpaid.
 */
export interface CheckoutPendingStore {
  read(): Promise<CheckoutPendingLike | null>;
  write(pending: CheckoutPendingLike | null): Promise<void>;
}

export function sessionPendingStore(runtime: BrowserProRuntime = extensionRuntime()): CheckoutPendingStore {
  return {
    async read() {
      try {
        const state = (await runtime.sendMessage({ kind: BROWSER_PRO_SESSION_KIND, action: "getState" })) as
          { checkoutPending?: unknown } | null | undefined;
        const pending = state?.checkoutPending;
        return pending && typeof pending === "object" ? (pending as CheckoutPendingLike) : null;
      } catch {
        return null;
      }
    },
    async write(pending) {
      try {
        await runtime.sendMessage({ kind: BROWSER_PRO_SESSION_KIND, action: "setCheckoutPending", pending });
      } catch {
        /* the record is best effort; a lost write only costs the tab close or a visit reconcile */
      }
    },
  };
}

/**
 * The checkout tabs this card opens. A record's tab is trusted only when this browser session
 * remembers opening it for that very record: tab ids restart after a browser restart, so a stale
 * record could otherwise name someone else's tab.
 */
interface CheckoutTab {
  readonly startedAt: number;
  readonly tabId: number;
  readonly term?: WebPlanTerm;
  readonly amountMinor?: number;
}

export interface CheckoutTabs {
  /** Bring the record's checkout tab forward. False when it is gone or not one this card opened. */
  focus(record: CheckoutTab): Promise<boolean>;
  remember(record: CheckoutTab): Promise<void>;
  close(tabId: number): Promise<void>;
}

export const CHECKOUT_TAB_MARK_KEY = "still:pro-checkout-tab";

interface TabsApi {
  storage: { session: { get(key: string): Promise<Record<string, unknown>>; set(items: Record<string, unknown>): Promise<void> } };
  tabs: {
    get(tabId: number): Promise<{ windowId?: number }>;
    update(tabId: number, properties: { active: boolean }): Promise<unknown>;
    remove(tabId: number): Promise<void>;
  };
  windows?: { update(windowId: number, properties: { focused: boolean }): Promise<unknown> };
}

export function extensionCheckoutTabs(api?: TabsApi): CheckoutTabs {
  const resolve = (): TabsApi => {
    if (api) return api;
    const scope = globalThis as unknown as { browser?: TabsApi & { runtime?: { id?: string } }; chrome: TabsApi };
    return scope.browser?.runtime?.id ? scope.browser : scope.chrome;
  };
  return {
    async focus(record) {
      try {
        const tabs = resolve();
        const mark = (await tabs.storage.session.get(CHECKOUT_TAB_MARK_KEY))[CHECKOUT_TAB_MARK_KEY] as
          Partial<CheckoutTab> | undefined;
        if (mark?.tabId !== record.tabId || mark?.startedAt !== record.startedAt ||
            mark.term !== record.term || mark.amountMinor !== record.amountMinor) return false;
        const tab = await tabs.tabs.get(record.tabId);
        await tabs.tabs.update(record.tabId, { active: true });
        // Firefox for Android has no windows API; bringing the tab forward is enough there.
        if (typeof tab.windowId === "number") await tabs.windows?.update(tab.windowId, { focused: true }).catch(() => {});
        return true;
      } catch {
        return false;
      }
    },
    async remember(record) {
      try {
        await resolve().storage.session.set({ [CHECKOUT_TAB_MARK_KEY]: {
          startedAt: record.startedAt, tabId: record.tabId,
          ...(record.term ? { term: record.term, amountMinor: record.amountMinor } : {}),
        } });
      } catch {
        /* without the mark a later Buy opens a fresh tab, as before */
      }
    },
    async close(tabId) {
      try {
        await resolve().tabs.remove(tabId);
      } catch {
        /* already closed */
      }
    },
  };
}

async function claimCheckoutCompletion(
  operationId: string, startedAt: number, returned: boolean, permissionOrigin: string,
): Promise<boolean> {
  try {
    return await extensionRuntime().sendMessage({
      kind: BROWSER_PRO_SESSION_KIND, action: "claimCheckoutCompletion", operationId, startedAt, returned, permissionOrigin,
    }) === true;
  } catch {
    return false;
  }
}

interface CheckoutMeasurement {
  readonly startedAt: number;
  readonly userId: string;
  readonly accountRevision: number | undefined;
  readonly operationId: string | undefined;
  opened: boolean;
  returned: boolean;
  returnObservation?: Promise<CheckoutReturnObservation | null>;
  checkingCompletion: boolean;
}

export type BrowserProController = Pick<
  UiController,
  "userId" | "signInOpen" | "canSignIn" | "openSignIn" | "recheckAccess"
> & Partial<Pick<UiController, "accountRevision">>;

export interface BrowserProDeps {
  readonly controller: BrowserProController;
  /** Existing page port: background consent, permission and identity checks still decide delivery. */
  readonly analytics?: Pick<UiAnalytics, "track" | "paywallViewed">;
  readonly observeCheckoutReturn?: () => Promise<CheckoutReturnObservation | null>;
  /** The existing background-backed checkout seam (lib/purchase-wiring.ts). */
  readonly checkout: Pick<UiCheckout, "createCheckout" | "openCheckoutTab"> & Partial<PlanCheckout>;
  /** Defaults to the session protocol's getState / setCheckoutPending. */
  readonly pending?: CheckoutPendingStore;
  /** Defaults to the extension's tabs, windows and session storage. */
  readonly tabs?: CheckoutTabs;
  /** Defaults to the per-attempt marker in shared extension session storage. */
  readonly claimCompletion?: typeof claimCheckoutCompletion;
  /** Defaults to askCheckoutAvailable over the extension runtime. */
  readonly available?: () => Promise<boolean>;
  readonly page?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;
  /** Receives the window's focus (a page can be visible behind another window). Defaults to the
   * page's own window. */
  readonly focus?: Pick<Window, "addEventListener" | "removeEventListener">;
  /** Whether the browser says it has a network connection. Defaults to `navigator.onLine`. */
  readonly online?: () => boolean;
  /** Receives the browser's "online" event. Defaults to the page's own window. */
  readonly network?: Pick<Window, "addEventListener" | "removeEventListener">;
  readonly now?: () => number;
  /**
   * Firefox only (lib/data-permission.ts): the optional permission for purchase data. Get Still Pro
   * and Try again start a checkout for the account, so they ask for it first, inside their tap;
   * declined, the card says "Still Pro needs permission to start your purchase." and no checkout
   * starts. Restore purchase and the page's re-checks only receive the account's Still Pro status,
   * which sends no purchase data (Mozilla's data types describe what an add-on transmits), so they
   * never ask or wait on it and Still Pro cannot lock for want of it.
   */
  readonly permission?: DataPermission;
}

export interface BrowserProState {
  /**
   * Whether Buy may be offered for the current account; "unknown" until asked. "offline": the
   * answer was no while the browser was offline, so it says nothing about this build (ISS-0090).
   */
  readonly channel: "unknown" | "checking" | "ready" | "unavailable" | "offline";
  readonly purchase: "idle" | "opening" | "waiting" | "failed";
  readonly restore: RestoreStatusCardProps | undefined;
  /**
   * A known "none" turned into "verify again" (its short-lived evidence lapsed, or a sync or
   * sign-in refresh replaced it) and the re-check that renews it is running. The card shows its
   * "checking" state meanwhile; "verify again" shows only if that re-check does not confirm none.
   */
  readonly renewing: boolean;
  /**
   * A known none turned into "verify again" and the re-check that would renew it could not reach
   * the server (the browser offline or just back online). The known none is kept: the card says
   * Still can't check right now, never "verify again", and it is renewed once the browser is back
   * online (ISS-0090). A known owned answer is never held this way.
   */
  readonly offlineNone: boolean;
  /**
   * A re-check for the current account has finished since it signed in here (or the page opened).
   * Right after a sign-in the background marks the account's evidence unknown until its own
   * reconcile lands, so access briefly reads "verify again"; until this is true that is Still
   * still checking, not a lapse (the price step after a purchase sign-in, #613 D).
   */
  readonly accountChecked: boolean;
  /**
   * A known answer for this account (none or owned) is held: a "verify again" now is that answer
   * going stale, which a re-check renews (immediately when visible, else when the page is shown
   * again). False once a renewal ran and did not confirm it.
   */
  readonly knownAnswer: boolean;
}

export interface BrowserProObservation {
  readonly userId: string | null;
  readonly signInOpen: boolean;
  readonly ownership: BrowserProOwnership;
  readonly term?: "trial" | "subscription" | "lifetime" | null;
}

interface PlanChoice {
  readonly term: WebPlanTerm;
  readonly prices: WebPlanPrices;
}

function canOffer(observation: BrowserProObservation): boolean {
  return observation.ownership !== "hidden" && observation.term !== "lifetime" &&
    (observation.ownership === "none" || observation.term === "trial" || observation.term === "subscription");
}

export const INITIAL_BROWSER_PRO_STATE: BrowserProState = Object.freeze({
  channel: "unknown",
  purchase: "idle",
  restore: undefined,
  renewing: false,
  offlineNone: false,
  accountChecked: false,
  knownAnswer: false,
});

/**
 * The Settings page's Still Pro flow (one per options page since #625). Re-checks (the scoped
 * reconcile plus a fresh access read, shared with the page-open check) run when an account signs in
 * here, when the page is shown or focused again, on Restore, after a checkout that the server says
 * is already owned, and to renew a visible "known none", before it lapses or once it has gone
 * stale. When that renewal cannot reach the server (the browser offline or just back online) the
 * known none is kept and renewed once it is back. Buy asks the background's existing
 * createCheckout, which opens the hosted checkout; the purchase completes on the next re-check
 * (normally when this page is shown again). A result that arrives after the account changed, or
 * after `stop`, is dropped.
 */
export function createBrowserPro(deps: BrowserProDeps, publish: (state: BrowserProState) => void) {
  const now = deps.now ?? (() => Date.now());
  const available = deps.available ?? (() => askCheckoutAvailable());
  const page = deps.page ?? document;
  const focusTarget = deps.focus ?? (typeof window === "undefined" ? undefined : window);
  const networkTarget = deps.network ?? (typeof window === "undefined" ? undefined : window);
  const online = deps.online ?? (() => typeof navigator === "undefined" || navigator.onLine !== false);
  const pendingStore = deps.pending ?? sessionPendingStore();
  const tabs = deps.tabs ?? extensionCheckoutTabs();
  let state: BrowserProState = INITIAL_BROWSER_PRO_STATE;
  let seen: BrowserProObservation | null = null;
  let generation = 0;
  let stopped = false;
  let channelFlight = false;
  let lastRecheckAt = -Infinity;
  let keepAlive: ReturnType<typeof setTimeout> | null = null;
  let keepAliveCount = 0;
  // This account was last seen conclusively without Still Pro, and nothing since has refuted it:
  // a later "verify again" is that answer going stale, which a re-check renews (ISS-0072).
  let knownNone = false;
  // Likewise last seen owning Still Pro (ISS-0077): the background's account evidence lapses
  // after some minutes, and a visible page re-checks instead of saying "verify again".
  let knownOwned = false;
  let renewFlight = false;
  // A Buy question asked while one is in flight is asked again once it lands (ISS-0090).
  let channelAgain = false;
  let onlineAt = -Infinity;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectTries = 0;
  // A checkout tab this page opened owes one return ("owed"), recorded once the page has left for
  // it ("away") and is shown again: one return per start.
  let checkoutReturn: "none" | "owed" | "away" = "none";
  // Save local provenance before any re-check. Reconcile can clear the persisted pending record
  // before returning to Settings, and another Settings page can focus its tab without starting it.
  let checkoutMeasurement: CheckoutMeasurement | null = null;
  let selected: PlanChoice | undefined;
  // A trial or the subscription that preceded a lifetime upgrade cannot confirm payment.
  function confirmsChoice(term: BrowserProObservation["term"]): boolean {
    return !selected || term === (selected.term === "lifetime" ? "lifetime" : "subscription");
  }
  let checkoutReturnRecheck: Promise<AccessRecheck | null> | undefined;
  /** Offline, or back online only moments ago: a failure now says nothing about the answer. */
  const unsettled = () => !online() || now() - onlineAt < RECONNECT_GRACE_MS;

  function set(next: Partial<BrowserProState>): void {
    if (stopped) return;
    state = { ...state, ...next };
    publish(state);
  }
  /** Publish whether a known answer is held and can still be renewed, after knownNone,
   * knownOwned or the renewal allowance changed. A visible page past its allowance renews nothing
   * until it is shown or focused again, so its held answer is no longer one Still is checking. */
  function syncKnown(): void {
    const held = (knownNone || knownOwned) && !(visible() && keepAliveCount >= KEEP_ALIVE_LIMIT);
    if (state.knownAnswer !== held) set({ knownAnswer: held });
  }
  const visible = () => page.visibilityState === "visible";
  const current = (): BrowserProState => state;
  const track: UiAnalytics["track"] = (name, props) => {
    try { deps.analytics?.track(name, props); } catch { /* Measurement cannot interrupt checkout. */ }
  };

  function clearKeepAlive(): void {
    if (keepAlive !== null) clearTimeout(keepAlive);
    keepAlive = null;
  }
  function armKeepAlive(): void {
    if (stopped || keepAlive !== null || keepAliveCount >= KEEP_ALIVE_LIMIT || !visible() || seen?.userId == null) return;
    const ticket = generation;
    keepAlive = setTimeout(() => {
      keepAlive = null;
      if (stopped || ticket !== generation || !visible() || seen?.ownership !== "none") return;
      keepAliveCount += 1;
      void recheck();
    }, KEEP_ALIVE_MS);
  }

  /** `quiet` re-asks behind the current answer (no "checking" flash): a page shown again learns
   * that sales were switched off, or on, without the card blinking. */
  async function askChannel(quiet = false): Promise<void> {
    if (stopped || seen === null) return;
    if (channelFlight) {
      channelAgain = true;
      return;
    }
    channelFlight = true;
    const ticket = generation;
    const startedUnsettled = unsettled();
    if (!quiet || state.channel === "unknown") set({ channel: "checking" });
    let allowed: boolean;
    try {
      allowed = (await available()) === true;
    } catch {
      allowed = false;
    }
    if (ticket !== generation) return;
    channelFlight = false;
    // A "no" while the network was unsettled may only be a failed sales check (ISS-0090).
    set({ channel: allowed ? "ready" : startedUnsettled || unsettled() ? "offline" : "unavailable" });
    if (channelAgain) {
      channelAgain = false;
      void askChannel(true);
    }
  }

  /** Renew a known none, or a known owned (ISS-0077), that went stale, quietly, once per stale
   * answer (at most two checks). Not while hidden or past the renewal allowance: the next time the
   * page is shown or focused does it then. `again` (the person returned, or the browser came back
   * online) re-checks a known none held offline; a mere access change while still offline does
   * not. */
  function renew(again = false): void {
    const expected: BrowserProOwnership | null = knownNone ? "none" : knownOwned ? "owned" : null;
    if (stopped || renewFlight || expected === null || seen?.userId == null || seen.ownership !== "verify") return;
    if (!visible() || keepAliveCount >= KEEP_ALIVE_LIMIT || (state.offlineNone && !again && !online())) {
      syncKnown();
      return;
    }
    keepAliveCount += 1;
    renewFlight = true;
    const ticket = generation;
    // The re-check is always tried: the browser's offline signal only explains a failure.
    const startedUnsettled = unsettled();
    // A held known none re-checks behind its offline line; otherwise the card shows checking.
    if (!state.offlineNone) set({ renewing: true });
    const confirmed = (result: AccessRecheck | null) => result !== null && browserProOwnership(proAccessVerdict(result.access)) === expected;
    const answered = (result: AccessRecheck | null) =>
      result !== null && (result.outcome === "entitled" || result.outcome === "not-entitled");
    void (async () => {
      let result = await recheck(true);
      // The first answer may come from a check already under way when the answer went stale (the
      // page shares one flight), so one fresh check decides before "verify again" is shown.
      if (!stopped && ticket === generation && !confirmed(result)) result = await recheck(true);
      if (ticket !== generation) return;
      renewFlight = false;
      // The server could not be reached (offline or just back online): the known none is kept,
      // not turned into "verify again" (ISS-0090).
      if (!confirmed(result) && expected === "none" && !answered(result) && (startedUnsettled || unsettled())) {
        set({ renewing: false, offlineNone: true });
        return;
      }
      // Not confirmed: the stale answer is not renewed and the card says "verify again".
      if (!confirmed(result)) { knownNone = false; knownOwned = false; }
      set({ renewing: false, offlineNone: false });
      syncKnown();
    })();
  }

  function sameCheckout(attempt: CheckoutMeasurement): boolean {
    return !stopped && checkoutMeasurement === attempt && attempt.opened &&
      seen?.userId === attempt.userId && deps.controller.userId === attempt.userId &&
      deps.controller.accountRevision === attempt.accountRevision && !restoreFlight;
  }

  async function claimPurchaseMeasurement(attempt: CheckoutMeasurement, returned: boolean): Promise<boolean> {
    if (!attempt.operationId || !deps.analytics || !sameCheckout(attempt)) return false;
    const observation = await attempt.returnObservation;
    if (!observation || !sameCheckout(attempt)) return false;
    const claim = deps.claimCompletion ?? claimCheckoutCompletion;
    return await claim(attempt.operationId, attempt.startedAt, returned, observation.permissionOrigin).catch(() => false);
  }

  function reportAvailableCompletion(): void {
    const attempt = checkoutMeasurement;
    if (!attempt?.returned || attempt.checkingCompletion || !confirmsChoice(seen?.term)) return;
    attempt.checkingCompletion = true;
    void claimPurchaseMeasurement(attempt, false).then((claimed) => {
      if (claimed && sameCheckout(attempt)) checkoutMeasurement = null;
    }).finally(() => { attempt.checkingCompletion = false; });
  }

  async function reportCheckoutReturn(): Promise<void> {
    const ticket = generation;
    const userId = seen?.userId;
    const revision = deps.controller.accountRevision;
    const attempt = checkoutMeasurement;
    const observed = deps.observeCheckoutReturn?.().catch(() => null) ?? Promise.resolve(null);
    if (attempt) attempt.returnObservation = observed;
    const alreadyConfirmed = seen?.ownership === "owned" && confirmsChoice(seen.term);
    const check = alreadyConfirmed ? Promise.resolve(null) : recheck(true);
    checkoutReturnRecheck = check;
    const result = await check;
    if (checkoutReturnRecheck === check) checkoutReturnRecheck = undefined;
    const confirmed = (seen?.ownership === "owned" && confirmsChoice(seen.term)) ||
      (result?.outcome === "entitled" && confirmsChoice(result.access.term) &&
      browserProOwnership(proAccessVerdict(result.access)) === "owned");
    const reported = Boolean(attempt && confirmed && await claimPurchaseMeasurement(attempt, true));
    if (stopped || ticket !== generation || userId !== deps.controller.userId ||
        revision !== deps.controller.accountRevision) return;
    if (reported) {
      if (checkoutMeasurement === attempt) checkoutMeasurement = null;
    } else {
      void observed.then((observation) => {
        if (!stopped && ticket === generation && userId === deps.controller.userId &&
            revision === deps.controller.accountRevision) observation?.reportUnknown();
      }).catch(() => {});
      if (attempt && checkoutMeasurement === attempt) attempt.returned = true;
    }
  }

  /** The person showed or focused the page: the renewal allowance starts again. */
  function engage(): void {
    keepAliveCount = 0;
    syncKnown();
    if (checkoutReturnRecheck) return;
    if (checkoutReturn === "away") {
      checkoutReturn = "none";
      void reportCheckoutReturn();
      return;
    }
    if (state.purchase === "waiting") void recheck(true);
    else if (seen?.ownership === "owned" && !(deps.checkout.createPlanCheckout && canOffer(seen))) reportAvailableCompletion();
    else if (seen?.ownership === "verify" && (knownNone || knownOwned)) renew(true);
    else if (now() - lastRecheckAt >= VISIBLE_RECHECK_SPACING_MS) void recheck(true);
    else if (seen?.ownership === "none") armKeepAlive();
  }

  async function recheck(refreshChannel = false): Promise<AccessRecheck | null> {
    const run = deps.controller.recheckAccess;
    if (stopped || !run || seen?.userId == null) return null;
    lastRecheckAt = now();
    const ticket = generation;
    const returning = state.purchase === "waiting";
    let result: AccessRecheck | null;
    try {
      result = await run();
    } catch {
      result = null;
    }
    if (stopped || ticket !== generation) return null;
    if (!state.accountChecked) set({ accountChecked: true });
    // Back from the checkout tab: the purchase either shows through the access observation or
    // Buy is offered again (a second create resumes the same server-held checkout). A failed
    // check ends the wait too, so the card is not left pending.
    if (returning && state.purchase === "waiting") set({ purchase: "idle" });
    if (result === null) return null;
    if (browserProOwnership(proAccessVerdict(result.access)) === "none" ||
        (deps.checkout.createPlanCheckout && seen && canOffer(seen))) {
      if (state.channel === "unknown" || state.channel === "offline" || refreshChannel) void askChannel(true);
      armKeepAlive();
    }
    return result;
  }

  // Restore is the scoped re-check. "Restored" and "nothing" are read from the fresh access
  // observation, so the restore card never claims what the authority does not show. Signed out,
  // the normal sign-in comes first and the check runs once it lands; closing the sheet drops the
  // request. One check at a time; an account change forgets a running or shown result.
  let restoreFlight = false;
  let restoreAwaitingSignIn = false;
  let restoreFor: string | null = null;
  async function runRestore(userId: string): Promise<void> {
    restoreFlight = true;
    restoreFor = userId;
    const ticket = generation;
    set({ restore: { state: "checking" } });
    // Firefox: a restore's outcome ("restored") reveals Still Pro ownership, so its events go only
    // with the purchase-data grant. The restore itself never waits on it.
    const measured = deps.permission ? await deps.permission.granted("purchase").catch(() => false) : true;
    if (stopped || ticket !== generation) return;
    if (measured) track("restore_started", { purchase_origin: "web" });
    const result = await recheck();
    if (stopped || ticket !== generation) return;
    restoreFlight = false;
    const ownership = result ? browserProOwnership(proAccessVerdict(result.access)) : null;
    if (measured) track("restore_completed", {
      purchase_origin: "web",
      outcome: ownership === "owned" ? "restored"
        : result?.outcome === "not-entitled" && ownership === "none" ? "nothing_to_restore" : "failed",
    });
    if (ownership === "owned") {
      checkoutMeasurement = null; // a Restore finding ownership is not new-sale evidence
      set({ restore: { state: "restored" } });
    }
    else if (result?.outcome === "not-entitled" && ownership === "none") set({ restore: { state: "nothing" } });
    else set({ restore: { state: "failed", onAction: () => requestRestore() } });
  }
  function requestRestore(): void {
    if (stopped || restoreFlight || restoreAwaitingSignIn) return;
    const userId = seen?.userId ?? null;
    if (userId !== null) {
      void runRestore(userId);
      return;
    }
    restoreAwaitingSignIn = true;
    // The restore sign-in (owner ruling C, 22 Oct 2026), not the settings-sync one.
    deps.controller.openSignIn("restore");
  }
  function observeRestore(previous: BrowserProObservation | null, next: BrowserProObservation): void {
    if (previous && previous.userId !== next.userId && restoreFor !== null && next.userId !== restoreFor) {
      restoreFlight = false;
      restoreFor = null;
      set({ restore: undefined });
    }
    if (!restoreAwaitingSignIn) return;
    if (next.userId !== null) {
      restoreAwaitingSignIn = false;
      void runRestore(next.userId);
    } else if (!next.signInOpen && previous?.signInOpen) restoreAwaitingSignIn = false;
  }

  /** `asked`: Try again already asked inside its own tap. */
  async function buy(choice?: PlanChoice, asked?: Promise<boolean>): Promise<void> {
    if (stopped || state.channel !== "ready" || state.purchase === "opening" || state.purchase === "waiting") return;
    if (seen?.userId == null || !canOffer(seen)) return;
    if (!!choice !== !!deps.checkout.createPlanCheckout || (seen.term && !choice) ||
        (seen.term === "subscription" && choice?.term !== "lifetime")) return;
    selected = choice;
    const userId = seen.userId;
    const accountRevision = deps.controller.accountRevision;
    // Firefox: asked inside the tap, before anything is awaited (Firefox prompts only then).
    const permitted = asked ?? deps.permission?.ask("purchase");
    const ticket = generation;
    const live = () => !stopped && ticket === generation;
    const eligible = () => {
      if (!live()) return false;
      if (!choice || (seen?.userId === userId && deps.controller.userId === userId &&
          deps.controller.accountRevision === accountRevision && canOffer(seen) &&
          (seen.term !== "subscription" || choice.term === "lifetime"))) return true;
      set({ purchase: "idle" });
      return false;
    };
    set({ purchase: "opening" });
    if (permitted !== undefined) {
      const granted = await permitted.catch(() => false);
      if (!live()) return;
      if (granted !== true) {
        // Declined: nothing is sent; the card says why. Buy stays offered to ask again.
        set({ purchase: "idle", restore: { state: "permission" } });
        return;
      }
      if (state.restore?.state === "permission") set({ restore: undefined });
    }
    let plan: { term: WebPlanTerm; amountMinor: number } | undefined;
    if (choice) {
      const quote = await fetchWebPlanQuote();
      if (!eligible()) return;
      if (!quote || quote.prices.monthly !== choice.prices.monthly || quote.prices.yearly !== choice.prices.yearly ||
          quote.prices.lifetime !== choice.prices.lifetime) {
        set({ purchase: "failed" });
        return;
      }
      plan = { term: choice.term, amountMinor: quote.amounts[choice.term] };
    }
    // A checkout tab from an earlier Buy (here or on another settings page) is brought forward
    // rather than joined by a second one, which a later sign-out would not know to close.
    const existing = await pendingStore.read();
    if (!eligible()) return;
    if (typeof existing?.startedAt === "number" && typeof existing.tabId === "number" &&
        await tabs.focus({ startedAt: existing.startedAt, tabId: existing.tabId, ...plan })) {
      if (live()) {
        if (checkoutReturn !== "none") checkoutReturn = visible() ? "owed" : "away";
        set({ purchase: "waiting" });
      }
      return;
    }
    if (!eligible()) return;
    const startedUnsettled = unsettled();
    track("purchase_started", {
      purchase_origin: "web", product: "still-pro-v3", ...(plan ? { term: plan.term } : {}),
    });
    const requestedAt = now();
    let outcome: Awaited<ReturnType<UiCheckout["createCheckout"]>>;
    try {
      outcome = plan ? await deps.checkout.createPlanCheckout!(plan.term, plan.amountMinor)
        : await deps.checkout.createCheckout();
    } catch {
      outcome = { kind: "unavailable" };
    }
    if (!eligible()) return;
    if (outcome.kind === "unavailable" && outcome.timedOut) {
      track("checkout_handoff", { stage: "timeout" });
    } else if (now() - requestedAt >= 8_000) {
      track("checkout_handoff", { stage: "slow" });
    }
    if (outcome.kind === "checkout-url") {
      track("checkout_handoff", { stage: "url_ready" });
      const startedAt = now();
      const measurement: CheckoutMeasurement = {
        startedAt, userId, accountRevision, operationId: outcome.operationId,
        opened: false, returned: false, checkingCompletion: false,
      };
      checkoutMeasurement = measurement;
      checkoutReturn = "owed";
      set({ purchase: "waiting" });
      // Recorded BEFORE the tab opens, then with its id: sign-out or another account signing in
      // closes that tab (it carries this account), and supported-site visits reconcile while it
      // exists, so a purchase unlocks even if this page is never shown again.
      await pendingStore.write({ startedAt });
      if (!live()) return;
      const tab = await deps.checkout.openCheckoutTab(outcome.url).catch(() => undefined);
      const latest = await pendingStore.read();
      const ours = latest?.startedAt === startedAt;
      if (tab === undefined) {
        // No tab opened: say so rather than wait for a return that cannot come, and end only the
        // record this Buy wrote. (set() replaced `state` meanwhile, so read it afresh.)
        if (ours) await pendingStore.write(null);
        if (live()) {
          checkoutMeasurement = null;
          checkoutReturn = "none";
          if (current().purchase === "waiting") {
            track("checkout_handoff", { stage: "tab_failed" });
            track("purchase_failed", { purchase_origin: "web", product: "still-pro-v3", reason: "unknown" });
            set({ purchase: "failed" });
          }
        }
        return;
      }
      // Stopped with the account unchanged (the page's view was destroyed while the tab opened):
      // the tab is kept and recorded in the shared pending record (#613 D).
      if (!ours || ticket !== generation) {
        // While the tab opened, a sign-out or account switch purged the record, or another
        // settings page replaced it: this tab must not outlive its account or go unrecorded.
        await tabs.close(tab);
        if (live()) {
          checkoutMeasurement = null;
          checkoutReturn = "none";
          if (current().purchase === "waiting") set({ purchase: "idle" });
        }
        return;
      }
      measurement.opened = true;
      if (live()) track("checkout_handoff", { stage: "tab_opened" });
      await pendingStore.write({ startedAt, tabId: tab });
      await tabs.remember({ startedAt, tabId: tab, ...plan });
      return;
    }
    if (outcome.kind === "already-entitled") {
      // The background already reconciled before answering; read the access it recorded.
      set({ purchase: "idle" });
      void recheck();
      return;
    }
    // Unavailable, or an ended session (auth-required) the page still reads as signed in: the
    // calm failure, whose Try again asks the background again. Opening sign-in here would show
    // nothing until the page noticed the sign-out, then pop up unasked. (A sign-out the page has
    // noticed changes the account, which already dropped this answer above; the signed-out card
    // offers sign-in itself.)
    // Offline or just back online, the checkout most likely never started: say Still can't check
    // right now (the Buy question is asked again once the browser is back online) rather than
    // "If you were charged, Restore purchase will find it" (ISS-0090).
    if (startedUnsettled || unsettled()) {
      track("purchase_failed", { purchase_origin: "web", product: "still-pro-v3", reason: "network" });
      set({ purchase: "idle", channel: "offline" });
      return;
    }
    track("purchase_failed", {
      purchase_origin: "web", product: "still-pro-v3",
      reason: outcome.kind === "auth-required" ? "not_allowed" : "unknown",
    });
    set({ purchase: "failed" });
  }

  function onVisibility(): void {
    if (stopped) return;
    if (!visible()) {
      if (state.purchase === "waiting" && checkoutReturn === "owed") checkoutReturn = "away";
      clearKeepAlive();
      return;
    }
    engage();
  }
  function onFocus(): void {
    if (!stopped && visible()) engage();
  }
  function clearReconnect(): void {
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  /** Back online (ISS-0090): what waited on the network asks again, a few times over the first
   * seconds, since the first requests often fail. Not the person returning: the renewal allowance
   * does not start again. */
  function onOnline(): void {
    if (stopped) return;
    onlineAt = now();
    reconnectTries = 0;
    retryAfterReconnect();
  }
  function retryAfterReconnect(): void {
    clearReconnect();
    const channelWaiting = state.channel === "offline" || channelFlight;
    if (stopped || !online() || (!channelWaiting && !state.offlineNone)) return;
    if (channelWaiting) void askChannel(true);
    if (state.offlineNone) renew(true);
    const delay = RECONNECT_RETRY_MS[reconnectTries++];
    if (delay !== undefined) reconnectTimer = setTimeout(retryAfterReconnect, delay);
  }
  page.addEventListener("visibilitychange", onVisibility);
  focusTarget?.addEventListener("focus", onFocus);
  networkTarget?.addEventListener("online", onOnline);

  return {
    /** Feed every account and access change; the page calls this from its observe effect. */
    observe(next: BrowserProObservation): void {
      if (stopped) return;
      const previous = seen;
      seen = next;
      const switched = previous !== null && previous.userId !== next.userId;
      if (switched) {
        // Before anything runs for the new account, so its own checks are not fenced off.
        generation += 1;
        selected = undefined;
        checkoutMeasurement = null;
        checkoutReturn = "none";
        checkoutReturnRecheck = undefined;
        channelFlight = false;
        channelAgain = false;
        renewFlight = false;
        knownNone = false;
        knownOwned = false;
        clearKeepAlive();
        set({
          channel: "unknown",
          purchase: "idle",
          renewing: false,
          offlineNone: false,
          // Nothing is known about the new account until its own re-check lands.
          accountChecked: deps.controller.recheckAccess === undefined,
          knownAnswer: false,
          // A declined Get Still Pro belonged to the previous account (or none).
          ...(state.restore?.state === "permission" ? { restore: undefined } : {}),
        });
      }
      // A Restore waiting on this sign-in runs its re-check now (shared with the one below).
      observeRestore(previous, next);
      // Signed in on this page: the background's sign-in check may have recorded "none" without
      // changing storage, so read it now rather than waiting for the refresh timer.
      if (next.userId !== null && (switched || (!previous && deps.checkout.createPlanCheckout))) {
        if (deps.controller.recheckAccess) void recheck();
        else set({ accountChecked: true });
      }
      if (next.ownership === "owned" && confirmsChoice(next.term)) {
        if (state.purchase !== "idle") set({ purchase: "idle" });
        if (previous?.ownership !== "owned" || previous.term !== next.term) reportAvailableCompletion();
      }
      if (next.userId === null || next.ownership === "owned" || next.ownership === "hidden") knownNone = false;
      else if (next.ownership === "none") knownNone = true;
      if (next.userId === null || next.ownership === "none" || next.ownership === "hidden") knownOwned = false;
      else if (next.ownership === "owned") knownOwned = true;
      syncKnown();
      if (next.ownership !== "verify" && state.offlineNone) set({ offlineNone: false });
      if (next.ownership === "verify") renew();
      if (canOffer(next) && next.userId !== null) {
        if (state.channel === "unknown") void askChannel();
        armKeepAlive();
      } else {
        clearKeepAlive();
        // Signed out and known not to own it (ISS-0030): ask whether Get Still Pro may be offered
        // (it opens the normal sign-in first; Buy itself still needs the account).
        if (next.ownership === "none" && state.channel === "unknown") void askChannel();
      }
    },
    buy(term?: WebPlanTerm, prices?: WebPlanPrices): void {
      if (term === undefined && prices === undefined) void buy();
      else if (isWebPlanTerm(term) && prices) void buy({ term, prices });
    },
    /** The failed state's "Try again": ask the background again, then Buy if it still may. */
    retry(): void {
      if (stopped || state.purchase !== "failed") return;
      // Firefox: this tap is the one that may ask; the checkout below runs after awaits.
      const ticket = generation;
      const choice = selected;
      const asked = deps.permission?.ask("purchase");
      set({ purchase: "idle", channel: "unknown" });
      void askChannel().then(() => {
        if (ticket === generation && state.channel === "ready") void buy(choice, asked);
      });
    },
    restore(): void {
      requestRestore();
    },
    get state(): BrowserProState {
      return state;
    },
    stop(): void {
      stopped = true;
      clearKeepAlive();
      clearReconnect();
      page.removeEventListener("visibilitychange", onVisibility);
      focusTarget?.removeEventListener("focus", onFocus);
      networkTarget?.removeEventListener("online", onOnline);
    },
  };
}
