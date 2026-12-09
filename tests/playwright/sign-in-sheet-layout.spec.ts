import { expect, test, chromium, webkit, type Browser, type BrowserType, type Page } from "@playwright/test";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The shared sign-in panel's layout after the purchase review board (#613, 8 Dec 2026), measured in
// real engines: WebKit (the Apple apps' web view) and Chromium (the browser Settings page). jsdom
// computes no layout, so the fidelity tests pin the stylesheet; this spec pins what it produces:
//
//   * B6: in the apps, the purchase email step and code step are the same height within 1px, at
//     390px (iPhone) and in a Mac window, with a short address and no error line.
//   * B5: the links are 32px tall, Cancel sits 6px under what is above it, and each link's
//     invisible hit area reaches toward 44px without overlapping the next control's.
//   * D: the price row is one line in the 480px panel at the default text size, wraps rather than
//     overflows in a narrow one, and its colors are the ink tokens in light and dark.
//
// The panel is the shipped component and stylesheet, served by Vite from a small harness page
// (sign-in-sheet-harness/); it needs no build output, so it runs in the unconfigured lane only.

test.skip(process.env.STILL_TEST_SYNC_CONFIGURED === "true", "lane-independent component layout; runs in the unconfigured lane");

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
let server: { close(): Promise<void>; resolvedUrls?: { local: string[] } | null } | undefined;
let base = "";
const browsers = new Map<BrowserType, Browser>();

test.beforeAll(async () => {
  test.setTimeout(120_000);
  // Vite and the Svelte plugin are already installed for @still/core's component tests.
  const coreRequire = createRequire(join(ROOT, "packages/core/package.json"));
  const load = (id: string) => import(pathToFileURL(coreRequire.resolve(id)).href);
  const { createViteServer } = await load("vitest/node");
  const { svelte, vitePreprocess } = await load("@sveltejs/vite-plugin-svelte");
  const vite = await createViteServer({
    configFile: false,
    root: join(ROOT, "tests/playwright/sign-in-sheet-harness"),
    logLevel: "error",
    plugins: [svelte({ configFile: false, preprocess: vitePreprocess() })],
    resolve: {
      alias: [{ find: /^@still\/shared-types$/, replacement: join(ROOT, "packages/shared-types/src/index.ts") }],
    },
    server: { port: 0, host: "127.0.0.1", fs: { allow: [ROOT] } },
  });
  await vite.listen();
  server = vite;
  base = vite.resolvedUrls!.local[0]!;
});

test.afterAll(async () => {
  for (const browser of browsers.values()) await browser.close();
  await server?.close();
});

async function open(
  engine: BrowserType,
  width: number,
  query: Record<string, string>,
  colorScheme: "light" | "dark" = "light",
): Promise<Page> {
  let browser = browsers.get(engine);
  if (!browser) {
    browser = await engine.launch();
    browsers.set(engine, browser);
  }
  const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme });
  const page = await context.newPage();
  await page.goto(`${base}?${new URLSearchParams(query)}`);
  await page.waitForFunction(() => window.__ready === true, null, { timeout: 30_000 });
  return page;
}

/** Within 1px: the centre-line scan samples every 0.25px and both edges hit the control. */
const near = (value: number, target: number, what: string) =>
  expect(Math.abs(value - target), `${what}: ${value}px, expected ${target}px`).toBeLessThanOrEqual(1);

const panelHeight = (page: Page) =>
  page.getByRole("dialog").evaluate((el) => el.getBoundingClientRect().height);

/**
 * Each secondary action's drawn box and its hit area along its centre line (elementFromPoint), and
 * every point on another control that a link's hit area would take.
 */
async function hitAreas(page: Page) {
  return page.getByRole("dialog").evaluate((dialog) => {
    const owns = (target: Element | null, el: Element) => !!target && (target === el || el.contains(target));
    const links = [...dialog.querySelectorAll<HTMLElement>("button.link, button.dismiss")];
    const controls = [...dialog.querySelectorAll<HTMLElement>("button, input")];
    const result: Record<string, { box: number; area: number; top: number; bottom: number; gapAbove: number }> = {};
    for (const link of links) {
      const box = link.getBoundingClientRect();
      const x = box.left + box.width / 2;
      let top = Infinity;
      let bottom = -Infinity;
      for (let y = box.top - 30; y <= box.bottom + 30; y += 0.25) {
        if (owns(document.elementFromPoint(x, y), link)) {
          top = Math.min(top, y);
          bottom = Math.max(bottom, y);
        }
      }
      const previous = link.previousElementSibling?.getBoundingClientRect();
      result[link.textContent!.trim()] = {
        box: box.height,
        area: bottom - top + 0.25,
        top: box.top - top,
        bottom: bottom + 0.25 - box.bottom,
        gapAbove: previous ? box.top - previous.bottom : NaN,
      };
    }
    const stolen: string[] = [];
    for (const control of controls) {
      const box = control.getBoundingClientRect();
      for (let y = box.top + 0.5; y < box.bottom; y += 0.5) {
        const hit = document.elementFromPoint(box.left + box.width / 2, y);
        if (!owns(hit, control)) stolen.push(`${control.textContent?.trim() || control.id} at ${y.toFixed(1)}`);
      }
    }
    return { result, stolen };
  });
}

test.describe("the sign-in panel in the Apple apps (WebKit)", () => {
  for (const [platform, width] of [["iPhone", 390], ["Mac", 720]] as const) {
    test(`B6 on ${platform} (${width}px): the purchase email and code steps are the same height`, async () => {
      const email = await open(webkit, width, { host: "apple", step: "email" });
      const code = await open(webkit, width, { host: "apple", step: "code", address: "you@example.com" });
      // Same rows on both: grip, heading, one prompt line, field label, field, main button, one link, Cancel.
      const rows = (page: Page) =>
        page.getByRole("dialog").evaluate((el) =>
          [...el.querySelectorAll("h2, p, label, input, button")].filter((node) => (node as HTMLElement).offsetParent).length,
        );
      expect(await rows(email)).toBe(7);
      expect(await rows(code)).toBe(7);
      const [a, b] = [await panelHeight(email), await panelHeight(code)];
      expect(Math.abs(a - b), `email ${a}px, code ${b}px`).toBeLessThanOrEqual(1);
      await email.context().close();
      await code.context().close();
    });
  }

  test("B5: 32px links, Cancel 6px under the link, hit areas toward 44px that never overlap", async () => {
    for (const step of ["email", "code"] as const) {
      const page = await open(webkit, 390, { host: "apple", step });
      const { result, stolen } = await hitAreas(page);
      const link = step === "email" ? "Buy without an account" : "Send a new code";
      expect(result[link]!.box, `${link} drawn height`).toBeCloseTo(32, 0);
      expect(result.Cancel!.box).toBeCloseTo(32, 0);
      expect(result.Cancel!.gapAbove, "Cancel sits 6px under the link").toBeCloseTo(6, 0);
      // The link and Cancel share the 6px between them, 3px each; every other edge reaches 6px.
      near(result[link]!.top, 6, `${link} reach above`);
      near(result[link]!.bottom, 3, `${link} reach below`);
      near(result.Cancel!.top, 3, "Cancel reach above");
      near(result.Cancel!.bottom, 6, "Cancel reach below");
      expect(result[link]!.area).toBeGreaterThanOrEqual(40.5);
      expect(result.Cancel!.area).toBeGreaterThanOrEqual(40.5);
      expect(stolen, `controls taken by a neighbour's hit area on the ${step} step`).toEqual([]);
      await page.context().close();
    }
  });
});

test.describe("the sign-in panel in Chrome and Firefox (Chromium)", () => {
  test("B5: on the purchase email step Cancel has its full 44px hit area under Send code", async () => {
    const page = await open(chromium, 1000, { host: "browser", step: "email" });
    const { result, stolen } = await hitAreas(page);
    expect(result.Cancel!.box).toBeCloseTo(32, 0);
    near(result.Cancel!.area, 44, "Cancel hit area");
    expect(stolen).toEqual([]);
    await page.context().close();
  });

  for (const colorScheme of ["light", "dark"] as const) {
    test(`D: the price row is one line in the 480px panel, in the ink tokens (${colorScheme})`, async () => {
      const page = await open(chromium, 1000, { host: "browser", step: "price" }, colorScheme);
      const dialog = page.getByRole("dialog", { name: "Get Still Pro" });
      expect(await dialog.evaluate((el) => el.getBoundingClientRect().width)).toBe(480);
      const row = await dialog.evaluate((el) => {
        const amount = el.querySelector<HTMLElement>(".price-amount")!;
        const terms = el.querySelector<HTMLElement>(".price-terms")!;
        const box = (node: HTMLElement) => node.getBoundingClientRect();
        const style = (node: Element) => getComputedStyle(node);
        const sheet = style(el);
        const probe = document.createElement("span");
        el.append(probe);
        const resolve = (token: string) => {
          probe.style.color = `var(${token})`;
          return getComputedStyle(probe).color;
        };
        const tokens = { ink: resolve("--ink"), secondary: resolve("--ink-secondary") };
        probe.remove();
        return {
          sameLine: Math.abs(box(amount).bottom - box(terms).bottom) < 6 && box(terms).left > box(amount).right,
          gap: box(terms).left - box(amount).right,
          termsLines: Math.round(box(terms).height / parseFloat(style(terms).lineHeight)),
          amount: { size: style(amount).fontSize, weight: style(amount).fontWeight, color: style(amount).color },
          terms: { size: style(terms).fontSize, weight: style(terms).fontWeight, color: style(terms).color },
          note: { size: style(el.querySelector(".price-note")!).fontSize, color: style(el.querySelector(".price-note")!).color },
          tokens,
          sheetColor: sheet.color,
        };
      });
      expect(row.sameLine).toBe(true);
      expect(row.gap).toBeCloseTo(10, 0);
      expect(row.termsLines).toBe(1);
      expect(row.amount).toEqual({ size: "24px", weight: "700", color: row.tokens.ink });
      expect(row.terms).toEqual({ size: "18px", weight: "600", color: row.tokens.secondary });
      expect(row.note).toEqual({ size: "13px", color: row.tokens.secondary });
      const button = dialog.getByRole("button", { name: "Get Still Pro" });
      expect(await button.evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
      expect(await button.evaluate((el) => getComputedStyle(el).fontSize)).toBe("16px");
      await page.context().close();
    });
  }

  test("D: the waiting state is disabled, busy, at 0.6 with a progress cursor", async () => {
    const page = await open(chromium, 1000, { host: "browser", step: "price", status: "waiting" });
    const button = page.getByRole("button", { name: "Waiting for checkout…" });
    await expect(button).toBeDisabled();
    await expect(button).toHaveAttribute("aria-busy", "true");
    expect(await button.evaluate((el) => [getComputedStyle(el).opacity, getComputedStyle(el).cursor])).toEqual(["0.6", "progress"]);
    await page.context().close();
  });

  test("D: in a panel too narrow for one line the price row wraps instead of overflowing", async () => {
    const page = await open(chromium, 300, { host: "browser", step: "price" });
    const fits = await page.getByRole("dialog").evaluate((el) => {
      const row = el.querySelector<HTMLElement>(".price-row")!;
      const terms = el.querySelector<HTMLElement>(".price-terms")!;
      return {
        overflow: row.scrollWidth - row.clientWidth,
        termsRight: terms.getBoundingClientRect().right,
        rowRight: row.getBoundingClientRect().right,
        wrapped: terms.getBoundingClientRect().top > el.querySelector<HTMLElement>(".price-amount")!.getBoundingClientRect().top + 5,
      };
    });
    expect(fits.overflow).toBeLessThanOrEqual(0);
    expect(fits.termsRight).toBeLessThanOrEqual(fits.rowRight + 0.5);
    expect(fits.wrapped).toBe(true);
    await page.context().close();
  });
});
