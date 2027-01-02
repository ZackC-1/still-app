import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { unmount } from "svelte";
import { FEATURE_REGISTRY, type AccessState, type BenefitAccessSnapshot } from "@still/shared-types";
import { initialAccessSnapshot, ACCESS_BENEFITS } from "@still/core/entitlement";
import { CONSENT_KEY, USAGE_PERMISSION_VERSION, type AnalyticsPermission } from "@still/core/analytics";
import { browser, flush } from "../../../../core/src/ui/__tests__/committed-popup-host.fixtures.js";

// The paid-tier browser Still Pro card over the actual options page, controller, App and
// ExtensionSettings. Only the background is synthetic: it answers the session messages and the
// access observation the way the real worker does (a reconcile changes what the next observation
// reads; a "none" answer changes nothing in storage).
vi.mock("@still/shared-types", async original => ({
  ...(await original<typeof import("@still/shared-types")>()),
  PAID_TIER_ENABLED: true,
}));
vi.mock("wxt/browser", () => ({ get browser() { return globalThis.chrome; } }));
// Keep the previous single-product host fixtures on the checkout port they exercise.
// The current host tests use the full plan port and the same session, controls and app.
const capability = vi.hoisted(() => ({ plans: false }));
vi.mock("../../../lib/purchase-wiring.js", async original => {
  const real = await original<typeof import("../../../lib/purchase-wiring.js")>();
  return { ...real, extensionPurchaseDeps() {
    const deps = real.extensionPurchaseDeps();
    if (deps && !capability.plans) delete deps.checkout.createPlanCheckout;
    return deps;
  } };
});
vi.mock("../../../lib/still-pro-price.js", async original => {
  const actual = await original<typeof import("../../../lib/still-pro-price.js")>();
  const prices = { monthly: "$0.99", yearly: "$5.99", lifetime: "$9.99" };
  return {
    ...actual,
    fetchWebPlanPrices: async () => prices,
    fetchWebPlanQuote: async () => ({ prices, amounts: { monthly: 99, yearly: 599, lifetime: 999 } }),
  };
});
const mounted = vi.hoisted(() => ({ instances: [] as Record<string, unknown>[] }));
vi.mock("svelte", async original => {
  const real = await original<typeof import("svelte")>();
  return { ...real, mount: (component: Parameters<typeof real.mount>[0], options: Parameters<typeof real.mount>[1]) => {
    const instance = real.mount(component, options);
    mounted.instances.push(instance);
    return instance;
  } };
});
import OptionsApp from "../OptionsApp.svelte";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const PERMISSION_ORIGIN = "33333333-3333-4333-8333-333333333333";
const CHECKOUT_URL = "https://checkout.fixture.invalid/session";

beforeAll(async () => {
  await import("@still/core/ui/v3/ExtensionSettings.svelte");
  await import("../InformationalProSettings.svelte");
});
afterEach(async () => {
  for (const instance of mounted.instances.splice(0)) await unmount(instance);
  cleanup();
  document.body.innerHTML = "";
  vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); localStorage.clear();
  delete (navigator as { onLine?: boolean }).onLine;
});

function access(state: AccessState): BenefitAccessSnapshot {
  const value = initialAccessSnapshot({ paidMode: true, supported: new Set(ACCESS_BENEFITS) });
  return { ...value, offer: { trial: "never", subscription: null, apple_backup_trial_enabled: false }, states: Object.fromEntries(Object.entries(value.states).map(([id, prior]) => [id, FEATURE_REGISTRY.some(row => row.id === id && row.tier === "pro") ? state : prior])) as BenefitAccessSnapshot["states"] };
}

/** The browser's network signal, as navigator.onLine and the window's online/offline events. */
function network(online: boolean) {
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => online });
  window.dispatchEvent(new Event(online ? "online" : "offline"));
}

function visibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

interface Fixture {
  plans?: boolean;
  trial?: "active" | "used" | "expired";
  term?: "subscription" | "lifetime";
  store?: "apple" | "web";
  autoRenew?: boolean;
  billingRetry?: boolean;
  manage?: () => "unavailable" | "opened";
  signedIn?: boolean;
  /** What the page observes before any re-check (the lost "known none" after a worker restart). */
  before?: AccessState;
  /** What the observation reads after each reconcile. */
  after?: AccessState;
  outcome?: "entitled" | "not-entitled" | "unknown";
  available?: boolean;
  checkout?: Record<string, unknown>;
  paidOperation?: string;
}

async function host(options: Fixture = {}) {
  capability.plans = options.plans ?? false;
  const f = await browser();
  await chrome.storage.local.set({
    [CONSENT_KEY]: {
      schemaVersion: 1,
      state: "granted",
      origin: PERMISSION_ORIGIN,
      version: USAGE_PERMISSION_VERSION,
      generation: 1,
      provider: { anonymousId: "44444444-4444-4444-8444-444444444444", deviceId: "55555555-5555-4555-8555-555555555555" },
      purposes: { usage: true, email: true, ai: true },
    } satisfies AnalyticsPermission,
  });
  const future = Date.now() + 3 * 86_400_000;
  let started = false;
  function observed(state: AccessState): BenefitAccessSnapshot {
    if (options.term === "subscription" && state === "locked") return {
      ...access(state), term: "subscription", endsAt: Date.now() - 1_000,
      offer: { trial: "used", apple_backup_trial_enabled: false, subscription: null },
    };
    if (options.term && state === "purchased") return {
      ...access(state), accountHoldsPro: true, accountHoldsProFor: ACCOUNT, term: options.term,
      endsAt: options.term === "subscription" ? future : null,
      offer: { trial: "used", apple_backup_trial_enabled: false,
        subscription: { store: options.store ?? "web", term: "yearly", expires_at: future,
          auto_renew: options.autoRenew ?? true, billing_retry: options.billingRetry ?? false } },
    };
    if (started || options.trial === "expired") return {
      ...access(started ? "purchased" : "locked"), term: "trial", endsAt: started ? future : Date.now() - 1_000,
      offer: { trial: started ? "running" : "used", apple_backup_trial_enabled: false, subscription: null },
    };
    return access(state);
  }
  let snapshot = observed(options.before ?? "verification_required");
  let after = options.after ?? "locked";
  let outcome = options.outcome ?? "not-entitled";
  let available = options.available ?? true;
  let checkout = options.checkout ?? { kind: "checkout-url", url: CHECKOUT_URL };
  let accountId: string | null = options.signedIn === false ? null : ACCOUNT;
  let pending: Record<string, unknown> | null = null;
  let measured = false;
  // The persisted code entry, as the background keeps it across page loads (AE2).
  let pendingOtp: Record<string, unknown> | null = null;
  let lapses = 0;
  // While held, the sales check does not answer (Still is still checking whether sales are open).
  let availableHold: Promise<void> | null = null;
  let reconcileHold: Promise<void> | null = null;
  const messages: Record<string, unknown>[] = [];
  const original = chrome.runtime.sendMessage.bind(chrome.runtime);
  const sendMessage = vi.fn(async (message: Record<string, unknown>) => {
    messages.push(message);
    if (message.kind === "still:pro-offer") {
      if (message.action === "assign") return { ticket: ACCOUNT, variant: "lifetime_first" };
      if (message.action === "manage") return options.manage?.() ?? "opened";
      if (message.action === "startTrial") {
        if (options.trial === "used") return { status: "failed", reason: "already_used" };
        started = true;
        outcome = "entitled";
        return { status: "active" };
      }
      return true;
    }
    if (message.kind === "observeBenefits") return { ok: true, snapshot };
    if (message.kind === "still:analytics") return message.pairDismissal === true
      ? "dddddddd-dddd-4ddd-8ddd-dddddddddddd" : undefined;
    if (message.kind === "still:session") {
      switch (message.action) {
        case "getState": return { userId: accountId, entitled: false, pendingOtp, checkoutPending: pending };
        case "setCheckoutPending": pending = (message.pending as Record<string, unknown> | null) ?? null; return "ok";
        case "getSyncStatus": return accountId ? { accountId, email: "fixture@still.test", lastSyncedAt: 1, pendingUpload: false, cloudReachable: true, updatedAt: 1 } : null;
        case "getVerifiedAccount": return accountId ? { id: accountId, email: "fixture@still.test", emailConfirmed: true } : null;
        case "reconcile":
          if (reconcileHold) await reconcileHold;
          snapshot = observed(after);
          if (outcome === "entitled") pending = null;
          return outcome;
        case "claimCheckoutCompletion":
          if (measured || !options.paidOperation || message.operationId !== options.paidOperation ||
              message.permissionOrigin !== PERMISSION_ORIGIN || outcome !== "entitled")
            return false;
          measured = true;
          if (message.returned === true) messages.push({
            kind: "still:analytics", action: "track", name: "checkout_returned", props: { outcome: "success" },
          });
          messages.push({
            kind: "still:analytics", action: "track", name: "purchase_completed",
            props: { purchase_origin: "web", product: "still-pro-v3" },
          });
          return true;
        case "checkoutAvailable": if (availableHold) await availableHold; return available;
        case "createPlanCheckout":
        case "createCheckout": return checkout;
        case "requestCode": return { kind: "sent" };
        // The background verifies the code and keeps the session; the page reads it from here on.
        case "verifyCode": accountId = ACCOUNT; return { kind: "verified", userId: ACCOUNT, email: "fixture@still.test" };
        case "setPendingOtp": pendingOtp = (message.pending as Record<string, unknown> | null) ?? null; return "ok";
        default: return undefined;
      }
    }
    return original(message);
  });
  const openTabs = new Set<number>();
  let nextTab = 7;
  const tabsCreate = vi.fn(async (_options: { url: string }) => { const id = nextTab++; openTabs.add(id); return { id }; });
  const tabsUpdate = vi.fn(async (_tabId: number, _props: { active: boolean }) => ({}));
  const sessionArea: Record<string, unknown> = {};
  Object.assign(chrome.storage, { session: {
    set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(sessionArea, structuredClone(items)); }),
    get: async (key: string) => (key in sessionArea ? { [key]: structuredClone(sessionArea[key]) } : {}),
  } });
  Object.assign(chrome.runtime, { sendMessage, openOptionsPage: vi.fn(async () => {}), getPlatformInfo: async () => ({ os: "mac" }) });
  Object.assign(chrome, {
    tabs: {
      create: tabsCreate,
      get: async (tabId: number) => { if (!openTabs.has(tabId)) throw new Error("No tab"); return { id: tabId, windowId: 1 }; },
      update: tabsUpdate,
      remove: vi.fn(async (tabId: number) => { openTabs.delete(tabId); }),
    },
    windows: { update: vi.fn(async () => ({})) },
  });
  vi.stubEnv("VITE_SUPABASE_URL", "https://fixture.invalid");
  vi.stubEnv("VITE_SUPABASE_ANON_KEY", "fixture-public-key");
  vi.stubEnv("VITE_MODERN_SETTINGS_SYNC_ENABLED", "true");
  visibility("visible");
  return {
    ...f, messages, tabsCreate, tabsUpdate, openTabs,
    get pending() { return pending; },
    /** The background's "known none" went stale: a sync, a sign-in refresh or its minute passing. */
    async lapse() {
      snapshot = access("verification_required");
      // A material change to the stored access record is what makes the page observe access again.
      lapses += 1;
      await chrome.storage.local.set({ "still:entitlement": { entitled: false, updatedAt: Date.now(),
        access: lapses % 2 === 1 ? { generation: lapses } : undefined } });
      await flush();
    },
    actions: () => messages.map(message => String(message.action ?? message.kind)),
    /** Hold the background's reconcile until the returned release is called. */
    holdReconcile(): () => void {
      let release!: () => void;
      reconcileHold = new Promise<void>(resolve => { release = () => { reconcileHold = null; resolve(); }; });
      return release;
    },
    /** Hold the sales check's answers until the returned release is called. */
    holdAvailable(): () => void {
      let release!: () => void;
      availableHold = new Promise<void>(resolve => { release = () => { availableHold = null; resolve(); }; });
      return release;
    },
    set(next: { after?: AccessState; outcome?: Fixture["outcome"]; available?: boolean; checkout?: Record<string, unknown> }) {
      after = next.after ?? after; outcome = next.outcome ?? outcome;
      available = next.available ?? available; checkout = next.checkout ?? checkout;
    },
  };
}

const region = () => screen.findByRole("region", { name: "Still Pro" });
/** A purchase intent would reopen the legacy paywall (with its compiled price) after sign-in. */
const intent = (messages: Record<string, unknown>[]) =>
  messages.filter(message => message.action === "setPurchaseIntent" && message.active !== false);

describe("paid-tier browser Still Pro card", () => {
  it("counts an offer only after its sellable card enters a visible viewport, once per page", async () => {
    const observers: { callback: IntersectionObserverCallback; target?: Element }[] = [];
    vi.stubGlobal("IntersectionObserver", class {
      record: { callback: IntersectionObserverCallback; target?: Element };
      constructor(callback: IntersectionObserverCallback) {
        this.record = { callback }; observers.push(this.record);
      }
      observe(target: Element) { this.record.target = target; }
      disconnect() {}
    });
    const f = await host({ plans: true });
    render(OptionsApp);
    await within(await region()).findByRole("button", { name: "Try Still Pro free" });
    await waitFor(() => expect(observers.some(item => item.target)).toBe(true));
    const impressions = () => f.messages.filter(message => message.name === "offer_shown" || message.name === "paywall_viewed");
    expect(impressions()).toEqual([]);
    visibility("hidden");
    const observer = observers.find(item => item.target)!;
    observer.callback([{ target: observer.target, isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    await flush();
    expect(impressions()).toEqual([]);
    visibility("visible"); await flush();
    expect(impressions()).toEqual([
      { kind: "still:analytics", action: "track", name: "offer_shown",
        props: { placement: "settings", offer: "trial", where: "options" } },
    ]);
    observer.callback([{ target: observer.target, isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    visibility("hidden"); visibility("visible"); await flush();
    expect(impressions()).toHaveLength(1);
  });

  it("opens the plans screen, records a yearly choice once and asks for its verified amount", async () => {
    const f = await host({ plans: true });
    render(OptionsApp);
    await fireEvent.click(await within(await region()).findByRole("button", { name: "See plans" }));
    expect((await screen.findByRole("radio", { name: /Lifetime/ }) as HTMLInputElement).checked).toBe(true);
    await fireEvent.click(screen.getByRole("radio", { name: /Yearly/ }));
    await fireEvent.click(screen.getByRole("button", { name: /Subscribe.*5.99/ }));
    await waitFor(() => expect(f.tabsCreate).toHaveBeenCalledWith({ url: CHECKOUT_URL }));
    expect(f.messages.filter(message => message.action === "createPlanCheckout")).toEqual([
      { kind: "still:session", action: "createPlanCheckout", term: "yearly", amountMinor: 599 },
    ]);
    expect(f.messages.filter(message => message.name === "plan_selected").map(message => message.props))
      .toEqual([{ term: "yearly", where: "options" }]);
    expect(f.messages.filter(message => message.name === "purchase_started").map(message => message.props))
      .toEqual([{ purchase_origin: "web", product: "still-pro-v3", term: "yearly" }]);
    expect(f.messages.filter(message => message.name === "paywall_viewed").map(message => message.props))
      .toEqual([{ trigger: "upgrade_button", where: "options" }]);
  });

  it("carries the original Try free tap through verification and opens plans when the trial was used", async () => {
    const f = await host({ plans: true, signedIn: false, before: "locked", trial: "used" });
    render(OptionsApp);
    await fireEvent.click(await within(await region()).findByRole("button", { name: "Try Still Pro free" }));
    expect(f.actions().filter(action => action === "prepareTrial")).toHaveLength(1);
    expect(f.actions()).not.toContain("startTrial");
    const dialog = await screen.findByRole("dialog", { name: "Sign In to try Still Pro for free" });
    await fireEvent.input(within(dialog).getByLabelText("Email address"), { target: { value: "fixture@still.test" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Send code" }));
    await fireEvent.input(await within(dialog).findByLabelText("6‑digit code"), { target: { value: "123456" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Verify code" }));
    await screen.findByText("You’ve used your free trial.");
    expect((await screen.findByRole("radio", { name: /Lifetime/ }) as HTMLInputElement).checked).toBe(true);
    expect(f.messages.filter(message => message.action === "startTrial")).toEqual([
      { kind: "still:pro-offer", action: "startTrial", accountId: ACCOUNT },
    ]);
    expect(f.actions()).not.toContain("createPlanCheckout");
    expect(f.actions()).not.toContain("assign");
  });

  it("requests E2 only for a visible trial and picker, after the paywall event, then exposes its result", async () => {
    const f = await host({ plans: true });
    render(OptionsApp);
    const see = await within(await region()).findByRole("button", { name: "See plans" });
    expect(f.actions()).not.toContain("assign");
    visibility("hidden");
    await fireEvent.click(see);
    await screen.findByRole("radio", { name: /Monthly/ });
    expect(f.actions()).not.toContain("assign");
    visibility("visible");
    await waitFor(() => expect(f.actions()).toContain("expose"));
    expect(f.messages.findIndex(message => message.name === "paywall_viewed")).toBeGreaterThan(-1);
    expect(f.messages.findIndex(message => message.name === "paywall_viewed")).toBeLessThan(f.actions().indexOf("assign"));
    expect(f.actions().indexOf("assign")).toBeLessThan(f.actions().indexOf("expose"));
    expect(screen.getByRole("button", { name: "Try Still Pro free" }).classList.contains("link")).toBe(true);
    expect(screen.getByRole("button", { name: /Get lifetime/ }).classList.contains("primary")).toBe(true);
    visibility("hidden");
    await flush();
    visibility("visible");
    await flush();
    expect(f.actions().filter(action => action === "assign")).toHaveLength(1);
    await fireEvent.click(screen.getByRole("button", { name: "Back to Still settings" }));
    await screen.findByRole("region", { name: "Still Pro" });
    expect(f.actions().filter(action => action === "expose")).toHaveLength(1);
    expect(f.messages.filter(message => message.action === "dismissPaywall")).toEqual([
      { kind: "still:analytics", action: "dismissPaywall", ticket: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" },
    ]);
  });

  it("starts a signed-in trial once, shows the device dismissal, and preserves the status line", async () => {
    const f = await host({ plans: true, trial: "active" });
    render(OptionsApp);
    const card = await region();
    await fireEvent.click(await within(card).findByRole("button", { name: "Try Still Pro free" }));
    const dismiss = await screen.findByRole("button", { name: "Not now" });
    await fireEvent.click(dismiss);
    expect(screen.queryByText("Pro extras will turn off.")).toBeNull();
    expect(screen.getByText(/3 days left, ends/)).toBeTruthy();
    expect(f.actions().filter(action => action === "startTrial")).toHaveLength(1);
    expect(f.messages.filter(message => message.name === "offer_tapped").map(message => message.props))
      .toEqual([{ placement: "settings", action: "start_trial", where: "options" },
        { placement: "trial_ending", action: "not_now", where: "options" }]);
    expect(f.actions()).not.toContain("createPlanCheckout");
  });

  it("shows the expired trial actions and never offers another trial", async () => {
    const f = await host({ plans: true, trial: "expired" });
    render(OptionsApp);
    await screen.findByText("Your free trial has ended.");
    expect(await screen.findByRole("button", { name: "Get Still Pro" })).toBeTruthy();
    await fireEvent.click(screen.getByRole("button", { name: "See plans" }));
    await screen.findByRole("radio", { name: /Lifetime/ });
    expect(screen.queryByRole("button", { name: "Try Still Pro free" })).toBeNull();
    expect(f.actions()).not.toContain("assign");
  });

  it.each(["subscription", "lifetime"] as const)("shows renewal management for %s and never offers a second subscription", async term => {
    const f = await host({ plans: true, term, after: "purchased", outcome: "entitled" });
    render(OptionsApp);
    await fireEvent.click(await screen.findByRole("button", { name: "Manage subscription" }));
    await waitFor(() => expect(f.actions()).toContain("manage"));
    if (term === "subscription") {
      expect(screen.getByText(/Renews/)).toBeTruthy();
      await fireEvent.click(screen.getByRole("button", { name: "Switch to lifetime" }));
      await screen.findByRole("button", { name: /Switch to lifetime.*9.99/ });
    } else {
      expect(screen.getByText("You have Still Pro for life.")).toBeTruthy();
      expect(screen.getByText("Your web plan is still renewing.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: /lifetime|See plans/ })).toBeNull();
    }
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try Still Pro free" })).toBeNull();
    expect(f.actions()).not.toContain("assign");
  });

  it("keeps a canceled Apple plan active through its end and opens only Apple management", async () => {
    const f = await host({ plans: true, term: "subscription", store: "apple", autoRenew: false,
      after: "purchased", outcome: "entitled" });
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    render(OptionsApp);
    await screen.findByText(/^Ends /);
    expect(screen.queryByText(/^Renews /)).toBeNull();
    const button = await screen.findByRole("button", { name: "Manage subscription" });
    expect(screen.getByRole("button", { name: "Switch to lifetime" })).toBeTruthy();
    await fireEvent.click(button);
    expect(open).toHaveBeenCalledExactlyOnceWith("https://apps.apple.com/account/subscriptions", "_blank", "noopener,noreferrer");
    expect(f.actions()).not.toContain("manage");
    expect(f.actions()).not.toContain("createPlanCheckout");
  });

  it("retries a failed web portal request for the same account without starting checkout", async () => {
    const manage = vi.fn<() => "unavailable" | "opened">().mockReturnValueOnce("unavailable").mockReturnValue("opened");
    const f = await host({ plans: true, term: "subscription", billingRetry: true, manage,
      after: "purchased", outcome: "entitled" });
    render(OptionsApp);
    await screen.findByText("Check your payment method");
    const button = await screen.findByRole("button", { name: "Manage subscription" });
    await fireEvent.click(button);
    const error = await screen.findByText("We couldn’t open your subscription settings. Try again.");
    expect(error.getAttribute("role")).toBe("alert");
    await fireEvent.click(button);
    await waitFor(() => expect(manage).toHaveBeenCalledTimes(2));
    await flush();
    expect(screen.queryByText("We couldn’t open your subscription settings. Try again.")).toBeNull();
    const request = { kind: "still:pro-offer", action: "manage", accountId: ACCOUNT, reason: "manage" };
    expect(f.messages.filter(message => message.action === "manage")).toEqual([request, request]);
    expect(f.actions()).not.toContain("createPlanCheckout");
  });

  it("drops the renewal reminder after cancellation without losing lifetime access", async () => {
    await host({ plans: true, term: "lifetime", autoRenew: false, after: "purchased", outcome: "entitled" });
    render(OptionsApp);
    await screen.findByText("You have Still Pro for life.");
    await flush();
    expect(screen.queryByText("Your web plan is still renewing.")).toBeNull();
    expect(screen.queryByRole("button", { name: /Manage subscription|Switch to lifetime|See plans/ })).toBeNull();
  });

  it("offers plans again after confirmed expiry without stale management or another trial", async () => {
    const f = await host({ plans: true, term: "subscription", autoRenew: false,
      before: "purchased", after: "locked", outcome: "not-entitled" });
    render(OptionsApp);
    await screen.findByText("Your plan has ended.");
    const see = await screen.findByRole("button", { name: "See plans" });
    expect(screen.queryByRole("button", { name: /Manage subscription|Switch to lifetime/ })).toBeNull();
    await fireEvent.click(see);
    await screen.findByRole("radio", { name: /Yearly/ });
    expect(screen.queryByRole("button", { name: "Try Still Pro free" })).toBeNull();
    expect(f.actions()).not.toContain("manage");
    expect(f.actions()).not.toContain("createPlanCheckout");
  });

  it("re-checks when the page opens, reads access after the reconcile, and offers Buy with no price", async () => {
    const f = await host();
    render(OptionsApp);
    const card = await region();
    await within(card).findByRole("button", { name: "Get Still Pro" });
    // Owner, 21 Oct: the configured price line for the reviewed offer, under Get Still Pro; never
    // the retired 2.x price.
    expect(within(card).getByText("$9.99 · one-time")).toBeTruthy();
    expect(within(card).queryByText("The price is shown at checkout.")).toBeNull();
    expect(card.textContent).not.toMatch(/1\.99/);
    const actions = f.actions();
    // The access read that shows Buy comes after the page-open reconcile, and the Buy question
    // after that "known none".
    expect(actions.indexOf("reconcile")).toBeGreaterThan(-1);
    expect(actions.lastIndexOf("observeBenefits")).toBeGreaterThan(actions.indexOf("reconcile"));
    expect(actions.indexOf("checkoutAvailable")).toBeGreaterThan(actions.indexOf("reconcile"));
    expect(actions.filter(action => action === "reconcile")).toHaveLength(1);
    expect(actions).not.toContain("createCheckout");
  });

  it("Buy calls the background's createCheckout, opens the hosted checkout and records its tab", async () => {
    const f = await host();
    render(OptionsApp);
    const card = await region();
    await fireEvent.click(await within(card).findByRole("button", { name: "Get Still Pro" }));
    await waitFor(() => expect(f.tabsCreate).toHaveBeenCalledWith({ url: CHECKOUT_URL }));
    expect(f.actions().filter(action => action === "createCheckout")).toHaveLength(1);
    const waiting = within(card).getByRole("button", { name: "Waiting for checkout…" }) as HTMLButtonElement;
    expect(waiting.disabled).toBe(true);
    // The pending record carries the tab, so sign-out or an account switch closes it.
    await waitFor(() => expect(f.pending).toMatchObject({ tabId: 7 }));
    expect(typeof f.pending?.startedAt).toBe("number");
    expect(intent(f.messages)).toEqual([]);
    expect(f.messages.filter(message => message.name === "purchase_started")).toEqual([
      { kind: "still:analytics", action: "track", name: "purchase_started",
        props: { purchase_origin: "web", product: "still-pro-v3" } },
    ]);
    expect(f.messages.some(message => message.name === "purchase_completed" || message.name === "purchase_recorded")).toBe(false);
  });

  it("reports the originating checkout once through the real Settings host", async () => {
    const operationId = "aabbccdd-1111-4111-8111-111111111111";
    const f = await host({ checkout: { kind: "checkout-url", url: CHECKOUT_URL, operationId }, paidOperation: operationId });
    render(OptionsApp);
    const card = await region();
    await fireEvent.click(await within(card).findByRole("button", { name: "Get Still Pro" }));
    await waitFor(() => expect(f.pending).toMatchObject({ tabId: 7 }));
    visibility("hidden");
    f.set({ after: "purchased", outcome: "entitled" });
    visibility("visible");
    const results = () => f.messages.filter((message) =>
      message.name === "checkout_returned" || message.name === "purchase_completed");
    await waitFor(() => expect(results()).toEqual([
      expect.objectContaining({ name: "checkout_returned", props: { outcome: "success" } }),
      expect.objectContaining({ name: "purchase_completed", props: { purchase_origin: "web", product: "still-pro-v3" } }),
    ]));
    expect(f.pending).toBeNull();
    expect(f.messages.find((message) => message.action === "claimCheckoutCompletion"))
      .toMatchObject({ operationId, startedAt: expect.any(Number), returned: true, permissionOrigin: PERMISSION_ORIGIN });
    expect(JSON.stringify(results())).not.toContain(operationId);
    visibility("hidden");
    visibility("visible");
    await flush();
    expect(results()).toHaveLength(2);
    expect(f.messages.some((message) => message.name === "purchase_recorded")).toBe(false);
  });

  it("Buy again brings the open checkout tab forward instead of opening a second", async () => {
    const f = await host();
    render(OptionsApp);
    const card = await region();
    await fireEvent.click(await within(card).findByRole("button", { name: "Get Still Pro" }));
    await waitFor(() => expect(f.pending).toMatchObject({ tabId: 7 }));
    visibility("hidden"); visibility("visible"); // back without paying
    await fireEvent.click(await within(card).findByRole("button", { name: "Get Still Pro" }));
    await waitFor(() => expect(f.tabsUpdate).toHaveBeenCalledWith(7, { active: true }));
    expect(f.tabsCreate).toHaveBeenCalledOnce();
    expect(f.actions().filter(action => action === "createCheckout")).toHaveLength(1);
    expect(f.pending).toMatchObject({ tabId: 7 });
  });

  it("a second settings page brings the first page's checkout tab forward", async () => {
    const f = await host();
    render(OptionsApp);
    await fireEvent.click(await within(await region()).findByRole("button", { name: "Get Still Pro" }));
    await waitFor(() => expect(f.pending).toMatchObject({ tabId: 7 }));
    for (const instance of mounted.instances.splice(0)) await unmount(instance);
    cleanup();
    render(OptionsApp); // another settings page in the same browser session
    await fireEvent.click(await within(await region()).findByRole("button", { name: "Get Still Pro" }));
    await waitFor(() => expect(f.tabsUpdate).toHaveBeenCalledWith(7, { active: true }));
    expect(f.tabsCreate).toHaveBeenCalledOnce();
    expect([...f.openTabs]).toEqual([7]);
  });

  it("shows Purchased after the purchase completes, and stops after a refund on the next re-check", async () => {
    const f = await host();
    render(OptionsApp);
    const card = await region();
    await fireEvent.click(await within(card).findByRole("button", { name: "Get Still Pro" }));
    await waitFor(() => expect(f.tabsCreate).toHaveBeenCalledOnce());
    // Paid in the checkout tab, then back to this page: the re-check completes the purchase.
    visibility("hidden");
    f.set({ after: "purchased", outcome: "entitled" });
    // The clock keeps running; each return to the page is past the re-check spacing.
    const realNow = Date.now.bind(Date);
    let offset = 10_000;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    const reads = f.actions().filter(action => action === "observeBenefits").length;
    visibility("visible");
    const syncSection = () => screen.getByRole("heading", { name: "Settings sync" }).closest("section")!;
    await waitFor(() => expect(within(syncSection()).getByText("Still Pro User")).toBeTruthy());
    // Let that re-check finish its second access read before the next return to the page.
    await waitFor(() => expect(f.actions().filter(action => action === "observeBenefits").length).toBe(reads + 2));
    // Owned (owner, 19 Oct): the sync card's Still Pro tag is the signal; no Still Pro card.
    expect(screen.queryByText("Still Pro and sync")).toBeNull();
    expect(screen.getByRole("heading", { name: "Settings sync" })).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: "Still Pro" })).toBeNull();
      expect(within(syncSection()).getByText("Still Pro User")).toBeTruthy();
    });
    // An owner's page shown again does not re-check.
    const settled = f.actions().filter(action => action === "reconcile").length;
    offset = 60_000;
    visibility("hidden");
    visibility("visible");
    await flush();
    expect(f.actions().filter(action => action === "reconcile")).toHaveLength(settled);
    // Refunded: the server revokes, and the next re-check (opening the page) drops Purchased.
    f.set({ after: "locked", outcome: "not-entitled" });
    for (const instance of mounted.instances.splice(0)) await unmount(instance);
    cleanup();
    render(OptionsApp);
    expect(await within(await region()).findByRole("button", { name: "Get Still Pro" })).toBeTruthy();
    expect(within(screen.getByRole("heading", { name: "Settings sync" }).closest("section")!).queryByText("Still Pro User")).toBeNull();
  });

  it("reopened with a settings checkout pending, the page re-checks and never shows the legacy priced sheet", async () => {
    const f = await host();
    render(OptionsApp);
    const card = await region();
    await fireEvent.click(await within(card).findByRole("button", { name: "Get Still Pro" }));
    await waitFor(() => expect(f.pending).toMatchObject({ tabId: 7 }));
    for (const instance of mounted.instances.splice(0)) await unmount(instance);
    cleanup();
    const before = f.actions().filter(action => action === "reconcile").length;
    render(OptionsApp);
    await within(await region()).findByRole("button", { name: "Get Still Pro" });
    expect(f.actions().filter(action => action === "reconcile")).toHaveLength(before + 1);
    expect(screen.queryByRole("dialog")).toBeNull();
    // No legacy sheet price; the only price is the card's configured line (owner, 21 Oct).
    expect(document.body.textContent).not.toMatch(/1\.99/);
    expect(document.body.textContent?.match(/\$\d[\d.]*/g)).toEqual(["$9.99"]);
    expect(f.pending).toMatchObject({ tabId: 7 }); // still pending: only the background ends it
  });

  it("drops a pending record older than the pending lifetime when the page opens", async () => {
    const f = await host();
    await chrome.runtime.sendMessage({ kind: "still:session", action: "setCheckoutPending", pending: { startedAt: Date.now() - 25 * 60 * 60_000, tabId: 3 } });
    render(OptionsApp);
    await within(await region()).findByRole("button", { name: "Get Still Pro" });
    await waitFor(() => expect(f.pending).toBeNull());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("offers no Buy when the background says this build may not sell here", async () => {
    const f = await host({ available: false });
    render(OptionsApp);
    const card = await region();
    await within(card).findByText("Still Pro can’t be bought here yet.");
    expect(within(card).queryByRole("button", { name: "Get Still Pro" })).toBeNull();
    // Sales off: no price anywhere on the card.
    expect(card.textContent).not.toMatch(/\$|one-time ·|· one-time/);
    expect(f.actions()).toContain("checkoutAvailable");
    expect(f.actions()).not.toContain("createCheckout");
  });

  it("asks nothing about Buy and offers none while access needs verifying", async () => {
    const f = await host({ after: "verification_required", outcome: "unknown" });
    render(OptionsApp);
    const card = await region();
    await within(card).findByText("Still Pro needs to be verified again.");
    await flush();
    expect(within(card).queryByRole("button", { name: "Get Still Pro" })).toBeNull();
    expect(f.actions()).not.toContain("checkoutAvailable");
  });

  it("an open page whose known none goes stale re-checks it quietly instead of asking to verify (ISS-0072)", async () => {
    const f = await host();
    render(OptionsApp);
    const card = await region();
    await within(card).findByRole("button", { name: "Get Still Pro" });
    const before = f.actions().filter(action => action === "reconcile").length;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const send = chrome.runtime.sendMessage as unknown as { getMockImplementation(): (m: Record<string, unknown>) => Promise<unknown>; mockImplementation(fn: (m: Record<string, unknown>) => Promise<unknown>): void };
    const answer = send.getMockImplementation();
    send.mockImplementation(async message => {
      if (message.action === "reconcile") await held;
      return answer(message);
    });
    await f.lapse();
    // While the renewal runs the card says it is checking, never "verify again".
    await within(card).findByText("Checking your Still Pro access…");
    expect(within(card).queryByText("Still Pro needs to be verified again.")).toBeNull();
    release();
    send.mockImplementation(answer);
    await within(card).findByRole("button", { name: "Get Still Pro" });
    expect(f.actions().filter(action => action === "reconcile")).toHaveLength(before + 1);
    expect(within(card).queryByText("Still Pro needs to be verified again.")).toBeNull();
    // Gone stale again while hidden (the checkout tab in front), then shown: re-checked at once.
    visibility("hidden");
    await f.lapse();
    visibility("visible");
    await within(card).findByRole("button", { name: "Get Still Pro" });
    await waitFor(() => expect(f.actions().filter(action => action === "reconcile")).toHaveLength(before + 2));
    expect(within(card).queryByText("Still Pro needs to be verified again.")).toBeNull();
  });

  it("says verify again when the re-check of a stale known none does not confirm it", async () => {
    const f = await host();
    render(OptionsApp);
    const card = await region();
    await within(card).findByRole("button", { name: "Get Still Pro" });
    f.set({ after: "verification_required", outcome: "unknown" });
    await f.lapse();
    await within(card).findByText("Still Pro needs to be verified again.");
    expect(within(card).queryByRole("button", { name: "Get Still Pro" })).toBeNull();
  });

  it("offline, Restore on an account that never bought changes nothing, and its lapse never says verify again (ISS-0090)", async () => {
    const f = await host();
    render(OptionsApp);
    const card = await region();
    await within(card).findByRole("button", { name: "Get Still Pro" });
    network(false);
    // The reconcile cannot reach the server; the background still holds the known none.
    f.set({ after: "locked", outcome: "unknown" });
    await fireEvent.click(within(card).getByRole("button", { name: "Restore purchase" }));
    await screen.findByText("We couldn’t finish checking. Nothing changed.");
    expect((within(card).getByRole("button", { name: "Get Still Pro" }) as HTMLButtonElement).disabled).toBe(false);
    expect(within(card).queryByText("Still Pro needs to be verified again.")).toBeNull();
    // That known none's minute then passes while still offline; the re-check that would renew it
    // cannot reach the server.
    f.set({ after: "verification_required", outcome: "unknown" });
    const reconciles = f.actions().filter(action => action === "reconcile").length;
    await f.lapse();
    await within(card).findByText("Still can’t check right now.");
    expect(within(card).getByText("Try again when you’re online.")).toBeTruthy();
    expect(within(card).queryByText("Still Pro needs to be verified again.")).toBeNull();
    expect(within(card).queryByRole("button", { name: "Get Still Pro" })).toBeNull();
    // The Still Pro rows keep their locks.
    expect(screen.queryByText("Verify Still Pro to use this. Your choice is saved.")).toBeNull();
    expect(document.querySelector('[data-access="verify"]')).toBeNull();
    expect(document.querySelectorAll('[data-access="locked"]').length).toBeGreaterThan(0);
    await waitFor(() => expect(f.actions().filter(action => action === "reconcile")).toHaveLength(reconciles + 2));
    // Restore again while held: the card keeps its offline line, never "verify again".
    await fireEvent.click(within(card).getByRole("button", { name: "Restore purchase" }));
    await waitFor(() => expect(f.actions().filter(action => action === "reconcile")).toHaveLength(reconciles + 3));
    expect(within(card).getByText("Still can’t check right now.")).toBeTruthy();
    expect(within(card).queryByText("Still Pro needs to be verified again.")).toBeNull();
    // Back online: the known none is renewed and Get Still Pro returns without a reload.
    f.set({ after: "locked", outcome: "not-entitled" });
    network(true);
    await within(card).findByRole("button", { name: "Get Still Pro" });
    expect(within(card).queryByText("Still can’t check right now.")).toBeNull();
    expect(within(card).queryByText("Still Pro needs to be verified again.")).toBeNull();
  });

  it("offline, Get Still Pro opens nothing and says Still can't check right now (ISS-0090)", async () => {
    const f = await host();
    render(OptionsApp);
    const card = await region();
    const buy = await within(card).findByRole("button", { name: "Get Still Pro" });
    network(false);
    f.set({ checkout: { kind: "unavailable" } });
    await fireEvent.click(buy);
    await within(card).findByText("Still can’t check right now.");
    expect(within(card).queryByText("The purchase wasn’t confirmed.")).toBeNull();
    expect(f.tabsCreate).not.toHaveBeenCalled();
    network(true);
    await within(card).findByRole("button", { name: "Get Still Pro" });
  });

  it("offline, a page that cannot ask about Buy says Still can't check right now, not that it can't be bought here (ISS-0090)", async () => {
    const f = await host({ available: false });
    network(false);
    render(OptionsApp);
    const card = await region();
    await within(card).findByText("Still can’t check right now.");
    expect(within(card).getByText("Try again when you’re online.")).toBeTruthy();
    expect(within(card).queryByText("Still Pro can’t be bought here yet.")).toBeNull();
    expect(within(card).queryByRole("button", { name: "Get Still Pro" })).toBeNull();
    // Offline: the price cannot be confirmed for sale, so the slot stays empty.
    expect(card.textContent).not.toMatch(/\$|· one-time/);
    f.set({ available: true });
    network(true);
    await within(card).findByRole("button", { name: "Get Still Pro" });
    expect(within(card).queryByText("Still can’t check right now.")).toBeNull();
  });

  it("Restore runs the scoped re-check and reports from the access it reads", async () => {
    const f = await host();
    render(OptionsApp);
    const card = await region();
    await within(card).findByRole("button", { name: "Get Still Pro" });
    const before = f.actions().filter(action => action === "reconcile").length;
    await fireEvent.click(within(card).getByRole("button", { name: "Restore purchase" }));
    await screen.findByText("No Still Pro purchase was found for this account.");
    expect(f.actions().filter(action => action === "reconcile")).toHaveLength(before + 1);
    expect(f.actions()).not.toContain("restore");
    f.set({ after: "purchased", outcome: "entitled" });
    await fireEvent.click(within(card).getByRole("button", { name: "Restore purchase" }));
    await screen.findByText("Still Pro is restored on this device.");
    await waitFor(() => expect(within(screen.getByRole("heading", { name: "Settings sync" }).closest("section")!).getByText("Still Pro User")).toBeTruthy());
    expect(intent(f.messages)).toEqual([]);
  });

  it("a reconcile that says entitled without access to show is not reported as restored", async () => {
    const f = await host();
    render(OptionsApp);
    const card = await region();
    await within(card).findByRole("button", { name: "Get Still Pro" });
    f.set({ after: "verification_required", outcome: "entitled" });
    await fireEvent.click(within(card).getByRole("button", { name: "Restore purchase" }));
    await screen.findByText("We couldn’t finish checking. Nothing changed.");
    expect(screen.queryByText("Still Pro is restored on this device.")).toBeNull();
  });

  it("signed out, Restore opens the normal sign-in instead of checking", async () => {
    const f = await host({ signedIn: false });
    render(OptionsApp);
    const card = await region();
    await within(card).findByText("Still Pro needs to be verified again.");
    await fireEvent.click(within(card).getByRole("button", { name: "Restore purchase" }));
    const consent = await screen.findByRole("dialog", { name: "Your email is only for sign-in" });
    expect(f.actions()).not.toContain("reconcile");
    expect(f.actions()).not.toContain("checkoutAvailable");
    // Owner ruling C (22 Oct): the restore sign-in, never the settings-sync sheet.
    await fireEvent.click(within(consent).getByRole("button", { name: "Continue" }));
    const sheet = await screen.findByRole("dialog", { name: "Sign in to restore Still Pro" });
    expect(within(sheet).getByText("Sign in with the account you bought Still Pro with.")).toBeTruthy();
    expect(within(sheet).queryByText(/Sign-in is optional/)).toBeNull();
  });

  it("signed out and known not to own it, Get Still Pro is offered and starts with sign-in (ISS-0030)", async () => {
    const f = await host({ signedIn: false, before: "locked" });
    render(OptionsApp);
    const card = await region();
    const buy = await within(card).findByRole("button", { name: "Get Still Pro" });
    expect(within(card).queryByText("Still Pro needs to be verified again.")).toBeNull();
    expect(within(card).queryByText("Still Pro can’t be bought here yet.")).toBeNull();
    expect(within(card).getByRole("button", { name: "Restore purchase" })).toBeTruthy();
    await fireEvent.click(buy);
    // ISS-0123: the purchase sign-in (owner ruling P2-19), never the settings-sync sheet that says
    // sign-in is optional. #613 C: no separate notice step; the notice is on the email step.
    const sheet = await screen.findByRole("dialog", { name: "Sign In to get Still Pro" });
    expect(screen.queryByRole("dialog", { name: "Your email is only for sign-in" })).toBeNull();
    expect(within(sheet).getByText(/Still uses your email for sign-in, Still Pro and sync/)).toBeTruthy();
    expect(within(sheet).queryByText("Sign in first to keep Still Pro with your account.")).toBeNull();
    expect(within(sheet).getByText("Enter your email to get a 6\u2011digit sign-in code.")).toBeTruthy();
    expect(within(sheet).queryByText(/Sign-in is optional/)).toBeNull();
    expect(within(sheet).queryByText("Sign in for settings sync")).toBeNull();
    expect(within(sheet).queryByRole("button", { name: "Buy without an account" })).toBeNull();
    // The background is asked whether this build sells at all; nothing is bought before sign-in.
    expect(f.actions()).toContain("checkoutAvailable");
    expect(f.actions()).not.toContain("createCheckout");
    expect(f.actions()).not.toContain("reconcile");
    expect(intent(f.messages)).toEqual([]);
  });

  it.each([
    ["Get Still Pro", "purchase", "Sign In to get Still Pro"],
    ["Restore purchase", "restore", "Sign in to restore Still Pro"],
  ] as const)("a sign-in from %s reloaded at its code step keeps its heading (ISS-0123)", async (button, purpose, title) => {
    const f = await host({ signedIn: false, before: "locked" });
    render(OptionsApp);
    const card = await region();
    await within(card).findByRole("button", { name: "Get Still Pro" });
    await fireEvent.click(within(card).getByRole("button", { name: button }));
    // #613 C: only the restore sign-in keeps its separate notice step.
    if (purpose === "restore") {
      const consent = await screen.findByRole("dialog", { name: "Your email is only for sign-in" });
      await fireEvent.click(within(consent).getByRole("button", { name: "Continue" }));
    }
    await fireEvent.input(screen.getByLabelText("Email address"), { target: { value: "fixture@still.test" } });
    await fireEvent.click(screen.getByRole("button", { name: "Send code" }));
    await screen.findByLabelText("6\u2011digit code");
    // The purpose is persisted with the code entry, apart from the legacy purchase intent.
    expect(f.messages).toContainEqual(expect.objectContaining({
      action: "setPendingOtp",
      pending: expect.objectContaining({ email: "fixture@still.test", purpose }),
    }));
    expect(intent(f.messages)).toEqual([]);
    // The page is reloaded (or closed and opened again) while the person reads their email.
    for (const instance of mounted.instances.splice(0)) await unmount(instance);
    cleanup();
    render(OptionsApp);
    const sheet = await screen.findByRole("dialog", { name: title });
    expect(within(sheet).getByLabelText("6\u2011digit code")).toBeTruthy();
    expect(within(sheet).queryByText("Sign in for settings sync")).toBeNull();
    expect(within(sheet).queryByText(/Sign-in is optional/)).toBeNull();
  });

  it("signed out on a build that does not sell here, no Get Still Pro is offered", async () => {
    await host({ signedIn: false, before: "locked", available: false });
    render(OptionsApp);
    const card = await region();
    await within(card).findByText("Still Pro can’t be bought here yet.");
    expect(within(card).queryByRole("button", { name: "Get Still Pro" })).toBeNull();
    expect(within(card).queryByText("Still Pro needs to be verified again.")).toBeNull();
  });

  it("a checkout that cannot start shows the calm failure, and Try again asks and buys again", async () => {
    const f = await host({ checkout: { kind: "unavailable" } });
    render(OptionsApp);
    const card = await region();
    await fireEvent.click(await within(card).findByRole("button", { name: "Get Still Pro" }));
    await within(card).findByText("The purchase wasn’t confirmed.");
    expect(f.tabsCreate).not.toHaveBeenCalled();
    f.set({ checkout: { kind: "checkout-url", url: CHECKOUT_URL } });
    const asked = f.actions().filter(action => action === "checkoutAvailable").length;
    await fireEvent.click(within(card).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(f.tabsCreate).toHaveBeenCalledWith({ url: CHECKOUT_URL }));
    expect(f.actions().filter(action => action === "checkoutAvailable")).toHaveLength(asked + 1);
  });
});

// #613 D (purchase review board, 8 Dec 2026): signed out, Get Still Pro on this card opens the
// purchase sign-in, and when it completes the same panel becomes the price step: one click there
// opens checkout. Every row of the issue's state table, over the real options page.
describe("the price step after a purchase sign-in (#613 D)", () => {
  /** Signed out: Get Still Pro, the email step (no separate notice step), Send code, Verify. */
  async function signInFromCard() {
    const card = await region();
    await fireEvent.click(await within(card).findByRole("button", { name: "Get Still Pro" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign In to get Still Pro" });
    await fireEvent.input(within(dialog).getByLabelText("Email address"), { target: { value: "fixture@still.test" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Send code" }));
    await fireEvent.input(await within(dialog).findByLabelText("6\u2011digit code"), { target: { value: "123456" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Verify code" }));
    return dialog;
  }
  const priceStep = () => screen.findByRole("dialog", { name: "Get Still Pro" });
  const panelButton = (dialog: HTMLElement) => dialog.querySelector<HTMLButtonElement>("button.price-buy")!;
  const closed = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  it("just signed in, while Still checks sales: the price step with Get Still Pro disabled and busy, then enabled", async () => {
    const f = await host({ signedIn: false, before: "locked" });
    render(OptionsApp);
    await within(await region()).findByRole("button", { name: "Get Still Pro" });
    const release = f.holdAvailable();
    const dialog = await signInFromCard();
    // The same panel: the content swapped, with no close and reopen.
    expect(await priceStep()).toBe(dialog);
    await waitFor(() => expect(f.actions().filter(action => action === "checkoutAvailable").length).toBeGreaterThan(1));
    expect(panelButton(dialog).textContent?.trim()).toBe("Get Still Pro");
    expect(panelButton(dialog).disabled).toBe(true);
    expect(panelButton(dialog).getAttribute("aria-busy")).toBe("true");
    expect(dialog.querySelector(".price-amount")?.textContent).toBe("$9.99");
    expect(within(dialog).getByText("One-time payment · Lifetime access")).toBeTruthy();
    expect(within(dialog).getByText("Checkout opens in a new tab.")).toBeTruthy();
    // Focus is in the step: on the heading while the button is disabled.
    expect(document.activeElement).toBe(within(dialog).getByRole("heading", { name: "Get Still Pro" }));
    release();
    await waitFor(() => expect(panelButton(dialog).disabled).toBe(false));
    expect(panelButton(dialog).getAttribute("aria-busy")).toBeNull();
    expect(f.actions()).not.toContain("createCheckout");
    expect(intent(f.messages)).toEqual([]);
  });

  it("the card's buy conditions hold: Get Still Pro opens checkout once, synchronously from the click, then Waiting for checkout…", async () => {
    const f = await host({ signedIn: false, before: "locked" });
    render(OptionsApp);
    const dialog = await signInFromCard();
    await priceStep();
    await waitFor(() => expect(panelButton(dialog).disabled).toBe(false));
    expect(f.actions()).toContain("reconcile");
    const before = f.messages.length;
    // No await: the buy path starts inside the click (its first step reads the pending record).
    fireEvent.click(panelButton(dialog));
    expect(f.messages.slice(before).map(message => message.action)).toContain("getState");
    await waitFor(() => expect(f.tabsCreate).toHaveBeenCalledWith({ url: CHECKOUT_URL }));
    expect(f.actions().filter(action => action === "createCheckout")).toHaveLength(1);
    await waitFor(() => expect(panelButton(dialog).textContent?.trim()).toBe("Waiting for checkout…"));
    expect(panelButton(dialog).disabled).toBe(true);
    expect(panelButton(dialog).getAttribute("aria-busy")).toBe("true");
    expect(within(dialog).getByText("Checkout opens in a new tab.")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeTruthy();
    // The guards stay: the pending record carries the tab.
    await waitFor(() => expect(f.pending).toMatchObject({ tabId: 7 }));
    expect(f.messages.filter(message => message.name === "purchase_started")).toHaveLength(1);
  });

  it("the buyer returns without paying: the price step's button is enabled again", async () => {
    const f = await host({ signedIn: false, before: "locked" });
    render(OptionsApp);
    const dialog = await signInFromCard();
    await waitFor(() => expect(panelButton(dialog).disabled).toBe(false));
    await fireEvent.click(panelButton(dialog));
    await waitFor(() => expect(f.pending).toMatchObject({ tabId: 7 }));
    visibility("hidden"); visibility("visible");
    await waitFor(() => expect(panelButton(dialog).textContent?.trim()).toBe("Get Still Pro"));
    await waitFor(() => expect(panelButton(dialog).disabled).toBe(false));
    expect(screen.getByRole("dialog", { name: "Get Still Pro" })).toBe(dialog);
  });

  it("the buyer returns and Still Pro is confirmed: the panel closes and Settings shows Still Pro", async () => {
    const f = await host({ signedIn: false, before: "locked" });
    render(OptionsApp);
    const dialog = await signInFromCard();
    await waitFor(() => expect(panelButton(dialog).disabled).toBe(false));
    await fireEvent.click(panelButton(dialog));
    await waitFor(() => expect(f.pending).toMatchObject({ tabId: 7 }));
    f.set({ after: "purchased", outcome: "entitled" });
    visibility("hidden"); visibility("visible");
    await closed();
    // Owned: no Still Pro card (the sync card's tag is the signal), and no Get Still Pro anywhere.
    await waitFor(() => expect(screen.queryByRole("button", { name: "Get Still Pro" })).toBeNull());
  });

  it("the account that signed in already has Still Pro: the panel closes", async () => {
    const f = await host({ signedIn: false, before: "locked" });
    render(OptionsApp);
    await within(await region()).findByRole("button", { name: "Get Still Pro" });
    f.set({ after: "purchased", outcome: "entitled" });
    await signInFromCard();
    await closed();
    expect(f.actions()).not.toContain("createCheckout");
  });

  it("sales unavailable for the signed-in account: the panel closes and the card says so", async () => {
    const f = await host({ signedIn: false, before: "locked" });
    render(OptionsApp);
    await within(await region()).findByRole("button", { name: "Get Still Pro" });
    f.set({ available: false });
    await signInFromCard();
    await closed();
    await within(await region()).findByText("Still Pro can’t be bought here yet.");
    expect(f.actions()).not.toContain("createCheckout");
  });

  it("offline: the panel closes and the card says Still can't check right now", async () => {
    const f = await host({ signedIn: false, before: "locked" });
    render(OptionsApp);
    await within(await region()).findByRole("button", { name: "Get Still Pro" });
    f.set({ available: false });
    network(false);
    await signInFromCard();
    await closed();
    await within(await region()).findByText("Still can’t check right now.");
  });

  it("access needs verifying: the panel closes and the card asks to verify", async () => {
    const f = await host({ signedIn: false, before: "locked" });
    render(OptionsApp);
    await within(await region()).findByRole("button", { name: "Get Still Pro" });
    f.set({ after: "verification_required", outcome: "unknown" });
    await signInFromCard();
    await closed();
    await within(await region()).findByText("Still Pro needs to be verified again.");
  });

  it("checkout failed: the panel closes and the card shows the calm failure", async () => {
    const f = await host({ signedIn: false, before: "locked", checkout: { kind: "unavailable" } });
    render(OptionsApp);
    const dialog = await signInFromCard();
    await waitFor(() => expect(panelButton(dialog).disabled).toBe(false));
    await fireEvent.click(panelButton(dialog));
    await closed();
    await within(await region()).findByText("The purchase wasn’t confirmed.");
    expect(f.tabsCreate).not.toHaveBeenCalled();
    // A close sticks (#625): Try again on the card opens checkout, and the price step stays closed
    // while the page's flow waits for it.
    f.set({ checkout: { kind: "checkout-url", url: CHECKOUT_URL } });
    await fireEvent.click(within(await region()).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(f.tabsCreate).toHaveBeenCalledWith({ url: CHECKOUT_URL }));
    await flush();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    ["Cancel", (dialog: HTMLElement) => fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }))],
    ["Escape", () => fireEvent.keyDown(window, { key: "Escape" })],
    ["the dimmed area", () => fireEvent.click(screen.getByRole("button", { name: "Close sign-in" }))],
  ] as const)("%s: the panel closes, the buyer stays signed in with Get Still Pro focused, and no abandoned sign-in is reported", async (_name, close) => {
    const f = await host({ signedIn: false, before: "locked" });
    render(OptionsApp);
    const dialog = await signInFromCard();
    await waitFor(() => expect(panelButton(dialog).disabled).toBe(false));
    await close(dialog);
    await closed();
    const card = await region();
    const buy = await within(card).findByRole("button", { name: "Get Still Pro" });
    await waitFor(() => expect(document.activeElement).toBe(buy));
    expect(f.messages.filter(message => message.name === "sign_in_abandoned")).toEqual([]);
    expect(f.messages.some(message => message.name === "signed_in")).toBe(true);
    expect(f.actions()).not.toContain("createCheckout");
    // Signed in: the card's own Get Still Pro goes straight to checkout, with no panel.
    await fireEvent.click(buy);
    await waitFor(() => expect(f.tabsCreate).toHaveBeenCalledWith({ url: CHECKOUT_URL }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a sign-out while it is open closes it", async () => {
    const f = await host({ signedIn: false, before: "locked" });
    render(OptionsApp);
    const dialog = await signInFromCard();
    await waitFor(() => expect(panelButton(dialog).disabled).toBe(false));
    await fireEvent.click(screen.getAllByRole("button", { name: "Sign out" })[0]!);
    await closed();
    expect(f.actions()).not.toContain("createCheckout");
  });

  it("signed in already, Get Still Pro goes straight to checkout with no panel", async () => {
    const f = await host({ before: "locked" });
    render(OptionsApp);
    await fireEvent.click(await within(await region()).findByRole("button", { name: "Get Still Pro" }));
    await waitFor(() => expect(f.tabsCreate).toHaveBeenCalledWith({ url: CHECKOUT_URL }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("the restore and settings-sync sign-ins close on success as before", async () => {
    await host({ signedIn: false, before: "locked" });
    render(OptionsApp);
    const card = await region();
    await within(card).findByRole("button", { name: "Get Still Pro" });
    await fireEvent.click(within(card).getByRole("button", { name: "Restore purchase" }));
    const consent = await screen.findByRole("dialog", { name: "Your email is only for sign-in" });
    await fireEvent.click(within(consent).getByRole("button", { name: "Continue" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign in to restore Still Pro" });
    await fireEvent.input(within(dialog).getByLabelText("Email address"), { target: { value: "fixture@still.test" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Send code" }));
    await fireEvent.input(await within(dialog).findByLabelText("6\u2011digit code"), { target: { value: "123456" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Verify code" }));
    await closed();
    expect(screen.queryByRole("dialog", { name: "Get Still Pro" })).toBeNull();
  });

  // The coordinator's race review (#613 D, P1): after a real sign-in the background marks the new
  // account's evidence unknown until its reconcile lands, so access briefly reads "verify again".
  // That is Still still checking: the step stays, busy, and then offers Get Still Pro or closes.
  it.each([
    ["locked", "the step offers Get Still Pro"],
    ["purchased", "the step closes: the account owns Still Pro"],
  ] as const)("locked → verify again → %s across the sign-in: %s", async (after, _outcome) => {
    const f = await host({ signedIn: false, before: "locked", after, outcome: after === "purchased" ? "entitled" : "not-entitled" });
    render(OptionsApp);
    const card = await region();
    await fireEvent.click(await within(card).findByRole("button", { name: "Get Still Pro" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign In to get Still Pro" });
    await fireEvent.input(within(dialog).getByLabelText("Email address"), { target: { value: "fixture@still.test" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Send code" }));
    await fireEvent.input(await within(dialog).findByLabelText("6\u2011digit code"), { target: { value: "123456" } });
    // The sign-in invalidates the access context: the page already reads "verify again" when the
    // new account arrives, and the account's own re-check (its reconcile) is still running.
    await f.lapse();
    await within(card).findByText("Still Pro needs to be verified again.");
    const release = f.holdReconcile();
    await fireEvent.click(within(dialog).getByRole("button", { name: "Verify code" }));
    expect(await priceStep()).toBe(dialog);
    await waitFor(() => expect(f.actions()).toContain("reconcile"));
    await flush(); await flush();
    expect(screen.getByRole("dialog", { name: "Get Still Pro" })).toBe(dialog);
    expect(panelButton(dialog).disabled).toBe(true);
    expect(panelButton(dialog).getAttribute("aria-busy")).toBe("true");
    release();
    if (after === "locked") {
      await waitFor(() => expect(panelButton(dialog).disabled).toBe(false));
      expect(screen.getByRole("dialog", { name: "Get Still Pro" })).toBe(dialog);
    } else {
      await closed();
    }
    expect(f.actions()).not.toContain("createCheckout");
  });

  // P2: a buyer who leaves the tab while the step shows comes back to it, not to a closed panel.
  it("hidden while its known none goes stale, the step waits (busy) and is offered again on return", async () => {
    const f = await host({ signedIn: false, before: "locked" });
    render(OptionsApp);
    const dialog = await signInFromCard();
    await waitFor(() => expect(panelButton(dialog).disabled).toBe(false));
    visibility("hidden");
    await f.lapse();
    await flush();
    expect(screen.getByRole("dialog", { name: "Get Still Pro" })).toBe(dialog);
    expect(panelButton(dialog).disabled).toBe(true);
    visibility("visible");
    await waitFor(() => expect(panelButton(dialog).disabled).toBe(false));
    expect(screen.getByRole("dialog", { name: "Get Still Pro" })).toBe(dialog);
  });

  it("a stale known none whose renewal does not confirm it closes the step, and the card asks to verify", async () => {
    const f = await host({ signedIn: false, before: "locked" });
    render(OptionsApp);
    const dialog = await signInFromCard();
    await waitFor(() => expect(panelButton(dialog).disabled).toBe(false));
    f.set({ after: "verification_required", outcome: "unknown" });
    await f.lapse();
    await closed();
    await within(await region()).findByText("Still Pro needs to be verified again.");
  });

  // P3a: closing while the card offers no Get Still Pro (waiting for checkout) puts focus on the
  // Still Pro card, never on the page's body.
  it("Escape while waiting for checkout closes the step with focus on the Still Pro card", async () => {
    const f = await host({ signedIn: false, before: "locked" });
    render(OptionsApp);
    const dialog = await signInFromCard();
    await waitFor(() => expect(panelButton(dialog).disabled).toBe(false));
    await fireEvent.click(panelButton(dialog));
    await waitFor(() => expect(f.pending).toMatchObject({ tabId: 7 }));
    await waitFor(() => expect(panelButton(dialog).textContent?.trim()).toBe("Waiting for checkout…"));
    await fireEvent.keyDown(window, { key: "Escape" });
    await closed();
    const card = await region();
    await waitFor(() => expect(document.activeElement).toBe(card));
    expect(card.getAttribute("tabindex")).toBe("-1");
  });
});
