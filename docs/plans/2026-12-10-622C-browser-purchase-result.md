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
  session. The worker waits for its existing startup account check before claiming the proof,
  and admits both paid events under the matched account and session. A claim
  clears the proof and retains the operation's start-time marker without account or session IDs.
  Sign-out, account deletion and account replacement also clear unclaimed proof.
- An inconclusive return remains unknown. A later committed ownership observation or focus of
  an already-owned page can claim the same verified operation locally, without another checkout
  check. If existing reconciliation supplies no paid proof while the original page can claim it,
  the return stays unknown and there is no completion event. Restore and pre-existing ownership
  supply no completion.
- Firefox checks its purchase grant at observation and delivery. Revocation drops completion
  and persists the downgrade of a queued successful return to unknown before trying delivery.
  A failed request cannot restore the withdrawn data when the grant returns.

## Verification

Focused managed checkout and analytics delivery suites passed 166 tests. The browser Settings,
message protocol and permission suites passed 262 tests. The worker analytics suite passed 52
tests with scoped admission. The cold-start and private-window regressions passed in reruns of
143 core and 61 browser tests. Lint and the root Node suites passed. Workspace and browser gates
are in progress. Device confirmation is an owner check.
Visual references are unavailable on this machine.
