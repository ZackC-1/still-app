import type { ApplePurchaseAnalytics } from "../../analytics/apple-purchase-analytics.js";
import type { TrialOutcome } from "../../entitlement/start-trial.js";
import type { AppAnalytics } from "../../analytics/apple-app.js";
import { trialAvailable, type PlanPresentation, type PlanTerm } from "./offer-presentation.js";
import type { OfferState } from "./offer-state.js";
import type { AccountOfferFacts, BenefitAccessSnapshot } from "@still/shared-types";
import type {
  NativeBridge,
  NativeAppRoute,
  NativeLifetimeOffering,
  NativePlanCatalog,
  NativeProResult,
} from "../../native/bridge.js";
import type {
  ApplePurchaseLinkIntent,
  ApplePurchaseLinkResult,
} from "../../sync/apple-session.js";
import type { AppleSettingsProps } from "./apple-settings-presentation.js";
import type { PurchaseViewProps } from "./purchase-presentation.js";
import { appleProOwnership, proAccessVerdict, proOfferState } from "./pro-access-verdict.js";
import { STRINGS } from "../strings.js";
import type { AnalyticsEventProps } from "../../analytics/events.js";
import { observePaywall, proInterestFeature } from "../pro-interest-analytics.js";
import type { UiAnalytics } from "../controller.svelte.js";

export interface AppleProAccount {
  id: string;
  email: string;
  revision: number;
  confirmed: boolean;
}
export interface ApplePlanActions {
  prepare(mode?: "signed-in" | "signed-out" | "resumed"): (accountId: string) => Promise<TrialOutcome>;
  manage(store: "web" | "apple", account: string | null, reason?: "manage" | "lifetime_purchase" | "multiple_subscriptions"): Promise<boolean>;
  assign(): ReturnType<NonNullable<AppAnalytics["assignedVariant"]>>;
  dismissal?: { dismiss(end: number): void; dismissed(end: number): boolean };
}

export interface AppleProHostDeps {
  plans?: ApplePlanActions;
  /** Consent and device identity remain owned by the existing app analytics client. */
  analytics?: Pick<UiAnalytics, "track" | "paywallViewed">;
  purchaseAnalytics?: Pick<ApplePurchaseAnalytics, "begin">;
  bridge: Pick<
    NativeBridge,
    | "available"
    | "proOffering"
    | "purchasePro"
    | "restorePro"
    | "pendingAppRoute"
    | "acknowledgeAppRoute"
  > & Partial<Pick<NativeBridge, "proOfferings" | "appleDeviceSubscription">>;
  readAccess(): Promise<BenefitAccessSnapshot>;
  /** Verifies and atomically installs signed local rights, then returns the current accepted
   * authority snapshot. A generic access read cannot fulfill this port. */
  verifyLocalPurchase(): Promise<BenefitAccessSnapshot>;
  /** Fresh native account-only reconciliation; independent of StoreKit and local linking. */
  refreshAccountAccess?(): Promise<BenefitAccessSnapshot>;
  account(): AppleProAccount | null;
  ownershipRevision(): number;
  /** Current native purchaser-only signed local provenance. Missing port holds linking closed.
   * `linkedAccount` names the account a current server-signed account proof links the right to
   * (native's verified, bound account); absent or null, nothing on this device says so. */
  readLinkEligibility?(): Promise<{
    readonly ownershipRevision: number;
    readonly linkedAccount?: string | null;
  } | null>;
  /** ISS-0105: positive provenance that this account itself holds Still Pro (a verified account
   * proof for it in native's record). Absent, or false, the tag stays "Still Pro on this device"
   * unless native's proof links this device's purchase to the account. Display only. */
  readAccountHeldPro?(accountId: string): Promise<boolean>;
  linkPurchase(
    intent: ApplePurchaseLinkIntent,
  ): Promise<ApplePurchaseLinkResult>;
  /** Open the sign-in sheet; `purpose` gives it the words for what asked (ISS-0123). */
  signIn(purpose?: "purchase" | "link" | "restore" | "trial"): void;
  /** ISS-0137: the launch's own device purchase verification (main.ts starts it before the screen
   * exists). When access reads "verify again", the host waits for it before verifying the device
   * itself, so a launch never asks the server twice for the same right. Absent, or rejected, the
   * host verifies at once. */
  launchVerification?(): Promise<unknown>;
  /** ISS-0132: whether this device holds a historical still_sync purchase (native, display only).
   * Signed out, such a holder is asked to sign in instead of being offered Get Still Pro: that
   * purchase is restored only through the account. Absent, or anything but true, reads as no. */
  readHistoricalPurchase?(): Promise<boolean>;
  /** Whether this build can sign in. Present and true, a signed-out Get Still Pro asks for
   * sign-in first (ISS-0071, ADR 0005); absent or false, it goes straight to Apple as before. */
  canSignIn?(): boolean;
  /** Whether a session exists, even before its address is known. Absent, `account()` decides. */
  signedIn?(): boolean;
  chooseOtherAccount(): Promise<void>;
  publish(): void;
  operationId?(): string;
  /** ISS-0104: keeps the server's "owned_elsewhere" answers (account id to purchaser revision)
   * across launches, so a relaunch states the fact instead of offering Link again. Absent, the
   * memory lasts the process. A read that throws or returns junk counts as empty. */
  heldElsewhereMemory?: {
    read(): string | null | undefined;
    write(value: string): void;
  };
}
/** The words the sign-in sheet uses when Get Still Pro opened it (ISS-0071, option B). */
export const APPLE_PURCHASE_SIGN_IN_COPY = {
  // Owner (19 Oct, ISS-0085; wording P2-19, 22 Oct): the purchase-opened sheet says what it is
  // for, in the same words as the browsers' (STRINGS.purchaseAuth: "Sign In to get Still Pro" and
  // no added note since the purchase review board, #613 B1 and B2). The sync-opened sheet keeps
  // STRINGS.auth. Only the Apple apps can buy without an account.
  ...STRINGS.purchaseAuth,
  skip: "Buy without an account",
} as const;

/** ISS-0140: how a Buy that reached the store ended, as the page shows it. One of ADR 0004's
 * closed purchase outcome events is reported for it, exactly once per attempt. */
type BuyOutcome =
  | "completed"
  | "cancelled"
  | "pending"
  | { readonly failed: "not_allowed" | "store_error" | "unknown" };

/** ISS-0137: the least time between two automatic device verifications of a held right. */
export const HELD_VERIFICATION_INTERVAL_MS = 60_000;

/** Thin host state for the shared D18/D24/D25 screens. Store feedback never establishes rights. */
/** ISS-0104: the remembered "owned_elsewhere" answers, account id to purchaser revision. Anything
 * unreadable (a thrown read, non-JSON, a non-object, a non-number) is treated as empty. */
function readHeldElsewhere(
  memory: AppleProHostDeps["heldElsewhereMemory"],
): Map<string, number> {
  const held = new Map<string, number>();
  try {
    const raw = memory?.read();
    if (typeof raw !== "string") return held;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return held;
    for (const [account, revision] of Object.entries(parsed))
      if (typeof revision === "number" && Number.isFinite(revision)) held.set(account, revision);
  } catch {
    // Unreadable memory is empty memory.
  }
  return held;
}
export function createAppleProHost(deps: AppleProHostDeps) {
  let stopped = false;
  let epoch = 0;
  let accessEpoch = 0;
  let eligibilityEpoch = 0;
  let eligiblePurchase: {
    readonly ownershipRevision: number;
    readonly linkedAccount: string | null;
  } | null = null;
  // ISS-0105: `eligiblePurchase` is this access observation's own settled answer. It goes stale
  // when a read starts or the answer is cleared, so a pending or refused read never shows the
  // account's tag from an older answer (for example across a refund and a rebuy).
  let eligibilityFresh = false;
  // ISS-0105: the account a positive provenance read found holding Still Pro, for one access
  // observation only.
  let accountProvenance: { readonly account: string; readonly access: number } | null = null;
  let provenanceEpoch = 0;
  let busy = false;
  let opening = false;
  let pendingOffer: AnalyticsEventProps<"paywall_dismissed"> | undefined;
  let plansVisible = false;
  let dismissOffer: (() => void) | undefined;
  let offer: NativeLifetimeOffering | null = null;
  let catalog: NativePlanCatalog | null = null;
  let selected: PlanTerm = "lifetime";
  let deviceSubscription: AccountOfferFacts["subscription"] = null;
  let trial: "busy" | "failed" | "idle" = "idle";
  let trialRequest: ReturnType<ApplePlanActions["prepare"]> | undefined;
  let trialAttempt: AppleProAccount | undefined;
  let trialRefusal: "already_used" | "not_eligible" | undefined;
  let assignmentEpoch = 0;
  let emphasisRequested = false;
  let emphasisExposed = false;
  let refreshAfterTransaction = false;
  let variant: PlanPresentation["variant"] = "control";
  let managing = false;
  let managementFailed = false;
  const settingsImpressions = new Set<string>();
  let freshFacts: AccountOfferFacts | undefined;
  let access: BenefitAccessSnapshot | null = null;
  let purchase: PurchaseViewProps["purchase"] = { state: "idle" };
  let restore: AppleSettingsProps["restore"];
  let link: AppleSettingsProps["link"];
  let linkAccount: AppleProAccount | null = null;
  // ISS-0076: a deliberate link request (the invitation's Sign in, the link card's Link) stays
  // requested across the re-checks that sign-in starts: the account reconcile republishes access,
  // the cache holds rows while a refresh is in flight, and every snapshot re-reads link eligibility.
  // Only a conclusive answer (nothing owned, nothing eligible, the sheet closed signed out, another
  // account) drops it; a settled eligible answer re-offers the confirmation.
  let linkingRequested = false;
  let linkSignInAsked = false;
  // ISS-0076 (MAC-85): the request opened sign-in. That sign-in settles over more than one account
  // revision (the session entry's, then the controller's own), each re-reading the confirmation.
  let linkViaSignIn = false;
  let requestingLink = false;
  let linkGeneration = 0;
  let pendingKind: "buy" | "restore" | undefined;
  // ISS-0071: Get Still Pro asked a signed-out person to sign in first. A confirmed sign-in
  // continues the purchase; cancelling, skipping or leaving the screen drops it.
  let purchaseSignIn = false;
  // The purchase that sign-in continued, until it reaches Apple. An account update before then
  // (the session settling) cancels that preflight; the continuation is re-armed, not lost.
  let signInContinuation: number | undefined;
  // The account that signed in for this purchase. A re-armed continuation belongs to it alone,
  // and is re-armed at most once per Get Still Pro.
  let continuationAccount: string | null = null;
  let purchaseSignInAccount: string | null = null;
  let continuationRearmed = false;
  let preflightGeneration: number | undefined;
  let nativeAcquisitionGeneration: number | undefined;
  // ISS-0132: the device holds a historical still_sync purchase. Read with the offer, so a Get
  // Still Pro never shows before the answer.
  let historical = false;
  const changed = () => {
    // An account-only Restore can lose its last right on sign-out. Keep pending checks and local rights.
    if (restore?.state === "restored" && owner() === "none") restore = undefined;
    if (!stopped) deps.publish();
  };
  const track: UiAnalytics["track"] = (name, props) => {
    try { deps.analytics?.track(name, props); } catch { /* Analytics never controls purchase UI. */ }
  };
  /** The one outcome event of a Buy that reached the store (ISS-0140). */
  const reportOutcome = (outcome: BuyOutcome) => {
    if (outcome === "completed") dismissOffer = undefined;
    const attempt = { purchase_origin: "unknown", product: "still-pro-v3" } as const;
    if (outcome === "completed") track("purchase_completed", attempt);
    else if (outcome === "cancelled") track("purchase_cancelled", attempt);
    else if (outcome === "pending") track("purchase_pending", attempt);
    else track("purchase_failed", { ...attempt, reason: outcome.failed });
  };
  /** How a Restore ended, as the page shows it. An unresolved check is pending, never a failure. */
  const reportRestore = () => {
    const state = restore?.state;
    track("restore_completed", {
      purchase_origin: "unknown",
      outcome: state === "restored" ? "restored" : state === "nothing" ? "nothing_to_restore"
        : state === "verify" || purchase.state === "pending" ? "pending" : "failed",
    });
  };
  function closeOffer() {
    // A dismissed purchase must not start a sheet. Once dispatched, keep listening
    // for the original transaction so a late receipt can still be recovered.
    if (deps.plans && preflightGeneration === epoch && purchase.state === "pending" && !pendingKind) {
      epoch++;
      preflightGeneration = signInContinuation = undefined;
      busy = false;
      purchase = { state: "idle" };
    }
    emphasisRequested = emphasisExposed = false;
    const dismissed = dismissOffer;
    dismissOffer = pendingOffer = undefined;
    plansVisible = false;
    if (!busy && !pendingKind && purchase.state !== "success" && restore?.state !== "restored" &&
        trial !== "busy" && (!deps.plans || currentOffer().state !== "owned_lifetime") &&
        seenAccount === accountKey(deps.account())) dismissed?.();
    if (deps.plans && restore?.state === "restored") restore = undefined;
    if (deps.plans && !busy && !pendingKind && purchase.state === "success") purchase = { state: "idle" };
    opening = false;
    assignmentEpoch++;
    variant = "control";
    purchaseSignIn = false;
    changed();
  }
  /** The same signed-in account at the same revision, with nothing else about it changed. The
   * controller re-reads its confirmation on every foreground and the read starts by clearing it,
   * so `confirmed` alone flickers for the same account; only id, revision and address say it was
   * replaced (ISS-0138). */
  const sameHolder = (a: AppleProAccount) => {
    const current = deps.account();
    return current?.id === a.id && current.revision === a.revision && current.email === a.email;
  };
  const sameAccount = (a: AppleProAccount) => sameHolder(a) && deps.account()!.confirmed;
  const accountKey = (a: AppleProAccount | null) => (a ? `${a.id}\n${a.revision}\n${a.email}` : null);
  // What `accountChanged` last saw. Anything in flight is cancelled only when this changes: a
  // re-confirmation of the same account (the controller clears and re-reads its confirmation on
  // every foreground) must not orphan a purchase Apple's sheet is still showing (ISS-0138) or
  // drop a link card (ISS-0139).
  let seenAccount = accountKey(deps.account());
  const owner = () => (access ? appleProOwnership(proAccessVerdict(access)) : "checking");
  const signedOut = () => (deps.signedIn ? !deps.signedIn() : !deps.account());
  /** ISS-0132: signed out with a historical still_sync purchase and nothing owned. The card and
   * the purchase screen show only "Bought Still Pro before? Sign in to restore it." with Sign in;
   * Get Still Pro and Restore purchase lead to the same sign-in, never Apple's sheet or the device
   * verification, which the server refuses for that product. */
  const signInToRestore = () =>
    historical && owner() === "none" && signedOut() && Boolean(deps.canSignIn?.());
  function currentOffer(): OfferState {
    if (!access) return { state: "unknown" };
    const holder = signedOut() ? null : deps.account()?.confirmed ? deps.account()?.id : undefined;
    const state = proOfferState(access, holder, Date.now(), freshFacts ?? access.offer);
    if (state.state === "owned_lifetime" && deviceSubscription?.auto_renew)
      return { ...state, renewalReminder: true, subscription: deviceSubscription };
    if (state.state === "subscribed" && deviceSubscription && !state.subscription)
      return { ...state, endsAt: deviceSubscription.expires_at, subscription: deviceSubscription };
    // A stale eligibility read cannot reopen a refused trial or establish paid ownership.
    if (trialRefusal && trialAvailable(state))
      return trialRefusal === "already_used" ? { state: "plans_only", reason: "used" } : { state: "unknown" };
    return state;
  }

  function offerChannel() {
    // Do not fall back to a lifetime purchase while the account's ownership is unresolved.
    if (trialRefusal === "not_eligible" && currentOffer().state === "unknown") return "unavailable";
    return offer && deps.bridge.available ? "ready" : "unavailable";
  }

  function permitsPurchase(term: PlanTerm) {
    if (!deps.plans) return owner() === "none";
    const state = currentOffer().state;
    if (state === "unknown" || state === "owned_lifetime" || signInToRestore()) return false;
    if (state === "subscribed") return term === "lifetime";
    if (state === "trial_active" || state === "trial_ending") return true;
    return owner() === "none" || state === "trial_ended" || state === "plan_ended";
  }

  function confirmsPurchase(snapshot: BenefitAccessSnapshot, kind: "restore" | "buy") {
    if (appleProOwnership(proAccessVerdict(snapshot)) !== "owned") return false;
    if (!deps.plans) return true;
    if (snapshot.term === "trial") return false;
    return kind === "restore" || (selected === "lifetime" ? snapshot.term === "lifetime" : snapshot.term === "subscription");
  }

  async function readOffers() {
    if (!deps.plans) return { lifetime: await deps.bridge.proOffering(), catalog: null };
    const products = await deps.bridge.proOfferings?.() ?? null;
    return { lifetime: products?.lifetime ?? null, catalog: products };
  }

  function measurePlans(trigger: "setup_card" | "upgrade_button" | "trial_ending" | "trial_ended" = "upgrade_button") {
    if (opening || stopped) return;
    pendingOffer = { trigger, where: "app" };
    opening = true;
    changed();
  }

  function reportPlans(shown: boolean) {
    if (stopped || !opening || !deps.plans) return;
    plansVisible = shown;
    if (!shown) {
      if (emphasisRequested && !emphasisExposed) {
        assignmentEpoch++;
        emphasisRequested = false;
      }
      return;
    }
    if (pendingOffer) {
      dismissOffer = observePaywall(deps.analytics, pendingOffer);
      pendingOffer = undefined;
    }
    assignEmphasis();
  }

  function assignEmphasis() {
    if (emphasisRequested || !plansVisible || !dismissOffer || !deps.plans || !opening || !catalog || signInToRestore() ||
        pendingKind || busy || !trialAvailable(currentOffer())) return;
    emphasisRequested = true;
    const visit = ++assignmentEpoch;
    void deps.plans.assign().then(assignment => {
      if (stopped || visit !== assignmentEpoch || !opening || !catalog || !trialAvailable(currentOffer())) return;
      variant = assignment.variant === "lifetime_first" ? "lifetime_first" : "control";
      changed();
      emphasisExposed = true;
      return assignment.exposed();
    }).catch(() => {});
  }

  async function startTrial(holder: string) {
    const request = trialRequest;
    if (!request || stopped || trial === "busy" || busy || pendingKind || !deps.plans) return;
    trialRequest = undefined;
    const account = deps.account();
    if (!account || account.id !== holder) return;
    const attempt = { ...account };
    trialAttempt = attempt;
    trial = "busy";
    changed();
    const result = await request(holder).catch(() => ({ status: "failed", reason: "not_available" } as const));
    if (stopped || trialAttempt !== attempt) return;
    trialAttempt = undefined;
    trial = "idle";
    if (!sameHolder(attempt)) return;
    if (result.status === "active") dismissOffer = undefined;
    if (result.status === "failed") {
      if (result.reason === "already_used" || result.reason === "not_eligible") trialRefusal = result.reason;
      else trial = "failed";
    }
    await refresh();
    changed();
  }

  function tryFree(placement: "setup" | "settings" | "locked_control" = "settings") {
    if (!deps.plans || stopped || trialRequest || busy || trial === "busy" || pendingKind ||
        signInToRestore() || !trialAvailable(currentOffer())) return;
    track("offer_tapped", { placement, action: "start_trial", where: "app" });
    trialRequest = deps.plans.prepare(signedOut() ? "signed-out" : "signed-in");
    const account = deps.account();
    if (account?.confirmed) void startTrial(account.id);
    else if (signedOut() && deps.canSignIn?.()) deps.signIn("trial");
    else trialRequest = undefined;
  }

  async function manage(store: "apple" | "web", reason: "manage" | "lifetime_purchase" | "multiple_subscriptions") {
    if (!deps.plans || stopped || managing) return;
    managing = true;
    managementFailed = false;
    try {
      if (await deps.plans.manage(store, deps.account()?.id ?? null, reason)) {
        track("manage_subscriptions_opened", { where: "app", reason });
        if (store === "apple") {
          if (busy) refreshAfterTransaction = true;
          else await refresh();
        }
      } else managementFailed = true;
    } catch { managementFailed = true; }
    finally { managing = false; changed(); }
  }

  function presentation(): PlanPresentation | undefined {
    if (!deps.plans) return;
    const state = currentOffer();
    const subscription = "subscription" in state ? state.subscription : null;
    const dual = deviceSubscription?.auto_renew === true && freshFacts?.subscription?.store === "web" &&
      freshFacts.subscription.auto_renew;
    const placement = state.state === "trial_ending" || state.state === "trial_ended" ? state.state : "settings";
    return {
      offer: state, trial, variant, twoRenewals: dual, managementFailed,
      ...(catalog ? { prices: { monthly: catalog.monthly.price, yearly: catalog.yearly.price, lifetime: catalog.lifetime.price } } : {}),
      onTrial: trialAvailable(state) ? () => tryFree() : undefined,
      onPlans: () => {
        track("offer_tapped", { placement, action: "see_plans", where: "app" });
        measurePlans(placement === "settings" ? "upgrade_button" : placement);
      },
      onSelect: term => track("plan_selected", { term, where: "app" }),
      onBuyPlan: term => {
        if (stopped || busy || trial === "busy" || pendingKind || !catalog || !permitsPurchase(term)) return;
        selected = term;
        if (term === "lifetime") track("offer_tapped", { placement, action: "get_lifetime", where: "app" });
        buy();
      },
      ...(subscription ? { onManage: () => void manage(subscription.store, dual ? "multiple_subscriptions" : "manage") } : {}),
      ...(dual ? { onManageOther: () => void manage(subscription?.store === "apple" ? "web" : "apple", "multiple_subscriptions") } : {}),
      ...(state.state === "trial_ending" ? {
        endingDismissed: deps.plans.dismissal?.dismissed(state.endsAt) ?? false,
        onDismissEnding: () => {
          deps.plans?.dismissal?.dismiss(state.endsAt);
          track("offer_tapped", { placement: "trial_ending", action: "not_now", where: "app" });
          changed();
        },
      } : {}),
    };
  }

  function openRestoreSignIn() {
    if (stopped) return;
    purchaseSignIn = false;
    deps.signIn("restore");
  }
  /** ISS-0081: the last settled read says the server's signed account proof already links this
   * purchase to the account signed in here, so there is nothing to offer. The server stays the
   * authority (native reads its proof for the account it verified); the shown account only has to
   * agree, so a mismatch or a sign-out keeps today's offer and the server decides on Link. */
  const linkedHere = () => {
    const holder = eligiblePurchase?.linkedAccount;
    return typeof holder === "string" && holder === deps.account()?.id;
  };
  /** ISS-0104: the purchase is linked to a different account, so there is nothing to offer this
   * one and the card says so instead of asking. Native names such an account only when it holds
   * a proof for it (it never holds another account's proofs), so in practice this is the server's
   * own "owned_elsewhere" answer to a link from this account at this purchaser revision. A sign-in
   * as another account, a new revision (the holder moved it) or a proof naming this account ends it.
   * No transfer screen this release (owner, 20 Oct): the holder's own sign-in is how it moves. */
  const heldElsewhere = readHeldElsewhere(deps.heldElsewhereMemory);
  const writeHeldElsewhere = () => {
    try {
      deps.heldElsewhereMemory?.write(JSON.stringify(Object.fromEntries(heldElsewhere)));
    } catch {
      // A refused write keeps the process memory only.
    }
  };
  const rememberHeldElsewhere = (account: string, revision: number) => {
    heldElsewhere.set(account, revision);
    writeHeldElsewhere();
  };
  /** An answer that disproves the memory for this account (native's proof names it, or a link
   * went through) drops its entry, so the memory holds only accounts still refused. */
  const forgetHeldElsewhere = (account: string) => {
    if (heldElsewhere.delete(account)) writeHeldElsewhere();
  };
  const linkedElsewhere = () => {
    const current = deps.account();
    if (!current || !eligiblePurchase) return false;
    const holder = eligiblePurchase.linkedAccount;
    // Native's own proof decides first, either way: it names this account, so nothing is held
    // elsewhere whatever the memory says; it names another, so it is.
    if (typeof holder === "string") return holder !== current.id;
    return heldElsewhere.get(current.id) === eligiblePurchase.ownershipRevision;
  };
  const elsewhereCard = (account: AppleProAccount) => ({ state: "elsewhere" as const, email: account.email });
  /** ISS-0076 (MAC-85): a confirmation kept on screen, without its buttons, while the sign-in that
   * the request opened settles at a newer account revision. It holds the place (no offer card, no
   * second sign-in, the rating hold stays) until a fresh confirmation replaces it. */
  const fencedConfirm = () => link?.state === "confirm" && !link.onConfirm;
  function clearLink() {
    linkGeneration++;
    link = undefined;
    linkAccount = null;
    linkingRequested = false;
    linkSignInAsked = false;
    linkViaSignIn = false;
  }
  /** Re-read the native purchaser provenance behind the link affordance. The last settled answer
   * stays in place while a read is in flight, while access is being re-checked, or when native
   * refuses the read (it does while the account reconcile that sign-in starts is in flight), so
   * the affordance neither blinks off nor loses a request; a settled answer replaces it, and a
   * settled eligible one offers a requested link (`offer`, off only for the request's own read). */
  async function refreshLinkEligibility(offer = true) {
    const ticket = ++eligibilityEpoch;
    const observed = accessEpoch;
    eligibilityFresh = false;
    void refreshAccountProvenance();
    if (stopped || owner() !== "owned") return;
    let next: typeof eligiblePurchase;
    try {
      const result = await deps.readLinkEligibility?.();
      if (stopped || ticket !== eligibilityEpoch || observed !== accessEpoch)
        return;
      next =
        result &&
        Number.isSafeInteger(result.ownershipRevision) &&
        result.ownershipRevision >= 0
          ? {
              ownershipRevision: result.ownershipRevision,
              linkedAccount:
                typeof result.linkedAccount === "string"
                  ? result.linkedAccount
                  : null,
            }
          : null;
    } catch {
      // A refused read is no answer: the next snapshot or refresh asks again. Only a settled
      // "no purchaser" below withdraws the affordance and a requested link. The last settled answer
      // still stands, and it keeps the affordance on, so it also offers a requested link (MAC-85:
      // otherwise the offer card shows instead of the confirmation when every later read is refused).
      if (offer && !stopped && ticket === eligibilityEpoch && observed === accessEpoch)
        offerRequestedLink();
      return;
    }
    if (stopped || ticket !== eligibilityEpoch || observed !== accessEpoch)
      return;
    eligiblePurchase = next;
    eligibilityFresh = true;
    // A link already in flight rereads eligibility itself and ends in linked or failed (with
    // Try again); an overlapping refresh must not cancel it silently.
    if (!eligiblePurchase && link?.state !== "pending") clearLink();
    // ISS-0081: a new session starts with no account proofs, so the read right after sign-in can
    // offer the confirmation before the reconcile installs the proof. Once it says this account
    // already holds the purchase, the confirmation becomes the linked status (and its old Link
    // tap is fenced) instead of asking to link it again.
    if (
      linkedHere() &&
      link?.state === "confirm" &&
      linkAccount &&
      sameAccount(linkAccount)
    ) {
      linkGeneration++;
      linkingRequested = false;
      linkSignInAsked = false;
      link = { state: "linked", email: linkAccount.email };
    }
    // ISS-0104: linked to a different account: a pending confirmation is withdrawn and the card
    // says where the purchase is; nothing is offered until the account or the revision changes.
    // Once it is no longer held elsewhere (the holder moved it, or native's proof now names this
    // account) the card leaves; linked here offers nothing, anything else offers as usual.
    const current = deps.account();
    if (current && linkedHere()) forgetHeldElsewhere(current.id);
    if (current?.confirmed && linkedElsewhere() && (!link || link.state === "confirm")) {
      linkGeneration++;
      linkingRequested = false;
      linkSignInAsked = false;
      linkAccount = { ...current };
      link = elsewhereCard(current);
    } else if (link?.state === "elsewhere" && !linkedElsewhere()) {
      clearLink();
    }
    changed();
    if (offer) offerRequestedLink();
  }
  /** ISS-0105: re-read whether the signed-in account itself holds Still Pro, for the current
   * access observation. Cleared first; only a positive answer for the same account and observation
   * stands. */
  async function refreshAccountProvenance() {
    const ticket = ++provenanceEpoch;
    const observed = accessEpoch;
    accountProvenance = null;
    const account = deps.account();
    if (stopped || !account?.confirmed || !deps.readAccountHeldPro) return;
    const held = await deps.readAccountHeldPro(account.id).then(
      (answer) => answer === true,
      () => false,
    );
    if (stopped || ticket !== provenanceEpoch || observed !== accessEpoch || deps.account()?.id !== account.id) return;
    if (!held) return;
    accountProvenance = { account: account.id, access: observed };
    changed();
  }
  /** A requested link whose sign-in has confirmed: show the confirmation as soon as access is
   * owned and the purchaser provenance has settled, whichever of the two lands last. */
  function offerRequestedLink() {
    if (
      stopped ||
      busy ||
      requestingLink ||
      !linkingRequested ||
      (!fencedConfirm() && (link || linkAccount)) ||
      owner() !== "owned" ||
      !eligiblePurchase ||
      !deps.account()?.confirmed
    )
      return;
    void requestLink();
  }
  function observeAccess(snapshot: BenefitAccessSnapshot) {
    if (stopped) return;
    accessEpoch++;
    access = snapshot;
    // Conclusively nothing owned: nothing to link. A re-check in flight ("checking") or a held
    // snapshot ("verify") keeps a requested link and the last eligibility answer for owned access
    // to come back to.
    if (owner() === "none") {
      eligiblePurchase = null;
      eligibilityFresh = false;
      clearLink();
    }
    void refreshLinkEligibility();
    changed();
  }
  // ISS-0137: at most one automatic device verification at a time, and at most one a minute: a
  // server that keeps refusing the device's transaction must not be asked at every foreground.
  let verifyingHeld = false;
  let lastHeldVerification = -Infinity;
  /** `explicitVerify`: Verify purchase was tapped for a purchase awaiting verification. */
  async function refresh(explicitVerify = false) {
    if (stopped || busy || trial === "busy") return;
    const generation = ++epoch;
    const observed = accessEpoch;
    const [rights, offering, held, subscription] = await Promise.allSettled([
      pendingKind ? deps.verifyLocalPurchase() :
        deps.account()?.confirmed && deps.refreshAccountAccess ? deps.refreshAccountAccess() : deps.readAccess(),
      readOffers(),
      deps.readHistoricalPurchase ? deps.readHistoricalPurchase() : Promise.resolve(false),
      deps.plans ? deps.bridge.appleDeviceSubscription?.() : null,
    ]);
    if (stopped || generation !== epoch) return;
    if (observed === accessEpoch)
      access = rights.status === "fulfilled" ? rights.value : access;
    offer = offering.status === "fulfilled" ? offering.value.lifetime : null;
    catalog = offering.status === "fulfilled" ? offering.value.catalog : null;
    deviceSubscription = subscription.status === "fulfilled" ? subscription.value ?? null : null;
    freshFacts = rights.status === "fulfilled" ? rights.value.offer : undefined;
    historical = held.status === "fulfilled" && held.value === true;
    // Successful signed installation alone cannot publish an older result over newer access.
    // The existing authority returns its accepted snapshot, including its own publication.
    if (
      pendingKind &&
      rights.status === "fulfilled" &&
      access === rights.value &&
      confirmsPurchase(rights.value, pendingKind)
    ) {
      purchase =
        pendingKind === "buy"
          ? { state: "success", confirmed: true }
          : { state: "idle" };
      restore = pendingKind === "restore" ? { state: "restored" } : undefined;
      pendingKind = undefined;
    } else if (explicitVerify && pendingKind && rights.status === "rejected") {
      // ISS-0138: Verify purchase could not verify (no transaction on this device yet, offline, or
      // the verification was refused). Saying nothing left a dead button: the existing answer
      // for a purchase the device cannot confirm says so ("The purchase wasn't confirmed. If you
      // were charged, Restore purchase will find it."), while the verification hold, Verify
      // purchase and Restore purchase all stay. The attempt's outcome was already reported; this
      // changes only what the page shows.
      purchase = { state: "failed" };
    } else if (
      !pendingKind &&
      owner() === "verify" &&
      !verifyingHeld &&
      Date.now() - lastHeldVerification >= HELD_VERIFICATION_INTERVAL_MS
    ) {
      // Detached: the screen settles its read now and shows the verification's answer when it
      // lands (the launch's own attempt may still be running).
      void verifyHeldRight();
    }
    await refreshLinkEligibility();
    if (!stopped && generation === epoch) assignEmphasis();
    changed();
  }
  /** ISS-0137: access reads "Still Pro needs to be verified again" (a purchase on this device
   * with no current signed right: a fresh install, a proof past its window, or a launch
   * verification that never landed). The launch's own verification is the only thing that
   * installs that right, so if it failed or was lost the card stayed on "verify again" until a
   * relaunch. The screen verifies the device itself whenever it reads that state (mount, each
   * return to the foreground, Verify purchase), after the launch's attempt has settled and after
   * one more read of the cache (which that attempt's own re-read may still be filling), so the
   * two never ask the server for the same right. What matters is the state when the launch
   * attempt is over, not which refresh started the wait: a refresh that ran meanwhile changes
   * nothing. Nothing to verify, offline or refused keeps the card with Verify purchase and
   * Restore purchase. */
  async function verifyHeldRight() {
    verifyingHeld = true;
    try {
      await deps.launchVerification?.().catch(() => {});
      if (stopped) return;
      const observed = accessEpoch;
      const latest = await deps.readAccess().catch(() => null);
      if (stopped) return;
      if (latest && observed === accessEpoch && latest !== access) {
        access = latest;
        changed();
      }
      if (busy || pendingKind !== undefined || owner() !== "verify") return;
      lastHeldVerification = Date.now();
      const verifying = accessEpoch;
      const verified = await deps.verifyLocalPurchase();
      if (stopped) return;
      if (verifying === accessEpoch) access = verified;
      await refreshLinkEligibility();
      changed();
    } catch {
      // No purchase on this device, offline, or refused: the card keeps its own way back.
    } finally {
      verifyingHeld = false;
    }
  }
  async function preparePurchaseAnalytics(analytics: Pick<ApplePurchaseAnalytics, "begin">) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        analytics.begin(),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 5_000); }),
      ]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function transact(kind: "buy" | "restore", fromSignIn = false) {
    if (!busy && signInToRestore()) {
      openRestoreSignIn();
      return;
    }
    if (
      stopped ||
      busy ||
      nativeAcquisitionGeneration !== undefined ||
      !deps.bridge.available ||
      (kind === "buy" &&
        (purchase.state === "pending" || pendingKind !== undefined))
    )
      return;
    // Re-read before charge: stale handles cannot offer a duplicate purchase.
    busy = true;
    const generation = ++epoch;
    preflightGeneration = generation;
    signInContinuation = fromSignIn ? generation : undefined;
    let verifyingLocal = false;
    let acquisitionStarted = false;
    // A purchase started signed in links to that account once it is verified (ISS-0071).
    let linkTo: AppleProAccount | null = null;
    // ISS-0140: how this Buy ended, as the page shows it, reported exactly once per attempt that
    // reached the store (ADR 0004's closed purchase outcome events). The canonical sale
    // (purchase_recorded) is the server's own event over the native new-purchase evidence.
    let outcome: BuyOutcome | undefined;
    // The store's own answer to this attempt, once it has one: "already owned" (its pre-flight
    // found the receipt, no sheet, nothing charged) never became a purchase and reports no
    // outcome at all, whatever its device check then does.
    let storeAnswer: NativeProResult["outcome"] | undefined;
    purchase = kind === "buy" ? { state: "pending" } : { state: "idle" };
    restore = kind === "restore" ? { state: "checking" } : undefined;
    if (kind === "restore") track("restore_started", { purchase_origin: "unknown" });
    changed();
    try {
      const observed = accessEpoch;
      const account = deps.account();
      const buyer = kind === "buy" && account?.confirmed ? { ...account } : null;
      if (kind === "buy" && account && !account.confirmed && deps.refreshAccountAccess)
        throw new Error("Current account requires verification before purchase");
      const accountCheck = account?.confirmed && deps.refreshAccountAccess;
      let accountUnknown = Boolean(account && deps.refreshAccountAccess && !account.confirmed);
      const read = accountCheck
        ? await deps.refreshAccountAccess!().catch(error => {
            if (kind === "buy") throw error;
            accountUnknown = true;
            return deps.readAccess();
          })
        : await deps.readAccess();
      if (stopped || generation !== epoch) return;
      if (observed === accessEpoch) access = read;
      if (deps.plans) freshFacts = read.offer;
      if (kind === "buy" && !permitsPurchase(selected)) {
        purchase = { state: "idle" };
        return;
      }
      if (kind === "restore" && accountCheck && !accountUnknown && owner() === "owned" &&
          (!deps.plans || (access === read && confirmsPurchase(read, "restore") && read.term !== "subscription"))) {
        restore = { state: "restored" };
        purchase = { state: "idle" };
        return;
      }
      const acquisition = accessEpoch;
      // Both checks follow the person's Buy action and the ownership read. The callback only
      // observes a native result if the fresh offering and the account still agree at dispatch.
      const preparation = kind === "buy" && deps.purchaseAnalytics ? preparePurchaseAnalytics(deps.purchaseAnalytics) : null;
      const latest = kind === "buy" ? await readOffers() : null;
      const fresh = latest?.catalog?.[selected] ?? (selected === "lifetime" ? latest?.lifetime : null);
      const displayed = catalog?.[selected] ?? (selected === "lifetime" ? offer : null);
      const stopAppleRenewal = selected === "lifetime" && (deviceSubscription?.auto_renew ||
        (freshFacts?.subscription?.store === "apple" && freshFacts.subscription.auto_renew));
      if (stopped || generation !== epoch) return;
      if (
        kind === "buy" &&
        (acquisition !== accessEpoch || !permitsPurchase(selected))
      ) {
        purchase = { state: "idle" };
        return;
      }
      if (
        kind === "buy" &&
        (!fresh || !displayed || JSON.stringify(fresh) !== JSON.stringify(displayed))
      ) {
        offer = latest?.lifetime ?? null;
        catalog = latest?.catalog ?? null;
        // Nothing was dispatched: this Buy never reached the App Store.
        purchase = { state: "failed", notCharged: true };
        return;
      }
      preflightGeneration = undefined;
      signInContinuation = undefined;
      nativeAcquisitionGeneration = generation;
      acquisitionStarted = true;
      if (kind === "buy")
        track("purchase_started", {
          purchase_origin: "unknown", product: "still-pro-v3", ...(deps.plans ? { term: selected } : {}),
        });
      let result =
        kind === "buy"
          ? await deps.bridge.purchasePro(fresh!)
          : await deps.bridge.restorePro();
      // ISS-0134: Apple's sheet can stay up longer than one bounded native wait. "unsettled" is not
      // an answer (nothing bought, nothing to verify): wait again for the same purchase, which
      // native joins rather than starting a second charge, for as long as native says it is still
      // in flight. Each wait is itself bounded (NATIVE_PURCHASE_DEADLINE_MS), so this never spins,
      // and the Buy stays dispatched meanwhile, so a second tap never reaches native. Only a real
      // outcome ends it: a late confirmation is verified and counted, a late cancel is a cancel.
      while (kind === "buy" && result.outcome === "unsettled") {
        if (stopped) return;
        result = await deps.bridge.purchasePro(fresh!, { join: true });
      }
      storeAnswer = result.outcome;
      // Measurement starts before Apple's sheet but never delays it: the service can take a second
      // to wake, and the person needs longer than that to confirm.
      const settled = result;
      void preparation?.then(observe => observe?.(settled)).catch(() => {});
      if (nativeAcquisitionGeneration === generation)
        nativeAcquisitionGeneration = undefined;
      if (stopped) return;
      // ISS-0136: native said "failed" with no verified sellable receipt, but the store may have
      // completed the purchase although its SDK reported an error afterwards (its own receipt post
      // failing is one case). StoreKit is the authority, so before saying "The purchase wasn't
      // confirmed" verify this device's receipt exactly as Restore does. Owned is the purchase; a
      // held install keeps verification recovery; no transaction, or a refused verification, keeps
      // the failed card (Restore purchase stays the way back) and never becomes a sticky "needs to
      // be verified" (ISS-0138).
      const settleFailedBuy = async () => {
        const verifying = accessEpoch;
        let verified: BenefitAccessSnapshot | null = null;
        try { verified = await deps.verifyLocalPurchase(); }
        catch { /* Nothing to verify, or the verification was refused: the failed card stands. */ }
        if (stopped) return;
        if (verified) {
          if (verifying === accessEpoch) access = verified;
          if (access === verified && confirmsPurchase(verified, kind)) {
            // The signed right is installed natively: owned now is the purchase for the page.
            // The store did not report it as this attempt's purchase (a conclusive rescue is
            // already `purchased` natively), so for the funnel it is a generic accepted right:
            // the store's unresolved answer, never a sale (ISS-0140, owner ruling).
            linkTo = buyer;
            outcome = "pending";
            purchase = { state: "success", confirmed: true };
            restore = undefined;
            return;
          }
          // A current, different right is not evidence of an unfinished upgrade.
          if (!deps.plans || access !== verified || appleProOwnership(proAccessVerdict(verified)) !== "owned") {
            pendingKind = kind;
            outcome = "pending";
            purchase = { state: "pending" };
            restore = undefined;
            return;
          }
        }
        outcome = { failed: "store_error" };
        purchase = { state: "failed" };
        restore = undefined;
      };
      // The store says this device now holds, or may hold, Still Pro (purchased, already owned,
      // or accepted for later): verify this device's receipt, exactly as Restore does, and let the
      // installed signed right decide what the page shows. The outcome event (ISS-0140, owner
      // ruling): `purchase_completed` only when the store itself reported `purchased` for this
      // attempt (StoreKit confirmed a transaction) and the device then shows it owned; a Buy
      // verified as owned through a `pending` answer (an unclear pre-purchase check, possibly an
      // older purchase) is a generic accepted right, never a sale, and reports the store's own
      // unresolved answer, `purchase_pending`; "already owned" reports nothing (see
      // `storeAnswer`). A rejected verification propagates and keeps the recovery intent.
      const verifyStoreAnswer = async () => {
        pendingKind = kind;
        verifyingLocal = true;
        const answer = result.outcome;
        const verifying = accessEpoch;
        const verified = await deps.verifyLocalPurchase();
        if (stopped) return;
        if (verifying === accessEpoch) access = verified;
        if (access === verified && confirmsPurchase(verified, kind)) {
          // This also accepts isolated App Review rights: canonical production purchase
          // attribution (purchase_recorded) is the server's own event over the native
          // new-purchase evidence, never this.
          pendingKind = undefined;
          if (answer === "purchased") {
            outcome = "completed";
            if (stopAppleRenewal && generation === epoch) void manage("apple", "lifetime_purchase");
          }
          else if (answer === "pending") outcome = "pending";
          // A replaced account (a sign-out or another account meanwhile) links nothing.
          linkTo = generation === epoch ? buyer : null;
          purchase =
            kind === "buy"
              ? { state: "success", confirmed: true }
              : { state: "idle" };
          restore = kind === "restore" ? { state: "restored" } : undefined;
        } else {
          if (answer !== "restored") outcome = "pending";
          purchase = { state: "pending" };
          restore = undefined;
        }
      };
      if (generation !== epoch) {
        // The account was replaced while the store was answering (a sign-out or another account;
        // the same account re-confirming never comes here, ISS-0138). The purchase is the device's
        // Apple Account's, so the store's answer still settles here, but nothing links it to the
        // departed account, and a lost or malformed reply keeps only its recovery intent: a
        // current signed read must establish the rights.
        if (result.outcome === "cancelled" && pendingKind === undefined) {
          outcome = "cancelled";
          purchase = { state: "idle" };
          restore = undefined;
        } else if (
          (result.outcome === "unavailable" || result.outcome === "staleIdentity") &&
          pendingKind === undefined
        ) {
          // The native port refused dispatch before any charge; unlike failed/noSignal this is
          // not a lost or malformed reply from an acquisition that may have completed.
          outcome = { failed: "not_allowed" };
          purchase = kind === "buy" ? { state: "failed", notCharged: true } : { state: "failed" };
          restore = kind === "restore"
            ? { state: "failed", onAction: () => void transact("restore") } : undefined;
        } else if (result.outcome === "nothing" &&
          result.receipt === "verifiedNotEntitled" && pendingKind === undefined) {
          purchase = { state: "idle" };
          // Local absence cannot conclude ownership for the replacement account.
          restore = { state: "verify", onAction: () => void transact("restore") };
        } else if (result.outcome === "failed" && kind === "buy" && pendingKind === undefined) {
          await settleFailedBuy();
          linkTo = null;
        } else if (
          (result.outcome === "purchased" || result.outcome === "restored" || result.outcome === "pending") &&
          pendingKind === undefined
        ) {
          await verifyStoreAnswer();
          linkTo = null;
        } else {
          pendingKind ??= kind;
          outcome = "pending";
          purchase = { state: "pending" };
          restore = undefined;
        }
        changed();
        return;
      }
      if (result.outcome === "cancelled") {
        // A closed sheet is a cancel, however long it stayed up (ISS-0134): Get Still Pro again,
        // counted once as a cancel and never as a failure.
        outcome = "cancelled";
        purchase = { state: "idle" };
        restore = undefined;
        return;
      }
      if (
        (result.outcome === "unavailable" || result.outcome === "staleIdentity") &&
        kind === "buy" &&
        pendingKind === undefined
      ) {
        outcome = { failed: "not_allowed" };
        // Native "unavailable" and "staleIdentity" are refused before any charge (paid tier off,
        // changed offer, sales policy, the unverified sandbox installation check, e.g. no App Store
        // account, a store SDK identity that is not verifiably anonymous, or the store's own
        // refusal before any payment: not allowed, invalid, not available, ineligible, ISS-0138),
        // so the copy must not suggest a purchase happened (ISS-0070).
        purchase = { state: "failed", notCharged: true };
        return;
      }
      if (
        result.outcome === "nothing" &&
        result.receipt === "verifiedNotEntitled"
      ) {
        // A conclusive native Restore cannot remove unrelated account/protected rights.
        restore = accountUnknown
          ? { state: "verify", onAction: () => void transact("restore") } : { state: "nothing" };
        purchase = { state: "idle" };
        return;
      }
      if (
        result.outcome === "purchased" ||
        result.outcome === "restored" ||
        result.outcome === "pending"
      ) {
        await verifyStoreAnswer();
        if (!stopped && generation !== epoch) changed();
        return;
      }
      if (result.outcome === "nothing") {
        restore = pendingKind
          ? undefined
          : { state: "verify", onAction: () => void transact("restore") };
        return;
      }
      if (result.outcome === "failed" && kind === "buy") {
        await settleFailedBuy();
        if (generation !== epoch) {
          // The account was replaced during the check: the device's answer stands, nothing links.
          linkTo = null;
          changed();
        }
        return;
      }
      throw new Error("Native purchase did not complete");
    } catch {
      if (nativeAcquisitionGeneration === generation) {
        nativeAcquisitionGeneration = undefined;
        if (!stopped && generation !== epoch) {
          // An interrupted native response is an unknown acquisition, never a reason
          // to charge again. Current local verification supplies the recovery path.
          pendingKind ??= kind;
          purchase = { state: "pending" };
          restore = undefined;
        }
      }
      if (stopped) return;
      // A verification that threw after the store answered leaves the purchase to verify (the
      // recovery intent stands); anything else that reached the store ended unknown. The outcome
      // is reported whether or not the account was replaced meanwhile. A Buy the store answered
      // as already owned reports nothing even here: that attempt never became a purchase.
      if (kind === "buy" && acquisitionStarted && storeAnswer !== "restored")
        outcome = pendingKind !== undefined ? "pending" : { failed: "unknown" };
      if (generation !== epoch) {
        changed();
        return;
      }
      purchase = { state: "failed" };
      if (kind === "restore")
        // Keep fresh native Restore failures distinct from this call's signed verifier.
        restore = verifyingLocal
          ? undefined
          : { state: "failed", onAction: () => void transact("restore") };
    } finally {
      if (!stopped && kind === "buy" && acquisitionStarted && outcome !== undefined)
        reportOutcome(outcome);
      if (!stopped && kind === "restore" && generation === epoch) reportRestore();
      if (generation === epoch) {
        preflightGeneration = undefined;
        if (signInContinuation === generation) signInContinuation = undefined;
        busy = false;
        if (linkTo) void linkPurchased(linkTo);
        else void refreshLinkEligibility();
        changed();
        if (refreshAfterTransaction) {
          refreshAfterTransaction = false;
          void refresh();
        }
      }
    }
  }
  /** Get Still Pro: signed out on a build that can sign in, ask for sign-in first (ISS-0071). */
  function buy() {
    if (stopped) return;
    if (signInToRestore()) {
      openRestoreSignIn();
      return;
    }
    if (signedOut() && deps.canSignIn?.()) {
      purchaseSignIn = true;
      purchaseSignInAccount = null;
      continuationRearmed = false;
      changed();
      deps.signIn("purchase");
      return;
    }
    void transact("buy");
  }
  /** A purchase started signed in, now verified on this device: link it to that same account
   * through the existing guarded link (same account and session, a purchaser this device can
   * prove, the ownership revision it read). Any mismatch leaves Still Pro on this device only. */
  async function linkPurchased(account: AppleProAccount) {
    if (
      stopped ||
      busy ||
      (link && link.state !== "failed") ||
      owner() !== "owned" ||
      !sameHolder(account)
    )
      return;
    const generation = ++linkGeneration;
    linkAccount = { ...account };
    // Eligibility is read inside the guarded link (once more if an overlapping refresh changed
    // access meanwhile). A read it could not make ends in the failed card with Try again, which
    // links the same holder as signed in now (the session may have re-confirmed or advanced its
    // revision since the purchase, ISS-0139); a settled "nothing to link" ends with no card.
    await confirmLink(linkAccount, generation, () => {
      const current = deps.account();
      void linkPurchased(
        current?.confirmed && current.id === account.id && current.email === account.email
          ? { ...current }
          : account,
      );
    }, 2);
  }
  async function requestLink() {
    if (stopped || busy || requestingLink || owner() === "none" || !eligiblePurchase) return;
    // Remembered before any read: a hold or an overlapping re-read cannot lose the request.
    linkingRequested = true;
    if (owner() !== "owned") return;
    requestingLink = true;
    try {
      const generation = ++linkGeneration;
      const before = deps.account();
      await refreshLinkEligibility(false);
      if (
        stopped ||
        busy ||
        generation !== linkGeneration ||
        before?.id !== deps.account()?.id ||
        before?.revision !== deps.account()?.revision
      )
        return;
      // A hold landed meanwhile or the read was overtaken: the request stays, and the next settled
      // owned, eligible answer offers it. A settled "not eligible" already cleared the request.
      if (owner() !== "owned" || !eligiblePurchase) return;
      const account = deps.account();
      if (linkedHere()) {
        // ISS-0081: already linked to this account (signed in as the holder from the invitation):
        // the request is done. Say so instead of asking to link it again.
        linkingRequested = false;
        linkSignInAsked = false;
        if (account?.confirmed) {
          linkAccount = { ...account };
          link = { state: "linked", email: account.email };
        }
        changed();
        return;
      }
      if (account?.confirmed && linkedElsewhere()) {
        // ISS-0104: the purchase is another account's; say so, offer nothing.
        linkingRequested = false;
        linkSignInAsked = false;
        linkAccount = { ...account };
        link = elsewhereCard(account);
        changed();
        return;
      }
      if (!account?.confirmed) {
        // Asked once per request: every later re-read must not reopen the sheet.
        if (!linkSignInAsked) {
          linkSignInAsked = true;
          linkViaSignIn = true;
          deps.signIn("link");
        }
        return;
      }
      linkSignInAsked = false;
      linkAccount = { ...account };
      const target = linkAccount;
      link = {
        state: "confirm",
        email: target.email,
        // Two reads, as the automatic link after a purchase: an access refresh landing during the
      // first re-read (the cache's minute refresh, a sync publish) must not fail a deliberate
      // link; a second overlap, or anything the reads cannot prove, ends in the failed card.
      onConfirm: () => void confirmLink(target, generation, requestLink, 2),
        onChooseOther: () => {
          if (
            !stopped &&
            !busy &&
            generation === linkGeneration &&
            sameAccount(target)
          )
            void chooseOther();
        },
      };
      changed();
    } finally {
      requestingLink = false;
    }
  }
  async function chooseOther() {
    linkGeneration++;
    link = undefined;
    linkAccount = null;
    changed();
    await deps.chooseOtherAccount();
    if (!stopped) deps.signIn("link");
  }
  async function confirmLink(
    account: AppleProAccount,
    generation: number,
    onRetry: () => void = requestLink,
    attempts = 1,
  ) {
    // The same holder at the same revision carries the link through: the controller's own
    // confirmation flickers on every foreground re-read (ISS-0138), and the link authority
    // re-verifies the confirmed account itself before anything is committed.
    if (
      stopped ||
      busy ||
      generation !== linkGeneration ||
      !linkAccount ||
      !sameHolder(account)
    )
      return;
    if (owner() !== "owned") {
      // Access is being re-checked right now: say so (Try again re-offers), never nothing.
      link = { state: "failed", email: account.email, onRetry };
      changed();
      return;
    }
    const operation = ++epoch;
    busy = true;
    link = { state: "pending", email: account.email };
    changed();
    try {
      let eligible: { readonly ownershipRevision: number } | null | undefined;
      // Native refuses a read while it is busy (a reconcile or revocation in flight), and a read
      // overtaken by a newer one is no answer either (ISS-0139); one such refusal is asked again
      // rather than failing the link. A verdict (an unproven purchaser or access that changed
      // meanwhile) keeps the attempt rule below.
      let refusals = 0;
      for (let attempt = 1; ; attempt++) {
        const observed = accessEpoch;
        try {
          eligible = await deps.readLinkEligibility?.();
        } catch (error) {
          if (refusals++ >= 1) throw error;
          attempt--;
          continue;
        }
        if (
          stopped ||
          generation !== linkGeneration ||
          !sameHolder(account) ||
          owner() !== "owned"
        )
          return;
        const proven =
          eligible &&
          Number.isSafeInteger(eligible.ownershipRevision) &&
          eligible.ownershipRevision >= 0;
        if (observed === accessEpoch && proven) break;
        if (observed === accessEpoch && eligible === null) {
          // ISS-0139: native's settled answer is that nothing on this device can be linked (no
          // purchaser right of its own, or a sandbox review right, which native never offers for
          // linking). That is a fact, not a failure: no server call, no "Linking didn't finish"
          // and no Try again that could only fail the same way. The card leaves, as the link
          // affordance does on the same answer. One fixed, identifier-free line for device QA:
          // a sandbox review right (TestFlight) and a production binding native could not match
          // both end here.
          console.info("still: link: purchase not linkable (review or unmatched binding)");
          eligiblePurchase = null;
          eligibilityFresh = true;
          clearLink();
          changed();
          return;
        }
        if (attempt >= attempts)
          throw new Error(
            observed !== accessEpoch
              ? "Local Apple purchaser changed during confirmation"
              : "Local Apple purchaser requires verification",
          );
      }
      const result = await deps.linkPurchase({
        intendedAccountId: account.id,
        expectedOwnershipRevision: eligible!.ownershipRevision,
        operationId: deps.operationId?.() ?? crypto.randomUUID(),
      });
      if (stopped || generation !== linkGeneration || !sameHolder(account))
        return;
      if (result.status === "owned_elsewhere") {
        // ISS-0104: held by another account at this revision; remembered for this account so the
        // offer does not come back, and shown as a fact rather than a failure with Try again.
        rememberHeldElsewhere(account.id, eligible!.ownershipRevision);
        link = elsewhereCard(account);
      } else {
        if (result.status === "linked" || result.status === "already_linked")
          forgetHeldElsewhere(account.id);
        link =
          result.status === "linked" || result.status === "already_linked"
            ? { state: "linked", email: account.email }
            : { state: "failed", email: account.email, onRetry };
      }
      // Link failure does not touch the independent local proof lane.
    } catch {
      if (!stopped && generation === linkGeneration && sameHolder(account))
        link = { state: "failed", email: account.email, onRetry };
    } finally {
      if (operation === epoch) {
        busy = false;
        changed();
      }
    }
  }
  return {
    refresh,
    observeAccess,
    trialVerified(holder: string, resumed = false) {
      if (trialRefusal) return;
      if (resumed && !trialRequest && !stopped && trial !== "busy")
        trialRequest = deps.plans?.prepare("resumed");
      void startTrial(holder);
    },
    setupTrial() { tryFree("setup"); },
    settingsShown() {
      if (!deps.plans || stopped || opening || busy || signInToRestore()) return;
      const state = currentOffer();
      if (state.state === "unknown" || state.state === "owned_lifetime") return;
      const placement = state.state === "trial_ending" || state.state === "trial_ended" ? state.state : "settings";
      const type = trialAvailable(state) ? "trial" : state.state === "subscribed" ? "lifetime" : "plans";
      const key = placement + "/" + type;
      if (settingsImpressions.has(key)) return;
      settingsImpressions.add(key);
      track("offer_shown", { placement, offer: type, where: "app" });
    },
    async transactionsChanged() {
      if (stopped) return;
      if (busy) { refreshAfterTransaction = true; return; }
      await deps.verifyLocalPurchase().catch(() => {});
      if (!stopped && !busy) await refresh();
    },
    show() {
      if (deps.plans) { measurePlans("setup_card"); void refresh(); return; }
      opening = true;
      changed();
      void refresh();
    },
    close() {
      if (!stopped) closeOffer();
    },
    accountChanged() {
      // The same account re-confirming (the controller's foreground re-read) changes nothing
      // about what is in flight; only a replaced account cancels it (ISS-0138, ISS-0139).
      const previousAccount = seenAccount;
      seenAccount = accountKey(deps.account());
      const replaced = seenAccount !== previousAccount;
      if (replaced) {
        freshFacts = undefined;
        trialRefusal = undefined;
        settingsImpressions.clear();
        assignmentEpoch++;
        emphasisRequested = emphasisExposed = false;
        variant = "control";
        // Code verification can start a trial before Svelte observes that same revision.
        // Keep a signed-out tap through first sign-in and an active request only for its session.
        if (signedOut() || (trialAttempt ? !sameHolder(trialAttempt) : previousAccount !== null)) {
          trialAttempt = undefined;
          trial = "idle";
          trialRequest = undefined;
        }
        // Dismissal must not be attributed to a replacement account that never saw this opening.
        dismissOffer = pendingOffer = undefined;
        // Cancel only checks that have not reached native purchase/Restore. A dispatched
        // purchase still needs its independent signed-rights recovery, never another charge.
        if (preflightGeneration === epoch) {
          // Re-arm the sign-in continuation once, and only for the account that signed in for it:
          // a sign-out or another account drops it, so a later sign-in never opens Apple's sheet.
          if (
            signInContinuation === preflightGeneration &&
            !continuationRearmed &&
            continuationAccount !== null &&
            deps.account()?.id === continuationAccount
          ) {
            purchaseSignIn = true;
            purchaseSignInAccount = continuationAccount;
            continuationRearmed = true;
          }
          signInContinuation = undefined;
          preflightGeneration = undefined;
          if (pendingKind === undefined) {
            purchase = { state: "idle" };
            restore = undefined;
          }
        }
        epoch++;
        busy = false;
      }
      if (replaced && linkAccount && !sameAccount(linkAccount)) {
        const current = deps.account();
        const sameHolder =
          current !== null && current.id === linkAccount.id && current.email === linkAccount.email;
        if (sameHolder && (link?.state === "elsewhere" || link?.state === "linked")) {
          // ISS-0104, ISS-0081: where the purchase is linked is a fact about the account, not about
          // one session revision; the same account (id and address) keeps the card, and re-settles
          // it once the new revision is confirmed.
          if (current.confirmed) {
            linkAccount = { ...current };
            link = link.state === "linked" ? { state: "linked", email: current.email } : elsewhereCard(current);
          }
        } else if (
          sameHolder &&
          (link?.state === "confirm" || link?.state === "pending") &&
          linkingRequested &&
          linkViaSignIn
        ) {
          // ISS-0076 (MAC-85): the sign-in the request opened is still settling. The verified code
          // enters the session (a new revision, then a confirmation at it) before the controller
          // advances the revision again, so the confirmation can appear, and even be tapped, one
          // revision early. Fence its taps and any link in flight, keep the card without buttons
          // and the request, and offer a fresh confirmation once the new revision is confirmed.
          // linkAccount stays the fenced account, so a sign-out or another account still drops it.
          linkGeneration++;
          link = { state: "confirm", email: linkAccount.email };
        } else {
          clearLink();
        }
      }
      if (linkingRequested && (!linkAccount || fencedConfirm()) && deps.account()?.confirmed)
        void requestLink();
      const current = deps.account();
      if (
        purchaseSignIn &&
        purchaseSignInAccount !== null &&
        current?.id !== purchaseSignInAccount
      ) {
        purchaseSignIn = false;
        purchaseSignInAccount = null;
      }
      if (purchaseSignIn && current?.confirmed) {
        // Signed in from Get Still Pro: continue to Apple's sheet without a second tap. The
        // purchase's own fresh account check replaces the ordinary refresh.
        purchaseSignIn = false;
        purchaseSignInAccount = null;
        continuationAccount = current.id;
        void transact("buy", true);
      } else if (deps.account()?.confirmed && deps.refreshAccountAccess) void refresh();
      changed();
    },
    /** Takes a pending still://pro. `pending` is the route the app router already read once
     * (createAppleAppRoutes); without it this reads the pending route itself. */
    async route(pending?: NativeAppRoute) {
      const route = pending ?? (await deps.bridge.pendingAppRoute());
      // still://sync belongs to the sync route (apple-sync-route); leave it pending for it.
      if (stopped || !route || route.route !== "pro") return;
      if (deps.plans) measurePlans();
      else { opening = true; changed(); }
      // Acknowledge only after the current host accepted the represented destination.
      await deps.bridge.acknowledgeAppRoute(route.revision);
      await refresh();
    },
    props(
      controls: PurchaseViewProps["controls"],
    ): Extract<PurchaseViewProps, { host: "apple" }> {
      const ownership = owner();
      return {
        host: "apple",
        controls,
        plans: presentation(),
        onPlansVisibility: deps.plans ? reportPlans : undefined,
        access: { state: ownership, verified: access !== null },
        channel: offerChannel(),
        ...(offer ? { offer: { price: offer.price, verified: true } } : {}),
        purchase: {
          ...purchase,
          ...(pendingKind !== undefined ? { verificationRequired: true } : {}),
        },
        ...(restore
          ? {
              restore: {
                ...restore,
                verified: true,
                conclusive: ["restored", "nothing"].includes(restore.state),
              },
            }
          : {}),
        native: {
          verified: deps.bridge.available,
          onBuy: buy,
          ...(signInToRestore() ? { onSignInToRestore: openRestoreSignIn } : {}),
          onRestore: () => void transact("restore"),
          ...(!busy ? { onVerify: () => void refresh(true) } : {}),
        },
        onBack: () => {
          if (!stopped) closeOffer();
        },
      };
    },
    settings(): Pick<AppleSettingsProps, "pro" | "restore" | "link"> {
      return {
        pro: {
          ownership: owner(),
          plans: presentation(),
          channel: offerChannel(),
          ...(offer
            ? {
                offer: {
                  price: offer.price,
                  priceNote: "One-time purchase. Lifetime access.",
                },
              }
            : {}),
          state: purchase.state,
          ...(pendingKind !== undefined ? { verificationRequired: true } : {}),
          ...(purchase.notCharged ? { notCharged: true } : {}),
          ...(signInToRestore() ? { onSignInToRestore: openRestoreSignIn } : {}),
          onBuy: (lockedFeature) => {
            if (stopped) return;
            if (!opening && (deps.plans || (owner() === "none" && offer && deps.bridge.available))) {
              const locked = lockedFeature && proInterestFeature(lockedFeature);
              const props = locked
                ? { trigger: "locked_switch", where: "app", ...locked } as const
                : { trigger: "upgrade_button", where: "app" } as const;
              if (deps.plans) pendingOffer = props;
              else dismissOffer = observePaywall(deps.analytics, props);
            }
            opening = true;
            changed();
          },
          onRestore: () => void transact("restore"),
          onRetry: () => {
            if (pendingKind) void refresh(true);
            else if (deps.plans) {
              purchase = { state: "idle" };
              measurePlans();
              void refresh();
            } else void transact("buy");
          },
        },
        restore,
        link,
      };
    },
    requestLink,
    /** The sign-in sheet was closed without signing in: nothing is bought, and a link request
     * that opened it is dropped (a later sign-in offers the link card, not the confirmation). */
    signInDismissed() {
      trialRequest = undefined;
      let dropped = false;
      if (purchaseSignIn) {
        purchaseSignIn = false;
        purchaseSignInAccount = null;
        dropped = true;
      }
      if (linkSignInAsked && !deps.account()?.confirmed) {
        linkingRequested = false;
        linkSignInAsked = false;
        linkViaSignIn = false;
        dropped = true;
      }
      if (dropped) changed();
    },
    /** "Buy without an account": Apple's sheet, exactly as an accountless purchase always was. */
    buyWithoutAccount() {
      if (stopped || !purchaseSignIn) return;
      purchaseSignIn = false;
      changed();
      void transact("buy");
    },
    /** True while the sign-in sheet is open because Get Still Pro asked for it. */
    get signInForPurchase() {
      return purchaseSignIn;
    },
    get open() {
      return opening;
    },
    /** ISS-0105: the signed-in account itself holds Still Pro, so the sync heading's tag reads
     * "Still Pro User". Only on positive provenance for the current access observation: this
     * observation's settled read says native's server-signed proof links this device's purchase to
     * this account (ISS-0081), or the account's own verified proof is in native's record (an Apple
     * purchase linked to it, or one bought on the web). Never inferred from missing device
     * evidence. Signed out, an accountless purchase, one linked to another account (ISS-0104), or
     * a read still pending or refused reads "Still Pro on this device". */
    get accountHoldsPro() {
      const current = deps.account();
      if (!current?.confirmed || !access || proAccessVerdict(access) !== "purchased") return false;
      if (eligibilityFresh && linkedHere()) return true;
      return accountProvenance?.account === current.id && accountProvenance.access === accessEpoch;
    },
    get canLink() {
      return (
        !busy &&
        owner() === "owned" &&
        eligiblePurchase !== null &&
        !linkedHere() &&
        !linkedElsewhere() &&
        !link
      );
    },
    stop() {
      stopped = true;
      epoch++;
      accessEpoch++;
      eligibilityEpoch++;
    },
  };
}
export type AppleProHost = ReturnType<typeof createAppleProHost>;
