import { expect, test } from "@playwright/test";
import { FirefoxChrome } from "./_qa-capture.js";
import { StillFirefox } from "./_session.js";

for (const font of [16, 24]) {
  test(`the toolbar popup expands without an inner scrollbar at font size ${font}`, async () => {
    const firefox = await StillFirefox.start({ "font.size.variable.x-western": font });
    try {
      await firefox.waitForModernSettings();
      const page = await firefox.openExtensionPage("options.html");
      const chrome = await FirefoxChrome.attach(firefox.bidi);
      await chrome.openPopup();
      const closed = await chrome.popupSize();
      const panel = 'browser.extension.getViews({type:"popup"})[0].document';
      const toggle = `[...${panel}.querySelectorAll("button")].find(b => b.textContent.includes("YouTube Blocker") && b.hasAttribute("aria-expanded"))`;
      await page.evaluate(`${toggle}.click()`);
      await page.waitFor("expanded rows", () => page.evaluate<boolean>(`${toggle}.getAttribute("aria-expanded")==="true"`), Boolean);
      await page.evaluate(`Promise.all(${panel}.getAnimations().filter(a=>Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a=>a.finished.catch(()=>{})))`);
      const expanded = await chrome.popupSize();
      expect(expanded.width).toBe(closed.width);
      expect(expanded.height).toBeGreaterThanOrEqual(closed.height);
      const geometry = await page.evaluate<{ innerScrollers: number; reachable: boolean }>(`(() => {
        const doc = ${panel};
        const innerScrollers = [...doc.querySelectorAll(".still-ui, .still-ui *")].filter(el =>
          /^(auto|scroll)$/.test(doc.defaultView.getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1).length;
        const region = doc.querySelector("#site-youtube-panel");
        return {innerScrollers, reachable: ["Comments", "Live chat"].every(name => region.innerText.includes(name))};
      })()`);
      expect(geometry).toEqual({innerScrollers: 0, reachable: true});
    } finally {
      await firefox.stop();
    }
  });
}
