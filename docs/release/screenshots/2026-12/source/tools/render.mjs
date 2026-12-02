// Still store images: render canvas artboards (.dc.html) to PNG with Playwright.
//
// Usage (from any folder):
//   SCALE=3 node render.mjs <srcDir> <assetDir> <outDir> <htmlDir> <name> [<name> ...]
//   srcDir   folder holding the artboard files read from the canvas (project/*.dc.html)
//   assetDir folder holding the canvas assets saved by id (<32 hex>.<ext>), as the
//            Artifact read action saves them
//   outDir   where the PNGs go; htmlDir is a scratch folder for the flattened HTML
//   name     artboard name without .dc.html, e.g. c-iphone-01
// SCALE=3 gives store size for iPhone artboards (440 x 956 -> 1320 x 2868).
// Header and search boards are drawn at one quarter size: use SCALE=4.
// Uses the Playwright that the still-app repo already installs.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { chromium } = require('@playwright/test');
const [,, srcDir, assetDir, outDir, htmlDir, ...names] = process.argv;
const assets = {};
for (const f of fs.readdirSync(assetDir)) {
  const m = f.match(/^([0-9a-f]{32})\.(\w+)$/);
  if (m) assets[m[1]] = path.join(assetDir, f);
}
const browser = await chromium.launch();
for (const name of names) {
  let html = fs.readFileSync(path.join(srcDir, name + '.dc.html'), 'utf8');
  const prev = html.match(/"\$preview":\{"width":(\d+),"height":(\d+)\}/);
  const w = +prev[1], h = +prev[2];
  html = html.replace(/<script src="\.\/support\.js"><\/script>/, '')
    .replace(/<script type="text\/x-dc"[\s\S]*?<\/script>/, '')
    .replace(/<helmet>/g, '').replace(/<\/helmet>/g, '')
    .replace(/\/_blob\/([0-9a-f]{32})/g, (m, id) => assets[id] ? 'file://' + assets[id] : m);
  const hp = path.join(htmlDir, name + '.html');
  fs.writeFileSync(hp, html);
  const scale = +(process.env.SCALE || 3);
  const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: scale });
  await page.goto('file://' + hp);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(outDir, name + '.png'), clip: { x: 0, y: 0, width: w, height: h } });
  await page.close();
  console.log(name, w, h);
}
await browser.close();
