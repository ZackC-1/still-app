---
title: One Still Pro access verdict instead of nine copies
issue: https://github.com/ZackC-1/still-app/issues/624
status: completed
date: 2026-12-09
---

# One Still Pro access verdict (#624)

Branch `refactor/624-pro-access-verdict`, built by Claude Code after #629. The issue is the full
specification, including its steps; this plan records only decisions and evidence. Pure refactor:
no customer-visible change.

## Decisions

- Built on top of #629's branch while #629's pull request was in review, then brought up to date
  with `main` after it merged (owner approved working one issue ahead).
- Review follow-up: the per-verdict test also asserts which verdicts end the offer latch (through
  `createProOfferLatch`, since the table is private), and a case pins that the latch returns the
  same object when it changes nothing. A deliberate mutation of one latch rule made that test fail.
- Three test-file comments that still say `stillProTag(access, account)` were left alone, because
  the issue lists those files as untouched.

## Verification

| Check | Result |
|---|---|
| No folds left (the issue's two `rg` searches over `packages`) | no matches |
| Bundle chunks (Chrome, Firefox, Safari), same build before step 1 and at the end | 19, 22, 3 before and after; some shared chunk names changed |
| `pnpm visual` | not run: the rendered reference inventory is not in the repository or on this machine |
| Lint, typecheck, visual `tsc` | pass |
| Package tests, one package at a time | pass, except the known macOS-only failure in `packages/core/src/native/__tests__/native-purchase-sales.test.ts` |
| Repository `node --test` suites, `pnpm test:release`, `pnpm build` | pass |
| Playwright unconfigured, configured, modern-settings and paid-tier-on lanes | pass (409, 218, 37, 96 + 2 + 4) |
| Real Firefox lane (CI's Firefox build) | pass (41) |
