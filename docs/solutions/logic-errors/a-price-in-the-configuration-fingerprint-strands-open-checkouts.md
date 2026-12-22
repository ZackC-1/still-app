---
title: A price in the checkout configuration fingerprint strands open checkouts
date: 2026-12-21
category: logic-errors
track: bug
status: active
module: supabase/functions/_shared (managed checkout), migration 0030
problem_type: logic_error
component: payments
severity: high
applies_when:
  - Changing the live Stripe price, or any setting hashed into a checkout operation's configuration_hash
  - Adding a column to a ledger table whose rows released code parses with an exact key list
  - Adding a provider identifier that the access parser must accept alongside an existing one
tags: [checkout, stripe, configuration-hash, migration, retired-prices, entitlements]
---

# A price in the checkout configuration fingerprint strands open checkouts

## Problem

The web checkout was bound to one Stripe price in four places: the Stripe mapping check
(`stripeMappingsBoundTo`), a hard-coded amount, an exact price check on every Session read, and the
configuration fingerprint. Each checkout operation stores that fingerprint (`configuration_hash`), and
prepare, claim, bind, the completion route and the webhook all refuse an operation whose fingerprint
differs from the running configuration. So switching the price would have:

- refused every open checkout, including one the buyer had just paid (no access, webhook 502 forever);
- blocked that account from ever starting another checkout (prepare refuses an unresolved operation
  with a different fingerprint);
- turned off scoped access checks for everyone in `reconcile-entitlement` and `revenuecat-webhook`,
  because a mapping list naming the old and new price failed `stripeMappingsBoundTo` for both.

The mapping parser also refused the whole list for one bad entry, duplicate or a 17th entry, silently.

## Fix

- Each production checkout records the price and amount it was created with, in the transaction that
  wins the creation claim (`private.production_checkout_prices`, migration 0030). Every Session read,
  receipt import and refund compares against that record, and the price must still be active or listed
  in `STRIPE_RETIRED_PRICE_IDS`. An operation from before the change (no record) accepts only the
  active or a retired price at its own unit amount.
- The fingerprint excludes the price settings and the Stripe entries of the mapping list. The server
  also accepts the legacy fingerprint, computed from the current values, so the deploy itself strands
  nothing. That match lasts only until the first price switch, so the server also moves every operation
  on the legacy fingerprint to the current one while it still matches
  (`production_adopt_checkout_binding`, run on each instance's first operation read and every ten
  minutes), recording each legacy fingerprint it swept. The price-switch rotation refuses until a
  sweep has run and while any unresolved operation still carries a recorded legacy fingerprint
  (`sql/purchase-unadopted-operations.sql`). A runbook step of "confirm nothing is left" was not
  checkable; a check the rotation runs itself is. Counting every operation whose fingerprint was not
  adopted was wrong: finished operations and ones stranded long ago by other secret changes would keep
  the count above zero forever, and a switch changes nothing for them.
- The amount comes from `STRIPE_PRICE_AMOUNT_MINOR`. Recording it at the one-way claim made a wrong
  value worse than a refusal: the claim was spent, the Session was created at Stripe's true amount,
  every read refused the mismatch and the operation held the holder's only open-checkout slot forever.
  So the route reads the active Price from Stripe before the claim (`verifyActivePrice`, cached ten
  minutes like the account check) and refuses unless amount, currency, type, product and active flag
  match; and a Session that is provably the operation's own but disagrees with its recorded price is
  expired (if open) and closed unpaid, never fulfilled.
- A Stripe Price's amount is immutable, so the rotation refuses a new `STRIPE_PRICE_AMOUNT_MINOR`
  without a new `STRIPE_PRICE_ID`.
- One parser path (`readAccessProductMappings`) binds the active and retired prices for every route,
  logs a specific reason (entry position and field, never a value) and allows 64 entries.
- The secret rotation refuses to replace `STRIPE_PRICE_ID` unless the outgoing price (matched by its
  digest) is in the staged retired list, and the retired list may only grow (the current value's digest
  must match a whole-entry prefix of the new one).

## The migration trap

The released code parses ledger rows with an exact key list (`receipt()` in
`purchase-operation-store.ts`). A new column on `production_purchase_operations` would have changed
`to_jsonb(row)` and broken every checkout between the migration and the function deploy, because the
route gate applies migrations first. The price lives in a side table read only by new RPCs, and the
rehearsal asserts the released RPCs still return exactly their old keys.

## Verification

- Deno: an operation opened at the old price completes through the composed runtime after a switch
  (`production-checkout-runtime.test.ts`), an unknown price is refused, a retired-price buyer keeps the
  right (`revenuecat-access.test.ts`), the fingerprint is unchanged by a switch, and refusal reasons are
  logged without values.
- SQL: `supabase/tests/production_checkout_prices_test.ts` and the 0030 verification passed on a local
  disposable database (concurrent claims record one price; legacy fingerprints resume; released RPC
  replies keep their keys); CI reruns it in the production checkout ledger rehearsal.
- `node --test` for `purchase-operations` and `customer-protection`.
- Review fixes (pre-claim Price read, mismatch closure, adoption): Deno handler tests cover a wrong
  amount refusing before the claim, a mismatched Session closing unpaid, and a refund and a new checkout
  for pre-0030 customers after a switch; the SQL additions are pinned in the 0030 verification and
  exercised in the rehearsal test (CI only).

## Related

- `docs/release/purchase-routes-and-secrets.md` (Changing the live web price)
- `docs/solutions/logic-errors/provider-sku-and-entitlement-identifiers-can-differ.md`
- `docs/solutions/conventions/verify-checkout-changes-without-production-writes.md`
