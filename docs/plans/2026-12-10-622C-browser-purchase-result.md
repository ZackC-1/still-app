---
title: Report a confirmed browser checkout return on its originating device
issue: https://github.com/ZackC-1/still-app/issues/622
status: active
date: 2026-12-10
---

# Confirmed browser checkout return

## Scope

Implement item 6. Preserve the initiating Settings page's checkout timestamp before the account
re-check can clear the pending record. Measure a confirmed return and emit a completion once
for an account that had no access when it started this checkout. Keep the server record as the
source for verified sales.

## Acceptance

- An entitled return with local provenance can report success. An inconclusive return remains
  unknown, and a later committed ownership observation can complete the device funnel.
- Restore, existing access, a different account and a purchase without an originating checkout
  produce no success or completion.
- An extension-origin lock serializes the session-storage marker across Settings pages. Failure
  to claim the marker suppresses success measurement without affecting purchase state.
- Firefox re-reads its purchase-data grant before reporting either ownership signal.

## Verification

The four focused purchase-flow, permission, Settings page and production-host suites passed
146 tests. Chromium typecheck passed. The remaining repository and browser gates are required. Device checks with an owner-approved test purchase are
owner work. Visual references are unavailable on this machine.
