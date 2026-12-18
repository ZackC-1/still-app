---
title: Reuse a request's account confirmation only before steps that write nothing durable, and confirm live before every write that grants or cannot be undone
category: security-issues
track: knowledge
problem_type: security_issue
module: supabase/functions/_shared
applies_when: A checkout or purchase route confirms the account with the sign-in service several times in one request and you want fewer network round trips
date: 2026-12-08
last_updated: 2026-12-18
status: active
tags: [checkout, auth, latency, managed-checkout, claim, rate-limit]
---

## Context

`create-web-checkout` (`managed-checkout-handler.ts`) confirmed the account live (`/auth/v1/user`)
eight times for one new checkout: at the start, in every `canGrant()` and inside the existing-purchase
lookup (`reconcileScopedAccess`), and once more after the payment session was created. Each
confirmation is a network round trip, so together they made up a large share of the wait before the
card payment page (#612).

## What went wrong in the first design

The plan kept three live confirmations: at the start, immediately before the payment session is
created and after it is created. Every check between them reused the opening confirmation. That
widened a dangerous window. The ledger's `claim_checkout_creation` is one-way and is never released
(migration 0026: "a claimed/ambiguous request is never automatically released"). If the account signs
out between the opening confirmation and the claim, the claim still happens, then the live
confirmation before creation fails. The account is left with a claimed operation that has no payment
session. Every retry then runs the read-only discovery, finds nothing, records `recovery_required`,
and the account's one open checkout can never complete.

A security review then found a second gap in the same design. The existing-purchase check
(`reconcileScopedAccess`) had been handed the reused checks, so its `commit_access_observation`
write and the `already_entitled` (409) answer rested only on the confirmation at the start of the
request.

## What works

- Confirm live before every write that records rights, answers about them, or cannot be undone. For a
  new checkout that is six confirmations:
  1. at the start;
  2. inside the existing-purchase check, before it commits the observation;
  3. inside that check again, before it confirms the observation (this is what backs a 409);
  4. before the one-way claim (the check ends with a database write after its last confirmation, so
     this one cannot reuse it);
  5. immediately before the provider create;
  6. after the create, before the address is returned.
- Reuse is allowed only for the two checks before steps that grant nothing: before preparing the
  operation and before starting the observation. Keep the memo in the request's account fence
  (`accountFence` in `_shared/auth.ts`), never across requests. A failed confirmation sets the
  fence's deadline to 0, so every later reused check (`grantReusing()`, `current()`) fails. A later
  live confirmation asks again, and if it succeeds the request continues: the latest result wins.
  So a brief sign-in-service failure at confirmation 2 or 3 gives no 409, and if confirmation 4
  succeeds the request can still create a payment session for an account that already owns Still
  Pro. Whether one failure should refuse the rest of the request is a separate owner decision.
- A live check may reuse an earlier one only if no external call happened in between.
- Keep the fence's route gate (`runtime.canGrant`) running at every check.
- Leave the completion and recovery routes alone. They have their own guards and are not on the wait
  the customer sees.

## Related speed-ups from the same change

- Ask the provider to expand the Session's line items in the create call
  (`expand[]=line_items`, `expand[]=line_items.data.price.product`) and validate the reply with the
  same strict checks, instead of reading the Session and its line items back.
- Remember a successful provider account check per function instance for a bounded time. The key and
  account are frozen at boot, so the answer cannot change while the instance runs. Never remember a
  failure.
- To warm a function from a browser, send an unsigned `OPTIONS` request. The shared gate
  (`withAuthenticatedUser`) answers it before reading any token, so it never touches the per-account
  rate limit. Do not send one from Firefox before its purchase data permission is granted.

## Verification

`production-checkout-runtime.test.ts` composes the real production runtime against a fake network and
database. It counts calls (6 confirmations instead of 8, 1 or 2 provider calls instead of 4, 9 database
calls) and signs the account out after each number of confirmations. It proves:

- an owner revoked inside the existing-purchase check gets no recorded right, no 409 and no claim;
- no claim is made without a live confirmation;
- no session is created after the pre-create confirmation fails;
- no address is returned after the post-create confirmation fails.

## Budget the entire browser handoff

A successful server response can arrive after the extension has abandoned the request. The
creation call includes several sequential checks, each with its own latency. In
`packages/core/src/sync/profile.ts` give creation its own bounded deadline and discard late
replies. The delayed-response test in `web-checkout.test.ts` accepts a 12-second reply and
rejects one beyond 25 seconds without issuing another POST.

Overlap only the merchant account GET with the existing access check. It carries no customer
data and uses the same per-instance cache. A mismatch must stop a new purchase before the
one-way claim. The production runtime test checks that no claim or POST occurs on mismatch.
A tab creation signal only establishes that the browser accepted the tab request. Never infer
a page load, card entry, decline or payment from it.
