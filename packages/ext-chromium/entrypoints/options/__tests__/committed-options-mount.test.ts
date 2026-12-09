import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/svelte";
import { DEFAULT_SETTINGS } from "@still/shared-types";
import {
  ChromeStorageAdapter,
  createSettingsIntentRouter,
  requireModernSettings,
  type SettingsIntent,
} from "@still/core/storage";
import { CONSENT_KEY, QUEUE_KEY } from "@still/core/analytics";
import {
  createBackgroundAnalytics,
  ANALYTICS_MESSAGE_KIND,
} from "../../../lib/analytics.js";
// Only the browser boundary is synthetic; factory, caches, router and UI remain actual.
vi.mock("wxt/browser", () => ({
  get browser() {
    return globalThis.chrome;
  },
}));
import OptionsApp from "../OptionsApp.svelte";

// OptionsApp loads its settings page lazily. In a fresh worker that first import pays Vite's on-demand
// Svelte transform (0.3-0.6s, far more under CPU contention), which used to land inside the first
// test's 1s `waitFor` window and time it out. Resolve the same module here so every `waitFor` measures
// only the app; the app still performs its own dynamic import, which now resolves from the module cache.
beforeAll(async () => {
  await import("../../../../core/src/ui/v3/ExtensionSettings.svelte");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  localStorage.clear();
});
async function installBrowser(atomic = true, os = "mac", answerAfterMs = 0) {
  const store: Record<string, unknown> = {
    "still:settings": {
      settings: structuredClone(DEFAULT_SETTINGS),
      syncMetadata: null,
    },
    [CONSENT_KEY]: false,
  };
  const listeners = new Set<
    (
      changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
      area: string,
    ) => void
  >();
  const origin = "chrome-extension://synthetic/";
  const set = async (items: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(items)) {
      const oldValue = store[key];
      store[key] = structuredClone(value);
      for (const listener of [...listeners])
        listener(
          { [key]: { oldValue, newValue: structuredClone(value) } },
          "local",
        );
    }
  };
  const fetch = vi.fn(async () => new Response("{}"));
  const background = createBackgroundAnalytics(
    {
      isFirefox: false,
      config: { key: "phc_synthetic", host: "https://analytics.invalid" },
      appVersion: "test",
      local: {
        get: async (key) => store[key] ?? null,
        set: async (key, value) => {
          store[key] = structuredClone(value);
        },
      },
      shared: null,
      sharedGraceMs: 0,
      fetch,
      uuid: () => "00000000-0000-4000-8000-000000000001",
    },
    "synthetic",
    origin,
  );
  background.onStart(null);
  const messages: Record<string, unknown>[] = [];
  const sendMessage = vi.fn((message: Record<string, unknown>) => {
    messages.push(structuredClone(message));
    if (message.kind === ANALYTICS_MESSAGE_KIND)
      return new Promise<unknown>((resolve) => {
        if (
          !background.listener(
            message,
            { id: "synthetic", url: origin + "options.html" },
            resolve,
          )
        )
          resolve(undefined);
      });
    if (message.action === "getState")
      return Promise.resolve({
        userId: null,
        entitled: false,
        pendingOtp: null,
        checkoutPending: null,
      });
    if (message.action === "getSyncStatus") return Promise.resolve(null);
    return new Promise<unknown>((resolve) => {
      router(
        message,
        { id: "synthetic", url: origin + "options.html" },
        resolve,
      );
    });
  });
  const openOptionsPage = vi.fn(async () => {});
  vi.stubGlobal("chrome", {
    storage: {
      local: {
        get: async (key: string) =>
          key in store ? { [key]: structuredClone(store[key]) } : {},
        set,
      },
      onChanged: {
        addListener: (
          listener: (
            changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
            area: string,
          ) => void,
        ) => listeners.add(listener),
        removeListener: (
          listener: (
            changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
            area: string,
          ) => void,
        ) => listeners.delete(listener),
      },
    },
    runtime: {
      id: "synthetic",
      getURL: (path = "") => origin + path.replace(/^\//, ""),
      sendMessage,
      openOptionsPage,
      getPlatformInfo: () => new Promise((resolve) => setTimeout(() => resolve({ os }), answerAfterMs)),
    },
    tabs: { create: async () => ({ id: 1 }) },
  });
  const authority = new ChromeStorageAdapter({ authority: true });
  let commit = (intent: SettingsIntent) => authority.commitIntent(intent);
  const router = createSettingsIntentRouter(
    (intent) => commit(intent),
    "synthetic",
    origin,
    (record) => authority.set(record),
  );
  if (atomic) await authority.initializeAtomic("never-linked");
  return {
    authority,
    store,
    background,
    messages,
    fetch,
    sendMessage,
    openOptionsPage,
    port(next: typeof commit) {
      commit = next;
    },
  };
}

describe("Firefox options page hides switches a phone cannot use", () => {
  const sectionRows = async (section: string) => {
    const button = await waitFor(() => screen.getByRole("button", { name: section }));
    if (button.getAttribute("aria-expanded") !== "true") await fireEvent.click(button);
    return (name: string) => screen.queryByText(name) !== null;
  };
  it.each([
    ["android", false],
    ["mac", true],
  ] as const)("Firefox on %s: end screen, live chat and sidebar ads drawn = %s; free rows and saved choices kept", async (os, desktop) => {
    const f = await installBrowser(true, os);
    vi.stubEnv("FIREFOX", "true");
    vi.stubEnv("VITE_MODERN_SETTINGS_SYNC_ENABLED", "true");
    vi.stubEnv("VITE_SUPABASE_URL", "https://synthetic.invalid");
    vi.stubEnv("VITE_SUPABASE_ANON_KEY", "synthetic-public-key");
    const before = structuredClone(f.store["still:settings"]);
    render(OptionsApp);
    let drawn = await sectionRows("YouTube Blocker");
    await waitFor(() => expect(drawn("End-of-video suggestions")).toBe(desktop));
    expect(drawn("Live chat")).toBe(desktop);
    for (const name of ["Shorts", "Related videos", "Autoplay prevention", "Comments"]) expect(drawn(name), name).toBe(true);
    drawn = await sectionRows("Facebook Blocker");
    expect(drawn("Desktop sidebar ads")).toBe(desktop);
    expect(drawn("Stories")).toBe(true);
    expect(f.store["still:settings"]).toEqual(before);
  });
});

describe("Firefox options page and a platform answer after the one-second bound", () => {
  it.each([["mac", true], ["android", false]] as const)("a late %s answer: desktop-only rows drawn afterwards = %s", async (os, desktop) => {
    await installBrowser(true, os, 1_300);
    vi.stubEnv("FIREFOX", "true");
    vi.stubEnv("VITE_MODERN_SETTINGS_SYNC_ENABLED", "true");
    vi.stubEnv("VITE_SUPABASE_URL", "https://synthetic.invalid");
    vi.stubEnv("VITE_SUPABASE_ANON_KEY", "synthetic-public-key");
    render(OptionsApp);
    const button = await waitFor(() => screen.getByRole("button", { name: "YouTube Blocker" }));
    if (button.getAttribute("aria-expanded") !== "true") await fireEvent.click(button);
    expect(screen.queryByText("Related videos")).not.toBeNull();
    expect(screen.queryByText("End-of-video suggestions")).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    const again = await waitFor(() => screen.getByRole("button", { name: "YouTube Blocker" }));
    if (again.getAttribute("aria-expanded") !== "true") await fireEvent.click(again);
    await waitFor(() => expect(screen.queryByText("End-of-video suggestions") !== null).toBe(desktop));
    expect(screen.queryByText("Live chat") !== null).toBe(desktop);
  });
});

describe("actual Chromium options mount", () => {
  it("uses the actual factory runtime binding and commits free choices with options-only telemetry", async () => {
    const f = await installBrowser();
    vi.stubEnv("VITE_MODERN_SETTINGS_SYNC_ENABLED", "true");
    vi.stubEnv("VITE_SUPABASE_URL", "https://synthetic.invalid");
    vi.stubEnv("VITE_SUPABASE_ANON_KEY", "synthetic-public-key");
    render(OptionsApp);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "YouTube Blocker" }),
      ).toBeTruthy(),
    );
    await fireEvent.click(
      screen.getByRole("button", { name: "YouTube Blocker" }),
    );
    await fireEvent.click(screen.getByRole("switch", { name: "Shorts" }));
    await waitFor(async () =>
      expect(
        requireModernSettings((await f.authority.get())!).sites[
          "youtube.shorts"
        ],
      ).toBe(false),
    );
    const toggles = () =>
      f.messages.filter(
        (message) =>
          message.action === "track" &&
          ["global_toggled", "service_toggled"].includes(String(message.name)),
      );
    expect(toggles()).toEqual([]);
    await fireEvent.click(
      screen.getByRole("switch", { name: "Still on Instagram" }),
    );
    await waitFor(() => expect(toggles()).toHaveLength(1));
    expect(toggles()[0]).toMatchObject({
      name: "service_toggled",
      props: { service: "instagram", enabled: false, where: "options" },
    });
    await fireEvent.click(screen.getByRole("switch", { name: "Still" }));
    await waitFor(() => expect(toggles()).toHaveLength(2));
    expect(toggles()[1]).toMatchObject({
      name: "global_toggled",
      props: { enabled: false, where: "options" },
    });
    expect((await f.authority.get())!.settings.globalOn).toBe(false);
    await f.background.client.flush();
    expect(f.store[QUEUE_KEY] ?? []).toEqual([]);
    expect(f.fetch).not.toHaveBeenCalled();
  });
});

describe("actual options default runtime isolation", () => {
  it("retains configured legacy choices without promoting a document or mounting D03", async () => {
    const f = await installBrowser(false);
    vi.stubEnv("VITE_MODERN_SETTINGS_SYNC_ENABLED", "");
    vi.stubEnv("VITE_SUPABASE_URL", "https://synthetic.invalid");
    vi.stubEnv("VITE_SUPABASE_ANON_KEY", "synthetic-public-key");
    const before = structuredClone(f.store["still:settings"]);
    render(OptionsApp);
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Still on/off" })).toBeTruthy(),
    );
    expect(
      screen.queryByRole("button", { name: "YouTube Blocker" }),
    ).toBeNull();
    expect(f.store["still:settings"]).toEqual(before);
    await fireEvent.click(screen.getByRole("switch", { name: "Still on/off" }));
    await waitFor(() =>
      expect(
        (f.store["still:settings"] as { settings: { globalOn: boolean } })
          .settings.globalOn,
      ).toBe(false),
    );
    expect(
      (f.store["still:settings"] as { atomic?: unknown }).atomic,
    ).toBeUndefined();
  });
});

describe("real options help and local disclosure memory", () => {
  it.each([false, true])(
    "uses actual help ports and local-only section memory (Firefox=%s)",
    async (firefox) => {
      const f = await installBrowser();
      vi.stubEnv("VITE_SUPABASE_URL", "");
      vi.stubEnv("VITE_SUPABASE_ANON_KEY", "");
      vi.stubEnv("FIREFOX", firefox ? "true" : "");
      localStorage.setItem("still-options-open", "instagram");
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      render(OptionsApp);
      await waitFor(() =>
        expect(
          screen
            .getByRole("button", { name: "Instagram Blocker" })
            .getAttribute("aria-expanded"),
        ).toBe("true"),
      );
      expect(
        screen
          .getByRole("button", { name: "YouTube Blocker" })
          .getAttribute("aria-expanded"),
      ).toBe("false");
      await fireEvent.click(
        screen.getByRole("button", { name: "YouTube Blocker" }),
      );
      expect(localStorage.getItem("still-options-open")).toBe("youtube");
      expect(
        screen
          .getByRole("button", { name: "Instagram Blocker" })
          .getAttribute("aria-expanded"),
      ).toBe("false");
      await fireEvent.click(
        screen.getByRole("button", { name: "Setup guide" }),
      );
      await fireEvent.click(
        screen.getByRole("button", { name: "Privacy policy" }),
      );
      const config = await import("../../../../core/src/ui/config.js");
      expect(open.mock.calls).toEqual([
        // Setup guide reopens the extension's own first-run page, not the website.
        ["chrome-extension://synthetic/first-run.html", "_blank", "noopener,noreferrer"],
        [config.PRIVACY_POLICY_URL, "_blank", "noopener,noreferrer"],
      ]);
      expect(
        f.messages.filter(
          (message) => message.kind === "still:settings-intent",
        ),
      ).toEqual([]);
      expect(
        screen.getByRole("button", { name: "Contact support" }),
      ).toBeTruthy();
    },
  );

  it.each([false, true])(
    "Contact support opens the mail app with exactly the support address, and prints no address (#613 F; Firefox=%s)",
    async (firefox) => {
      await installBrowser();
      vi.stubEnv("VITE_SUPABASE_URL", "");
      vi.stubEnv("VITE_SUPABASE_ANON_KEY", "");
      vi.stubEnv("FIREFOX", firefox ? "true" : "");
      const open = vi.spyOn(window, "open").mockImplementation(() => null);
      // jsdom cannot follow a mailto navigation, so the page's location is a recording stand-in.
      const location = { href: "chrome-extension://synthetic/options.html" };
      vi.stubGlobal("location", location);
      render(OptionsApp);
      // The loaded V3 Settings page's Help links (the loading fallback has no "Help" region).
      const help = await waitFor(() => screen.getByRole("region", { name: "Help" }));
      const support = within(help).getByRole("button", { name: "Contact support" });
      const config = await import("../../../../core/src/ui/config.js");
      expect(screen.queryByText(config.SUPPORT_EMAIL)).toBeNull();
      await fireEvent.click(support);
      expect(location.href).toBe("mailto:support@stillapp.fit");
      expect(location.href).toBe(`mailto:${config.SUPPORT_EMAIL}`);
      expect(open).not.toHaveBeenCalled();
    },
  );
});
