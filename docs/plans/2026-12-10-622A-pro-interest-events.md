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

The focused core suite passed 431 tests for schema, content-script boundaries, popups, and
the Mac offer host. The browser Settings suite passed 7 tests. Repository typecheck passed.
The reviewer requested separate Settings coverage. The paid-on suite passed all 142 tests
after adding browser and Safari Settings and iPhone and Mac app cases. Lint, repository build,
and the root Node tests passed. The initial local core package run reported the pre-existing
native harness failure and test timeouts on the shared machine. The remaining package and browser
gates are required before merge. The original macOS native
purchase harness failure is tracked by #628. Physical-device event delivery is owner verification.
Visual baselines are absent on the build machine.
