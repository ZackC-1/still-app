import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHECKOUT_WARMUP_INTERVAL_MS, createCheckoutWarmup } from "../checkout-warmup.js";

const URL = "https://project.example.test/functions/v1/create-web-checkout";
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("checkout warm-up (#612)", () => {
  it("sends one unsigned OPTIONS request: no Authorization header, no cookies, no body", async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 204 }));
    createCheckoutWarmup(URL, fetcher as unknown as typeof fetch)();
    await settle();
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe(URL);
    expect(init).toEqual({ method: "OPTIONS", credentials: "omit", cache: "no-store", redirect: "error" });
    expect("headers" in init || "body" in init).toBe(false);
  });

  it("warms at most once a minute however often the card asks", async () => {
    let now = 1_000;
    const fetcher = vi.fn(async () => new Response(null, { status: 204 }));
    const warm = createCheckoutWarmup(URL, fetcher as unknown as typeof fetch, () => now);
    warm(); warm();
    now += CHECKOUT_WARMUP_INTERVAL_MS - 1; warm();
    await settle();
    expect(fetcher).toHaveBeenCalledOnce();
    now += 1; warm();
    await settle();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("ignores failures and never throws to the caller", async () => {
    const thrown = vi.fn(() => { throw new Error("offline"); });
    const rejected = vi.fn(async () => { throw new TypeError("Failed to fetch"); });
    expect(() => createCheckoutWarmup(URL, thrown as unknown as typeof fetch)()).not.toThrow();
    expect(() => createCheckoutWarmup(URL, rejected as unknown as typeof fetch)()).not.toThrow();
    await settle();
    expect(thrown).toHaveBeenCalledOnce();
    expect(rejected).toHaveBeenCalledOnce();
  });

  it("background.ts gives the warm-up to Chrome only, aimed at the profile's checkout route", () => {
    // Structure, not formatting. The built bundles are checked too: Chrome carries the request and no
    // Firefox script does (tests/playwright/checkout-warmup-build.spec.ts).
    const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const background = readFileSync(join(root, "entrypoints", "background.ts"), "utf8").replace(/\s+/g, "");
    expect(background.match(/createCheckoutWarmup\(/g)).toHaveLength(1);
    // The only call is the non-Firefox arm of a FIREFOX conditional...
    expect(background).toContain("import.meta.env.FIREFOX?undefined:createCheckoutWarmup(");
    // ...passed to the availability factory, and aimed at the route profile's checkout function.
    const call = background.slice(background.indexOf("createCheckoutWarmup("));
    expect(call.slice(0, call.indexOf(")):createExtensionSession"))).toMatch(/^createCheckoutWarmup\(`\$\{config\.url[^`]*\}\/functions\/v1\/\$\{backendRoutes\(routeProfile\)\.createCheckout\}`$/);
    const factory = background.slice(background.indexOf("createSessionWithCheckoutAvailability(deps,"), background.indexOf(":createExtensionSession)"));
    expect(factory).toContain("createCheckoutWarmup(");
  });
});
