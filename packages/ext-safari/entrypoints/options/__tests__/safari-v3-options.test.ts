import type { SafariV3BuildInput } from "../../../lib/safari-v3.js";
import { afterEach, describe, expect, it, vi } from "vitest";
// Pinned to the dormant configuration (paid tier compiled off). The 3.x release ships the paid tier on;
// these cases keep the free-only fallback covered, and the *.paid-on suites cover the shipped value.
vi.mock("@still/shared-types", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@still/shared-types")>()),
  PAID_TIER_ENABLED: false,
}));
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/svelte";
import { unmount } from "svelte";
import { requireModernSettings } from "@still/core/storage";
import { SettingsCache } from "@still/core/storage";
import { EntitlementCache } from "@still/core/entitlement";
import { startSafariV3Options } from "../v3.js";
import { formatSyncTime } from "../../../../core/src/ui/v3/sync-time.js";
import { installSafari, UNPROMPTED_WRITES, type SavedShape } from "../../popup/__tests__/safari-native.fixture.js";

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
const writes = (kinds: unknown[]) => kinds.filter((kind) => UNPROMPTED_WRITES.includes(kind as string));

afterEach(async () => {
  composeGate.failBinding = false;
  for (const instance of mounted.instances.splice(0)) await unmount(instance);
  cleanup();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(saved: SavedShape, signedIn = false, env: SafariV3BuildInput = ENV) {
  const f = await installSafari({ saved, signedIn });
  document.body.innerHTML = '<div id="app"></div>';
  const load = vi.fn(() => import("../v3-mount.js"));
  const mode = await startSafariV3Options({ env, load });
  return { f, load, mode };
}

describe("Safari V3 settings page", () => {
  it.each(["legacy", "absent"] as const)("a %s record keeps today's settings page and writes nothing", async (saved) => {
    const { f, load, mode } = await open(saved);
    expect(mode).toBe("legacy");
    expect(load).not.toHaveBeenCalled();
    expect(writes(f.nativeKinds())).toEqual([]);
  });

  it("the app's atomic record: saved choices as stored, opening writes nothing, one switch is one intent", async () => {
    const { f, mode } = await open("atomic");
    expect(mode).toBe("v3");
    const tiktok = await screen.findByRole("switch", { name: "TikTok website" });
    expect(tiktok.getAttribute("aria-checked")).toBe("false");
    for (let i = 0; i < 5; i++) await flush();
    expect(writes(f.nativeKinds())).toEqual([]);
    const facebook = screen.getByRole("switch", { name: "Still on Facebook" });
    await waitFor(() => expect(facebook.getAttribute("aria-disabled")).toBeNull());
    await fireEvent.click(facebook);
    await waitFor(() => expect(f.nativeKinds().filter((k) => k === "settingsIntent")).toHaveLength(1));
    expect(f.native.find((m) => m.kind === "settingsIntent")).toMatchObject({ path: "services.facebook", value: false });
    expect(f.nativeKinds()).not.toContain("set");
    const saved = requireModernSettings((await f.nativeRecord())!);
    expect(saved.services.facebook).toBe(false);
    expect(saved.services.tiktok).toBe(false);
  });

  it("signed out: the popups' signed-out sync card, whose Sign in opens the Still app (the app owns the account)", async () => {
    await open("atomic");
    await screen.findByRole("switch", { name: "Still on Facebook" });
    await waitFor(() => expect(screen.getByRole("heading", { name: "Settings sync" })).toBeTruthy());
    expect(screen.getByText("Sync settings across devices and browsers. Free.")).toBeTruthy();
    const signIn = screen.getByRole("button", { name: "Sign in" }) as HTMLButtonElement;
    expect(signIn.disabled).toBe(false);
    const described = document.getElementById(signIn.getAttribute("aria-describedby") ?? "");
    expect(described?.textContent?.trim()).toBe("Opens the Still app");
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete account" })).toBeNull();
  });

  it.each([
    ["ios", "phone rows only"],
    ["mac", "every row"],
    [undefined, "phone rows only (unknown)"],
  ] as const)("platform %s draws %s; a phone never gets an end screen, live chat or sidebar ads switch", async (os, _name) => {
    await installSafari({ saved: "atomic" });
    document.body.innerHTML = '<div id="app"></div>';
    let drawn: readonly string[] | undefined | "unset" = "unset";
    let stop = () => {};
    const mode = await startSafariV3Options({
      env: ENV,
      platform: async () => os,
      load: async () => ({
        mountSafariV3Options(_target: HTMLElement, composition: { stop(): void }, features?: readonly string[]) {
          drawn = features;
          stop = () => composition.stop();
        },
      }),
    });
    expect(mode).toBe("v3");
    if (os === "mac") expect(drawn).toBeUndefined();
    else {
      expect(drawn).toBeInstanceOf(Array);
      for (const id of ["youtube.endscreen", "youtube.livechat", "facebook.sponsored"]) expect(drawn, id).not.toContain(id);
      for (const id of ["youtube.shorts", "instagram.reels", "facebook.reels", "youtube.autoplay", "youtube.comments"]) expect(drawn, id).toContain(id);
    }
    stop();
  });

  it.each([
    ["ios", true],
    ["mac", false],
    [undefined, false],
    ["never", false],
  ] as const)("platform %s: the Still Pro offer speaks about this device = %s (only a confirmed iPhone/iPad)", async (os, phone) => {
    await installSafari({ saved: "atomic" });
    document.body.innerHTML = '<div id="app"></div>';
    let said: boolean | undefined | "unset" = "unset";
    let stop = () => {};
    const mode = await startSafariV3Options({
      env: ENV,
      platform: os === "never" ? () => new Promise(() => {}) : async () => os,
      load: async () => ({
        mountSafariV3Options(_target: HTMLElement, composition: { stop(): void }, _features?: readonly string[], phoneArg?: boolean) {
          said = phoneArg;
          stop = () => composition.stop();
        },
      }),
    });
    expect(mode).toBe("v3");
    expect(said).toBe(phone);
    stop();
  });

  it("a late mac answer remounts without the phone wording", async () => {
    await installSafari({ saved: "atomic" });
    document.body.innerHTML = '<div id="app"></div>';
    const said: Array<boolean | undefined> = [];
    const compositions: Array<{ stop(): void }> = [];
    await startSafariV3Options({
      env: ENV,
      platform: () => new Promise((resolve) => setTimeout(() => resolve("mac"), 1_200)),
      load: async () => ({
        mountSafariV3Options(_target: HTMLElement, composition: { stop(): void }, _features?: readonly string[], phoneArg?: boolean) {
          said.push(phoneArg);
          compositions.push(composition);
          return () => {};
        },
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(said).toHaveLength(2);
    expect(said.every((value) => !value)).toBe(true);
    for (const composition of compositions) composition.stop();
  });

  it("a platform answer that never comes does not hold the page: it mounts as unknown within the bound", async () => {
    await installSafari({ saved: "atomic" });
    document.body.innerHTML = '<div id="app"></div>';
    let drawn: readonly string[] | undefined;
    let stop = () => {};
    const started = Date.now();
    const mode = await startSafariV3Options({
      env: ENV,
      platform: () => new Promise(() => {}),
      load: async () => ({
        mountSafariV3Options(_target: HTMLElement, composition: { stop(): void }, features?: readonly string[]) {
          drawn = features;
          stop = () => composition.stop();
        },
      }),
    });
    expect(mode).toBe("v3");
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(drawn).not.toContain("youtube.endscreen");
    stop();
  });

  it.each([["mac", true], ["ios", false]] as const)("a late %s answer: every row drawn afterwards = %s", async (os, upgraded) => {
    await installSafari({ saved: "atomic" });
    document.body.innerHTML = '<div id="app"></div>';
    const mounts: Array<readonly string[] | undefined> = [];
    const unmounts = vi.fn();
    const compositions: Array<{ stop(): void }> = [];
    const mode = await startSafariV3Options({
      env: ENV,
      platform: () => new Promise((resolve) => setTimeout(() => resolve(os), 1_200)),
      load: async () => ({
        mountSafariV3Options(_target: HTMLElement, composition: { stop(): void }, features?: readonly string[]) {
          mounts.push(features);
          compositions.push(composition);
          return unmounts;
        },
      }),
    });
    expect(mode).toBe("v3");
    expect(mounts).toHaveLength(1);
    expect(mounts[0]).not.toContain("youtube.endscreen");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    if (upgraded) {
      expect(mounts).toHaveLength(2);
      expect(mounts[1]).toBeUndefined();
      expect(unmounts).toHaveBeenCalledOnce();
      expect(compositions[1]).not.toBe(compositions[0]);
    } else {
      expect(mounts).toHaveLength(1);
      expect(unmounts).not.toHaveBeenCalled();
    }
    for (const composition of compositions) composition.stop();
  });

  it("a failed mount stops what it started, clears the page and hands over to legacy", async () => {
    const f = await installSafari({ saved: "atomic", signedIn: true });
    document.body.innerHTML = '<div id="app"></div>';
    const mode = await startSafariV3Options({
      env: ENV,
      load: async () => ({
        mountSafariV3Options() {
          throw new Error("mount failed");
        },
      }),
    });
    expect(mode).toBe("legacy");
    expect(document.getElementById("app")!.childNodes).toHaveLength(0);
    const polls = f.nativeKinds().filter((k) => k === "getAccountSyncStatus").length;
    await new Promise((resolve) => setTimeout(resolve, 2_300));
    expect(f.nativeKinds().filter((k) => k === "getAccountSyncStatus")).toHaveLength(polls);
    expect(f.messages.filter((m) => m.action === "track" && m.name === "opened")).toHaveLength(0);
  });

  it("signed in: the account is shown, but no sign-out, delete or sign-in (the app owns them)", async () => {
    await open("atomic", true);
    await waitFor(() => expect(screen.getByText("person@example.invalid")).toBeTruthy());
    for (const name of ["Sign out", "Delete account", "Sign in"]) expect(screen.queryByRole("button", { name })).toBeNull();
    // The synced status carries the app's reported time, as on the popup and the app itself; it
    // sits on the card's heading row (#613 E).
    const time = await waitFor(() => {
      const found = document.querySelector<HTMLTimeElement>('[data-still-card="sync"] .offer-head > .sync-head-status time');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(time.getAttribute("datetime")).toBe(new Date(5).toISOString());
    expect(time.textContent).toBe(formatSyncTime(new Date(5)));
  });

  it("configured build with modern sync: V3 over the atomic record, the account read-only (the app owns it)", async () => {
    const { mode } = await open("atomic", true, CLOUD_ENV);
    expect(mode).toBe("v3");
    await waitFor(() => expect(screen.getByText("person@example.invalid")).toBeTruthy());
    for (const name of ["Sign out", "Delete account", "Sign in", "Retry sync", "Try again"]) expect(screen.queryByRole("button", { name })).toBeNull();
  });

  it("a configured build without the modern sync flag keeps the legacy settings page and never loads V3", async () => {
    const { load, mode } = await open("atomic", true, CONFIGURED_ENV);
    expect(mode).toBe("legacy");
    expect(load).not.toHaveBeenCalled();
  });

  it("Setup guide opens the website guide; no price, purchase or restore", async () => {
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    await open("atomic");
    await screen.findByRole("switch", { name: "Still on Facebook" });
    await fireEvent.click(screen.getByRole("button", { name: /Setup guide/ }));
    expect(opened).toHaveBeenCalledWith("https://stillapp.fit/setup/", "_blank", "noopener,noreferrer");
    const text = document.body.textContent ?? "";
    for (const word of ["$", "Purchase", "Restore"]) expect(text).not.toContain(word);
    // Owner decision 24: "Still Pro" appears only as the inert locked-row label beside a lock.
    const locks = [...document.querySelectorAll<HTMLElement>(".lock-pro")];
    expect(locks.length).toBeGreaterThan(0);
    for (const lock of locks) {
      expect(lock.getAttribute("aria-disabled")).toBe("true");
      expect(lock.textContent).toBe("Still Pro");
      // Dormant rows name their feature without promising an unavailable destination.
      expect(lock.getAttribute("aria-label")).toMatch(/^.+\. Included in Still Pro\.$/);
      expect(lock.getAttribute("aria-describedby")).toBeTruthy();
    }
    expect(screen.getAllByRole("button", { name: /^.+\. Included in Still Pro\./ })).toEqual(locks);
    expect(text.length - text.replaceAll("Still Pro", "").length).toBe(locks.length * "Still Pro".length);
    expect(screen.queryByRole("button", { name: /Get Still Pro/ })).toBeNull();
  });

  it("Contact support opens the mail app with exactly the support address; no address is printed (#613 F)", async () => {
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    // jsdom cannot follow a mailto navigation, so the page's location is a recording stand-in.
    const location = { href: "safari-web-extension://synthetic/options.html" };
    await open("atomic", true);
    await waitFor(() => expect(screen.getByText("person@example.invalid")).toBeTruthy());
    vi.stubGlobal("location", location);
    const help = screen.getByRole("region", { name: "Help" });
    expect(within(help).queryByText("support@stillapp.fit")).toBeNull();
    // The Apple app owns the account: the links box has no Sign out or Delete account here.
    expect([...within(help).getAllByRole("button")].map((b) => b.textContent!.trim())).toEqual([
      "Setup guide",
      "Privacy policy",
      "Contact support",
    ]);
    await fireEvent.click(within(help).getByRole("button", { name: "Contact support" }));
    expect(location.href).toBe("mailto:support@stillapp.fit");
    expect(opened).not.toHaveBeenCalled();
  });
});

describe("Safari V3 settings page: stylesheets and the first read", () => {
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
    const mode = await startSafariV3Options({
      env: ENV,
      load: async () => {
        v3Link(); // what the dynamic import does before the components exist
        return {
          mountSafariV3Options() {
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
    const mode = await startSafariV3Options({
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
    const mode = await startSafariV3Options({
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
    const mode = await startSafariV3Options({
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

describe("startSafariV3Options: a failed mount stops every watcher", () => {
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
    const mode = await startSafariV3Options({
      env: ENV,
      load: async () => ({
        mountSafariV3Options(_target: HTMLElement, composition: { binding: { stop(): void } }) {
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

describe("startSafariV3Options: the composition itself throws", () => {
  it("hands over to legacy, stops what it started and leaves only the page's own stylesheet", async () => {
    const f = await installSafari({ saved: "atomic", signedIn: true });
    document.body.innerHTML = '<div id="app"></div>';
    document.head.innerHTML = '<link rel="stylesheet" href="legacy.css">';
    composeGate.failBinding = true;
    const mount = vi.fn();
    const mode = await startSafariV3Options({
      env: ENV,
      load: async () => {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = "v3-components.css";
        document.head.append(link);
        return { mountSafariV3Options: mount };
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
