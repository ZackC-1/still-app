import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FEATURE_REGISTRY, type AccessState, type BenefitAccessSnapshot } from "@still/shared-types";
import { initialAccessSnapshot, ACCESS_BENEFITS } from "@still/core/entitlement";
import type { AccessRecheck, CheckoutReconcileOutcome } from "@still/core/ui";
import type { WebCheckoutOutcome } from "@still/core/sync";
import {
  BROWSER_PRO_AVAILABLE_ACTION,
  BROWSER_PRO_SESSION_KIND,
  KEEP_ALIVE_LIMIT,
  KEEP_ALIVE_MS,
  RECONNECT_GRACE_MS,
  RECONNECT_RETRY_MS,
  VISIBLE_RECHECK_SPACING_MS,
  askCheckoutAvailable,
  CHECKOUT_TAB_MARK_KEY,
  extensionCheckoutTabs,
  sessionPendingStore,
  createBrowserPro,
  type BrowserProDeps,
  type CheckoutPendingLike,
  type BrowserProState,
} from "../browser-pro.js";
import type { BrowserProOwnership } from "@still/core/ui/v3/pro-access-verdict";
import { CHECKOUT_AVAILABLE_ACTION } from "../checkout-availability.js";
import { SESSION_MESSAGE_KIND } from "../session-messages.js";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const OPERATION = "aabbccdd-1111-4111-8111-111111111111";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function access(state: AccessState, override: Partial<Record<string, AccessState>> = {}): BenefitAccessSnapshot {
  const value = initialAccessSnapshot({ paidMode: true, supported: new Set(ACCESS_BENEFITS) });
  return { ...value, states: Object.fromEntries(Object.entries(value.states).map(([id, prior]) =>
    [id, override[id] ?? (FEATURE_REGISTRY.some(row => row.id === id && row.tier === "pro") ? state : prior)])) as BenefitAccessSnapshot["states"] };
}

function page(initial: DocumentVisibilityState = "visible") {
  const listeners = new Set<() => void>();
  const focusListeners = new Set<() => void>();
  const value = {
    visibilityState: initial,
    addEventListener: vi.fn((_type: string, listener: () => void) => { listeners.add(listener); }),
    removeEventListener: vi.fn((_type: string, listener: () => void) => { listeners.delete(listener); }),
    show(state: DocumentVisibilityState) { value.visibilityState = state; for (const listener of [...listeners]) listener(); },
    listeners,
    /** The page's window. */
    window: {
      addEventListener: vi.fn((_type: string, listener: () => void) => { focusListeners.add(listener); }),
      removeEventListener: vi.fn((_type: string, listener: () => void) => { focusListeners.delete(listener); }),
    },
    focus() { for (const listener of [...focusListeners]) listener(); },
    focusListeners,
  };
  return value;
}

const PERMISSION_ORIGIN = "33333333-3333-4333-8333-333333333333";

function harness(options: {
  recheck?: AccessState; outcome?: CheckoutReconcileOutcome; available?: boolean; checkout?: WebCheckoutOutcome; tab?: number | undefined;
  record?: { value: CheckoutPendingLike | null }; openTabs?: Set<number>;
  claimCompletion?: BrowserProDeps["claimCompletion"];
  observeCheckoutReturn?: BrowserProDeps["observeCheckoutReturn"];
} = {}) {
  let clock = 1_000_000;
  const visible = page();
  // The browser's network signal: navigator.onLine and the window's "online" event.
  let isOnline = true;
  const networkListeners = new Set<() => void>();
  const network = {
    addEventListener: vi.fn((_type: string, listener: () => void) => { networkListeners.add(listener); }),
    removeEventListener: vi.fn((_type: string, listener: () => void) => { networkListeners.delete(listener); }),
  };
  let next = { access: access(options.recheck ?? "locked"), outcome: options.outcome ?? "not-entitled" as CheckoutReconcileOutcome };
  const controller = {
    userId: ACCOUNT as string | null,
    signInOpen: false,
    canSignIn: true,
    openSignIn: vi.fn(),
    recheckAccess: vi.fn(async (): Promise<AccessRecheck> => next),
  };
  const checkout = {
    createCheckout: vi.fn(async (): Promise<WebCheckoutOutcome> => options.checkout ?? { kind: "checkout-url", url: "https://checkout.invalid/x", operationId: OPERATION }),
    openCheckoutTab: vi.fn(async (_url: string) => ("tab" in options ? options.tab : 7)),
  };
  // The background's one checkout-pending record, shared by every page using this store.
  const record = options.record ?? { value: null as CheckoutPendingLike | null };
  const pending = {
    read: vi.fn(async () => record.value),
    write: vi.fn(async (value: CheckoutPendingLike | null) => { record.value = value; }),
  };
  const open = options.openTabs ?? new Set<number>();
  const tabs = {
    focus: vi.fn(async (r: { startedAt: number; tabId: number }) => open.has(r.tabId)),
    remember: vi.fn(async (_r: { startedAt: number; tabId: number }) => {}),
    close: vi.fn(async (tabId: number) => { open.delete(tabId); }),
  };
  checkout.openCheckoutTab.mockImplementation(async (_url: string) => {
    const tab = "tab" in options ? options.tab : 7 + open.size;
    if (tab !== undefined) open.add(tab);
    return tab;
  });
  const available = vi.fn(async () => options.available ?? true);
  const states: BrowserProState[] = [];
  const analytics = { track: vi.fn() };
  const claimCompletion = options.claimCompletion ?? vi.fn(async () => false);
  const backgroundClaim: NonNullable<BrowserProDeps["claimCompletion"]> = async (operationId, startedAt, returned, origin) => {
    if (!await claimCompletion(operationId, startedAt, returned, origin)) return false;
    if (returned) analytics.track("checkout_returned", { outcome: "success" });
    analytics.track("purchase_completed", { purchase_origin: "web", product: "still-pro-v3" });
    return true;
  };
  const deps: BrowserProDeps = { controller, checkout, available, pending, tabs, analytics, page: visible as unknown as BrowserProDeps["page"],
    focus: visible.window as unknown as BrowserProDeps["focus"], now: () => clock,
    claimCompletion: backgroundClaim,
    observeCheckoutReturn: options.observeCheckoutReturn ?? (async () => ({
      permissionOrigin: PERMISSION_ORIGIN,
      reportUnknown: () => analytics.track("checkout_returned", { outcome: "unknown" }),
    })),
    online: () => isOnline, network: network as unknown as BrowserProDeps["network"] };
  const flow = createBrowserPro(deps, state => states.push(state));
  return {
    flow, controller, checkout, available, page: visible, states, pending, tabs, record, open, analytics, claimCompletion,
    get state() { return flow.state; },
    advance(ms: number) { clock += ms; },
    networkListeners,
    offline() { isOnline = false; },
    reconnect() { isOnline = true; for (const listener of [...networkListeners]) listener(); },
    answer(state: AccessState, outcome: CheckoutReconcileOutcome = "not-entitled") { next = { access: access(state), outcome }; },
    observe(ownership: BrowserProOwnership, userId: string | null = ACCOUNT) {
      controller.userId = userId;
      flow.observe({ userId, signInOpen: controller.signInOpen, ownership });
    },
  };
}

const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

describe("browser purchase measurement", () => {
  it("reports a real checkout-tab return once with an unknown outcome, never inferred success", async () => {
    const h = harness();
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    h.page.show("hidden");
    h.page.show("visible"); h.page.focus(); await settle();
    expect(h.analytics.track.mock.calls.filter(([name]) => name === "checkout_returned")).toEqual([
      ["checkout_returned", { outcome: "unknown" }],
    ]);
    h.page.focus(); await settle();
    expect(h.analytics.track.mock.calls.filter(([name]) => name === "checkout_returned")).toHaveLength(1);
    expect(h.analytics.track.mock.calls.some(([name]) => name === "purchase_completed")).toBe(false);
    h.flow.stop();
  });

  it("confirms the exact paid return even if reconcile removes the pending record first", async () => {
    const claim = vi.fn(async (operationId: string) => operationId === OPERATION);
    const h = harness({ claimCompletion: claim });
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    h.page.show("hidden");
    h.controller.recheckAccess.mockImplementation(async () => {
      h.record.value = null;
      h.observe("owned");
      return { access: access("purchased"), outcome: "entitled" };
    });
    h.page.show("visible"); h.page.focus(); await settle();
    h.observe("owned"); await settle();
    expect(claim).toHaveBeenCalledExactlyOnceWith(OPERATION, 1_000_000, true, PERMISSION_ORIGIN);
    expect(h.analytics.track.mock.calls.slice(3)).toEqual([
      ["checkout_returned", { outcome: "success" }],
      ["purchase_completed", { purchase_origin: "web", product: "still-pro-v3" }],
    ]);
    h.flow.stop();
  });

  it("an unknown return can later confirm the exact paid operation once", async () => {
    let paid = false;
    const h = harness({ claimCompletion: async (operationId) => paid && operationId === OPERATION });
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    h.page.show("hidden"); h.page.show("visible"); await settle();
    h.record.value = null;
    paid = true;
    h.observe("owned");
    h.observe("owned"); await settle();
    expect(h.analytics.track.mock.calls.slice(3)).toEqual([
      ["checkout_returned", { outcome: "unknown" }],
      ["purchase_completed", { purchase_origin: "web", product: "still-pro-v3" }],
    ]);
    h.flow.stop();
  });

  it("does not backfill a return that began while sharing was off", async () => {
    let sharing = false;
    const claimCompletion = vi.fn(async () => true);
    const observeCheckoutReturn = vi.fn(async () => sharing
      ? { permissionOrigin: PERMISSION_ORIGIN, reportUnknown: vi.fn() } : null);
    const h = harness({ claimCompletion, observeCheckoutReturn });
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    h.page.show("hidden");
    h.controller.recheckAccess.mockImplementation(async () => {
      sharing = true;
      h.observe("owned");
      return { access: access("purchased"), outcome: "entitled" };
    });
    h.page.show("visible"); await settle();
    h.page.focus(); await settle();
    expect(h.state.purchase).toBe("idle");
    expect(observeCheckoutReturn).toHaveBeenCalledOnce();
    expect(claimCompletion).not.toHaveBeenCalled();
    expect(h.analytics.track.mock.calls.map(([name]) => name)).not.toContain("checkout_returned");
    h.flow.stop();
  });

  it("claims late proof on focus when committed ownership already arrived before the return", async () => {
    let paid = false;
    const claim = vi.fn(async (operationId: string) => paid && operationId === OPERATION);
    const h = harness({ claimCompletion: claim });
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    h.page.show("hidden");
    h.observe("owned");
    h.page.show("visible"); await settle();
    expect(h.analytics.track.mock.calls.slice(3)).toEqual([
      ["checkout_returned", { outcome: "unknown" }],
    ]);
    const rechecks = h.controller.recheckAccess.mock.calls.length;
    paid = true;
    h.page.focus(); h.page.focus(); await settle();
    expect(h.controller.recheckAccess).toHaveBeenCalledTimes(rechecks);
    expect(claim).toHaveBeenCalledTimes(2);
    expect(h.analytics.track.mock.calls.slice(4)).toEqual([
      ["purchase_completed", { purchase_origin: "web", product: "still-pro-v3" }],
    ]);
    h.flow.stop();
  });

  it("does not report a success when the account changes or Restore finds ownership", async () => {
    const restored = harness();
    restored.observe("none"); await settle();
    restored.flow.buy(); await settle();
    restored.answer("purchased", "entitled");
    restored.flow.restore(); await settle();
    restored.observe("owned"); await settle();
    expect(count(restored, "purchase_completed")).toBe(0);
    restored.flow.stop();

    const replaced = harness();
    replaced.observe("none"); await settle();
    replaced.flow.buy(); await settle();
    let resolve!: (value: AccessRecheck) => void;
    replaced.controller.recheckAccess.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    replaced.page.show("hidden"); replaced.page.show("visible"); await settle();
    replaced.observe("none", OTHER);
    resolve({ access: access("purchased"), outcome: "entitled" }); await settle();
    replaced.observe("owned", OTHER);
    expect(count(replaced, "purchase_completed")).toBe(0);
    expect(count(replaced, "checkout_returned")).toBe(0);
    replaced.flow.stop();
  });

  it("ownership from another purchase cannot confirm the local unpaid checkout", async () => {
    const h = harness();
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    h.page.show("hidden");
    h.answer("purchased", "entitled");
    h.page.show("visible"); await settle();
    h.observe("owned"); await settle();
    expect(h.analytics.track.mock.calls.slice(3)).toEqual([
      ["checkout_returned", { outcome: "unknown" }],
    ]);
    h.flow.stop();
  });

  it("two Settings pages share one stable operation even with different opening times", async () => {
    const claimed = new Map<string, number>();
    const claim = vi.fn(async (operationId: string, startedAt: number) => {
      if (claimed.has(operationId)) return false;
      claimed.set(operationId, startedAt);
      return true;
    });
    const first = harness({ claimCompletion: claim });
    const second = harness({ claimCompletion: claim });
    second.advance(100);
    for (const h of [first, second]) {
      h.observe("none"); await settle();
      h.flow.buy(); await settle();
      h.page.show("hidden");
      h.answer("purchased", "entitled");
    }
    first.page.show("visible"); second.page.show("visible"); await settle();
    expect(claim.mock.calls).toEqual([
      [OPERATION, 1_000_000, true, PERMISSION_ORIGIN],
      [OPERATION, 1_000_100, true, PERMISSION_ORIGIN],
    ]);
    expect(claimed.size).toBe(1);
    expect(count(first, "purchase_completed") + count(second, "purchase_completed")).toBe(1);
    expect([...first.analytics.track.mock.calls, ...second.analytics.track.mock.calls]
      .filter(([name, props]) => name === "checkout_returned" && props.outcome === "success")).toHaveLength(1);
    first.flow.stop(); second.flow.stop();
  });

  const count = (h: ReturnType<typeof harness>, event: string) =>
    h.analytics.track.mock.calls.filter(([name]) => name === event).length;

  it("reports one return per checkout even when the page hides again while the return's re-check runs", async () => {
    const h = harness();
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    let resolve!: (value: AccessRecheck) => void;
    h.controller.recheckAccess.mockImplementation(() => new Promise(r => { resolve = r; }));
    h.page.show("hidden"); h.page.show("visible"); await settle();
    expect(h.state.purchase).toBe("waiting"); // the return's re-check has not answered yet
    h.page.show("hidden"); h.page.show("visible"); await settle();
    resolve({ access: access("locked"), outcome: "not-entitled" }); await settle();
    expect(count(h, "checkout_returned")).toBe(1);
    h.flow.stop();
  });

  it("a return whose re-check fails ends the wait and is reported once", async () => {
    const h = harness();
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    h.controller.recheckAccess.mockRejectedValue(new Error("worker gone"));
    h.page.show("hidden"); h.page.show("visible"); await settle();
    expect(h.state.purchase).toBe("idle");
    h.page.show("hidden"); h.page.show("visible"); await settle();
    h.page.show("hidden"); h.page.show("visible"); await settle();
    expect(count(h, "checkout_returned")).toBe(1);
    h.flow.stop();
  });

  it("bringing an existing checkout tab forward again reports no new start or return", async () => {
    const h = harness();
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    h.page.show("hidden"); h.page.show("visible"); await settle();
    h.flow.buy(); await settle(); // the same checkout tab comes forward
    expect(h.state.purchase).toBe("waiting");
    h.page.show("hidden"); h.page.show("visible"); await settle();
    expect(count(h, "purchase_started")).toBe(1);
    expect(count(h, "checkout_returned")).toBe(1);
    // A checkout tab that another settings page opened: this page recorded no start for it.
    const other = harness({ record: { value: { startedAt: 5, tabId: 3 } }, openTabs: new Set([3]) });
    other.observe("none"); await settle();
    other.flow.buy(); await settle();
    expect(other.tabs.focus).toHaveBeenCalledWith({ startedAt: 5, tabId: 3 });
    other.page.show("hidden"); other.page.show("visible"); await settle();
    expect(other.analytics.track).not.toHaveBeenCalled();
    h.flow.stop(); other.flow.stop();
  });

  it("counts a new checkout attempt once; focusing its existing tab is not another start or sale", async () => {
    const h = harness();
    h.observe("none"); await settle();
    h.flow.buy(); h.flow.buy(); await settle();
    expect(h.analytics.track.mock.calls).toEqual([
      ["purchase_started", { purchase_origin: "web", product: "still-pro-v3" }],
      ["checkout_handoff", { stage: "url_ready" }],
      ["checkout_handoff", { stage: "tab_opened" }],
    ]);
    h.page.focus(); await settle();
    h.flow.buy(); await settle();
    expect(h.checkout.createCheckout).toHaveBeenCalledOnce();
    expect(h.analytics.track).toHaveBeenCalledTimes(3);
    h.observe("owned"); await settle();
    // Access can come from an existing or cross-device right: it cannot certify a new sale.
    expect(h.analytics.track).toHaveBeenCalledTimes(3);
    h.flow.stop();
  });

  it("does not report starts for signed-out or unavailable checkout", async () => {
    const h = harness({ available: false });
    h.observe("none", null); await settle();
    h.flow.buy(); await settle();
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    expect(h.analytics.track).not.toHaveBeenCalled();
    h.flow.stop();
  });

  it("reports a bounded failure reason and remains usable when analytics throws", async () => {
    const h = harness({ checkout: { kind: "unavailable" } });
    h.observe("none"); await settle();
    h.analytics.track.mockImplementation(() => { throw new Error("measurement unavailable"); });
    h.flow.buy(); await settle();
    expect(h.state.purchase).toBe("failed");
    expect(h.analytics.track.mock.calls).toEqual([
      ["purchase_started", { purchase_origin: "web", product: "still-pro-v3" }],
      ["purchase_failed", { purchase_origin: "web", product: "still-pro-v3", reason: "unknown" }],
    ]);
    h.flow.stop();
  });

  it("reports Restore independently of a purchase, using its fresh access answer", async () => {
    const h = harness({ recheck: "purchased", outcome: "entitled" });
    h.observe("owned"); await settle();
    h.flow.restore(); h.flow.restore(); await settle();
    expect(h.analytics.track.mock.calls).toEqual([
      ["restore_started", { purchase_origin: "web" }],
      ["restore_completed", { purchase_origin: "web", outcome: "restored" }],
    ]);
    h.flow.stop();
  });

  it("drops an old account's asynchronous failure after an account switch", async () => {
    const h = harness();
    let resolve!: (value: WebCheckoutOutcome) => void;
    h.checkout.createCheckout.mockImplementation(() => new Promise(r => { resolve = r; }));
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    h.observe("none", OTHER); await settle();
    resolve({ kind: "unavailable" }); await settle();
    expect(h.analytics.track.mock.calls).toEqual([
      ["purchase_started", { purchase_origin: "web", product: "still-pro-v3" }],
    ]);
    h.flow.stop();
  });
});

describe("askCheckoutAvailable", () => {
  it("speaks the session kind and the background's action name", () => {
    expect(BROWSER_PRO_SESSION_KIND).toBe(SESSION_MESSAGE_KIND);
    expect(BROWSER_PRO_AVAILABLE_ACTION).toBe(CHECKOUT_AVAILABLE_ACTION);
  });

  it.each([[true, true], [false, false], [undefined, false], ["true", false], [{ allowed: true }, false]] as const)("reply %j → %s", async (reply, expected) => {
    const sendMessage = vi.fn(async () => reply);
    expect(await askCheckoutAvailable({ sendMessage })).toBe(expected);
    expect(sendMessage).toHaveBeenCalledWith({ kind: SESSION_MESSAGE_KIND, action: CHECKOUT_AVAILABLE_ACTION });
  });

  it("a torn worker is no", async () => {
    expect(await askCheckoutAvailable({ sendMessage: async () => { throw new Error("gone"); } })).toBe(false);
  });
});

describe("checkout tabs and the pending record", () => {
  function tabsApi(options: { mark?: unknown; gone?: boolean; windows?: boolean } = {}) {
    const session: Record<string, unknown> = options.mark === undefined ? {} : { [CHECKOUT_TAB_MARK_KEY]: options.mark };
    const api = {
      storage: { session: { get: vi.fn(async (key: string) => (key in session ? { [key]: session[key] } : {})),
        set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(session, items); }) } },
      tabs: {
        get: vi.fn(async (tabId: number) => { if (options.gone) throw new Error(`No tab with id: ${tabId}`); return { windowId: 2 }; }),
        update: vi.fn(async () => ({})),
        remove: vi.fn(async () => {}),
      },
      ...(options.windows === false ? {} : { windows: { update: vi.fn(async () => ({})) } }),
    };
    return { api, session };
  }

  it("focuses only a tab this browser session opened for that very record", async () => {
    const record = { startedAt: 5, tabId: 7 };
    const ours = tabsApi({ mark: record });
    expect(await extensionCheckoutTabs(ours.api).focus(record)).toBe(true);
    expect(ours.api.tabs.update).toHaveBeenCalledWith(7, { active: true });
    expect(ours.api.windows?.update).toHaveBeenCalledWith(2, { focused: true });
    for (const mark of [undefined, { startedAt: 5, tabId: 8 }, { startedAt: 6, tabId: 7 }]) {
      const other = tabsApi({ mark });
      expect(await extensionCheckoutTabs(other.api).focus(record)).toBe(false);
      expect(other.api.tabs.update).not.toHaveBeenCalled();
    }
    expect(await extensionCheckoutTabs(tabsApi({ mark: record, gone: true }).api).focus(record)).toBe(false);
    // Firefox for Android: no windows API, the tab still comes forward.
    expect(await extensionCheckoutTabs(tabsApi({ mark: record, windows: false }).api).focus(record)).toBe(true);
  });

  it("remembers what it opened and closes quietly", async () => {
    const h = tabsApi();
    const tabs = extensionCheckoutTabs(h.api);
    await tabs.remember({ startedAt: 5, tabId: 7 });
    expect(h.session[CHECKOUT_TAB_MARK_KEY]).toEqual({ startedAt: 5, tabId: 7 });
    h.api.tabs.remove.mockRejectedValueOnce(new Error("gone"));
    await expect(tabs.close(7)).resolves.toBeUndefined();
  });

  it("reads and writes the record through the session protocol, awaited", async () => {
    const sendMessage = vi.fn(async (message: { action?: string }) =>
      message.action === "getState" ? { userId: ACCOUNT, checkoutPending: { startedAt: 1, tabId: 2 } } : "ok");
    const store = sessionPendingStore({ sendMessage });
    expect(await store.read()).toEqual({ startedAt: 1, tabId: 2 });
    await store.write({ startedAt: 3 });
    expect(sendMessage).toHaveBeenLastCalledWith({ kind: SESSION_MESSAGE_KIND, action: "setCheckoutPending", pending: { startedAt: 3 } });
    expect(await sessionPendingStore({ sendMessage: async () => { throw new Error("torn"); } }).read()).toBeNull();
  });
});

describe("the browser Still Pro flow", () => {
  it("asks about Buy once per account, only while access is known none", async () => {
    const h = harness();
    h.observe("verify"); h.observe("checking"); await settle();
    expect(h.available).not.toHaveBeenCalled();
    h.observe("none"); h.observe("none"); await settle();
    expect(h.available).toHaveBeenCalledOnce();
    expect(h.state.channel).toBe("ready");
    // The page-open re-check belongs to the controller's setup, not to the card's first look.
    expect(h.controller.recheckAccess).not.toHaveBeenCalled();
  });

  it("a no from the background leaves the channel unavailable", async () => {
    const h = harness({ available: false });
    h.observe("none"); await settle();
    expect(h.state.channel).toBe("unavailable");
  });

  it("signed out and known none asks about Get Still Pro once, re-checks nothing and never buys (ISS-0030)", async () => {
    const h = harness();
    h.observe("verify", null); h.observe("checking", null); await settle();
    expect(h.available).not.toHaveBeenCalled();
    h.observe("none", null); h.observe("none", null); await settle();
    expect(h.available).toHaveBeenCalledOnce();
    expect(h.state.channel).toBe("ready");
    expect(h.controller.recheckAccess).not.toHaveBeenCalled();
    h.flow.buy(); await settle();
    expect(h.checkout.createCheckout).not.toHaveBeenCalled();
  });

  it("signing in after a signed-out answer forgets it, re-checks, and asks again for the account", async () => {
    const h = harness({ available: true });
    h.observe("none", null); await settle();
    expect(h.state.channel).toBe("ready");
    h.available.mockResolvedValueOnce(false);
    h.observe("none", ACCOUNT); await settle();
    expect(h.controller.recheckAccess).toHaveBeenCalledOnce();
    expect(h.available).toHaveBeenCalledTimes(2);
    expect(h.state.channel).toBe("unavailable"); // the account's own answer, not the signed-out one
  });

  it("a signed-out answer still in flight when someone signs in is dropped", async () => {
    let release!: (value: boolean) => void;
    const h = harness();
    h.available.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = resolve; }));
    h.observe("none", null); await settle();
    expect(h.state.channel).toBe("checking");
    h.available.mockResolvedValueOnce(false);
    h.observe("none", ACCOUNT); await settle();
    release(true); await settle();
    expect(h.state.channel).toBe("unavailable");
  });

  it("re-checks when someone signs in on this page, and forgets the old account's answers", async () => {
    const h = harness();
    h.observe("verify", null); await settle();
    expect(h.controller.recheckAccess).not.toHaveBeenCalled();
    h.observe("verify", ACCOUNT); await settle();
    expect(h.controller.recheckAccess).toHaveBeenCalledOnce();
    expect(h.state.channel).toBe("ready"); // the re-check read "none", so Buy was asked about
    h.observe("none", OTHER); await settle();
    expect(h.controller.recheckAccess).toHaveBeenCalledTimes(2);
    expect(h.available).toHaveBeenCalledTimes(2);
  });

  it("re-checks when the page is shown again, spaced, and not for an owner", async () => {
    const h = harness();
    h.observe("verify"); await settle();
    h.page.show("hidden"); h.page.show("visible"); await settle();
    expect(h.controller.recheckAccess).toHaveBeenCalledOnce();
    h.advance(VISIBLE_RECHECK_SPACING_MS - 1);
    h.page.show("hidden"); h.page.show("visible"); await settle();
    expect(h.controller.recheckAccess).toHaveBeenCalledOnce();
    h.advance(1);
    h.page.show("hidden"); h.page.show("visible"); await settle();
    expect(h.controller.recheckAccess).toHaveBeenCalledTimes(2);
    expect(VISIBLE_RECHECK_SPACING_MS).toBeGreaterThanOrEqual(30_000);
    h.observe("owned");
    h.advance(VISIBLE_RECHECK_SPACING_MS * 4);
    h.page.show("hidden"); h.page.show("visible"); await settle();
    expect(h.controller.recheckAccess).toHaveBeenCalledTimes(2);
  });

  it("a page shown again asks about Buy again behind the current answer, so a switched-off sale hides Buy", async () => {
    const h = harness();
    h.observe("none"); await settle();
    expect(h.state.channel).toBe("ready");
    h.available.mockResolvedValue(false);
    const published: string[] = [];
    h.advance(VISIBLE_RECHECK_SPACING_MS);
    const before = h.states.length;
    h.page.show("hidden"); h.page.show("visible"); await settle();
    for (const state of h.states.slice(before)) published.push(state.channel);
    expect(h.available).toHaveBeenCalledTimes(2);
    expect(h.state.channel).toBe("unavailable");
    expect(published).not.toContain("checking"); // no flash while it asks
  });

  it("renews a visible known none before it lapses, for a bounded allowance that showing the page restarts", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.observe("none"); await settle();
    for (let i = 0; i < KEEP_ALIVE_LIMIT + 3; i++) { await vi.advanceTimersByTimeAsync(KEEP_ALIVE_MS); }
    expect(h.controller.recheckAccess).toHaveBeenCalledTimes(KEEP_ALIVE_LIMIT);
    // Hidden stops it. Shown again re-checks once and the renewal allowance starts again (ISS-0072).
    h.page.show("hidden");
    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_MS * 3);
    expect(h.controller.recheckAccess).toHaveBeenCalledTimes(KEEP_ALIVE_LIMIT);
    h.advance(VISIBLE_RECHECK_SPACING_MS);
    h.page.show("visible"); await settle();
    expect(h.controller.recheckAccess).toHaveBeenCalledTimes(KEEP_ALIVE_LIMIT + 1);
    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_MS * 3);
    expect(h.controller.recheckAccess).toHaveBeenCalledTimes(KEEP_ALIVE_LIMIT + 4);
    // Another account signing in runs its sign-in check and renews its own known none.
    h.observe("none", OTHER); await settle();
    expect(h.controller.recheckAccess).toHaveBeenCalledTimes(KEEP_ALIVE_LIMIT + 5);
  });

  describe("an open page whose owned answer goes stale (ISS-0077)", () => {
    it("re-checks at once when owned turns into verify again, showing renewing meanwhile", async () => {
      const h = harness({ recheck: "purchased" });
      h.observe("owned"); await settle();
      h.controller.recheckAccess.mockClear();
      // The background's account evidence lapsed; the page should ask again, not say "verify again".
      h.observe("verify");
      expect(h.state.renewing).toBe(true);
      expect(h.controller.recheckAccess).toHaveBeenCalledOnce();
      await settle();
      expect(h.state.renewing).toBe(false);
      h.observe("owned"); await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledOnce();
    });

    it("leaves verify again only when the re-check does not confirm owned, and does not loop", async () => {
      const h = harness({ recheck: "verification_required" });
      h.observe("owned"); await settle();
      h.controller.recheckAccess.mockClear();
      h.observe("verify"); await settle();
      // A second fresh check decides, then the stale owned answer is given up.
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(2);
      expect(h.state.renewing).toBe(false);
      h.observe("verify"); await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(2);
    });

    it("showing the page again with a stale owned answer renews it once", async () => {
      const h = harness({ recheck: "purchased" });
      h.observe("owned"); await settle();
      h.page.show("hidden");
      h.observe("verify"); await settle();
      expect(h.controller.recheckAccess).not.toHaveBeenCalled();
      h.page.show("visible"); await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledOnce();
    });

    it("another account's sign-in forgets the previous account's owned answer", async () => {
      const h = harness({ recheck: "locked" });
      h.observe("owned"); await settle();
      h.observe("verify", OTHER); await settle();
      // The switch runs the sign-in check; the stale owned answer of the other account is not renewed.
      expect(h.controller.recheckAccess).toHaveBeenCalledOnce();
      expect(h.state.renewing).toBe(false);
    });
  });

  describe("an open page whose known none goes stale (ISS-0072)", () => {
    it("left visible for twenty minutes keeps renewing it, past the old ten-renewal cap", async () => {
      vi.useFakeTimers();
      const h = harness();
      h.observe("none"); await settle();
      const ticks = Math.ceil((20 * 60_000) / KEEP_ALIVE_MS);
      for (let i = 0; i < ticks; i++) await vi.advanceTimersByTimeAsync(KEEP_ALIVE_MS);
      // One renewal every 45 s, each well inside the minute the "known none" evidence lasts.
      expect(ticks).toBeGreaterThan(10);
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(ticks);
      expect(h.states.some(state => state.renewing)).toBe(false);
    });

    it("re-checks at once when it turns into verify again, showing renewing meanwhile", async () => {
      const h = harness();
      h.observe("none"); await settle();
      h.controller.recheckAccess.mockClear();
      // A sync, a sign-in refresh or the end of a checkout replaced the evidence.
      h.observe("verify");
      expect(h.state.renewing).toBe(true);
      expect(h.controller.recheckAccess).toHaveBeenCalledOnce();
      await settle();
      expect(h.state.renewing).toBe(false);
      h.observe("none"); await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledOnce();
    });

    it("leaves verify again only when that re-check does not confirm none, and does not loop", async () => {
      const h = harness();
      h.observe("none"); await settle();
      h.controller.recheckAccess.mockClear();
      h.answer("verification_required", "unknown");
      h.observe("verify"); await settle();
      h.observe("verify"); await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(2); // the renewal and its one fresh retry
      expect(h.state.renewing).toBe(false);
      const failed = harness();
      failed.observe("none"); await settle();
      failed.controller.recheckAccess.mockRejectedValueOnce(new Error("worker gone"));
      failed.answer("verification_required", "unknown"); // the fresh retry does not confirm none either
      failed.observe("verify"); await settle();
      expect(failed.state.renewing).toBe(false);
      failed.observe("verify"); await settle();
      expect(failed.controller.recheckAccess).toHaveBeenCalledTimes(2); // the renewal and its one retry
    });

    it("a renewal that joined a check already under way gets one fresh check before verify again", async () => {
      const h = harness();
      h.observe("none"); await settle();
      h.controller.recheckAccess.mockClear();
      // The joined check was stale (a token refresh landed during it); the fresh one confirms none.
      h.controller.recheckAccess.mockResolvedValueOnce({ access: access("verification_required"), outcome: "unknown" });
      h.observe("verify");
      expect(h.state.renewing).toBe(true);
      await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(2);
      expect(h.state.renewing).toBe(false);
      h.observe("none"); await settle();
      // Still remembered as a known none: a later stale answer is renewed again.
      h.observe("verify"); await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(3);
    });

    it("past the allowance it waits, then focusing the window re-checks it and restarts the allowance", async () => {
      vi.useFakeTimers();
      const h = harness();
      h.observe("none"); await settle();
      for (let i = 0; i < KEEP_ALIVE_LIMIT + 2; i++) await vi.advanceTimersByTimeAsync(KEEP_ALIVE_MS);
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(KEEP_ALIVE_LIMIT);
      h.observe("verify"); await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(KEEP_ALIVE_LIMIT);
      expect(h.state.renewing).toBe(false);
      h.page.focus();
      expect(h.state.renewing).toBe(true);
      await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(KEEP_ALIVE_LIMIT + 1);
      h.observe("none"); await settle();
      await vi.advanceTimersByTimeAsync(KEEP_ALIVE_MS * 2);
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(KEEP_ALIVE_LIMIT + 3);
    });

    it("gone stale while hidden, showing the page re-checks even inside the spacing", async () => {
      const h = harness();
      h.observe("none"); await settle();
      h.controller.recheckAccess.mockClear();
      h.page.show("hidden");
      h.observe("verify"); await settle();
      expect(h.controller.recheckAccess).not.toHaveBeenCalled();
      h.page.show("visible");
      expect(h.state.renewing).toBe(true);
      await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledOnce();
    });

    it("focus inside the spacing does not re-check a fresh known none", async () => {
      const h = harness();
      h.observe("none"); await settle();
      h.page.focus(); await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledOnce();
      h.page.focus(); await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledOnce(); // inside the spacing: nothing
      h.advance(VISIBLE_RECHECK_SPACING_MS);
      h.page.focus(); await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(2);
    });

    it("another account's verify again is not a stale known none", async () => {
      const h = harness();
      h.observe("none"); await settle();
      h.answer("verification_required", "unknown");
      h.observe("verify", OTHER); await settle();
      expect(h.state.renewing).toBe(false);
      expect(h.controller.recheckAccess).toHaveBeenCalledOnce(); // the new account's sign-in check only
    });

    it("stop removes the focus listener", () => {
      const h = harness();
      h.flow.stop();
      expect(h.page.focusListeners.size).toBe(0);
    });
  });

  describe("an offline browser (ISS-0090)", () => {
    /** Visible known none, then offline, then its answer goes stale and the re-check fails. */
    async function heldOffline() {
      const h = harness();
      h.observe("none"); await settle();
      h.controller.recheckAccess.mockClear();
      h.offline();
      h.answer("verification_required", "unknown");
      h.observe("verify"); await settle();
      return h;
    }

    it("tries the re-check, then keeps the known none: never verify again", async () => {
      const h = await heldOffline();
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(2); // the renewal and its one retry
      expect(h.state.offlineNone).toBe(true);
      expect(h.state.renewing).toBe(false);
      // Further access changes while still offline ask nothing.
      h.observe("verify"); await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(2);
      // The person returning tries again, behind the offline line (no checking flash).
      h.page.show("hidden"); h.page.show("visible");
      expect(h.state.renewing).toBe(false);
      await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(4);
      expect(h.state.offlineNone).toBe(true);
      // Another account's answer is a new one.
      h.observe("verify", OTHER); await settle();
      expect(h.state.offlineNone).toBe(false);
    });

    it("a browser that wrongly says offline still re-checks, and a server answer renews it", async () => {
      const h = harness();
      h.observe("none"); await settle();
      h.controller.recheckAccess.mockClear();
      h.offline();
      h.observe("verify"); await settle(); // the server answers none (the harness default)
      expect(h.controller.recheckAccess).toHaveBeenCalledOnce();
      expect(h.state.offlineNone).toBe(false);
      h.observe("none"); await settle();
      expect(h.state.channel).toBe("ready");
    });

    it("back online, re-checks a few times while the first requests fail, never saying verify again", async () => {
      vi.useFakeTimers();
      const h = await heldOffline();
      h.reconnect(); // the first request after reconnecting still fails
      await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(4);
      expect(h.state.offlineNone).toBe(true);
      expect(h.state.renewing).toBe(false);
      h.answer("locked", "not-entitled");
      await vi.advanceTimersByTimeAsync(RECONNECT_RETRY_MS[0]!);
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(5);
      expect(h.state.offlineNone).toBe(false);
      h.observe("none"); await settle();
      // Nothing waits any more: the remaining retries ask nothing.
      await vi.advanceTimersByTimeAsync(RECONNECT_RETRY_MS.reduce((a, b) => a + b, 0));
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(5);
    });

    it("a failed re-check well after the browser came back is a real answer: verify again", async () => {
      const h = harness();
      h.observe("none"); await settle();
      h.offline(); h.reconnect();
      h.advance(RECONNECT_GRACE_MS);
      h.answer("verification_required", "unknown");
      h.observe("verify"); await settle();
      expect(h.state.offlineNone).toBe(false);
      expect(h.state.renewing).toBe(false);
    });

    it("back online while hidden, it is renewed when the page is shown", async () => {
      const h = await heldOffline();
      h.page.show("hidden");
      h.answer("locked", "not-entitled");
      h.reconnect(); await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(2);
      h.page.show("visible"); await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(3);
      expect(h.state.offlineNone).toBe(false);
    });

    it("coming back online does not restart the renewal allowance; the person returning does", async () => {
      vi.useFakeTimers();
      const h = harness();
      h.observe("none"); await settle();
      for (let i = 0; i < KEEP_ALIVE_LIMIT + 2; i++) await vi.advanceTimersByTimeAsync(KEEP_ALIVE_MS);
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(KEEP_ALIVE_LIMIT);
      h.offline();
      h.answer("verification_required", "unknown");
      h.observe("verify"); await settle();
      h.reconnect();
      await vi.advanceTimersByTimeAsync(RECONNECT_GRACE_MS);
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(KEEP_ALIVE_LIMIT);
      h.page.focus(); await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(KEEP_ALIVE_LIMIT + 2);
    });

    it("a renewal that fails because the browser went offline meanwhile keeps the known none", async () => {
      const h = harness();
      h.observe("none"); await settle();
      h.controller.recheckAccess.mockClear();
      h.answer("verification_required", "unknown");
      const answer = h.controller.recheckAccess.getMockImplementation()!;
      h.controller.recheckAccess.mockImplementation(async () => { h.offline(); return answer(); });
      h.observe("verify"); await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(2); // the renewal and its one retry
      expect(h.state.renewing).toBe(false);
      expect(h.state.offlineNone).toBe(true);
      h.controller.recheckAccess.mockImplementation(answer);
      h.answer("locked");
      h.reconnect(); await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(3);
      expect(h.state.offlineNone).toBe(false);
    });

    it("an owned answer that goes stale offline still says verify again (ISS-0077 unchanged)", async () => {
      const h = harness();
      h.observe("owned"); await settle();
      h.offline();
      h.answer("verification_required", "unknown");
      h.observe("verify"); await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(2);
      expect(h.state.offlineNone).toBe(false);
      expect(h.state.renewing).toBe(false);
      h.observe("verify"); await settle();
      expect(h.controller.recheckAccess).toHaveBeenCalledTimes(2);
    });

    it("Restore offline on an account that never bought fails and changes nothing else", async () => {
      const h = harness();
      h.observe("none"); await settle();
      expect(h.state.channel).toBe("ready");
      h.offline();
      // The reconcile could not reach the server; the access read still holds the known none.
      h.answer("locked", "unknown");
      h.flow.restore(); await settle();
      expect(h.state.restore?.state).toBe("failed");
      expect(h.state.channel).toBe("ready");
      expect(h.state.purchase).toBe("idle");
      expect(h.state.offlineNone).toBe(false);
      // Its minute then passes offline: held, not "verify again".
      h.answer("verification_required", "unknown");
      h.observe("verify"); await settle();
      expect(h.state.offlineNone).toBe(true);
    });

    it("Buy offline opens nothing and says Still can't check right now, then offers Buy again online", async () => {
      const h = harness({ checkout: { kind: "unavailable" } });
      h.observe("none"); await settle();
      expect(h.state.channel).toBe("ready");
      h.offline();
      h.flow.buy(); await settle();
      expect(h.checkout.openCheckoutTab).not.toHaveBeenCalled();
      expect(h.state.purchase).toBe("idle");
      expect(h.state.channel).toBe("offline");
      h.reconnect(); await settle();
      expect(h.state.channel).toBe("ready");
      // Online, the same failure is the calm purchase failure, as before.
      h.advance(RECONNECT_GRACE_MS);
      h.flow.buy(); await settle();
      expect(h.state.purchase).toBe("failed");
    });

    it("a no about Buy while offline reads offline, and back online it asks again", async () => {
      const h = harness({ available: false });
      h.offline();
      h.observe("none"); await settle();
      expect(h.state.channel).toBe("offline");
      h.available.mockResolvedValue(true);
      h.reconnect(); await settle();
      expect(h.available).toHaveBeenCalledTimes(2);
      expect(h.state.channel).toBe("ready");
    });

    it("a no just after coming back online stays offline and is asked again shortly", async () => {
      vi.useFakeTimers();
      const h = harness({ available: false });
      h.offline();
      h.observe("none"); await settle();
      h.reconnect(); await settle(); // the sales check still fails
      expect(h.state.channel).toBe("offline");
      h.available.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(RECONNECT_RETRY_MS[0]!);
      expect(h.state.channel).toBe("ready");
    });

    it("a Buy question still in flight when the browser comes back is asked again once it lands", async () => {
      const h = harness({ available: false });
      h.offline();
      h.observe("none"); await settle();
      expect(h.state.channel).toBe("offline");
      let release!: (value: boolean) => void;
      h.available.mockImplementationOnce(() => new Promise<boolean>((resolve) => { release = resolve; }));
      h.available.mockResolvedValue(true);
      h.flow.restore(); await settle(); // its re-check finds the known none and asks quietly
      expect(h.available).toHaveBeenCalledTimes(2);
      h.reconnect(); await settle();
      expect(h.available).toHaveBeenCalledTimes(2); // queued behind the one in flight
      release(false); await settle();
      expect(h.available).toHaveBeenCalledTimes(3);
      expect(h.state.channel).toBe("ready");
    });

    it("a no about Buy while online stays unavailable, and coming online asks nothing", async () => {
      const h = harness({ available: false });
      h.observe("none"); await settle();
      expect(h.state.channel).toBe("unavailable");
      h.reconnect(); await settle();
      expect(h.available).toHaveBeenCalledOnce();
      expect(h.controller.recheckAccess).not.toHaveBeenCalled();
    });

    it("stop removes the online listener", () => {
      const h = harness();
      h.flow.stop();
      expect(h.networkListeners.size).toBe(0);
    });
  });

  it("does not renew anything that is not a known none, or while hidden", async () => {
    vi.useFakeTimers();
    const h = harness({ recheck: "verification_required" });
    h.observe("verify"); await settle();
    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_MS * 3);
    expect(h.controller.recheckAccess).not.toHaveBeenCalled();
    const hidden = harness();
    hidden.page.visibilityState = "hidden";
    hidden.observe("none"); await settle();
    await vi.advanceTimersByTimeAsync(KEEP_ALIVE_MS * 3);
    expect(hidden.controller.recheckAccess).not.toHaveBeenCalled();
  });

  it("Buy opens the hosted checkout, waits, and offers Buy again after a return without a purchase", async () => {
    const h = harness();
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    expect(h.checkout.createCheckout).toHaveBeenCalledOnce();
    expect(h.checkout.openCheckoutTab).toHaveBeenCalledWith("https://checkout.invalid/x");
    expect(h.state.purchase).toBe("waiting");
    // The pending record is written before the tab opens, then carries the tab for teardown, and
    // this browser session remembers opening that tab for that record.
    expect(h.pending.write.mock.calls).toEqual([[{ startedAt: 1_000_000 }], [{ startedAt: 1_000_000, tabId: 7 }]]);
    expect(h.pending.write.mock.invocationCallOrder[0]).toBeLessThan(h.checkout.openCheckoutTab.mock.invocationCallOrder[0]!);
    expect(h.tabs.remember).toHaveBeenCalledWith({ startedAt: 1_000_000, tabId: 7 });
    h.flow.buy(); await settle();
    expect(h.checkout.createCheckout).toHaveBeenCalledOnce(); // no second checkout while waiting
    // Coming back from the checkout re-checks at once, whatever the spacing.
    h.page.show("hidden"); h.page.show("visible"); await settle();
    expect(h.controller.recheckAccess).toHaveBeenCalledOnce();
    expect(h.state.purchase).toBe("idle");
  });

  it("coming back from the checkout re-checks even right after another re-check", async () => {
    const h = harness();
    h.observe("none"); await settle();
    h.page.show("hidden"); h.page.show("visible"); await settle();
    expect(h.controller.recheckAccess).toHaveBeenCalledOnce();
    h.flow.buy(); await settle();
    h.advance(1_000); // well inside the spacing
    h.page.show("hidden"); h.page.show("visible"); await settle();
    expect(h.controller.recheckAccess).toHaveBeenCalledTimes(2);
    expect(h.state.purchase).toBe("idle");
  });

  it("Buy that completes shows through the access observation", async () => {
    const h = harness();
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    h.observe("owned"); await settle();
    expect(h.state.purchase).toBe("idle");
  });

  it("never buys without a ready channel, an account, or a known none", async () => {
    const h = harness({ available: false });
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    const verify = harness();
    verify.observe("none"); await settle();
    verify.observe("verify"); verify.flow.buy(); await settle();
    expect(h.checkout.createCheckout).not.toHaveBeenCalled();
    expect(verify.checkout.createCheckout).not.toHaveBeenCalled();
  });

  it("a checkout that cannot start fails calmly; Try again asks the background again and buys", async () => {
    const h = harness({ checkout: { kind: "unavailable" } });
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    expect(h.state.purchase).toBe("failed");
    expect(h.pending.write).not.toHaveBeenCalled();
    h.checkout.createCheckout.mockResolvedValueOnce({ kind: "checkout-url", url: "https://checkout.invalid/y" });
    h.flow.retry(); await settle();
    expect(h.available).toHaveBeenCalledTimes(2);
    expect(h.checkout.openCheckoutTab).toHaveBeenCalledWith("https://checkout.invalid/y");
  });

  it("an ended session the page still reads as signed in fails calmly, with no hidden sign-in", async () => {
    const h = harness({ checkout: { kind: "auth-required" } });
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    expect(h.controller.openSignIn).not.toHaveBeenCalled();
    expect(h.state.purchase).toBe("failed");
    expect(h.pending.write).not.toHaveBeenCalled();
  });

  it("Buy twice brings the open checkout tab forward instead of opening a second", async () => {
    const h = harness();
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    h.page.show("hidden"); h.page.show("visible"); await settle(); // back without paying
    expect(h.state.purchase).toBe("idle");
    h.flow.buy(); await settle();
    expect(h.tabs.focus).toHaveBeenLastCalledWith({ startedAt: 1_000_000, tabId: 7 });
    expect(h.checkout.createCheckout).toHaveBeenCalledOnce();
    expect(h.checkout.openCheckoutTab).toHaveBeenCalledOnce();
    expect(h.record.value).toEqual({ startedAt: 1_000_000, tabId: 7 });
    expect(h.state.purchase).toBe("waiting");
  });

  it("a closed checkout tab is replaced by a new one, recorded in its place", async () => {
    const h = harness();
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    h.open.delete(7); // the person closed it
    h.page.show("hidden"); h.advance(5); h.page.show("visible"); await settle();
    h.flow.buy(); await settle();
    expect(h.checkout.openCheckoutTab).toHaveBeenCalledTimes(2);
    expect(h.record.value).toEqual({ startedAt: 1_000_005, tabId: 7 });
  });

  it("a second settings page brings the first page's checkout tab forward", async () => {
    const record = { value: null as CheckoutPendingLike | null };
    const openTabs = new Set<number>();
    const first = harness({ record, openTabs });
    const second = harness({ record, openTabs });
    first.observe("none"); second.observe("none"); await settle();
    first.flow.buy(); await settle();
    second.flow.buy(); await settle();
    expect(second.checkout.createCheckout).not.toHaveBeenCalled();
    expect(second.tabs.focus).toHaveBeenCalledWith({ startedAt: 1_000_000, tabId: 7 });
    expect([...openTabs]).toEqual([7]);
    expect(record.value).toEqual({ startedAt: 1_000_000, tabId: 7 });
  });

  it("two pages buying at once keep one recorded tab and close the other", async () => {
    const record = { value: null as CheckoutPendingLike | null };
    const openTabs = new Set<number>();
    const first = harness({ record, openTabs });
    const second = harness({ record, openTabs });
    first.observe("none"); second.observe("none"); await settle();
    second.advance(1); // a different start
    first.flow.buy(); second.flow.buy(); await settle();
    // The later record wins; the tab opened under the replaced record is closed, not orphaned.
    expect(openTabs.size).toBe(1);
    expect(record.value?.tabId).toBe([...openTabs][0]);
    expect(first.tabs.close.mock.calls.length + second.tabs.close.mock.calls.length).toBe(1);
  });

  it("a sign-out while the tab opened closes that tab and records nothing", async () => {
    const h = harness();
    h.observe("none"); await settle();
    h.checkout.openCheckoutTab.mockImplementationOnce(async () => {
      h.record.value = null; // the background's sign-out purge ran meanwhile
      h.open.add(9);
      return 9;
    });
    h.flow.buy(); await settle();
    expect(h.tabs.close).toHaveBeenCalledWith(9);
    expect(h.record.value).toBeNull();
    expect(h.tabs.remember).not.toHaveBeenCalled();
    expect(h.state.purchase).toBe("idle");
  });

  it("a checkout tab that did not open is a failure, not an endless wait", async () => {
    const h = harness({ tab: undefined });
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    expect(h.state.purchase).toBe("failed");
    expect(h.record.value).toBeNull();
  });

  it("a tab that did not open leaves a record another page wrote meanwhile", async () => {
    const h = harness({ tab: undefined });
    h.observe("none"); await settle();
    h.checkout.openCheckoutTab.mockImplementationOnce(async () => {
      h.record.value = { startedAt: 42, tabId: 3 }; // another settings page's Buy
      return undefined;
    });
    h.flow.buy(); await settle();
    expect(h.state.purchase).toBe("failed");
    expect(h.record.value).toEqual({ startedAt: 42, tabId: 3 });
  });

  it("already owned on the server re-checks instead of opening a checkout", async () => {
    const h = harness({ checkout: { kind: "already-entitled" } });
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    expect(h.checkout.openCheckoutTab).not.toHaveBeenCalled();
    expect(h.controller.recheckAccess).toHaveBeenCalledOnce();
    expect(h.state.purchase).toBe("idle");
  });

  it("drops a checkout answer that arrives after the account changed", async () => {
    const h = harness();
    h.observe("none"); await settle();
    let finish!: (value: WebCheckoutOutcome) => void;
    h.checkout.createCheckout.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    h.flow.buy(); await settle();
    h.observe("none", OTHER);
    finish({ kind: "checkout-url", url: "https://checkout.invalid/old" }); await settle();
    expect(h.checkout.openCheckoutTab).not.toHaveBeenCalled();
    expect(h.state.purchase).toBe("idle");
  });

  it("Restore reports restored, nothing or failed from the access it reads", async () => {
    const h = harness();
    h.observe("none"); await settle();
    h.answer("purchased", "entitled");
    h.flow.restore(); await settle();
    expect(h.state.restore).toEqual({ state: "restored" });
    h.answer("locked", "not-entitled");
    h.flow.restore(); await settle();
    expect(h.state.restore).toEqual({ state: "nothing" });
    h.answer("verification_required", "entitled");
    h.flow.restore(); await settle();
    expect(h.state.restore?.state).toBe("failed");
  });

  it("signed out, Restore opens sign-in and checks once that sign-in lands", async () => {
    const h = harness();
    h.observe("verify", null); await settle();
    h.flow.restore(); await settle();
    expect(h.controller.openSignIn).toHaveBeenCalledOnce();
    expect(h.controller.recheckAccess).not.toHaveBeenCalled();
    h.observe("verify", ACCOUNT); await settle();
    expect(h.state.restore?.state).toBe("nothing");
  });

  it("closing the sign-in sheet drops a signed-out Restore; an account change clears a shown result", async () => {
    const h = harness();
    h.observe("verify", null); await settle();
    h.flow.restore();
    h.controller.signInOpen = true; h.observe("verify", null);
    h.controller.signInOpen = false; h.observe("verify", null); await settle();
    h.observe("verify", ACCOUNT); await settle();
    expect(h.state.restore).toBeUndefined(); // the dropped request did not run after sign-in
    h.flow.restore(); await settle();
    expect(h.state.restore).toEqual({ state: "nothing" });
    h.observe("verify", OTHER); await settle();
    expect(h.state.restore).toBeUndefined();
  });

  it("a failed Restore offers Try again, which checks again", async () => {
    const h = harness();
    h.observe("none"); await settle();
    h.answer("verification_required", "unknown");
    h.flow.restore(); await settle();
    expect(h.state.restore?.state).toBe("failed");
    h.answer("purchased", "entitled");
    h.state.restore?.onAction?.(); await settle();
    expect(h.state.restore).toEqual({ state: "restored" });
  });

  it("shares no module with the free-period Restore wrapper (that would change shipped V3 chunks)", () => {
    // The paid Settings chunk's own modules: the flow, the page-lived flow and its pure verdict.
    for (const file of ["browser-pro.ts", "browser-pro-page.svelte.ts", "browser-offer-verdict.ts"]) {
      const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", file), "utf8");
      const imports = source.split("\n").filter(line => /^\s*(import|export)\b.*from\s+"/.test(line) || /^\s*}\s*from\s+"/.test(line));
      expect(imports.length, file).toBeGreaterThan(0);
      expect(imports.join("\n"), file).not.toMatch(/browser-settings-restore|settings-restore/);
    }
  });

  it("stop removes the page listener and ignores later results", async () => {
    const h = harness();
    h.observe("none"); await settle();
    h.flow.stop();
    expect(h.page.listeners.size).toBe(0);
    const published = h.states.length;
    h.flow.buy(); h.flow.restore(); await settle();
    expect(h.states.length).toBe(published);
  });
});

// #613 D: what the Chrome and Firefox price step reads from the flow (accountChecked, knownAnswer)
// and what a flow stopped while its checkout tab opens keeps. Since #625 one flow lives for the
// whole options page, so a rebuilt card starts no flow of its own.
describe("the price step's view of the flow (#613 D)", () => {
  it("an account switch is unchecked until its own re-check lands, even a failed one", async () => {
    const h = harness();
    h.observe("none", null); await settle();
    h.controller.recheckAccess.mockRejectedValueOnce(new Error("offline"));
    h.observe("verify"); // the sign-in: the background marks the new account's evidence unknown
    expect(h.state.accountChecked).toBe(false);
    await settle();
    expect(h.controller.recheckAccess).toHaveBeenCalledTimes(1);
    expect(h.state.accountChecked).toBe(true);
    expect(h.state.knownAnswer).toBe(false);
    h.flow.stop();
  });

  it("a card torn down while its checkout tab opens (same account) keeps the tab and records it", async () => {
    const h = harness();
    h.observe("none"); await settle();
    let opened!: (tab: number) => void;
    h.checkout.openCheckoutTab.mockImplementationOnce(() => new Promise<number>(resolve => { opened = resolve; }));
    h.flow.buy(); await settle();
    expect(h.record.value).toMatchObject({ startedAt: expect.any(Number) });
    h.flow.stop(); // the card is rebuilt
    h.open.add(7); opened(7); await settle();
    expect(h.tabs.close).not.toHaveBeenCalled();
    expect(h.record.value).toMatchObject({ tabId: 7 });
    expect(h.tabs.remember).toHaveBeenCalledWith(expect.objectContaining({ tabId: 7 }));
  });

  it("an account switch while the tab opens still closes it", async () => {
    const h = harness();
    h.observe("none"); await settle();
    let opened!: (tab: number) => void;
    h.checkout.openCheckoutTab.mockImplementationOnce(() => new Promise<number>(resolve => { opened = resolve; }));
    h.flow.buy(); await settle();
    h.observe("none", OTHER); await settle();
    h.open.add(7); opened(7); await settle();
    expect(h.tabs.close).toHaveBeenCalledWith(7);
    h.flow.stop();
  });

  it("a visible page past its renewal allowance holds no known answer it is checking; shown again, it does", async () => {
    const h = harness();
    h.observe("none"); await settle();
    expect(h.state.knownAnswer).toBe(true);
    for (let i = 0; i < KEEP_ALIVE_LIMIT; i++) {
      h.observe("verify"); await settle(); // the known none lapses; the renewal confirms it
      h.observe("none"); await settle();
    }
    const asked = h.controller.recheckAccess.mock.calls.length;
    h.observe("verify"); await settle();
    // No renewal ran: Still is no longer checking, so the price step closes (verify again).
    expect(h.controller.recheckAccess.mock.calls.length).toBe(asked);
    expect(h.state.renewing).toBe(false);
    expect(h.state.knownAnswer).toBe(false);
    // The person focuses the page: the allowance starts again and the renewal runs.
    h.page.focus(); await settle();
    expect(h.controller.recheckAccess.mock.calls.length).toBeGreaterThan(asked);
    h.flow.stop();
  });
});

it("separates checkout timeouts from a slow response followed by a blocked tab", async () => {
  for (const timeout of [true, false]) {
    const h = harness({ tab: undefined });
    h.checkout.createCheckout.mockImplementation(async () => {
      h.advance(timeout ? 25_000 : 12_000);
      return timeout ? { kind: "unavailable", timedOut: true } : { kind: "checkout-url", url: "https://checkout.invalid" };
    });
    h.observe("none"); await settle();
    h.flow.buy(); await settle();
    expect(h.analytics.track.mock.calls.filter(([name]) => name === "checkout_handoff").map(([, props]) => props.stage))
      .toEqual(timeout ? ["timeout"] : ["slow", "url_ready", "tab_failed"]);
    expect(h.state.purchase).toBe("failed");
    h.flow.stop();
  }
});
