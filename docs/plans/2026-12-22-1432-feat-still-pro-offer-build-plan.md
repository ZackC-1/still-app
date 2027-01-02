---
title: "Still Pro trial and plans: full build - Plan"
type: feat
date: 2026-12-22
origin: docs/plans/2026-12-21-002-feat-still-pro-trial-and-plans-plan.md
artifact_contract: ce-unified-plan/v1
product_contract_source: legacy-requirements
execution: code
status: in_progress
---

# Still Pro trial and plans: full build - Plan

## Build verification

The first production checkout repair passed the [post-deploy access check](https://github.com/ZackC-1/still-app/actions/runs/51221073654). The [database rehearsal](https://github.com/ZackC-1/still-app/actions/runs/51224269249) ran migrations 0031 and 0032 on a disposable database. It covered the one-trial rule, existing lifetime grants, concurrent purchases, account deletion, and the restricted reporting views. The [protected deployment](https://github.com/ZackC-1/still-app/actions/runs/51242544948) reached migration 0033. Both restricted logins passed verification. Scheduled reporting and cancellation retries remain off.

Local server checks on 22 December covered 779 passing Deno tests with one skipped, 453 release tests, lint and type checking. A slow Stripe cancellation reproduced the delay before the fix. The regression test now confirms one retry after the purchase commits, independent of the webhook response. The client analytics suite passed 512 tests on the separate client branch. The reporting and cancellation watch jobs ship with PR2 after the reporting role is available. The daily totals include every eligible production trial. Event-level funnels require sharing consent and exclude test accounts.

On 23 December the [QA catalog run](https://github.com/ZackC-1/still-app/actions/runs/51348581130) added the monthly and yearly Stripe test products to RevenueCat. An independent read matched all three prices and the original lifetime product. The [QA webhook checklist](../release/shared-hosted-sandbox-qa.md#check-how-stripe-reports-subscription-changes) now covers ten events. The sandbox endpoint rejected an unsigned request and five authenticated QA routes rejected signed-out requests. Verify signed delivery, account ownership and billing outcomes with a test buyer. Live subscription and invoice notifications still need configuration before release.

The [private browser admission](https://github.com/ZackC-1/still-app/actions/runs/51354377387) appended three 3.1.2.1528 entries to sandbox revision 22 on 23 December. The live policy stayed at revision 5 with identical content. The signed-out Chrome preview reached sign-in without requesting payment. The Stripe test portal used the saved default with cancellation at period end. An authenticated visit and signed delivery still require a test buyer. The [account check](https://github.com/ZackC-1/still-app/actions/runs/51355729577) and [purchase check](https://github.com/ZackC-1/still-app/actions/runs/51355734516) returned SQLSTATE XX000 before reporting results. Neither run established account eligibility. The separate QA reader’s 60-day credential had expired. Renewing it restored encrypted reports with the same read-only grants. [The diagnostic procedure](../solutions/integration-issues/verify-the-qa-reader-before-interpreting-trial-history.md) distinguishes an unpaid checkout from prior access. The [rights check](https://github.com/ZackC-1/still-app/actions/runs/51373569217), [Apple link check](https://github.com/ZackC-1/still-app/actions/runs/51373886665) and [revocation and transfer check](https://github.com/ZackC-1/still-app/actions/runs/51373792224) identified one eligible trial account among six. No trial was started. The whole-registry and empty-account assertions still fail on a previously deleted test identity and a closed unpaid checkout respectively. Keep both checks strict.

After build 1528, the shared analytics classifier began reading the resolved access term on each client. Core analytics passed 545 checks, Safari passed 43 and the mounted browser Settings suite passed 55. With paid features disabled, all three extension workers matched main 24f49c1c byte for byte. All 19 Safari extension files matched the reference containing the five approved changes. The strict comparison still reported differences in the Chrome and Firefox pages and the Apple web view. The Apple router regression reproduced an account switch that could retain the previous binding after a failed write and passed after the ordering fix. The focused Swift run passed 188 tests including five temporary offline checks. New client changes require a fresh candidate before final review.

A disposable Chrome profile reproduced an incorrect “Purchased” label on reopening Settings when some controls still awaited verification. The patched card shows the verified term without payment actions in that state. Two browser tests using an existing signed sandbox fixture passed on the combined branch. The first verified one grant, no checkout, the same end date and an enabled Comments switch on reopen. The second rejected a valid trial for a different account. The historical fixture sets the page clock for date labels. The worker still verifies the grant and its expiry. These checks cover client behavior only.

The [sandbox roster preview](https://github.com/ZackC-1/still-app/actions/runs/51375541006) and [protected update](https://github.com/ZackC-1/still-app/actions/runs/51376014338) preserved seven testers and added ten confirmed test accounts. A second read confirmed all 17 were enabled. The ten new accounts had no previous sign-in. The sandbox trial switch was on, the backup trial was off and production trial issuance remained off.

The private candidate at `824ac831` includes the trial display and Apple account-switch fixes. All six build manifests matched the same source, sandbox routing, test analytics and purchase settings. The private package passed 121 checksum comparisons. Chrome and Firefox displayed the three sandbox prices with replayed responses. An offline Chrome test on the packaged build verified a single authenticated sandbox trial request after code verification, continued free access after refusal and no checkout on reopen. This used synthetic authentication. Real sign-in, sandbox purchases, restoration and the owner’s device checks remain open.

An isolated PostgreSQL 17 run covered deletion, export authorization, rollback, retained payment records, Apple access and stale cancellation confirmations. The offline checks passed 290 Deno tests, six relay tests and 414 Apple UI tests. Hosted retry scheduling and real provider recovery still require verification.

A focused set of 207 offer, expiry and access checks passed separately in Los Angeles, London and Kiritimati time zones. The signed-out Chrome package also reached the hosted sandbox prices with no authentication or billing requests.

After packaging 1529, the Apple web view [isolated plan methods](../solutions/conventions/add-paid-only-code-without-changing-shipped-bundles.md#native-bridge-methods-and-saved-sign-in-purposes). The strict comparison passed against 24f49c1c with the five approved changes. Omitting just the saved trial purpose from the reference changed eight bytes in the JavaScript and embedded HTML and reproduced the stale sign-in defect. Core and WebView type checks, lint, 268 focused core tests and 36 host tests passed on the integrated source. This change needs a new build for final device review.

The [protected browser plan](https://github.com/ZackC-1/still-app/actions/runs/51380663472) and [sandbox admission](https://github.com/ZackC-1/still-app/actions/runs/51381141052) added exactly three browser entries for 3.1.2.1529. A public policy read matched the reviewed revision 23 and all 25 previous entries. The live policy stayed byte-identical at revision 5. The admitted Chrome extension opened sign-in and displayed all three prices without initiating authentication or billing. The owner can use this preview for a fresh trial. It predates the fixes below.

Browser and Apple clients now stop offering retries after an authoritative trial refusal and clear old retry state when accounts change. The browser fixture uses the sandbox reporting flag with a valid signed grant. It verified one grant on reopen and rejected another account’s proof. The Apple audit covered 3,888 synthetic purchase and restore combinations plus 180 pricing comparisons. It caught a serialized lifetime price ordering regression, now covered by a test. On the source committed as `ce2e9943`, lint, type checks, all package builds and 8,522 workspace tests passed, with 61 skipped. The initial Mac compiler-cache error went away when the rerun could write the cache.

The plan picker now wraps long localized prices at large text sizes. An isolated 330-case WebKit and Chromium layout comparison at phone and tablet widths found four split-word failures before the change and none after. Standard-size snapshots at 375 and 768 pixels matched. Both feature profiles passed 469 focused tests each after correcting the assertions on the optional sync label and the locked control. The full disabled browser byte comparison remains open.

The post-1529 browser fixture suite passed 409 cases with 49 skipped. The separate modern sign-in run passed 43 with 10 skipped. With paid features enabled, 96 browser cases passed with one skipped, followed by six passing layout checks. The sign-in regression now checks both flag states, including rejection of stale trial entry when a user downgrades. A simulated settings outage recovered after 7.4 seconds. Both disabled workers still match the baseline. The desktop UI comparison remains open.

Offline signed Apple renewals and restores passed the Deno verifier. A disposable PostgreSQL replay rejected a different account, retained access after cancellation, expired a retry without grace and accepted a newer grace period. A repeated restore produced no duplicate renewal. Device Restore and Apple sandbox delivery remain open. The simulator requires 8 GB free and the host reported 3.5 GiB.

The offline analytics rehearsal recorded one start across concurrent taps and a restart, one refusal for an already used trial and no client events with usage sharing off. A synthetic repeat purchase counted once. Conversion included a purchase one millisecond before the 30-day deadline and excluded one at the deadline. Replaying the aggregate import held the same 120 daily rows and 40 cohorts. The rehearsal used local query equivalents and synthetic identities. Hosted ingestion and identity matching require separate verification.

The [QA reader change](https://github.com/ZackC-1/still-app/pull/677) merged after the restricted report rehearsal. Fourteen synthetic account reports verified that purchases on ten additional sandbox accounts left the seven labeled account reports unchanged. The existing membership view counts all 17. Testing individual activity for the additional ten requires the app.

The browser [account guard](../solutions/conventions/add-paid-only-code-without-changing-shipped-bundles.md#account-checks-in-shared-browser-chunks) preserved all 112 enabled browser files and all 62 checked Apple files. Both disabled browser builds now match 30 of 41 files, including worker, session and proof code. Eight JavaScript chunks and three HTML files still differ in each browser. Workspace type checking, focused lint and 469 entitlement tests passed.

The [cancellation retry update](https://github.com/ZackC-1/still-app/pull/676) passed all 39 checks. The [rehearsal](https://github.com/ZackC-1/still-app/actions/runs/51387551555) and [protected deployment](https://github.com/ZackC-1/still-app/actions/runs/51388061812) had identical plan digests. Only migration 0034 ran. The reviewed migration, invariant and verification hashes matched, and the closing record confirmed successful readback. Scheduling remains off. The integrated deployment suite passed 312 cases with five skipped.

The [disabled browser transform](../solutions/conventions/add-paid-only-code-without-changing-shipped-bundles.md#svelte-branches-that-leave-template-anchors) resolved the remaining UI differences. The unchanged checker matched all 82 disabled browser files against the five approved exceptions, all 112 enabled files against the pre-transform client and all 62 Apple web files across both profiles. The combined browser suite passed 1,325 tests and the core UI suite passed 2,266. Three additional malformed-marker cases failed before validation was tightened, then all 14 transform tests passed. All nine annotated source files produced the same compiler input after that validation change. A fresh disabled browser comparison at `cf28b52e` confirmed all 82 files again.

An Apple Settings restore of an account-only web purchase could still show success after sign-out. The entitlement correctly locked. Two regression tests failed before the change. Clearing settled success only on definitive loss of ownership preserved pending verification and independent device rights. The 303 host and mounted checks passed, and all 23 disabled Apple web files matched the reference again. The first-run analytics suite passed six checks in each profile. The integrated package run passed 8,543 tests with 61 skipped, and the workspace build passed. The two final changes were checked separately with the affected suites. Signed delivery, real sandbox purchases and device Restore remain unverified.

The simulator [App Group fix](../solutions/conventions/qa-apple-packages-use-device-limited-development-signing.md#local-simulator-signing-for-settings) corrected an unavailable Settings screen after onboarding. Three unsigned captures failed the strengthened check. The ad hoc Debug builds passed nine iPhone SE captures and eight iPad captures, including first launch, setup, relaunch, dark mode and large text. The app retained the completed state on both devices with no launch overrides. The offline simulator did not verify Safari activation or payments. All 590 StillKit tests passed with macOS file coordination available. The Release guard refused the unconfigured web bundles. A matching synthetic modern sync build passed the same guard and the QA hook check with 16 Debug markers and zero Release markers.

A [trial sign-in race](../solutions/logic-errors/keep-a-deliberate-request-across-transient-access-rechecks.md#trial-verification-can-finish-before-the-account-effect-runs) left the start button visible after Apple had accepted the grant. The host now retains only the attempt belonging to the verified session and checks the current account before consuming a reply. The direct and resumed paths, a new login and a late refusal are regression-tested. All 307 Apple host tests and 15 configured WebKit cases passed using synthetic accounts. Six Chrome trial checks passed, including one where a pre-grant refresh returned late.

The unconfigured browser run passed 409 of 458 cases with 49 profile skips. Reproducible packaging passed on rerun with the correct offline package store, bringing release coverage to 454 passing tests across the two runs. An additional 115 checks passed, including 21 QA catalog cases. These results cover local code and fixtures. Hosted grants, checkout, provider delivery, physical devices and the owner's review remain open.

Of the 49 browser profile skips, 17 passed on separate runs and 29 matched previous passes with identical package hashes and unchanged tests. Three paid-disabled 900 × 480 Restore checks also failed on the baseline. They remain open. In the paid Chrome profile a separate failure message ended 0.219 px below the viewport. A one-pixel scroll margin in the paid settings view kept the entire line visible. Success, no purchase and unavailable with retry all passed at the original tolerance. All 128 focused option and transform tests passed. The 82 reference files and 50 additional disabled Chrome files matched exactly. Firefox had a build comparison only. On 23 December the owner approved only the Apple onboarding touch areas and large-text list spacing as additional differences in the Apple web view.

The owner approved larger Apple onboarding touch areas and large-text list spacing on 23 December. Back, I’ve turned it on and Go to Settings now have 44-point touch areas on touch screens. Numbered setup lists scale their indentation with the text. Four WebKit checks, 236 focused tests and nine captures each on iPhone SE and iPad passed, including unseeded launch and relaunch, setup, dark mode and the largest accessibility text size. The standard comparison matched all 23 disabled Apple files and all 194 browser files. The additional modern-sync profile with purchases off preserved all 35 Safari files. Existing Apple host differences in that extra profile predate the spacing changes.

The short-window Restore regression failed on the earlier paid browser build with 99.631% of the message visible and passed after the fix, including focus and a successful retry. Firefox displayed the entire Restore button. Its real permission prompt prevented automated verification of the signed-in retry.

The private 1532 integration at `88df7bca` matches the runtime in client review [#679](https://github.com/ZackC-1/still-app/pull/679). The initial combined web receipt named Apple resources that the subsequent native builds regenerated. Building the browsers separately produced identical files and consistent receipts. All six package checks, 150 web file comparisons and 121 packet checksums passed. Temporary, offline browser profiles verified signed-out use. The [sandbox admission change](https://github.com/ZackC-1/still-app/pull/678) passed 38 checks. The [rehearsal](https://github.com/ZackC-1/still-app/actions/runs/51408607939) matched the existing sandbox policy with exactly three browser additions.

Two CI assertions needed correction. The paid layout test now waits for its first control before counting rows. Ten repeated runs and four adjacent cases passed. The Apple bundle check accepts only one shared transport projection per file and still rejects browser prices and checkout calls. Five intentionally altered bundles failed as expected. Neither change alters the packaged client.

The approved US English group and product localizations are saved as drafts. Readback confirmed both subscription prices, Family Sharing disabled for subscriptions and enabled for the approved lifetime product. Availability and review screenshots remain outstanding for both subscriptions. The sandbox Stripe endpoint covers all ten required events. RevenueCat keeps subscription terms separate from lifetime. Catalog and simulator checks do not prove delivery, signed purchase, device Restore or owner acceptance.

Keep trial issuance disabled for the first server deployment. Confirm each provider and the restricted login before enabling the new offer. The owner tests the candidate without a live payment and approves the publishing packet before store submission.

## Goal Capsule

- **Objective:** On iPhone, iPad, Mac, Safari, Chrome and Firefox, a signed-in person can try every Still Pro extra free for 30 days. They can then keep Still Pro monthly, yearly or for life. Free blocking never changes, past buyers keep lifetime access, and the owner can see every offer view, click, trial and purchase step, plus daily totals for renewals, cancellations, expiries and refunds.
- **Means:** account rights with a term and an end date, read as one union and signed in a new token grammar that only new clients request (KTD1, KTD2, KTD3). One shared Still Pro UI on every surface, built from the approved canvas (KTD9, KTD10).
- **Authority:** the Product Contract R-IDs win on behaviour; KTDs win on mechanism; units add file-level detail only. The owner decisions in the origin plan and ADRs 0003, 0004 and 0005 (as amended by U1) bind every unit. Where a unit and an R disagree, the R wins.
- **Execution profile:** three PRs, in order (see Implementation Units). PR1 is the server and store tooling. PR2 is every client. PR3 is release preparation. Rebase on `origin/main` first; this branch is 31 commits behind and both branches the origin plan waited for (#659, #660) are merged.
- **Stop conditions:**
  - Any change would alter, shorten or hide a past buyer's lifetime right. Stop and fix.
  - U0 finds a missing ability. Report every gap in one message and wait until the owner fixes them; write no code before that.
  - A store rejects a build for any reason other than the account trial. Report it with a proposed fix and wait.
  - Anything would change the publishing packet after the owner approved it (U23). Send the change and wait.
- **Who finishes:** an implementing session runs `ce-work` on this plan and finishes the whole job, from merge through release to every store, under the owner's standing approvals (Owner Approvals). The owner is asked only at U0 (missing abilities), at U23 (the publishing packet) and on a stop condition.

---

## Product Contract

### Summary

Still Pro gains a free 30-day trial and two subscriptions beside the existing $9.99 lifetime purchase. The trial needs an account on every surface and follows that account to every device. The approved canvas screens replace today's Still Pro screens on every surface, and the Apple apps switch to the newer web setup. New tracking records each offer view, click, trial and purchase step per person, and lifecycle totals per day.

### Problem Frame

Still Pro sells one $9.99 lifetime product, and sales are near zero. The owner approved a trial and plans to let people try the Pro extras first, with lifetime kept as the clear choice. The server and every shipped client understand only one-time lifetime purchases, so a subscription sold today would charge and grant nothing (origin plan, "What the server assumes today"). Research on 22 Dec found more gaps: no union of rights exists, webhooks carry no authority, the sales policy cannot tell client versions apart, and renewals cannot reach analytics under ADR 0004.

### Key Decisions

- **Free Still stays free.** No account, payment or time limit for short-form blocking. Governs R1.
- **Trial needs an account on every surface, Apple included, and follows the account** (owner, 22 Dec; replaces "Try without an account"). Governs R2, R3, R4.
- **Plan-free trial that ends by itself** (owner, 21 Dec; chosen over a store trial that converts into a subscription). Governs R2, R7.
- **Plans listed monthly, yearly, lifetime; lifetime preselected and marked Best value** (owner, 21 Dec). Governs R5.
- **Past buyers keep lifetime access forever** (owner, 21 Dec). Governs R6, R9.
- **Apple free-trial in-app purchase only as the App Review backup, behind a flag** (owner, 22 Dec; chosen over a 1-month introductory offer). Governs R21.
- **Apple setup uses the web setup that matches the canvas** (owner, 22 Dec; chosen over editing the shipped native setup). Governs R11.
- **Lifecycle tracked as daily totals from payment records** (owner, 22 Dec; chosen over per-person server events and an ADR 0004 change). Governs R16.
- **No rating prompt on any surface** (owner, 22 Dec). Governs R13.
- **No Still Pro card in place of removed Shorts or Reels** (origin plan section 6). Governs Scope Boundaries.
- **Chrome and Firefox sell the same monthly and yearly plans as Apple, through Stripe and RevenueCat** (owner, 22 Dec; chosen over lifetime-only on the web). Governs R5, R8.
- **Apple versions roll out in phases over 7 days** (owner, 22 Dec). Governs R20.
- **If App Review rejects the account trial, the agent turns on the backup and resubmits without asking** (owner, 22 Dec). Governs R21.
- **Experiments start automatically after release, one at a time: E1, then E2** (owner, 22 Dec). Governs R17.
- **A second trial through a deleted and re-created account is an accepted risk** (owner, 22 Dec). Governs R3.
- **One owner review before publishing; everything else runs on standing approvals** (owner, 22 Dec). Governs R18, R20.

### Requirements

**Offer, trial and access**

- R1. Free blocking of YouTube Shorts, Instagram and Facebook Reels and the TikTok website works on every supported surface with no account, no payment and no time limit, whatever the person's Pro state.
- R2. A person can start one free 30-day Still Pro trial with no payment, after signing in or signing up with the email code, on every surface; the trial ends by itself 30 days after the server starts it.
- R3. Each account gets at most one trial; an account that holds or held a trial, a subscription, a lifetime right or a linked Apple purchase cannot start one.
- R4. A running trial, subscription or lifetime right on the account applies on every surface where the person signs in, and leaves a surface when they sign out there.
- R5. The plans are $0.99 a month, $5.99 a year and $9.99 lifetime (US base prices), shown in that order with lifetime preselected and marked Best value; prices come from the store or server, never compiled in.
- R6. Every past buyer of Still Pro or the 1.x paid tier keeps lifetime access to every Pro extra, including later ones; nothing in this work can shorten, expire or hide a lifetime right.
- R7. From day 27 of a trial, one trial-ending card shows with Not now, which hides it on that device for the rest of the trial while the one-line status stays; on day 31, without a plan, only the Pro extras switch off, the person's Pro choices are kept, and free blocking keeps working.
- R8. Plan changes are automatic wherever the store allows: Apple monthly and yearly changes, web price changes, and a web renewal cancelled when the account buys lifetime; on Apple, buying lifetime opens Apple's subscription screen so the person can stop the renewal.
- R9. A lifetime owner is never offered a trial or subscription, and the server refuses a subscription checkout for them.
- R10. Buying any plan during a trial moves the person onto that plan at once with no gap in access; the trial still counts as used.
- R23. An account holds at most one active subscription across Apple and the web; a person who subscribes on one store is offered only lifetime on the other.
- R24. Deleting an account stops any web subscription renewal at once, and the delete dialog tells an Apple subscriber to cancel in Apple's settings.

**Surfaces and copy**

- R11. Every surface shows the approved canvas screens (artifact `PLbnKy6vc21nL2G6HCbHtF`): the Apple web setup with the Still Pro card on its last step, Still Pro cards with the button first, the plans picker whose button label follows the selected plan, the trial sign-in sheet, trial status, day-27 and day-31 states, subscriber and lifetime screens, locked controls that open the Still Pro screen (#650), and the browser Still Pro page with service logos.
- R12. All user copy matches the approved strings in Appendix A1 and the copy rules in Appendix A2.
- R13. No surface asks the person to rate Still.
- R14. Setup asks nothing about usage data; usage sharing stays on by default with the Settings switch (ADR 0004).

**Tracking and optimization**

- R15. The owner can see, per person and in funnels, each offer view by placement, each offer click, trial sign-in, trial start or refusal, plan selection, checkout start, completion, failure and cancellation, restore, and Manage Subscriptions opens.
- R16. The owner can see daily totals of trials started, trials ended unconverted, trials converted, purchases by term, renewals, auto-renew cancellations, expiries, billing failures and refunds.
- R17. Experiments E1 (end-of-setup offer holdout) and E2 (paywall emphasis) run one after the other with no owner action: each ends at its planned sample with a significant result (winner kept for everyone) or after 8 weeks (normal version kept), then E2 starts; the owner gets a weekly summary. Plan order and lifetime preselection stay in every variant.
- R18. The privacy policy, ADR 0004, Apple privacy manifests and label, Chrome privacy tab and Firefox data-collection manifest describe exactly the data the new tracking sends.

**Compatibility and safety**

- R19. Every shipped client version keeps working: old versions keep selling lifetime, never see trial or subscription tokens, and never break on a server reply.
- R20. The production sales switch stops trials as well as purchases, and every new client version is on the production sales list before any store release.
- R21. A flagged Apple backup shows Apple's free "Still Pro 30-day Trial" sheet after sign-in and before the account trial starts; it is off until App Review requires it and never counts as proof of owning Still Pro.
- R22. Deleting an account deletes its trial record and keeps payment records detached; the data export includes every right with its term and end date.

### Acceptance Examples

- AE1. Covers R2, R4. Given a signed-out person on a new iPhone, when they tap Try Still Pro free, enter an email with no account and the code, then the trial starts at once, Pro switches work, and signing in on Chrome 12 days later shows "18 days left, ends 9 Jan" there too.
- AE2. Covers R3. Given an account whose trial ended, when it taps Try Still Pro free on another device, then no trial starts and the plans show with lifetime preselected.
- AE3. Covers R6, R9. Given a past buyer whose Apple purchase is linked, when they open the Still Pro screen, then they see "You have Still Pro for life" and no trial or plan.
- AE4. Covers R7. Given a trial whose day 31 passes while the Safari extension is offline, when Safari next runs, then Pro extras are off, the Pro choices stay saved, Shorts stay blocked, and the popup shows the trial-ended state, not "verification required".
- AE5. Covers R8, R10. Given a web yearly subscriber, when they buy lifetime, then the lifetime right starts at once, the Stripe renewal is cancelled, and the yearly right ends at its period end without removing access.
- AE6. Covers R19. Given Still 3.1 on a device whose account holds only a trial, when it reconciles, then it receives no Pro token and keeps offering lifetime as today, with no error state.
- AE7. Covers R20. Given the production sales switch off, when anyone taps Try Still Pro free, then nothing starts and the screen says Still Pro can't be started right now.

### Scope Boundaries

- Push notifications or emails about the trial.
- Refunding unused subscription time when a web subscriber buys lifetime (origin open question 4; cancelling the renewal is enough).
- Android.
- A Still Pro card in place of removed Shorts or Reels (considered and not built: guideline 4.4 and Chrome's ad-injection rule; evidence that a store allows it would change the call).
- Per-person server events for renewals and cancellations (owner chose daily totals; an ADR 0004 addendum would change the call).
- Migrating every V3 string into `strings.ts` (considered and not built: a pinned copy test gives the same protection at lower risk; see KTD11).

#### Deferred to Follow-Up Work

- Retiring the 2.x bundle-identity rule. This work keeps it (KTD17).
- Promoted in-app purchase artwork for the subscriptions.

### Open Questions

- Q3 (before release, no owner action needed). Confirm the iOS 27 Settings wording for allowing Still on sites on a device during U22; if Settings uses other words, the publishing packet (U23) proposes the change.
- Q4 (U7 step 1). Stripe Managed Payments supports subscriptions through Stripe Billing (`mode: subscription` with Managed Payments enabled). Confirm whether RevenueCat follows those renewals or a direct Stripe read is needed. Either way the web sells monthly and yearly; this question decides only the read.
- Q5 (U6). Does StoreKit give an upgraded monthly transaction a `revocationDate`? Verify in sandbox before relying on the U15 fence rule.

### Sources

- Origin decisions and store rules: `docs/plans/2026-12-21-002-feat-still-pro-trial-and-plans-plan.md` (Owner decisions, Store and payment rules, Status log).
- Agent jobs this plan builds: `docs/plans/2026-12-21-agent-operations.md` units 6, 7, 8 and 10 (on main).
- ADRs: `docs/adr/0003-entitlement-authority-receipt-and-server.md`, `0004-first-party-usage-analytics.md`, `0005-apple-still-pro-purchase-starts-with-sign-in.md`.
- Release truth: `docs/release/production-sales-policy.md`, `docs/release/purchase-gate.md`, `docs/release/posthog-analytics.md`, `docs/release/03-firefox-amo.md`, `docs/release/store-listing-copy.md`.

### Owner Approvals

Recorded 22 Dec 2026 from the owner's own answers in chat. The implementing session acts on them without asking again.

- Merge its pull requests once checks and reviews pass.
- Deploy server changes to production, including finishing the checkout-price deploy from 21-22 Dec (#660) that failed on 22 Dec.
- Create the new products at the approved prices: Apple monthly ($0.99) and yearly ($5.99) subscriptions, the backup trial held out of review, Stripe recurring prices, and the RevenueCat entitlement, products and offering packages.
- Bump versions and add them to the production sales list.
- Turn on `TRIAL_ENABLED` before the first store submission.
- Upload builds, submit to the App Store, Chrome Web Store and Firefox, and release when approved, with Apple phased over 7 days.
- Turn on the Apple backup trial and resubmit if App Review rejects the account trial.
- Start experiment E1 after release. A weekly job ends E1 at its planned sample with a significant result and keeps the winner for everyone, or after 8 weeks keeps the normal version, then starts E2 under the same rules (owner, 22 Dec: "Yes, add it").
- Approved copy: every line in Appendix A1, including the four added for states the canvas did not show, the shorter consent line and "You’ve used your free trial."; Restore purchase stays on the browser day-31 card.

Never, whatever the approval: change, archive or remove anything a past buyer relies on, or change the $9.99 lifetime price.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **Rights gain a term and an end date; lifetime rows become immutable.** Migration `0031` adds `term` (`lifetime`, `subscription`, `trial`) and `expires_at` to `private.access_rights`, backfills every row as `lifetime` with a null end, and adds a check that lifetime rows have no end. A trigger refuses any later change to a lifetime row's term or end date but allows `active`, revision and `verified_at` changes, because Apple rows start inactive and are activated by commit. Refusals use `PT409`, never 40001 or 40P01 (`docs/solutions/integration-issues/never-raise-retryable-sqlstates-behind-postgrest.md`).
- KTD2. **One union of current rights, signed per request.** Reconcile gains a third source, "server rights", read by a new writer-only RPC that returns the holder's active rows whose end is null or in the future. Provider reads keep their role: webhooks stay cache invalidation only (`revenuecat-webhook`), and subscription rights come from canonical reads (KTD5, KTD6). An expired subscription or trial row is ignored; it never touches a lifetime row. Server rights are signed even when RevenueCat or Apple cannot be reached, so a trial never shows as unavailable because a provider is down.
- KTD3. **New clients ask for token schema 2; old clients see nothing new.** Reconcile, checkout and the Apple routes accept `{"access_schema":2}`. Schema-2 claims add kinds for trial and subscription, a `term`, and `expires_at = min(verified_at + 30 days, right end)`. A schema-1 reply contains only lifetime proofs, byte-identical to today, because an old client marks the whole reply unavailable if one proof fails (`packages/core/src/entitlement/account-access-transport.ts`). A schema-2 reply also carries the account's offer facts: trial `never`, `running`, `used` or `unavailable` (the trial switch is off), and for a subscription its store (`apple` or `web`), term (`monthly` or `yearly`), period end and whether it renews, so a client never offers Try free to an account that cannot start one and sends Manage subscription to the store that bills. A subscription that renews and is not in billing retry is signed with the full `verified_at + 30 days` window, the staleness bound ADR 0003 already accepts for lifetime; its token is capped at the period end only when renewal is off or billing retry has started, so a Safari subscriber does not lose Pro at each renewal. The server deploys first, because today it returns 400 for any schema but 1.
- KTD4. **The sales offer stays `still-pro-v3`; plan lists come from the store and the server.** The product-policy request carries no client version and the database pins `offer = "still-pro-v3"`, so a per-version offer body is not possible (research, 22 Dec). The sales switch keeps meaning "Still Pro may be sold"; new clients read Apple packages from the RevenueCat offering and web prices from the server price configuration. Old Apple clients already filter the offering to the one lifetime package, so adding packages is safe.
- KTD5. **Apple subscriptions use their own RevenueCat entitlement and their own right key.** Subscriptions attach to a new RevenueCat entitlement, not `still_pro_v3`, so shipped clients never treat a subscriber as a lifetime owner (`PurchaseManager.sellableEntitlementIsActive`). The server maps both onto the Still Pro benefit with term `subscription`. The right key is `["apple", env, bundle, subscription group, originalTransactionId]`, so monthly and yearly share one right. Expiry comes from the App Store Server API subscription status, not `getTransactionInfo`. Matching uses Apple's original transaction id, because V3 Apple purchases use an anonymous RevenueCat id. A subscription bought without an account is device evidence with its expiration date, like lifetime today (ADR 0008 amends ADR 0003), and links to the account when the person signs in.
- KTD6. **Web subscriptions stay on the existing Managed Payments and RevenueCat path, if Stripe allows it.** Checkout adds `mode: subscription` for the two recurring prices beside `mode: payment` for lifetime, and the Stripe webhook handles invoice and subscription events as cache invalidation that triggers a canonical read. The one-open-checkout index is narrowed so a subscriber can still buy lifetime. When an account gains a lifetime right from any source (web checkout, Apple verify or link), or is deleted, the server writes a holder-free pending-cancel row keyed by the Stripe subscription and calls Stripe. A scheduled database job and each later Stripe webhook retry open rows until Stripe confirms, and the purchase watch alarms on any row older than one day. The server refuses a web subscription checkout for a lifetime owner and for an account with an active subscription on either store (R23). Account deletion cancels a web subscription at once; refunds follow the existing seven-day web window. Stripe Managed Payments supports subscriptions with Stripe Billing; Q4 decides only whether RevenueCat or a direct Stripe read follows renewals.
- KTD7. **The customer-protection registry moves to item-level terms.** `config/protected-purchases.json` goes to `schema_version: 2`, where each item carries its own term. `scripts/release/customer-protection.mjs` keeps every lifetime rule as strict as today and lets subscription and trial items register without being recorded as lifetime.
- KTD8. **Trials start through one authenticated route.** A new `start-trial` edge function (with a QA sandbox twin) requires a JWT, confirms the account live before the grant, is rate limited and idempotent, obeys the production sales switch and build admission, and is off behind a server flag `TRIAL_ENABLED` until just before the first store submission (U22). It returns the schema-2 token. Firefox classifies it with no data-collection grant, like reconcile and Restore.
- KTD9. **Apple setup switches to the web D12 presenter.** Info.plist sets `StillOnboardingPresenter = web`, so new installs see Welcome, Turn on Still in Safari, then "Distractions are now cleared away" with the Still Pro card. The gate key `still.onboarding.completed.v1` keeps existing users out of setup. The SwiftUI flow stays for the Settings Help "Safari setup" sheet, and its Safari-step copy changes with the web copy. (session-settled: user-directed — chosen over editing the shipped native setup: the web setup matches the approved canvas and can carry the trial card, flags and analytics)
- KTD10. **The browser Still Pro page mounts the shared `PurchaseView`.** The options page shows `PurchaseView` with `host: "browser"` at `#still-pro`, matching the canvas; the Settings card stays `ProOfferCard`. The sign-in sheet's one-price step becomes the plans picker. The static return pages stay and gain the new copy only.
- KTD11. **Copy stays where it lives, pinned by one test.** Approved strings (Appendix A1) are asserted by an extended `packages/core/src/ui/v3/owner-copy-pass.test.ts`, which fails on drift, instead of moving every V3 string into `strings.ts`.
- KTD12. **Analytics adds new events; existing purchase events keep their shape.** Adding a required key to an existing event drops queued events of that name, and `plan` is an envelope key the client overwrites. New client events carry `term`, never `plan`. `paywall_viewed` keeps meaning "the plans screen opened"; new `offer_shown` covers inline cards, and new builds stop sending `paywall_viewed {trigger: settings_card}`.
- KTD13. **Lifecycle totals come from a holder-free ledger and a read-only daily view.** Every canonical read that changes a right's period, renew flag or state appends one idempotent ledger row (UTC time, channel, term, kind) with no holder, so totals survive account deletion and need no device. A migration adds an aggregate view over it, in the pattern of `supabase/migrations/0025_production_sales_summary_view.sql`. A daily scheduled job publishes the previous UTC day's totals to PostHog, prints no counts and fails loudly when a day is missing. (session-settled: user-directed — chosen over per-person server events: no ADR 0004 change and no new personal data flow)
- KTD14. **Experiments use PostHog flags fetched under the same consent.** The client fetches flags only while usage sharing is allowed (Firefox: `technicalAndInteraction`), and sends a closed `experiment_exposed {experiment, variant}` event. Flags and experiments are created only by the PostHog configuration job (agent-operations unit 8).
- KTD15. **Rating prompts are deleted, not switched off.** The browser rating invitation and the Apple `RatingPrompt` code are removed; the sync and link invitations that share the popup component stay. (session-settled: user-directed — chosen over keeping the Apple prompt switched off)
- KTD16. **The backup trial purchase is code-complete and off.** One server flag gates it, read by the app from the schema-2 offer facts, so turning it on needs no new build. `still_pro_trial_30d` never joins `deviceProofProducts`, Restore, the ownership scan or "already owned" checks (`docs/solutions/logic-errors/historical-products-never-feed-device-only-proof.md`); its only effect is to start the account trial.
- KTD17. **Shipped 2.x background and session code stays byte-identical.** Keep new background actions in their own listener. Compare against the baseline with the shared sign-in sheet, approved strings, event schema, rating removal and the guard against reopening stale trial sign-in. The 23 December approval adds only the Apple onboarding touch areas for Back, I’ve turned it on and Go to Settings, plus scaling of ordered-list indentation in Apple onboarding and Settings. Keep the worker and session checks strict. Run `scripts/bundles/identity.mjs` on every emitted file without exclusions.
  - On 23 December the owner approved two additional UI differences. Delete the rating invitation (R13) and refuse to reopen a stale trial sign-in when the paid tier is disabled. Record those differences separately from the shared sign-in sheet, strings and event schema. Keep background and session checks byte-for-byte. Investigate every other difference, including changes in generated file references, against the approved sources.
- KTD18. **Safari shows trial and subscription states from the signed token.** The extension already enforces a token's `expires_at` offline; `BenefitAccessSnapshot` gains `term` and `endsAt` for display, and a distinct trial-ended state replaces "verification required" for an expired trial.
- KTD19. **ADR 0008 records the account trial and subscriptions.** It amends ADR 0005 (trial needs an account; buying and Restore still do not) and ADR 0003 (subscription expiry from `Transaction.latest(for:)` and the signed expiration date).
- KTD20. **One shared offer-state function decides what every surface shows.** `offerState(accountAccess, deviceAccess, offerFacts, now)` lives in `packages/core` only; every screen that shows these states is a web view, and Swift supplies `term` and `endsAt` through `BenefitAccessSnapshot`. Precedence is lifetime, then subscription, then trial. Its states are `owned_lifetime`, `subscribed`, `trial_active`, `trial_ending` (from day 27), `trial_ended`, `plan_ended`, `trial_available_signed_out`, `trial_available`, `plans_only` (trial used, with the line "You’ve used your free trial.") and `unknown`. `owned_lifetime` carries a flag while a subscription on the account still renews, so the Still Pro screen keeps a renewal reminder with Manage subscription until renewal is off. Every card, popup and locked control reads only this function.

### High-Level Technical Design

Trial start, from tap to every device:

```mermaid
sequenceDiagram
  participant U as Person
  participant C as Client (any surface)
  participant A as Supabase Auth
  participant T as start-trial
  participant D as access_rights
  participant R as reconcile-entitlement
  U->>C: Try Still Pro free
  C->>A: email code sign-in (trial purpose, no skip)
  A-->>C: session
  C->>T: start (JWT, access_schema 2)
  T->>T: sales switch, build admission, live account check, rate limit
  T->>D: insert trial row (term trial, expires_at +30d), PT409 if any prior right
  T-->>C: schema-2 trial token
  Note over C: Pro switches on; Apple app writes App Group for Safari
  C->>R: later devices reconcile (access_schema 2)
  R->>D: union read: active rows, end null or future
  R-->>C: schema-2 tokens; schema-1 callers get lifetime proofs only
```

A person's Still Pro access over time:

```mermaid
stateDiagram-v2
  [*] --> Free
  Free --> Trial: start-trial (signed in, first time)
  Trial --> TrialEnding: day 27
  TrialEnding --> Lapsed: day 31, no plan
  Trial --> Subscribed: buy monthly or yearly
  TrialEnding --> Subscribed: buy monthly or yearly
  Trial --> Lifetime: buy lifetime
  TrialEnding --> Lifetime: buy lifetime
  Lapsed --> Subscribed: buy monthly or yearly
  Lapsed --> Lifetime: buy lifetime
  Free --> Subscribed: buy monthly or yearly
  Free --> Lifetime: buy lifetime
  Subscribed --> Subscribed: renew or switch term
  Subscribed --> Lapsed: cancel, lapse or refund
  Subscribed --> Lifetime: buy lifetime (renewal stopped)
  Lifetime --> Lifetime: never expires
```

How rights reach clients:

```mermaid
flowchart TB
  subgraph Sources
    RC[RevenueCat purchases and subscriptions]
    AP[App Store Server API status]
    SV[Server rights: trial, subscription rows]
  end
  RC --> REC[reconcile-entitlement]
  AP --> REC
  SV --> REC
  REC -->|access_schema 1| OLD[Shipped clients: lifetime proofs only]
  REC -->|access_schema 2| NEW[New clients: lifetime, subscription, trial tokens]
  NEW --> AG[Apple App Group]
  AG --> SAF[Safari extension]
  DB[(access_rights + ledgers)] --> VIEW[Daily lifecycle view]
  VIEW --> IMP[Local importer] --> PH[PostHog dashboards]
```

### Assumptions

- The local branch `codex/analytics-freshness` (monitoring and store-metrics importers) is not on `origin`. U20 follows the pattern of `scripts/analytics/store-downloads.py` on main and does not depend on that branch.
- Apple Family Sharing stays off for the subscriptions. The App Store Connect setting for lifetime is checked live in U21 before any statement about it.
- The trial needs no Firefox data-collection grant, because it sends only the session token (KTD8).
- Starting a trial needs sales on for that build; a running trial keeps working if sales later switch off.
- A second Still account on the same Apple ID is refused the backup trial and shown the plans.

### Sequencing

```mermaid
flowchart TB
  PR1[PR1 Server, rights, tokens, store tooling] -->|deployed to production, trial flag off| PR2[PR2 Every client]
  PR2 -->|merged| PR3[PR3 Release preparation]
  EXT1[Owner yes: products in App Store Connect, Stripe, RevenueCat] --> PR3
```

---

## Implementation Units

| U-ID | Title | Key files | Depends on |
|---|---|---|---|
| U0 | Ability check before any code | `scripts/release/abilities-check.mjs`, `.github/workflows/abilities-check.yml` | none |
| U1 | Rebase, ADR 0008, product docs | `docs/adr/0008-*.md`, `CONCEPTS.md`, `docs/PRODUCT.md` | U0 |
| U2 | Registry with item terms | `config/protected-purchases.json`, `scripts/release/customer-protection.mjs` | U1 |
| U3 | Rights migration 0031 | `supabase/migrations/0031_*.sql`, `scripts/backend/deploy/verify/0031_*` | U1 |
| U4 | Union read and token schema 2 | `reconcile-entitlement/handler.ts`, `_shared/access-issuer.ts`, `packages/shared-types/src/access.ts` | U3 |
| U5 | start-trial route | `supabase/functions/start-trial/`, `qa-sandbox-start-trial/` | U3, U4 |
| U6 | Apple subscriptions and backup trial on the server | `_shared/apple-access.ts`, `_shared/revenuecat-access.ts` | U2, U4 |
| U7 | Web subscriptions on the server | `_shared/managed-checkout*.ts`, `stripe-webhook/` | U2, U4 |
| U8 | Deletion and export | `delete-user/`, `export-user-data/`, migration trigger | U3, U7 |
| U9 | Daily lifecycle view | `supabase/migrations/0032_*.sql` | U3, U6, U7 |
| U21 | Store and payment catalog jobs | `.github/workflows/payments-catalog.yml`, `release-apple.yml`, `scripts/release/purchase-gate.mjs` | U2 |
| U10 | Client token schema 2 | `packages/core/src/entitlement/*`, `AccessProof.swift`, `AppleRightBinding.swift` | PR1 deployed |
| U11 | Client access model with terms | `pro-access-verdict.ts`, `packages/shared-types` snapshot | U10 |
| U12 | Trial sign-in purpose | `ui/controller.svelte.ts`, `components/SignInSheet.svelte` | U11 |
| U13 | Shared Still Pro UI | `ui/v3/*ProOfferCard*`, `PurchaseView.svelte`, `PopupProCard.svelte`, `FeatureRow.svelte` | U11, U12 |
| U14 | Apple web-view Still Pro host | `ui/v3/apple-pro-host.ts`, `AppleSettings.svelte`, `packages/app-webview/src/*` | U13 |
| U15 | Apple native purchases and rating removal | `ApplePurchaseCatalog.swift`, `PurchaseManager.swift`, `WebBridgeRouter.swift` | U10, U14 |
| U16 | Apple web setup | `Info.plist`, `AppleOnboarding.svelte`, `apple-onboarding-host.ts`, `OnboardingView.swift` | U13 |
| U17 | Safari extension states | `packages/ext-safari/*`, `MobilePopup.svelte` | U11, U13 |
| U18 | Chrome and Firefox Still Pro | `packages/ext-chromium/entrypoints/*`, `lib/browser-pro*.ts` | U13 |
| U19 | Analytics schema, producers, privacy | `analytics/events.ts`, `client.ts`, `docs/privacy.html`, privacy manifests | U13 |
| U20 | Experiments, dashboards, lifecycle importer | `scripts/analytics/*`, `docs/release/posthog-analytics.md` | U9, U19 |
| U24 | Weekly experiment job | `scripts/analytics/experiment-manager.mjs`, `.github/workflows/experiment-manager.yml` | U20 |
| U23 | Publishing packet and owner review | a private review page, `docs/release/store-listing-copy.md`, `docs/privacy.html` | PR2 merged |
| U22 | Release preparation | `scripts/release/sales-list.mjs`, versions, store copy | PR2, U23 |

### PR1: Server, rights, tokens and store tooling

Waits on: nothing.

### U0. Ability check before any code

- **Goal:** prove the session can do every step of the build and release before it writes code, and report every gap to the owner in one message.
- **Requirements:** Owner Approvals; R20.
- **Dependencies:** none.
- **Files:** `scripts/release/abilities-check.mjs` (new), `.github/workflows/abilities-check.yml` (new, read-only), `docs/release/agent-operations.md`.
- **Approach:**
  1. Check GitHub: `gh` signed in as the owner with `repo` and `workflow` scopes; every workflow this plan dispatches exists on main and can be dispatched; branch rules allow the agent's merges.
  2. Check each environment's secrets and variables by name and with one read-only call each: App Store Connect (read the app, its in-app purchases and subscription groups, and the key's role allows creating subscriptions), Stripe (`STRIPE_CATALOG_KEY` can read products and prices; its write scopes are recorded), RevenueCat (v2 key can read the project's products, entitlements and offerings), PostHog (`POSTHOG_CONFIG_KEY` scopes read from the key itself), Supabase production (plan-only deploy run), Chrome and Firefox (status runs), Vercel (website deploy access for the privacy policy).
  3. Check the Apple build path: a `release-apple` status run and a build-upload dry run on the macOS runner.
  4. Check the sign-up email: request a code for a fresh QA test address and confirm the "Confirm signup" email contains only the code.
  5. Check the 22 Dec failed `purchase-secrets` apply (#660 deploy) and plan its completion.
  6. Write one report: every ability as ok or missing, and for each missing one the exact owner step. Send it to the owner and wait only if something is missing.
- **Test scenarios:**
  - With every secret present, the report lists all abilities as ok and exits zero.
  - With a secret removed in a dry run, the report names it and the owner step, and exits non-zero.
  - The workflow prints no secret values.
- **Verification:** the report shows every ability ok, or the owner has fixed each gap and a rerun shows ok.

### U1. Rebase, ADR 0008 and product docs

- **Goal:** start from current main and record the account trial and subscriptions as architecture.
- **Requirements:** R2, R4, R6, R19; KTD19.
- **Dependencies:** U0.
- **Files:** `docs/adr/0008-account-trial-and-subscriptions.md` (new), `docs/adr/0005-apple-still-pro-purchase-starts-with-sign-in.md` (amendment link), `docs/adr/0003-entitlement-authority-receipt-and-server.md` (amendment link), `CONCEPTS.md` (Still Pro trial, subscription, term), `docs/PRODUCT.md`, `docs/plans/2026-12-21-002-feat-still-pro-trial-and-plans-plan.md` (pointer to this plan).
- **Approach:**
  1. Rebase this branch on `origin/main`; the next migration number is `0031`.
  2. Write ADR 0008: the trial is an account right on every surface; buying and Restore on Apple still need no account; subscription expiry on Apple comes from `Transaction.latest(for:)` and the signed expiration date.
  3. Record the 5.1.1(v) history (Mac 1.0 rejection) and the App Review note text for U22.
- **Test expectation:** none -- documentation only.
- **Verification:** ADR 0008 states every rule KTD1 to KTD19 rest on, and ADRs 0003 and 0005 link to it.

### U2. Registry with item-level terms

- **Goal:** let subscription and trial products be registered as protected without being recorded as lifetime.
- **Requirements:** R6; KTD7.
- **Dependencies:** U1.
- **Files:** `config/protected-purchases.json`, `scripts/release/customer-protection.mjs`, `scripts/release/customer-protection.test.mjs`, `docs/release/purchase-gate.md`.
- **Approach:**
  1. Move the registry to `schema_version: 2` with a term per item; keep every existing item `lifetime`.
  2. `validateRegistry` accepts `subscription` and `trial` items; every lifetime rule (no revocation, no term change, benefit coverage) stays as strict as today.
  3. The coverage scan learns the new literal identifiers added in U6, U7 and U15, so each must be registered in the same PR.
- **Patterns to follow:** current `validateRegistry` and `checkCoverage` tests.
- **Test scenarios:**
  - A schema-2 registry where every existing item is `lifetime` passes and reports the same coverage as today.
  - A new `still_pro_yearly` item with term `subscription` mapped onto the Still Pro benefit passes.
  - Changing any existing item's term from `lifetime` fails with a named error.
  - Removing a lifetime item fails.
  - A new product literal in `apple-access.ts` with no registry item fails coverage.
- **Verification:** `pnpm test:release` passes and refuses each weakening case above.

### U3. Rights migration 0031

- **Goal:** give rights a term and end date, protect lifetime rows, and add the trial and union RPCs.
- **Requirements:** R2, R3, R6, R22; KTD1, KTD2, KTD8.
- **Dependencies:** U1.
- **Files:** `supabase/migrations/0031_access_right_terms.sql`, `scripts/backend/deploy/verify/0031_access_right_terms.sql`, `scripts/backend/deploy/verify/0031_access_right_terms.invariant.sql`, `supabase/tests/access_right_terms_test.ts` (new), seed SQL for the test.
- **Approach:**
  1. Add `term` and `expires_at`; backfill `lifetime`, null; add the lifetime check and the immutability trigger (KTD1).
  2. Widen `provider_source` with `still` for server-issued rights.
  3. Add `start_account_trial(holder, env)`: key `sha256(["still-trial", env, holder])`, so the existing unique index gives one trial per account; refuse with `PT409` when the holder has any right row or linked Apple right.
  4. Add the union read RPC (KTD2) and QA sandbox twins for both, as every access RPC has (`0021`).
  5. Add the holder-free lifecycle ledger (KTD13), an `auto_renew` column for subscription rows, and the holder-free pending-cancel table (KTD6).
  6. Extend the `0022` delete trigger so a trial row is deleted with its account while payment rows stay detached (R22).
  7. The preservation invariant compares a projection that leaves out the two new columns, because complete-row fingerprints would change (`docs/solutions/logic-errors/verify-migration-preservation-output-contract.md`).
- **Patterns to follow:** `0019_scoped_access_rights.sql`, `0020_apple_scoped_access.sql`, `0030_production_checkout_prices.sql` operator guard and verify files.
- **Test scenarios:**
  - Every existing row reads back as `lifetime` with a null end.
  - Updating a lifetime row's term or end date raises `PT409`; activating an Apple row still works.
  - `start_account_trial` creates one row ending 30 days later; a second call for the same holder raises `PT409`.
  - A holder with a refunded lifetime row, an expired subscription or a linked Apple right cannot start a trial.
  - The union read returns a lifetime row and an unexpired trial, and leaves out an expired subscription.
  - Deleting an account removes its trial row and keeps its payment rows with a null holder.
  - The QA twins behave the same as the production RPCs.
  - Appending the same ledger row twice stores it once, and the ledger has no holder column.
- **Verification:** the migration and its invariant pass in the rehearsal workflow; the invariant reports no change to existing rights.

### U4. Union read and token schema 2

- **Goal:** sign every current right for new clients while old clients get exactly today's reply.
- **Requirements:** R4, R19; KTD2, KTD3.
- **Dependencies:** U3.
- **Files:** `supabase/functions/reconcile-entitlement/handler.ts`, `supabase/functions/_shared/access-issuer.ts`, `packages/shared-types/src/access.ts`, `packages/shared-types/src/access-wire.ts`, `supabase/functions/_shared/apple-fulfillment.ts`, checkout reply builders in `supabase/functions/_shared/managed-checkout*.ts`, tests beside each.
- **Approach:**
  1. `accessRequest` accepts `access_schema` 1 or 2; anything else stays 400.
  2. `reconcileScopedAccess` adds the server-rights source from U3's union RPC.
  3. A schema-2 signer issues kinds for trial and subscription with `term` and `expires_at = min(verified_at + 30 days, right end)`, taking one clock value for both (`docs/solutions/logic-errors/preserve-original-access-freshness-across-shared-requests.md`).
  4. Schema-1 replies filter to lifetime proofs and stay byte-identical; the Apple binding keeps its schema-1 form for old builds.
- **Execution note:** start with a failing test that pins today's schema-1 reply bytes for a lifetime account, then add schema 2.
- **Test scenarios:**
  - Covers AE6. A schema-1 request for an account holding only a trial returns no Pro proof and no error.
  - A schema-1 request for a lifetime account returns bytes identical to the pinned fixture.
  - A schema-2 request for a trial account returns a trial token ending at the trial end when that is sooner than 30 days.
  - A schema-2 request for an account with lifetime and an expired subscription returns only the lifetime token.
  - `{"access_schema":3}` returns 400.
  - A schema-2 reply for an account whose trial ended carries trial `used` and no trial token.
  - With RevenueCat unreachable, a schema-2 reply for a trial account still carries the trial token.
  - A renewing monthly subscription is signed for 30 days; one with renewal off is capped at its period end.
  - With the trial switch off, the offer facts say trial `unavailable`.
- **Verification:** Deno tests pass, including the pinned schema-1 fixture.

### U5. start-trial route

- **Goal:** start an account trial safely from any client.
- **Requirements:** R2, R3, R10, R20; KTD8.
- **Dependencies:** U3, U4.
- **Files:** `supabase/functions/start-trial/index.ts`, `handler.ts`, `handler.test.ts` (new), `supabase/functions/qa-sandbox-start-trial/` (new), `supabase/config.toml` (`verify_jwt = true`), `packages/core/src/sync/backend-route-profile.ts`, the App Review sign-in route in `supabase/functions/`.
- **Approach:**
  1. Order: sales switch and build admission, server flag `TRIAL_ENABLED`, live account confirmation, rate limit, the reconcile provider read (so a past buyer with no rights row yet gets `not_eligible` and the lifetime proof), RPC, schema-2 token.
  2. Idempotent: a repeat call by the account that owns the running trial returns the same token.
  3. Refusals return stable reasons: `already_used`, `not_eligible` (lifetime or subscriber), `not_available` (switch or flag off).
  4. The App Review sign-in route deletes only the review account's trial row on each successful verify and never a payment row, so every review session can start a trial.
- **Patterns to follow:** `withAuthenticatedUser`, `accountFence` confirm and rate limits in `supabase/functions/_shared/`; `docs/solutions/security-issues/supabase-edge-function-hardening.md`.
- **Test scenarios:**
  - A first call by a new account returns a trial token ending 30 days later.
  - A second call returns the same trial, not a new one.
  - Covers AE2. A call by an account whose trial ended returns `already_used`.
  - A lifetime owner gets `not_eligible`, and the client shows the owned screen, not an error.
  - Covers AE7. With the sales switch off, the call returns `not_available` and writes nothing.
  - With `TRIAL_ENABLED` off, the call returns `not_available`.
  - An expired or missing JWT returns 401 and writes nothing.
  - The rate limit refuses a burst from one account.
  - A 1.x buyer with no rights row yet gets `not_eligible` and a lifetime proof, not a trial.
  - With the flag on, an unadmitted build gets `not_available`.
  - A second App Review sign-in can start a trial again, and the review account's payment rows are unchanged.
- **Verification:** Deno tests pass; the route is deployed with `TRIAL_ENABLED` off and is switched on before the first store submission (U22).

### U6. Apple subscriptions and backup trial on the server

- **Goal:** verify Apple subscriptions and the flagged backup trial purchase.
- **Requirements:** R5, R8, R10, R21; KTD5, KTD16.
- **Dependencies:** U2, U4.
- **Files:** `supabase/functions/_shared/apple-access.ts`, `apple-edge-verifier.ts`, `apple-account-access.ts`, `apple-fulfillment.ts`, `revenuecat-access.ts`, migration change widening `apple_access_observations.product_id` (in U3's file if not yet merged, else `0031b`), tests beside each.
- **Approach:**
  1. Accept `Auto-Renewable Subscription` for `still_pro_monthly` and `still_pro_yearly`; key the right per subscription group (KTD5).
  2. Read expiry from App Store Server API subscription status; grace period keeps access, billing retry without grace ends it at the stated expiry; an upgraded transaction never counts as a refund.
  3. A refunded renewal ends that period only; the lifetime refund rule is unchanged.
  4. A purchase during a trial outranks the trial at once (R10); the trial row stays as the one-trial record.
  5. Backup trial: accept `still_pro_trial_30d` at price zero only to call `start_account_trial`, only when the server flag is on, and only for an account not yet trialled.
  6. An accountless subscription is device evidence with its expiration date (KTD5).
  7. Extend the App Review sandbox path (`apple_sandbox_review_access` check from `0027`, its verifier and `apple-review-access-store.ts`) to accept both subscriptions as device evidence and to let a sandbox backup trial transaction start the account trial when the flag is on.
  8. A linked Apple lifetime right writes the pending web cancel (KTD6); every period, renew-flag or state change appends a ledger row (KTD13).
- **Patterns to follow:** `docs/solutions/security-issues/verify-apple-transaction-before-issuing-scoped-access.md`; test in the `edge-runtime:v1.77.0` image.
- **Test scenarios:**
  - A verified yearly transaction creates a subscription right ending at its expiry.
  - Upgrading monthly to yearly keeps one right and moves its end; no refund is recorded.
  - A refunded renewal ends access at that period; a lifetime right on the same account stays.
  - A subscription in grace keeps access; one in billing retry without grace loses it at expiry.
  - Buying lifetime during a trial creates a lifetime row with no gap, and a later trial start for that account is refused.
  - An accountless yearly subscription verifies as device evidence ending at its expiration date.
  - A sandbox monthly purchase on the App Review path unlocks Pro until its expiration date.
  - A web yearly subscriber who links an Apple lifetime purchase gets a pending web cancel that ends the Stripe renewal.
  - An Apple renewal appends one ledger row; the same renewal read twice appends none.
  - The backup trial transaction with the flag off is refused; with it on, it starts the trial once and a second account using the same transaction is refused.
- **Verification:** Deno tests pass in the edge-runtime image.

### U7. Web subscriptions on the server

- **Goal:** sell monthly and yearly on Chrome and Firefox and keep lifetime safe.
- **Requirements:** R5, R8, R9, R10, R23, R24; KTD6.
- **Dependencies:** U2, U4.
- **Files:** `supabase/functions/_shared/managed-checkout.ts`, a pending-cancel retry job (database schedule, pattern of `0013`), `scripts/release/purchase-watch.mjs`, `managed-checkout-processor.ts`, `managed-checkout-config.ts`, `managed-stripe-webhook.ts`, `revenuecat-access.ts`, `supabase/functions/create-web-checkout/`, `stripe-webhook/`, new `manage-web-subscription/` (portal link), migration change to `production_one_open_checkout`, tests beside each.
- **Approach:**
  1. Confirm from Stripe's Managed Payments documentation that it sells subscriptions and offers a customer cancel page (Q4). A no stops this unit.
  2. Checkout takes a `term`; recurring prices use `mode: subscription`, lifetime keeps `mode: payment`; prices come from the price configuration, never compiled in.
  3. Read subscriptions canonically (confirm in step 1 whether RevenueCat follows Managed Payments renewals or a direct Stripe read is needed), and let invoice and subscription webhooks only trigger that read; each read that changes a right appends a ledger row (KTD13).
  4. Narrow the one-open-checkout index so a subscriber can open a lifetime checkout; refuse a subscription checkout for a lifetime owner with `PT409`.
  5. A web lifetime purchase writes the pending web cancel (KTD6) and outranks a trial at once; add the scheduled retry job.
  6. `manage-web-subscription` returns the customer portal link for the signed-in account.
  7. Refuse a subscription checkout for an account with an active Apple or web subscription (R23).
- **Patterns to follow:** main's multi-price checkout (#660); `docs/solutions/conventions/verify-checkout-changes-without-production-writes.md`.
- **Test scenarios:**
  - A yearly checkout creates a `mode: subscription` session at the configured price.
  - A lifetime owner's yearly checkout is refused and no session is created.
  - Covers AE5. A yearly subscriber's lifetime purchase cancels the renewal, creates the lifetime right, and the yearly right ends at period end.
  - A repeated or out-of-order webhook leaves the same rights.
  - A failed renewal ends the subscription right at the provider's stated date.
  - An account with an active Apple subscription is refused a web subscription checkout and can still buy lifetime.
  - A Stripe cancel that keeps failing stays pending, is retried by the scheduled job, ends the renewal when Stripe recovers, and the purchase watch alarms after one day.
  - A shipped client's lifetime checkout request still gets today's reply.
- **Verification:** Deno tests pass; `scripts/release/purchase-gate-parsers.ts` dry-runs every shipped client's request against the new parser.

### U8. Deletion and export

- **Goal:** delete the trial with the account, stop web renewals, and export every right.
- **Follow-up on 23 December:** Both retry readers could keep returning the same 50 failed requests while skipping newer cancellations. Migration 0034 gives each environment an independent turn through the pending batches. It preserves timestamps, urgency and acknowledgement matching. The retry schedule requires the new catalog checks. A local PostgreSQL 17 rehearsal preserved outstanding requests and verified that an interrupted migration rolled back the readers and privileges. The full chain used a simulated Realtime interface for migration 0023. The protected workflow still needs to verify the hosted history and run the migration before schedule activation.
- **Requirements:** R22, R24.
- **Dependencies:** U3, U7.
- **Files:** `supabase/functions/delete-user/handler.ts`, `supabase/functions/export-user-data/handler.ts`, `export-adapter.test.ts`, `__tests__/delete-user-outcome.test.ts`.
- **Approach:** export reads rights through a read RPC and treats a read error as a failure, never as no rows (`docs/solutions/logic-errors/supabase-export-read-errors-are-not-missing-rows.md`).
- **Test scenarios:**
  - Export for an account with lifetime, an expired trial and a yearly subscription lists all three with term and end.
  - A rights read error fails the export with an error, not an empty list.
  - Deleting the account removes the trial and keeps the subscription payment record detached.
  - Deleting an account with a web yearly subscription writes the pending web cancel before the account is deleted; if Stripe is down, the account is still deleted and the retry job ends the renewal later.
- **Verification:** Deno tests pass.

### U9. Daily lifecycle view

- **Goal:** expose daily lifecycle totals with no person data.
- **Requirements:** R16; KTD13.
- **Dependencies:** U3, U6, U7.
- **Files:** `supabase/migrations/0032_lifecycle_daily_view.sql`, verify and invariant files, `supabase/tests/lifecycle_daily_view_test.ts`.
- **Approach:** aggregate the U3 ledger: one row per UTC day and channel (Apple, web), plus a trial cohort table keyed by trial start day that counts later conversions, with counts for trials started, ended unconverted and converted, purchases by term, renewals, auto-renew cancellations, expiries, billing failures and refunds. A read-only role reads it, as in `0025_production_sales_summary_view.sql`.
- **Test scenarios:**
  - Seeded rows for two days produce the expected counts per day and channel.
  - The view exposes no holder, email or provider key column.
  - A trial that converted on day 12 counts as converted, not ended.
  - Counts for past days do not change after the account is deleted.
- **Verification:** rehearsal workflow passes; a read with the read-only role succeeds and a write fails.

### U21. Store and payment catalog jobs

- **Goal:** create and check the new products through agent jobs, never by hand.
- **Requirements:** R5, R6, R20, R21.
- **Dependencies:** U2.
- **Files:** `.github/workflows/payments-catalog.yml` (new), `scripts/release/payments-catalog.mjs` (new), `.github/workflows/release-apple.yml`, `scripts/release/purchase-gate.mjs`, `docs/release/purchase-gate.md`, `docs/release/agent-operations.md` (new).
- **Approach:**
  1. Build agent-operations units 6 and 7: a plan-then-apply job for Stripe recurring prices and RevenueCat products, entitlements (KTD5) and offering packages; each new item is added to the registry first.
  2. Teach the Apple job to read the App Store Connect subscriptions API, so `status` and `iap-plan` see the group, both subscriptions and the backup trial purchase, and add a plan-then-apply `iap` mode (agent-operations unit 5) that creates the group and the three products and attaches the two subscriptions to the version submission; any step the API cannot do is listed in Operational Notes as a browser step.
  3. Teach the purchase gate to check that every subscription is `WAITING_FOR_REVIEW` with the version when submitted (`docs/solutions/integration-issues/asc-submission-silently-omits-first-iap.md`).
  4. The purchase gate checks that the App Review sandbox path accepts every submitted product.
- **Test scenarios:**
  - The catalog plan for a new yearly price lists one create and no change to the lifetime price.
  - A plan that would archive or change a protected lifetime item fails.
  - The Apple status read reports a subscription that is missing from the submission.
- **Verification:** `pnpm test:release` passes; the jobs run in plan mode with no writes.

### PR2: Every client

Waits on: PR1, needed before this group can merge, because clients send `access_schema: 2` and call `start-trial`, which must be live in production first (with `TRIAL_ENABLED` still off).

This group is a separate PR because it cannot merge until PR1 is deployed: today's server returns 400 to schema 2.

### U10. Client token schema 2

- **Goal:** new clients request and verify schema-2 tokens in TypeScript and Swift.
- **Requirements:** R4, R19; KTD3.
- **Dependencies:** PR1 deployed.
- **Files:** `packages/core/src/entitlement/access-proof.ts`, `access-policy.ts`, `account-access-transport.ts`, `packages/core/src/native/bridge.ts`, `packages/core/src/sync/profile.ts`, `apps/apple/StillKit/Sources/StillKit/AccessProof.swift`, `AppleRightBinding.swift`, `NativeAccountAccess.swift`, tests beside each, `AccessProofTests.swift`, `AppleRightBindingTests.swift`.
- **Approach:** accept `expires_at <= verified_at + 30 days` for schema 2 only; keep schema-1 equality; send `access_schema: 2` from reconcile, checkout and Apple routes; new kinds and provenance are enum cases on both sides (`docs/solutions/design-patterns/structured-outcome-over-cross-language-string.md`).
- **Test scenarios:**
  - A schema-2 trial token ending in 12 days verifies and expires at that time offline.
  - A schema-1 token with a non-30-day span is still refused.
  - A schema-2 token with an end later than 30 days is refused.
  - Swift and TypeScript agree on the same literal JSON fixtures.
- **Verification:** `pnpm --filter @still/core test` and `swift test --package-path apps/apple/StillKit` pass.

### U11. Client access model with terms

- **Goal:** every surface knows whether access is a trial, subscription or lifetime, and when it ends.
- **Requirements:** R4, R7, R9, R23; KTD18, KTD20.
- **Dependencies:** U10.
- **Files:** `packages/core/src/ui/v3/pro-access-verdict.ts`, `packages/shared-types/src/entitlement.ts` (`BenefitAccessSnapshot` gains `term`, `endsAt`), `apps/apple/StillKit/Sources/StillKit/EntitlementBridge.swift`, `packages/ext-chromium/lib/browser-offer-verdict.ts`, tests beside each.
- **Approach:** build `offerState` (KTD20) in `packages/core/src/ui/v3/offer-state.ts`; `pro-access-verdict.ts` reads it; offer facts (KTD3) feed it; an open page renews its deadline at the trial end (`docs/solutions/logic-errors/renew-a-stale-known-none-on-an-open-page.md`); a wire envelope with a nil end encodes by hand (`docs/solutions/logic-errors/stale-entitlement-survives-app-reinstall.md`).
- **Test scenarios:**
  - A trial with 18 days left gives the trial state with "18 days left, ends 9 Jan".
  - The same trial on day 27 gives the trial-ending state.
  - An expired trial with no plan gives trial-ended, and free blocking state is unchanged.
  - A lifetime owner never gets a trial or plan state.
  - An account with trial `used` and nothing current gets `plans_only`, never `trial_available`.
  - A lifetime owner whose Apple subscription still renews gets `owned_lifetime` with the renewal flag set.
  - Swift `BenefitAccessSnapshot` literal JSON with term and end date decodes the same on both sides.
  - An open Settings page crosses the trial end and switches to trial-ended without a reload.
- **Verification:** verdict table tests pass on both sides.

### U12. Trial sign-in purpose

- **Goal:** one sign-in sheet purpose for the trial on every surface.
- **Requirements:** R2, R12; KTD8.
- **Dependencies:** U11.
- **Files:** `packages/core/src/ui/controller.svelte.ts` (`SignInPurpose` gains `trial`), `packages/core/src/ui/components/SignInSheet.svelte`, `packages/core/src/ui/strings.ts`, `packages/core/src/analytics/events.ts` (`sign_in_opened.purpose`), `packages/core/src/ui/__tests__/signin-purpose.test.ts`.
- **Approach:**
  1. The trial purpose has the title "Sign In to try Still Pro for free", the body in Appendix A1, no skip link, and the Chrome email notice on its email step.
  2. Send code and Verify code are full width and centered on every sheet.
  3. After the code, the tapped Try free continues by itself (`docs/solutions/logic-errors/keep-a-deliberate-request-across-transient-access-rechecks.md`).
  4. Use the approved shorter consent line, and update its quote in `docs/release/03-firefox-amo.md`.
- **Test scenarios:**
  - Opening with purpose `trial` shows the trial title and no "Buy without an account".
  - A purchase-purpose sheet on Apple still shows "Buy without an account".
  - Entering the code continues to the trial start without a second tap.
  - The purpose survives a pending code entry across a popup close.
- **Verification:** sheet tests pass; `sign_in_opened {purpose: trial}` validates.

### U13. Shared Still Pro UI

- **Goal:** build the approved Still Pro components once for every surface.
- **Requirements:** R5, R7, R11, R12; KTD10, KTD11.
- **Dependencies:** U11, U12.
- **Files:** `packages/core/src/ui/v3/NativeProOfferCard.svelte`, `ProOfferCard.svelte`, `PopupProCard.svelte`, `PurchaseView.svelte`, `AppleProBuyButton.svelte`, `StaticProControlList.svelte` (logos on every host), `FeatureRow.svelte` (blue lock and "Pro"), `AccountLinkCard.svelte`, `presentation.ts` (`POPUP_PRO_VALUE`), new `TrialStatusCard.svelte` and `PlanPicker.svelte`, `owner-copy-pass.test.ts`, `canvas-fidelity-*.test.ts`, visual cases in `tests/visual/app/cases/`.
- **Approach:**
  1. Cards put the button first, then the description, then See plans.
  2. The plan picker lists monthly, yearly, lifetime with lifetime preselected and Best value; the buy button label follows the selection.
  3. Trial status is one line; day 27 and day 31 cards use the approved copy, with the day count computed; each card or screen that mentions a trial or plan carries the free-blocking line once.
  4. Remove "One-time purchase", "No subscription" and "Lifetime access" copy wherever plans now exist.
  5. Extend the copy test to pin Appendix A1 (KTD11).
  6. One shared trial-button state set: busy while starting; `not_available`, network and rate-limit failures show "Still Pro can’t be started right now." with Try again, without asking for a new code.
  7. Render the E2 variant (Get lifetime as the main button, trial as a link) from the assigned variant, keeping plan order and lifetime preselection.
  8. Show the approved lines for `plan_ended`, a still-renewing Apple plan on a browser, and two renewing plans after a link.
- **Test scenarios:**
  - The plan picker preselects lifetime and its button reads "Get lifetime · $9.99"; selecting monthly changes it to "Subscribe · $0.99 a month".
  - Prices render from props, and the component has no price literal.
  - The Settings card shows the button before the description.
  - Every service list shows the service logo before its name on Apple and browser hosts.
  - The copy test fails when any Appendix A1 string changes.
  - No component shows "No subscription" or "One-time purchase" when plans are offered.
  - The day-27 card on day 29 reads "Your trial ends in 2 days"; on day 30, "1 day".
  - A failed trial start shows the can’t-start line with Try again, and Try again does not ask for a new code.
  - The E2 lifetime-first variant keeps monthly, yearly, lifetime order with lifetime preselected; with no variant it renders control.
- **Verification:** core tests and visual captures match the canvas screens.

### U14. Apple web-view Still Pro host

- **Goal:** the iPhone, iPad and Mac Still Pro screen runs trial, plans, subscriber and lifetime flows.
- **Requirements:** R2, R5, R8, R9, R10, R11; KTD5.
- **Dependencies:** U13.
- **Files:** `packages/core/src/ui/v3/apple-pro-host.ts`, `apple-settings-host.ts`, `apple-settings-presentation.ts`, `AppleSettings.svelte`, `packages/app-webview/src/AppleSettingsHost.svelte`, `packages/app-webview/src/main.ts`, tests beside each.
- **Approach:**
  1. Try free: trial sign-in (U12), then `start-trial`, then `reconcileAccountAccess` installs the token.
  2. Plans: `proOffering` returns all three packages; `purchasePro` takes a plan.
  3. Subscriber screen shows plan and renewal date, Switch to lifetime and Manage subscription; after a lifetime purchase it opens Manage Subscriptions with the approved line.
  4. A locked row opens the Still Pro screen (#650).
  5. Manage subscription opens the store that bills (offer facts); a lifetime owner whose subscription still renews keeps the renewal reminder.
  6. The delete dialog tells an Apple subscriber to cancel the renewal in Apple's settings.
- **Test scenarios:**
  - Covers AE1. Signed out, Try free opens the trial sheet; after the code the trial starts and Pro switches turn on.
  - An already-signed-in account starts the trial with one tap.
  - `already_used` shows the plans with lifetime preselected.
  - A yearly subscriber sees Switch to lifetime; buying it opens Manage Subscriptions.
  - Covers AE3. A linked past buyer sees "You have Still Pro for life" and no trial or plan.
  - Tapping a locked row opens the Still Pro screen and returns focus on close.
  - Closing Apple's subscription sheet without cancelling leaves the renewal reminder on the Still Pro screen.
  - A web subscriber's Manage subscription opens the web portal, not Apple's sheet.
  - The delete dialog for an Apple subscriber shows the cancel-in-Apple line.
- **Verification:** host and integration tests pass.

### U15. Apple native purchases and rating removal

- **Goal:** the native layer sells three plans, tracks subscriptions and removes the rating prompt.
- **Requirements:** R5, R8, R13, R21; KTD5, KTD15, KTD16.
- **Dependencies:** U10, U14.
- **Files:** `apps/apple/StillKit/Sources/StillKit/ApplePurchaseCatalog.swift`, `apps/apple/Still/Still.storekit`, `apps/apple/Still/Shared (App)/Purchases/PurchaseManager.swift`, `AppStoreRestoreCheck.swift`, `StillKit/.../AppleOwnershipScan.swift`, `ProductPolicy.swift`, `NativeOpenDestination.swift`, `WebBridgeRouter.swift`, `packages/core/src/native/bridge.ts`, `RatingPrompt.swift` and `RatingPromptPresenter.swift` (deleted), matching tests.
- **Approach:**
  1. Catalog adds monthly and yearly (one group, Family Sharing off) and the backup trial (never device proof, KTD16).
  2. The offering type becomes a plan offer for lifetime, yearly and monthly in Swift and `bridge.ts`.
  3. Ownership by term: a subscriber can buy lifetime; an expired or upgraded subscription is not current ownership; the revocation fence skips upgraded transactions (Q5).
  4. Restore includes subscriptions with expiry and never the backup trial.
  5. Add a `Transaction.updates` listener and a Manage Subscriptions destination (iOS `showManageSubscriptions`, Mac App Store subscriptions page).
  6. Delete the rating prompt and its `ratingHold` bridge message on both sides.
- **Execution note:** put expiry, upgrade and grace decisions in StillKit and prove them with `swift test` before wiring the app.
- **Test scenarios:**
  - The catalog test fails if `Still.storekit` and the catalog drift.
  - A yearly subscriber's lifetime purchase is allowed.
  - An expired monthly transaction is not current ownership.
  - An upgraded monthly transaction with a revocation date does not revoke the yearly right.
  - Restore returns lifetime and an active subscription and never the trial product.
  - With the server flag off in the offer facts, the backup purchase path is hidden; switching the server value on, with no new build, shows Apple's trial sheet after sign-in and starts the account trial.
  - No code path references `RatingPrompt` after removal.
- **Verification:** `apps/apple/scripts/test.sh` passes; darwin-only core tests pass on a Mac.

### U16. Apple web setup

- **Goal:** new Apple installs see the approved three-step web setup with the Still Pro card.
- **Requirements:** R11, R12, R14; KTD9.
- **Dependencies:** U13.
- **Files:** app `Info.plist` files (`StillOnboardingPresenter = web`), `packages/core/src/ui/v3/AppleOnboarding.svelte`, `apple-onboarding-host.ts`, `packages/app-webview/src/apple-onboarding.ts`, `apps/apple/StillKit/Sources/StillKit/Onboarding.swift` (`OnboardingCopy`), `apps/apple/Still/Shared (App)/Onboarding/OnboardingView.swift`, tests beside each, `OnboardingGatePresenterTests.swift`.
- **Approach:**
  1. Set the presenter key; existing users stay out through the gate key.
  2. Apply the Appendix A1 setup copy; step counters read "of 3"; no usage-data step; no sync line.
  3. The last step's Still Pro card starts the trial flow in the web view; the E1 holdout variant hides the card.
  4. The Settings Help Safari sheet (SwiftUI screen 3) uses the same Safari-step copy.
- **Test scenarios:**
  - With the key set, a new install mounts the web setup and never the SwiftUI flow.
  - A user with `still.onboarding.completed.v1` set never sees setup.
  - The welcome shows both approved lines.
  - The last step heading is "Distractions are now cleared away" and has no sync line.
  - Try Still Pro free on the last step opens the trial sign-in.
  - Leaving the app for Mail and returning keeps the pending code entry and the trial purpose.
  - The E1 holdout variant shows the last step with no Still Pro card.
- **Verification:** onboarding tests pass; a simulator run shows the three steps.

### U17. Safari extension states

- **Goal:** the Safari popup shows trial, ending, ended and subscriber states as hand-offs only.
- **Requirements:** R4, R7, R11; KTD18.
- **Dependencies:** U11, U13.
- **Files:** `packages/ext-safari/entrypoints/popup/*`, `packages/ext-safari/lib/native-benefits.ts`, `packages/core/src/ui/v3/MobilePopup.svelte`, `PopupProCard.svelte`, tests beside each.
- **Approach:** cards show no price (guideline 4.4) and open the app on the Still Pro screen; the trial-ended state replaces "verification required" only when the token's term was trial.
- **Test scenarios:**
  - Covers AE4. An expired trial token shows trial-ended and Pro extras off, with Shorts still blocked.
  - A trial with 18 days left shows one status line and no price.
  - A lifetime owner sees no Still Pro card.
- **Verification:** `pnpm --filter @still/ext-safari test` passes.

### U18. Chrome and Firefox Still Pro

- **Goal:** the browsers offer the trial and plans on the welcome page, Settings, the Still Pro page and the popup.
- **Requirements:** R2, R5, R7, R8, R11, R13; KTD6, KTD10, KTD17.
- **Dependencies:** U13.
- **Files:** `packages/ext-chromium/entrypoints/options/OptionsApp.svelte`, `InformationalProSettings.svelte`, `entrypoints/first-run/FirstRunApp.svelte`, `packages/core/src/ui/v3/first-run-presentation.ts`, `FirstRun.svelte`, `entrypoints/popup/*`, `entrypoints/background.ts`, `lib/browser-pro.ts`, `lib/browser-pro-page.svelte.ts`, `lib/browser-offer-verdict.ts`, `lib/purchase-wiring.ts`, `lib/firefox-data-guard.ts`, new `lib/trial-start.ts` (own listener), `lib/still-pro-price.ts`, rating files (`lib/rating-card.ts`, `lib/rating-invitation.ts`, rating block in `lib/invitation-background.ts`, `packages/core/src/invitations/rating-*`), `docs/purchase/success.html`, `cancel.html`, `docs/release/03-firefox-amo.md`, tests and Playwright specs.
- **Approach:**
  1. Mount `PurchaseView` at `#still-pro` (KTD10); the price step becomes the plan picker; checkout sends the term.
  2. First-run gains a Pro slot and the trial card with "No payment required"; the sync step loses its Optional tag.
  3. Subscribers get a Manage subscription link from `manage-web-subscription`.
  4. Firefox: the `start-trial` call needs no data grant; a signed-out Try free asks for the email grant inside the click before sending the code, as every Firefox sign-in does; plan checkout keeps the financial grant asked inside the click.
  5. Remove the rating invitation; keep the sync and link invitations.
  6. Add new Pro specs to the `modern-sync` or `paid-tier` Playwright lane by name.
  7. The welcome page applies the E1 holdout variant; the browser subscriber screen shows plan, renewal date, Switch to lifetime and Manage subscription.
- **Test scenarios:**
  - The welcome page shows the trial card; Try free opens the trial sheet and starts the trial.
  - The Settings card for a signed-out person shows Try Still Pro free first.
  - A yearly checkout opens Stripe with the yearly price; a lifetime owner sees no plans.
  - The day-31 card shows Get Still Pro and See plans.
  - The popup never shows the rating invitation and still shows the sync invitation.
  - Firefox Try free for a signed-in account sends no data-permission request; signed out, it asks for the email grant inside the click before sending the code; a plan checkout without the financial grant asks inside the click.
  - The E1 holdout variant shows the welcome page with no trial card.
  - `scripts/bundles/identity.mjs` reports no 2.x difference outside the files KTD17 names.
- **Verification:** extension tests pass; Playwright `modern-sync` and `paid-tier` lanes run the new specs.

### U19. Analytics schema, producers and privacy

- **Goal:** record every offer, click, trial and purchase step per person, within ADR 0004.
- **Requirements:** R15, R17, R18; KTD12, KTD14.
- **Dependencies:** U13.
- **Files:** `packages/core/src/analytics/events.ts`, `client.ts`, `plan.ts`, `packages/core/src/ui/pro-interest-analytics.ts`, producers in `apple-pro-host.ts`, `lib/browser-pro.ts`, `lib/browser-pro-page.svelte.ts`, `packages/ext-safari/lib/safari-v3-runtime.ts`, `supabase/functions/analytics-purchase/posthog.ts`, `analytics-apple-purchase/handler.ts`, `docs/adr/0004-first-party-usage-analytics.md`, `docs/privacy.html`, `apps/apple/Still/Shared (App)/PrivacyInfo.xcprivacy`, `Shared (Extension)/PrivacyInfo.xcprivacy`, `docs/release/store-listing-copy.md`, `packages/ext-chromium/wxt.config.ts`, `scripts/release/purchase-watch.mjs`, analytics tests.
- **Approach:**
  1. New events: `offer_shown {placement, offer, where}`, `offer_tapped {placement, action, where}`, `plan_selected {term, where}`, `trial_started {where}`, `trial_start_failed {reason}`, `manage_subscriptions_opened {reason, where}`, `experiment_exposed {experiment, variant}`.
  2. Widen `paywall_viewed.trigger` with setup_card, popup_card, trial_ending, trial_ended; `sign_in_opened.purpose` with `trial`; envelope `ANALYTICS_PLANS` with trial, monthly, yearly.
  3. Server-authored `purchase_recorded` gains `term`.
  4. Fetch PostHog flags only while sharing is allowed (KTD14), and expose one assigned-variant read to the UI that returns control when sharing is off or flags are unavailable.
  5. Write the ADR 0004 addendum, privacy policy paragraph and store declaration rows in this unit.
  6. The purchase watch learns the new terminal events, a trial-failure check and a split by term.
- **Execution note:** test each event from its real UI producer through the consent-aware path, not from the validator (`docs/solutions/logic-errors/event-schemas-do-not-wire-purchase-analytics.md`).
- **Test scenarios:**
  - Starting a trial from the Apple Still Pro screen sends one `trial_started`.
  - The Settings card impression sends one `offer_shown` per page and no `paywall_viewed settings_card`.
  - An event carrying a `plan` key is rejected by the schema test.
  - With sharing off, no flag fetch and no event is sent.
  - Firefox without `technicalAndInteraction` fetches no flags.
  - `purchase_recorded` for a yearly purchase carries `term: yearly`.
- **Verification:** analytics, privacy and boundary tests pass.

### U20. Experiments, dashboards and lifecycle importer

- **Goal:** the owner can run E1 and E2 and read every funnel and daily total.
- **Requirements:** R15, R16, R17; KTD13, KTD14.
- **Dependencies:** U9, U19.
- **Files:** `scripts/analytics/posthog-config.mjs` (new), `scripts/analytics/experiment-report.mjs` (new), `scripts/analytics/lifecycle-totals.py` (new), `.github/workflows/lifecycle-totals.yml` (new, daily), `docs/release/posthog-analytics.md`, tests beside the scripts.
- **Approach:**
  1. Build agent-operations units 8 and 10: flags, experiments E1 and E2, and dashboards defined as code and applied by plan-then-apply.
  2. Dashboards: offer funnel by placement, trial funnel (offer, sign-in, trial started, converted), plan mix by term, checkout health, and the daily lifecycle series.
  3. The importer reads the U9 view with the read-only role and publishes daily totals; it prints no counts into the repository.
  4. The experiment report states a winner only at significance with the planned sample reached.
- **Test scenarios:**
  - The config plan for E2 creates one flag and one experiment and changes nothing else.
  - The report says "no winner yet" below the planned sample.
  - The importer run twice for the same day publishes the same totals once.
  - A missing day fails the scheduled job instead of publishing zero.
- **Verification:** script tests pass; config and importer run in plan mode with no writes.

### U24. Weekly experiment job

- **Goal:** run E1 then E2 to completion and tell the owner the results, with no owner action.
- **Requirements:** R17; KTD14.
- **Dependencies:** U20.
- **Files:** `scripts/analytics/experiment-manager.mjs` (new), `scripts/analytics/experiment-manager.test.mjs` (new), `.github/workflows/experiment-manager.yml` (new, weekly, `posthog-config` environment with `POSTHOG_CONFIG_KEY`), `docs/release/posthog-analytics.md`.
- **Approach:**
  1. Each week, run the U20 experiment report for the running experiment.
  2. When the planned sample is reached and the primary metric is significant with the guardrail not worse, end the experiment and ship the winning variant to everyone; if 8 weeks pass first, end it and keep the control.
  3. When E1 has ended, start E2 with the same rules; after E2 ends, stop.
  4. Change only the two experiments and their flags; never products, prices or other flags.
  5. Write the weekly summary (state, sample so far, result) to a text card on a private PostHog dashboard, and keep one GitHub issue with a status line and no figures, because the repository is public.
- **Test scenarios:**
  - Below the planned sample, the job changes nothing and the summary says "no winner yet".
  - At the planned sample with a significant winner and a healthy guardrail, the job ships the winner and starts E2.
  - A significant winner with a worse guardrail keeps the control.
  - After 8 weeks with no winner, the job keeps the control and starts E2.
  - After E2 ends, the job makes no further changes.
  - The job refuses to touch any flag not owned by E1 or E2.
- **Verification:** script tests pass; a dry run against PostHog reports the planned action and writes nothing.

### PR3: Release preparation

Waits on: PR2, merge order only; and production state, needed before this group can start: the new products exist in App Store Connect, Stripe and RevenueCat (created by U21's jobs under Owner Approvals).

This group is a separate PR because it cannot start until the products exist in production.

### U23. Publishing packet and owner review

- **Goal:** get one owner approval for everything the public will read, then publish without further questions.
- **Requirements:** R12, R18; Owner Approvals.
- **Dependencies:** PR2 merged.
- **Files:** a private review page (artifact) holding the packet, `docs/privacy.html`, `docs/release/store-listing-copy.md`, App Review notes in `docs/release/`.
- **Approach:**
  1. Sweep every public text for accuracy against the built product: privacy policy, Apple privacy labels and in-app purchase descriptions, Chrome privacy tab, Firefox data-collection answers, each store listing and screenshot caption, the website pages that describe Still Pro, and the App Review notes. Flag anything now wrong (for example "No subscription", a missing trial or subscription, an event the policy does not list).
  2. For each finding, write a suggested fix.
  3. Publish the packet as one private review page: what changes on each store and on the website, before and after, and the device check for Q3.
  4. Send it to the owner and wait for a yes. After the yes, change nothing in it without sending the change.
- **Test expectation:** none -- an owner review step; the sweep's list is the record.
- **Verification:** the owner has approved the packet, and every approved change is in the repository.

### U22. Release preparation

- **Goal:** ship the new versions safely to every store.
- **Requirements:** R19, R20, R21.
- **Dependencies:** PR2, products live, U23 approved.
- **Files:** `scripts/release/sales-list.mjs`, version files through `scripts/release/version.mjs`, `docs/release/store-listing-copy.md`, `docs/release/production-sales-policy.md`, App Review notes in `docs/release/`.
- **Approach:**
  1. Bump versions with the writing version command, which appends sales admissions; run `sales-admission.mjs live` before any submission.
  2. App Review notes explain the account trial (ADR 0008) and that buying needs no account.
  3. Publish the approved packet: the privacy policy on the website, store listings, privacy labels and review notes.
  4. Check that the archived Apple app contains the web setup marker (`OnboardingGate.webD12Marker`), so the presenter switch cannot fall back to the native setup.
  5. Turn on `TRIAL_ENABLED` after PR1 is deployed and before the first store submission, so App Review can start a trial; build admission keeps the route to listed new builds, and the switch stays the kill switch.
- **Test scenarios:**
  - `sales-admission.mjs check` lists every new version.
  - The purchase gate passes, including the subscriptions-in-review check.
- **Verification:** the release checklist in Operational Notes is complete for each store.

---

## Verification Contract

| Gate | Command or check | Applies to |
|---|---|---|
| Lint and types | `pnpm lint`, `pnpm typecheck` | every PR |
| Package tests, one package at a time | `pnpm -r --workspace-concurrency=1 --if-present test` | PR2 |
| Edge functions | `cd supabase/functions && deno lint && deno check */index.ts && deno test` with the CI flags | PR1 |
| Apple verification tests | `apple-access.test.ts` in the `edge-runtime:v1.77.0` image | U6 |
| Database | rehearsal workflows `supabase-*-rehearsal.yml` (never the CLI in the main checkout) | U3, U9 |
| Release scripts | `pnpm test:release` | U2, U19, U21, U22 |
| Swift | `swift test --package-path apps/apple/StillKit`, `apps/apple/scripts/test.sh`, darwin-only core tests on a Mac | U10, U15, U16 |
| Build | `pnpm build` | PR2 |
| Browser end to end | `pnpm exec playwright test --project=fixtures`, plus the `modern-sync` and `paid-tier` lanes | U18 |
| Bundle identity | `scripts/bundles/identity.mjs` on configured 2.x builds | U18, U19 |
| Purchase gate | `purchase-gate.yml` before every release, price, catalog or production deploy | PR1 deploy, PR3 |

## Definition of Done

- Every R1 to R24 has a passing test or a recorded check.
- A schema-1 reply for a lifetime account is byte-identical to today, and an old client never receives a trial or subscription proof.
- No lifetime right can change term or end date in the database.
- The approved canvas copy is pinned by the copy test, and no surface shows a rating prompt.
- Privacy policy, ADR 0004 addendum and every store declaration match the new events.
- `TRIAL_ENABLED` is on before the first store submission, and every new version is on the sales list before it is submitted.
- Dead-end and experimental code from abandoned approaches is removed from the diff.
- ADR 0008 is merged and the origin plan points to this plan.
- The U24 weekly job is scheduled and its dry run shows the right next action.
- U0 showed every ability ok before code started, and the owner approved the U23 packet before any store submission.

## Operational Notes

The implementing session runs these itself under Owner Approvals, in this order:

1. U0 ability check; wait for the owner only if something is missing.
2. Finish the #660 checkout-price deploy, then deploy PR1 to production through the protected workflow, `TRIAL_ENABLED` off.
3. Create the App Store Connect subscription group, monthly and yearly subscriptions (Family Sharing off) and the backup trial purchase held out of review; Stripe recurring prices; the RevenueCat subscription entitlement, products and offering packages. Register each in `config/protected-purchases.json` first.
4. Merge PR2; build every client; send the U23 publishing packet and wait for the owner's yes.
5. Publish the approved packet, bump versions onto the sales list, turn on `TRIAL_ENABLED`, and submit to every store. Verify through the App Store Connect API that both subscriptions are in review with the version.
6. Release when approved: Chrome and Firefox at once, Apple phased over 7 days. If App Review rejects the account trial, turn on the backup and resubmit.
7. Start E1 after release and turn on the U24 weekly job, which runs E1 and then E2 to the end; watch the purchase watch and the daily lifecycle dashboard for the first week and report to the owner.

---

## Appendix

### A1. Approved strings

| Where | String |
|---|---|
| Apple welcome, line 1 | Still removes distractions like YouTube Shorts, Instagram + Facebook Reels and TikTok from Safari. |
| Apple welcome, line 2 | Still does not function inside your YouTube, Instagram, Facebook or TikTok apps. |
| Safari step subheading | To use Still in Safari: |
| Safari step, iPhone and iPad | Open the **Settings** app. / Go to **Apps**, then **Safari**, then **Extensions**. / Turn on **Still** and allow it on YouTube, Instagram, Facebook and TikTok. |
| Safari step, Mac | Open **Safari**, then **Settings**, then **Extensions**. / Turn on **Still**. / Allow it on YouTube, Instagram, Facebook and TikTok. |
| Last setup step heading | Distractions are now cleared away |
| Setup offer card | Want even fewer distractions? / Still Pro blocks the rest of your attention traps. Try it free for 30 days. |
| Free-blocking line (every trial or plan mention) | Free blocking of short video always works for free. |
| Trial button | Try Still Pro free / 30 days · No payment required (browser welcome: No payment required) |
| Apple Settings Pro card description | Block more on Instagram, Facebook and YouTube. |
| Popup Pro card | Block more on Instagram, Facebook and YouTube. Free for 30 days, no payment required. |
| Trial sign-in title | Sign In to try Still Pro for free |
| Trial sign-in body | Enter your email to get a 6‑digit code. No account yet? This creates one. / Your free trial works on every device where you sign in. |
| Trial status | 18 days left, ends 9 Jan (pattern: N days left, ends D Mon) / Works on every device where you’re signed in. |
| Popup trial status | Trial: 18 days left, ends 9 Jan |
| Day 27 | Your trial ends in N days ("1 day" when one is left) / Pro extras will turn off. Free blocking of short video always works for free. |
| Trial can’t start | Still Pro can’t be started right now. / Try again |
| Day 31 | Your free trial has ended. Free blocking of short video always works for free. |
| Browser day-31 card | Get Still Pro / See plans / Restore purchase |
| Plan buttons | Get lifetime · $9.99 / Subscribe · $5.99 a year / Subscribe · $0.99 a month (from the store or server) |
| Apple legal line | Lifetime is a one-time payment. Yearly and monthly renew automatically unless canceled via the App Store settings. Payment is handled by Apple. |
| Browser purchase page lede | Free for 30 days. Then monthly, yearly or lifetime. |
| Subscriber to lifetime (Apple) | Lifetime starts right away. Next, we’ll open Apple’s settings so you can stop your yearly plan. (monthly: "…your monthly plan.") |
| Plan ended | Your plan has ended. Free blocking of short video always works for free. |
| Lifetime owner, Apple plan still renewing, on a browser | Your Apple plan keeps renewing. Stop it in your Apple settings. |
| Two renewing plans after linking | You have two plans that renew. Stop the one you don’t need in its store’s settings. |
| Link-account screen | Use this account to restore Still Pro in other browsers. |
| Browser consent line | By sending the code, you agree that Still uses your email for sign-in, Still Pro and sync. |
| Usage switch | Share usage data / Helps to improve Still. Never shares the websites, pages or videos you visit. |

### A2. Copy and layout rules

- Say plainly what Still does and does not do; one clear benefit per heading.
- App, menu and button names in bold.
- Name the four sites; never "every website", except where quoting Safari's own "Always Allow on Every Website" button, in bold.
- Each card or screen that mentions a trial or plan carries "no payment required" (for the trial) and the free-blocking line once.
- Trial status is one line; no "Nothing is charged" line.
- In Still Pro cards, the button comes first, then the description.
- Send code, Verify code and plan buy buttons are full width and centered.
- Each service name has its logo in line before it.
- No "Optional" tags; no sync line at the end of setup.
- US spelling, no serial comma, no stop on headings, curly apostrophes (house rules).
