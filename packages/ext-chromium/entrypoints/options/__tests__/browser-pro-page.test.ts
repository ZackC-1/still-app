import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/svelte";
import { flushSync } from "svelte";
import {
  DEFAULT_SETTINGS,
  FEATURE_REGISTRY,
  type AccessState,
  type BenefitAccessSnapshot,
} from "@still/shared-types";
import { proInterestReporter } from "@still/core/ui";
import { ACCESS_BENEFITS, initialAccessSnapshot } from "@still/core/entitlement";
import { UiController, type AccessRecheck, type UiAnalytics } from "../../../../core/src/ui/controller.svelte.js";
import { SettingsCache } from "../../../../core/src/storage/cache.js";
import { InMemoryStorageAdapter } from "../../../../core/src/storage/adapter.js";
import { codeAuth } from "../../../../core/src/ui/__tests__/support/controller-fixtures.js";
import { fixture as settingsFixture } from "../../../../core/src/ui/v3/ExtensionSettings.test-fixtures.js";
import { stillManifest } from "../../../wxt.config.js";
import {
  createBrowserProPage,
  type BrowserProPage,
  type BrowserProPageOptions,
} from "../../../lib/browser-pro-page.svelte.js";
import type { CheckoutPendingLike } from "../../../lib/browser-pro.js";
import * as cardModule from "../InformationalProSettings.svelte";

// The card's module script exports bindBrowserProPage; the generic *.svelte module type only knows
// the default export.
const { default: InformationalProSettings, bindBrowserProPage } = cardModule as unknown as {
  default: typeof cardModule.default;
  bindBrowserProPage: (page: BrowserProPage | undefined) => void;
};

vi.mock("@still/shared-types", async (original) => ({
  ...(await original<typeof import("@still/shared-types")>()),
  PAID_TIER_ENABLED: true,
}));

// #625: the Chrome and Firefox Settings page's browser Pro flow is created once per options page
// and outlives every Still Pro card mount. A rebuilt card neither restarts the flow nor disturbs
// the sign-in panel's price step.

afterEach(() => {
  cleanup();
  // The card's module-level binding outlives each test.
  bindBrowserProPage(undefined);
  vi.unstubAllGlobals();
});

const settle = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
  flushSync();
};

function access(state: AccessState): BenefitAccessSnapshot {
  const value = initialAccessSnapshot({ paidMode: true, supported: new Set(ACCESS_BENEFITS) });
  const states = { ...value.states };
  for (const row of FEATURE_REGISTRY) if (row.tier === "pro") states[row.id] = state;
  return { ...value, states };
}

/** The page's committed binding, as OptionsApp passes it. */
function accessSource(initial: BenefitAccessSnapshot) {
  let current = initial;
  const listeners = new Set<(state: { access: BenefitAccessSnapshot }) => void>();
  return {
    current: () => ({ access: current }),
    subscribe: vi.fn((listener: (state: { access: BenefitAccessSnapshot }) => void) => {
      listeners.add(listener);
      listener({ access: current });
      return () => {
        listeners.delete(listener);
      };
    }),
    set(next: BenefitAccessSnapshot) {
      current = next;
      for (const listener of [...listeners]) listener({ access: next });
    },
    listeners,
  };
}

function eventTarget() {
  const listeners = new Set<() => void>();
  return {
    visibilityState: "visible" as DocumentVisibilityState,
    addEventListener: vi.fn((_type: string, listener: () => void) => {
      listeners.add(listener);
    }),
    removeEventListener: vi.fn((_type: string, listener: () => void) => {
      listeners.delete(listener);
    }),
    listeners,
  };
}

/** A real controller (as price-step.test.ts builds it), a fake access source and fake flow ports
 * (as browser-pro.test.ts uses). */
function setup(options: { flow?: boolean; modern?: boolean } = {}) {
  const initial = { ...DEFAULT_SETTINGS, updatedAt: 1 };
  const cache = new SettingsCache(new InMemoryStorageAdapter(initial), { initial, now: () => Date.now() });
  const analytics: UiAnalytics = { track: vi.fn(), identify: () => {}, reset: () => {} };
  const controller = new UiController({
    cache,
    host: { canPurchase: false, emailConsent: "disclosure" },
    auth: codeAuth(),
    analytics,
  });
  const known = access("locked");
  const recheckAccess = vi.fn(async (): Promise<AccessRecheck> => ({ access: known, outcome: "not-entitled" }));
  controller.recheckAccess = recheckAccess;
  const source = accessSource(known);
  const page = eventTarget();
  const focus = eventTarget();
  const network = eventTarget();
  const record = { value: null as CheckoutPendingLike | null };
  const available = vi.fn(async () => true);
  const flow: NonNullable<BrowserProPageOptions["flow"]> = {
    analytics,
    checkout: {
      createCheckout: vi.fn(async () => ({ kind: "checkout-url" as const, url: "https://checkout.invalid/x" })),
      ...(options.modern ? { createPlanCheckout: vi.fn(async () => ({ kind: "checkout-url" as const, url: "https://checkout.invalid/x" })) } : {}),
      openCheckoutTab: vi.fn(async () => 7),
    },
    available,
    pending: { read: vi.fn(async () => record.value), write: vi.fn(async (value) => { record.value = value; }) },
    tabs: { focus: vi.fn(async () => false), remember: vi.fn(async () => {}), close: vi.fn(async () => {}) },
    page: page as unknown as Document,
    focus: focus as unknown as Window,
    network: network as unknown as Window,
    online: () => true,
    now: () => 1_000_000,
  };
  const browserPage = createBrowserProPage({
    controller,
    access: source,
    proInterest: proInterestReporter(analytics, "options"),
    ...(options.flow === false ? {} : { flow }),
  });
  return { controller, analytics, recheckAccess, available, source, page, focus, network, browserPage };
}

/** The site access warning the card also draws needs the browser's permissions. */
function installBrowser() {
  vi.stubGlobal("chrome", {
    permissions: {
      contains: vi.fn(async () => true),
      request: vi.fn(async () => true),
      onAdded: { addListener: () => {}, removeListener: () => {} },
      onRemoved: { addListener: () => {}, removeListener: () => {} },
    },
    runtime: { getManifest: () => stillManifest("chrome") },
  });
}

async function mountCard() {
  const { props } = await settingsFixture("locked");
  return render(InformationalProSettings, { props });
}

/** Signs u1 in and lets the flow observe it and learn that Buy may be offered. */
async function signedInReady(t: ReturnType<typeof setup>) {
  t.controller.userId = "u1";
  await settle();
  await waitFor(() => expect(t.browserPage.verdict.priceStep).toBe("ready"));
}

describe("the page-lived browser Pro flow", () => {
  it("creating the page starts nothing: no flow, no port and no available or recheckAccess call before the first attach(); attach() starts them once and a second attach() changes nothing", async () => {
    const t = setup();
    await settle();
    expect(t.controller.priceStepPort).toBeUndefined();
    expect(t.available).not.toHaveBeenCalled();
    expect(t.recheckAccess).not.toHaveBeenCalled();
    expect(t.page.addEventListener).not.toHaveBeenCalled();
    t.browserPage.attach();
    await settle();
    const port = t.controller.priceStepPort;
    expect(port).toBeDefined();
    expect(t.available).toHaveBeenCalledTimes(1);
    const rechecks = t.recheckAccess.mock.calls.length;
    t.browserPage.attach();
    await settle();
    expect(t.controller.priceStepPort).toBe(port);
    expect(t.available).toHaveBeenCalledTimes(1);
    expect(t.recheckAccess).toHaveBeenCalledTimes(rechecks);
    t.browserPage.stop();
  });

  it("one port per page; a card mounted, unmounted and mounted again leaves the step, its status and the flow untouched", async () => {
    installBrowser();
    const t = setup();
    bindBrowserProPage(t.browserPage);
    const first = await mountCard();
    await signedInReady(t);
    t.controller.priceStepFor = "u1";
    const step = t.controller.priceStep;
    expect(step).not.toBeNull();
    expect(step!.status).toBe("ready");
    const port = t.controller.priceStepPort;
    const asked = t.available.mock.calls.length;
    const rechecks = t.recheckAccess.mock.calls.length;
    first.unmount();
    await settle();
    expect(t.controller.priceStep).toBe(step);
    await mountCard();
    await settle();
    expect(t.controller.priceStepPort).toBe(port);
    expect(t.controller.priceStep).toBe(step);
    expect(step!.status).toBe("ready");
    expect(t.available).toHaveBeenCalledTimes(asked);
    expect(t.recheckAccess).toHaveBeenCalledTimes(rechecks);
    t.browserPage.stop();
  });

  it("a verdict that turns closed while the step shows closes it, and it stays closed when the verdict is ready again", async () => {
    const t = setup();
    t.browserPage.attach();
    await signedInReady(t);
    t.controller.priceStepFor = "u1";
    expect(t.controller.priceStep).not.toBeNull();
    // Still Pro owned: the card would not offer Get Still Pro.
    t.source.set(access("purchased"));
    await settle();
    expect(t.browserPage.verdict.priceStep).toBe("closed");
    expect(t.controller.priceStepFor).toBeNull();
    expect(t.controller.priceStep).toBeNull();
    t.source.set(access("locked"));
    await settle();
    await waitFor(() => expect(t.browserPage.verdict.priceStep).toBe("ready"));
    expect(t.controller.priceStep).toBeNull();
    t.browserPage.stop();
  });

  it("without a sign-in spine there is no flow and no port, and the card is informational", async () => {
    installBrowser();
    const t = setup({ flow: false });
    bindBrowserProPage(t.browserPage);
    await mountCard();
    await settle();
    t.controller.userId = "u1";
    await settle();
    expect(t.controller.priceStepPort).toBeUndefined();
    expect(t.available).not.toHaveBeenCalled();
    expect(t.recheckAccess).not.toHaveBeenCalled();
    expect(t.browserPage.verdict.priceStep).toBe("closed");
    expect(t.browserPage.verdict.card).toMatchObject({ ownership: "none", channel: "unverified" });
    expect(t.browserPage.verdict.card!.onBuy).toBeUndefined();
    expect(t.browserPage.verdict.card!.onRestore).toBeUndefined();
    expect(t.browserPage.measuresOffer).toBe(false);
    const card = screen.getByRole("region", { name: "Still Pro" });
    expect(within(card).queryByRole("button", { name: "Get Still Pro" })).toBeNull();
    t.browserPage.stop();
  });

  it("the settings-card impression is reported once per page across card remounts", async () => {
    installBrowser();
    const observers: { callback: IntersectionObserverCallback; target?: Element }[] = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        record: { callback: IntersectionObserverCallback; target?: Element };
        constructor(callback: IntersectionObserverCallback) {
          this.record = { callback };
          observers.push(this.record);
        }
        observe(target: Element) {
          this.record.target = target;
        }
        disconnect() {}
      },
    );
    const t = setup();
    bindBrowserProPage(t.browserPage);
    const impressions = () =>
      (t.analytics.track as ReturnType<typeof vi.fn>).mock.calls.filter(([name]) => name === "offer_shown");
    const intersect = () => {
      const observer = observers.filter((item) => item.target).at(-1)!;
      observer.callback([{ target: observer.target, isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    };
    const first = await mountCard();
    await signedInReady(t);
    await waitFor(() => expect(observers.some((item) => item.target)).toBe(true));
    intersect();
    await settle();
    expect(impressions()).toEqual([["offer_shown", { placement: "settings", offer: "plans", where: "options" }]]);
    expect(t.browserPage.measuresOffer).toBe(false);
    first.unmount();
    observers.length = 0;
    await mountCard();
    await settle();
    // The page has reported its impression: the rebuilt card does not watch again.
    expect(observers.some((item) => item.target)).toBe(false);
    t.browserPage.reportOfferViewed();
    expect(impressions()).toHaveLength(1);
    t.browserPage.stop();
  });

  it.each(["setup_card", "popup_card", "trial_ending", "trial_ended", "upgrade_button", "locked_switch"] as const)(
    "pairs only the visible %s visit with a single explicit Back", trigger => {
      const t = setup({ modern: true });
      const page = t.browserPage;
      page.openPlans(trigger, "youtube.related");
      page.reportPlans(false);
      page.purchase?.onBack?.();
      expect(t.analytics.track).not.toHaveBeenCalled();
      page.openPlans(trigger, "youtube.related");
      const back = page.purchase!.onBack!;
      page.reportPlans(true);
      page.reportPlans(false);
      page.reportPlans(true);
      back();
      back();
      const props = { trigger, where: "options", ...(trigger === "locked_switch" ? { switch: "youtube.related", site: "youtube" } : {}) };
      expect(vi.mocked(t.analytics.track).mock.calls).toEqual([["paywall_viewed", props], ["paywall_dismissed", props]]);
      page.stop();
    },
  );

  it("does not invent visits or dismissals for missing sources, changed accounts or a converted plan", () => {
    const t = setup({ modern: true });
    const page = t.browserPage;
    page.openPlans();
    page.reportPlans(true);
    page.purchase?.onBack?.();
    page.openPlans("locked_switch");
    page.reportPlans(true);
    page.purchase?.onBack?.();
    expect(t.analytics.track).not.toHaveBeenCalled();
    page.openPlans("setup_card");
    page.reportPlans(true);
    t.controller.userId = "another";
    page.purchase?.onBack?.();
    t.controller.userId = null;
    page.openPlans("popup_card");
    page.reportPlans(true);
    t.source.set({ ...access("purchased"), term: "lifetime", endsAt: null });
    page.purchase?.onBack?.();
    expect(vi.mocked(t.analytics.track).mock.calls.map(([name]) => name)).toEqual(["paywall_viewed", "paywall_viewed"]);
    page.stop();
  });

  it("measures the signed-out and signed-in card taps, but not the price-step continuation", async () => {
    const t = setup();
    t.browserPage.attach();
    await waitFor(() => expect(t.browserPage.verdict.sellable).toBe(true));
    t.browserPage.verdict.card?.onSignIn?.();
    expect(t.controller.signInOpen).toBe(true);
    await signedInReady(t);
    t.controller.priceStepPort?.current?.buy();
    await settle();
    expect(vi.mocked(t.analytics.track).mock.calls.filter(([name]) => name === "paywall_viewed"))
      .toEqual([["paywall_viewed", { trigger: "upgrade_button", where: "options" }]]);
    t.browserPage.stop();

    const signedIn = setup();
    signedIn.browserPage.attach();
    await signedInReady(signedIn);
    signedIn.browserPage.verdict.card?.onBuy?.();
    expect(vi.mocked(signedIn.analytics.track).mock.calls.filter(([name]) => name === "paywall_viewed"))
      .toEqual([["paywall_viewed", { trigger: "upgrade_button", where: "options" }]]);
    signedIn.browserPage.stop();
  });

  it("stop clears the port, stops the flow and removes its listeners", async () => {
    const t = setup();
    t.browserPage.attach();
    await signedInReady(t);
    expect(t.controller.priceStepPort).toBeDefined();
    expect(t.page.listeners.size).toBeGreaterThan(0);
    expect(t.source.listeners.size).toBe(1);
    t.browserPage.stop();
    await settle();
    expect(t.controller.priceStepPort).toBeUndefined();
    expect(t.source.listeners.size).toBe(0);
    expect(t.page.listeners.size).toBe(0);
    expect(t.focus.listeners.size).toBe(0);
    expect(t.network.listeners.size).toBe(0);
    // The effects are gone: a sign-out no longer reaches the stopped flow.
    const rechecks = t.recheckAccess.mock.calls.length;
    t.controller.userId = "u2";
    await settle();
    expect(t.recheckAccess).toHaveBeenCalledTimes(rechecks);
    t.browserPage.stop();
  });
});
