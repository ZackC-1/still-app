import { test, expect } from "./_extension.js";

// The modern-sync lane supplies a synthetic auth host. No account, checkout or network is needed.
test.skip(process.env.STILL_EXPECT_MODERN_SIGN_IN !== "1", "Requires the modern sign-in fixture");
test.use({ settingsProfile: "modern" });

for (const variant of ["control", "holdout"] as const) {
  test(`welcome applies E1 ${variant} without gating free setup`, async ({ context, extensionId }) => {
    await context.route(/^https?:/, route => route.abort());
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
    await trial.click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page.getByRole("dialog").getByRole("textbox")).toBeVisible();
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
