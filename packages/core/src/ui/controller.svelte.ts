import type { BenefitAccessSnapshot, ServiceId, StillSettings } from "@still/shared-types";
import { DEFAULT_SETTINGS, PAID_TIER_ENABLED } from "@still/shared-types";
import { PRO_SERVICE_IDS } from "../rules/tiers.js";
import { isValidEmail } from "./email.js";
import type { EmailConsent } from "./email-consent.js";
import { DATA_PERMISSION_COPY, type DataPermission, type DataPermissionKind } from "./data-permission.js";
import type { SettingsCache } from "../storage/cache.js";
import type { PurchaseResult } from "../native/bridge.js";
import { readAccountDeletionResult, type AccountDeletionResult } from "../sync/account-deletion.js";
import type {
  VerifiedAccount,
  RequestCodeOutcome,
  VerifyCodeOutcome,
  WebCheckoutOutcome,
} from "../sync/ports.js";
import type { AnalyticsEventName, AnalyticsEventProps, AnalyticsWhere } from "../analytics/events.js";

// The host-agnostic view-model for the shared UI (KTD4). It reads/writes settings through the
// injected SettingsCache and exposes the sync/auth/paywall state matrix (U9). The same controller
// drives the Chromium popup + options page and the Apple WKWebView; only the injected deps differ.

export type PopupState =
  | "signed-out"
  | "pro-no-account" // receipt-entitled with no session (purchase-first, R3): Pro active, sign-in optional
  | "pro-device-only" // signed in, receipt-entitled, but the ACCOUNT isn't (attach ineligible or not landed)
  | "not-entitled"
  | "entitlement-pending" // reconcile in flight (time-boxed)
  | "entitled-syncing"
  | "cloud-unreachable"; // signed in but offline → cached settings + a muted note

/** Auth flow states. The code flow (plan U2/R1) — `sending → code-entry → verifying → signed-in |
 * code-error` — is the ONLY live path (extensions and the Apple app both wire it, 2026-07-06).
 * `idle → sending → sent | error` is the magic-link path, currently wired by no host; `error`
 * doubles as the calm send-failure state for both paths. */
export type AuthFlow =
  | "idle"
  | "sending"
  | "sent"
  | "error"
  | "code-entry"
  | "verifying"
  | "code-error";

/** Why the last code-flow step failed — the sheet maps each kind to its own calm line.
 * `wrong`/`expired` come from verify (expired = the request is older than the OTP TTL);
 * `check-failed`/`resend-failed` are network/backend failures, not attempts. The rate-limited
 * kinds (R2/R3) are ALSO not attempts: they render wait copy with the matching affordance locked,
 * and self-clear when the lock elapses. */
export type CodeErrorKind =
  | "wrong"
  | "expired"
  | "check-failed"
  | "resend-failed"
  | "verify-rate-limited"
  | "resend-rate-limited";

/** Resend is blocked for 30s after each send, with a visible countdown. This MUST equal the hosted
 * Auth per-email minimum interval (`smtp_max_frequency`, 30s since the owner-approved ISS-0059
 * change on 15 Oct 2026): a shorter client wait only turns resends into provider refusals. Change
 * both together; local supabase/config.toml's 1s is the development stack only. */
export const RESEND_COOLDOWN_MS = 30_000;
/** UI lock after a rate-limited send or verify (R2/R3) when the transport does not know the real
 * wait (hourly email cap, per-IP throttles). Transports that DO know it override it via
 * `retryAfterSeconds`: review-signin's rate-limit RPC, and GoTrue's per-email interval, whose 429
 * message states the remaining seconds (ISS-0060). Deliberately not persisted across popup
 * death — the server still enforces; the calm copy simply reappears on a too-early retry. */
export const RATE_LIMIT_LOCK_MS = 60_000;
/** Supabase OTP lifetime (project default 1h): past this, a failed verify reads as expired. */
export const OTP_TTL_MS = 60 * 60_000;
/** Invalid-code attempts before the sheet foregrounds request-a-new-code (R1: the server
 * invalidates the token after repeated failures — retyping stops being the remedy). */
export const CODE_ATTEMPTS_BEFORE_NEW_CODE = 3;

/** Account-deletion flow (App Store 5.1.1): idle → confirming (destructive confirm shown) → deleting
 * → idle (signed out) | error. */
export type DeleteFlow = "idle" | "confirming" | "deleting" | "error";

/** What opened the sign-in sheet (ISS-0123): Get Still Pro, Restore purchase signed out, the Apple
 * app's "Link Still Pro to your account", or anything else (settings sync). */
export type SignInPurpose = "sync" | "purchase" | "restore" | "link";

/** How long a price step on show waits for its host to offer it again after the host withdrew it
 * (the Settings card can be rebuilt while its settings are read again, as after a sign-in pulls
 * synced settings) before it closes. Matches the settings-read bound (SETTINGS_READ_BOUND_MS). */
export const PRICE_STEP_REOFFER_MS = 8_000;

/**
 * Chrome and Firefox Settings only (#613 D): the step the sign-in panel turns into when a purchase
 * sign-in completes in it, so one more click opens checkout. The browser Settings card supplies it
 * (InformationalProSettings); no other host offers one, so every other sign-in closes on success.
 * Core never knows a price: `price` is the browser build's formatted configured web price.
 */
export interface SignInPriceStep {
  /** The amount alone (for example "$9.99"), or undefined when no price is configured. */
  readonly price?: string;
  /** "checking": Still is still checking the account's access or whether sales are open (button
   * disabled and busy); "ready": the card's own buy conditions hold; "waiting": checkout is
   * opening or open in its tab. */
  readonly status: "checking" | "ready" | "waiting";
  /** The existing buy path. Called synchronously inside the click: Firefox asks for its purchase
   * permission only from a user action, and the checkout tab opens from it. */
  buy(): void;
}

/** How long the quieter-web success payoff stays before auto-dismissing the paywall
 * (U3/R6): long enough to read one line, short enough that the unlock itself — the rows switching
 * on behind the sheet — is the star. */
export const PAYOFF_DURATION_MS = 2_500;

/** Purchase/restore flow surfaced in the paywall (P1 #5). The sheet stays open through every state
 * except a confirmed purchase (which resolves through the justUnlocked payoff, U3/R6). */
export type PurchaseFlow =
  | "idle"
  | "purchasing" // Apple's in-place native purchase
  | "opening-checkout" // web hand-off to a checkout tab (U3 presentation; U4 wires the mechanics)
  | "pending" // store accepted, entitlement not yet active (e.g. Ask-to-Buy)
  | "cancelled"
  | "failed"
  | "unavailable" // no offering / product not available right now
  | "stale-identity" // signed out but the purchase identity isn't verifiably anonymous (R15) — retry CTA
  | "restoring"
  | "restored-none"; // restore completed but nothing to restore

/** The post-purchase success screen (R3, purchase-first): a dedicated presentation — NOT the 2.5s
 * auto-dismissing payoff, which is a single line sized for quiet web unlocks. `account-pitch`
 * (signed-out) offers the optional account with equal-weight Create/Not-now; `synced` (signed-in)
 * confirms without an account CTA. Dismissal is always an explicit user choice. */
export type SuccessScreen = "none" | "account-pitch" | "synced";

// ── Web checkout-pending lifecycle (plan U4/R3/R5) ────────────────────────────────────────────────

/** The checkout-pending presentation, orthogonal to PurchaseFlow: PurchaseFlow tracks one tap's
 * in-flight purchase, this tracks the PERSISTED "a checkout tab was opened" flag across popup
 * deaths. `none` = no pending presentation. */
export type CheckoutFlow =
  | "none"
  | "checking" // rehydrated pending: the fast-poll window is running ("Checking your purchase…")
  | "quiet-pending" // poll window exhausted / tab just opened: reopen the popup for a fresh window
  | "stale-pending" // pending >24h (or garbage record): the find-my-purchase support state
  | "auth-required"; // session died mid-checkout: re-sign-in affordance, pending preserved

/** What a host reconcile reported — only `auth-required` changes the controller's course; the
 * entitled flip itself always arrives through the entitlement-store subscription (write-then-
 * notify ordering, R6), never through this return value. */
export type CheckoutReconcileOutcome =
  | "entitled"
  | "not-entitled"
  | "auth-required"
  | "unknown";

/** One page-requested access re-check: the reconcile's answer and the access observation read
 * after it settled. The observation, never the outcome, is what the page may show as Still Pro. */
export interface AccessRecheck {
  readonly outcome: CheckoutReconcileOutcome;
  readonly access: BenefitAccessSnapshot;
}

/** Reconcile fast-poll: 3s × 10 per popup-open window, then stop. Every poll is a live RevenueCat
 * query server-side — the cap is deliberate (plan Risks); reopening the popup starts a fresh
 * window, and the background nudge (AE3) covers users who never reopen it. */
export const CHECKOUT_POLL_INTERVAL_MS = 3_000;
export const CHECKOUT_POLL_MAX = 10;
/** A pending flag older than this decays into the find-my-purchase support state (U4): checkout
 * abandonment is the most common outcome, and "checking" forever would be a lie. */
export const CHECKOUT_PENDING_TTL_MS = 24 * 60 * 60_000;

export interface UiHost {
  /** false on hosts with no purchase path (non-Apple desktop): explanatory paywall, no CTA (R19). */
  readonly canPurchase: boolean;
  /**
   * What this surface must show before an email address may be collected. Declared by the host,
   * like every other capability here, never sniffed from the user agent.
   *
   * The rule is the add-on store's, not ours. Chrome's program policies want the disclosure in the
   * extension's own interface at the point of collection rather than only behind a privacy-policy
   * link. Firefox wants an explicit, affirmative opt-in before anything is collected at all. The
   * Apple apps declare `none`: their disclosure is the App Store privacy label and the privacy
   * policy, and an extra screen there would only put a step between someone and what they came for.
   */
  readonly emailConsent?: EmailConsent;
  /**
   * Firefox only: the optional data-collection permissions for the sign-in email address and
   * purchase data, which a Still Pro checkout sends (data-permission.ts). Asked for inside the click that would first send
   * one, and checked again before every later send. Absent everywhere else, where nothing is asked.
   */
  readonly dataPermission?: DataPermission;
}

export interface UiAuth {
  /** Fresh server verification; absent capabilities never imply confirmation. */
  currentVerifiedAccount?(): Promise<VerifiedAccount | null>;
  /** Send a magic link. Currently wired by NO host (extensions and the Apple app all use the
   * code pair below — a WKWebView/popup can never receive the link's browser redirect); retained
   * for a possible future full-browser host. Hosts advertise capabilities, and the sheet renders
   * whichever path is present — canUseCode takes precedence. */
  signIn?(email: string): Promise<{ error?: string }>;
  signOut(): Promise<void>;
  /** Delete the account (App Store 5.1.1 / GDPR). Optional: only wired on hosts with an account.
   * Throws on failure so the UI can surface it and keep the session. */
  deleteAccount?(): Promise<AccountDeletionResult | void>;
  /** Email a 6-digit sign-in code (plan U2/R1, extension hosts). Wire BOTH code methods or
   * neither — the code-entry UI only renders when the pair is present. */
  requestCode?(email: string): Promise<RequestCodeOutcome>;
  /** Exchange the entered code for a session. The host closure is where session side effects
   * (SyncService.onSignedIn etc.) run; the controller only consumes the structured outcome. */
  verifyCode?(email: string, token: string): Promise<VerifyCodeOutcome>;
}

/** The pending-OTP record the host persists so the code flow survives popup death (AE2): the
 * popup dies when the user switches to their mail app — rehydration is the design, not an edge
 * case. `requestedAt` restores the resend countdown on reopen. */
export interface PendingOtp {
  readonly email: string;
  readonly requestedAt: number;
  /** What opened the sheet (ISS-0123), so a restored code entry keeps the purchase sign-in's
   * words. Kept apart from the purchase intent, which reopens the legacy paywall. */
  readonly purpose: SignInPurpose;
}

/** Host-persistence seam for the code flow's cross-popup-death state (plan U2/R1). The controller
 * calls these on every transition that must survive the popup closing; the host mirrors them into
 * extension storage and feeds them back through `rehydrateCodeEntry` on mount. Deliberate exits
 * ("Not now", sign-out) clear both; popup death clears nothing. */
export interface AuthPersistence {
  /** Persist the pending-OTP record; null clears it (verify success, deliberate dismiss). */
  setPendingOtp(pending: PendingOtp | null): void;
  /** Persist the purchase-intent continuation flag (locked-row tap → sign-in → auto-open paywall). */
  setPurchaseIntent(active: boolean): void;
}

/** The persisted checkout-pending record (plan U4/R3). Written BEFORE the checkout tab opens —
 * the popup dies the moment the tab takes focus, so anything not persisted first is lost.
 * `tabId` is a best-effort enrichment from the opener (U5's teardown closes the recorded tab). */
export interface CheckoutPending {
  readonly startedAt: number;
  readonly tabId?: number;
}

/** Host checkout seam (plan U4/R3/R5), injected like AuthPersistence above: the controller owns
 * the checkout state machine, the host owns the mechanics. U6 backs these with background
 * messages + chrome.tabs/chrome.storage; tests use in-memory fakes. Only web-purchasable hosts
 * (ext-chromium) wire it — the default shared wiring (Safari) stays checkout-free (R10/AE7). */
export interface UiCheckout {
  /** Ask the backend for a checkout URL (create-web-checkout, structured outcome). */
  createCheckout(): Promise<WebCheckoutOutcome>;
  /** Open the checkout tab. Resolves with the new tab's id when the host knows it — the popup
   * usually dies before this resolves, which is fine: the pending flag is already persisted. */
  openCheckoutTab(url: string): Promise<number | undefined>;
  /** Persist the pending record; null clears it. Must land synchronously-enough that a write
   * followed by popup death survives (chrome.storage queues the write, U6). */
  setPending(pending: CheckoutPending | null): void;
  /** Trigger a server reconcile (backend → entitlement-cache write). The entitled flip reaches
   * the controller through the entitlement subscription; the returned outcome only signals
   * auth-required (re-sign-in) vs keep-waiting. */
  reconcile(): Promise<CheckoutReconcileOutcome>;
}

/** Longest account deletion waits for analytics to let go of the account. */
const ANALYTICS_FORGET_LIMIT_MS = 5_000;

/** Host analytics seam. The controller reports what the person did (toggles, the sign-in funnel);
 * the host owns the client, its consent and where it runs. Fire and forget: a failing analytics
 * call must never touch the UI, so every method returns nothing. */
export interface UiAnalytics {
  track<E extends AnalyticsEventName>(name: E, props: AnalyticsEventProps<E>): void;
  /** Attribute this install to the signed-in account. */
  identify(userId: string): void;
  /** Stop attributing to the account. `forgetAccount` (deletion) also drops events still waiting
   * under it, so nothing recreates the analytics person the server is about to delete, and forgets
   * this device's cached analytics identity for `account` (the account being deleted). May resolve
   * once that is done, so deletion can wait for it (bounded; see confirmDeleteAccount). */
  reset(options?: { readonly forgetAccount?: boolean; readonly account?: string }): Promise<void> | void;
  /** This device's "Share usage data" state, or null when the build has no analytics (the switch
   * then does not render). */
  sharing?(): Promise<UsageSharingState | null>;
  /** Change it; resolves to the resulting state (Firefox's permission prompt can be declined).
   * Called synchronously from the tap, so a host that must prompt still has the user gesture. */
  setSharing?(enabled: boolean): Promise<boolean>;
  /** Remember that the one-time notice was seen. */
  acknowledgeNotice?(): void;
  /** Account-wide "Delete shared data on all devices" (U5-W3 packet B). Every call resolves null
   * when the build does not offer it (per-device identities not wired): the action then stays
   * hidden. */
  accountErasure?: UiAccountErasure;
}

/** What the settings page shows for the account-wide deletion. */
export interface UiAccountErasureView {
  /** The approved withdrawal line to show, or "none". */
  readonly withdrawal: "none" | "requested" | "verifying" | "deleted" | "failed";
  /** This device was stopped by a deletion asked on another device (shown once). */
  readonly stoppedElsewhere: boolean;
}

export interface UiAccountErasure {
  state(account: string): Promise<UiAccountErasureView | null>;
  /** Stop sharing on this device first (never a device erasure, owner decision 61), then send the
   * request with this account's session. Null when nothing was sent because sharing could not be
   * confirmed off here, or the action is not offered. Called synchronously from the confirming tap. */
  start(account: string): Promise<UiAccountErasureView | null>;
  retry(account: string): Promise<UiAccountErasureView | null>;
  /** The done line or the other-device line has been shown. */
  acknowledge(account: string): Promise<void> | void;
}

/** The account-wide deletion as the settings page renders it, for the account it belongs to. */
export interface SharedDataErasure extends UiAccountErasureView {
  readonly account: string;
}

export interface UsageSharingState {
  readonly enabled: boolean;
  /** True until the person has seen the one-time notice on a surface where sharing starts on. */
  readonly noticeNeeded: boolean;
}

export interface UiControllerDeps {
  readonly cache: SettingsCache;
  readonly host: UiHost;
  readonly auth?: UiAuth;
  /** Host persistence for pendingOtp + purchase intent. Only code-flow hosts wire it. */
  readonly persistence?: AuthPersistence;
  /** Host checkout seam (plan U4/R3). Only web-purchasable hosts wire it. */
  readonly checkout?: UiCheckout;
  /** Injected clock (ms epoch) for the resend cooldown / OTP expiry — Date.now in real wiring,
   * controlled in tests (same seam as SettingsCache / the entitlement adapters). */
  readonly clock?: () => number;
  /** Product analytics (optional: absent in tests and unconfigured builds). */
  readonly analytics?: UiAnalytics;
  /** Which screen this controller drives, reported with each switch flip. Defaults to "app". */
  readonly where?: AnalyticsWhere;
}

export class UiController {
  settings = $state<StillSettings>(DEFAULT_SETTINGS);

  // Sync + connectivity — the entrypoint updates these from SyncService events.
  #userId = $state<string | null>(null);
  get userId(): string | null {
    return this.#userId;
  }
  set userId(next: string | null) {
    // A sign-out or another account (from any path, another tab included) closes a price step
    // opened for the previous account at once, even while its card is being rebuilt (#613 D).
    if (next !== this.#userId && this.priceStepFor !== null && next !== this.priceStepFor) this.closePriceStep();
    this.#userId = next;
  }
  accountEmail = $state<string | null>(null);
  // Async teardown can advance the epoch after signed-out fields have already rendered.
  // Hosts must replace callbacks fenced to the old epoch even when those fields stay equal.
  accountRevision = $state(0);
  lastSyncedAt = $state<number | null>(null);
  pendingUpload = $state(false);
  accountManagedByApp = false;
  extensionMatchesApp = $state<boolean | null>(null);
  retrySync: (() => Promise<void>) | undefined;
  /**
   * Paid-tier committed pages only (set by createExtensionUiController): one scoped reconcile,
   * then a fresh read of the access authority, so a "known none" or a revocation shows without
   * waiting for the page's refresh timer. `declare` keeps it out of the emitted class, so builds
   * compiled with the paid tier off carry no trace of it.
   */
  declare recheckAccess?: () => Promise<AccessRecheck>;

  reconciling = $state(false);
  cloudReachable = $state(true);

  /** Backing stores for the `entitled` accessor below: the two entitlement lanes (ADR 0003).
   * Server-derived (reconcile/webhook truth, cleared on teardown) and receipt-derived (the
   * device's StoreKit receipt, R17 — SURVIVES sign-out/deletion; only a verified revocation or
   * receipt absence clears it). The UI renders their OR; sync-flavored UI keys off the server
   * lane specifically. */
  #serverEntitled = $state(false);
  #receiptEntitled = $state(false);
  /** The quieter-web success payoff (U3/R6): true from the moment entitlement turns
   * on with the paywall open until the payoff dismisses (~2.5s auto, or early on tap/Escape).
   * Never true while `entitled` is false — the setter clears it on any downgrade. */
  justUnlocked = $state(false);

  // UI-local state.
  authFlow = $state<AuthFlow>("idle");
  authError = $state<string | null>(null);

  // Code-flow state (plan U2/R1). The email a code was sent to (the sheet's input unmounts, so
  // verify/resend need it here), the visible resend countdown in whole seconds (0 = available),
  // why the last step failed, and how many codes were rejected (drives request-a-new-code).
  codeEmail = $state<string | null>(null);
  resendCooldown = $state(0);
  codeErrorKind = $state<CodeErrorKind | null>(null);
  codeAttempts = $state(0);
  /** Seconds until a rate-limited SEND unblocks (R2/R4): locks the email-view CTA and the resend
   * button, whole seconds, 0 = unlocked. Independent of `codeRequestedAt` by design — that field
   * doubles as the expiry-classification input, and stamping it on a FAILED send would corrupt
   * expired-vs-wrong judgment. */
  sendBlockRemaining = $state(0);
  /** Seconds until a rate-limited VERIFY unblocks (R3): locks the verify button. */
  verifyBlockRemaining = $state(0);
  /** Purchase-intent continuation: set by a signed-out locked-row tap so a successful sign-in
   * auto-OPENS the paywall (one confirming tap before money moves — never auto-checkout, AE1). */
  purchaseIntent = $state(false);
  /** The sign-in sheet overlays the rest of the UI when the signed-out CTA is tapped. */
  signInOpen = $state(false);
  /** Why the sheet is open (ISS-0123): Get Still Pro opens the purchase sign-in (owner ruling
   * P2-19), Restore purchase the restore sign-in (ruling C); every other way in is the
   * settings-sync sign-in. Set on each open,
   * so a closed purchase sheet never colours a later sync sign-in. */
  signInPurpose = $state<SignInPurpose>("sync");
  /** The price step on show in the sign-in panel (#613 D), or null. Set only when a purchase
   * sign-in completes on a page whose host offered one; closing it never reports an abandoned
   * sign-in, because the sign-in completed. */
  priceStep = $state.raw<SignInPriceStep | null>(null);
  /** The account the price step opened for: a sign-out or another account closes it. */
  priceStepFor = $state<string | null>(null);
  /** What the host would show after a purchase sign-in (offerPriceStep), not yet on show. */
  #priceStepOffer: SignInPriceStep | null = null;
  #priceStepReofferTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set once this run of the sign-in flow has satisfied the surface's email-consent rule. Held in
   * memory rather than persisted: leaving the flow starts it again from the disclosure, which is
   * the conservative reading of "before the email is collected", and it costs one tap. */
  emailConsentGiven = $state(false);
  /** Firefox: the permission the person declined (or withdrew) for the last send they tried. The
   * sign-in sheet shows its one line; a granted send clears it. */
  dataPermissionNotice = $state<DataPermissionKind | null>(null);
  /** Firefox: the email permission was withdrawn in about:addons and the background signed this
   * account out of sync. Only then does the signed-out sync card carry the sign-in line (a plain
   * decline at Send code stays in the sheet). Cleared once the permission is granted again. */
  emailPermissionWithdrawn = $state(false);
  paywallOpen = $state(false);
  /** Localized store price for the buy CTA (e.g. "$1.99"), set by the host from StoreKit/RevenueCat.
   * Null until loaded / on hosts without a price — the CTA then shows no price rather than a guess. */
  paywallPrice = $state<string | null>(null);
  deleteFlow = $state<DeleteFlow>("idle");
  /** The failed deletion's raw reason, for diagnostics only. Screens never show it: they always
   * show STRINGS.account.deleteError (a raw reason reads as code, e.g. "Account confirmation
   * unavailable"). */
  deleteError = $state<string | null>(null);
  /** Account completion is distinct from analytics erasure; no completion readback exists yet. */
  accountDeletion = $state.raw<AccountDeletionResult | null>(null);
  private accountConfirmation = $state.raw<{ account: VerifiedAccount; revision: number } | null>(null);
  private accountConfirmationRead = 0;

  get accountConfirmed(): boolean {
    const proof = this.accountConfirmation;
    return proof !== null && proof.revision === this.accountRevision && proof.account.id === this.userId && proof.account.emailConfirmed;
  }

  async refreshAccountConfirmation(): Promise<void> {
    const read = ++this.accountConfirmationRead;
    const identity = this.userId;
    const revision = this.accountRevision;
    this.accountConfirmation = null;
    if (!identity || !this.auth?.currentVerifiedAccount) return;
    try {
      const account = await this.auth.currentVerifiedAccount();
      if (read !== this.accountConfirmationRead || identity !== this.userId || revision !== this.accountRevision) return;
      if (account?.id === identity) this.accountConfirmation = { account, revision };
    } catch {
      // Unavailable confirmation never changes the signed-in display or free sync.
    }
  }

  purchaseFlow = $state<PurchaseFlow>("idle");
  purchaseError = $state<string | null>(null);
  /** The post-purchase success screen (R3). Suppresses the payoff while active — a purchase
   * resolves through this dedicated presentation, never the auto-dismissing one-liner. */
  successScreen = $state<SuccessScreen>("none");
  /** The checkout-pending presentation (plan U4/R3): persisted-flag lifecycle across popup deaths,
   * orthogonal to purchaseFlow (which tracks one tap's in-flight purchase). */
  checkoutFlow = $state<CheckoutFlow>("none");
  /** "Share usage data" on this device; null hides the switch (no analytics in this build). */
  usageSharing = $state<boolean | null>(null);
  /** Bumped when the switch changes, so a sharing read that straddles the change is not shown. */
  private usageSharingRevision = 0;
  /** Switch changes not yet settled: a read made while one is pending is not shown either. */
  private usageTogglesInFlight = 0;
  /** The one-time notice that usage sharing is on (Chrome and the Apple apps). */
  usageNoticeVisible = $state(false);
  /** Account-wide "Delete shared data on all devices"; null hides it (not offered, or signed out). */
  sharedData = $state.raw<SharedDataErasure | null>(null);
  /** A deletion request (or its retry) is on its way: the action waits. */
  sharedDataSending = $state(false);

  readonly host: UiHost;
  private readonly cache: SettingsCache;
  private readonly auth?: UiAuth;
  private readonly persistence?: AuthPersistence;
  private readonly checkout?: UiCheckout;
  private readonly analytics?: UiAnalytics;
  private readonly where: AnalyticsWhere;
  private readonly now: () => number;
  /** When the current code was requested — drives the resend countdown and expiry detection. */
  private codeRequestedAt: number | null = null;
  /** Bumped by any deliberate exit from the sign-in flow (dismiss). An
   * async auth call captures it before its await and bails if it changed — so a request/verify the
   * user abandoned mid-flight can't still persist a pendingOtp record or silently sign them in (F6,
   * mirrors pollReconcile's post-await re-check). */
  private authFlowGeneration = 0;
  /** Synchronous in-flight guard for resend: the resend cooldown only starts AFTER the request
   * resolves, so two rapid taps would both pass the cooldown check and fire concurrent requests
   * without this (F7). */
  private resendInFlight = false;
  /** Ticks the visible countdown once a second while a cooldown runs; self-clears at 0 (the popup
   * dies with the sheet anyway, so no destroy hook is needed). */
  private cooldownTimer: ReturnType<typeof setInterval> | null = null;
  /** Rate-limit lock deadlines + tickers (R2/R3) — same one-second idiom as cooldownTimer. */
  private sendBlockedUntil: number | null = null;
  private sendBlockTimer: ReturnType<typeof setInterval> | null = null;
  private verifyBlockedUntil: number | null = null;
  private verifyBlockTimer: ReturnType<typeof setInterval> | null = null;
  /** Auto-dismisses the payoff after PAYOFF_DURATION_MS; cleared on early dismiss (U3/R6). */
  private payoffTimer: ReturnType<typeof setTimeout> | null = null;
  /** The local mirror of the persisted checkout-pending record (U4/R3) — kept so re-invoking
   * checkout / start-over can replace or clear the flag without a storage round-trip. */
  private checkoutPending: CheckoutPending | null = null;
  /** The fast-poll window's timer + call count (3s × 10, then quiet-pending). Plain setTimeout is
   * the fake-timer seam, matching the payoff/cooldown pattern. */
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollCount = 0;
  /** Page-lifetime watchers (the account-status poll) the controller's owner stops on destroy. */
  private readonly teardowns: (() => void)[] = [];

  constructor(deps: UiControllerDeps) {
    this.cache = deps.cache;
    this.host = deps.host;
    this.auth = deps.auth;
    this.persistence = deps.persistence;
    this.checkout = deps.checkout;
    this.analytics = deps.analytics;
    this.where = deps.where ?? "app";
    this.now = deps.clock ?? (() => Date.now());
    this.settings = deps.cache.current();
    deps.cache.subscribe((s) => {
      this.settings = s;
    });
    void this.refreshUsageSharing();
  }

  /** Registers a watcher that must stop when the UI owning this controller is destroyed. */
  addTeardown(stop: () => void): void {
    this.teardowns.push(stop);
  }

  /** Stops every registered page-lifetime watcher. Called by the component that owns the
   * controller when it unmounts; safe to call more than once. */
  dispose(): void {
    for (const stop of this.teardowns.splice(0)) stop();
    if (this.#priceStepReofferTimer !== null) clearTimeout(this.#priceStepReofferTimer);
    this.#priceStepReofferTimer = null;
  }

  // ── "Share usage data" ───────────────────────────────────────────────────────────────────────

  /**
   * Ask the host for this device's sharing state again and show what it now knows. The first read
   * runs in the constructor, often before the host has finished starting (the Apple app builds
   * this controller before `analytics.start()`), so an unknown first answer must not hide the
   * switch for the whole session (ISS-0111): hosts call this once their analytics has started or
   * returned to the foreground, and the controller calls it after a sign-out or account deletion.
   * An unknown answer never replaces a known state, and an answer read across a switch change, or
   * while one is pending, is dropped (the change's own result stands).
   */
  async refreshUsageSharing(): Promise<void> {
    const revision = this.usageSharingRevision;
    const pendingAtStart = this.usageTogglesInFlight > 0;
    let state: UsageSharingState | null | undefined;
    try {
      state = await this.analytics?.sharing?.();
    } catch {
      return; /* no switch rather than a wrong one */
    }
    if (!state || pendingAtStart || this.usageTogglesInFlight > 0 || revision !== this.usageSharingRevision) return;
    this.usageSharing = state.enabled;
    this.usageNoticeVisible = state.enabled && state.noticeNeeded;
  }

  toggleUsageSharing(): void {
    const setSharing = this.analytics?.setSharing;
    if (this.usageSharing === null || !setSharing) return;
    const wanted = !this.usageSharing;
    this.dismissUsageNotice();
    let request: Promise<boolean>;
    try {
      // No await before this call: Firefox's permission prompt needs the tap's user gesture.
      request = setSharing.call(this.analytics, wanted);
    } catch {
      return;
    }
    this.usageSharingRevision += 1;
    this.usageTogglesInFlight += 1;
    void request.then(
      (enabled) => {
        this.usageTogglesInFlight -= 1;
        this.usageSharingRevision += 1;
        this.usageSharing = enabled;
      },
      () => {
        this.usageTogglesInFlight -= 1;
        this.usageSharingRevision += 1;
        /* the previous state stands */
      },
    );
  }

  dismissUsageNotice(): void {
    if (!this.usageNoticeVisible) return;
    this.usageNoticeVisible = false;
    this.analyticsCall((a) => a.acknowledgeNotice?.());
  }

  /** Entitlement as the UI renders it. Hosts still assign it like a plain property (apple-session's
   * onSyncState, the extension entitlement-storage subscription), but it routes through this
   * accessor pair so the controller itself observes the false→true transition — ONE payoff rule
   * for every host (U3/R6), instead of per-host dismiss calls.
   *
   * Ordering (R6: the payoff fires only AFTER the entitlement store write has landed): this
   * property is driven by the entitlement storage subscription on extension hosts — which fires
   * only once the record write landed — and by explicit setters after a server-confirmed reconcile
   * on Apple. So observing the controller's own transition IS the after-the-write signal; no extra
   * synchronization is needed here. */
  get entitled(): boolean {
    return this.#serverEntitled || this.#receiptEntitled;
  }

  /** SERVER-LANE setter — existing hosts assign it like a plain property (apple-session's
   * onSyncState, the extension entitlement-storage subscription). Teardown's `entitled = false`
   * clears only this lane: receipt-derived Pro survives sign-out by design (R6). */
  set entitled(value: boolean) {
    this.applyEntitlementInput(() => {
      this.#serverEntitled = value;
    });
  }

  /** The server lane alone — sync-flavored UI and the attach evaluation key off this, because the
   * merged `entitled` is true for a receipt-only device that the ACCOUNT doesn't yet own. */
  get serverEntitled(): boolean {
    return this.#serverEntitled;
  }

  get receiptEntitled(): boolean {
    return this.#receiptEntitled;
  }

  /** RECEIPT-LANE setter (R17) — fed from the bridge's receipt reads by the Apple session. */
  set receiptEntitled(value: boolean) {
    this.applyEntitlementInput(() => {
      this.#receiptEntitled = value;
    });
  }

  /** One transition rule over the MERGED entitlement, whichever lane moved: payoff on a rise with
   * a paywall surface open (unless the success screen owns the moment), checkout-pending lifecycle
   * ends on a rise, and the payoff never renders against a false entitlement. */
  private applyEntitlementInput(mutate: () => void): void {
    const before = this.entitled;
    mutate();
    const after = this.entitled;
    const rose = !before && after;
    // A rise that resolves a PENDING purchase (Ask-to-Buy approval, webhook landing) is a
    // purchase moment: it routes to the success screen, never the auto-dismissing payoff —
    // regardless of whether the server reconcile or the receipt read delivered the flip first
    // (the two race on foreground; adversarial review pin).
    if (rose && this.purchaseFlow === "pending") {
      this.showPurchaseSuccess();
      this.clearCheckoutPending();
      return;
    }
    // Payoff only when a paywall surface is open (a quiet background unlock stays quiet, R6).
    // Eligibility is judged BEFORE the pending flag is cleared below — the checkout-pending
    // presentation is exactly what makes a rehydrated paying user eligible (U4).
    if (rose && this.payoffEligible) this.showPayoff();
    // Confirmed entitlement ends any checkout-pending lifecycle: clear the persisted flag and
    // stop polling — the payoff (above) fires exactly once, on this edge (U4/R6).
    if (rose) this.clearCheckoutPending();
    // Ordering pin: the payoff must never render against a false entitlement — a revocation or
    // teardown mid-payoff clears it immediately.
    if (!after) this.clearPayoff();
  }

  /** Whether an entitled false→true transition should celebrate (U3/R6): while the paywall is
   * open, or while a checkout-pending presentation (U4: checking / quiet-pending / stale /
   * auth-required) is active — that presentation is a paywall-independent rehydration surface,
   * and a paying user must get the payoff, never a quiet unlock. */
  private get payoffEligible(): boolean {
    // The success screen owns purchase moments (R3): while it is active (or about to be — the
    // session shows it before feeding the receipt flip), the quiet payoff stays out of the way.
    if (this.successScreen !== "none") return false;
    return this.paywallOpen || this.checkoutFlow !== "none";
  }

  /** Resolve a completed purchase into the success screen (R3): signed-out buyers get the
   * optional-account pitch; signed-in buyers get the sync confirmation. Renders in the paywall
   * sheet with NO auto-dismiss — leaving is an explicit choice ("Not now" / account CTA). */
  showPurchaseSuccess(): void {
    // Dormant paid tier: see openPaywall below. Nothing can be purchased, so there is no purchase
    // to celebrate, and the success screen only exists inside the sheet that no longer mounts.
    if (!PAID_TIER_ENABLED) return;
    this.clearPayoff();
    this.successScreen = this.userId === null ? "account-pitch" : "synced";
    this.paywallOpen = true;
    this.purchaseFlow = "idle";
    this.purchaseError = null;
  }

  /** The success screen's account CTA: hand off to the sign-in sheet (the attach happens inside
   * the session's enterSession once the code verifies — no purchase intent needed; they own Pro).
   * Dismissal ("Not now" / Done / Escape) goes through dismissPaywall, which clears the success
   * screen along with the rest of the sheet state — one dismissal path, no sibling to drift. */
  createAccountFromSuccess(): void {
    this.successScreen = "none";
    this.paywallOpen = false;
    this.openSignIn();
  }

  /** Show the payoff and schedule its auto-dismiss. The payoff supersedes any in-flight/outcome
   * purchase copy (e.g. Apple's "pending" after an Ask-to-Buy approval finally reconciles). Plain
   * setTimeout is the settable timeout seam — tests drive it with vitest fake timers, matching the
   * resend-cooldown pattern (U3/R6). */
  private showPayoff(): void {
    this.justUnlocked = true;
    // The payoff renders inside the paywall sheet; when eligibility came from the checkout-pending
    // presentation with the sheet dismissed (U4), surface the sheet so the payoff is seen.
    this.paywallOpen = true;
    this.purchaseFlow = "idle";
    this.purchaseError = null;
    this.clearPayoffTimer();
    this.payoffTimer = setTimeout(
      () => this.dismissPaywall(),
      PAYOFF_DURATION_MS,
    );
  }

  private clearPayoff(): void {
    this.clearPayoffTimer();
    this.justUnlocked = false;
  }

  private clearPayoffTimer(): void {
    if (this.payoffTimer !== null) {
      clearTimeout(this.payoffTimer);
      this.payoffTimer = null;
    }
  }

  /**
   * Which sync card to draw.
   *
   * Three of these states exist only to describe what an entitlement did or did not grant, so
   * while the paid tier is dormant behind PAID_TIER_ENABLED they are unreachable and the card
   * turns on one fact: whether there is an account. Someone signed out is signed out whether or
   * not their device carries an old purchase; someone signed in is syncing whether or not they
   * ever bought anything. The three branches are preserved, not deleted, and each one's condition
   * returns with the switch.
   */
  get popupState(): PopupState {
    if (this.userId && !this.cloudReachable) return "cloud-unreachable";
    // Receipt-entitled with no session (purchase-first): Pro is ACTIVE — the home screen must not
    // render a buy CTA that startUpgrade() would silently no-op on. Sign-in stays visible (R3/R9).
    if (!this.userId) {
      return PAID_TIER_ENABLED && this.entitled ? "pro-no-account" : "signed-out";
    }
    if (this.reconciling) return "entitlement-pending";
    if (PAID_TIER_ENABLED && !this.entitled) return "not-entitled";
    // Sync-flavored state keys off the SERVER lane: a signed-in user whose Pro is receipt-only
    // (family-shared receipt is attach-ineligible; or the attach/webhook hasn't landed) is NOT
    // synced, because claiming a sync that will never happen would be false, possibly permanently
    // (Codex review pin). Device Pro still unlocks the rows via the merged `entitled`. With the
    // paid tier dormant this cannot arise: settings sync follows the account, not the receipt.
    if (PAID_TIER_ENABLED && !this.serverEntitled) return "pro-device-only";
    return "entitled-syncing";
  }

  /** Whether the host wired account deletion (so the UI shows the Delete account affordance, R/5.1.1). */
  get canDeleteAccount(): boolean {
    return typeof this.auth?.deleteAccount === "function";
  }

  /** Whether this host wired an auth path at all. The Safari extension doesn't, so the UI must
   * not render a sign-in CTA there — a send button with no auth behind it would silently do
   * nothing. Requires an actual sign-in capability (magic link or code), not just the interface. */
  get canSignIn(): boolean {
    return typeof this.auth?.signIn === "function" || this.canUseCode;
  }

  /** What this surface must show before the email field appears, or "none". */
  get emailConsent(): EmailConsent {
    return this.host.emailConsent ?? "none";
  }

  /** Whether the sheet must show its separate consent step before offering the email field. A
   * purchase sign-in on Chrome and Firefox has none (#613 C): its notice sits on the email step and
   * the click on Send code is the agreement. Settings sync and Restore keep the separate step. */
  get needsEmailConsent(): boolean {
    return this.emailConsent !== "none" && !this.emailConsentGiven && !this.emailNoticeOnEmailStep;
  }

  /** Chrome and Firefox purchase sign-in (#613 C): the store-required notice is drawn on the email
   * step, between the field and Send code, instead of on a separate step. */
  get emailNoticeOnEmailStep(): boolean {
    return this.emailConsent !== "none" && this.signInPurpose === "purchase";
  }

  /** The host learned that the email permission was withdrawn (Firefox's add-on manager) and the
   * account signed out of sync: say so on the sync card and in the sheet. */
  showEmailPermissionWithdrawn(): void {
    this.emailPermissionWithdrawn = true;
    this.dataPermissionNotice = "email";
  }

  /** The email permission is granted again (about:addons, or a granted Send code): drop the lines. */
  clearEmailPermissionWithdrawn(): void {
    this.emailPermissionWithdrawn = false;
    if (this.dataPermissionNotice === "email") this.dataPermissionNotice = null;
  }

  /**
   * Settle a Firefox data-permission ask made earlier in the same tap. No ask (every other host)
   * means permitted. A declined, refused or failed ask means nothing may be sent: the notice says
   * why. A granted one clears its notice.
   */
  private async permitted(asked: Promise<boolean> | undefined, kind: DataPermissionKind): Promise<boolean> {
    if (asked === undefined) return true;
    const granted = await asked.then(
      (answer) => answer === true,
      () => false,
    );
    if (!granted) this.dataPermissionNotice = kind;
    else if (kind === "email") this.clearEmailPermissionWithdrawn();
    else if (this.dataPermissionNotice === kind) this.dataPermissionNotice = null;
    return granted;
  }

  /** The consent step's one affirmative action. The sheet only enables it once the surface's own
   * requirement is met, which on Firefox means an explicit yes rather than merely reading. On a
   * purchase sign-in the sheet calls it from the click on Send code, beside the notice. */
  acceptEmailConsent(): void {
    this.emailConsentGiven = true;
  }

  /** Whether this host signs in by emailed 6-digit code (plan U2/R1) — capability-driven, never
   * user-agent sniffing. Both methods must be wired for the code-entry UI to render. */
  get canUseCode(): boolean {
    return (
      typeof this.auth?.requestCode === "function" &&
      typeof this.auth?.verifyCode === "function"
    );
  }

  /** After repeated rejected codes the remedy is a fresh code, not retyping (R1: the server
   * invalidates the token) — the sheet foregrounds the request-a-new-code affordance. */
  get suggestNewCode(): boolean {
    return this.codeAttempts >= CODE_ATTEMPTS_BEFORE_NEW_CODE;
  }

  toggleGlobal(): void {
    const enabled = !this.settings.globalOn;
    void this.cache.setGlobalOn(enabled);
    this.track("global_toggled", { enabled, where: this.where });
  }

  toggleService(id: ServiceId): void {
    const enabled = !this.settings.services[id];
    void this.cache.setService(id, enabled);
    this.track("service_toggled", { service: id, enabled, where: this.where });
  }

  /** True when a service's surfaces are Pro-gated and this user isn't entitled — the row renders
   * locked (🔒 → paywall) instead of a toggle that would flip without blocking anything. */
  isLocked(id: ServiceId): boolean {
    // Nothing is locked while the paid tier is dormant behind PAID_TIER_ENABLED: every row is a
    // live toggle for everyone, and the lock returns with the switch.
    return PAID_TIER_ENABLED && !this.entitled && PRO_SERVICE_IDS.has(id);
  }

  /** Start the Pro upgrade path. NATIVE-purchase hosts (Apple — no checkout seam) open the
   * paywall directly regardless of session: purchase requires no account (purchase-first,
   * Guideline 5.1.1(v); plan 2026-07-15-001). WEB-checkout hosts keep sign-in-first — there the
   * account is the entitlement's delivery mechanism, not a compliance choice — recording purchase
   * intent so a successful sign-in continues to the paywall without re-tapping. Hosts without a
   * purchase path get the explanatory paywall state. */
  startUpgrade(): void {
    // The upgrade path is preserved and unreachable while the paid tier is dormant behind
    // PAID_TIER_ENABLED. There is nothing to buy, so every entry point into it is a no-op.
    if (!PAID_TIER_ENABLED) return;
    // Also a no-op while a purchase/restore is in flight — a second trigger (locked-row tap,
    // upgrade CTA) must not reset purchaseFlow mid-purchase.
    if (this.entitled || this.purchaseBusy) return;
    if (this.canWebCheckout && this.canSignIn && !this.userId) {
      this.setPurchaseIntent(true);
      this.openSignIn("purchase");
      return;
    }
    this.openPaywall();
  }

  /** Tap on a locked row: the Pro discovery surface. */
  lockedTap(): void {
    this.startUpgrade();
  }

  /** Open the sign-in sheet. `purpose` is what opened it: "purchase" from Get Still Pro and its
   * continuations, "restore" from a signed-out Restore purchase, "link" from the Apple app's
   * "Link Still Pro to your account", otherwise settings sync. */
  openSignIn(purpose: SignInPurpose = "sync"): void {
    if (!this.signInOpen) this.track("sign_in_opened", {});
    this.signInPurpose = purpose;
    this.signInOpen = true;
  }

  /** Chrome and Firefox Settings (#613 D): the price step this page shows after a purchase sign-in
   * completes in its panel, or null to offer none. Only the browser Settings card offers one. */
  offerPriceStep(step: SignInPriceStep | null): void {
    this.#priceStepOffer = step;
    if (this.#priceStepReofferTimer !== null) clearTimeout(this.#priceStepReofferTimer);
    this.#priceStepReofferTimer = null;
    if (this.priceStep === null) return;
    // The step on show belongs to the panel's one price-step slot, not to one copy of the card: a
    // card rebuilt while it shows (its settings read again) takes the step over, and a withdrawn
    // one holds it, busy and inert, until the card comes back, closing only if it does not.
    if (step !== null) {
      this.priceStep = step;
      return;
    }
    const shown = this.priceStep;
    this.priceStep = { ...(shown.price ? { price: shown.price } : {}), status: "checking", buy: () => {} };
    this.#priceStepReofferTimer = setTimeout(() => {
      this.#priceStepReofferTimer = null;
      if (this.#priceStepOffer === null && this.priceStep !== null) this.closePriceStep();
    }, PRICE_STEP_REOFFER_MS);
  }

  /** The host that offered `step` is going away: withdraw it, unless another copy of the card has
   * already offered its own (a rebuilt card may mount before the old one is torn down). */
  withdrawPriceStep(step: SignInPriceStep): void {
    if (this.#priceStepOffer === step) this.offerPriceStep(null);
  }

  /** Close the price step: Cancel, Escape, the dimmed area, or a state in which the Settings card
   * would not offer the purchase. The sign-in completed, so no sign_in_abandoned. */
  closePriceStep(): void {
    if (this.#priceStepReofferTimer !== null) clearTimeout(this.#priceStepReofferTimer);
    this.#priceStepReofferTimer = null;
    this.priceStep = null;
    this.priceStepFor = null;
  }

  dismissSignIn(): void {
    if (this.priceStep !== null) {
      this.closePriceStep();
      return;
    }
    if (this.signInOpen) this.track("sign_in_abandoned", { stage: this.inCodeFlow ? "code" : "email" });
    this.authFlowGeneration += 1; // cancel any in-flight send/verify/resend continuation (F6)
    this.signInOpen = false;
    this.emailConsentGiven = false; // a fresh start asks again before collecting anything
    // A deliberate "Not now" abandons the code flow entirely (unlike popup death, which persists
    // it): clear the pending OTP so the next open starts fresh at the email field (R1).
    if (this.inCodeFlow) {
      this.clearCodeFlow();
      this.persistence?.setPendingOtp(null);
      this.authFlow = "idle";
    }
    // Any deliberate dismissal also abandons the purchase continuation — a stale intent flag must
    // never auto-open the paywall after a later, unrelated sign-in.
    this.setPurchaseIntent(false);
    // Reset terminal auth states so reopening the sheet starts fresh at the email field — otherwise a
    // lingering "sent" lands on a Resend that fires with an empty email (the sheet's local input is
    // unmounted on close), and a lingering "error" shows a stale message.
    // Reset "sending" too: the generation bump above discards the in-flight send continuation, so a
    // dismissal mid-first-send would otherwise leave the reopened sheet stuck on a disabled
    // "Sending…" CTA (no reset path on the long-lived Apple webview short of an app relaunch).
    if (
      this.authFlow === "error" ||
      this.authFlow === "sent" ||
      this.authFlow === "sending"
    )
      this.authFlow = "idle";
    this.authError = null;
    // An email-view send lock (no code flow entered yet) is UI-only state — clear it with the
    // sheet for the same reason clearCodeFlow clears the in-flow locks.
    this.clearSendBlock();
  }

  openPaywall(): void {
    // The paid tier is dormant behind PAID_TIER_ENABLED, and the sheet this opens is not rendered
    // while it is. Refusing here, at the funnel rather than at the render, is what stops the
    // machinery behind the sheet from running against UI nobody can see or dismiss: the payoff
    // timer, the success screen, and the checkout poll window all key off paywallOpen.
    if (!PAID_TIER_ENABLED) return;
    if (this.purchaseBusy) return; // re-opening must not reset an in-flight purchase
    this.paywallOpen = true;
    this.purchaseFlow = "idle";
    this.purchaseError = null;
  }

  dismissPaywall(): void {
    // An early tap/Escape ends the payoff too; clearing the timer keeps a stale auto-dismiss from
    // firing into a later, unrelated paywall session (U3/R6). Escape on the success screen is an
    // explicit dismissal (equivalent to "Not now") — never an auto-dismiss.
    this.clearPayoff();
    this.successScreen = "none";
    this.paywallOpen = false;
    this.purchaseFlow = "idle";
    this.purchaseError = null;
  }

  // ── Purchase / restore flow (P1 #5) ─────────────────────────────────────────────────────────────

  /** Whether a purchase or restore is in flight — used to disable duplicate taps. */
  get purchaseBusy(): boolean {
    return (
      this.purchaseFlow === "purchasing" ||
      this.purchaseFlow === "opening-checkout" ||
      this.purchaseFlow === "restoring"
    );
  }

  /** Mark a purchase as started (disables the CTA). The host then drives the native purchase and
   * reports back via setPurchaseOutcome. No-op while already busy (duplicate-tap guard). */
  beginPurchase(): boolean {
    if (this.purchaseBusy) return false;
    this.purchaseFlow = "purchasing";
    this.purchaseError = null;
    return true;
  }

  /** Map the native purchase result to a visible flow state. `purchased` resets to idle (the host
   * dismisses the sheet + re-enters session); everything else keeps the sheet open with a message. */
  setPurchaseOutcome(result: PurchaseResult): void {
    switch (result.outcome) {
      case "purchased":
        this.purchaseFlow = "idle";
        this.purchaseError = null;
        break;
      case "pending":
        this.purchaseFlow = "pending";
        break;
      case "cancelled":
        this.purchaseFlow = "cancelled";
        break;
      case "unavailable":
        this.purchaseFlow = "unavailable";
        break;
      case "staleIdentity":
        // Signed out, but the purchase identity couldn't be verified anonymous (R15 — a prior
        // sign-out's logOut may have failed). The sheet renders a "Try again" CTA that re-runs
        // the native reset-then-purchase sequence — never a "sign out" instruction (the user
        // already is).
        this.purchaseFlow = "stale-identity";
        break;
      case "failed":
        this.purchaseFlow = "failed";
        this.purchaseError = result.error ?? null;
        break;
    }
  }

  /** Mark a restore as started (disables the CTA). No-op while already busy. */
  beginRestore(): boolean {
    if (this.purchaseBusy) return false;
    this.purchaseFlow = "restoring";
    this.purchaseError = null;
    return true;
  }

  /** Report the restore result. Restored → idle (host dismisses + re-enters); nothing → a note. */
  setRestoreOutcome(restored: boolean): void {
    this.purchaseFlow = restored ? "idle" : "restored-none";
  }

  // ── Web checkout flow (plan U4/R3/R5) ───────────────────────────────────────────────────────────

  /** Whether this host purchases through a web checkout tab (the injected seam, U6) — the paywall
   * CTA then drives startWebCheckout instead of the host's native onGet closure. */
  get canWebCheckout(): boolean {
    return this.host.canPurchase && this.checkout !== undefined;
  }

  /** The paywall CTA on a web host: create-checkout with structured outcome routing (U4). Also the
   * retry from the stale find-my-purchase state — invoking checkout while a pending flag exists
   * REPLACES the flag (the server 409 is the double-entitlement guard); abandonment must never
   * trap the buyer for 24h. */
  async startWebCheckout(): Promise<void> {
    if (!this.checkout || this.purchaseBusy) return;
    // Firefox: starting a checkout sends purchase data, an optional data-collection permission
    // there. Asked inside this tap, before anything is awaited.
    const asked = this.host.dataPermission?.ask("purchase");
    // A fresh checkout supersedes any pending presentation/poll window (replace, not block).
    this.stopPollTimer();
    this.checkoutFlow = "none";
    this.purchaseFlow = "opening-checkout";
    this.purchaseError = null;
    if (asked !== undefined && !(await this.permitted(asked, "purchase"))) {
      this.purchaseFlow = "failed";
      this.purchaseError = DATA_PERMISSION_COPY.purchase;
      return;
    }
    const outcome = await this.checkout.createCheckout();
    switch (outcome.kind) {
      case "checkout-url": {
        // Persist BEFORE opening the tab: the popup dies the moment the tab takes focus (R3), so
        // a flag written after tabs.create would be lost with it.
        const pending: CheckoutPending = { startedAt: this.now() };
        this.setCheckoutPending(pending);
        const tabId = await this.checkout.openCheckoutTab(outcome.url);
        // Best-effort enrichment — in a popup this line usually never runs (the popup is dead).
        if (tabId !== undefined) this.setCheckoutPending({ ...pending, tabId });
        // A surviving context (options page) settles into the quiet-pending presentation: polling
        // costs a live RC query per hit, so fast-poll windows start on reopen/rehydration (U4).
        this.purchaseFlow = "idle";
        this.checkoutFlow = "quiet-pending";
        return;
      }
      case "already-entitled": {
        // R5/AE4: the cross-device restore case is a SUCCESS path — reconcile writes the cache,
        // the entitled flip arrives through the subscription and fires the payoff. Never an error.
        if (this.entitled || this.justUnlocked) {
          // The host's reconcile already landed before this outcome arrived — payoff handled.
          if (!this.justUnlocked) this.purchaseFlow = "idle";
          return;
        }
        this.purchaseFlow = "restoring";
        const result = await this.checkout.reconcile();
        if (this.entitled || this.justUnlocked) return; // write landed mid-await; payoff superseded
        if (result === "auth-required") {
          this.enterCheckoutAuthRequired();
          return;
        }
        if (result === "entitled") return; // cache write in flight — the flip fires the payoff (R6)
        // Entitled server-side (the 409) but the confirming reconcile couldn't land right now
        // (offline): calm retry copy, CTA re-enabled — still never an error state (R5).
        this.purchaseFlow = "unavailable";
        return;
      }
      case "auth-required":
        // Session died before checkout could start: re-sign-in affordance; the entitlement cache
        // and any prior pending flag both survive (KTD auth-required ≠ teardown).
        this.enterCheckoutAuthRequired();
        return;
      case "unavailable":
        // Calm failure copy; not busy, so the CTA re-enables for a retry (R3).
        this.purchaseFlow = "unavailable";
        return;
    }
  }

  /** Host rehydration input (U4/R3): called on mount with the persisted checkout-pending record.
   * Fresh pending → "checking your purchase…" + a fresh fast-poll window (reopening the popup IS
   * the retry gesture); >24h or garbage/missing startedAt → the stale find-my-purchase state —
   * expired-pending, never NaN-comparison limbo (mirrors the chrome-adapter garbage-timestamp
   * rule). Already entitled (the background nudge won the race, AE3) → clear the moot flag. */
  rehydrateCheckoutPending(
    pending: { startedAt?: number; tabId?: number } | null | undefined,
  ): void {
    if (!this.checkout || pending === null || pending === undefined) return;
    // A checkout that can no longer complete is moot while the paid tier is dormant behind
    // PAID_TIER_ENABLED, so clear the record instead of presenting it. Presenting would start a
    // repeating entitlement poll behind a sheet that does not render, and the only control that
    // cancels it ("I didn't finish checkout") lives inside that sheet. Clearing is what frees a
    // user carrying a stale flag from an older install: it happens once, and never again.
    if (!PAID_TIER_ENABLED) {
      this.setCheckoutPending(null);
      return;
    }
    if (this.entitled) {
      this.setCheckoutPending(null);
      return;
    }
    const at = pending.startedAt;
    // Normalize a garbage/missing startedAt to a just-expired stamp: there is nothing to measure
    // the 24h window from, so the record reads as expired-pending through the one shared
    // presentation path below — never a NaN comparison, never an eternal "checking".
    const startedAt =
      typeof at === "number" && Number.isFinite(at)
        ? at
        : this.now() - CHECKOUT_PENDING_TTL_MS - 1;
    this.presentCheckoutPending({ startedAt, tabId: pending.tabId });
  }

  /** "I didn't finish checkout — start over" (U4): clears the pending flag immediately and
   * re-enables the CTA. Checkout abandonment is the most common outcome — never a 24h trap. */
  abandonCheckout(): void {
    this.clearCheckoutPending();
    this.purchaseFlow = "idle";
    this.purchaseError = null;
  }

  /** The auth-required re-sign-in affordance (U4): the session is dead, so reflect it locally —
   * WITHOUT teardown semantics: no entitlement write (the cache rides out its TTL), no pending
   * clear (the purchase may have happened). Purchase intent makes the paywall reopen after the
   * sign-in completes, and verifyCode resumes the pending presentation (one continuous flow). */
  reSignInFromCheckout(purpose: "purchase" | "restore" = "purchase"): void {
    this.accountRevision++;
    this.accountEmail = null;
    this.lastSyncedAt = null;
    this.pendingUpload = false;
    this.userId = null; // local mirror of the dead session — NOT resetToSignedOut (no downgrade)
    this.stopPollTimer(); // polls would keep hitting 401; sign-in restarts the window
    this.paywallOpen = false;
    this.setPurchaseIntent(true);
    // The legacy paywall's Restore reaches here too; its sheet is the restore sign-in (ISS-0123).
    this.openSignIn(purpose);
  }

  /** Shared presentation for a (normalized) pending record: stale → find-my-purchase; fresh →
   * checking + a fast-poll window. Both surface through the paywall sheet — the rehydrated
   * pending state counts as paywall-open (U3 rule / U4). */
  private presentCheckoutPending(pending: CheckoutPending): void {
    this.checkoutPending = pending;
    this.paywallOpen = true;
    this.purchaseFlow = "idle";
    this.purchaseError = null;
    if (this.now() - pending.startedAt > CHECKOUT_PENDING_TTL_MS) {
      this.stopPollTimer();
      this.checkoutFlow = "stale-pending";
      return;
    }
    this.startPollWindow();
  }

  /** A fresh fast-poll window: reconcile now, then every 3s up to the cap (U4). */
  private startPollWindow(): void {
    this.stopPollTimer();
    this.pollCount = 0;
    this.checkoutFlow = "checking";
    void this.pollReconcile();
  }

  private async pollReconcile(): Promise<void> {
    if (!this.checkout || this.checkoutFlow !== "checking") return;
    this.pollCount += 1;
    const outcome = await this.checkout.reconcile();
    // The window may have ended mid-await: the entitled flip cleared pending (payoff path), or
    // start-over / a fresh checkout superseded it — never act on a stale poll.
    if (this.checkoutFlow !== "checking") return;
    if (outcome === "auth-required") {
      this.enterCheckoutAuthRequired();
      return;
    }
    if (this.pollCount >= CHECKOUT_POLL_MAX) {
      // Cap reached (each poll is a live RC query): rest in the quiet-pending copy — reopening
      // the popup starts a fresh window, and the background nudge (AE3) keeps working meanwhile.
      this.checkoutFlow = "quiet-pending";
      return;
    }
    this.pollTimer = setTimeout(
      () => void this.pollReconcile(),
      CHECKOUT_POLL_INTERVAL_MS,
    );
  }

  private enterCheckoutAuthRequired(): void {
    this.stopPollTimer();
    this.checkoutFlow = "auth-required";
    this.purchaseFlow = "idle";
    this.purchaseError = null;
  }

  /** Persist (or clear) the pending record through the host seam, mirroring it locally. */
  private setCheckoutPending(pending: CheckoutPending | null): void {
    this.checkoutPending = pending;
    this.checkout?.setPending(pending);
  }

  /** End the pending lifecycle everywhere: poll window, presentation, persisted flag. Runs on the
   * entitled flip (purchase confirmed), start-over, and teardown. */
  private clearCheckoutPending(): void {
    this.stopPollTimer();
    if (this.checkoutPending !== null) this.setCheckoutPending(null);
    this.checkoutFlow = "none";
  }

  private stopPollTimer(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** The sheet's one send action. Code-capable hosts get the code flow (→ code-entry); everyone
   * else keeps the magic link (→ sent). Same button, capability-driven path (plan U2). */
  async signIn(email: string): Promise<void> {
    // The store's own requirement, enforced here and not only in the sheet. On a surface that has
    // to disclose or ask before an email address is collected, no address may leave this device
    // until that step is satisfied, whoever is calling. The sheet does not render an email field
    // before then, so this covers a programmatic caller rather than a person. A purchase sign-in's
    // notice is satisfied only by the click on Send code beside it (the sheet records it there).
    if (this.emailConsent !== "none" && !this.emailConsentGiven) return;
    if (
      !this.auth ||
      this.authFlow === "sending" ||
      this.authFlow === "verifying" ||
      this.sendBlockRemaining > 0 // rate-limit lock (R2), the sheet disables the CTA; this covers programmatic callers
    )
      return;
    // Gate the request on a syntactically valid address so a malformed email never issues a
    // failing auth call (the sheet disables the button for the same reason; this also covers a
    // programmatic caller). No-op rather than an error state — nothing was attempted.
    if (!isValidEmail(email)) return;
    // Firefox: the email address leaves this device only with its optional data-collection
    // permission. Asked here, inside the tap and before anything is awaited, because Firefox only
    // prompts from a user action and an awaiting handler has stopped being one.
    const asked = this.host.dataPermission?.ask("email");
    if (this.canUseCode) {
      await this.sendCode(email, asked);
      return;
    }
    if (!this.auth.signIn) return;
    this.authFlow = "sending";
    this.authError = null;
    if (asked !== undefined && !(await this.permitted(asked, "email"))) {
      this.authFlow = "idle";
      return;
    }
    const { error } = await this.auth.signIn(email);
    if (error) {
      this.authFlow = "error";
      // Diagnostics only: the sheet shows its written line, never this raw reason.
      this.authError = error;
      console.error("Sign-in request failed:", error);
    } else {
      this.authFlow = "sent";
    }
  }

  // ── Email-OTP code flow (plan U2/R1) ────────────────────────────────────────────────────────────

  /** Request a code and land on code entry. On failure the shared "error" state renders the
   * code-flow copy (the sheet branches on canUseCode) — authError stays null so no raw backend
   * text can ever reach the code path. A rate-limited first send (R2 — the state a user hits
   * under the hourly SMTP cap) additionally locks the email-view CTA: retrying cannot help and
   * only extends the server window. */
  private async sendCode(email: string, asked?: Promise<boolean>): Promise<void> {
    this.authFlow = "sending";
    this.authError = null;
    const gen = this.authFlowGeneration;
    // No ask (every host but Firefox): the request goes out in this same tick, as before.
    if (asked !== undefined) {
      if (!(await this.permitted(asked, "email"))) {
        // Declined: nothing was sent. Back to the email field, with the sheet's one line.
        if (this.authFlowGeneration === gen) this.authFlow = "idle";
        return;
      }
      if (this.authFlowGeneration !== gen) return; // dismissed while Firefox was asking
    }
    const outcome = await this.auth!.requestCode!(email);
    if (this.authFlowGeneration !== gen) return; // dismissed mid-request — don't persist or enter
    if (outcome.kind === "sent") {
      this.track("code_requested", {});
      this.enterCodeEntry(email, this.now());
      this.persistence?.setPendingOtp({
        email,
        requestedAt: this.codeRequestedAt!,
        purpose: this.signInPurpose,
      });
    } else {
      this.track("code_failed", {
        reason: outcome.kind === "send-rate-limited" ? "rate_limited" : "network",
      });
      this.authFlow = "error";
      if (outcome.kind === "send-rate-limited")
        this.startSendBlock(outcome.retryAfterSeconds);
    }
  }

  /** Verify the entered 6-digit code. Success signs in (and continues to the paywall when a
   * locked-row tap started this flow — auto-OPEN only, never auto-checkout); a rejected code keeps
   * the sheet on code-error for a retype, counting attempts toward request-a-new-code. */
  async verifyCode(code: string): Promise<void> {
    if (!this.auth?.verifyCode || this.codeEmail === null) return;
    if (this.authFlow === "verifying" || this.verifyBlockRemaining > 0) return;
    // Firefox: verifying sends the email address again, so the grant is checked again first (and
    // asked for, since Verify is a tap). Withdrawn: nothing is sent and it is not a code attempt.
    const asked = this.host.dataPermission?.ask("email");
    this.authFlow = "verifying";
    this.codeErrorKind = null;
    const expired = this.codeIsExpired(); // judged against the request time, pre-await
    const gen = this.authFlowGeneration;
    const email = this.codeEmail;
    if (asked !== undefined) {
      if (!(await this.permitted(asked, "email"))) {
        if (this.authFlowGeneration === gen) this.authFlow = "code-entry";
        return;
      }
      if (this.authFlowGeneration !== gen) return;
    }
    const outcome = await this.auth.verifyCode(email, code);
    // Abandoned mid-verify (Not now or Cancel): drop the result — a cancelled verify
    // must not silently sign the user in (F6).
    if (this.authFlowGeneration !== gen) return;
    if (outcome.kind === "verified") {
      this.accountRevision++;
      this.accountDeletion = null;
      if (this.userId !== outcome.userId) {
        this.lastSyncedAt = null;
        this.pendingUpload = false;
        this.deleteFlow = "idle";
        this.deleteError = null;
      }
      this.userId = outcome.userId;
      this.accountEmail = outcome.email ?? null;
      // A new account is counted once by the server (analytics-identify), never guessed here.
      this.analyticsCall((a) => a.identify(outcome.userId));
      this.track("signed_in", {});
      this.clearCodeFlow();
      this.authFlow = "idle";
      const continueToPaywall = this.purchaseIntent;
      // Chrome and Firefox Settings (#613 D): a purchase sign-in turns the same panel into the
      // price step, in this same update, so the panel never closes and reopens. Restore and sync
      // sign-ins close on success as before.
      const priceStep =
        this.signInPurpose === "purchase" && !continueToPaywall ? this.#priceStepOffer : null;
      if (priceStep !== null) {
        this.priceStep = priceStep;
        this.priceStepFor = outcome.userId;
      }
      this.signInOpen = false;
      this.persistence?.setPendingOtp(null);
      this.setPurchaseIntent(false);
      // An already-Pro account signing in through an upgrade surface must not land on a buy
      // sheet. Hosts that reconcile entitlement inside the awaited verifyCode (the Apple host's
      // onCodeVerified) have `entitled` settled here; hosts whose reconcile lands later still
      // open the paywall, and the entitled flip converts it to the payoff (justUnlocked).
      if (continueToPaywall && !this.entitled) this.openPaywall();
      // Re-sign-in with a live checkout-pending flag (the U4 auth-required path): resume the
      // pending presentation — a fresh poll window, or the stale state if it decayed meanwhile.
      if (this.checkoutPending !== null)
        this.presentCheckoutPending(this.checkoutPending);
    } else if (outcome.kind === "invalid-code") {
      this.codeAttempts += 1;
      this.codeErrorKind = expired ? "expired" : "wrong";
      this.track("code_failed", { reason: expired ? "expired" : "wrong" });
      this.authFlow = "code-error";
    } else if (outcome.kind === "verify-rate-limited") {
      // Per-IP verify throttle (R3): NOT an attempt (codeAttempts untouched — the code was never
      // judged), and the verify button locks so the wait can't be extended by hammering.
      this.codeErrorKind = "verify-rate-limited";
      this.track("code_failed", { reason: "rate_limited" });
      this.authFlow = "code-error";
      this.startVerifyBlock(outcome.retryAfterSeconds);
    } else {
      // Network/backend failure: the code may still be good — not an attempt, calm retry copy.
      this.codeErrorKind = "check-failed";
      this.track("code_failed", { reason: "network" });
      this.authFlow = "code-error";
    }
  }

  /** Resend a code to the same email. Gated on the resend cooldown (clock-checked, not just the
   * displayed countdown); success restarts the countdown and resets the attempt count. */
  async resendCode(): Promise<void> {
    if (!this.auth?.requestCode || this.codeEmail === null) return;
    if (
      this.authFlow === "verifying" ||
      this.resendInFlight ||
      this.resendRemainingMs() > 0 ||
      this.sendBlockRemaining > 0
    )
      return;
    // Firefox: a resend sends the email address again, so the grant is asked for again, first.
    const asked = this.host.dataPermission?.ask("email");
    const email = this.codeEmail;
    const gen = this.authFlowGeneration;
    this.resendInFlight = true; // synchronous guard: the cooldown only starts after this resolves (F7)
    try {
      if (asked !== undefined) {
        if (!(await this.permitted(asked, "email"))) return; // still on code entry, with the line
        if (this.authFlowGeneration !== gen) return;
      }
      const outcome = await this.auth.requestCode(email);
      if (this.authFlowGeneration !== gen) return; // abandoned mid-resend
      if (outcome.kind === "sent") {
        this.track("code_requested", {});
        this.enterCodeEntry(email, this.now());
        this.persistence?.setPendingOtp({
          email,
          requestedAt: this.codeRequestedAt!,
          purpose: this.signInPurpose,
        });
      } else if (outcome.kind === "send-rate-limited") {
        // A throttled resend locks the button (R4) — without this it re-enables instantly and two
        // taps in a row are guaranteed 429s. The prior code (and its expiry classification, via the
        // untouched codeRequestedAt/pendingOtp) survives: only the newest EMAIL invalidates it.
        this.codeErrorKind = "resend-rate-limited";
        this.startSendBlock(outcome.retryAfterSeconds);
      } else {
        // Stay on code entry — the previous code may still work; surface a calm resend line.
        this.codeErrorKind = "resend-failed";
      }
    } finally {
      this.resendInFlight = false;
    }
  }

  /** Host rehydration input (AE2): called on mount with the persisted pendingOtp so reopening the
   * popup within the OTP TTL lands straight on code entry for that email — countdown restored from
   * the original request time, purchase intent restored from the persisted flag, and the sheet's
   * purpose from its own field (ISS-0123; a legacy purchase intent also means a purchase). */
  rehydrateCodeEntry(pending: {
    email: string;
    requestedAt?: number;
    purchaseIntent?: boolean;
    purpose?: SignInPurpose;
  }): void {
    if (!this.canUseCode || this.userId) return;
    const at = pending.requestedAt;
    const validAt = typeof at === "number" && Number.isFinite(at) ? at : null;
    this.enterCodeEntry(pending.email, validAt);
    // A record older than the OTP TTL rehydrates straight into the expired presentation (R6):
    // landing on a live code form for a dead code invites a wasted attempt against the verify
    // limit. The resend affordance is already unlocked (the cooldown elapsed long ago).
    if (validAt !== null && this.now() - validAt > OTP_TTL_MS) {
      this.codeErrorKind = "expired";
      this.authFlow = "code-error";
    }
    this.purchaseIntent = pending.purchaseIntent === true; // already persisted — no seam echo
    // A pending code means an address was already collected, with consent, before the popup died.
    // Asking again here would be theatre, and it would sit in front of the code the person is
    // holding in their other hand.
    this.emailConsentGiven = true;
    this.signInPurpose =
      pending.purpose === "purchase" || pending.purpose === "restore" || pending.purpose === "link"
        ? pending.purpose
        : this.purchaseIntent
          ? "purchase"
          : "sync";
    this.signInOpen = true;
  }

  /** Shared entry into the code-entry state: remember the email + request time, reset the error/
   * attempt slate, start the visible resend countdown. */
  private enterCodeEntry(email: string, requestedAt: number | null): void {
    this.codeEmail = email;
    this.codeRequestedAt = requestedAt;
    this.codeAttempts = 0;
    this.codeErrorKind = null;
    this.authFlow = "code-entry";
    this.clearSendBlock(); // a send just succeeded — the send window has demonstrably lifted
    this.startResendCooldown();
  }

  private get inCodeFlow(): boolean {
    return this.codeEmail !== null;
  }

  private codeIsExpired(): boolean {
    return (
      this.codeRequestedAt !== null &&
      this.now() - this.codeRequestedAt > OTP_TTL_MS
    );
  }

  private setPurchaseIntent(active: boolean): void {
    if (this.purchaseIntent === active) return;
    this.purchaseIntent = active;
    this.persistence?.setPurchaseIntent(active);
  }

  private clearCodeFlow(): void {
    this.codeEmail = null;
    this.codeRequestedAt = null;
    this.codeAttempts = 0;
    this.codeErrorKind = null;
    this.stopCooldownTimer();
    this.resendCooldown = 0;
    // UI locks only — the server window doesn't care about our sheet; a deliberate exit starts the
    // next open clean and a too-early retry just re-renders the calm wait copy.
    this.clearSendBlock();
    this.clearVerifyBlock();
  }

  /** Milliseconds until resend unblocks. Clamped to [0, RESEND_COOLDOWN_MS] so a garbage/future
   * requestedAt (clock skew, tampered storage) can never produce a stuck or NaN countdown —
   * mirrors the chrome-adapter garbage-timestamp rule. */
  private resendRemainingMs(): number {
    if (this.codeRequestedAt === null) return 0;
    const remaining = RESEND_COOLDOWN_MS - (this.now() - this.codeRequestedAt);
    return Number.isFinite(remaining)
      ? Math.min(RESEND_COOLDOWN_MS, Math.max(0, remaining))
      : 0;
  }

  private startResendCooldown(): void {
    this.stopCooldownTimer();
    this.updateResendCooldown();
    if (this.resendCooldown > 0) {
      this.cooldownTimer = setInterval(() => this.updateResendCooldown(), 1000);
    }
  }

  private updateResendCooldown(): void {
    const remaining = this.resendRemainingMs();
    this.resendCooldown = Math.ceil(remaining / 1000);
    if (remaining <= 0) this.stopCooldownTimer();
  }

  private stopCooldownTimer(): void {
    if (this.cooldownTimer !== null) {
      clearInterval(this.cooldownTimer);
      this.cooldownTimer = null;
    }
  }

  // ── Rate-limit locks (R2/R3/R4) ─────────────────────────────────────────────────────────────────
  // Fixed 60s unless the transport supplied a genuine retry-after (review-signin does, and so does
  // GoTrue's per-email interval via its stated wait; its other limits do not). On elapse each lock
  // clears its own presentation so the sheet returns to a clean, retryable state without a stale
  // error line.

  private startSendBlock(retryAfterSeconds?: number): void {
    const ms =
      retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
        ? retryAfterSeconds * 1000
        : RATE_LIMIT_LOCK_MS;
    this.sendBlockedUntil = this.now() + ms;
    if (this.sendBlockTimer !== null) clearInterval(this.sendBlockTimer);
    this.updateSendBlock();
    this.sendBlockTimer = setInterval(() => this.updateSendBlock(), 1000);
  }

  private updateSendBlock(): void {
    const remaining = this.sendBlockedUntil === null ? 0 : this.sendBlockedUntil - this.now();
    this.sendBlockRemaining = Math.ceil(Math.max(0, remaining) / 1000);
    if (this.sendBlockRemaining > 0) return;
    this.clearSendBlock();
    // The lock was the only thing the wait presentations conveyed — clear them so the CTA
    // re-enables into a clean state rather than a stale "can't send" line.
    if (this.codeErrorKind === "resend-rate-limited") this.codeErrorKind = null;
    if (this.authFlow === "error" && !this.inCodeFlow) this.authFlow = "idle";
  }

  private clearSendBlock(): void {
    this.sendBlockedUntil = null;
    this.sendBlockRemaining = 0;
    if (this.sendBlockTimer !== null) {
      clearInterval(this.sendBlockTimer);
      this.sendBlockTimer = null;
    }
  }

  private startVerifyBlock(retryAfterSeconds?: number): void {
    const ms =
      retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
        ? retryAfterSeconds * 1000
        : RATE_LIMIT_LOCK_MS;
    this.verifyBlockedUntil = this.now() + ms;
    if (this.verifyBlockTimer !== null) clearInterval(this.verifyBlockTimer);
    this.updateVerifyBlock();
    this.verifyBlockTimer = setInterval(() => this.updateVerifyBlock(), 1000);
  }

  private updateVerifyBlock(): void {
    const remaining = this.verifyBlockedUntil === null ? 0 : this.verifyBlockedUntil - this.now();
    this.verifyBlockRemaining = Math.ceil(Math.max(0, remaining) / 1000);
    if (this.verifyBlockRemaining > 0) return;
    this.clearVerifyBlock();
    if (this.codeErrorKind === "verify-rate-limited") this.codeErrorKind = null;
  }

  private clearVerifyBlock(): void {
    this.verifyBlockedUntil = null;
    this.verifyBlockRemaining = 0;
    if (this.verifyBlockTimer !== null) {
      clearInterval(this.verifyBlockTimer);
      this.verifyBlockTimer = null;
    }
  }

  /** Clear all signed-in UI state back to the signed-out baseline. Shared by signOut + delete so a
   * new field added here can't be forgotten in one path. Clears only the SERVER entitlement lane:
   * receipt-derived Pro belongs to the device's Apple Account and survives teardown (R6) — a
   * receipt-entitled device lands on `pro-no-account`, not a re-locked home screen. */
  private resetToSignedOut(): void {
    this.accountRevision++;
    this.accountEmail = null;
    this.lastSyncedAt = null;
    this.pendingUpload = false;
    this.userId = null;
    this.entitled = false; // server lane only — the setter never touches #receiptEntitled
    this.authFlow = "idle";
    // A deletion in progress belongs to the session that just ended: signed out, there is nobody
    // to show its outcome to, and the next session must be able to start its own.
    this.deleteFlow = "idle";
    this.deleteError = null;
    this.sharedData = null;
    this.accountDeletion = null;
    this.sharedDataSending = false;
    this.emailConsentGiven = false;
    this.closePriceStep();
    this.paywallOpen = false;
    this.successScreen = "none";
    this.purchaseFlow = "idle";
    this.purchaseError = null;
    // Code-flow leftovers must not survive a teardown: no pending code entry, no purchase intent
    // that could auto-open the paywall for the NEXT identity on this browser (R8 spirit).
    this.clearCodeFlow();
    this.setPurchaseIntent(false);
    // A VOLUNTARY sign-out/delete also ends any checkout-pending lifecycle (R8 teardown) — unlike
    // the involuntary auth-required path (reSignInFromCheckout), which preserves it.
    this.clearCheckoutPending();
  }

  async signOut(): Promise<void> {
    const revision = this.accountRevision;
    // Best-effort backend sign-out, but always clear local state and never throw — a failed
    // auth.signOut() must not leave the UI stuck in a signed-in state.
    try {
      await this.auth?.signOut();
    } catch {
      /* swallow: the user asked to sign out; clear local state regardless */
    }
    if (this.userId !== null && this.accountRevision !== revision) return;
    this.track("signed_out", {});
    // Then read the switch again: what the host knows may have changed while the account let go.
    this.analyticsCall(
      (a) => void Promise.resolve(a.reset()).catch(() => undefined).then(() => this.refreshUsageSharing()),
    );
    this.resetToSignedOut();
  }

  // ── Account deletion (App Store 5.1.1) ──────────────────────────────────────────────────────────

  /** Open the destructive-delete confirmation. */
  requestDeleteAccount(): void {
    this.deleteFlow = "confirming";
    this.deleteError = null;
    this.accountDeletion = null;
  }

  /** Back out of the confirmation without deleting. */
  cancelDeleteAccount(): void {
    this.deleteFlow = "idle";
    this.deleteError = null;
  }

  /** Confirm: delete the account, then return to the signed-out state. On failure, surface the error
   * and keep the session (the account still exists). */
  async confirmDeleteAccount(): Promise<void> {
    if (!this.auth?.deleteAccount || this.deleteFlow === "deleting") return;
    const revision = this.accountRevision;
    const deletingUserId = this.userId;
    this.deleteFlow = "deleting";
    this.deleteError = null;
    // Forget the account for analytics before the server deletes it, and wait for that: an event
    // still queued under the account must never be sent after the deletion and recreate the person.
    await this.forgetAnalyticsAccount(deletingUserId);
    if (this.accountRevision !== revision || this.userId !== deletingUserId) {
      // Someone else signed in (or out) while analytics let go: never delete an account the person
      // did not confirm. The new account identifies itself.
      this.deleteFlow = "idle";
      return;
    }
    try {
      const result = await this.auth.deleteAccount();
      // Someone else signed in meanwhile: their session stands (they already reset this flow).
      if (this.userId !== null && this.accountRevision !== revision) return;
      // Account gone → mirror the signed-out reset. The deletion is counted anonymously.
      this.track("account_deleted", {});
      this.resetToSignedOut();
      void this.refreshUsageSharing();
      // Legacy hosts also confirm successful account deletion, but report no analytics status.
      this.accountDeletion = result ?? readAccountDeletionResult({ deleted: true });
    } catch (e) {
      // The account still exists, so attribute to it again, but only for the session that asked:
      // after a sign-out (or another sign-in) meanwhile the UI is no longer this account's, and
      // re-identifying it would attribute whatever follows to a person who is signed out.
      if (this.accountRevision !== revision || this.userId !== deletingUserId) return;
      if (deletingUserId) this.analyticsCall((a) => a.identify(deletingUserId));
      this.deleteFlow = "error";
      this.deleteError = e instanceof Error ? e.message : String(e);
      // The raw reason goes to the console only; the screen shows the written line.
      console.error("Account deletion failed:", this.deleteError);
    }
  }

  // ── Account-wide "Delete shared data on all devices" (owner decisions 60, 61, 74) ────────────

  /** Read the action's state for the signed-in account. Hidden (null) when signed out or when the
   * build does not offer it. */
  async loadSharedData(): Promise<void> {
    const account = this.userId;
    const service = this.analytics?.accountErasure;
    if (!account || !service) {
      this.sharedData = null;
      return;
    }
    const revision = this.accountRevision;
    let view: UiAccountErasureView | null;
    try {
      view = await service.state(account);
    } catch {
      view = null;
    }
    if (this.userId !== account || this.accountRevision !== revision) return;
    this.showSharedData(account, view);
  }

  /** The person confirmed. A signed-in session is enough (no fresh code, D60). The local stop
   * happens first, in the host, so on failure "Sharing stays off on this device" is true. */
  confirmDeleteSharedData(): Promise<void> {
    // No await before start(): a host that must change consent itself needs the tap's gesture.
    return this.sendSharedData((service, account) => service.start(account), true);
  }

  /** "Try again" after the request could not be sent. */
  retryDeleteSharedData(): Promise<void> {
    return this.sendSharedData((service, account) => service.retry(account), false);
  }

  private async sendSharedData(
    call: (service: UiAccountErasure, account: string) => Promise<UiAccountErasureView | null>,
    stopsSharing: boolean,
  ): Promise<void> {
    const account = this.userId;
    const service = this.analytics?.accountErasure;
    if (!account || !service || this.sharedData?.account !== account || this.sharedDataSending) return;
    const revision = this.accountRevision;
    this.sharedDataSending = true;
    let view: UiAccountErasureView | null;
    try {
      view = await call(service, account);
    } catch {
      view = null;
    }
    this.sharedDataSending = false;
    // Signed out or another account meanwhile: this outcome is no longer this page's to show.
    if (this.userId !== account || this.accountRevision !== revision) return;
    // Sharing on this device has changed: show the switch as it now is.
    if (stopsSharing) void this.refreshUsageSharing();
    // Null: nothing was sent (sharing could not be confirmed off here). Show what the host holds,
    // never a line it did not report.
    if (view === null) {
      await this.loadSharedData();
      return;
    }
    this.showSharedData(account, view);
  }

  private showSharedData(account: string, view: UiAccountErasureView | null): void {
    this.sharedData = view ? { account, ...view } : null;
    // The done line and the other-device line are shown once: this page keeps them, later ones
    // do not repeat them.
    if (view && (view.withdrawal === "deleted" || view.stoppedElsewhere)) {
      this.analyticsCall((a) => void a.accountErasure?.acknowledge(account));
    }
  }

  // ── Analytics (fire and forget) ──────────────────────────────────────────────────────────────

  private track<E extends AnalyticsEventName>(name: E, props: AnalyticsEventProps<E>): void {
    this.analyticsCall((a) => a.track(name, props));
  }

  /** Forget the account for analytics (deletion), waiting at most ANALYTICS_FORGET_LIMIT_MS: a
   * slow or broken analytics host never holds up deleting the account. */
  private async forgetAnalyticsAccount(account: string | null): Promise<void> {
    if (!this.analytics) return;
    try {
      const done = this.analytics.reset({ forgetAccount: true, ...(account ? { account } : {}) });
      await Promise.race([
        Promise.resolve(done).catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, ANALYTICS_FORGET_LIMIT_MS)),
      ]);
    } catch {
      /* analytics never affects the UI */
    }
  }

  private analyticsCall(call: (analytics: UiAnalytics) => void): void {
    if (!this.analytics) return;
    try {
      call(this.analytics);
    } catch {
      /* analytics never affects the UI */
    }
  }
}
