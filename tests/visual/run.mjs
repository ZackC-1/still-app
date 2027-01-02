// V3 visual harness: renders each merged V3 Svelte screen component in Chromium at
// deviceScaleFactor 2, screenshots the same frame element the design package captured, and
// compares it with the package's 2x reference PNG using the package's own compare script.
//
//   pnpm visual                       # every mapped frame
//   pnpm visual -- --only d01         # case ids starting with "d01" (repeatable, comma list ok)
//   STILL_DESIGN_PACKAGE=/abs/path pnpm visual
//   pnpm visual --self-test           # proves the gate: one frame PASSes, then FAILs when the
//                                     # harness shifts its render by 2px (test-only, never product)
//
// The latest owner source is under docs/design/Still v3.1 redesign/source. Exact generated
// references stay outside shipped bundles; set STILL_VISUAL_REFERENCE_DIR to their directory.
// Install comparator dependencies beside source/handoff/package.json. Explicit older packages
// with a root package.json remain supported when they have no handoff/package.json.
// Source token declarations and reference inventories must identify the owner's latest
// internal design version, 3.0.1.
// Missing comparator or reference inputs always fail; render references before comparing.
// Nothing here masks pixels, edits references or
// changes product source: a frame passes only when differing pixels * 200 <= total pixels, the
// same unrounded 0.5% gate as the package's compare script.
//
// Board cases (cases/board613.ts) reproduce screens from an owner review board that has no
// reference PNG here. They are captured with their frame and theme for a side-by-side review and
// reported as CAPTURED, never as PASS; a harness error, page error, or wrong theme or width is a FAIL.
//
// Output (gitignored): tests/visual/.output/{report.json,report.md,impl/*.png,diff/*.png}
// Exit code: 0 when every mapped frame passes and every board frame is captured, 1 when inputs
// are missing or any frame fails, 2 for a usage error such as --only matching no case.
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../..");
const PKG = resolve(
  process.env.STILL_DESIGN_PACKAGE ??
    resolve(REPO, "docs/design/Still v3.1 redesign/source"),
);
const OUT = resolve(process.env.STILL_VISUAL_OUTPUT ?? join(HERE, ".output"));
const COMPARE = join(PKG, "handoff/compare.script");
const TOOLING = existsSync(join(PKG, "handoff/package.json"))
  ? join(PKG, "handoff")
  : PKG;
const REFERENCES = resolve(
  process.env.STILL_VISUAL_REFERENCE_DIR ?? join(PKG, "handoff/reference"),
);
const INVENTORY = join(REFERENCES, "render-inventory.json");
const CONTEXT = join(REFERENCES, "frame-context-inventory.json");
const SOURCE_TOKENS = join(PKG, "tokens/tokens.json");
const SOURCE_SPACING = join(PKG, "tokens/spacing.css");

const args = process.argv.slice(2);
const only = args
  .flatMap((arg, i) => (args[i - 1] === "--only" ? arg.split(",") : []))
  .filter(Boolean);
const selfTest = args.includes("--self-test");
// The case the self-test perturbs: a frame that matches its reference exactly.
const SELF_TEST_CASE = "d12-01";

if (!existsSync(COMPARE) || !existsSync(INVENTORY)) {
  console.error(
    `FAIL: V3 comparator or reference inventory missing at ${PKG} / ${REFERENCES}. Set STILL_DESIGN_PACKAGE and STILL_VISUAL_REFERENCE_DIR. No frames compared.`,
  );
  process.exit(1);
}
let inventory;
let inventoryText;
try {
  inventoryText = readFileSync(INVENTORY, "utf8");
  inventory = JSON.parse(inventoryText);
} catch {
  console.error(
    `FAIL: invalid reference inventory JSON at ${INVENTORY}. No frames compared.`,
  );
  process.exit(1);
}
if (inventory?.design_version !== "3.0.1") {
  console.error(
    `FAIL: reference inventory at ${INVENTORY} must identify the latest design version 3.0.1. No frames compared.`,
  );
  process.exit(1);
}
let sourceTokens;
let sourceTokensText;
let sourceSpacingText;
try {
  sourceTokensText = readFileSync(SOURCE_TOKENS, "utf8");
  sourceTokens = JSON.parse(sourceTokensText);
  sourceSpacingText = readFileSync(SOURCE_SPACING, "utf8");
} catch {
  console.error(
    `FAIL: design source has missing or malformed token declarations at ${SOURCE_TOKENS} / ${SOURCE_SPACING}. No frames compared.`,
  );
  process.exit(1);
}
const sourceVersion = sourceTokens?.version;
const sourceSpacing = sourceSpacingText.replace(/\/\*[\s\S]*?\*\//g, "");
const cssVersions = [
  ...sourceSpacing.matchAll(/--ds-version\s*:\s*(['"])([^'"]+)\1\s*;/g),
];
const sourceCssVersion = cssVersions[0]?.[2];
if (
  sourceVersion !== inventory.design_version ||
  [...sourceSpacing.matchAll(/--ds-version\s*:/g)].length !== 1 ||
  cssVersions.length !== 1 ||
  sourceCssVersion !== sourceVersion
) {
  console.error(
    `FAIL: design source token and CSS versions at ${SOURCE_TOKENS} / ${SOURCE_SPACING} must both match latest reference version ${inventory.design_version}. No frames compared.`,
  );
  process.exit(1);
}
const toolingRequire = createRequire(join(TOOLING, "package.json"));
for (const dep of ["pngjs", "pixelmatch"]) {
  try {
    toolingRequire.resolve(dep);
  } catch {
    console.error(
      `The design package's compare script needs its own ${dep}; run "npm i" in ${TOOLING}.`,
    );
    process.exit(2);
  }
}

// Vite and the Svelte plugin are already installed for @still/core's component tests.
const coreRequire = createRequire(join(REPO, "packages/core/package.json"));
const importCore = (id) => import(pathToFileURL(coreRequire.resolve(id)).href);
const { createViteServer } = await importCore("vitest/node");
const { svelte, vitePreprocess } = await importCore(
  "@sveltejs/vite-plugin-svelte",
);
const { chromium } = await import("@playwright/test");
// Read diff images with the package's own pngjs (no new repository dependency).
const { PNG } = toolingRequire("pngjs");

const server = await createViteServer({
  configFile: false,
  root: join(HERE, "app"),
  logLevel: "error",
  plugins: [svelte({ configFile: false, preprocess: vitePreprocess() })],
  resolve: {
    alias: [
      {
        find: /^@still\/shared-types$/,
        replacement: join(REPO, "packages/shared-types/src/index.ts"),
      },
    ],
  },
  define: { __STILL_DESIGN_PACKAGE__: JSON.stringify(PKG) },
  server: { port: 0, host: "127.0.0.1", fs: { allow: [REPO, PKG] } },
});
await server.listen();
const base = server.resolvedUrls.local[0];

const slug = (s) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
const referenceFrames = inventory.inventory.flatMap((page) =>
  page.frames.map((frame) => ({
    ...frame,
    pageName: page.name,
    page: page.page,
    screen: slug(page.name),
  })),
);

const frameContext = existsSync(CONTEXT)
  ? JSON.parse(readFileSync(CONTEXT, "utf8"))
  : { inventory: [] };
const contextFrames = Object.values(frameContext)
  .filter(Array.isArray)
  .flat()
  .flatMap((page) =>
    page.frames.map((frame) => ({ ...frame, screen: slug(page.name) })),
  );
const frameContextOf = (c) =>
  contextFrames.find((f) => f.screen === c.screen && f.output === c.reference);

const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  deviceScaleFactor: 2,
});

async function loadRegistry() {
  const page = await context.newPage();
  await page.goto(`${base}?list`, { waitUntil: "networkidle" });
  await page.waitForFunction(() => "__visualRegistry" in window);
  const registry = await page.evaluate(() => window.__visualRegistry);
  await page.close();
  return registry;
}

function pngSize(file) {
  const b = readFileSync(file);
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

function compare(reference, implementation, diff) {
  const run = spawnSync(
    process.execPath,
    ["--input-type=module", "-", reference, implementation, diff],
    { input: readFileSync(COMPARE), cwd: TOOLING, encoding: "utf8" },
  );
  const output = `${run.stdout ?? ""}${run.stderr ?? ""}`.trim();
  const counted = /([\d.]+)% of pixels differ \((\d+)\)/.exec(output);
  if (!counted)
    return {
      error: output || `compare exited ${run.status}`,
      scriptExit: run.status,
    };
  const { width, height } = pngSize(reference);
  const differing = Number(counted[2]);
  return {
    scriptExit: run.status,
    printedPercent: counted[1],
    differing,
    total: width * height,
    percent: (100 * differing) / (width * height),
    passed: differing * 200 <= width * height,
  };
}

/**
 * Differing pixels the package's compare script painted pure red, attributed to each declared
 * deviation's region (device px, inclusive). Pixels inside several regions count once in the
 * union; the remainder is everything outside every declared region.
 */
function attribute(diffFile, regions) {
  const png = PNG.sync.read(readFileSync(diffFile));
  const red = (x, y) => {
    const i = (y * png.width + x) * 4;
    return (
      png.data[i] === 255 && png.data[i + 1] === 0 && png.data[i + 2] === 0
    );
  };
  const inside = (rects, x, y) =>
    rects.some((r) => x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1);
  const per = regions.map(() => 0);
  let inUnion = 0;
  let total = 0;
  for (let y = 0; y < png.height; y++)
    for (let x = 0; x < png.width; x++) {
      if (!red(x, y)) continue;
      total++;
      let any = false;
      regions.forEach((rects, k) => {
        if (inside(rects, x, y)) {
          per[k]++;
          any = true;
        }
      });
      if (any) inUnion++;
    }
  return { per, remainder: total - inUnion, red: total };
}

async function measure(c, { perturb = 0, out = OUT } = {}) {
  const reference = join(REFERENCES, c.screen, c.reference);
  const inv = referenceFrames.find(
    (f) => f.screen === c.screen && f.output === c.reference,
  );
  const row = {
    id: c.id,
    screen: c.screen,
    reference: relative(PKG, reference),
    caption: inv?.caption ?? c.caption,
    component: c.component,
    referenceTheme: inv?.render.theme ?? null,
    referenceWidth: inv ? inv.bounding_box.width : null,
    // The screen root's --text-scale as the reference recorded it (frame-context inventory),
    // falling back to the captured frame's value when no screen root was recorded.
    referenceTextScale: inv
      ? Number(
          frameContextOf(c)?.section?.ui?.[0]?.textScale ??
            inv.render.text_scale,
        )
      : null,
    deviations: c.deviations ?? [],
    notes: c.notes ?? null,
    callerCopy: c.callerCopy ?? null,
  };
  try {
    if (!inv || !existsSync(reference))
      throw new Error("reference frame missing from inventory");
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    await page.goto(
      `${base}?case=${encodeURIComponent(c.id)}&x=${inv.bounding_box.x}&y=${inv.bounding_box.y}${perturb ? `&perturb=${perturb}` : ""}`,
      { waitUntil: "networkidle" },
    );
    await page.waitForFunction(
      () => window.__visualReady === true || window.__visualError,
      null,
      { timeout: 15000 },
    );
    const failure = await page.evaluate(() => window.__visualError ?? null);
    if (failure) throw new Error(failure);
    await page.evaluate(() => document.fonts.ready);
    row.fontLoaded = await page.evaluate(() =>
      document.fonts.check('16px "InterVariable"'),
    );
    await page.waitForTimeout(800);
    // Real input only (mouse clicks, key presses) to reach states such as an open dialog.
    for (const action of c.actions ?? []) {
      if ("click" in action) await page.locator(action.click).first().click();
      else await page.keyboard.press(action.press);
    }
    if (c.actions?.length) {
      await page.mouse.move(0, 0); // no lingering :hover in the capture
      await page.waitForTimeout(800);
    }
    if (c.focus) {
      // Real keyboard focus (Tab from the top of the document), never a simulated outline.
      let reached = false;
      for (let i = 0; i < (c.focus.maxTabs ?? 40) && !reached; i++) {
        await page.keyboard.press("Tab");
        reached = await page.evaluate(
          (s) => document.activeElement?.matches(s) ?? false,
          c.focus.selector,
        );
      }
      row.focusReached = reached;
      if (!reached) throw new Error(`Tab never reached ${c.focus.selector}`);
      await page.waitForTimeout(300);
    }
    const frame = page.locator("[data-visual-frame]");
    // What actually rendered: the theme governing the screen root, the captured frame's width and
    // the --text-scale the screen root computes. Checked against the reference inventory below.
    const rendered = await frame.evaluate((el, deviations) => {
      const root = el.matches(".still-ui")
        ? el
        : (el.querySelector(".still-ui") ?? el);
      const box = el.getBoundingClientRect();
      const scale = getComputedStyle(root)
        .getPropertyValue("--text-scale")
        .trim();
      const regions = deviations.map((d) => {
        if (typeof d === "string" || (!d.selector && !d.text)) return null;
        const pad = d.pad ?? 2;
        const hits = d.selector
          ? [...el.querySelectorAll(d.selector)]
          : [...el.querySelectorAll("*")].filter((n) =>
              [...n.childNodes].some(
                (t) => t.nodeType === 3 && t.textContent.includes(d.text),
              ),
            );
        return hits
          .map((n) => n.getBoundingClientRect())
          .filter((r) => r.width > 0 && r.height > 0)
          .map((r) => ({
            x0: Math.floor((r.left - box.left - pad) * 2),
            y0: Math.floor((r.top - box.top - pad) * 2),
            x1: Math.ceil((r.right - box.left + pad) * 2),
            y1: Math.ceil((r.bottom - box.top + pad) * 2),
          }));
      });
      return {
        theme:
          root.closest("[data-theme]")?.getAttribute("data-theme") ?? "light",
        width: box.width,
        height: box.height,
        textScale: scale === "" ? 1 : Number(scale),
        regions,
      };
    }, row.deviations);
    row.theme = rendered.theme;
    row.width = rendered.width;
    row.textScale = rendered.textScale;
    row.implBox = { width: rendered.width, height: rendered.height };
    row.referenceBox = {
      width: inv.bounding_box.width,
      height: inv.bounding_box.height,
    };
    const implementation = join(out, "impl", `${c.id}.png`);
    await frame.screenshot({ path: implementation, animations: "disabled" });
    row.pageErrors = errors;
    await page.close();
    const diff = join(out, "diff", `${c.id}.png`);
    const outcome = compare(reference, implementation, diff);
    row.implementation = relative(REPO, implementation);
    const mismatches = [
      row.theme !== row.referenceTheme &&
        `rendered theme ${row.theme} does not match reference ${row.referenceTheme}`,
      Math.abs(row.width - row.referenceWidth) > 0.01 &&
        `rendered width ${row.width} does not match reference ${row.referenceWidth}`,
      row.textScale !== row.referenceTextScale &&
        `rendered text scale ${row.textScale} does not match reference ${row.referenceTextScale}`,
    ].filter(Boolean);
    if (outcome.error) {
      row.status = "FAIL";
      row.reason = [outcome.error, ...mismatches].join("; ");
    } else {
      Object.assign(row, outcome, { diff: relative(REPO, diff) });
      const parts = [];
      if (!outcome.passed)
        parts.push(
          `pixel difference above 0.5% (${outcome.differing} of ${outcome.total} px, ${outcome.percent.toFixed(9)}%)`,
        );
      parts.push(...mismatches);
      if (row.deviations.length) {
        const declared = row.deviations.map((d) =>
          typeof d === "string" ? { reason: d } : d,
        );
        const measurable = rendered.regions.map((r) => r ?? []);
        const { per, remainder } = attribute(diff, measurable);
        row.contributions = declared.map((d, k) => ({
          reason: d.reason,
          pixels: rendered.regions[k] ? per[k] : null,
        }));
        row.remainder = remainder;
        row.remainderPercent = (100 * remainder) / outcome.total;
        row.remainderWithinGate = remainder * 200 <= outcome.total;
        if (!outcome.passed) {
          parts.push(
            `known contributing differences: ${row.contributions
              .map((k) =>
                k.pixels === null
                  ? `${k.reason} (no measurable region)`
                  : `${k.reason} (${k.pixels} px in its region)`,
              )
              .join("; ")}`,
          );
          parts.push(
            row.remainderWithinGate
              ? `remainder outside declared regions ${remainder} px (${row.remainderPercent.toFixed(9)}%), within the 0.5% budget`
              : `unexplained remainder: ${remainder} px (${row.remainderPercent.toFixed(9)}%) outside declared regions, above the 0.5% budget`,
          );
        }
      }
      if (!outcome.passed && row.notes) parts.push(`observed: ${row.notes}`);
      row.status = outcome.passed && mismatches.length === 0 ? "PASS" : "FAIL";
      row.reason = row.status === "PASS" ? "" : parts.join("; ");
    }
  } catch (error) {
    row.status = "FAIL";
    row.reason = `harness: ${error instanceof Error ? error.message : String(error)}`;
  }
  return row;
}

/**
 * Capture one board case (no reference to compare with): the same page, frame, theme and real
 * input as measure(), then the frame screenshot. CAPTURED when the screen rendered without page
 * errors in the declared theme and width; FAIL otherwise.
 */
async function captureBoard(c, { out = OUT } = {}) {
  const row = {
    id: c.id,
    board: c.board,
    caption: c.caption,
    component: c.component,
    notes: c.notes ?? null,
  };
  try {
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    // The hosts follow the system appearance, and the design tokens' semantic aliases (for
    // example --status-success) resolve on :root, so a dark board frame is captured with a dark
    // system appearance as well as its frame's data-theme.
    await page.emulateMedia({ colorScheme: c.theme });
    await page.goto(`${base}?case=${encodeURIComponent(c.id)}&x=0&y=0`, {
      waitUntil: "networkidle",
    });
    await page.waitForFunction(
      () => window.__visualReady === true || window.__visualError,
      null,
      { timeout: 15000 },
    );
    const failure = await page.evaluate(() => window.__visualError ?? null);
    if (failure) throw new Error(failure);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(800);
    for (const action of c.actions ?? []) {
      if ("click" in action) await page.locator(action.click).first().click();
      else await page.keyboard.press(action.press);
    }
    await page.mouse.move(0, 0);
    if (c.actions?.length) await page.waitForTimeout(800);
    const frame = page.locator("[data-visual-frame]");
    const rendered = await frame.evaluate((el) => ({
      theme: el.closest("[data-theme]")?.getAttribute("data-theme") ?? "light",
      width: el.getBoundingClientRect().width,
    }));
    row.theme = rendered.theme;
    row.width = rendered.width;
    const implementation = join(out, "impl", `${c.id}.png`);
    await frame.screenshot({ path: implementation, animations: "disabled" });
    row.implementation = relative(REPO, implementation);
    row.pageErrors = errors;
    await page.close();
    const problems = [
      row.theme !== c.theme &&
        `rendered theme ${row.theme} does not match ${c.theme}`,
      Math.abs(row.width - c.width) > 0.01 &&
        `rendered width ${row.width} does not match ${c.width}`,
      errors.length > 0 && `page errors: ${errors.join(" | ")}`,
    ].filter(Boolean);
    row.status = problems.length ? "FAIL" : "CAPTURED";
    row.reason = problems.join("; ");
  } catch (error) {
    row.status = "FAIL";
    row.reason = `harness: ${error instanceof Error ? error.message : String(error)}`;
  }
  return row;
}

const registry = await loadRegistry();
const prepare = (dir) => {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "impl"), { recursive: true });
  mkdirSync(join(dir, "diff"), { recursive: true });
};

if (selfTest) {
  const c = registry.cases.find((entry) => entry.id === SELF_TEST_CASE);
  const clean = join(OUT, "self-test", "clean");
  const shifted = join(OUT, "self-test", "shifted");
  prepare(clean);
  prepare(shifted);
  const before = await measure(c, { out: clean });
  const after = await measure(c, { perturb: 2, out: shifted });
  await browser.close();
  await server.close();
  for (const r of [before, after])
    console.log(
      `${r.status}  ${r.id}${r === after ? " shifted 2px" : ""}  ${r.percent?.toFixed(9) ?? "n/a"}%  ${r.reason}`,
    );
  const ok =
    before.status === "PASS" &&
    after.status === "FAIL" &&
    after.reason.startsWith("pixel difference above 0.5%");
  console.log(
    ok
      ? "SELF-TEST OK: the unmodified render passes and the 2px-shifted render fails the gate."
      : "SELF-TEST FAILED: the gate did not separate the unmodified and shifted renders.",
  );
  process.exit(ok ? 0 : 1);
}

const selected = (c) =>
  only.length === 0 || only.some((prefix) => c.id.startsWith(prefix));
const cases = registry.cases.filter(selected);
const boardCases = (registry.board ?? []).filter(selected);
if (cases.length === 0 && boardCases.length === 0) {
  console.error(
    `No case id starts with ${only.map((o) => `"${o}"`).join(", ")}. Case ids look like d01-01, d29-28 or b613-01.`,
  );
  await browser.close();
  await server.close();
  process.exit(2);
}
prepare(OUT);

const results = [];
for (const c of cases) {
  const row = await measure(c);
  results.push(row);
  const pct = row.percent === undefined ? "n/a" : `${row.percent.toFixed(9)}%`;
  console.log(`${row.status}  ${c.id}  ${pct}  ${row.reason}`);
}
const boardResults = [];
for (const c of boardCases) {
  const row = await captureBoard(c);
  boardResults.push(row);
  console.log(`${row.status}  ${c.id}  ${row.board}  ${row.reason}`);
}
await browser.close();
await server.close();

const mapped = new Set(registry.cases.map((c) => `${c.screen}/${c.reference}`));
const unmapped = referenceFrames
  .filter(
    (f) =>
      registry.screens.includes(f.screen) &&
      !mapped.has(`${f.screen}/${f.output}`),
  )
  .map((f) => ({
    screen: f.screen,
    reference: f.output,
    caption: f.caption,
    reason:
      registry.unmapped[`${f.screen}/${f.output}`] ??
      registry.defaultUnmapped[f.screen] ??
      "no fixture case written for this frame yet",
  }));
const outOfScope = inventory.inventory
  .filter((p) => !registry.screens.includes(slug(p.name)))
  .map((p) => ({
    screen: slug(p.name),
    frames: p.frames.length,
    reason: registry.outOfScope[slug(p.name)] ?? "not in the V1 component list",
  }));

const summary = {
  generatedAt: new Date().toISOString(),
  designPackage: PKG,
  referenceDirectory: REFERENCES,
  referenceInventory: INVENTORY,
  designVersion: inventory.design_version,
  sourceVersion,
  sourceCssVersion,
  sourceProvenance: {
    tokens: {
      path: SOURCE_TOKENS,
      sha256: createHash("sha256").update(sourceTokensText).digest("hex"),
    },
    spacing: {
      path: SOURCE_SPACING,
      sha256: createHash("sha256").update(sourceSpacingText).digest("hex"),
    },
  },
  referenceInventorySha256: createHash("sha256")
    .update(inventoryText)
    .digest("hex"),
  chromium: browser.version(),
  deviceScaleFactor: 2,
  gate: "differing pixels * 200 <= total pixels (pixelmatch threshold 0.1, includeAA false)",
  filter: only,
  counts: {
    compared: results.length,
    pass: results.filter((r) => r.status === "PASS").length,
    fail: [...results, ...boardResults].filter((r) => r.status === "FAIL")
      .length,
    unmapped: unmapped.length,
    boardCaptured: boardResults.filter((r) => r.status === "CAPTURED").length,
  },
  results,
  boardResults,
  unmapped,
  outOfScope,
};
writeFileSync(
  join(OUT, "report.json"),
  `${JSON.stringify(summary, null, 2)}\n`,
);

const cell = (v) =>
  String(v ?? "")
    .replaceAll("|", "\\|")
    .replaceAll("\n", " ");
const md = [
  "# V3 visual comparison",
  "",
  `Design ${summary.designVersion} · Chromium ${summary.chromium} · deviceScaleFactor 2 · ${summary.gate}`,
  "",
  `Compared ${summary.counts.compared}: ${summary.counts.pass} PASS, ${summary.counts.fail} FAIL. Unmapped frames: ${summary.counts.unmapped}. Board frames captured: ${summary.counts.boardCaptured}.`,
  "",
  "Theme, width and text scale are what the implementation rendered; a value that differs from the reference is shown as `rendered (reference X)` and fails the frame.",
  "",
  "| Frame | Caption | Theme | Width | Text scale | Diff % | Result | Reason | Scope | Diff image |",
  "|---|---|---|---|---|---|---|---|---|---|",
  ...results.map((r) => {
    const show = (v, ref) =>
      v === undefined ? "n/a" : v === ref ? v : `${v} (reference ${ref})`;
    return `| ${cell(r.id)} | ${cell(r.caption)} | ${cell(show(r.theme, r.referenceTheme))} | ${cell(show(r.width, r.referenceWidth))} | ${cell(show(r.textScale, r.referenceTextScale))} | ${r.percent === undefined ? "n/a" : r.percent.toFixed(9)} | ${r.status} | ${cell(r.reason)} | ${cell(r.callerCopy ?? "")} | ${cell(r.diff ?? "")} |`;
  }),
  "",
  "## Board frames (captured, not compared)",
  "",
  "These screens come from an owner review board with no reference PNG in the design package. Each is captured with its frame and theme for a side-by-side review with the named board frame; nothing is compared, so none counts as a PASS. A harness error is a FAIL.",
  "",
  "| Frame | Caption | Board frame | Theme | Width | Result | Reason | Capture |",
  "|---|---|---|---|---|---|---|---|",
  ...boardResults.map(
    (r) =>
      `| ${cell(r.id)} | ${cell(r.caption)} | ${cell(r.board)} | ${cell(r.theme ?? "n/a")} | ${cell(r.width ?? "n/a")} | ${r.status} | ${cell(r.reason)} | ${cell(r.implementation ?? "")} |`,
  ),
  "",
  "## Frames not mapped",
  "",
  "| Screen | Reference | Caption | Why |",
  "|---|---|---|---|",
  ...unmapped.map(
    (u) =>
      `| ${cell(u.screen)} | ${cell(u.reference)} | ${cell(u.caption)} | ${cell(u.reason)} |`,
  ),
  "",
  "## Pages outside this harness",
  "",
  ...outOfScope.map((o) => `- ${o.screen} (${o.frames} frames): ${o.reason}`),
  "",
].join("\n");
writeFileSync(join(OUT, "report.md"), md);
console.log(
  `\n${summary.counts.pass} PASS, ${summary.counts.fail} FAIL, ${summary.counts.unmapped} unmapped, ${summary.counts.boardCaptured} board frames captured. Report: ${relative(REPO, join(OUT, "report.md"))}`,
);
process.exit(summary.counts.fail > 0 ? 1 : 0);
