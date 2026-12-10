---
title: Reserve document scrollbar room in the Firefox toolbar popup
category: ui-bugs
track: bug
problem_type: ui_bug
module: packages/ext-chromium
applies_when: A Firefox toolbar popup keeps the same outer width while its content shifts sideways as a site section opens or closes.
date: 2026-12-10
status: active
tags: [firefox, popup, scrollbar, visual-parity]
---

## Symptom and cause

During packaged Firefox 3.0.1 QA on December 3, opening YouTube, Instagram, or Facebook at a
16px default font moved the expander's right edge from 292px to 277px. Its left edge stayed at
68px and the panel stayed 380px wide. Closing the section reversed the shift. At a 24px default
font the right edge stayed at 277px through all six transitions. [Issue #580](https://github.com/ZackC-1/still-app/issues/580)

The desktop popup grows with its content until Firefox caps the panel height. The overflow then
scrolls the popup document. Firefox takes a classic scrollbar's room out of the available width,
which explains why the content shifted while a test of the outer panel dimensions passed.
[WebExtensions issue 1120](https://github.com/w3c/webextensions/issues/1120)

## Fix

Set `scrollbar-gutter: stable` on the document root in
[`entrypoints/popup/main.ts`](../../../packages/ext-chromium/entrypoints/popup/main.ts).
The `import.meta.env.FIREFOX` branch runs before mounting so classic scrollbars have their space
from the first layout. Overlay scrollbars reserve no space. Keep the rule at the Firefox entry
point and keep the document responsible for scrolling.

## Verification

- [`popup-width.test.ts`](../../../packages/ext-chromium/lib/__tests__/popup-width.test.ts)
  checks that the rule is set before mount and inside the Firefox build condition. The guard
  failed with the rule removed or moved outside that condition and passed with it in place.
- [Bundle snapshots](../../../scripts/bundles/identity.mjs) confirmed byte-identical Chrome,
  Safari, and Apple app web view output in the default build and in both store-shaped builds
  (with modern settings off and on). In the default Firefox build, the popup HTML and the lazy
  desktop popup chunk differed only in their reference to the renamed popup entry script.
- [`popup-expansion.spec.ts`](../../../tests/firefox/popup-expansion.spec.ts) measures each
  animation frame in the actual toolbar panel. It starts Firefox with `ui.useOverlayScrollbars`
  set to `0` for classic and `1` for overlay, and checks the actual space taken by the scrollbar.
  The 16px case requires a closed popup that fits and an open YouTube section that overflows.
  The control switches the root gutter to `auto`, checks that the scrollbar takes exactly the
  room lost from the expander's right edge, and restores the rule for another open and close.
  The test logs geometry and overflow changes and attaches toolbar captures.
- In the factory's real Firefox run at 16px, the stable gutter gave a 395px panel and a
  380px content column in both states. With an auto gutter, the panel stayed 380px wide
  and the column narrowed from 380px to 365px when YouTube opened. Vertical overflow
  still flipped up to four times per transition with either gutter setting.

```sh
pnpm --filter @still/ext-chromium exec vitest run lib/__tests__/popup-width.test.ts
pnpm --filter @still/ext-chromium build:firefox && pnpm test:firefox popup-expansion.spec.ts
```
