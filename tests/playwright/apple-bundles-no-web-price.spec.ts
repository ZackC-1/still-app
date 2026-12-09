import { expect, test } from "@playwright/test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// No web price may reach an Apple-target bundle (App Store Review Guideline 3.1.3; #613 D). The
// Chrome and Firefox price step shows the configured web price, which lives only in
// packages/ext-chromium/lib/still-pro-price.ts and is passed into the shared panel by the browser
// Settings card; packages/core carries the step's words but never an amount. This reads the built
// bundles `pnpm build` leaves behind (the Playwright gate runs after it, in both lanes): the Apple
// app's web view and the Safari extension must not contain the web price table or its formatted
// lines, while the Chrome and Firefox builds, which do carry them, prove the probe finds them.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.(js|html|css|json)$/.test(name) ? [path] : [];
  });
}

/** What the browser build's price table and its formatters leave in a minified bundle. */
const WEB_PRICE = [/amountMinor/, /· one-time/, /\$9\.99/, /STILL_PRO_WEB_OFFER_PRICES/];

function hits(dir: string): string[] {
  return files(dir).flatMap((file) => {
    const text = readFileSync(file, "utf8");
    return WEB_PRICE.filter((needle) => needle.test(text)).map((needle) => `${file.slice(ROOT.length + 1)}: ${needle}`);
  });
}

const APPLE_BUNDLES = ["packages/app-webview/dist", "packages/ext-safari/dist/safari-mv3"];
const BROWSER_BUNDLES = ["packages/ext-chromium/dist/chrome-mv3", "packages/ext-chromium/dist/firefox-mv3"];

for (const bundle of APPLE_BUNDLES) {
  test(`${bundle} carries no web price`, () => {
    const dir = join(ROOT, bundle);
    expect(existsSync(dir), `${bundle} is built (run pnpm build first)`).toBe(true);
    expect(files(dir).length).toBeGreaterThan(0);
    expect(hits(dir)).toEqual([]);
    // The shared panel's own words are there, without an amount: core holds no price.
    expect(files(dir).some((file) => readFileSync(file, "utf8").includes("One-time payment · Lifetime access"))).toBe(true);
  });
}

for (const bundle of BROWSER_BUNDLES) {
  test(`${bundle} carries the configured web price table (the probe finds it)`, () => {
    const dir = join(ROOT, bundle);
    expect(existsSync(dir), `${bundle} is built (run pnpm build first)`).toBe(true);
    expect(hits(dir).some((hit) => hit.endsWith("/amountMinor/"))).toBe(true);
  });
}
