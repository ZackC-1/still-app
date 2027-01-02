---
title: Share one Settings sync box between the desktop and phone popups
issue: https://github.com/ZackC-1/still-app/issues/629
status: completed
date: 2026-12-09
---

# Share one Settings sync box between the popups (#629)

Branch `refactor/629-popup-sync-box`, built by Claude Code. The issue is the full specification;
this plan records the steps and the evidence. No customer-visible change.

## Steps

0. Baselines before any edit: the 1,200-fixture markup capture and the built CSS hashes (plain and
   configured). Taken again at the new `main` after #630 merged; both matched the first baseline.
1. Add `PopupSyncBox.svelte` with the markup copied verbatim from `DesktopPopup.svelte`.
2. Render it in both popups and delete the moved code (one commit with step 6).
3. Move the Still Pro tag assertions unchanged into `still-pro-tag.fixtures.ts`.
4. Add `PopupSyncBox.test.ts` (cases 1-13 under both handoff presets) and the `stillProTag` table.
5. Remove the copied popup blocks; add one smoke test per popup host.
6. Point the three source-text checks at `PopupSyncBox.svelte`.
7. Run the after captures, delete the temporary capture test, run every gate without it.
8. Docs: none needed (`rg -n "DesktopPopup|MobilePopup" docs/ARCHITECTURE.md docs/PRODUCT.md CONCEPTS.md` finds nothing).

## Decision

The issue's required header comment for the box contains the text `<style>`, so the required check
"the box does not contain `<style`" would fail on the comment itself. The check strips comments
first, then asserts no `<style` and no `styles.css`. A test run with a style block added confirmed
the check fails as it should.

## Verification

| Proof | Result |
|---|---|
| 1. Markup, 1,200 fixtures | identical (`cmp`); SHA-256 `cf9fee00b321466f711c6ab12e35ff6941d6a6866fd75b9dc2b982ce2ac91f85` before and after |
| 2. Component screenshots | not run: the rendered reference inventory is not in the repository or on this machine |
| 3. Real built popup screenshots | not run, same reason |
| 4. Built CSS, plain and configured | content hashes identical; one Firefox file renamed (`PopupInvitation-BZCdRPhC.css` to `PopupSyncBox-BZCdRPhC.css`, same content) |

Gates (before the merge from `main`; after the merge, proofs 1 and 4 were re-run): lint,
typecheck, visual `tsc`, package tests one at a time (only the known macOS-only failure in
`packages/core/src/native/__tests__/native-purchase-sales.test.ts`), the repository `node --test`
suites, `pnpm test:release`, `pnpm build`, Playwright unconfigured, configured, modern-settings and
paid-tier-on lanes, and the real Firefox lane all pass. One unconfigured Playwright spec failed
when Chrome crashed at launch; re-run alone it passed (28 of 28).
