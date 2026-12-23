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
import { stillProPriceAmount, stillProPriceLine } from "./still-pro-price.js";

// The Chrome and Firefox Settings page's browser Pro flow (#625), created once per options page
// inside the lazily loaded paid Settings chunk (OptionsApp.svelte), so a rebuilt Still Pro card
// never throws it away. It derives the card's props and the sign-in panel's price step (#613 D)
// from one pure function (browser-offer-verdict.ts) and hands the panel the step through the
// controller's price-step port. The card only renders. Like browser-pro.ts, this module shares
// nothing with the free-period Restore wrapper (browser-settings-restore), and it is the only
// production reader of the web price (still-pro-price.ts), which never reaches an Apple bundle.

export interface BrowserAccessSource {
  /** OptionsApp's committedPopupBinding. current() reads the state now (it works even after the
   * binding stopped). */
  current(): { readonly access: Parameters<typeof browserOfferState>[0] };
  /** Calls the listener on each change. A stopped binding returns a no-op and never calls it, so
   * the page seeds from current() first. */
  subscribe(listener: (state: { readonly access: Parameters<typeof browserOfferState>[0] }) => void): () => void;
}

export type BrowserProPageController = BrowserProController &
  Pick<UiController, "priceStep" | "priceStepFor" | "priceStepPort" | "closePriceStep">;

export interface BrowserProPageOptions {
  readonly controller: BrowserProPageController;
  readonly access: BrowserAccessSource;
  readonly proInterest?: ProInterestReporter;
  /** The flow's ports. Absent when the build has no sign-in spine: no flow, no price-step port,
   * an informational card. */
  readonly flow?: Omit<BrowserProDeps, "controller">;
}

export interface BrowserProPage {
  /** Starts the page's flow, price step, port and two effects on the first call; later calls do
   * nothing. The card calls it during its component setup. */
  attach(): void;
  /** Reactive. Before the first attach() it is computed as if the page had no flow. */
  readonly verdict: BrowserOfferVerdict;
  readonly offerState: ReturnType<typeof browserOfferState>;
  /** Reactive: the Restore status card under the Still Pro card (the flow's `restore`). */
  readonly restore: RestoreStatusCardProps | undefined;
  /** Reactive: the sign-in panel shows the price step. */
  readonly priceStepShown: boolean;
  /** Reactive: analytics exists and this page has not reported its settings-card impression. */
  readonly measuresOffer: boolean;
  /** paywall_viewed { trigger: "settings_card", where: "options" }, at most once per page;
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

  // The committed access observation is the only authority for what the card shows (ADR 0003).
  const ownership = $derived(browserProOwnership(proAccessVerdict(access)));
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
        priceLine: stillProPriceLine(),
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
      const price = stillProPriceAmount();
      const step: SignInPriceStep = {
        ...(price ? { price } : {}),
        get status() {
          return verdict.priceStep === "closed" ? "checking" : verdict.priceStep;
        },
        // Synchronous: Firefox asks for its purchase permission only inside the click, and the
        // checkout tab needs the user action. All of buy()'s guards still apply.
        buy: () => started.buy(),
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
      // Observe: the flow re-checks on sign-in, sign-out and ownership changes; it records the
      // account it has seen in the same effect, so the step never opens "ready" on the previous
      // account's answers (#613 D).
      $effect(() => {
        const userId = controller.userId;
        flow?.observe({ userId, signInOpen: controller.signInOpen, ownership });
        observedUserId = userId;
      });
      // Close: a step on show closes when the card would not offer Get Still Pro, and stays closed.
      $effect(() => {
        if (controller.priceStepFor !== null && verdict.priceStep === "closed") controller.closePriceStep();
      });
    });
  }

  return {
    attach,
    get verdict() {
      return verdict;
    },
    get offerState() {
      return browserOfferState(access, controller.userId, observedUserId, Date.now());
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
      try {
        options.flow.analytics.track("paywall_viewed", { trigger: "settings_card", where: "options" });
      } catch {
        /* Optional measurement. */
      }
    },
    stop() {
      if (stopped) return;
      stopped = true;
      stopEffects?.();
      stopEffects = undefined;
      unsubscribe();
      flow?.stop();
      if (port && controller.priceStepPort === port) controller.priceStepPort = undefined;
    },
  };
}
