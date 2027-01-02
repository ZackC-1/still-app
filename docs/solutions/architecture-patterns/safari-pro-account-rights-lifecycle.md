---
title: Carry a signed-in account's Still Pro rights into Safari, and take them away again
category: architecture-patterns
track: feature
problem_type: authentication_error
module: StillKit
applies_when: Changing how the Apple app or the Safari extension reads, keeps or removes account-held Still Pro rights (web purchases, linked Apple purchases) in paid builds
date: 2026-10-10
status: active
tags:
  - entitlement
  - apple
  - safari
  - signed-proof
  - paid-tier
---

## Problem

Owner decision (10 Oct 2026), "one purchase everywhere": a Still Pro purchase made on the web must
unlock the Mac and iPhone apps and their Safari extensions for the same signed-in account. The app
already fetched, verified and stored the account's server-signed proofs (`reconcileAccountAccess`
→ `NativeAccountAccessRuntime` → `installAccountAccess`) and its own Pro screen read them. The
Safari extension, which applies the extras, did not, and once it could, nothing took the rights
away again for an ended account.

## What went wrong

- **Wrong reply lane.** `SafariWebExtensionHandler` answers `getBenefitAccess` under `entitlement`;
  the Safari background read `settings`. Paid builds never got a snapshot, Apple purchases included.
  Fixed through a folded `if (PAID_TIER_ENABLED)` branch (`lib/native-benefits.ts`).
- **No account in the read.** The read-only bridge resolved benefits with an empty context, so an
  account-held proof never matched its holder. `EntitlementBridge.safariExtension` now reads under
  the account and session the app itself verified with hosted Auth and committed to the record.
- **Ended accounts kept Pro.** A failed Auth check left the binding and proofs, so Safari stayed
  Pro for up to the 30-day proof window after a deletion or revoked session.
- **"Verify Still Pro" forever.** With no StoreKit evidence of its own, Safari could never say
  "locked", so non-buyers never reached See Pro.

## Rules that now hold

**Removing account rights.** Native asks hosted Auth for a three-way answer
(`NativeAccessSessionCheck`). Only `user_not_found`, `session_not_found` or `user_banned` on a
401/403/404, read from either the default (`error_code`) or the 2024-01-01 (`code` string) error
format, is a refusal. The router clears account rights (`clearAccessAccount`) only when the
refused token's own subject is the account still bound, with unchanged lineage. Offline, timeouts,
5xx and an expired token (`bad_jwt`) keep everything.

The web view reads the SDK bearer before verifying it, because supabase-js discards a revoked
session and announces sign-out (advancing the account epoch) before `getUser` rejects. That
held-token hand-off to native is deliberately not gated by the epoch; native's subject check is
the scope. If the SDK holds no session at all, the app ends its session the ordinary way, which
publishes signed-out to native.

Accepted trade-off: the SDK can also drop a session after some refresh failures once the token has
expired (a 429 or an unparseable 4xx). Still treats that as signed out. It only ever removes
access, and signing in again restores it.

Refunds need no extra path: the server keeps revocations and returns all of them on every
successful reconcile, and `installAccountAccess` removes any known right they name.

**Locked versus verification required (display only).** The app records its conclusive StoreKit
answer and each reconcile's answer (`OwnershipEvidence`, paid mode only, explicit members so a
rewrite replaces the stored value). Safari shows Pro rows "locked" only when:

- the Apple answer was "no purchase" within seven days (`ownershipAbsenceWindowMilliseconds`,
  no clock rollback), and
- the account the app displays matches the record: no account on both sides, or the same account
  with a fresh "none" answer for the current session generation.

Between sign-in and the first successful check, after a refusal while the app still shows the
account, or with an unreadable display status, the answer is "verification required".

Accepted, display only: a seven-day-old "no purchase" can still show Locked after a purchase on
another device until the app checks again, and a fresh device's StoreKit `.noPurchases` counts as
an Apple "none". Neither grants anything; See Pro opens the app, which checks again.

**"Signed out" includes the stored JSON null (ISS-0030).** `AccountSyncStatusStore.clear()` writes
a JSON `null`, and the app publishes that null on sign-out and on every launch without an account
(`AppleSession.resumeAccount`). `displayedAccount()` first treated any stored bytes it could not
decode as `.unreadable`, so a signed-out or never-signed-in Mac or iPhone showed every Safari Still
Pro row as "verification required" (greyed switches, no See Pro) while the app itself showed Get
Still Pro. It now reads a stored null as `.signedOut`; other undecodable bytes stay `.unreadable`.
The earlier `SafariAccessLaneTests` injected `.signedOut` directly and so never exercised the
store's real bytes. The end-to-end cases now drive the real `AccountSyncStatusStore` in the order
the router writes it. Lesson: when a test injects a value that production derives from storage,
add at least one test that writes the storage the way production does.

**Freshness and later purchases.** The app records a conclusive StoreKit answer whenever its
Settings screen reads benefits: at launch, about once a minute while it is open
(`refreshAfterMs`), and after a purchase or restore. Safari
treats an Apple "no purchase" as conclusive for seven days. After that, with no newer app
answer, it shows "verification required" again. Safari cannot ask StoreKit itself, so it never
reaches "locked" without an app answer. A purchase in the app installs the local Apple right and
records `purchaseHistory`. Safari's next native read shows the rows as purchased: the background
keeps a snapshot for at most 60 seconds (`refreshAfterMs`). A purchase made on another device
under the same Apple ID reaches this Safari only after this device's app checks again.

**A web buyer signing in sees Locked briefly (display only).** Someone who bought on the web and
then signs in to the Mac or iPhone app was signed out until that moment. If the app had a fresh
Apple "none", their Safari rows were Locked. Signing in goes in this order:

1. The router's `setAccountSyncStatus` validates the complete status.
2. On an account change it clears the previous binding before publishing the new account status.
3. The app's first account check binds the session and installs the web purchase.

A failed clear leaves the previous status in place so the same request can retry. Publishing the new
account first made a retry look like a same-account refresh and left the old session bound.
A same-account status refresh, including a change in network availability, keeps the offline proof.

A fresh Safari read between steps 1 and 3 says "verification required", because the displayed
account does not match the record yet. But the Safari background can keep its signed-out
snapshot for up to 60 seconds (`refreshAfterMs`). So the popup can keep showing Locked for up to
60 seconds, plus the time the account check takes. After that, it shows purchased.

Nothing is granted, removed or stored differently during this window. Locked and "verification
required" never turn an extra on, and they never touch saved choices. The purchase applies on the
first Safari read after the account check installs it. Shortening the window would mean dropping
the snapshot whenever the account status changes. That costs extra native reads, for a brief
display state only.

## Verification

- `SafariAccessLaneTests` (including the end-to-end ISS-0030 cases over the real account-status
  store), `AccountSyncStatusTests`, `native-account-status-router.test.ts` (compiles the real
  `setAccountSyncStatus` and `signOut` router arms with StillKit and checks Safari locks), `NativeAccountAccessTests` (StillKit `swift test`),
  `ext-safari/lib/__tests__/native-benefits.test.ts` (the native snapshot reaches the popup cache), and
  `native-account-router.test.ts`, which compiles and runs the real router arm.
- `apple-purchase-authority.test.ts` covers the production SDK order (sign-out before rejection).
- Shipped 2.x bundles stay byte-identical: see
  [add paid-only code without changing shipped bundles](../conventions/add-paid-only-code-without-changing-shipped-bundles.md).
