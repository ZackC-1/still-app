import type { SignInPriceStep } from "@still/core/ui";
import type { ExtensionSettingsProps } from "@still/core/ui/v3/extension-settings-presentation";
import { proOfferState, type OfferState, type BrowserProOwnership } from "@still/core/ui/v3/pro-access-verdict";
import { INITIAL_BROWSER_PRO_STATE, type BrowserProState } from "./browser-pro.js";

// The browser offer verdict (#625): what the Chrome and Firefox Settings page's Still Pro card
// shows and whether the sign-in panel's price step (#613 D) may offer Get Still Pro, as one pure
// function of the access verdict's browser reading, the page's flow state and the account. No
// runes, no DOM, no timers: the page-lived flow (browser-pro-page.svelte.ts) derives it, and the
// table test (lib/__tests__/browser-offer-verdict.test.ts) pins every case. Browser only: it wires
// Buy and the web price line, which never reach a Safari or Apple bundle.

/** The price step's status, or "closed" when the card would not offer Get Still Pro. */
export type BrowserPriceStepStatus = SignInPriceStep["status"] | "closed";

export interface BrowserOfferInput {
  /** browserProOwnership(proAccessVerdict(access)) for the committed access observation. */
  readonly ownership: BrowserProOwnership;
  /** The page's flow state; undefined when the build has no sign-in spine (no flow on this page). */
  readonly flow: BrowserProState | undefined;
  /** controller.userId */
  readonly userId: string | null;
  /** controller.canSignIn */
  readonly canSignIn: boolean;
  /** The account the flow last observed (undefined before its first observation). Until it has
   * seen the account that just signed in, its answers belong to the previous state. */
  readonly observedUserId: string | null | undefined;
  /** stillProPriceLine(): "$9.99 · one-time", or undefined when no price is configured. */
  readonly priceLine: string | undefined;
}

export interface BrowserOfferActions {
  buy(): void;
  restore(): void;
  retry(): void;
  /** Opens the purchase sign-in (controller.openSignIn("purchase")). */
  signIn(): void;
}

export interface BrowserOfferVerdict {
  readonly card: ExtensionSettingsProps["pro"];
  readonly priceStep: BrowserPriceStepStatus;
  /** The card offers Get Still Pro right now (ownership "none" and channel "ready"): the
   * settings-card impression rule. */
  readonly sellable: boolean;
}

const noop = (): void => {};

/** Four no-ops, for a card with no page bound (isolated component tests). */
export const NO_BROWSER_OFFER_ACTIONS: BrowserOfferActions = Object.freeze({
  buy: noop,
  restore: noop,
  retry: noop,
  signIn: noop,
});

function priceStepStatus(input: BrowserOfferInput, s: BrowserProState): BrowserPriceStepStatus {
  const { ownership, userId } = input;
  if (input.flow === undefined || userId === null) return "closed";
  // Already owned (or protected otherwise): Settings shows Still Pro as today.
  if (ownership === "owned" || ownership === "hidden") return "closed";
  if (input.observedUserId !== userId) return "checking";
  if (s.purchase === "opening" || s.purchase === "waiting") return "waiting";
  // Checkout failed, or Firefox's purchase permission was declined: the card says why.
  if (s.purchase === "failed" || s.restore?.state === "permission") return "closed";
  if (s.restore?.state === "checking" || s.restore?.state === "verify") return "checking";
  // "Verify again" is Still still checking while the new account's first re-check is running,
  // while a renewal runs, or while a known answer is held for one. It closes only once a check
  // ran and access still needs verifying (a spent renewal allowance publishes knownAnswer: false),
  // or Still can't check offline.
  if (ownership === "verify") {
    if (s.offlineNone) return "closed";
    return s.renewing || s.knownAnswer || !s.accountChecked ? "checking" : "closed";
  }
  if (ownership === "checking" || s.channel === "unknown" || s.channel === "checking") return "checking";
  // Sales unavailable, or offline.
  if (s.channel !== "ready") return "closed";
  return "ready";
}

function cardProps(
  input: BrowserOfferInput,
  s: BrowserProState,
  actions: BrowserOfferActions,
): ExtensionSettingsProps["pro"] {
  const { ownership } = input;
  const hasFlow = input.flow !== undefined;
  // Signed in, Restore is the scoped re-check; signed out it needs the normal sign-in first.
  const onRestore = hasFlow && (input.userId || input.canSignIn) ? actions.restore : undefined;
  if (ownership === "hidden") return undefined;
  // Purchased: the settings page shows its Still Pro card as "Purchased", beside the sync card.
  if (ownership === "owned") return { ownership: "owned", channel: "unverified" };
  // A known none going stale is renewed quietly (ISS-0072): "verify again" only if that fails.
  if (ownership === "verify" && s.renewing) return { ownership: "checking", channel: "unverified", onRestore };
  // Gone stale while offline, the known none is kept (ISS-0090): Still can't check right now.
  if (ownership === "verify" && s.offlineNone) return { ownership: "none", channel: "offline", onRestore };
  if (ownership === "verify") return { ownership: "verify", channel: "unverified", onRestore };
  if (ownership === "checking" || s.channel === "checking")
    return { ownership: "checking", channel: "unverified", onRestore };
  if (!hasFlow || s.channel !== "ready")
    return { ownership: "none", channel: s.channel === "offline" ? "offline" : "unverified", onRestore };
  // Known none, and the background says this build may sell here: Buy, with the configured price
  // line under it when one is configured (owner, 21 Oct), else nothing.
  return {
    ownership: "none",
    channel: "ready",
    offer: { price: "", checkoutPriced: true, ...(input.priceLine ? { priceLine: input.priceLine } : {}) },
    state:
      s.purchase === "opening" || s.purchase === "waiting" ? "pending" : s.purchase === "failed" ? "failed" : "idle",
    onBuy: actions.buy,
    // Get Still Pro, signed out: the purchase sign-in (ISS-0123), not the settings-sync one.
    onSignIn: input.canSignIn ? actions.signIn : undefined,
    onRestore,
    onRetry: actions.retry,
  };
}

/** Pure: equal inputs and the same `actions` give deep-equal verdicts whose callbacks are the
 * `actions` functions themselves. Reads no row state: the only access input is `ownership`. */
export function browserOfferVerdict(input: BrowserOfferInput, actions: BrowserOfferActions): BrowserOfferVerdict {
  const s = input.flow ?? INITIAL_BROWSER_PRO_STATE;
  const card = cardProps(input, s, actions);
  return {
    card,
    priceStep: priceStepStatus(input, s),
    sellable: card?.ownership === "none" && card.channel === "ready",
  };
}

/** Do not reuse the previous account's facts while a page is catching up with an auth change. */
export function browserOfferState(access: Parameters<typeof proOfferState>[0], userId: string | null,
  observedUserId: string | null | undefined, now: number): OfferState {
  if (observedUserId !== userId) return { state: "unknown" };
  return proOfferState(access, userId, now);
}
