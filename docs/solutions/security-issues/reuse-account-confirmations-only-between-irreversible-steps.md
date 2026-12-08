---
title: Reuse a request's account confirmation only between irreversible steps, and confirm live before each one
category: security-issues
track: knowledge
problem_type: security_issue
module: supabase/functions/_shared
applies_when: A checkout or purchase route confirms the account with the sign-in service several times in one request and you want fewer network round trips
date: 2026-12-08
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

## What works

- Confirm live before every step that cannot be undone. For a new checkout that is four confirmations:
  start, before the one-way claim, immediately before the provider create, and after the create
  (before the address is returned).
- Between those, reuse the confirmation this same request made a moment earlier. Keep the memo in the
  request's closure (`validUntil`), never across requests. A failed confirmation sets it to 0, so every
  later check in the request fails too.
- Keep the non-auth gate (the sales or membership check, `runtime.canGrant`) running at every check.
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
database. It counts calls (4 confirmations, 1 or 2 provider calls, 9 database calls) and signs the
account out after each number of confirmations. It proves that no claim is made without a live
confirmation, no session is created after the pre-create confirmation fails, and no address is
returned after the post-create confirmation fails.
