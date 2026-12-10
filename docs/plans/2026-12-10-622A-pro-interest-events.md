---
title: Report Still Pro interest and options row opens
issue: https://github.com/ZackC-1/still-app/issues/622
status: active
date: 2026-12-10
---

# Still Pro interest and options row opens

## Scope

Implement items 1, 2, and 5 and the Mac offer-trigger correction from the issue's December 10
addendum. The shared UI reports known control taps through a host-supplied reporter. The Settings
impression, sign-in price-step continuation, native purchase flow, and consent version retain
their existing behaviour.

## Acceptance

- Actionable lock taps report on each supported host. Separate offer destinations also report a
  locked-switch offer view. The iPhone app and browser Settings report the lock tap only.
- Get Still Pro reports a deliberate card tap before opening the destination. A Mac dismissal
  carries the opening's trigger and feature, where applicable.
- Only deliberate opens of expandable Still options rows report. Closed, restored, and TikTok
  rows do not report. The content-script boundary and closed event schema remain enforced.
- Record the owner decision in ADR 0004 and update the privacy policy and analytics runbook.

## Verification

The focused core suite passed 431 tests for schema, content-script boundaries, popups and the
Mac offer host. The paid-on Settings matrix passed 142 tests after covering the browser and
Safari Settings pages and iPhone and Mac apps. The existing Restore forwarding test caught a
missing prop, and the corrected wrapper passed it without a test change.

Typecheck, lint, the default build and the root Node suites passed. On the low-worker retry,
core passed 6,431 tests and reproduced only the existing macOS native harness compile failure
tracked by #628. The final noncore run passed the owner tools, app webview, Chromium and Safari
package suites. Browser verification is required before merge. Physical-device event delivery
is owner verification. Visual baselines are absent on the build machine.

- All five local Playwright fixture lanes and the real Firefox scenarios passed, each with its own build. The repaired macOS harness passed on current main. Independent review verified the final reporter forwarding.
- CI twice failed the existing single-tab TikTok allowance test before reaching its second-tab assertion. The fixture now observes Still lifting its navigation hold before starting the same one-second stability check. The other tab must still show the blocked page, and reopening the allowed tab must still show the feed. Independent review and all 41 local real-browser scenarios passed on version 161.0 with a clean unconfigured build.
