---
title: Report the confirmed device plan and sign-in purpose
issue: https://github.com/ZackC-1/still-app/issues/622
status: active
date: 2026-12-10
---

# Confirmed device plan and sign-in purpose

## Scope

Implement items 3 and 4 of the December 10 addendum. Take the plan from the existing entitlement
verdict at enqueue. A cold background waits for its bounded entitlement observation. Safari
reads directly from the app's native authority because the worker's UI snapshot may outlive an
account change. The projection's generation must match the same local account and session
before and after the read, and the app must still display the account captured at enqueue.
An independent Firefox permission check gates the plan before enqueue and is
the final browser read before dispatch. The sign-in controller reports its initial purpose.
Record both owner decisions and the funnel's device grouping in the runbook.

## Acceptance

- A confirmed purchase, legacy protection and confirmed missing access produce the three allowed
  values. Unknown access, mixed hold verdicts and missing Firefox purchase permission omit the
  property. An extension page cannot supply a plan directly.
- Each of the four deliberate sign-in purposes uses the same event from the shared controller.
- The extension privacy manifest and the privacy policy describe the new analytics purposes.
- Funnels spanning sign-in are grouped by device identifier.

## Verification

The focused core suites passed 171 tests for analytics, consent, entitlement, and the sign-in
controller. Chromium passed 112 tests including the actual Settings Restore host. Safari passed
75 analytics-host tests, including native access changes in one worker session and pending reads
that cross account replacement or a new session for the same account.
The Firefox permission boundary and background analytics suites passed all 107 tests after
moving the grant check into the analytics factory. Typecheck, lint, the root Node suites, the
default build and Safari extension manifest lint passed. The low-worker core suite passed
6,435 tests and reproduced only the existing macOS native purchase harness failure tracked by
#628. With #628 and 622-A merged, lint, typecheck, the manifest and the complete serial package
run passed, including the repaired harness and 6,448 core tests. Both unconfigured shards,
the configured lane and modern-sync fixtures ran with separate builds. The unconfigured
shard's three text-size timeouts passed in one isolated rerun. The paid-tier build ran all three
fixture commands. Two single-tab navigation scenarios timed out during a load spike and passed
on the isolated rerun. All 41 real Firefox scenarios passed with a fresh build. The default
build and root Node suites also passed on current main. Existing App Store and Chrome
declarations already list the applicable category. Firefox's optional purchase-data entry covers
the plan. Confirm store forms and publish the privacy page before release. Event delivery on
physical devices is owner verification. Visual references are unavailable on this machine.
