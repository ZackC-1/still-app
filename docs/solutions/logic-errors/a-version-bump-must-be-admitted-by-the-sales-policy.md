---
title: A version bump must be admitted by the sales policy before it ships
category: logic-errors
track: bug
problem_type: logic_error
module: scripts/release/sales-list.mjs
applies_when: Changing version.json, preparing a store submission, or reading purchase_failed reason not_allowed in analytics
date: 2026-12-08
status: active
tags:
  - purchase
  - product-policy
  - release
  - versioning
  - analytics
---

# A version bump must be admitted by the sales policy before it ships

## Symptom

Still 3.0.1 reached the App Store on 3 December 2026. From then on every recorded Buy on iPhone
ended the same way: `purchase_started`, then `purchase_failed` with reason `not_allowed`, and the
screen said "Still Pro couldn't be bought right now. Nothing was charged." Before 3.0.1 the same
flow ended in `purchase_cancelled` (people closing Apple's payment sheet). Apple's sales reports
showed no paid transaction, and the in-app purchase itself was still approved in App Store Connect.

## Cause

The production sales policy admits exact versions per surface (`builds` in the public
`product-policy` answer). `ProductPolicy.evaluateSales` and its TypeScript twin require
`{surface, build}` to be listed, where `build` is the string the package sends: the extension
manifest version, or the Apple apps' `CFBundleShortVersionString`. The list held only the launch
versions (Chrome and Firefox `3.0.0`, Apple `3.0`). The 3.0.1 change edited `version.json` and its
consumers and nothing connected that edit to the list, so the native sales boundary answered
`unavailable` before StoreKit was asked.

Nothing failed loudly. The refusal is the designed fail-safe answer, and the deploy tests that pin
the list only run when backend files change, which a version edit is not.

## What did not explain it

- The in-app purchase state: `still_pro_v3` was `APPROVED`.
- The 3.0.1 purchase-preparation change (`apple-pro-host.ts`): it only overlaps an analytics wait.
- Sign-in state: refusals came from signed-in and signed-out people alike.

## Fix

- `PRODUCTION_SALES_BUILDS` and both `production-sales-policy` SQL templates admit `3.0.1` on all
  four surfaces and keep the launch versions, applied to production as a new revision.
- `scripts/release/sales-admission.mjs check` compares `version.json` with the reviewed list, and
  `scripts/release/release.test.mjs` runs that comparison in `pnpm test:release`, which CI runs on
  every change. A version edit without a list edit now fails CI.
- `scripts/release/sales-admission.mjs live` asks production the public question the apps ask and
  fails unless sales are on and every surface of the current version is admitted. Every command
  that builds a store package asks it first and refuses: `apps/apple/scripts/archive.sh`,
  `scripts/release/package.mjs` and the Chrome release workflow before a store-bound build.

## Prevention

- The writing version commands append admissions to the sales list and regenerate both production
  SQL templates and their pins. Commit the generated files with `version.json`. `release.test.mjs`
  fails when the committed SQL or pins differ from the generated output.
- Apply the policy to production before any store submission, then run the live check. A merged
  list that was not applied refuses every Buy exactly as a missing one does.
- Keep earlier versions listed; updates roll out over weeks. `release.test.mjs` reads every
  committed `version.json` and fails when a revision with `paidTier` true is no longer admitted on
  every surface, and reads every committed sales template and fails when an entry disappears
  without being named as retired. Applied to the 3.0.1 tree before #609, the first fails on
  647ba03b. Revisions that declared the paid tier but never shipped paid are exempted by hash.
- Before a store submission, `sales-admission.mjs live --all-listed` checks every listed version
  against production in one read and prints the live revision.
- After a release, read `purchase_failed` reason `not_allowed` by `app_version`. A version whose
  purchase attempts all end there is not admitted.
- When a fail-safe gate is keyed on a value that changes every release, a test must tie the gate's
  data to that value's source. The gate working as designed is otherwise indistinguishable from an
  outage.

## Verification

- On 8 December 2026 the live production answer was revision 1 with only the launch versions, and
  `sales-admission.mjs live` reported all four `3.0.1` surfaces as not admitted.
- `node --test scripts/backend/deploy/operations.test.mjs`: 51 passed with the extended list.
- The three new tests in `scripts/release/release.test.mjs` pass, including the exact 3 December
  state as a failing case.
- The list was applied the same day as production revision 2 through the protected workflow, and
  `sales-admission.mjs live` then passed against production for all four surfaces.

Procedure: [production sales policy](../../release/production-sales-policy.md). Related:
[StoreKit decides a purchase the store SDK reports late or wrong](storekit-decides-a-purchase-the-store-sdk-reports-late-or-wrong.md).
