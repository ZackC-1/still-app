import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { createBrowserTrialRouter } from "../trial-background.js";
import { browserOfferExperiment, manageBrowserSubscription, prepareBrowserTrial, startBrowserTrial, TRIAL_MESSAGE } from "../trial-start.js";
import type { SessionMessageSender } from "../session-messages.js";

const id = "synthetic";
const origin = "moz-extension://synthetic/";
const sender = { id, url: origin + "options.html#still-pro", tab: { id: 5 } };
const account = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const sessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const portal = "https://billing.stripe.com/p/session/Synthetic-Portal";
const session = { user: { id: account }, access_token: "synthetic-session" };
const message = { kind: TRIAL_MESSAGE, action: "startTrial", accountId: account };
const observation = { stamp: { epoch: 1, generation: 1 }, permission: { state: "granted" } };

function fixture(sandbox = false, surface = "firefox_desktop") {
  let epoch = 0;
  const getSession = vi.fn().mockResolvedValue({ data: { session } });
  const getClaims = vi.fn().mockResolvedValue({ data: { claims: { sub: account, session_id: sessionId } } });
  const invoke = vi.fn().mockResolvedValue({ data: { url: portal }, error: null });
  const purchaseAllowed = vi.fn().mockResolvedValue(true);
  const open = vi.fn().mockResolvedValue({ id: 9 });
  const close = vi.fn().mockResolvedValue(undefined);
  const analytics = { accountConfirmed: true, accountInForce: async () => account,
    lettingGoOfNobody: async () => false, isCurrent: () => true, assignedVariant: vi.fn(), captureObservation: vi.fn().mockResolvedValue(observation),
    track: vi.fn().mockResolvedValue(undefined), trackTrialStarted: vi.fn().mockResolvedValue(undefined) };
  const client = { auth: { getSession, getClaims }, functions: { invoke } } as unknown as SupabaseClient;
  const waitForStartupAccount = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const listener = createBrowserTrialRouter({
    waitForStartupAccount,
    client, analytics, open, close, purchaseAllowed, surface: Promise.resolve(surface),
    epoch: () => epoch, install: vi.fn(), build: "3.2.0", routeProfile: sandbox ? "shared-hosted-sandbox" : "production",
    trust: { environment: sandbox ? "sandbox" : "production", keys: [] },
  }, id, origin);
  const dispatch = (payload: unknown, page: SessionMessageSender = sender) => new Promise<unknown>(resolve => {
    if (!listener(payload, page, resolve)) resolve(undefined);
  });
  return { waitForStartupAccount, listener, dispatch, invoke, getSession, getClaims, purchaseAllowed, open, close, analytics, invalidate: () => { epoch++; } };
}

describe("browser trial and subscription authority", () => {
  it.each(["confirmed", "switched", "unknown"] as const)("checks startup identity before the first offer (%s)", async state => {
    const h = fixture();
    h.analytics.accountConfirmed = false;
    h.waitForStartupAccount.mockImplementation(async () => {
      expect(h.analytics.assignedVariant).not.toHaveBeenCalled();
      if (state === "switched") h.invalidate();
      h.analytics.accountConfirmed = state !== "unknown";
    });
    h.analytics.assignedVariant.mockResolvedValue({ variant: "holdout", exposed: vi.fn() });
    const result = await browserOfferExperiment("E1", request =>
      h.dispatch(request, { ...sender, url: origin + "first-run.html" }));
    expect(h.waitForStartupAccount).toHaveBeenCalledOnce();
    expect(result.variant).toBe(state === "confirmed" ? "holdout" : "control");
    expect(h.analytics.assignedVariant).toHaveBeenCalledTimes(state === "confirmed" ? 1 : 0);
  });

  it("still shows the normal offer if the startup account never settles", async () => {
    vi.useFakeTimers();
    try {
      const h = fixture();
      h.analytics.accountConfirmed = false;
      h.waitForStartupAccount.mockReturnValue(new Promise<void>(() => {}));
      const result = browserOfferExperiment("E2", h.dispatch);
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await result).variant).toBe("control");
      expect(h.analytics.assignedVariant).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it.each(["E1", "E2"] as const)("keeps %s assignment and one exposure bound to its page and tab", async experiment => {
    const h = fixture();
    const variant = experiment === "E1" ? "holdout" : "lifetime_first";
    const page = experiment === "E1" ? { ...sender, url: origin + "first-run.html" } : sender;
    const exposed = vi.fn().mockResolvedValue(undefined);
    h.analytics.assignedVariant.mockResolvedValue({ variant, exposed });
    const assignment = await browserOfferExperiment(experiment, message => h.dispatch(message, page));
    expect(assignment.variant).toBe(variant);
    expect(exposed).not.toHaveBeenCalled();
    await assignment.exposed();
    await assignment.exposed();
    expect(exposed).toHaveBeenCalledOnce();
    const fallback = await browserOfferExperiment(experiment, message => h.dispatch(message, { ...sender, url: origin + "popup.html" }));
    expect(fallback.variant).toBe("control");
    expect(h.analytics.assignedVariant).toHaveBeenCalledOnce();
  });

  it("only accepts exact messages from regular top-level Still offer pages", async () => {
    const h = fixture();
    for (const page of [{ ...sender, id: "other" }, { ...sender, url: "https://example.test/options.html" },
      { ...sender, url: origin + "tiktok-blocked.html" }, { ...sender, url: origin + "options.html/other" },
      { ...sender, incognito: true }, { ...sender, tab: { incognito: true } }, { ...sender, frameId: 1 }]) {
      expect(await h.dispatch(message, page)).toBeUndefined();
    }
    for (const payload of [null, {}, { ...message, kind: "still:session" }, { ...message, accountId: "invalid" },
      { ...message, observation }, { ...message, surface: "chrome_desktop" }, { ...message, action: "manage", reason: "extra" },
      { ...message, action: "manage", reason: "manage", url: portal }]) expect(await h.dispatch(payload)).toBeUndefined();
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.analytics.captureObservation).not.toHaveBeenCalled();
  });

  it("uses the tap's own background observation once, with no optional financial grant for the trial", async () => {
    const h = fixture();
    h.purchaseAllowed.mockResolvedValue(false);
    h.invoke.mockImplementation(async () => ({ error: { context: Response.json({ error: "already_used" }, { status: 409 }) } }));
    await prepareBrowserTrial(h.dispatch);
    expect(await startBrowserTrial(account, h.dispatch)).toEqual({ status: "failed", reason: "already_used" });
    expect(h.invoke).toHaveBeenCalledWith("start-trial", {
      body: { access_schema: 2, surface: "firefox_desktop", build: "3.2.0" },
      headers: { Authorization: "Bearer synthetic-session" }, signal: expect.any(AbortSignal),
    });
    expect(h.purchaseAllowed).not.toHaveBeenCalled();
    await startBrowserTrial(account, h.dispatch);
    expect(h.analytics.captureObservation).toHaveBeenCalledTimes(1);
    expect(h.analytics.track).toHaveBeenCalledExactlyOnceWith("trial_start_failed", { reason: "already_used" }, { observation });
  });

  it("does not borrow another tab's observation, revive an opt-out or count a restarted worker", async () => {
    const h = fixture();
    h.invoke.mockRejectedValue(new Error("offline"));
    await prepareBrowserTrial(h.dispatch);
    await h.dispatch(message, { ...sender, tab: { id: 99 } });
    h.analytics.captureObservation.mockResolvedValue(null);
    await prepareBrowserTrial(h.dispatch);
    await startBrowserTrial(account, h.dispatch);
    expect(h.analytics.track).not.toHaveBeenCalled();
    expect(h.invoke).toHaveBeenCalledTimes(2);
  });

  it("does not let a stalled analytics read prevent the authenticated trial", async () => {
    vi.useFakeTimers();
    try {
      const h = fixture();
      h.analytics.captureObservation.mockReturnValue(new Promise(() => {}));
      h.invoke.mockRejectedValue(new Error("offline"));
      const preparing = prepareBrowserTrial(h.dispatch);
      const grant = startBrowserTrial(account, h.dispatch);
      await vi.advanceTimersByTimeAsync(1_000);
      await preparing;
      expect(await grant).toEqual({ status: "failed", reason: "network" });
      expect(h.analytics.track).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("requests the Firefox purchase grant inside the management click and never prompts for trials", async () => {
    const h = fixture();
    const permission = { ask: vi.fn().mockResolvedValue(false), granted: vi.fn() };
    const managing = manageBrowserSubscription(account, "manage", h.dispatch, permission);
    expect(permission.ask).toHaveBeenCalledExactlyOnceWith("purchase");
    expect(await managing).toBe("permission");
    expect(h.invoke).not.toHaveBeenCalled();
    expect(await startBrowserTrial(account, async () => { throw new Error("worker unavailable"); }))
      .toEqual({ status: "failed", reason: "not_available" });
    expect(permission.ask).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("opens the account portal in the worker without returning its URL, sandbox=%s", async sandbox => {
    const h = fixture(sandbox);
    const outcome = await manageBrowserSubscription(account, "manage", h.dispatch);
    expect(outcome).toBe("opened");
    expect(h.getClaims).toHaveBeenCalledWith(session.access_token);
    expect(h.invoke).toHaveBeenCalledExactlyOnceWith((sandbox ? "qa-sandbox-" : "") + "manage-web-subscription", {
      body: {}, headers: { Authorization: "Bearer synthetic-session" }, signal: expect.any(AbortSignal),
    });
    expect(h.open).toHaveBeenCalledExactlyOnceWith(portal);
    if (sandbox) expect(h.analytics.track).not.toHaveBeenCalled();
    else expect(h.analytics.track).toHaveBeenCalledExactlyOnceWith("manage_subscriptions_opened", { reason: "manage", where: "options" }, { observation });
  });

  it("rejects foreign sessions, unsupported surfaces and a lost grant before requesting or opening a portal", async () => {
    const h = fixture();
    expect(await manageBrowserSubscription(sessionId, "manage", h.dispatch)).toBe("stale");
    h.purchaseAllowed.mockResolvedValueOnce(false);
    expect(await manageBrowserSubscription(account, "manage", h.dispatch)).toBe("permission");
    expect(h.invoke).not.toHaveBeenCalled();
    h.purchaseAllowed.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await manageBrowserSubscription(account, "manage", h.dispatch)).toBe("permission");
    expect(h.open).not.toHaveBeenCalled();
    const android = fixture(false, "firefox_android");
    expect(await manageBrowserSubscription(account, "manage", android.dispatch)).toBe("unavailable");
    expect((await startBrowserTrial(account, android.dispatch)).status).toBe("failed");
    expect(android.invoke).not.toHaveBeenCalled();
  });

  it("keeps wrong URLs, provider errors and stale sessions out of tabs and analytics", async () => {
    const h = fixture();
    for (const url of [portal + "?token=extra", portal + "#hash", portal.replace(".com/", ".com.other.test/"),
      portal.replace("https:", "http:"), portal.replace("/p/session/", "/redirect/"), "javascript:alert(1)"]) {
      h.invoke.mockResolvedValueOnce({ data: { url } });
      expect(await manageBrowserSubscription(account, "manage", h.dispatch)).toBe("unavailable");
    }
    h.invoke.mockResolvedValueOnce({ data: { url: portal }, error: new Error("refused") });
    expect(await manageBrowserSubscription(account, "manage", h.dispatch)).toBe("unavailable");
    h.invoke.mockImplementationOnce(async () => { h.invalidate(); return { data: { url: portal } }; });
    expect(await manageBrowserSubscription(account, "manage", h.dispatch)).toBe("stale");
    expect(h.open).not.toHaveBeenCalled();
    expect(h.analytics.track).not.toHaveBeenCalled();
  });

  it("closes the portal on an auth boundary during tab creation and drops its measurement", async () => {
    const h = fixture();
    h.open.mockImplementationOnce(async () => { h.invalidate(); return { id: 42 }; });
    expect(await manageBrowserSubscription(account, "manage", h.dispatch)).toBe("stale");
    expect(h.close).toHaveBeenCalledExactlyOnceWith(42);
    expect(h.analytics.track).not.toHaveBeenCalled();
  });
});
