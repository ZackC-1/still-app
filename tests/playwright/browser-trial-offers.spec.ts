import type { BrowserContext, Page } from "@playwright/test";
import { test, expect } from "./_extension.js";

// Only the modern-sync lane supplies the synthetic auth host. All other origins are blocked.
test.skip(process.env.STILL_EXPECT_MODERN_SIGN_IN !== "1", "Requires the modern sign-in fixture");
test.use({ settingsProfile: "modern" });

const email = "trial@still.test";

async function trialBackend(context: BrowserContext) {
  const user = { id: "00000000-0000-4000-8000-0000000000a1", email, aud: "authenticated", role: "authenticated",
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
    return route.fulfill({ status: 503, json: { error: "unavailable" } });
  });
  return { token, requests };
}

async function requestTrial(page: Page, backend: Awaited<ReturnType<typeof trialBackend>>) {
  const context = page.context();
  await page.getByRole("button", { name: "Try Still Pro free" }).click();
  const dialog = page.getByRole("dialog", { name: "Sign In to try Still Pro for free" });
  await dialog.getByRole("textbox").fill(email);
  await dialog.getByRole("button", { name: "Send code" }).click();
  await dialog.getByLabel("6‑digit code").fill("123456");
  expect(backend.requests).toContain("/auth/v1/otp");
  expect(backend.requests).not.toContain("/functions/v1/start-trial");
  const start = context.waitForEvent("request", request => request.method() === "POST" &&
    request.url() === "https://still-audit.invalid/functions/v1/start-trial");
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
