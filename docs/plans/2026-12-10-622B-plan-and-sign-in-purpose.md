---
title: Report the confirmed device plan and sign-in purpose
issue: https://github.com/ZackC-1/still-app/issues/622
status: active
date: 2026-12-10
---

# Confirmed device plan and sign-in purpose

## Scope

Implement items 3 and 4 of the December 10 addendum. Take the plan from the existing entitlement
verdict at enqueue. A cold or stale background projection prepares a refresh and leaves the
current event unlabeled. An independent Firefox permission check gates the plan before enqueue
and again when a queued event is sent. The sign-in controller reports its initial purpose.
Record both owner decisions and the funnel's device grouping in the runbook.

## Acceptance

- A confirmed purchase, legacy protection and confirmed missing access produce the three allowed
  values. Unknown access, mixed hold verdicts and missing Firefox purchase permission omit the
  property. An extension page cannot supply a plan directly.
- Each of the four deliberate sign-in purposes uses the same event from the shared controller.
- The extension privacy manifest and the privacy policy describe the new analytics purposes.
- Funnels spanning sign-in are grouped by device identifier.

## Verification

The focused core suites passed 170 tests for analytics, consent, entitlement, and the sign-in
controller. The Chromium suites passed 99 tests, including the actual Settings Restore host.
Repository typecheck and Safari extension manifest lint passed. The remaining repository and
browser gates are required before merging. Existing App Store and Chrome
declarations already list the applicable category. Firefox's optional purchase-data entry covers
the plan. Confirm store forms and publish the privacy page before release. Event delivery on
physical devices is owner verification. Visual references are unavailable on this machine.
