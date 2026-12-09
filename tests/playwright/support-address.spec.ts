import { test, expect } from "./_extension.js";
import { SUPPORT_EMAIL } from "../../packages/core/src/ui/config.js";

// #613 F (owner, 8 Dec 2026): "make this link pop out the email address in the user's default email
// client and then remove the plain text email". The Settings page no longer prints the support
// address under "Contact support" (it replaces ISS-0112's selectable line); Contact support opens
// the mail app with the address filled in (window.location.href = mailto, pinned by the options
// mount tests, since headless Chromium exposes no navigation for a mailto). The Mac and iPhone app
// side is checked in WebKit by app-webview-v3-bundle.spec.ts.

test.skip(process.env.STILL_TEST_SYNC_CONFIGURED === "true", "the V3 settings page; the 2.x lane has its own page");
test.use({ settingsProfile: "modern" });

test("the Settings page: Contact support sits under Setup guide, with no printed support address", async ({ context, extensionId }) => {
  await context.route(/^https?:/, (route) => route.abort());
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/options.html`);
  const help = page.getByRole("region", { name: "Help" });
  await expect(help.getByRole("button", { name: "Contact support" })).toBeVisible();
  await expect(help.getByText(SUPPORT_EMAIL, { exact: true })).toHaveCount(0);
  await expect(help.locator(".support-address, .help-contact")).toHaveCount(0);
  // Signed out in this lane: Setup guide, Privacy policy, then Contact support, in Tab order.
  await expect(help.getByRole("button")).toHaveText(["Setup guide", "Privacy policy", "Contact support"]);
  const setup = (await help.getByRole("button", { name: "Setup guide" }).boundingBox())!;
  const contact = (await help.getByRole("button", { name: "Contact support" }).boundingBox())!;
  expect(Math.abs(contact.x - setup.x)).toBeLessThan(1);
  expect(contact.y).toBeGreaterThan(setup.y + setup.height - 1);
});
