# Purchase flow board and the two purchase waits, December 8, 2026

Status: active. Covers issues #613, #611 and #612, then the 3.1.0 release that carries them.

## Goal

Ship the owner-approved Still Pro purchase screens (#613) and shorten the two waits after
Get Still Pro: before Apple's payment sheet (#611) and before the card payment page (#612). Then
prepare 3.1.0 packages for all four storefronts. The owner uploads; nothing here submits to a store.

## Order and branches

Each issue has its own branch, worktree and pull request, all cut from the same `origin/main`.

1. `feat/613-purchase-flow-board` lands first. #611 and #612 change timing behind the buttons it
   restyles, so they rebase onto it before their own merge.
2. `perf/611-apple-purchase-wait` and `perf/612-checkout-wait` are built in parallel with #613 and
   merged after it, one at a time (main requires an up-to-date branch).
3. A release branch bumps the version and the production sales list together, after all three merge.

Each pull request gets the full gates, a separate reviewer agent, and every finding fixed before merge.

## #613: purchase flow board (layout, wording and flow)

Build exactly what the issue specifies, section by section, one commit per section. Anything the
issue does not name stays as it is. The issue's own tables are the acceptance values; this plan does
not restate them.

| Unit | Section | Main files |
|---|---|---|
| U1 | A: Apple Still Pro screen (no intro, two-line button, logo + "{Site} Blocking" headings) | `PurchaseView.svelte`, `StaticProControlList.svelte`, `components.css` |
| U2 | B: shared sign-in panel (heading, no purchase note, one code prompt line, no "Use a different email", tighter links, equal step heights) | `SignInSheet.svelte`, `strings.ts`, `apple-pro-host.ts` |
| U3 | C: browser purchase sign-in shows the notice on the email step, no separate step | `SignInSheet.svelte`, `controller.svelte.ts`, `email-consent.ts`, release notes for reviewers |
| U4 | D: browser price step in the same panel after sign-in | `InformationalProSettings.svelte`, `browser-pro.ts`, `still-pro-price.ts`, panel component, `controller.svelte.ts` |
| U5 | E + I: Settings sync card (status on the heading row, tag on the address row) and "Syncing" | `SyncCard.svelte`, `SyncSummary.svelte`, `StillProTag.svelte`, `strings.ts` |
| U6 | F: links box (Sign out and Delete account row, no plain support address) | `AppleSettings.svelte`, `ExtensionSettings.svelte`, `components.css` |
| U7 | G: popup sync box matches the Settings card | `DesktopPopup.svelte`, `MobilePopup.svelte` |
| U8 | H: no Restore purchase beside Get Still Pro on the Apple Settings card | `NativeProOfferCard.svelte` |
| U9 | Verify-only items, docs, visual gallery, screenshots | tests, `docs/PRODUCT.md`, release docs |

Key constraints carried from the issue:

- Free blocking and sync never gain a purchase or sign-in requirement.
- No price in shared code. The Apple screen shows the App Store's price string it already receives.
  The browser price step gets its amount from a new formatter beside `formatOneTimePrice` in
  `packages/ext-chromium/lib/still-pro-price.ts`, passed in from the browser host. A test proves no
  web price string reaches an Apple-target bundle.
- Where the price step lives: a new controller stage ("price") keeps the sign-in panel open only
  when a purchase sign-in started on the Chrome or Firefox Settings page completes. Today the panel
  renders only while signed out (`App.svelte`) and closes on a verified code (`controller.svelte.ts`),
  and the buy flow lives in `InformationalProSettings.svelte`. That component hands the controller the
  button state (derived from the same values `buy()` checks), an `onBuy` that calls `flow.buy()`, and
  the formatted price. The App condition widens for that stage only, so popups and first run never
  show it. Closing the price step uses its own path that does not send `sign_in_abandoned`.
- The price step's Get Still Pro calls the existing `flow.buy()` synchronously inside the click, so
  Firefox's permission prompt and the checkout tab still come from a user action. All guards in
  `browser-pro.ts` stay. Cancelling the price step does not report an abandoned sign-in.
- Firefox still asks its own data permission synchronously inside the click on Send code; nothing is
  sent before that click. Sync and restore sign-ins keep today's separate notice step.
- No new analytics event, property or value.

Verification: update the tests that pin the old wording and layout on purpose (the issue lists
them), add the tests the issue asks for (every row of the price-step state table, equal step heights,
links-box Tab order, sync status placement, restore hidden only in the ready branch, price formatter
and Apple-bundle exclusion), keep the paid-on and paid-off variants green, add the new screens to the
visual gallery, and attach light and dark screenshots beside the board frames.

## #611: wait before Apple's payment sheet

Files: `apps/apple/Still/Shared (App)/Purchases/PurchaseManager.swift` and its callers in the app host.

1. Measure first: add per-step durations to the existing privacy-safe purchase log (durations and
   step names only, no identifiers).
2. Do the repeated work once: `purchasePro` passes its receipt read, identity check and offer into
   `purchaseStillPro`, removing the repeated receipt read, identity check and package load.
3. Run independent reads together (receipt, offer, latest transaction) and wait for all of them.
4. Start early: when the Still Pro screen opens, warm the identity check and the "already has Still
   Pro" read. A warmed result older than a short fixed time is read again at the tap.
5. Show progress at once: the button enters its waiting state on the tap and stays there until
   Apple's sheet is up.

The reuse and freshness rules move into StillKit as pure functions (like `PurchaseDecision` and
`NativeSalesPurchaseBoundary`) so they get real unit tests; `PurchaseManager` lives in the app target
and has none. Tests that pin `purchasePro` source text (`PurchaseConfirmationWiringTests.swift`) are
updated on purpose, never loosened. The warm-up only reads (`isAnonymous`, `customerInfo`), never
repairs the identity (only a deliberate purchase may log out a non-anonymous identity), is cleared on
`configure`, `logIn` and `reset`, and starts from the existing `proOffering` bridge message.

Must not change: the server sales check stays fresh and last before the purchase starts; a changed
offer still stops the purchase; an owner of Still Pro is never sent to Apple's sheet; a stale or
changed store identity still refuses; a second tap joins the purchase in progress.

Measurement: the agent may not install on the owner's iPhone, replace the Mac app, or write to the
production purchase account (running the app against it creates a customer record; finishing a
StoreKit test purchase would send a test receipt). The QA route admits only an old Apple version and
adds extra checks, so it does not represent production. Before and after numbers therefore come from
a timing harness that runs the old sequential step graph and the new one with the same per-step
latencies: the server sales check measured live from its public endpoint, the store reads at
documented typical values. The numbers are labelled as modelled. Real-device timing comes from the new
timing log on the owner's device checklist.

## #612: wait before the card payment page

Server (`supabase/functions/_shared/managed-checkout-handler.ts`, `managed-checkout.ts`,
`managed-checkout-processor.ts`):

1. Measure first: per-step durations for `create-web-checkout` in the function log (durations and
   step names only).
2. Ask the payment provider for the line items in the create call and validate from that response,
   removing the two read-backs.
3. Remember a successful provider account check for the life of the function instance or a short
   fixed time.
4. Fewer account confirmations, for new checkouts only (owner approved 8 Dec 2026, separate security
   review before merge). Kept: the confirmation at the start of the handler, the one immediately before
   the payment session is created, and the one after the session is created and before its address is
   returned (with its `isCurrent` check). Checks between them reuse a confirmation made earlier in the
   same request. The completion path (`complete-web-checkout`) is unchanged.

Extension: when the Still Pro card is shown in Chrome, run the sales check and send the checkout
function an unsigned OPTIONS request so a signed-in warm-up never counts toward the per-minute
checkout limit. Firefox gets no warm-up request: its data guard refuses any request to the checkout
routes before the purchase permission is granted, and going around it would change the consent model.
The click-time check stays.

Must not change: the database sales admission stays; an owner of Still Pro is refused before a new
handoff; sign-out or account change mid-request stops the checkout before a session is created; one
open checkout per account; the returned session is verified as Still's own product and price.

Measurement: the QA sandbox shares the production database project, so creating test checkouts there
would write production rows; it is not used. Before and after numbers come from a local run of main's
handler and the new handler with a stubbed provider and auth endpoint whose latencies are calibrated
from measured, write-free round trips (the public auth health endpoint and an unauthenticated provider
request), plus exact counts of auth confirmations, provider calls and database calls. After merge,
the new per-step server log shows real timings. No live checkout, no payment. Then deploy to production through the protected
`purchase-functions` operation: plan-only, read the plan, then apply. It refuses while any migration
is unapplied, and a change to the shared checkout code also redeploys `complete-web-checkout` and the
payment webhook. The server half does not depend on 3.1.0; only the Chrome warm-up ships with it.

## Release 3.1.0

After all three merge:

1. One pull request sets `extension` and `apple` to `3.1.0` (not `3.1`, so the version the app sends
   matches the list) and `appleBuild` to 17, and adds 3.1.0 for
   all four surfaces to `PRODUCTION_SALES_BUILDS` and both `production-sales-policy` SQL templates
   (pinned hashes updated, earlier versions kept). `pnpm test:release` proves they agree.
2. Apply the sales list to production through the protected workflow (`production-sales-policy`,
   `policy_mode` on, expected revision = current), plan-only first, then apply.
3. Require `node scripts/release/sales-admission.mjs live` to pass.
4. From a clean worktree at the merged main commit: iPhone/iPad and Mac signed App Store exports,
   Chrome store zip, Firefox store zip and source zip.
5. Inspect each package: version and build, production settings, purchase key present, no test or
   review values, Firefox Android still held back.
6. Copy packages and a package card to the owner's private release folder.

## Verification for every pull request

`pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, Playwright fixtures in both lanes
(unconfigured, and configured with `STILL_TEST_SYNC_CONFIGURED=true`), `pnpm test:firefox`, plus the
StillKit and Xcode checks for Swift changes and the Deno checks and rehearsals for function changes.

## Not verified by agents

Real purchases, the Safari hand-off tap, Apple's sheet on a device, Firefox prompts on a clean
profile, and real-device timing. These go on the owner's checklist.
