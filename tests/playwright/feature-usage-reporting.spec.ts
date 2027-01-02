import { test, expect } from "./_extension.js";

declare global {
  var stillTestFeatureReports: unknown[];
}

test.use({ settingsProfile: "modern" });
test.skip(process.env.STILL_TEST_SYNC_CONFIGURED === "true", "Individual settings controls require the V3 UI");

test("a saved feature switch sends one closed-schema event to the extension worker", async ({ page, extensionId }) => {
  const [worker] = page.context().serviceWorkers();
  await worker.evaluate(() => {
    globalThis.stillTestFeatureReports = [];
    chrome.runtime.onMessage.addListener((message) => {
      if (message.kind === "still:analytics" && message.action === "track" && message.name === "switch_toggled") {
        globalThis.stillTestFeatureReports.push(message.props);
      }
    });
  });
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.getByRole("button", { name: "YouTube Blocker" }).click();
  const shorts = page.getByRole("switch", { name: "Shorts", exact: true });
  await expect(shorts).toHaveAttribute("aria-checked", "true");
  await shorts.click();
  await expect(shorts).toHaveAttribute("aria-checked", "false");
  // The popup can render the setting before its commit receipt reaches the reporting callback.
  // Observe delivery before destroying the page, then check that reopening never replays the event.
  const reports = () => worker.evaluate(() => globalThis.stillTestFeatureReports);
  const expected = [{ site: "youtube", switch: "youtube.shorts", enabled: false, where: "popup" }];
  await expect.poll(reports).toEqual(expected);
  await page.reload();
  const section = page.getByRole("button", { name: "YouTube Blocker" });
  await expect(section).toBeVisible();
  if (await section.getAttribute("aria-expanded") === "false") await section.click();
  await expect(shorts).toHaveAttribute("aria-checked", "false");
  expect(await reports()).toEqual(expected);
});
