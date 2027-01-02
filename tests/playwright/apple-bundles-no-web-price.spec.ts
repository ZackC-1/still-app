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
const WEB_CHECKOUT = [/displayed_amount_minor/, /createPlanCheckout/, /\.createWebCheckout\(/];

function priceMarkers(text: string): RegExp[] {
  // The shared profile serializes a caller's selection, even in builds that never call checkout.
  // Allow one projection per file, only when both properties come from the same selection.
  const projection =
    /this\.routes\.createCheckout,\{body:([\w$]+)\?\{access_schema:2,\.\.\.[\w$]+,term:\1\.term,displayed_amount_minor:\1\.amountMinor(?=,\.\.\.)/;
  const rest = text.replace(projection, "");
  return [...WEB_PRICE, ...WEB_CHECKOUT].filter((needle) => needle.test(rest));
}

function hits(dir: string): string[] {
  return files(dir).flatMap((file) => {
    const text = readFileSync(file, "utf8");
    return priceMarkers(text).map((needle) => `${file.slice(ROOT.length + 1)}: ${needle}`);
  });
}

const APPLE_BUNDLES = ["packages/app-webview/dist", "packages/ext-safari/dist/safari-mv3"];
const BROWSER_BUNDLES = ["packages/ext-chromium/dist/chrome-mv3", "packages/ext-chromium/dist/firefox-mv3"];

test("the shared checkout projection cannot hide a web price or an active checkout", () => {
  const projection = "this.routes.createCheckout,{body:t?{access_schema:2,...r,term:t.term,displayed_amount_minor:t.amountMinor,...e?{operation_id:e}:{}}";
  expect(priceMarkers(projection)).toEqual([]);
  const table = readFileSync(join(ROOT, "packages/ext-chromium/lib/still-pro-web-price.json"), "utf8");
  for (const leak of [table, "other.amountMinor", "displayed_amount_minor:999", "$9.99", "· one-time",
    "STILL_PRO_WEB_OFFER_PRICES", "profile.createWebCheckout()", "createPlanCheckout", projection]) {
    expect(priceMarkers(projection + leak), leak).not.toEqual([]);
  }
  expect(priceMarkers(projection.replace("t.amountMinor", "other.amountMinor"))).not.toEqual([]);
  expect(priceMarkers(projection.replace("createCheckout", "anotherRoute"))).not.toEqual([]);
});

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

// The probe finds the table: in its source, and in a Chrome or Firefox build that emits the paid
// Settings card (the unconfigured build emits it unreferenced; the configured lane's build leaves
// it out, so there the source check alone proves the needles are the right ones).
test("the probe finds the web price table in its browser-only source", () => {
  const source = readFileSync(join(ROOT, "packages/ext-chromium/lib/still-pro-price.ts"), "utf8");
  expect(source).toMatch(WEB_PRICE[0]!);
  expect(source).toMatch(WEB_PRICE[1]!);
  expect(source).toMatch(WEB_PRICE[3]!);
});

for (const bundle of BROWSER_BUNDLES) {
  test(`${bundle}: where the paid Settings card is emitted, the probe finds its price table`, () => {
    const dir = join(ROOT, bundle);
    expect(existsSync(dir), `${bundle} is built (run pnpm build first)`).toBe(true);
    const card = files(dir).some((file) => readFileSync(file, "utf8").includes("still:pro-checkout-tab"));
    test.skip(!card, "this build does not emit the paid Settings card");
    expect(hits(dir).some((hit) => hit.endsWith("/amountMinor/"))).toBe(true);
    expect(files(dir).some((file) => /amountMinor:\d+/.test(readFileSync(file, "utf8")))).toBe(true);
  });
}
