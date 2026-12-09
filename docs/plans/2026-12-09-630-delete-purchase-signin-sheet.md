---
title: Delete the unused purchase sign-in sheet
issue: https://github.com/ZackC-1/still-app/issues/630
status: completed
date: 2026-12-09
---

# Delete the unused purchase sign-in sheet (#630)

Branch `cleanup/630-delete-purchase-signin-sheet`, built by Claude Code. No customer-visible change.

The issue is the full specification. This plan records the steps taken and the evidence.

## Steps

0. Install and take the base bundle snapshots (unconfigured and configured) on the unmodified base.
1. Remove visual frames `d18-09` and `d18-22`, list them as unmapped with reasons, drop the two
   legacy audit lines in `shared.ts`, and set their `v1Case` to `null` in `frames.json`.
2. Rewrite the extras-count test so it renders the browser `PurchaseView` on a phone directly.
3. Delete `PurchaseSignInSheet.svelte`, `purchase-signin-presentation.ts` and
   `PurchaseSignInSheet.test.ts`.
4. Docs: none needed; `git grep -n -e PurchaseSignIn -e purchase-signin` finds no document.

## Verification

Run on this branch, macOS, 9 December 2026:

| Check | Result |
|---|---|
| Bundle identity, unconfigured (`identity.mjs diff`) | `byte-identical` |
| Bundle identity, configured | `byte-identical` |
| `git grep -n -e PurchaseSignIn -e purchase-signin` | no matches |
| `git grep -n -e d18-09 -e d18-22 -- tests/visual/app` | no matches |
| `pnpm lint`, `pnpm typecheck`, visual `tsc` | pass |
| Package tests, one package at a time | pass, except the known macOS-only failure in `packages/core/src/native/__tests__/native-purchase-sales.test.ts`, which fails the same way on the unmodified base |
| Repository `node --test` suites (gallery coverage, frames, visual runner) | pass |
| `pnpm test:release`, `pnpm build` | pass |
| Playwright fixtures, unconfigured and configured lanes | pass (409 and 218) |
| Playwright modern-settings and paid-tier-on lanes | pass |
| Real Firefox lane (CI's Firefox build) | pass (41) |
| `pnpm visual -- --only d18` | not run: the rendered reference inventory is not in the repository or on this machine |

Changed files: the three deleted files, `d18.ts`, `shared.ts`, `frames.json`,
`pro-extras-count.test.ts`, and this plan. No document needed an edit (step 4).
