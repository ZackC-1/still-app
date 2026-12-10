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

- The Settings page retains its operation, start time and usage permission before re-checking.
  The managed checkout's verified paid terminal state can be recorded locally under that
  account, session and sharing origin. Closed-unpaid, refunded and unrelated operations supply
  no completion proof. Reading and retaining optional proof never holds up access recovery.
- The background claims the exact operation once through the analytics queue. Two pages reopening
  the same operation at different times cannot both report success in that browser session. The
  worker waits for its existing startup account check, matches the original sharing origin, and
  checks the live account and grant before admitting paid events. A claim clears proof and keeps
  the operation start-time marker without account, session or sharing identity. Sign-out, account
  deletion and account replacement clear unclaimed proof. A stopped worker or refused analytics
  write after the marker can lose the event. The marker still prevents a duplicate.
- An inconclusive return remains unknown. A later committed ownership observation or focus of
  an already-owned page can claim the same verified operation locally, without another checkout
  check. If existing reconciliation supplies no paid proof while the original page can claim it,
  the return stays unknown and there is no completion event. An unknown return is sent only while
  its original sharing permission is in force. Restore and pre-existing ownership supply no completion.
- Firefox checks its purchase grant at observation and uses one final grant read for both plan
  and paid checkout results at delivery. Revocation omits the plan, drops completion, and persists
  the downgrade of a queued successful return to unknown before trying delivery. A failed network
  request after that write cannot restore the result when the grant returns. If the rewrite itself
  fails and the worker stops, dispatch still needs the browser's current grant.

## Verification

Focused managed checkout and analytics delivery suites passed 166 tests. The browser Settings,
message protocol and permission suites passed 262 tests. The worker analytics suite passed 52
tests with scoped admission. The cold-start and private-window regressions passed in reruns of
143 core and 61 browser tests. Root Node suites passed. After integrating plan reporting and
tightening the original-permission checks, lint, workspace typecheck, 186 focused core tests,
and 249 focused browser package tests passed. The full serial package suite, root Node suites
and the default build passed on the final runtime. All five Playwright lanes ran with separate
builds. One configured case timed out while the Mac entered low-power sleep and passed once
in isolation without changing the test. All 41 real Firefox scenarios passed from a separate
unconfigured build. Device confirmation is an owner check. Visual references are unavailable
on this machine.
