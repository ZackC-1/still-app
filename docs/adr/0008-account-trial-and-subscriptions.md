# ADR 0008. Still Pro trials belong to accounts and subscriptions have an end date

Accepted on 22 December 2026 for the trial and plans release. Amends
[ADR 0003](0003-entitlement-authority-receipt-and-server.md) and
[ADR 0005](0005-apple-still-pro-purchase-starts-with-sign-in.md).

## Context

App Review rejected macOS 1.0 (3) under guideline 5.1.1(v) when Still required an email account
for a purchase that worked on the device. That history governs both purchase and Restore. The
new trial needs an account because a single start date, eligibility decision and end date must
follow the person between browsers and Apple devices. It takes no payment and never converts
automatically.

## Decision

Free blocking works signed out. Free sync requires only sign-in. All Pro terms grant the same
extras. Keep every historical product and its mapping. Store each right independently, with
a term of lifetime, subscription or trial. Lifetime has no end date. A later grant, cancellation
or expiry cannot overwrite or shorten a lifetime right. Resolve active rights in that order.

### Trial

The authenticated server checks the current account, permitted build, sales policy and trial
switch. Atomically grant 30 days from server time at most once per account. A prior trial, paid
right or linked Apple purchase rules out a new trial. Concurrent starts cannot create a second
grant. Disabling starts preserves running trials. Sign-out removes account access from that
surface. Buying during a trial ends the trial without a gap and leaves it used.

Show the ending reminder from day 27. Dismissal lasts on that device for the rest of the trial.
After expiry, preserve saved choices and disable extras only if no other right covers them.
Safari checks the signed expiry offline and can show the ended state.

### Purchases and renewals

Apple offers sign-in first but always permits buying without an account and restoring on the
device. For subscriptions, use the verified StoreKit transaction from
`Transaction.latest(for:)` and its signed expiration date. Check revocation and upgrade state.
The server uses App Store subscription status, grouping renewals by environment, bundle,
subscription group and original transaction. Use a separate RevenueCat entitlement so old
clients cannot confuse a subscription with lifetime. Link ownership deliberately.

Web checkout requires sign-in. Reject subscriptions for known lifetime owners and prevent a
second active subscription across stores. Changes within a store use its billing controls.
On a lifetime upgrade, stop Stripe renewal and preserve the paid period. For Apple, keep a
Manage Subscription reminder until renewal stops. Account deletion cancels Stripe billing
immediately, directs Apple subscribers to their store, deletes the trial and detaches payment
history. Retry failed Stripe cancellations without retaining the account in the retry record.

Provider notifications prompt verification. Read canonical provider state before granting
access. A temporary outage cannot erase an independent active right. Keep aggregate billing
events separate from identity and deduplicate deliveries.

### Compatibility and rollout

Keep the original lifetime response byte-for-byte for schema 1. Only clients requesting schema
2 receive terms, offer facts and dated proofs. Trial proofs expire no later than the trial end.
Cap cancelled and billing-retry subscription proofs at the paid-through date. A renewing
subscription can use the existing 30-day verification window across a renewal. A refreshed
provider decision can remove a revoked right earlier. This bounds offline staleness.

Deploy the server with trial starts disabled. Rehearse migrations against old clients and
compare existing rights before and after. Verify store prices, sales admission, sandbox
payments and restoration on identified candidates. Require the owner's no-charge test and
publishing approval before submission. Release the shared offer screens with store-sourced
prices, free setup, no rating prompt and analytics subject to [ADR 0004](0004-first-party-usage-analytics.md).
Preserve the existing 2.x background and session behavior.

## App Review note

> Still blocks short-form video without an account. Buying Still Pro and restoring an Apple
> purchase do not require sign-in. Choose Buy without an account to purchase directly.
> The optional free trial uses a Still account so the same 30 days are available on each
> supported device. It ends automatically without a charge. Free blocking continues.

Only if App Review rejects the account trial, enable the Apple fallback after sign-in. Verify
the free Still Pro 30-day Trial transaction once and start the same account trial. Exclude
that product from lifetime, device ownership, Restore and RevenueCat Pro grants. Never reuse
a trial transaction on another account.

## Consequences

A signed-out Apple owner can have Pro while another browser needs sign-in. Paid access can
outlast one provider's outage. Tests must check the source and term as well as visible access,
since an active trial can hide a failed paid grant. The
[build plan](../plans/2026-12-22-1432-feat-still-pro-offer-build-plan.md) defines the release
checks and the [original decision record](../plans/2026-12-21-002-feat-still-pro-trial-and-plans-plan.md)
records the review alternatives.
