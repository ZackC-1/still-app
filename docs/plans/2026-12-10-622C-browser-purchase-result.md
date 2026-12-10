---
title: Report the verified result of a browser checkout
issue: https://github.com/ZackC-1/still-app/issues/622
status: active
date: 2026-12-10
---

# Verified browser checkout result

## Scope

Implement item 6. The owner resumed this work after accepting that two devices signed in to the
same account can share one checkout. A browser that opened and returned from that exact checkout
can count it after a verified paid result, even when payment finished on the other device. The
server record remains the source for verified sales.

## Acceptance

- The Settings page retains its operation and start time before re-checking. The managed
  checkout's verified paid terminal state is recorded locally under the current account and
  session. Closed-unpaid, refunded and unrelated operations supply no completion proof.
- The background claims the exact operation once under the existing checkout queue. Two pages
  reopening the same operation at different times cannot both report success in that browser
  session. Operation and session identifiers stay in local protocol and storage.
- An inconclusive return remains unknown. A later committed ownership observation can complete
  the funnel only with the same verified operation. Restore and pre-existing ownership do not
  supply a completion.
- Firefox checks its purchase grant at observation and delivery. Revocation drops completion
  and downgrades a queued successful return to unknown while usage sharing still allows it.

## Verification

Focused managed checkout and analytics delivery suites passed 162 tests. The browser Settings,
message protocol and permission suites passed 261 tests. The repository and browser gates
remain required. Device confirmation is an owner check.
Visual references are unavailable on this machine.
