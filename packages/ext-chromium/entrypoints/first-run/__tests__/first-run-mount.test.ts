import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { DEFAULT_SETTINGS } from "@still/shared-types";
import { ChromeStorageAdapter, createSettingsIntentRouter } from "@still/core/storage";
import {
  createExtensionUiController,
  type CommittedPopupBinding,
  type LegacyPopupAuthority,
  type UiAnalytics,
} from "@still/core/ui";
import { createExtensionPurchaseDeps } from "../../../lib/purchase-wiring.js";
import { firstRunAnalytics } from "../first-run-ports.js";
// Only the browser boundary is synthetic; the controller factory, caches and UI are actual.
vi.mock("wxt/browser", () => ({
  get browser() {
    return globalThis.chrome;
  },
}));
import { fixture as popupFixture } from "../../../../core/src/ui/v3/DesktopPopup.fixtures.js";
import { createDesktopPopupBinding } from "../../../../core/src/ui/v3/desktop-popup-binding.js";
import { EntitlementCache } from "../../../../core/src/entitlement/cache.js";
import { ACCESS_BENEFITS } from "../../../../core/src/entitlement/access-policy.js";
import FirstRunApp from "../FirstRunApp.svelte";
import { stillManifest } from "../../../wxt.config.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const ACCOUNT = "00000000-0000-4000-8000-0000000000aa";

function installBrowser(store: Record<string, unknown> = {}) {
  const listeners = new Set<(changes: Record<string, unknown>, area: string) => void>();
  vi.stubGlobal("chrome", {
    storage: {
      local: {
        get: async (key: string | null) =>
          key === null
            ? structuredClone(store)
            : key in store
              ? { [key]: structuredClone(store[key]) }
              : {},
        set: async (items: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(items)) {
            const oldValue = store[key];
            store[key] = structuredClone(value);
            for (const l of [...listeners]) l({ [key]: { oldValue, newValue: value } }, "local");
          }
        },
        remove: async () => {},
      },
      onChanged: {
        addListener: (l: (changes: Record<string, unknown>, area: string) => void) => listeners.add(l),
        removeListener: (l: (changes: Record<string, unknown>, area: string) => void) =>
          listeners.delete(l),
      },
    },
    runtime: {
      id: "synthetic",
      getURL: (p = "") => `chrome-extension://synthetic/${p}`,
      // Settings commands reach the actual background intent router, as in the options mount.
      sendMessage: (message: unknown) =>
        new Promise((resolve) => {
          if (!router(message, { id: "synthetic", url: "chrome-extension://synthetic/first-run.html" }, resolve))
            resolve(undefined);
        }),
    },
  });
  const authority = new ChromeStorageAdapter({ authority: true });
  const router = createSettingsIntentRouter(
    (intent) => authority.commitIntent(intent),
    "synthetic",
    "chrome-extension://synthetic/",
    (record) => authority.set(record),
  );
  return authority;
}

function pageAnalytics(enabled: boolean, noticeNeeded: boolean) {
  const page = {
    track: vi.fn(),
    identify: vi.fn(),
    reset: vi.fn(),
    sharing: vi.fn(async () => ({ enabled, noticeNeeded })),
    setSharing: vi.fn(async (next: boolean) => next),
    acknowledgeNotice: vi.fn(),
  } satisfies UiAnalytics;
  return page;
}

function session(signedIn: boolean) {
  return createExtensionPurchaseDeps((async (message: { action: string }) => {
    if (message.action === "requestCode") return { kind: "sent" };
    if (message.action === "verifyCode") return { kind: "verified", userId: ACCOUNT };
    if (message.action === "getState")
      return { userId: signedIn ? ACCOUNT : null, entitled: false, checkoutPending: null, pendingOtp: null };
    if (message.action === "getSyncStatus")
      return signedIn
        ? {
            accountId: ACCOUNT,
            email: "person@fixture.test",
            lastSyncedAt: null,
            pendingUpload: false,
            cloudReachable: true,
            updatedAt: 1,
          }
        : null;
    return undefined;
  }) as never);
}

function permissionsApi(granted: boolean) {
  return {
    contains: vi.fn(async () => granted),
    request: vi.fn(async () => true),
  };
}

const ORIGINS = ["*://*.youtube.com/*", "*://*.instagram.com/*", "*://*.facebook.com/*", "*://*.tiktok.com/*"];

describe("first-run host mount", () => {
  it.each(["control", "holdout"] as const)("applies E1 %s and starts only the explicitly requested trial after verification", async variant => {
    installBrowser();
    const page = pageAnalytics(true, false);
    const controller = createExtensionUiController(session(false), { analytics: firstRunAnalytics(page) });
    const f = await popupFixture("locked");
    const cache = new EntitlementCache({
      get: async () => false,
      set: async () => {},
      subscribe: () => () => {},
      observeBenefits: async () => f.props.access,
    }, { access: { paidMode: true, supported: new Set(ACCESS_BENEFITS) } });
    await cache.refreshAccess();
    const binding = createDesktopPopupBinding(f.cache, cache);
    const send = vi.fn(async (message: { action: string }) => {
      if (message.action === "assign") return { variant, ticket: "assigned" };
      if (message.action === "startTrial") return { status: "active" };
      return true;
    });
    Object.assign(chrome.runtime, { sendMessage: send });
    let show: (() => void) | undefined;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private observer: (entries: unknown[]) => void) {}
      observe(element: Element) { show = () => this.observer([{ target: element, isIntersecting: true }]); }
      disconnect() {}
    });
    render(FirstRunApp, { props: {
      controller, analytics: page, browser: "chrome", binding, permissions: permissionsApi(true), origins: ORIGINS,
    } });
    const actions = () => send.mock.calls.map(([message]) => message.action);
    await waitFor(() => expect(actions()).toContain("assign"));
    expect(screen.queryByText("Optional")).toBeNull();
    const button = () => screen.queryByRole("button", { name: "Try Still Pro free" });
    if (variant === "holdout") {
      await waitFor(() => expect(actions()).toContain("expose"));
      expect(button()).toBeNull();
      expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
      expect(page.track).not.toHaveBeenCalled();
      await fireEvent.click(screen.getByRole("switch", { name: "Share usage data" }));
      await waitFor(() => expect(button()).toBeTruthy());
      expect(actions().filter(action => action === "expose")).toHaveLength(1);
      return;
    }
    await waitFor(() => expect(button()).toBeTruthy());
    expect(screen.getByText("No payment required")).toBeTruthy();
    expect(actions()).not.toContain("expose");
    show?.();
    show?.();
    expect(actions().filter(action => action === "expose")).toHaveLength(1);
    expect(page.track).toHaveBeenCalledWith("offer_shown", { where: "options", placement: "setup", offer: "trial" });
    await fireEvent.click(button()!);
    expect(actions()).toContain("prepareTrial");
    expect(page.track).toHaveBeenCalledWith("offer_tapped", { where: "options", placement: "setup", action: "start_trial" });
    expect(controller.signInPurpose).toBe("trial");
    expect(await screen.findByRole("dialog")).toBeTruthy();
    await controller.signIn("person@fixture.test");
    expect(actions()).not.toContain("startTrial");
    await controller.verifyCode("111111");
    await waitFor(() => expect(send).toHaveBeenCalledWith({ kind: "still:pro-offer", action: "startTrial", accountId: ACCOUNT }));
    expect(actions().filter(action => action === "startTrial")).toHaveLength(1);
    expect(page.track.mock.calls.some(([name]) => name === "trial_started")).toBe(false);
  });

  it("Chrome: working once saved choices and site access are read, with the existing usage switch in place of combined consent", async () => {
    installBrowser();
    const page = pageAnalytics(true, true);
    let legacy: LegacyPopupAuthority | undefined;
    const controller = createExtensionUiController(session(false), {
      analytics: firstRunAnalytics(page),
      onLegacyPopupAuthority: (authority) => {
        legacy = authority;
      },
    });
    const onOpenSettings = vi.fn();
    render(FirstRunApp, {
      props: {
        controller,
        browser: "chrome",
        legacy,
        permissions: permissionsApi(true),
        origins: ORIGINS,
        action: { getUserSettings: async () => ({ isOnToolbar: true }) },
        onOpenSettings,
      },
    });
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Still is on"));
    expect(screen.getByText("Still is pinned.")).toBeTruthy();
    // No combined email-and-usage question, and no one-time notice: the existing switch, with the
    // owner's subtext, is the one usage-data control (ISS-0029 item 3). The page draws no notice
    // even where an analytics host reports one as unacknowledged (the default-on host never does).
    expect(screen.queryByText("Share your email and usage data with Still?")).toBeNull();
    expect(screen.queryByText(/Still shares usage data/)).toBeNull();
    expect(screen.queryByRole("button", { name: "OK" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Turn off" })).toBeNull();
    expect(
      screen.getByText("Helps improve Still. Never shares the websites, pages or videos you visit."),
    ).toBeTruthy();
    expect(screen.queryByText(/as usual/)).toBeNull();
    const sharing = screen.getByRole("switch", { name: "Share usage data" });
    expect(sharing.getAttribute("aria-checked")).toBe("true");
    await fireEvent.click(sharing);
    expect(page.setSharing).toHaveBeenCalledWith(false);
    await fireEvent.click(screen.getByRole("button", { name: "Open Still settings" }));
    expect(onOpenSettings).toHaveBeenCalledOnce();
    // The page itself records nothing.
    expect(page.track).not.toHaveBeenCalled();
  });

  it("Firefox: sharing starts off and is never switched on by this page", async () => {
    installBrowser();
    const page = pageAnalytics(false, false);
    const controller = createExtensionUiController(undefined, { analytics: firstRunAnalytics(page) });
    render(FirstRunApp, {
      props: { controller, browser: "firefox", permissions: permissionsApi(false), origins: ORIGINS },
    });
    const sharing = await screen.findByRole("switch", { name: "Share usage data" });
    expect(sharing.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByText(/Still shares usage data/)).toBeNull();
    expect(page.setSharing).not.toHaveBeenCalled();
    // No pinned report from the browser: the instruction reads true either way (ISS-0031).
    expect(
      screen.getByText(
        "If Still isn’t in your toolbar, click the puzzle piece, then the gear next to Still, then Pin to toolbar.",
      ),
    ).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("button", { name: "Allow" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("desktop Firefox: step 2 follows Firefox's own pinned report, as on Chrome (ISS-0031)", async () => {
    installBrowser();
    const page = pageAnalytics(false, false);
    const controller = createExtensionUiController(undefined, { analytics: firstRunAnalytics(page) });
    let onToolbar = false;
    const getUserSettings = vi.fn(async () => ({ isOnToolbar: onToolbar }));
    render(FirstRunApp, {
      props: {
        controller,
        browser: "firefox",
        permissions: permissionsApi(true),
        origins: ORIGINS,
        action: { getUserSettings },
      },
    });
    await waitFor(() =>
      expect(
        screen.getByText("Click the puzzle piece in the toolbar, then the gear next to Still, then Pin to toolbar."),
      ).toBeTruthy(),
    );
    expect(screen.queryByText("Still is pinned.")).toBeNull();
    // Pinned outside the page (Firefox has no change event): the visibility re-read picks it up.
    onToolbar = true;
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(screen.getByText("Still is pinned.")).toBeTruthy());
    expect(
      screen.queryByText("Click the puzzle piece in the toolbar, then the gear next to Still, then Pin to toolbar."),
    ).toBeNull();
  });

  it("Firefox for Android: no pin step, the same Allow request, and the sign-in step renumbered", async () => {
    installBrowser();
    const page = pageAnalytics(false, false);
    const controller = createExtensionUiController(undefined, { analytics: firstRunAnalytics(page) });
    const permissions = permissionsApi(false);
    render(FirstRunApp, {
      props: {
        controller,
        browser: "firefox",
        permissions,
        origins: ORIGINS,
        toolbar: false,
        action: { getUserSettings: vi.fn(async () => ({ isOnToolbar: true })) },
      },
    });
    const allow = await screen.findByRole("button", { name: "Allow" });
    await waitFor(() => expect((allow as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByText("Pin Still to your toolbar")).toBeNull();
    expect(
      screen.queryByText("Click the puzzle piece in the toolbar, then the gear next to Still, then Pin to toolbar."),
    ).toBeNull();
    expect([...document.querySelectorAll("ol.steps > li.step .num")].map((n) => n.textContent?.trim())).toEqual([
      "1",
      "2",
    ]);
    await fireEvent.click(allow);
    expect(permissions.request).toHaveBeenCalledWith({ origins: ORIGINS });
    expect(screen.queryByText("Still is pinned.")).toBeNull();
    expect(page.track).not.toHaveBeenCalled();
  });

  it("modern settings: Still switched off never reads as working", async () => {
    const authority = installBrowser({
      "still:settings": { settings: structuredClone(DEFAULT_SETTINGS), syncMetadata: null },
    });
    await authority.initializeAtomic("never-linked");
    let binding: CommittedPopupBinding | undefined;
    const controller = createExtensionUiController(undefined, {
      onCommittedPopupBinding: (b) => {
        binding = b;
      },
    });
    render(FirstRunApp, {
      props: { controller, browser: "chrome", binding, permissions: permissionsApi(true), origins: ORIGINS },
    });
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Still is on"));
    await binding!.setGlobalOn(false);
    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("One step to finish setup"),
    );
  });

  it("uses the existing optional sign-in and shows the reported account", async () => {
    installBrowser({ "still:settings": { settings: structuredClone(DEFAULT_SETTINGS), syncMetadata: null } });
    const controller = createExtensionUiController(session(false), {});
    render(FirstRunApp, {
      props: { controller, browser: "chrome", permissions: permissionsApi(true), origins: ORIGINS },
    });
    await fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
    expect(controller.signInOpen).toBe(true);
    expect(await screen.findByRole("dialog")).toBeTruthy();
    cleanup();

    const signedIn = createExtensionUiController(session(true), {});
    render(FirstRunApp, {
      props: { controller: signedIn, browser: "chrome", permissions: permissionsApi(true), origins: ORIGINS },
    });
    expect(await screen.findByText("Signed in as person@fixture.test.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  });
});

describe("first-run main (the real entrypoint)", () => {
  // The page main asks the browser for its platform before rendering; nothing else decides it.
  for (const [os, pinShown] of [
    ["android", false],
    ["mac", true],
  ] as const) {
    it(`Firefox build, platform "${os}": the pin step is ${pinShown ? "shown" : "left out"}`, async () => {
      installBrowser();
      const runtime = (globalThis as unknown as { chrome: { runtime: Record<string, unknown> } }).chrome.runtime;
      runtime.getPlatformInfo = vi.fn(async () => ({ os }));
      runtime.getManifest = () => stillManifest("firefox");
      runtime.openOptionsPage = vi.fn();
      (globalThis as unknown as { chrome: Record<string, unknown> }).chrome.permissions = {
        ...permissionsApi(false),
        onAdded: { addListener: () => {}, removeListener: () => {} },
        onRemoved: { addListener: () => {}, removeListener: () => {} },
      };
      vi.stubEnv("FIREFOX", "true");
      document.body.innerHTML = '<div id="app"></div>';
      try {
        // A distinct module id per case, so each one runs the entrypoint afresh.
        const main = os === "android" ? "../main.js?platform-android" : "../main.js?platform-mac";
        await import(main);
        await screen.findByRole("button", { name: "Allow" });
        expect(runtime.getPlatformInfo).toHaveBeenCalled();
        expect(screen.queryByText("Pin Still to your toolbar") !== null).toBe(pinShown);
        expect(document.querySelectorAll("ol.steps > li.step")).toHaveLength(pinShown ? 3 : 2);
      } finally {
        vi.unstubAllEnvs();
        document.body.innerHTML = "";
      }
    });
  }
});
