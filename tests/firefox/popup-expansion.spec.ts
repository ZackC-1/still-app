import { expect, test, type TestInfo } from "@playwright/test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { findFirefox } from "./_bidi.js";
import { FirefoxChrome } from "./_qa-capture.js";
import { FIREFOX_EXTENSION, StillFirefox, type Tab } from "./_session.js";

test.skip(!findFirefox(), "Firefox is not installed (set FIREFOX_BIN to point at it)");
test.skip(
  !existsSync(resolve(FIREFOX_EXTENSION, "manifest.json")),
  "Firefox build missing: run `pnpm --filter @still/ext-chromium build:firefox` first",
);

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

const sites = ["youtube", "instagram", "facebook"] as const;
type Site = (typeof sites)[number];
type Frame = {
  geometry: Record<string, number>;
  height: number;
  scrollWidth: number;
  overflows: boolean;
  switchRight: number;
  innerScrollers: number;
  open: Site | null;
  visibleRows: number;
};

const popupWindow = 'browser.extension.getViews({type:"popup"})[0]';
const crossingFont = 16;
const tolerance = 0.5;

// Sample in the popup's own animation frames. The toolbar panel resize can arrive after the CSS
// transitions finish, so wait for six unchanged frames spanning at least 100ms before stopping.
async function samplePopup(page: Tab, click?: Site): Promise<Frame[]> {
  return page.evaluate<Frame[]>(`(async () => {
    const win = ${popupWindow};
    const doc = win.document;
    const root = doc.documentElement;
    const app = doc.querySelector(".still-ui.app");
    const sites = ${JSON.stringify(sites)};
    const buttons = sites.map(site => doc.querySelector(
      'button.expander[aria-controls="site-' + site + '-panel"]'
    ));
    const nextFrame = () => new Promise(resolve => win.requestAnimationFrame(resolve));
    await doc.fonts.ready;
    await nextFrame();
    const frames = [];
    const measure = () => {
      const scrollHeight = root.scrollHeight;
      const geometry = {
        panelWidth: win.innerWidth,
        columnWidth: root.clientWidth,
        appRight: app.getBoundingClientRect().right,
      };
      // The popup runs left to right. When drawn, its document scrollbar starts at the
      // column's right edge and ends at the panel's right edge.
      for (const [i, button] of buttons.entries()) {
        const { left, right } = button.getBoundingClientRect();
        geometry[sites[i] + "Left"] = left;
        geometry[sites[i] + "Right"] = right;
      }
      const expanded = buttons.find(button => button.getAttribute("aria-expanded") === "true");
      const region = expanded && doc.getElementById(expanded.getAttribute("aria-controls"));
      const frame = {
        geometry,
        height: win.innerHeight,
        scrollWidth: root.scrollWidth,
        overflows: scrollHeight > root.clientHeight,
        switchRight: Math.max(...[...app.querySelectorAll('.service-row [role="switch"]')]
          .map(el => el.getBoundingClientRect().right)),
        innerScrollers: [app, ...app.querySelectorAll("*")].filter(el =>
          /^(auto|scroll)$/.test(win.getComputedStyle(el).overflowY) &&
          el.scrollHeight > el.clientHeight + 1
        ).length,
        open: sites[buttons.indexOf(expanded)] ?? null,
        visibleRows: region
          ? [...region.querySelectorAll(".option-row")].filter(row => row.getClientRects().length &&
              win.getComputedStyle(row).visibility === "visible").length
          : 0,
      };
      frames.push(frame);
      return [frame.height, scrollHeight, ...Object.values(geometry)].join(",");
    };

    let previousSize = measure();
    const click = ${JSON.stringify(click ?? null)};
    if (click) buttons[sites.indexOf(click)].click();
    let stableFrames = 0;
    let stableSince;
    while (true) {
      const time = await nextFrame();
      const size = measure();
      const animating = doc.getAnimations().some(animation =>
        Number.isFinite(animation.effect?.getComputedTiming().endTime) &&
        (animation.pending || animation.playState === "running")
      );
      if (size !== previousSize || animating) {
        stableFrames = 0;
        stableSince = undefined;
      } else {
        stableFrames++;
        stableSince ??= time;
        if (stableFrames >= 6 && time - stableSince >= 100) return frames;
      }
      previousSize = size;
    }
  })()`);
}

function last(frames: Frame[]): Frame {
  return frames[frames.length - 1]!;
}

function scrollbarRoom(frame: Frame): number {
  return frame.geometry.panelWidth! - frame.geometry.columnWidth!;
}

function expectSteady(
  frames: Frame[],
  baseline: Frame,
  label: string,
  overlay: boolean,
): void {
  for (const [index, frame] of frames.entries()) {
    const at = `${label}, frame ${index}`;
    for (const [name, before] of Object.entries(baseline.geometry)) {
      const now = frame.geometry[name]!;
      expect(
        Math.abs(now - before),
        `${at}: ${name} moved from ${before}px to ${now}px`,
      ).toBeLessThanOrEqual(tolerance);
    }
    expect(frame.innerScrollers, `${at}: scrollers inside .still-ui`).toBe(0);
    expect(
      frame.scrollWidth,
      `${at}: document scroll width`,
    ).toBeLessThanOrEqual(frame.geometry.columnWidth!);
    expect(
      frame.switchRight,
      `${at}: rightmost site switch`,
    ).toBeLessThanOrEqual(frame.geometry.columnWidth! + tolerance);
    if (overlay)
      expect(scrollbarRoom(frame), `${at}: overlay scrollbar room`).toBe(0);
  }
}

function expectSection(frame: Frame, open: Site | null, label: string): void {
  expect(frame.open, label).toBe(open);
  if (open)
    expect(frame.visibleRows, `${label}: visible option rows`).toBeGreaterThan(
      0,
    );
}

const transitions: { click: Site; open: Site | null }[] = [
  { click: "youtube", open: "youtube" },
  { click: "youtube", open: null },
  { click: "instagram", open: "instagram" },
  { click: "instagram", open: null },
  { click: "facebook", open: "facebook" },
  { click: "facebook", open: null },
  { click: "youtube", open: "youtube" },
  { click: "instagram", open: "instagram" },
  { click: "facebook", open: "facebook" },
  { click: "facebook", open: null },
];

function overflowFlips(frames: Frame[]): number {
  return frames
    .slice(1)
    .filter((frame, i) => frame.overflows !== frames[i]!.overflows).length;
}

async function runTransitions(page: Tab, onFirstOpen?: () => Promise<void>) {
  const runs = [];
  for (const { click, open } of transitions) {
    const frames = await samplePopup(page, click);
    const label = `${frames[0]!.open ?? "closed"} → ${open ?? "closed"}`;
    runs.push({ open, frames, label });
    if (runs.length === 1) await onFirstOpen?.();
  }
  return runs;
}

function recordOverflow(
  mode: string,
  runs: Awaited<ReturnType<typeof runTransitions>>,
): void {
  const counts = runs.map(
    ({ label, frames }) => `${label}=${overflowFlips(frames)}`,
  );
  console.log(`Vertical overflow flips (${mode}): ${counts.join(", ")}`);
}

async function attachPopup(
  chrome: FirefoxChrome,
  info: TestInfo,
  name: string,
): Promise<void> {
  const { png } = await chrome.snapshotPopup();
  await info.attach(name, { body: png, contentType: "image/png" });
}

async function closePopup(page: Tab, chrome: FirefoxChrome): Promise<void> {
  await chrome.closePopup();
  await page.waitFor(
    "the toolbar popup to close",
    () => page.evaluate<boolean>(`!${popupWindow}`),
    Boolean,
  );
}

const gutterStyle = `${popupWindow}.document.documentElement.style`;

async function withoutReservedRoom(
  page: Tab,
  run: () => Promise<void>,
): Promise<void> {
  const previous = await page.evaluate<string>(
    `${gutterStyle}.getPropertyValue("scrollbar-gutter")`,
  );
  expect(
    previous,
    "the Firefox popup must start with its gutter reserved",
  ).toBe("stable");
  await page.evaluate(`${gutterStyle}.setProperty("scrollbar-gutter", "auto")`);
  try {
    await run();
  } finally {
    await page.evaluate(
      `${gutterStyle}.setProperty("scrollbar-gutter", ${JSON.stringify(previous)})`,
    );
  }
}

function expectScrollbarShift(closed: Frame, opened: Frame): void {
  const room = scrollbarRoom(opened);
  expectSection(closed, null, "control closed");
  expectSection(opened, "youtube", "control open");
  expect(closed.overflows, "control closed popup must fit").toBe(false);
  expect(
    opened.overflows,
    "control open popup must exceed the height limit",
  ).toBe(true);
  expect(
    scrollbarRoom(closed),
    "control closed popup has no scrollbar room",
  ).toBe(0);
  expect(
    room,
    "control open popup must have a space-taking scrollbar",
  ).toBeGreaterThan(0);
  expect(opened.geometry.panelWidth).toBe(closed.geometry.panelWidth);
  const before = closed.geometry.youtubeRight!;
  const after = opened.geometry.youtubeRight!;
  expect(
    Math.abs(before - after - room),
    `with auto gutter YouTube's right edge must move left by ${room}px (measured ${before}px to ${after}px)`,
  ).toBeLessThanOrEqual(tolerance);
}

for (const { font, overlay } of [
  ...[crossingFont, 22, 24, 32].map((font) => ({ font, overlay: false })),
  { font: crossingFont, overlay: true },
]) {
  test(`the toolbar popup stays steady at ${font}px with ${overlay ? "overlay" : "space-taking"} scrollbars`, async () => {
    const info = test.info();
    const firefox = await StillFirefox.start({
      "font.size.variable.x-western": font,
      "ui.useOverlayScrollbars": overlay ? 1 : 0,
    });
    try {
      await firefox.waitForModernSettings();
      const page = await firefox.openExtensionPage("options.html");
      const chrome = await FirefoxChrome.attach(firefox.bidi);
      const crossing = font === crossingFont;
      const classicCrossing = crossing && !overlay;
      if (crossing) await chrome.setColorScheme("light");
      await chrome.openPopup();
      const baseline = last(await samplePopup(page));
      const popupFont = await page.evaluate<number>(`(() => {
        const win = ${popupWindow};
        return parseFloat(win.getComputedStyle(win.document.querySelector(".still-ui.app")).fontSize);
      })()`);
      // The text-scale binder rounds the ratio to two decimals (22px becomes 22.08px).
      expect(
        Math.abs(popupFont - font),
        `rendered popup font ${popupFont}px at Firefox's ${font}px setting`,
      ).toBeLessThanOrEqual(0.1);
      expectSection(baseline, null, "fresh popup");
      if (classicCrossing)
        await attachPopup(chrome, info, "stable-light-closed");
      const runs = await runTransitions(
        page,
        crossing
          ? () =>
              attachPopup(
                chrome,
                info,
                overlay ? "overlay-light-youtube" : "stable-light-youtube",
              )
          : undefined,
      );
      const youtube = last(runs[0]!.frames);
      if (crossing) {
        expect(baseline.overflows, `closed popup at ${font}px must fit`).toBe(
          false,
        );
        expect(
          youtube.overflows,
          `YouTube open at ${font}px must exceed the height limit`,
        ).toBe(true);
      }
      if (!overlay) {
        expect(
          scrollbarRoom(youtube),
          "ui.useOverlayScrollbars=0 must take room in an overflowing popup",
        ).toBeGreaterThan(0);
      }
      if (classicCrossing) recordOverflow("stable gutter", runs);
      expectSteady([baseline], baseline, "fresh popup", overlay);
      for (const { open, frames, label } of runs) {
        const settled = last(frames);
        expectSection(settled, open, label);
        expectSteady(frames, baseline, label, overlay);
        if (open)
          expect(settled.height, label).toBeGreaterThanOrEqual(baseline.height);
      }

      if (crossing) {
        const frames = await samplePopup(page, "youtube");
        expectSection(last(frames), "youtube", "open before closing the popup");
        expectSteady(
          frames,
          baseline,
          "open before closing the popup",
          overlay,
        );
        await closePopup(page, chrome);
        await chrome.openPopup();
        const reopened = await samplePopup(page);
        expectSection(last(reopened), "youtube", "remembered section");
        expectSteady(reopened, baseline, "remembered section", overlay);
      }

      if (classicCrossing) {
        await samplePopup(page, "youtube"); // Close the remembered section.
        await withoutReservedRoom(page, async () => {
          const closed = last(await samplePopup(page));
          await attachPopup(chrome, info, "auto-light-closed");
          const control = await runTransitions(page, () =>
            attachPopup(chrome, info, "auto-light-youtube"),
          );
          const opened = last(control[0]!.frames);
          recordOverflow("auto gutter", control);
          console.log(
            "Firefox popup geometry:",
            JSON.stringify({
              stableClosed: baseline.geometry,
              stableOpen: youtube.geometry,
              autoClosed: closed.geometry,
              autoOpen: opened.geometry,
            }),
          );
          expectScrollbarShift(closed, opened);
        });

        const openAgain = await samplePopup(page, "youtube");
        expectSection(
          last(openAgain),
          "youtube",
          "open after restoring the gutter",
        );
        expectSteady(
          openAgain,
          baseline,
          "open after restoring the gutter",
          false,
        );
        const closedAgain = await samplePopup(page, "youtube");
        expectSection(
          last(closedAgain),
          null,
          "close after restoring the gutter",
        );
        expectSteady(
          closedAgain,
          baseline,
          "close after restoring the gutter",
          false,
        );

        // Closing the section clears what the next popup remembers. Leave it open before
        // closing the toolbar popup to switch themes.
        const beforeDark = last(await samplePopup(page, "youtube"));
        expectSection(
          beforeDark,
          "youtube",
          "open before switching to dark mode",
        );
        await closePopup(page, chrome);
        await chrome.setColorScheme("dark");
        await chrome.openPopup();
        expectSection(
          last(await samplePopup(page)),
          "youtube",
          "remembered section in dark mode",
        );
        const darkBaseline = last(await samplePopup(page, "youtube"));
        expectSection(darkBaseline, null, "closed in dark mode");
        await attachPopup(chrome, info, "stable-dark-closed");
        const darkOpen = await samplePopup(page, "youtube");
        expectSection(last(darkOpen), "youtube", "open in dark mode");
        expectSteady(darkOpen, darkBaseline, "open in dark mode", false);
        await attachPopup(chrome, info, "stable-dark-youtube");
        await samplePopup(page, "youtube");
        await withoutReservedRoom(page, async () => {
          const closed = last(await samplePopup(page));
          await attachPopup(chrome, info, "auto-dark-closed");
          const opened = last(await samplePopup(page, "youtube"));
          await attachPopup(chrome, info, "auto-dark-youtube");
          expectScrollbarShift(closed, opened);
        });
      }
    } finally {
      await firefox.stop();
    }
  });
}
