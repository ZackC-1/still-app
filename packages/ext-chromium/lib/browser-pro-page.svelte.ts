import TrialStatusCard from "@still/core/ui/v3/TrialStatusCard.svelte";
import { tick } from "svelte";
import { observePaywall } from "@still/core/ui";
import type { AnalyticsEventProps } from "@still/core/analytics";
import type { OfferState } from "@still/core/ui/v3/pro-access-verdict";
import { FEATURE_REGISTRY, type FeatureId } from "@still/shared-types";
import type { PurchaseViewProps } from "@still/core/ui/v3/purchase-presentation";
import PlanPicker from "@still/core/ui/v3/PlanPicker.svelte";
import { createTrialDismissal } from "@still/core/ui/v3/trial-dismissal";
import { browserOfferExperiment, manageBrowserSubscription, prepareBrowserTrial, startBrowserTrial } from "./trial-start.js";
import type { PriceStepPort, ProInterestReporter, SignInPriceStep, UiController } from "@still/core/ui";
import type { RestoreStatusCardProps } from "@still/core/ui/v3/extension-settings-presentation";
import { browserProOwnership, proAccessVerdict } from "@still/core/ui/v3/pro-access-verdict";
import {
  createBrowserPro,
  INITIAL_BROWSER_PRO_STATE,
  type BrowserProController,
  type BrowserProDeps,
  type BrowserProState,
} from "./browser-pro.js";
import { browserOfferState, browserOfferVerdict, type BrowserOfferActions, type BrowserOfferVerdict } from "./browser-offer-verdict.js";
import { fetchWebPlanPrices, stillProPriceAmount, stillProPriceLine, type WebPlanPrices, type WebPlanTerm } from "./still-pro-price.js";

// The Chrome and Firefox Settings page's browser Pro flow (#625), created once per options page
// inside the lazily loaded paid Settings chunk (OptionsApp.svelte), so a rebuilt Still Pro card
// never throws it away. It derives the card's props and the sign-in panel's price step (#613 D)
// from one pure function (browser-offer-verdict.ts) and hands the panel the step through the
// controller's price-step port. The card only renders. Like browser-pro.ts, this module shares
// nothing with the free-period Restore wrapper (browser-settings-restore), and it is the only
// production reader of the web price (still-pro-price.ts), which never reaches an Apple bundle.

type BrowserPurchase = Extract<PurchaseViewProps, { host: "browser" }>;
type Plans = NonNullable<SignInPriceStep["plans"]>;
type Trigger = Exclude<AnalyticsEventProps<"paywall_viewed">["trigger"], "settings_card">;

export interface BrowserAccessSource {
  /** OptionsApp's committedPopupBinding. current() reads the state now (it works even after the
   * binding stopped). */
  current(): { readonly access: Parameters<typeof browserOfferState>[0] };
  /** Calls the listener on each change. A stopped binding returns a no-op and never calls it, so
   * the page seeds from current() first. */
  subscribe(listener: (state: { readonly access: Parameters<typeof browserOfferState>[0] }) => void): () => void;
}

export type BrowserProPageController = BrowserProController &
  Pick<UiController, "priceStep" | "priceStepFor" | "priceStepPort" | "closePriceStep" | "onTrialVerified">;

export interface BrowserProPageOptions {
  readonly controller: BrowserProPageController;
  readonly access: BrowserAccessSource;
  readonly proInterest?: ProInterestReporter;
  /** The flow's ports. Absent when the build has no sign-in spine: no flow, no price-step port,
   * an informational card. */
  readonly flow?: Omit<BrowserProDeps, "controller">;
}

export interface BrowserProPage {
  /** Starts the page's flow, price step, port and effects on the first call; later calls do
   * nothing. The card calls it during its component setup. */
  attach(): void;
  /** Reactive. Before the first attach() it is computed as if the page had no flow. */
  readonly verdict: BrowserOfferVerdict;
  readonly modern: boolean;
  readonly purchase: BrowserPurchase | undefined;
  readonly managementFailed: boolean;
  openPlans(trigger?: Trigger, feature?: FeatureId): void;
  reportPlans(visible: boolean): void;
  readonly offerState: ReturnType<typeof browserOfferState>;
  /** Reactive: the Restore status card under the Still Pro card (the flow's `restore`). */
  readonly restore: RestoreStatusCardProps | undefined;
  /** Reactive: the sign-in panel shows the price step. */
  readonly priceStepShown: boolean;
  /** Reactive: analytics exists and this page has not reported its settings-card impression. */
  readonly measuresOffer: boolean;
  /** An inline offer impression, at most once per page;
   * analytics errors are swallowed (optional measurement). */
  reportOfferViewed(): void;
  /** Stops the effects, unsubscribes, stops the flow and clears the controller's price-step port
   * if it is this page's. Idempotent. */
  stop(): void;
}

export function createBrowserProPage(options: BrowserProPageOptions): BrowserProPage {
  const { controller } = options;
  // Seed first: a stopped binding's subscribe never calls its listener.
  let access = $state.raw(options.access.current().access);
  const unsubscribe = options.access.subscribe((state) => {
    access = state.access;
  });
  let flowState = $state.raw<BrowserProState>(INITIAL_BROWSER_PRO_STATE);
  let observedUserId = $state<string | null | undefined>(undefined);
  let attached = $state(false);
  let offerReported = $state(false);
  let flow: ReturnType<typeof createBrowserPro> | undefined;
  let port: PriceStepPort | undefined;
  let stopEffects: (() => void) | undefined;
  let stopped = false;

  // The commitment of the binding, never the offer or checkout, decides access (ADR 0003).
  const ownership = $derived(browserProOwnership(proAccessVerdict(access)));
  const modern = typeof options.flow?.checkout.createPlanCheckout === "function";
  let route = $state<Trigger | "unattributed" | null>(null);
  let lockedFeature: FeatureId | undefined;
  let visible = $state(false);
  let visit: { dismiss: () => void; current: () => boolean; converted: () => boolean } | undefined;
  let exposed = false;
  let selected = $state<WebPlanTerm>();
  let prices = $state.raw<WebPlanPrices>();
  let variant = $state<"control" | "lifetime_first">("control");
  let trial = $state<"idle" | "busy" | "failed">("idle");
  let refusedFor = $state<string>();
  let managementFailed = $state(false);
  let dismissal = $state<number>();
  let now = $state(Date.now());
  const hidden = createTrialDismissal({
    read: () => localStorage.getItem("still:trial-ending-dismissed"),
    write: value => localStorage.setItem("still:trial-ending-dismissed", value),
  });
  const offer = $derived.by((): OfferState => {
    const state = browserOfferState(access, controller.userId, observedUserId, now);
    return state.state === "trial_available" && controller.userId === refusedFor
      ? { state: "plans_only", reason: "used" } : state;
  });
  const eligible = $derived(offer.state === "trial_available" || offer.state === "trial_available_signed_out");
  const pending = $derived(flowState.purchase === "opening" || flowState.purchase === "waiting");
  const held = $derived(flowState.restore?.state === "checking" || flowState.restore?.state === "verify");
  const current = $derived(controller.userId === observedUserId && (!controller.userId || flowState.accountChecked));
  const actionable = $derived(current && !pending && !held && trial !== "busy" &&
    (controller.userId !== null || controller.canSignIn) &&
    (proAccessVerdict(access) === "known_missing" || proAccessVerdict(access) === "purchased") &&
    offer.state !== "unknown" && offer.state !== "owned_lifetime");
  const loadCatalog = $derived((route !== null || controller.priceStepFor !== null) &&
    flowState.channel === "ready" && offer.state !== "owned_lifetime" && offer.state !== "unknown");
  const priced = $derived(actionable && loadCatalog && prices !== undefined && flowState.restore?.state !== "failed");

  const track: NonNullable<BrowserProDeps["analytics"]>["track"] = (name, props) => {
    try { options.flow?.analytics?.track(name, props); } catch { /* Optional measurement. */ }
  };
  const placement = $derived(offer.state === "trial_ending" || offer.state === "trial_ended"
    ? offer.state : "settings");
  function tapped(action: AnalyticsEventProps<"offer_tapped">["action"]) {
    const source = route === "locked_switch" ? "locked_control" :
      route === "popup_card" ? "popup" : route === "setup_card" ? "setup" : placement;
    track("offer_tapped", { action, where: "options", placement: source });
  }
  function openPlans(trigger?: Trigger, feature?: FeatureId) {
    if (stopped || !modern || route) return;
    selected = undefined;
    lockedFeature = feature;
    route = trigger ?? "unattributed";
  }
  function closePlans(back = false) {
    const original = visit;
    visit = undefined;
    if (back && original?.current() && !original.converted() && !pending && trial !== "busy")
      original.dismiss();
    route = null;
    prices = undefined;
    visible = false;
    exposed = false;
    selected = undefined;
    variant = "control";
  }
  function reportPlans(shown: boolean) {
    if (stopped || !route) return;
    visible = shown;
    if (!shown || visit || route === "unattributed" || controller.signInOpen) return;
    const row = FEATURE_REGISTRY.find(entry => entry.id === lockedFeature);
    const props = route === "locked_switch"
      ? row?.tier === "pro" ? { trigger: route, where: "options", switch: row.id, site: row.service } as const : null
      : { trigger: route, where: "options" } as const;
    if (!props) return;
    const dismiss = observePaywall(options.flow?.analytics, props);
    if (!dismiss) return;
    const holder = controller.userId, revision = controller.accountRevision;
    const previous = ownership === "owned" ? access.term : null;
    visit = {
      dismiss,
      current: () => !stopped && holder === controller.userId && revision === controller.accountRevision,
      converted: () => flowState.restore?.state === "restored" ||
        (ownership === "owned" && (access.term === "lifetime" || previous !== access.term)),
    };
  }
  function choose(term: WebPlanTerm) {
    if (stopped || !priced || (offer.state === "subscribed" && term !== "lifetime")) return;
    if (selected !== term) track("plan_selected", { term, where: "options" });
    selected = term;
  }
  function buyPlan(term: WebPlanTerm) {
    if (stopped || !priced || !prices || (offer.state === "subscribed" && term !== "lifetime")) return;
    choose(term);
    if (!controller.userId) controller.openSignIn("purchase");
    else flow?.buy(term, prices);
  }

  let preparation: Promise<void> | undefined;
  async function verifyTrial(holder: string) {
    if (stopped || holder !== controller.userId || trial === "busy") return;
    const revision = controller.accountRevision;
    const same = () => !stopped && holder === controller.userId && controller.accountRevision === revision;
    trial = "busy";
    await preparation;
    if (!same()) return;
    const outcome = await startBrowserTrial(holder);
    if (!same()) return;
    if (outcome.status === "failed" && outcome.reason === "already_used") {
      refusedFor = holder;
      openPlans("trial_ended");
    }
    if (outcome.status === "active" || outcome.status === "failed" &&
        (outcome.reason === "already_used" || outcome.reason === "not_eligible")) {
      await controller.recheckAccess?.().catch(() => {});
    }
    if (!same()) return;
    trial = outcome.status === "failed" ? "failed" : "idle";
    if (outcome.status === "active") closePlans();
  }
  function requestTrial() {
    if (stopped || !eligible || !actionable) return;
    tapped("start_trial");
    preparation = prepareBrowserTrial();
    if (controller.userId) void verifyTrial(controller.userId);
    else controller.openSignIn("trial");
  }
  async function manage() {
    const holder = controller.userId;
    if (stopped || !holder || !current ||
        (offer.state !== "subscribed" && offer.state !== "owned_lifetime") || !offer.subscription) return;
    managementFailed = false;
    const revision = controller.accountRevision;
    if (offer.subscription.store === "apple") {
      window.open("https://apps.apple.com/account/subscriptions", "_blank", "noopener,noreferrer");
      track("manage_subscriptions_opened", { reason: "manage", where: "options" });
      return;
    }
    const result = await manageBrowserSubscription(holder);
    if (!stopped && controller.accountRevision === revision && holder === controller.userId)
      managementFailed = result !== "opened";
  }
  const plans = $derived.by((): Plans => ({
    offer, prices, variant, trial,
    onTrial: eligible && actionable ? requestTrial : undefined,
    onPlans: actionable ? () => {
      tapped(offer.state === "subscribed" ? "get_lifetime" : "see_plans");
      openPlans(placement === "settings" ? "upgrade_button" : placement);
    } : undefined,
    onManage: (offer.state === "subscribed" || offer.state === "owned_lifetime") && offer.subscription && current
      ? manage : undefined,
    endingDismissed: offer.state === "trial_ending" && (dismissal === offer.endsAt || hidden.dismissed(offer.endsAt)),
    onDismissEnding: () => {
      if (offer.state !== "trial_ending") return;
      tapped("not_now");
      hidden.dismiss(offer.endsAt);
      dismissal = offer.endsAt;
    },
    onSelect: choose,
    onBuyPlan: priced ? buyPlan : undefined,
  }));

  function purchase(): BrowserPurchase | undefined {
    if (!route) return;
    const restore = flowState.restore;
    return {
      host: "browser", controls: [], plans,
      access: { verified: true, state: ownership === "owned" ? "purchased" :
        ownership === "hidden" ? "protected" : ownership },
      channel: flowState.channel === "ready" ? "ready" : "unavailable",
      checkout: { verified: flowState.channel === "ready" },
      restorePort: { verified: true, onRequest: actions.restore },
      onSignIn: purpose => {
        if (purpose === "restore") actions.restore();
        else if (priced) controller.openSignIn("purchase");
      },
      purchase: { state: pending ? "pending" : flowState.purchase === "failed" ? "failed" : "idle" },
      restore: restore && restore.state !== "permission" && restore.state !== "restored"
        ? { ...restore, verified: true, conclusive: restore.state === "nothing" } : undefined,
      onPlansVisibility: controller.signInOpen || controller.priceStep ? undefined : reportPlans,
      onBack: () => closePlans(true),
    };
  }

  const actions: BrowserOfferActions = Object.freeze({
    buy: () => {
      options.proInterest?.upgradeTapped();
      flow?.buy();
    },
    restore: () => flow?.restore(),
    retry: () => flow?.retry(),
    // Get Still Pro, signed out: the purchase sign-in (ISS-0123), not the settings-sync one.
    signIn: () => {
      options.proInterest?.upgradeTapped();
      controller.openSignIn("purchase");
    },
  });
  const verdict = $derived(
    browserOfferVerdict(
      {
        ownership,
        flow: attached && flow ? flowState : undefined,
        userId: controller.userId,
        canSignIn: controller.canSignIn,
        observedUserId,
        priceLine: modern ? undefined : stillProPriceLine(),
      },
      actions,
    ),
  );

  function attach(): void {
    if (attached || stopped) return;
    attached = true;
    if (options.flow) {
      const started = createBrowserPro({ ...options.flow, controller }, (next) => {
        flowState = next;
      });
      flow = started;
      if (modern) controller.onTrialVerified = verifyTrial;
      const price = modern ? undefined : stillProPriceAmount();
      const step: SignInPriceStep = {
        ...(price ? { price } : {}),
        picker: modern ? PlanPicker : undefined,
        get plans() {
          return modern ? { ...plans, initialTerm: selected } : undefined;
        },
        get status() {
          if (modern && verdict.priceStep === "ready" && !priced) return "checking";
          return verdict.priceStep === "closed" ? "checking" : verdict.priceStep;
        },
        // Synchronous: Firefox asks for its purchase permission only inside the click, and the
        // checkout tab needs the user action. All of buy()'s guards still apply.
        buy: () => modern ? buyPlan(selected ?? "lifetime") : started.buy(),
      };
      port = {
        get current() {
          return verdict.priceStep === "closed" ? null : step;
        },
      };
      controller.priceStepPort = port;
    }
    // Page-lived effects: attach() runs during the card's setup, where a plain $effect would
    // belong to the card and stop at its first remount.
    stopEffects = $effect.root(() => {
      if (modern) {
        $effect(() => {
          // Preserve an explicit plan only across the signed-out purchase continuation.
          const id = controller.userId;
          const revision = controller.accountRevision;
          return () => {
            if (id !== null || revision === controller.accountRevision) selected = undefined;
            if (!controller.userId || id !== null) trial = "idle";
            variant = "control";
            exposed = false;
            refusedFor = undefined;
            managementFailed = false;
          };
        });
        $effect(() => {
          const state = offer;
          if (state.state !== "trial_ending" && state.state !== "trial_active") return;
          const next = state.endsAt - (state.daysLeft - 1) * 86_400_000;
          const timer = setTimeout(() => { now = Date.now(); }, Math.max(1, next - Date.now()));
          return () => clearTimeout(timer);
        });
        $effect(() => {
          if (!loadCatalog) return;
          let live = true;
          void fetchWebPlanPrices().then(result => { if (live) prices = result ?? undefined; })
            .catch(() => { if (live) prices = undefined; });
          return () => { live = false; };
        });
        $effect(() => {
          if (!route || !visible || !visit?.current() || !eligible || !priced || controller.signInOpen || controller.priceStep ||
              flowState.restore?.state === "failed" || exposed) return;
          let live = true;
          const account = controller.userId;
          const revision = controller.accountRevision;
          const original = visit;
          const same = () => live && visit === original && original.current() &&
            account === controller.userId && revision === controller.accountRevision;
          void browserOfferExperiment("E2").then(async assignment => {
            if (!same()) return;
            variant = assignment.variant === "lifetime_first" ? "lifetime_first" : "control";
            await tick();
            if (!same() || !visible || !priced || !eligible || exposed) return;
            exposed = true;
            await assignment.exposed();
          });
          return () => { live = false; };
        });
      }
      // Observe: the flow re-checks on sign-in, sign-out and ownership changes; it records the
      // account it has seen in the same effect, so the step never opens "ready" on the previous
      // account's answers (#613 D).
      $effect(() => {
        const userId = controller.userId;
        flow?.observe({ userId, signInOpen: controller.signInOpen, ownership,
          term: ownership === "none" && offer.state === "plan_ended" ? null : access.term });
        observedUserId = userId;
      });
      // Close: a step on show closes when the card would not offer Get Still Pro, and stays closed.
      $effect(() => {
        if (controller.priceStepFor !== null && verdict.priceStep === "closed") controller.closePriceStep();
      });
    });
  }

  return {
    attach, modern, openPlans, reportPlans,
    get purchase() { return purchase(); },
    get managementFailed() { return managementFailed; },
    get verdict() {
      if (!modern || !verdict.card) return verdict;
      const card = { ...verdict.card, plans: { ...plans, card: TrialStatusCard }, offer: undefined, onBuy: undefined, onSignIn: undefined };
      return { ...verdict, card, sellable: actionable && card.state !== "failed" &&
        card.channel !== "offline" && card.ownership !== "checking" };
    },
    get offerState() {
      return offer;
    },
    get restore() {
      return flowState.restore;
    },
    get priceStepShown() {
      return controller.priceStep !== null;
    },
    get measuresOffer() {
      return Boolean(options.flow?.analytics) && !offerReported;
    },
    reportOfferViewed() {
      if (offerReported || !options.flow?.analytics) return;
      offerReported = true;
      track("offer_shown", { placement, where: "options", offer: eligible ? "trial" :
        offer.state === "subscribed" ? "lifetime" : "plans" });
    },
    stop() {
      if (stopped) return;
      stopped = true;
      visit = undefined;
      stopEffects?.();
      stopEffects = undefined;
      unsubscribe();
      flow?.stop();
      if (controller.onTrialVerified === verifyTrial) controller.onTrialVerified = undefined;
      if (port && controller.priceStepPort === port) controller.priceStepPort = undefined;
    },
  };
}
