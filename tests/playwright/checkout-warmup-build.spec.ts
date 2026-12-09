import { test, expect } from "@playwright/test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// #612: the checkout warm-up (lib/checkout-warmup.ts) in the built bundles. Chrome's background sends
// one unsigned OPTIONS request to the checkout function. Firefox must carry none of it: its data guard
// refuses checkout routes until the purchase permission is granted. Reads the build output only, so it
// runs the same in every CI lane.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CHROME = resolve(ROOT, "packages/ext-chromium/dist/chrome-mv3");
const FIREFOX = resolve(ROOT, "packages/ext-chromium/dist/firefox-mv3");
// The warm-up is the only OPTIONS request in either bundle; minifiers may quote it either way.
const WARMUP = /method\s*:\s*[`"']OPTIONS[`"']/;

function scripts(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return scripts(path);
    return name.endsWith(".js") ? [path] : [];
  });
}

test("the Chrome background carries the checkout warm-up", () => {
  test.skip(!existsSync(join(CHROME, "manifest.json")), "Chrome build missing: run pnpm build");
  expect(readFileSync(join(CHROME, "background.js"), "utf8")).toMatch(WARMUP);
});

test("no Firefox script carries the checkout warm-up", () => {
  test.skip(!existsSync(join(FIREFOX, "manifest.json")), "Firefox build missing: run pnpm build");
  for (const path of scripts(FIREFOX)) expect(readFileSync(path, "utf8"), path).not.toMatch(WARMUP);
});
