import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "@playwright/test";
import { test, expect } from "./_extension.js";

// Only the modern-sync lane supplies the synthetic auth host. All other origins are blocked.
test.skip(process.env.STILL_EXPECT_MODERN_SIGN_IN !== "1", "Requires the modern sign-in fixture");
test.use({ settingsProfile: "modern" });

const email = "trial@still.test";

const vectors = JSON.parse(readFileSync(new URL("../access-proof/vectors.json", import.meta.url), "utf8")) as {
  account: string; verifiedAt: number; publicKeyHex: string; vectors: { name: string; envelope: string }[];
};
const grantPath = "/functions/v1/qa-sandbox-start-trial";

async function trialBackend(context: BrowserContext, grant?: "matching" | "other-account") {
  const user = { id: grant === "matching" ? vectors.account : "00000000-0000-4000-8000-0000000000a1", email, aud: "authenticated", role: "authenticated",
    app_metadata: {}, user_metadata: {}, created_at: "2026-01-01T00:00:00Z" };
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const token = [encode({ alg: "HS256", typ: "JWT" }), encode({
    sub: user.id, email, aud: user.aud, role: user.role, session_id: "00000000-0000-4000-8000-0000000000b2",
    iat: now, exp: now + 3600,
  }), "test-signature"].join(".");
  const requests: string[] = [];
  await context.route(/^https?:/, (route, request) => {
    const url = new URL(request.url());
    if (url.origin !== "https://still-audit.invalid") return route.abort();
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: {
      "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*",
    } });
    requests.push(url.pathname);
    if (url.pathname === "/auth/v1/otp") return route.fulfill({ json: {} });
    if (url.pathname === "/auth/v1/verify") return route.fulfill({ json: {
      access_token: token, token_type: "bearer", expires_in: 3600, expires_at: now + 3600, refresh_token: "test-refresh", user,
    } });
    if (url.pathname === "/auth/v1/user") return route.fulfill({ json: user });
    if (grant && url.pathname === grantPath && request.method() === "POST") {
      // The sandbox returns a signed grant but never counts a production trial start.
      return route.fulfill({ json: { started: false, access: {
        schema: 2, environment: "sandbox", status: "verified", issuer_time: vectors.verifiedAt, revocations: [],
        proofs: [vectors.vectors.find(v => v.name === "trial-account-12-days")!.envelope],
        offer: { trial: "running", subscription: null, apple_backup_trial_enabled: false },
      } } });
    }
    return route.fulfill({ status: 503, json: { error: "unavailable" } });
  });
  return { token, requests, startPath: grant ? grantPath : "/functions/v1/start-trial" };
}

async function requestTrial(page: Page, backend: Awaited<ReturnType<typeof trialBackend>>) {
  const context = page.context();
  await page.getByRole("button", { name: "Try Still Pro free" }).click();
  const dialog = page.getByRole("dialog", { name: "Sign In to try Still Pro for free" });
  await dialog.getByRole("textbox").fill(email);
  await dialog.getByRole("button", { name: "Send code" }).click();
  await dialog.getByLabel("6‑digit code").fill("123456");
  expect(backend.requests).toContain("/auth/v1/otp");
  expect(backend.requests).not.toContain(backend.startPath);
  const start = context.waitForEvent("request", request => request.method() === "POST" &&
    request.url() === `https://still-audit.invalid${backend.startPath}`);
  await dialog.getByRole("button", { name: "Verify code" }).click();
  return start;
}

for (const variant of ["control", "holdout"] as const) {
  test(`welcome applies E1 ${variant} without gating free setup`, async ({ context, extensionId }) => {
    const backend = await trialBackend(context);
    const page = await context.newPage();
    await page.addInitScript(variant => {
      const runtime = chrome.runtime;
      const send = runtime.sendMessage.bind(runtime);
      runtime.sendMessage = ((message: { kind?: string; action?: string }) => {
        if (message?.kind === "still:pro-offer" && message.action === "assign")
          return Promise.resolve({ variant, ticket: "synthetic-assignment" });
        if (message?.kind === "still:pro-offer" && message.action === "expose") {
          document.documentElement.dataset.exposed = variant;
          return Promise.resolve(true);
        }
        return send(message);
      }) as typeof runtime.sendMessage;
    }, variant);
    await page.goto(`chrome-extension://${extensionId}/first-run.html`);
    await expect(page.getByRole("heading", { name: "Still is on" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign in" })).toBeEnabled();
    await expect(page.getByText("Optional", { exact: true })).toHaveCount(0);
    const trial = page.getByRole("button", { name: "Try Still Pro free" });
    if (variant === "control") await trial.scrollIntoViewIfNeeded();
    await expect(page.locator("html")).toHaveAttribute("data-exposed", variant);
    if (variant === "holdout") {
      await expect(trial).toHaveCount(0);
      await expect(page.getByRole("button", { name: "See plans" })).toHaveCount(0);
      return;
    }
    await expect(page.getByText("No payment required", { exact: true })).toBeVisible();
    const request = await requestTrial(page, backend);
    expect(request.headers().authorization).toBe(`Bearer ${backend.token}`);
    expect(request.postDataJSON()).toMatchObject({ access_schema: 2, surface: "chrome_desktop" });
    // Refusing the trial and reconciliation leaves the free signed-in setup usable.
    expect((await request.response())?.status()).toBe(503);
    await expect(page.getByText(`Signed in as ${email}.`, { exact: false })).toBeVisible();
    await expect(page.getByRole("button", { name: "Open Still settings" })).toBeEnabled();
    expect(backend.requests.filter(path => /otp|verify|start-trial|checkout/.test(path))).toEqual([
      "/auth/v1/otp", "/auth/v1/verify", "/functions/v1/start-trial",
    ]);
  });
}

test("the desktop popup opens Still Pro in Settings and the back action returns to free controls", async ({ context, extensionId }) => {
  await context.route(/^https?:/, route => route.abort());
  const popup = await context.newPage();
  await popup.addInitScript(() => {
    const runtime = chrome.runtime;
    const send = runtime.sendMessage.bind(runtime);
    runtime.sendMessage = ((message: { kind?: string; action?: string }) =>
      message?.kind === "still:session" && message.action === "checkoutAvailable"
        ? Promise.resolve(true) : send(message)) as typeof runtime.sendMessage;
  });
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await expect(popup.getByRole("button", { name: "Try Still Pro free" })).toBeVisible();
  await expect(popup.getByRole("button", { name: "Rate Still" })).toHaveCount(0);
  const opening = context.waitForEvent("page");
  await popup.getByRole("button", { name: "See plans" }).click();
  const plans = await opening;
  await expect(plans.getByRole("heading", { level: 1, name: "Still Pro" })).toBeVisible();
  await expect(plans.getByRole("button", { name: "Try Still Pro free" })).toBeEnabled();
  await plans.getByRole("button", { name: "Back to Still settings" }).click();
  await expect(plans.getByRole("button", { name: /^YouTube Blocker/ })).toBeVisible();
});

test("turning usage sharing off stops trial measurement while sign-in still works", async ({ context, extensionId }) => {
  const backend = await trialBackend(context);
  const posts: string[] = [];
  const events: string[] = [];
  await context.route("https://analytics.still-audit.invalid/**", (route, request) => {
    const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const path = new URL(request.url()).pathname;
    posts.push(path);
    if (path === "/flags") return route.fulfill({ headers, json: { errorsWhileComputingFlags: false, flags: {
      "still-pro-setup-offer": { enabled: true, variant: "control" },
    } } });
    if (path === "/batch/") events.push(...request.postDataJSON().batch.map((entry: { event: string }) => entry.event));
    return route.fulfill({ headers, json: {} });
  });
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/first-run.html`);
  const sharing = page.getByRole("switch", { name: "Share usage data" });
  await expect(sharing).toBeChecked();
  const trial = page.getByRole("button", { name: "Try Still Pro free" });
  await trial.scrollIntoViewIfNeeded();
  // Positive control through the actual worker and its delayed batch flush. A build
  // with reporting absent, or a broken route observer, must fail this test.
  await expect.poll(() => events, { timeout: 15_000 }).toContain("offer_shown");
  // The first welcome page must obtain an actual assignment before reporting exposure.
  expect(posts).toContain("/flags");
  await expect.poll(() => events, { timeout: 15_000 }).toContain("experiment_exposed");
  await sharing.click();
  await expect(sharing).not.toBeChecked();
  posts.length = 0;
  await page.reload();
  await expect(sharing).not.toBeChecked();
  const request = await requestTrial(page, backend);
  expect((await request.response())?.status()).toBe(503);
  await expect(page.getByText(`Signed in as ${email}.`)).toBeVisible();
  // A fresh page reads the persisted choice and asks the worker for an offer again.
  await page.reload();
  await expect(sharing).not.toBeChecked();
  await expect(page.getByText(`Signed in as ${email}.`)).toBeVisible();
  expect(backend.requests).not.toContain("/functions/v1/analytics-identify");
  expect(posts).toEqual([]);
  // Check retained events as well as requests. A delayed batch must not hide a leak.
  const queued = await page.evaluate(() => new Promise<number>((resolve, reject) => {
    const open = indexedDB.open("still-analytics");
    open.onerror = () => reject(open.error);
    open.onupgradeneeded = () => open.transaction?.abort();
    open.onsuccess = () => {
      const db = open.result;
      const read = db.transaction("kv", "readonly").objectStore("kv").get("still:analytics:queue");
      read.onerror = () => reject(read.error);
      read.onsuccess = () => resolve(Array.isArray(read.result) ? read.result.length : -1);
      db.close();
    };
  }));
  expect(queued).toBe(0);
});

// The ordinary modern build has no trusted test keys. Build a disposable browser fixture
// with only the signed vector's public sandbox key. The verifier and clock remain real.
const grantTest = test.extend({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires fixture destructuring.
  chromiumCopy: [async ({}, use) => {
    const dir = mkdtempSync(join(tmpdir(), "still-signed-trial-"));
    const output = join(dir, "chrome");
    try {
      const builder = fileURLToPath(new URL("../../scripts/qa/paid-tier-extension.mjs", import.meta.url));
      execFileSync(process.execPath, [builder, "--worker", "chrome", output], { cwd: dir, env: {
        PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "production",
        VITE_SUPABASE_URL: "https://still-audit.invalid", VITE_SUPABASE_ANON_KEY: "public-audit-placeholder",
        VITE_MODERN_SETTINGS_SYNC_ENABLED: "true", VITE_BACKEND_ROUTE_PROFILE: "shared-hosted-sandbox",
        VITE_ACCESS_ENVIRONMENT: "sandbox", VITE_ACCESS_PUBLIC_KEYS: JSON.stringify([{
          kid: "synthetic-access", publicKeyHex: vectors.publicKeyHex, environment: "sandbox", purpose: "access",
        }]),
      } });
      await use(output);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }, { scope: "worker", timeout: 120_000 }],
});

grantTest("a signed trial unlocks Pro after sign-in and survives reopening without a second grant", async ({ context, extensionId }) => {
  const backend = await trialBackend(context, "matching");
  const welcome = await context.newPage();
  // This immutable, signed vector has historical dates. Align the pages’ date labels
  // with its issuer. The service worker still verifies the envelope and paid clock.
  await welcome.clock.setFixedTime(vectors.verifiedAt + 1000);
  await welcome.goto(`chrome-extension://${extensionId}/first-run.html`);
  const request = await requestTrial(welcome, backend);
  expect(request.headers().authorization).toBe(`Bearer ${backend.token}`);
  expect(request.postDataJSON()).toMatchObject({ access_schema: 2, surface: "chrome_desktop" });
  expect((await request.response())?.status()).toBe(200);
  await expect(welcome.getByText(/12 days left/)).toBeVisible();
  const observe = (page: Page) => page.evaluate(() => chrome.runtime.sendMessage({ kind: "observeBenefits" }));
  const active = { ok: true, snapshot: { term: "trial", offer: { trial: "running" },
    endsAt: vectors.verifiedAt + 12 * 86_400_000, states: { "youtube.comments": "purchased" } } };
  await expect.poll(() => observe(welcome)).toMatchObject(active);
  await welcome.close();
  // Reconciliation is still unavailable. Another grant cannot be used to restore the trial.
  const reopened = await context.newPage();
  await reopened.goto(`chrome-extension://${extensionId}/first-run.html`);
  await expect(reopened.getByText(/12 days left/)).toBeVisible();
  await expect(reopened.getByRole("button", { name: "Try Still Pro free" })).toHaveCount(0);
  await reopened.close();
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${extensionId}/options.html`);
  await expect.poll(() => observe(settings)).toMatchObject(active);
  const youtube = settings.getByRole("button", { name: /^YouTube Blocker/ });
  if ((await youtube.getAttribute("aria-expanded")) !== "true") await youtube.click();
  await expect(settings.getByRole("switch", { name: "Comments", exact: true })).toBeEnabled();
  await expect(settings.getByRole("button", { name: "Try Still Pro free" })).toHaveCount(0);
  await expect(settings.getByText(/12 days left/)).toBeVisible();
  await expect(settings.getByText("Still Pro Purchased")).toHaveCount(0);
  expect(backend.requests.filter(path => path === grantPath)).toHaveLength(1);
  expect(backend.requests.some(path => path.includes("checkout"))).toBe(false);
});

grantTest("a valid signed trial for another account does not unlock Pro", async ({ context, extensionId }) => {
  const backend = await trialBackend(context, "other-account");
  const page = await context.newPage();
  await page.clock.setFixedTime(vectors.verifiedAt + 1000);
  await page.goto(`chrome-extension://${extensionId}/first-run.html`);
  // Observe completion of the real worker request before checking the negative result.
  await page.evaluate(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = ((message: { action?: string }) => {
      const result = send(message);
      if (message.action === "startTrial")
        void result.then(reply => { document.documentElement.dataset.trialStatus = reply.status; });
      return result;
    }) as typeof chrome.runtime.sendMessage;
  });
  const request = await requestTrial(page, backend);
  expect((await request.response())?.status()).toBe(200);
  await expect(page.locator("html")).toHaveAttribute("data-trial-status", "failed");
  const result = await page.evaluate(() => chrome.runtime.sendMessage({ kind: "observeBenefits" }));
  expect(result.ok).toBe(true);
  expect(result.snapshot.states["youtube.comments"]).not.toBe("purchased");
  expect(result.snapshot.term).not.toBe("trial");
  await expect(page.getByText(/12 days left/)).toHaveCount(0);
});

grantTest("a failed Restore and its successful retry stay fully visible in a short Settings window", async ({ context, extensionId }) => {
  const backend = await trialBackend(context, "matching");
  let reply: "none" | "unavailable" | "verified" = "none";
  await context.route("https://still-audit.invalid/functions/v1/qa-sandbox-reconcile-entitlement", (route, request) => {
    if (request.method() !== "POST") return route.fallback();
    if (reply === "unavailable") return route.fulfill({ status: 503, json: { error: "unavailable" } });
    return route.fulfill({ json: { entitled: reply === "verified", access: {
      schema: 2, environment: "sandbox", status: reply, issuer_time: vectors.verifiedAt, revocations: [],
      proofs: reply === "verified" ? [vectors.vectors.find(v => v.name === "lifetime-account-v2")!.envelope] : [],
      offer: { trial: "used", subscription: null, apple_backup_trial_enabled: false },
    } } });
  });
  const page = await context.newPage();
  await page.setViewportSize({ width: 900, height: 480 });
  await page.clock.setFixedTime(vectors.verifiedAt + 1000);
  await page.goto(`chrome-extension://${extensionId}/options.html`);
  await page.getByRole("button", { name: /^Sign in/ }).first().click();
  const consent = page.getByRole("dialog", { name: "Your email is only for sign-in" });
  await consent.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("Email address").fill(email);
  await page.getByRole("button", { name: "Send code" }).click();
  await page.getByLabel("6‑digit code").fill("123456");
  await page.getByRole("button", { name: "Verify code" }).click();
  await expect(page.getByText(/Sync didn.t finish/)).toBeVisible();

  // Put the link at the bottom edge. Rounding must not make Playwright scroll it to the center.
  const restore = page.getByRole("button", { name: "Restore purchase", exact: true });
  await expect(restore).toBeEnabled();
  await restore.evaluate(node => {
    node.scrollIntoView({ block: "end" });
    if (node.getBoundingClientRect().bottom > innerHeight) window.scrollBy(0, 1);
  });
  await expect(restore).toBeInViewport({ ratio: 1 });
  reply = "unavailable";
  await restore.click();
  const result = page.locator(".restore-card .status-line");
  const focus = page.locator(".restore-focus");
  await expect(result).toContainText("We couldn’t finish checking. Nothing changed.");
  await expect(result).toBeInViewport({ ratio: 1 });
  await expect(focus).toBeFocused();
  reply = "verified";
  await result.getByRole("button", { name: "Try again" }).click();
  await expect(result).toContainText("Still Pro is restored on this device.");
  await expect(result).toBeInViewport({ ratio: 1 });
  await expect(focus).toBeFocused();
  expect(backend.requests.some(path => /checkout|start-trial/.test(path))).toBe(false);
});
