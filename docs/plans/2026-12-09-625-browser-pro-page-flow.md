---
title: Create the browser Pro flow once per Settings page and derive the price step from it
issue: https://github.com/ZackC-1/still-app/issues/625
status: active
date: 2026-12-09
---

# Browser Pro flow once per Settings page (#625)

Branch `refactor/625-browser-pro-page-flow`, built by Claude Code after #624 merged. The issue is
the full specification, including its steps; this plan records decisions and evidence.

## Intended behaviour changes (declared by the issue)

- A rebuilt Settings card no longer makes the price step or the card go busy, and the 8-second
  re-offer wait is gone: the step keeps its status and object while the page lives.
- A card remount no longer re-asks whether Buy may be offered or resets the flow's known-none,
  known-owned and renewal state.
- `paywall_viewed` from the settings card is reported at most once per page, as documented. No
  event or property changed.

## Decisions

- Steps 3 and 4 are one commit (the issue allows it): removing the controller's old protocol
  breaks the old card's types until the page replaces it.
- The page test reaches the card's module-level `bindBrowserProPage` through a namespace import
  with a typed cast, because plain `tsc` types `*.svelte` modules with a default export only.
- Two older comments in `SignInSheet.svelte` and `App.svelte` still describe a Settings card that
  offers the step. The issue keeps both files out of scope, so they are left for a follow-up.

## Verification

| Check | Result |
|---|---|
| The issue's three extra-proof greps | as specified (nothing; nothing; only `browser-pro-page.svelte.ts` and `still-pro-price.ts`) |
| Lint, typecheck, visual `tsc` | pass |
| Package tests, one package at a time | pass, except the known macOS-only failure in `packages/core/src/native/__tests__/native-purchase-sales.test.ts` |
| Repository `node --test` suites, `pnpm test:release`, `pnpm build` | pass |
| Playwright lanes 1 to 4 (unconfigured, configured, modern settings, paid tier on) | pass (409, 218, 37, 96 + 2 + 4), including `apple-bundles-no-web-price.spec.ts` |
| Real Firefox lane (CI's Firefox build) | pass (41) |
| Deliberate mutations (attach not run-once; close effect removed) | the page test fails as it should |
| `pnpm visual -- --only b613` | not run: the rendered reference inventory is not in the repository or on this machine |
