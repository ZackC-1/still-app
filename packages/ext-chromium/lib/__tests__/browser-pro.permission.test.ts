import { afterEach, describe, expect, it, vi } from "vitest";
import { FEATURE_REGISTRY, type AccessState, type BenefitAccessSnapshot } from "@still/shared-types";
import { initialAccessSnapshot, ACCESS_BENEFITS } from "@still/core/entitlement";
import type { AccessRecheck } from "@still/core/ui";
import type { DataPermission, DataPermissionKind } from "@still/core/ui/data-permission";
import type { WebCheckoutOutcome } from "@still/core/sync";
import { fetchWebPlanPrices } from "../still-pro-price.js";
import { createBrowserPro, type BrowserProDeps, type BrowserProState } from "../browser-pro.js";
import type { BrowserProOwnership } from "@still/core/ui/v3/pro-access-verdict";

// Firefox: Get Still Pro starts a checkout for the account, which sends purchase data, an optional
// data-collection permission there. Its tap (and Try again's) asks first, synchronously and before
// anything is awaited; declined starts nothing and the card says why. Restore purchase and the page's
// own re-checks (page shown, signed in, renewals) only receive the account's Still Pro status, so
// they never ask and never wait on the grant: Still Pro cannot lock for want of it.

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const PERMISSION_ORIGIN = "33333333-3333-4333-8333-333333333333";

function access(state: AccessState): BenefitAccessSnapshot {
  const value = initialAccessSnapshot({ paidMode: true, supported: new Set(ACCESS_BENEFITS) });
  return {
    ...value,
    states: Object.fromEntries(
      Object.entries(value.states).map(([id, prior]) => [
        id,
        FEATURE_REGISTRY.some((row) => row.id === id && row.tier === "pro") ? state : prior,
      ]),
    ) as BenefitAccessSnapshot["states"],
  };
}

function harness(initiallyGranted: boolean, createPlanCheckout?: BrowserProDeps["checkout"]["createPlanCheckout"]) {
  const log: string[] = [];
  let granted = initiallyGranted;
  const permission: DataPermission = {
    ask: vi.fn((kind: DataPermissionKind) => {
      log.push(`ask:${kind}`);
      return Promise.resolve(granted);
    }),
    granted: vi.fn((kind: DataPermissionKind) => {
      log.push(`granted:${kind}`);
      return Promise.resolve(granted);
    }),
  };
  const listeners = new Set<() => void>();
  const page = {
    visibilityState: "visible" as DocumentVisibilityState,
    addEventListener: (_type: string, listener: () => void) => void listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => void listeners.delete(listener),
  };
  const quiet = { addEventListener: () => {}, removeEventListener: () => {} };
  const controller = {
    userId: ACCOUNT as string | null,
    signInOpen: false,
    canSignIn: true,
    openSignIn: vi.fn(),
    recheckAccess: vi.fn(async (): Promise<AccessRecheck> => {
      log.push("recheck");
      return { access: access("locked"), outcome: "not-entitled" };
    }),
  };
  const checkout = {
    ...(createPlanCheckout ? { createPlanCheckout } : {}),
    createCheckout: vi.fn(async (): Promise<WebCheckoutOutcome> => {
      log.push("createCheckout");
      return { kind: "checkout-url", url: "https://checkout.invalid/x", operationId: "aabbccdd-1111-4111-8111-111111111111" };
    }),
    openCheckoutTab: vi.fn(async () => 7),
  };
  let record: { startedAt?: number; tabId?: number } | null = null;
  const pending = {
    read: vi.fn(async () => {
      log.push("pending.read");
      return record;
    }),
    write: vi.fn(async (value: { startedAt?: number; tabId?: number } | null) => {
      record = value;
    }),
  };
  const tabs = { focus: vi.fn(async () => false), remember: vi.fn(async () => {}), close: vi.fn(async () => {}) };
  const states: BrowserProState[] = [];
  const analytics = { track: vi.fn() };
  const claimCompletion = vi.fn(async () => granted);
  const deps: BrowserProDeps = {
    analytics,
    observeCheckoutReturn: async () => ({
      permissionOrigin: PERMISSION_ORIGIN,
      reportUnknown: () => analytics.track("checkout_returned", { outcome: "unknown" }),
    }),
    controller,
    checkout,
    available: async () => true,
    pending,
    tabs,
    permission,
    claimCompletion,
    page: page as unknown as BrowserProDeps["page"],
    focus: quiet as unknown as BrowserProDeps["focus"],
    network: quiet as unknown as BrowserProDeps["network"],
    online: () => true,
    now: () => 1_000_000,
  };
  const flow = createBrowserPro(deps, (state) => states.push(state));
  return {
    flow,
    log,
    page,
    listeners,
    permission,
    analytics,
    claimCompletion,
    controller,
    checkout,
    get state() {
      return flow.state;
    },
    grant(next: boolean) {
      granted = next;
    },
    observe(ownership: BrowserProOwnership, userId: string | null = ACCOUNT) {
      controller.userId = userId;
      flow.observe({ userId, signInOpen: controller.signInOpen, ownership });
    },
  };
}

const settle = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

describe("Get Still Pro on Firefox", () => {
  it("asks inside the tap before anything is awaited, then starts the checkout", async () => {
    const h = harness(true);
    h.observe("none");
    await settle();
    h.log.length = 0;
    h.flow.buy();
    expect(h.log).toEqual(["ask:purchase"]);
    await settle();
    expect(h.log).toContain("createCheckout");
    expect(h.state.purchase).toBe("waiting");
    h.flow.stop();
  });

  it("declined: no checkout is created and the card says Still Pro needs permission", async () => {
    const h = harness(false);
    h.observe("none");
    await settle();
    h.flow.buy();
    await settle();
    expect(h.checkout.createCheckout).not.toHaveBeenCalled();
    expect(h.state.purchase).toBe("idle");
    expect(h.state.restore).toEqual({ state: "permission" });
    h.flow.stop();
  });

  it("Try again asks first, inside its own tap", async () => {
    const h = harness(true);
    h.checkout.createCheckout.mockResolvedValueOnce({ kind: "unavailable" });
    h.observe("none");
    await settle();
    h.flow.buy();
    await settle();
    expect(h.state.purchase).toBe("failed");
    h.log.length = 0;
    h.flow.retry();
    expect(h.log).toEqual(["ask:purchase"]);
    await settle();
    expect(h.checkout.createCheckout).toHaveBeenCalledTimes(2);
    // The retry's own ask covers its checkout: no second ask after the awaits.
    expect(h.log.filter((entry) => entry.startsWith("ask:"))).toEqual(["ask:purchase"]);
    h.flow.stop();
  });
});

describe("the declined line on the Pro card", () => {
  it("goes with the account: a sign-out or an account switch clears it", async () => {
    const h = harness(false);
    h.observe("none");
    await settle();
    h.flow.buy();
    await settle();
    expect(h.state.restore).toEqual({ state: "permission" });
    h.observe("none", null); // signed out
    await settle();
    expect(h.state.restore).toBeUndefined();
    h.observe("none", "22222222-2222-4222-8222-222222222222");
    await settle(); // the new account's "may I offer Buy?" answer
    h.flow.buy();
    await settle();
    expect(h.state.restore).toEqual({ state: "permission" });
    h.observe("none", ACCOUNT); // another account
    await settle();
    expect(h.state.restore).toBeUndefined();
    h.flow.stop();
  });
});

describe("a purchase waiting in its checkout tab", () => {
  it("still settles when the purchase grant is withdrawn meanwhile (re-checks never wait on it)", async () => {
    const h = harness(true);
    h.observe("none");
    await settle();
    h.flow.buy();
    await settle();
    expect(h.state.purchase).toBe("waiting");
    h.controller.recheckAccess.mockResolvedValue({ access: access("purchased"), outcome: "entitled" });
    h.grant(false); // withdrawn in about:addons while the checkout tab is open
    h.page.visibilityState = "hidden";
    for (const listener of [...h.listeners]) listener();
    h.page.visibilityState = "visible";
    for (const listener of [...h.listeners]) listener();
    await settle();
    expect(h.controller.recheckAccess).toHaveBeenCalled();
    expect(h.state.purchase).toBe("idle");
    expect(h.claimCompletion).toHaveBeenCalledWith(
      "aabbccdd-1111-4111-8111-111111111111", expect.any(Number), true, PERMISSION_ORIGIN,
    );
    expect(h.analytics.track.mock.calls.slice(3)).toEqual([
      ["checkout_returned", { outcome: "unknown" }],
    ]);
    h.flow.stop();
  });
});

describe("Restore analytics on Firefox", () => {
  const restoreEvents = (h: ReturnType<typeof harness>) =>
    h.analytics.track.mock.calls.filter(([name]) => String(name).startsWith("restore_"));

  it("are not sent without the purchase grant (\"restored\" would reveal Still Pro ownership)", async () => {
    const h = harness(false);
    h.observe("none");
    await settle();
    h.flow.restore();
    await settle();
    expect(h.state.restore).toEqual({ state: "nothing" }); // the restore itself still runs
    expect(restoreEvents(h)).toEqual([]);
    h.flow.stop();
  });

  it("are sent as before with the grant", async () => {
    const h = harness(true);
    h.observe("none");
    await settle();
    h.flow.restore();
    await settle();
    expect(restoreEvents(h)).toEqual([
      ["restore_started", { purchase_origin: "web" }],
      ["restore_completed", { purchase_origin: "web", outcome: "nothing_to_restore" }],
    ]);
    h.flow.stop();
  });
});

describe("Restore purchase on Firefox", () => {
  it("checks without the purchase grant and without asking", async () => {
    const h = harness(false);
    h.observe("none");
    await settle();
    h.log.length = 0;
    h.flow.restore();
    await settle();
    expect(h.log).toContain("recheck");
    expect(h.log.some((entry) => entry.startsWith("ask:"))).toBe(false);
    expect(h.state.restore).toEqual({ state: "nothing" });
    h.flow.stop();
  });

  it("signed out, opens the normal sign-in, then checks, still without asking", async () => {
    const h = harness(false);
    h.observe("none", null);
    await settle();
    h.flow.restore();
    expect(h.controller.openSignIn).toHaveBeenCalledOnce();
    h.observe("none");
    await settle();
    expect(h.controller.recheckAccess).toHaveBeenCalled();
    expect(h.permission.ask).not.toHaveBeenCalled();
    h.flow.stop();
  });
});

describe("the page's own re-checks on Firefox", () => {
  it("run without the purchase grant, never ask and never read the grant (Still Pro never locks for want of it)", async () => {
    const h = harness(false);
    h.observe("none", null);
    h.observe("verify"); // signed in on this page: a re-check runs now
    await settle();
    expect(h.controller.recheckAccess).toHaveBeenCalled();
    expect(h.permission.ask).not.toHaveBeenCalled();
    expect(h.permission.granted).not.toHaveBeenCalled();
    h.flow.stop();
  });
});

describe("plan selection at checkout", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  async function plans(granted = true) {
    vi.stubEnv("VITE_ACCESS_ENVIRONMENT", "production");
    vi.stubEnv("VITE_BACKEND_ROUTE_PROFILE", "production");
    vi.stubEnv("VITE_SUPABASE_URL", "https://still.example");
    const prices = { monthly: 199, yearly: 1499, lifetime: 2999 };
    const send = vi.fn(async () => new Response(JSON.stringify({ schema: 1, currency: "usd", environment: "production", prices })));
    vi.stubGlobal("fetch", send);
    const displayed = await fetchWebPlanPrices();
    expect(displayed).not.toBeNull();
    const create = vi.fn(async (): Promise<WebCheckoutOutcome> => ({ kind: "unavailable" }));
    const h = harness(granted, create);
    return { h, create, displayed: displayed!, prices, send };
  }
  it("allows trial conversion, asks Firefox immediately and retries the same term after a failure", async () => {
    const { h, displayed, create } = await plans();
    h.flow.observe({ userId: ACCOUNT, ownership: "owned", signInOpen: false, term: "trial" });
    await settle();
    h.flow.buy("yearly", displayed);
    expect(h.log.at(-1)).toBe("ask:purchase");
    await settle();
    expect(h.state.accountChecked).toBe(true);
    expect(create).toHaveBeenCalledWith("yearly", 1499);
    expect(h.state.purchase).toBe("failed");
    h.flow.retry();
    expect(h.log.at(-1)).toBe("ask:purchase");
    await settle();
    expect(create).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenLastCalledWith("yearly", 1499);
    expect(h.checkout.createCheckout).not.toHaveBeenCalled();
    h.flow.stop();
  });
  it("rejects stale prices before checkout and does not allow a missing selection to default to lifetime", async () => {
    const { h, displayed, create, prices } = await plans();
    h.observe("none");
    await settle();
    h.flow.buy();
    h.flow.buy("monthly");
    await settle();
    expect(h.permission.ask).not.toHaveBeenCalled();
    prices.monthly = 299;
    h.flow.buy("monthly", displayed);
    await settle();
    expect(h.state.purchase).toBe("failed");
    expect(create).not.toHaveBeenCalled();
    expect(h.checkout.createCheckout).not.toHaveBeenCalled();
    h.flow.stop();
  });
  it("allows only a lifetime upgrade from subscription and blocks a declined purchase grant", async () => {
    const { h, displayed, create, send } = await plans(false);
    h.flow.observe({ userId: ACCOUNT, ownership: "owned", signInOpen: false, term: "subscription" });
    await settle();
    h.flow.buy("monthly", displayed);
    expect(h.permission.ask).not.toHaveBeenCalled();
    h.flow.buy("lifetime", displayed);
    await settle();
    expect(send).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
    h.grant(true);
    h.flow.buy("lifetime", displayed);
    await settle();
    expect(create).toHaveBeenCalledWith("lifetime", 2999);
    h.flow.stop();
  });
  it.each(["account", "lifetime", "subscription"])("aborts if %s changes before a pending quote returns", async changed => {
    const { h, displayed, create, send } = await plans();
    h.observe("none");
    await settle();
    expect(h.state.accountChecked).toBe(true);
    h.flow.buy("monthly", displayed);
    await Promise.resolve();
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(2);
    if (changed === "account") h.controller.userId = null;
    else h.flow.observe({ userId: ACCOUNT, ownership: "owned", signInOpen: false, term: changed as "lifetime" | "subscription" });
    await settle();
    expect(create).not.toHaveBeenCalled();
    expect(h.state.purchase).toBe("idle");
    h.flow.stop();
  });
});
