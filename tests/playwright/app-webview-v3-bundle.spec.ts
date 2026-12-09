import { expect, test, webkit, type Browser, type Page } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_SETTINGS, FEATURE_REGISTRY } from "../../packages/shared-types/src/index.js";
import { SUPPORT_EMAIL } from "../../packages/core/src/ui/config.js";
import { helpHitAreas } from "./_help-hit-areas.js";
import { expectLockedRowsOnOneLine, measureOptionRows } from "./_locked-rows.js";
import { AtomicSettingsWriter } from "../../packages/core/src/storage/atomic-settings.js";
import type { StorageAdapter, StoredSettingsRecord } from "../../packages/core/src/storage/adapter.js";

// Guard for the Apple app's single-file web view in the V3 opt-in build (VITE_APPLE_ATOMIC_SETTINGS
// with no Supabase configuration: the D12 onboarding and D04 settings screens). That build is the
// only app-webview build with dynamic import()s, and Vite resolves their preload placeholder
// (__VITE_PRELOAD__) late in its own bundle step. A single-file inliner that copies the chunk too
// early ships the raw placeholder; WKWebView then throws a ReferenceError that main.ts swallows, and
// the app shows a blank screen. This spec builds that bundle into a temporary folder (never the
// package's dist), checks it carries no unresolved Vite placeholder, and opens it over file:// in
// WebKit, the engine behind WKWebView, with a minimal stand-in for the native message port.
//
// The bundle is built with explicit values (every inherited VITE_* removed, Supabase and analytics
// empty), so it is the same bundle in either CI lane; it runs in the unconfigured lane only.

test.skip(process.env.STILL_TEST_SYNC_CONFIGURED === "true", "lane-independent bundle; runs in the unconfigured lane");

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
let outDir = "";
let html = "";

test.beforeAll(() => {
  test.setTimeout(240_000);
  outDir = mkdtempSync(join(tmpdir(), "still-app-webview-v3-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITE_")));
  const build = spawnSync(
    "pnpm",
    ["--filter", "@still/app-webview", "exec", "vite", "build", "--outDir", outDir, "--emptyOutDir"],
    {
      cwd: ROOT,
      // Explicit empty values also win over any local packages/app-webview/.env.
      env: {
        ...env,
        VITE_APPLE_ATOMIC_SETTINGS: "true",
        VITE_SUPABASE_URL: "",
        VITE_SUPABASE_ANON_KEY: "",
        VITE_POSTHOG_KEY: "",
        VITE_POSTHOG_HOST: "",
        VITE_REVIEW_SIGNIN_EMAIL: "",
      },
      encoding: "utf8",
    },
  );
  if (build.status !== 0) throw new Error(`app-webview V3 build failed:\n${build.stdout}\n${build.stderr}`);
  html = readFileSync(join(outDir, "index.html"), "utf8");
});

test.afterAll(() => {
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

test("the V3 single-file bundle carries no unresolved Vite placeholder and inlines the final chunk", () => {
  // It really is the opted-in build: the D12/D04 screens load through the dynamic imports.
  expect(html).toContain("showAppleOnboardingFirst");
  expect(html.match(/__VITE_[A-Z0-9_]+__/g) ?? []).toEqual([]);
  expect(html).not.toMatch(/__vite__mapDeps|__VITE_PRELOAD__/);
  // Single file: nothing left for file:// to fetch.
  expect(html).not.toMatch(/<script\b[^>]*\bsrc=/);
  expect(html).not.toMatch(/<link\b[^>]*\brel="stylesheet"/);
  // The inlined module is byte-for-byte the chunk Vite emitted after its own final rewrites.
  const scripts = [...html.matchAll(/<script type="module">\n([\s\S]*?)<\/script>/g)];
  expect(scripts).toHaveLength(1);
  const assets = join(outDir, "assets");
  const chunk = readdirSync(assets).filter((name) => name.endsWith(".js"));
  expect(chunk).toHaveLength(1);
  expect(scripts[0]![1]).toBe(readFileSync(join(assets, chunk[0]!), "utf8"));
});

// ---- WebKit render check -------------------------------------------------------------------------

/** An in-memory App Group holding an untouched 2.x record, initialized by the reviewed writer. */
class MemoryAppGroup implements StorageAdapter {
  record: StoredSettingsRecord | null = { settings: DEFAULT_SETTINGS, syncMetadata: null, syncEpoch: 0 };
  async get(): Promise<StoredSettingsRecord | null> {
    return this.record ? structuredClone(this.record) : null;
  }
  async set(record: StoredSettingsRecord): Promise<void> {
    const { intentCommitted: _transient, ...persisted } = record;
    this.record = structuredClone(persisted);
  }
  subscribe(): () => void {
    return () => {};
  }
}

const DESKTOP_LAYOUT_ONLY = new Set(["youtube.endscreen", "youtube.livechat", "facebook.sponsored"]);
/** The benefit snapshot for a person who owns no Still Pro, as the native access read shapes it. */
function noProSnapshot(platform: "ios" | "macos") {
  const states: Record<string, string> = { "tiktok.all": "free" };
  for (const feature of FEATURE_REGISTRY)
    states[feature.id] = feature.tier === "free" ? "free" : platform === "ios" && DESKTOP_LAYOUT_ONLY.has(feature.id) ? "unsupported" : "locked";
  return { schema: 1, generation: 1, states, refreshAfterMs: 60_000, independentProtection: [] };
}

/** Answers window.webkit.messageHandlers.still the way WebBridgeRouter.swift shapes its replies. */
function nativeHost(
  showOnboarding: boolean,
  platform: "ios" | "macos" = "ios",
  settingsUnavailable = false,
): (message: unknown) => Promise<unknown> {
  const group = new MemoryAppGroup();
  let n = 0;
  const writer = new AtomicSettingsWriter(group, () => `00000000-0000-4000-8000-${(++n).toString(16).padStart(12, "0")}`);
  let onboardingComplete = false;
  return async (message) => {
    const m = (message ?? {}) as Record<string, unknown>;
    switch (m.kind) {
      case "get":
        return group.record ? JSON.stringify(group.record) : "";
      case "settingsAtomic": {
        const command = JSON.parse(String(m.command)) as { action?: string; ownership?: "unknown" };
        if (command.action !== "initialize" || settingsUnavailable) return JSON.stringify({ status: "unavailable" });
        return JSON.stringify(await writer.initialize(command.ownership ?? "unknown"));
      }
      case "onboardingState":
        return { ok: true, shouldShow: showOnboarding && !onboardingComplete, platform, osMajorVersion: 26 };
      case "completeOnboarding":
        onboardingComplete = true;
        return { ok: true };
      case "safariSetupState":
        return platform === "ios"
          ? { ok: true, platform, extensionStatus: "unknown", enableLocation: "settingsAppStillPage" }
          : { ok: true, platform, extensionStatus: "unknown", enableLocation: "safariExtensionSettings" };
      case "receiptStatus":
        return { receipt: "noSignal" };
      case "setAccountSyncStatus":
        return { ok: true };
      case "getBenefitAccess":
        // Only a paid-on bundle (the 3.x line) asks. Answer as the app does when StoreKit and the
        // account both say no Still Pro is owned: every Still Pro row the platform supports is
        // "locked" (the desktop-layout extras are unsupported on iPhone and iPad).
        return { ok: true, snapshot: noProSnapshot(platform) };
      default:
        // analyticsContext and anything else: the reply a native host gives a message it refuses.
        throw new Error(`still: unrecognized message ${String(m.kind)}`);
    }
  };
}

let browser: Browser;
test.describe("the V3 bundle in WebKit over file://", () => {
  test.beforeAll(async () => {
    browser = await webkit.launch();
  });
  test.afterAll(async () => {
    await browser?.close();
  });

  async function open(
    showOnboarding: boolean,
    platform: "ios" | "macos" = "ios",
    settingsUnavailable = false,
    width?: number,
  ): Promise<{ page: Page; errors: string[] }> {
    const viewport = platform === "ios" ? { width: width ?? 393, height: 759 } : { width: width ?? 480, height: 900 };
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.exposeFunction("__stillGuardNative", nativeHost(showOnboarding, platform, settingsUnavailable));
    await page.addInitScript(() => {
      const w = window as unknown as {
        webkit?: unknown;
        __stillGuardNative: (message: unknown) => Promise<unknown>;
      };
      w.webkit = {
        messageHandlers: {
          still: { postMessage: (message: unknown) => w.__stillGuardNative(JSON.parse(JSON.stringify(message))) },
        },
      };
    });
    await page.goto(pathToFileURL(join(outDir, "index.html")).href);
    return { page, errors };
  }

  test("D12 onboarding renders when the native gate asks for it", async () => {
    const { page, errors } = await open(true);
    await expect(page.getByRole("heading", { name: "Welcome to Still" })).toBeVisible();
    await expect(page.getByText("Step 1 of 3")).toBeVisible();
    expect((await page.locator("#app").innerText()).trim()).not.toBe("");
    expect(errors).toEqual([]);
    await page.context().close();
  });

  test("D04 settings render once onboarding is complete", async () => {
    const { page, errors } = await open(false);
    await expect(page.getByRole("heading", { name: "Still is active" })).toBeVisible();
    await expect(page.getByRole("switch", { name: "Still", exact: true })).toBeVisible();
    expect(errors).toEqual([]);
    await page.context().close();
  });

  // A6 (owner, 22 Oct): the Mac app's settings take the canvas width, 24px side padding and 432px
  // cards in its 480px window; the iPhone keeps its 16px side padding (cards 361px at 393 wide).
  for (const [platform, x, width] of [["macos", 24, 432], ["ios", 16, 361]] as const) {
    // Review F3: the host's own containers (here the "Try again" recovery) take the same width.
    test(`D04 settings on ${platform}: the recovery's button is ${width}px wide at x ${x}`, async () => {
      const { page, errors } = await open(false, platform, true);
      const retry = page.getByRole("button", { name: "Try again" });
      await expect(retry).toBeVisible();
      // The width rule follows the platform once the first setup read reports it.
      await expect
        .poll(async () => {
          const box = (await retry.boundingBox())!;
          return `${Math.round(box.x)} ${Math.round(box.width)}`;
        })
        .toBe(`${x} ${width}`);
      expect(errors).toEqual([]);
      await page.context().close();
    });

    test(`D04 settings on ${platform}: cards are ${width}px wide at x ${x}`, async () => {
      const { page, errors } = await open(false, platform);
      await expect(page.getByRole("heading", { name: "Still is active" })).toBeVisible();
      const cards = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>(".app > *")]
          .filter((el) => el.offsetParent && el.getBoundingClientRect().height > 0)
          .map((el) => {
            const box = el.getBoundingClientRect();
            return `${el.className.split(" ")[0] || el.tagName}: ${Math.round(box.x)} ${Math.round(box.width)}`;
          }),
      );
      expect(cards.length).toBeGreaterThan(2);
      for (const card of cards) expect(card).toMatch(new RegExp(`: ${x} ${width}$`));
      expect(errors).toEqual([]);
      await page.context().close();
    });
  }

  // ISS-0122 (owner, 22 Oct): a locked Still Pro row is its name and the Still Pro chip, no switch,
  // on one line and as tall as a free row (46px), on the iPhone at 375pt and 393pt and on the Mac
  // (480px window). The bundle follows the compiled paid flag: paid off, its Still Pro rows are the
  // dormant locked rows; paid on (the 3.x line), the fake host answers that no Still Pro is owned, so
  // they are the live locked rows (data-access="locked", chip that opens Still Pro). On a phone a name wider than the space the canvas chip leaves (on macOS at 375pt only
  // "Explore recommendations", which already carries "Search stays." under it) wraps beside the chip.
  for (const [platform, width, allFit] of [
    ["ios", 375, false],
    ["ios", 393, false],
    ["macos", 480, true],
  ] as const)
    test(`D04 settings on ${platform} at ${width}px: locked rows are one 46px line with no switch`, async () => {
      const { page, errors } = await open(false, platform, false, width);
      await expect(page.getByRole("heading", { name: "Still is active" })).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const rows = await measureOptionRows(page);
      // Every Still Pro row has a settled answer (locked, or unsupported on a phone): none is left
      // checking or asking to verify, paid tier on or off.
      expect(rows.filter((row) => row.access === "verify" || row.access === "checking").map((row) => row.name)).toEqual([]);
      expectLockedRowsOnOneLine(rows, 46, `${platform} ${width}px`, allFit);
      expect(errors).toEqual([]);
      await page.context().close();
    });

  // Full-width buttons are 54px tall in the Apple apps and 44px in Chrome and Firefox (owner ruling;
  // the browser side is block-button-heights.spec.ts). In the apps the height comes from the default
  // block-button padding; see the "Full-width button heights" note in components.css.
  for (const platform of ["ios", "macos"] as const) {
    test(`D04 settings on ${platform}: full-width buttons are 54px tall`, async () => {
      const { page, errors } = await open(false, platform);
      await expect(page.getByRole("heading", { name: "Still is active" })).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const heights = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>(".primary.block, .secondary.block")]
          .filter((el) => el.offsetParent)
          .map((el) => `${el.textContent!.trim()}: ${Math.round(el.getBoundingClientRect().height)}`),
      );
      expect(heights.length, "a full-width button on the signed-out settings screen").toBeGreaterThan(0);
      for (const entry of heights) expect(entry).toMatch(/: 54$/);
      expect(errors).toEqual([]);
      await page.context().close();
    });

    // Review F2 (22 Oct): an outlined (bordered) block button is 54px too, whatever its border. The
    // real "Try again" recovery; then the host's other outlined buttons ("Verify purchase", "Link
    // Still Pro to your account", the purchase screen's "Back to Settings"), drawn in the same
    // containers the host draws them in, with the bundle's own stylesheet.
    test(`D04 settings on ${platform}: outlined full-width buttons are 54px tall`, async () => {
      const { page, errors } = await open(false, platform, true);
      const retry = page.getByRole("button", { name: "Try again" });
      await expect(retry).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      expect(Math.round((await retry.boundingBox())!.height), "Try again").toBe(54);
      const drawn = await page.evaluate(() => {
        const host = document.createElement("div");
        host.innerHTML = [
          '<div class="still-ui app" data-host="apple"><button type="button" class="secondary block">Verify purchase</button></div>',
          '<div class="still-ui app" data-host="apple"><button type="button" class="secondary block">Link Still Pro to your account</button></div>',
          '<main class="still-ui ob" data-host="apple"><button type="button" class="secondary block">Back to Settings</button><button type="button" class="primary block">Get Still Pro</button></main>',
        ].join("");
        document.body.append(host);
        return [...host.querySelectorAll("button")].map(
          (el) => `${el.textContent}: ${Math.round(el.getBoundingClientRect().height)}`,
        );
      });
      for (const entry of drawn) expect(entry).toMatch(/: 54$/);
      expect(errors).toEqual([]);
      await page.context().close();
    });
  }

  // #613 A2 and A3 (review board, 8 Dec 2026): the Still Pro screen's two-line Get Still Pro and its
  // logo headings, computed in WebKit with the bundle's own stylesheet, in light and in dark. The
  // markup is exactly what AppleProBuyButton.svelte and StaticProControlList.svelte render (pinned
  // in PurchaseView.test.ts); this bundle has no paid producer, so the screen itself is not reachable.
  for (const platform of ["ios", "macos"] as const) {
    for (const theme of ["light", "dark"] as const) {
      test(`Still Pro screen on ${platform}, ${theme}: the two-line Get Still Pro and the logo headings`, async () => {
        const { page, errors } = await open(false, platform);
        await expect(page.getByRole("heading", { name: "Still is active" })).toBeVisible();
        const drawn = await page.evaluate((theme) => {
          document.documentElement.dataset.theme = theme;
          const host = document.createElement("main");
          host.className = "still-ui ob";
          host.dataset.host = "apple";
          host.innerHTML = [
            '<section class="card card-stack"><div><p class="offer-site with-logo"><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="">Instagram Blocking</p><ul class="offer-list"><li>Stories and Highlights</li></ul></div></section>',
            '<div class="ob-actions"><button type="button" class="primary block pro-buy" aria-label="Get Still Pro"><span class="pro-buy-title">Get Still Pro</span><span class="pro-buy-term">$9.99 \u00b7 Lifetime access</span></button></div>',
          ].join("");
          document.body.append(host);
          /** A token's computed colour, resolved the way the button's own colours are. */
          const token = (name: string) => {
            const probe = document.createElement("span");
            probe.style.color = `var(${name})`;
            host.append(probe);
            const value = getComputedStyle(probe).color;
            probe.remove();
            return value;
          };
          const button = host.querySelector<HTMLElement>(".pro-buy")!;
          const [title, term] = [...button.children] as HTMLElement[];
          const heading = host.querySelector<HTMLElement>(".offer-site")!;
          const logo = heading.querySelector("img")!;
          const b = getComputedStyle(button);
          const t = getComputedStyle(title!);
          const d = getComputedStyle(term!);
          const h = getComputedStyle(heading);
          const titleBox = title!.getBoundingClientRect();
          const termBox = term!.getBoundingClientRect();
          const buttonBox = button.getBoundingClientRect();
          return {
            tokens: {
              blue: token("--still-blue"),
              onBlue: token("--on-blue"),
              onBlue2: token("--on-blue-secondary"),
              ink: token("--ink"),
            },
            button: {
              height: Math.round(buttonBox.height),
              fullWidth: Math.round(buttonBox.width) === Math.round(button.parentElement!.getBoundingClientRect().width),
              minHeight: b.minHeight,
              padding: [b.paddingTop, b.paddingRight, b.paddingBottom, b.paddingLeft],
              display: b.display,
              direction: b.flexDirection,
              align: b.alignItems,
              justify: b.justifyContent,
              gap: b.rowGap,
              radius: b.borderTopLeftRadius,
              background: b.backgroundColor,
              lineGap: Math.round((termBox.top - titleBox.bottom) * 10) / 10,
              centred:
                Math.abs(titleBox.left + titleBox.width / 2 - (buttonBox.left + buttonBox.width / 2)) < 1 &&
                Math.abs(termBox.left + termBox.width / 2 - (buttonBox.left + buttonBox.width / 2)) < 1,
            },
            title: { size: t.fontSize, weight: t.fontWeight, color: t.color },
            term: { size: d.fontSize, weight: d.fontWeight, color: d.color },
            heading: {
              display: h.display,
              align: h.alignItems,
              gap: h.columnGap,
              margin: [h.marginTop, h.marginRight, h.marginBottom, h.marginLeft],
              size: h.fontSize,
              weight: h.fontWeight,
              color: h.color,
              logo: [logo.getBoundingClientRect().width, logo.getBoundingClientRect().height, getComputedStyle(logo).flexShrink],
              logoFirst: heading.firstChild === logo,
            },
          };
        }, theme);
        expect(drawn.tokens.onBlue).not.toBe(drawn.tokens.blue);
        expect(drawn.button).toEqual({
          height: 54,
          fullWidth: true,
          minHeight: "54px",
          padding: ["9px", "16px", "9px", "16px"],
          display: "flex",
          direction: "column",
          align: "center",
          justify: "center",
          gap: "1px",
          radius: "16px",
          background: drawn.tokens.blue,
          lineGap: 1,
          centred: true,
        });
        expect(drawn.title).toEqual({ size: "16px", weight: "600", color: drawn.tokens.onBlue });
        expect(drawn.term).toEqual({ size: "13px", weight: "500", color: drawn.tokens.onBlue2 });
        expect(drawn.heading).toEqual({
          display: "flex",
          align: "center",
          gap: "8px",
          margin: ["4px", "0px", "6px", "0px"],
          size: "14px",
          weight: "600",
          color: drawn.tokens.ink,
          logo: [22, 22, "0"],
          logoFirst: true,
        });
        expect(errors).toEqual([]);
        await page.context().close();
      });
    }
  }

  // The site list is one card whose dividers sit directly between the rows (owner, 19 Oct): on the
  // iPhone 55px rows, 56px per site and a 223px card; the Mac keeps its 12.5% tighter rows (52px),
  // so 53px per site and a 211px card. Measured in WebKit, the engine of the app's web view.
  for (const [platform, row, card] of [["ios", 55, 223], ["macos", 52, 211]] as const) {
    test(`D04 settings on ${platform}: the site list's dividers sit directly between the rows`, async () => {
      const { page, errors } = await open(false, platform);
      await expect(page.locator(".site-section")).toHaveCount(4);
      if (platform === "macos") await expect(page.locator(".mac-settings")).toHaveCount(1);
      await page.evaluate(() => document.fonts.ready);
      const list = await page.evaluate(() => {
        const group = document.querySelector<HTMLElement>(".service-group")!;
        const sections = [...group.querySelectorAll<HTMLElement>(":scope > .site-section")];
        const rows = sections.map((section) => section.querySelector(".service-row")!.getBoundingClientRect());
        return {
          gap: getComputedStyle(group).rowGap,
          rows: rows.map((r) => Math.round(r.height)),
          steps: rows.slice(1).map((r, i) => Math.round(r.top - rows[i]!.top)),
          card: Math.round(group.getBoundingClientRect().height),
        };
      });
      expect(list.gap).toBe("0px");
      expect(list.rows).toEqual([row, row, row, row]);
      expect(list.steps).toEqual([row + 1, row + 1, row + 1]);
      expect(list.card).toBe(card);
      expect(errors).toEqual([]);
      await page.context().close();
    });
  }


  // #613 F (owner, 8 Dec): the Help card holds links only, in two columns: Setup guide | Privacy
  // policy, then Safari setup | Contact support. Contact support opens the mail app with the support
  // address filled in, so the address is no longer printed (it replaces ISS-0112's selectable line).
  // Measured in WebKit, the engine of the app's web view.
  for (const platform of ["ios", "macos"] as const) {
    test(`D04 settings on ${platform}: the Help links in two rows, and Contact support hands native the support mailto`, async () => {
      const { page, errors } = await open(false, platform);
      const help = page.getByRole("region", { name: "Help" });
      await help.scrollIntoViewIfNeeded();
      await expect(help.getByText(SUPPORT_EMAIL, { exact: true })).toHaveCount(0);
      await expect(help.getByRole("button")).toHaveText(["Setup guide", "Privacy policy", "Safari setup", "Contact support"]);
      const box = async (name: string) => (await help.getByRole("button", { name }).boundingBox())!;
      const [setup, privacy, safari, contact] = await Promise.all(
        ["Setup guide", "Privacy policy", "Safari setup", "Contact support"].map(box),
      );
      expect(Math.abs(setup.y - privacy.y)).toBeLessThan(1);
      expect(Math.abs(safari.y - contact.y)).toBeLessThan(1);
      expect(Math.abs(safari.x - setup.x)).toBeLessThan(1);
      expect(Math.abs(contact.x - privacy.x)).toBeLessThan(1);
      expect(safari.y).toBeGreaterThan(setup.y + setup.height - 1);
      // The Help links' invisible hit areas stay off each other's labels.
      const { heights, stolen } = await helpHitAreas(page);
      for (const name of ["Setup guide", "Privacy policy", "Contact support"])
        expect(heights[name], `${name} hit area on ${platform}`).toBeGreaterThanOrEqual(24);
      expect(stolen, `labels taken by another hit area on ${platform}`).toEqual([]);
      // The anchor the page clicks for native (openExternalLink) is exactly the support mailto.
      await page.evaluate(() => {
        const w = window as unknown as { __clicked: string[] };
        w.__clicked = [];
        HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
          w.__clicked.push(this.getAttribute("href") ?? "");
        };
      });
      await help.getByRole("button", { name: "Contact support" }).click();
      expect(await page.evaluate(() => (window as unknown as { __clicked: string[] }).__clicked)).toEqual([
        `mailto:${SUPPORT_EMAIL}`,
      ]);
      expect(errors).toEqual([]);
      await page.context().close();
    });
  }
});
