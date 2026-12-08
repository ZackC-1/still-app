import type { SafariV3BuildInput } from "../../../lib/safari-v3.js";
import { afterEach, describe, expect, it, vi } from "vitest";
// Pinned to the dormant configuration (paid tier compiled off). The 3.x release ships the paid tier on;
// these cases keep the free-only fallback covered, and the *.paid-on suites cover the shipped value.
vi.mock("@still/shared-types", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@still/shared-types")>()),
  PAID_TIER_ENABLED: false,
}));
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/svelte";
import { unmount } from "svelte";
import { requireModernSettings } from "@still/core/storage";
import { SettingsCache } from "@still/core/storage";
import { EntitlementCache } from "@still/core/entitlement";
import { startSafariV3Popup } from "../v3.js";
import { formatSyncTime } from "../../../../core/src/ui/v3/sync-time.js";
import { installSafari, UNPROMPTED_WRITES, type SavedShape } from "./safari-native.fixture.js";

const mounted = vi.hoisted(() => ({ instances: [] as Record<string, unknown>[] }));
vi.mock("svelte", async (importOriginal) => {
  const real = await importOriginal<typeof import("svelte")>();
  return {
    ...real,
    mount: (component: Parameters<typeof real.mount>[0], options: Parameters<typeof real.mount>[1]) => {
      const instance = real.mount(component, options);
      mounted.instances.push(instance);
      return instance;
    },
  };
});

// Lets one test make the composition itself throw (the binding is its last step).
const composeGate = vi.hoisted(() => ({ failBinding: false }));
vi.mock("../../../../core/src/ui/v3/desktop-popup-binding.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../../core/src/ui/v3/desktop-popup-binding.js")>();
  return {
    ...real,
    createDesktopPopupBinding: (...args: Parameters<typeof real.createDesktopPopupBinding>) => {
      if (composeGate.failBinding) throw new Error("binding failed");
      return real.createDesktopPopupBinding(...args);
    },
  };
});

const ENV = { atomicSettingsFlag: "true", modernSyncFlag: undefined, supabaseUrl: undefined, supabaseAnonKey: undefined };
const CLOUD_ENV = { atomicSettingsFlag: undefined, modernSyncFlag: "true", supabaseUrl: "https://still-audit.invalid", supabaseAnonKey: "public-audit-placeholder" };
const CONFIGURED_ENV = { ...CLOUD_ENV, modernSyncFlag: undefined };
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

afterEach(async () => {
  composeGate.failBinding = false;
  for (const instance of mounted.instances.splice(0)) await unmount(instance);
  cleanup();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(saved: SavedShape, options: { platform?: string; signedIn?: boolean; lastSyncedAt?: number; projection?: boolean; down?: boolean; env?: SafariV3BuildInput } = {}) {
  const f = await installSafari({ saved, ...options });
  if (options.down) f.setNativeDown(true);
  document.body.innerHTML = '<div id="app"></div>';
  const load = vi.fn(() => import("../v3-mount.js"));
  const mode = await startSafariV3Popup({ env: options.env ?? ENV, load });
  return { f, load, mode };
}

const writes = (kinds: unknown[]) => kinds.filter((kind) => UNPROMPTED_WRITES.includes(kind as string));
const text = () => document.body.textContent ?? "";

describe("Safari V3 popup: runtime record gate", () => {
  it.each([
    ["legacy record", "legacy", {}],
    ["nothing saved", "absent", {}],
    ["app unreachable and no atomic copy in browser storage", "atomic", { down: true }],
  ] as const)("%s keeps today's legacy popup and writes nothing", async (_name, saved, options) => {
    const { f, load, mode } = await open(saved, options);
    expect(mode).toBe("legacy");
    // The V3 components and their global stylesheet are never even loaded.
    expect(load).not.toHaveBeenCalled();
    expect(document.querySelector(".still-ui")).toBeNull();
    expect(writes(f.nativeKinds())).toEqual([]);
    expect(f.store["still:settings"]).toBeUndefined();
  });

  it("the app's atomic record mounts V3, also from the retained copy while the app is unreachable", async () => {
    const { load, mode } = await open("atomic", { projection: true, down: true });
    expect(mode).toBe("v3");
    expect(load).toHaveBeenCalledOnce();
    // Last-known choices, held: never a fresh confirmation, and recovery is offered.
    await waitFor(() => expect(screen.getByText("Settings are unavailable.")).toBeTruthy());
    expect(screen.getByRole("switch", { name: "Still" }).getAttribute("aria-disabled")).toBe("true");
  });
});

describe("Safari V3 popup: surfaces", () => {
  it("iOS gets MobilePopup with saved choices exactly as stored, and opening writes nothing", async () => {
    const { f, mode } = await open("atomic");
    expect(mode).toBe("v3");
    const before = structuredClone(await f.nativeRecord());
    await waitFor(() => expect(screen.getByRole("button", { name: "Still settings" })).toBeTruthy());
    // The phone popup: not the Mac's desktop frame (P3-23 gave both popups the same button name).
    expect(document.querySelector(".popup.desktop-popup")).toBeNull();
    expect(screen.getByRole("switch", { name: "TikTok website" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("switch", { name: "Still on YouTube" }).getAttribute("aria-checked")).toBe("true");
    for (let i = 0; i < 5; i++) await flush();
    expect(writes(f.nativeKinds())).toEqual([]);
    expect(await f.nativeRecord()).toEqual(before);
    await fireEvent.click(screen.getByRole("button", { name: "Still settings" }));
    expect(f.openOptionsPage).toHaveBeenCalledOnce();
  });

  it("macOS gets DesktopPopup with the owner-approved Settings label \"Still settings\" (decision 27)", async () => {
    await open("atomic", { platform: "mac" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Still settings" })).toBeTruthy());
    expect(document.querySelector(".popup.desktop-popup")).not.toBeNull();
    expect(screen.queryByRole("button", { name: /Find Still in/ })).toBeNull();
    expect(screen.getByRole("heading", { name: "Still is active" })).toBeTruthy();
  });

  it("an unreadable platform falls back to the mobile popup", async () => {
    const f = await installSafari({ saved: "atomic" });
    document.body.innerHTML = '<div id="app"></div>';
    await startSafariV3Popup({ env: ENV, platform: () => Promise.reject(new Error("no")) });
    await waitFor(() => expect(screen.getByRole("button", { name: "Still settings" })).toBeTruthy());
    expect(document.querySelector(".popup.desktop-popup")).toBeNull();
    expect(writes(f.nativeKinds())).toEqual([]);
  });
});

describe("Safari V3 popup: a platform answer after the bound", () => {
  const late = (os: string) => () => new Promise<string>((resolve) => setTimeout(() => resolve(os), 1_200));

  it("a late mac answer upgrades the open phone popup to the desktop popup", async () => {
    const f = await installSafari({ saved: "atomic" });
    document.body.innerHTML = '<div id="app"></div>';
    expect(await startSafariV3Popup({ env: ENV, platform: late("mac") })).toBe("v3");
    await waitFor(() => expect(screen.getByRole("button", { name: "Still settings" })).toBeTruthy());
    expect(document.querySelector(".popup.desktop-popup")).toBeNull();
    await waitFor(() => expect(document.querySelector(".popup.desktop-popup")).not.toBeNull(), { timeout: 2_000 });
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Still settings" })).toHaveLength(1));
    expect(f.messages.filter((m) => m.action === "track" && m.name === "opened")).toHaveLength(1);
    expect(writes(f.nativeKinds())).toEqual([]);
  });

  it("a late ios answer keeps the phone popup", async () => {
    await installSafari({ saved: "atomic" });
    document.body.innerHTML = '<div id="app"></div>';
    await startSafariV3Popup({ env: ENV, platform: late("ios") });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(screen.getByRole("button", { name: "Still settings" })).toBeTruthy();
    expect(document.querySelector(".popup.desktop-popup")).toBeNull();
  });
});

describe("Safari V3 popup: saving", () => {
  it.each(["ios", "mac"])("%s: one switch is exactly one native intent, mirrored for blocking and reported once", async (platform) => {
    const { f } = await open("atomic", { platform });
    const instagram = await screen.findByRole("switch", { name: "Still on Instagram" });
    await waitFor(() => expect(instagram.getAttribute("aria-disabled")).toBeNull());
    await fireEvent.click(instagram);
    await waitFor(() => expect(f.nativeKinds().filter((k) => k === "settingsIntent")).toHaveLength(1));
    const intent = f.native.find((m) => m.kind === "settingsIntent")!;
    expect(intent).toMatchObject({ path: "services.instagram", value: false });
    expect(f.nativeKinds()).not.toContain("set");
    expect(requireModernSettings((await f.nativeRecord())!).services.instagram).toBe(false);
    // The committed record reaches browser.storage, which is what the content scripts read.
    await waitFor(() =>
      expect((f.store["still:settings"] as { settings: { services: { instagram: boolean } } }).settings.services.instagram).toBe(false),
    );
    await waitFor(() =>
      expect(f.messages.filter((m) => m.event === "service_toggled" || (m as { name?: string }).name === "service_toggled")).toHaveLength(1),
    );
    // The saved TikTok Off is untouched by an unrelated switch.
    expect(requireModernSettings((await f.nativeRecord())!).services.tiktok).toBe(false);
  });

  it("app unreachable at save: switches held, recovery offered, Try again only reads", async () => {
    const { f } = await open("atomic");
    const instagram = await screen.findByRole("switch", { name: "Still on Instagram" });
    await waitFor(() => expect(instagram.getAttribute("aria-disabled")).toBeNull());
    f.setNativeDown(true);
    await fireEvent.click(instagram);
    await waitFor(() => expect(screen.getByText("Settings are unavailable.")).toBeTruthy());
    expect(screen.getByRole("switch", { name: "Still" }).getAttribute("aria-disabled")).toBe("true");
    // The failed action permits one automatic read (still failing); let it settle first, since a
    // Try again during it joins that same single-flight read rather than starting another.
    for (let i = 0; i < 5; i++) await flush();
    const intents = f.nativeKinds().filter((k) => k === "settingsIntent").length;
    const gets = f.nativeKinds().filter((k) => k === "get").length;
    f.setNativeDown(false);
    await fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByText("Settings are unavailable.")).toBeNull());
    expect(f.nativeKinds().filter((k) => k === "settingsIntent")).toHaveLength(intents);
    // At least the one recovery read; account-status polling may add its own reads meanwhile.
    expect(f.nativeKinds().filter((k) => k === "get").length).toBeGreaterThanOrEqual(gets + 1);
    expect(screen.getByRole("switch", { name: "Still on Instagram" }).getAttribute("aria-checked")).toBe("true");
  });
});

describe("Safari V3 popup: what is never offered", () => {
  it.each(["ios", "mac"])("%s signed in: the account is shown, but no account action the app owns", async (platform) => {
    await open("atomic", { platform, signedIn: true });
    await waitFor(() => expect(screen.getByText("person@example.invalid")).toBeTruthy());
    for (const name of ["Sign out", "Delete account", "Sign in", "Try again"])
      expect(screen.queryByRole("button", { name })).toBeNull();
  });

  it.each(["ios", "mac"])("%s signed in: the heading row's synced status carries the time the Still app reported", async (platform) => {
    // Owner, 19 Oct: "Synced · Today at 2:10 PM" on the iPhone sheet and the Mac popover, as in the
    // app. The time is the app's own, read from the App Group account status. Since #613 G (owner,
    // 8 Dec) it sits on the "Settings sync" heading row, as on the Settings card.
    const syncedAt = Date.now() - 60_000;
    await open("atomic", { platform, signedIn: true, lastSyncedAt: syncedAt });
    const time = await waitFor(() => {
      const found = document.querySelector<HTMLTimeElement>(".offer-head > .sync-head-status time");
      expect(found).not.toBeNull();
      return found!;
    });
    expect(time.getAttribute("datetime")).toBe(new Date(syncedAt).toISOString());
    expect(time.textContent).toBe(formatSyncTime(new Date(syncedAt)));
    expect(time.textContent).toMatch(/^Today at /);
    expect(time.closest(".sync-head-status")!.textContent!.replace(/\s+/g, " ")).toContain(` · `);
    expect(document.querySelector(".status-line")).toBeNull();
  });

  it.each(["ios", "mac"])("%s configured build with modern sync: V3 over the atomic record, the account read-only (the app owns it)", async (platform) => {
    const { mode } = await open("atomic", { platform, signedIn: true, env: CLOUD_ENV });
    expect(mode).toBe("v3");
    await waitFor(() => expect(screen.getByText("person@example.invalid")).toBeTruthy());
    for (const name of ["Sign out", "Delete account", "Sign in", "Try again", "Retry sync"])
      expect(screen.queryByRole("button", { name })).toBeNull();
  });

  it("a configured build without the modern sync flag keeps the legacy popup and never loads V3", async () => {
    const { load, mode } = await open("atomic", { signedIn: true, env: CONFIGURED_ENV });
    expect(mode).toBe("legacy");
    expect(load).not.toHaveBeenCalled();
  });

  it.each(["ios", "mac"])("%s: no price, purchase, paywall or Open Still route", async (platform) => {
    await open("atomic", { platform });
    await screen.findByRole("switch", { name: "Still on Instagram" });
    // Owner decision 24: a Pro row shows the locked design ("Still Pro" beside a lock) and is inert.
    // That label is the only place "Still Pro" may appear; nothing names, sells or opens it.
    if (platform === "mac") await fireEvent.click(screen.getByRole("button", { name: "YouTube Blocker" }));
    const locks = [...document.querySelectorAll<HTMLElement>(".lock-pro")];
    expect(locks.length).toBeGreaterThan(0);
    for (const lock of locks) {
      expect(lock.getAttribute("aria-disabled")).toBe("true");
      expect(lock.textContent).toBe("Still Pro");
      // A dormant lock names its feature without promising an unavailable destination.
      expect(lock.getAttribute("aria-label")).toMatch(/^.+\. Included in Still Pro\.$/);
      expect(lock.getAttribute("aria-describedby")).toBeTruthy();
    }
    expect(screen.getAllByRole("button", { name: /^.+\. Included in Still Pro\.$/ })).toEqual(locks);
    const outsideLocks = text().replaceAll("Still Pro", "").length;
    expect(text().length - outsideLocks).toBe(locks.length * "Still Pro".length);
    for (const word of ["$", "Purchase", "Open the Still app", "Restore"]) expect(text()).not.toContain(word);
    expect(screen.queryByRole("button", { name: /See Still Pro in the Still app/ })).toBeNull();
  });
});

describe("Safari V3 popup: Sign in hands off to the Still app (ISS-0032)", () => {
  it("Mac signed out: Sign in asks the app's native handler to open still://sync, then closes", async () => {
    const close = vi.spyOn(window, "close").mockImplementation(() => {});
    const { f } = await open("atomic", { platform: "mac" });
    await fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(f.native.filter((m) => m.kind === "openAppRoute")).toEqual([{ kind: "openAppRoute", route: "sync" }]);
    expect(f.createTab).not.toHaveBeenCalled();
    // Navigation only: nothing about the saved settings changes.
    expect(writes(f.nativeKinds())).toEqual([]);
  });

  it("iPhone signed out: Sign in opens the fixed still://sync link in a Safari tab", async () => {
    const close = vi.spyOn(window, "close").mockImplementation(() => {});
    const { f } = await open("atomic", { platform: "ios" });
    await fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(f.createTab.mock.calls).toEqual([[{ url: "still://sync" }]]);
    expect(f.nativeKinds()).not.toContain("openAppRoute");
    expect(writes(f.nativeKinds())).toEqual([]);
  });
});

describe("Safari V3 popup: a refused hand-off says so", () => {
  it("iPhone: when Safari will not open the still:// tab, the popup asks the person to open the app", async () => {
    const close = vi.spyOn(window, "close").mockImplementation(() => {});
    const { f } = await open("atomic", { platform: "ios" });
    f.createTab.mockRejectedValueOnce(new Error("refused"));
    expect(screen.queryByRole("alert")).toBeNull();
    await fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Open the Still app to continue.");
    expect(close).not.toHaveBeenCalled();
    // The next attempt clears it; this one succeeds and the popup closes.
    await fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(f.createTab).toHaveBeenCalledTimes(2);
  });
});

describe("Safari V3 popup: a failed mount", () => {
  const tracked = (f: Awaited<ReturnType<typeof installSafari>>, name: string) =>
    f.messages.filter((m) => m.action === "track" && m.name === name);

  it("a mounted popup reports opened exactly once", async () => {
    const { f } = await open("atomic");
    await screen.findByRole("switch", { name: "Still on Instagram" });
    await waitFor(() => expect(tracked(f, "opened")).toHaveLength(1));
  });

  it("stops everything it started, clears the page and hands over to legacy", async () => {
    const f = await installSafari({ saved: "atomic", signedIn: true });
    document.body.innerHTML = '<div id="app"></div>';
    const mode = await startSafariV3Popup({
      env: ENV,
      load: async () => ({
        mountSafariV3Popup(target: HTMLElement) {
          target.append(document.createElement("section"));
          throw new Error("mount failed");
        },
      }),
    });
    expect(mode).toBe("legacy");
    expect(document.getElementById("app")!.childNodes).toHaveLength(0);
    const polls = f.nativeKinds().filter((k) => k === "getAccountSyncStatus").length;
    await new Promise((resolve) => setTimeout(resolve, 2_300));
    // Account polling (every 2s) was stopped, no opened event was sent, nothing was written.
    expect(f.nativeKinds().filter((k) => k === "getAccountSyncStatus")).toHaveLength(polls);
    expect(tracked(f, "opened")).toHaveLength(0);
    expect(writes(f.nativeKinds())).toEqual([]);
  });

  it("a component module that fails to load hands over to legacy before anything starts", async () => {
    const f = await installSafari({ saved: "atomic" });
    document.body.innerHTML = '<div id="app"></div>';
    const mode = await startSafariV3Popup({ env: ENV, load: () => Promise.reject(new Error("chunk")) });
    expect(mode).toBe("legacy");
    expect(f.messages.filter((m) => m.kind === "reconcile")).toHaveLength(0);
    expect(f.nativeKinds().filter((k) => k === "getAccountSyncStatus")).toHaveLength(0);
  });
});

describe("Safari V3 popup: stylesheets and the first read", () => {
  const links = () => [...document.head.querySelectorAll('link[rel="stylesheet"]')].map((l) => l.getAttribute("href"));
  const v3Link = () => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = "v3-components.css";
    document.head.append(link);
  };
  afterEach(() => {
    document.head.innerHTML = "";
  });

  it("a failed mount removes the V3 stylesheets Vite preloaded and keeps the page's own", async () => {
    await installSafari({ saved: "atomic" });
    document.body.innerHTML = '<div id="app"></div>';
    document.head.innerHTML = '<link rel="stylesheet" href="legacy.css">';
    const mode = await startSafariV3Popup({
      env: ENV,
      load: async () => {
        v3Link(); // what the dynamic import does before the components exist
        return {
          mountSafariV3Popup() {
            throw new Error("mount failed");
          },
        };
      },
    });
    expect(mode).toBe("legacy");
    expect(links()).toEqual(["legacy.css"]);
  });

  it("a component module that fails to load also leaves no V3 stylesheet behind", async () => {
    await installSafari({ saved: "atomic" });
    document.body.innerHTML = '<div id="app"></div>';
    document.head.innerHTML = '<link rel="stylesheet" href="legacy.css">';
    const mode = await startSafariV3Popup({
      env: ENV,
      load: async () => {
        v3Link();
        throw new Error("chunk");
      },
    });
    expect(mode).toBe("legacy");
    expect(links()).toEqual(["legacy.css"]);
  });

  it("a mounted V3 screen keeps its stylesheets", async () => {
    await installSafari({ saved: "atomic" });
    document.body.innerHTML = '<div id="app"></div>';
    const real = await import("../v3-mount.js");
    const mode = await startSafariV3Popup({
      env: ENV,
      load: async () => {
        v3Link();
        return real;
      },
    });
    expect(mode).toBe("v3");
    expect(links()).toEqual(["v3-components.css"]);
  });

  it("shows \"Loading your settings…\" until the first read answers, never \"Settings are unavailable.\"", async () => {
    const f = await installSafari({ saved: "atomic" });
    const record = await f.nativeRecord();
    f.holdReads();
    document.body.innerHTML = '<div id="app"></div>';
    const mode = await startSafariV3Popup({
      env: ENV,
      probe: async () => record,
      load: () => import("../v3-mount.js"),
    });
    expect(mode).toBe("v3");
    expect(screen.getByText("Loading your settings…")).toBeTruthy();
    expect(screen.queryByText("Settings are unavailable.")).toBeNull();
    for (let i = 0; i < 5; i++) await flush();
    expect(screen.getByText("Loading your settings…")).toBeTruthy();
    f.releaseReads();
    await screen.findByRole("switch", { name: "Still on Instagram" });
    expect(screen.queryByText("Loading your settings…")).toBeNull();
  });
});

describe("startSafariV3Popup: a failed mount stops every watcher", () => {
  it("stops the settings watch, the entitlement watch and the binding, and leaves no storage listener", async () => {
    const f = await installSafari({ saved: "atomic", signedIn: true });
    document.body.innerHTML = '<div id="app"></div>';
    const stops = { settings: vi.fn(), entitlement: vi.fn(), binding: vi.fn() };
    const watchSettings = SettingsCache.prototype.watch;
    vi.spyOn(SettingsCache.prototype, "watch").mockImplementation(function (this: SettingsCache) {
      const stop = watchSettings.call(this);
      return () => {
        stops.settings();
        stop();
      };
    });
    const watchEntitlement = EntitlementCache.prototype.watch;
    vi.spyOn(EntitlementCache.prototype, "watch").mockImplementation(function (this: EntitlementCache) {
      const stop = watchEntitlement.call(this);
      return () => {
        stops.entitlement();
        stop();
      };
    });
    let listenersWhileMounting = 0;
    const mode = await startSafariV3Popup({
      env: ENV,
      load: async () => ({
        mountSafariV3Popup(_target: HTMLElement, composition: { binding: { stop(): void } }) {
          const stop = composition.binding.stop.bind(composition.binding);
          composition.binding.stop = () => {
            stops.binding();
            stop();
          };
          listenersWhileMounting = f.storageListenerCount();
          throw new Error("mount failed");
        },
      }),
    });
    expect(mode).toBe("legacy");
    expect(listenersWhileMounting).toBeGreaterThan(0); // they really were running
    expect(stops.settings).toHaveBeenCalledOnce();
    expect(stops.entitlement).toHaveBeenCalledOnce();
    expect(stops.binding).toHaveBeenCalledOnce();
    expect(f.storageListenerCount()).toBe(0);
  });
});

describe("startSafariV3Popup: the composition itself throws", () => {
  it("hands over to legacy, stops what it started and leaves only the page's own stylesheet", async () => {
    const f = await installSafari({ saved: "atomic", signedIn: true });
    document.body.innerHTML = '<div id="app"></div>';
    document.head.innerHTML = '<link rel="stylesheet" href="legacy.css">';
    composeGate.failBinding = true;
    const mount = vi.fn();
    const mode = await startSafariV3Popup({
      env: ENV,
      load: async () => {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = "v3-components.css";
        document.head.append(link);
        return { mountSafariV3Popup: mount };
      },
    });
    expect(mode).toBe("legacy");
    expect(mount).not.toHaveBeenCalled();
    expect([...document.head.querySelectorAll('link[rel="stylesheet"]')].map((l) => l.getAttribute("href"))).toEqual([
      "legacy.css",
    ]);
    expect(f.storageListenerCount()).toBe(0);
    document.head.innerHTML = "";
  });
});
