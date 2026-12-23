---
title: "Still Pro gains a 30-day trial and monthly, yearly and lifetime plans, with lifetime as the clear choice"
status: superseded by the approved build plan
date: 2026-12-21
owner: "Claude (owner: Zack)"
branch: "claude/pro-offer-plan"
---

# Still Pro gains a 30-day trial and monthly, yearly and lifetime plans

Implementation follows the [approved build plan](2026-12-22-1432-feat-still-pro-offer-build-plan.md). This document preserves the original decisions.

## Outcome

On every supported surface, a person who installs Still:

- keeps free blocking of YouTube Shorts, Instagram and Facebook Reels and the TikTok website, with no
  account, no payment and no time limit;
- is offered Still Pro once at the end of setup, and afterwards from the popup, Settings and any
  locked Pro control;
- can try every Pro extra free for 30 days with one tap and no payment;
- can then buy Still Pro for life (recommended and preselected), or subscribe yearly or monthly;
- sees, on day 31 without a plan, only the Pro extras switch off. Free blocking of short videos keeps working.

Everyone who already bought Still Pro, or the 1.x paid tier that restores as Still Pro, keeps lifetime
access to every Pro feature, including features added later. Once Still knows a person owns lifetime
(on the device or on the account), it never shows them a trial or a subscription, and the server
refuses a web subscription checkout for them.

The goal is Still Pro purchases, chiefly lifetime. Monthly and yearly exist to make lifetime the
obvious deal. Experiments measure what helps, using early-funnel metrics so results arrive sooner.

## Owner decisions (21 Dec 2026, chat)

| Decision | Detail |
|---|---|
| Free Still stays free | Short-form blocking on every supported surface, no account, no time limit. |
| Trial and plans | 30-day free trial of Still Pro, then $0.99 a month, $5.99 a year or $9.99 lifetime (US base prices). Lifetime is the goal. |
| Where the offer shows | End of setup (skippable); popups; Settings; locked Pro controls open the offer (issue #650). |
| Card in place of Shorts and Reels | Explore only: find out whether it is allowed and wise. Recommendation below: do not build it. |
| Past buyers | Lifetime access to every Pro feature forever, enforced by `config/protected-purchases.json` and `scripts/release/customer-protection.mjs`. Never weakened. |
| Experiments | Run them on the paywall; Claude reports statistically significant results. |
| Mockup comments (21 Dec 2026, canvas) | Plans listed monthly, yearly, lifetime (lifetime last, still preselected and marked Best value). Copy says what Still Pro blocks. Keep the free Shorts and Reels switches on every Settings card. Say "Free blocking of short videos keeps working". Apple legal line: "Yearly and monthly renew automatically unless canceled via the App Store settings." Change plan when someone switches, automatically wherever the store allows. |
| Setup copy (22 Dec 2026, canvas) | Apple welcome, two lines: “Still removes distractions like YouTube Shorts, Instagram + Facebook Reels and TikTok from Safari.” then “Still does not function inside your YouTube, Instagram, Facebook or TikTok apps.” Safari step subheading: “To use Still in Safari:”, with app and menu names in bold, on iPhone, iPad and Mac. Last setup step heading: “Distractions are now cleared away” (was “You’re set”), iPhone and Mac. The “Settings sync is free and optional” line on that step is removed. Trial card in Settings and on the Still Pro screen: one line “18 days left, ends 9 Jan”; the “Ends … Nothing is charged.” line is removed. Trial sign-in sheet title: “Sign In to try Still Pro for free” (Apple, Chrome and Firefox). Apple Settings Still Pro card follows the Settings sync card layout: button first, then the one-line description, then See plans. Trial button second line: “30 days · No payment required” on every surface. Day-27 Settings card: “Pro extras will turn off. Free blocking of short videos keeps working.” Day 31 everywhere: “Your free trial has ended. Free blocking of short videos keeps working.” Apple subscriber switching to lifetime: “Lifetime starts right away. Next, we’ll open Apple’s settings so you can stop your yearly plan.” Link-account screen: “Use this account to restore Still Pro in other browsers.” (was “You’ll use…”). No usage-data question during setup: sharing stays on by default with the Settings switch (ADR 0004). |
| Trial needs an account (22 Dec 2026, chat) | Sign-in or sign-up is required before the free trial on every surface, Apple included. The trial belongs to the Still account and applies on every surface where the person signs in. Buying a plan on Apple can still skip sign-in (ADR 0005). |

## Context and evidence

- Product rules updated in this branch: [`AGENTS.md`](../../AGENTS.md) product truths,
  [`STRATEGY.md`](../../STRATEGY.md) commercial model and principles, [`CONCEPTS.md`](../../CONCEPTS.md)
  (Still Pro, Still Pro trial), [`docs/PRODUCT.md`](../PRODUCT.md) (approved, not yet built).
- Purchase architecture: [ADR 0003](../adr/0003-entitlement-authority-receipt-and-server.md),
  [ADR 0005](../adr/0005-apple-still-pro-purchase-starts-with-sign-in.md),
  [`docs/monetization-design.md`](../monetization-design.md),
  [`docs/release/purchase-routes-and-secrets.md`](../release/purchase-routes-and-secrets.md),
  [`docs/release/production-sales-policy.md`](../release/production-sales-policy.md).
- Agent jobs and the customer-protection check: [`2026-12-21-agent-operations.md`](2026-12-21-agent-operations.md).
- Analytics privacy: [ADR 0004](../adr/0004-first-party-usage-analytics.md).
- A private read-only audit of the purchase path (kept outside the public repository) lists where the
  server and clients assume a single one-time lifetime product. Its findings that this plan acts on
  are summarized under "What the server assumes today".
- Mockups for owner review: the private Design canvas "Still Pro offer: trial and plans", built from
  the Still design system and the 8 Dec purchase flow board.
- Issue #650: on iPhone and iPad, tapping a locked Still Pro row should open the Still Pro screen.

### Store and payment rules read from the source (21 Dec 2026)

| Source | What it decides for this plan |
|---|---|
| App Review Guidelines 3.1.1 (https://developer.apple.com/app-store/review/guidelines/) | Paid features must unlock with in-app purchase; an app may not use its own unlock mechanism. The one approved free-trial pattern for a non-subscription unlock is a free (Price Tier 0) non-consumable named like "30-day Trial", with duration, what stops working and the later price shown before it starts. |
| Guidelines 3.1.2(a) and (c), Developer Program License Agreement Schedule 2 §3.8(b) | Subscriptions must give ongoing value, last at least 7 days and work on all the person's devices; they may be sold beside one-time purchases. Before asking to subscribe, show the title, length, full renewal price, what it includes, and Terms of Use and Privacy Policy links. Existing buyers must keep what they paid for. |
| Apple subscriptions page and introductory offers help (https://developer.apple.com/app-store/subscriptions/, App Store Connect help "Set up introductory offers") | A free trial on a subscription is an introductory offer, one per customer per subscription group. Allowed lengths include "1 Month" but not "30 days". The billed price must be the most prominent price; the flow must say what is charged after a trial. |
| Guideline 3.1.3(b) | A web (Stripe) purchase may unlock the Apple apps only if the same items are also sold as in-app purchases there. |
| Guidelines 4.4 and 2.5.18 | App extensions "may not include marketing, advertising, or in-app purchases"; display ads stay out of extensions. |
| Stripe Checkout free trials (https://docs.stripe.com/payments/checkout/free-trials) | A trial needs `mode=subscription` with `subscription_data.trial_period_days`; a no-card trial uses `payment_method_collection=if_required` and `trial_settings.end_behavior.missing_payment_method=cancel`. A one-time (lifetime) price is a separate `mode=payment` session and cannot have a Stripe trial. The Customer Portal handles cancel. |
| Chrome Web Store program policies: Ads, Quality guidelines FAQ (https://developer.chrome.com/docs/webstore/program-policies/) | Ads next to a third-party site need disclosure, clear attribution, no interference and no imitation of native content; the FAQ says ad injection cannot be bundled with other functionality. Self-promotion is not defined either way. |
| Firefox Add-on Policies §1.1 and §7 (https://extensionworkshop.com/documentation/publish/add-on-policies/) | Content injected into web pages must be labelled as from the add-on; a change to web content unrelated to the main purpose must be disclosed in the listing and opt-in (off by default). |
| RevenueCat entitlements (https://www.revenuecat.com/docs/getting-started/entitlements) | A subscription keeps the entitlement active only for its term; a non-consumable unlocks it with no end. |

Not verified from a primary source: whether App Review accepts the free 30-day-trial
non-consumable in an app that also sells subscriptions (3.1.1 describes it for non-subscription
apps). Work unit 7 asks App Review before the build that needs it is submitted, and the design keeps
a fallback (below).

### What the server assumes today

The server and shipped clients understand only one-time lifetime purchases. A subscription sold
today would charge and grant nothing:

- access rights accept only the `still_pro_v3` and `still_sync` products and have no term or expiry;
  only a refund removes a right;
- Apple verification accepts only the `still_pro_v3` non-consumable with a price above zero;
  RevenueCat handling accepts only one-time purchases with revenue above zero;
- web checkout creates only `mode: payment` sessions for one fixed price and amount, and the
  checkout configuration fingerprint includes that amount;
- every right signs the full Still Pro benefit list for a 30-day token, and every client (and the
  issuer) refuses a token whose end is not exactly 30 days after its verification time
  (`packages/core/src/entitlement/access-proof.ts`, `access-policy.ts`, `native/bridge.ts`,
  `AccessProof.swift`, `AppleRightBinding.swift`, `access-issuer.ts`);
- Apple rights are keyed by the original transaction id and a refunded transaction can never be
  restored; for a subscription, renewals and resubscribes share that id;
- web checkout uses Stripe Managed Payments and imports each receipt into RevenueCat
  (`managed-checkout.ts`), with a fixed amount compiled in;
- the browser price label (`ext-chromium/lib/still-pro-price.ts`), the native bridge's accepted
  package (`$rc_lifetime` in `native/bridge.ts`), the sales offers list (`SALES_OFFERS`,
  `ProductPolicy.swift`) and the analytics `product` values (`events.ts`) all assume the one
  lifetime product;
- `config/protected-purchases.json` and `customer-protection.mjs` accept only benefits with term
  `lifetime`;
- shipped clients accept only the offer id `still-pro-v3` compiled into them, so a production sales
  body that names a new offer can make shipped clients refuse all sales.

The in-flight branches `claude/purchase-safety-gate` (a purchase check that every release and price
job runs, plus a purchase-failure watch) and `claude/server-multi-price` (several web lifetime prices
at once, no stranded checkouts) land before any work unit below that touches the server.

## Decisions, with the recommendation for each

### 1. How the trial works on each surface

**Recommendation: one Still Pro trial per person, with no payment, that ends by itself after 30
days. It is not tied to a plan.** Lifetime is what we want people to buy, and a store trial on a
subscription turns into that subscription by default. A plan-free trial ends in a choice where
lifetime is preselected. The plans are listed monthly, yearly, lifetime (owner decision), so lifetime
reads as the last and best step; it stays preselected and marked Best value.

| Surface | How the trial starts | Why |
|---|---|---|
| iPhone, iPad and Mac apps | A server-issued trial right on the person's Still account, as on the browsers. Try free opens the email-code sign-in, which also creates an account; there is no skip link and no Apple sheet. Already signed in, Try free starts the trial at once. | Owner decision (22 Dec): one trial per account that follows the person to every surface. The trial is free and account-based, so no payment passes outside Apple; the paid plans stay in-app purchases. See the App Review risk below. |
| Safari extension (iPhone, iPad, Mac) | Its card opens the Still app on the Still Pro screen. It reads access from the App Group as today, and must itself honor the end date of a trial or subscription right while offline. | Extensions may not include purchases or marketing (4.4). Same handoff as today. |
| Chrome and Firefox | The same server-issued trial right on the person's Still account. Signed out, Try free opens the existing email-code sign-in first. | Purchases there already need an account. A trial kept only in browser storage could be reset by reinstalling, and the server must stay the authority. Stripe's no-card trial would tie the trial to a subscription plan and create a Stripe subscription per trial, so it is not used. |

Rules for every surface:

- The trial ends exactly 30 days after the server starts it, on every surface. Each client keeps
  the end date from its token, so the trial also ends offline. On Apple the app writes the end date to
  the App Group so the Safari extension honors it.
- One trial per account. The server refuses a trial for an account that already holds or used a
  trial or a paid right, and for an account linked to an Apple purchase. A person with a new email
  could get a second trial; that is accepted for a low-priced extra.
- Signing in on another surface brings the running trial there; signing out removes it from that
  surface only.
- In the first submission the trial has no store product; it comes only from the account's server
  right. The backup below adds one on Apple if App Review asks for it.
- Restore stays a store action and never starts or restores a trial; signing in brings the trial back.
- Family Sharing is off for the trial and for both subscriptions at first. The lifetime product keeps
  its current family-shared behavior.
- Past buyers and lifetime owners never see the trial. A subscriber never sees it either.
- Buying any plan during the trial ends the trial right at once; the plan's right takes over with no
  gap.

**App Review backup (owner decision, 22 Dec): the Apple free trial in-app purchase.** Guideline
5.1.1(v) says an app must not require an account for features that are not account-based, and 3.1.1
names a free "30-day Trial" in-app purchase as the approved trial for an unlock that is not a
subscription. The first submission ships the account trial alone and explains in the review notes
that it is a free, account-based right on every device. If App Review refuses it, the backup ships
on Apple only:

- Sign-in stays required, and the trial stays one per account and follows the account.
- After the code step, the Apple app shows Apple's sheet for a free non-consumable, "Still Pro
  30-day Trial" (`still_pro_trial_30d`, price Free), before the trial starts.
- The app sends the verified transaction to the server, which starts the account's trial right. The
  account stays the authority: the trial ends 30 days after it starts on every surface, the product is
  never attached to the RevenueCat Still Pro entitlement, and the app's ownership scans treat it as a
  30-day right, never lifetime.
- The server refuses a second trial for an account that used one, and for a trial transaction already
  bound to another account.
- The product is created in App Store Connect with the other products, but stays out of the
  submission until it is needed. The server and app code for it ship behind a flag in the first
  release, so the backup is a store and flag change, not a new build.

### 2. Day 31 and the notices before it

- Days 1 to 26: a quiet trial bar with days left on the Still Pro screen, in Settings and in the popup.
- From day 27: one trial-ending notice in the app and popup, with Not now. No push notification and
  no email in the first version (no new data processing). Nothing is ever charged because a trial
  ends.
- Day 31: the trial right expires. Pro controls switch off and show the Pro pill again; the person's Pro
  choices are kept, so buying turns them straight back on. Shorts, Reels and TikTok stay blocked. One
  card says the trial has ended and offers the plans, lifetime first.
- The access token a device holds ends at the earlier of its usual 30-day validity and the right's end
  date, so day 31 does not wait for a token refresh.

### 3. Plans and what happens to existing buyers

| Situation | Result |
|---|---|
| Past buyer (Still Pro or 1.x tier) | Lifetime screen: "You have Still Pro for life". No trial, no subscription offer, ever. |
| Lifetime buyer from now on | Same as above. |
| Subscriber | Sees their plan and renewal date, Switch to lifetime and Manage subscription. |
| Subscriber buys lifetime | Lifetime right starts at once, on every surface, with no action from the person. Web: the server cancels the Stripe renewal automatically (whether to refund unused time is an owner decision). Apple: no app may cancel a person's subscription, so right after the purchase Still opens Apple's subscription screen inside the app (iPhone and iPad) or the App Store subscriptions page (Mac), and keeps a reminder on the Still Pro screen while a renewal is still on. |
| Subscriber switches monthly and yearly | Automatic. Apple handles both directions inside one subscription group (upgrade at once with a prorated refund, downgrade at the next renewal); the server follows Apple's notices and access never gaps. Web: Stripe changes the price on the same subscription. |
| Lifetime owner tries to subscribe | Refused by the server and never offered by clients. |
| Subscription ends (cancelled, lapsed or refunded) | Only that subscription right ends. A lifetime right on the same account is never touched. |

The lifetime price stays $9.99 (US base). Apple, Stripe and RevenueCat show local prices; clients
read the price from the store or the server and never compile one in. The paywall shows the billed
price most prominently; any per-month figure is smaller (Apple rule).

### 4. Server and database changes

All of these keep shipped versions working and are covered by tests before any store or payment
change:

1. **Terms and expiry on rights.** Add `term` (`lifetime`, `subscription`, `trial`) and `expires_at`
   to access rights. Every existing row becomes `lifetime` with no expiry. A database constraint
   requires a null expiry for `lifetime`, and a trigger refuses any later change of a lifetime row's
   term or expiry, so a bug cannot shorten a past buyer's access. Only a refund can still end a
   lifetime right, as today.
2. **Expiry removes only its own right.** Access is the union of current rights. An expired
   subscription or trial right is ignored; it never revokes, edits or hides a lifetime right.
3. **Tokens.** Clients today refuse any token that does not end exactly 30 days after verification,
   so the plan does not change the existing token. It adds a versioned token grammar that only new
   clients understand, with the end at the earlier of 30 days and the right's expiry. Old clients keep
   getting `still-pro-v3` tokens for lifetime rights only; an account that holds only a trial or a
   subscription gets no Pro token on an old client (that client also never sold it).
4. **Products.** Widen the product checks to `still_pro_monthly`, `still_pro_yearly` (one Apple
   subscription group), plus the web recurring prices. The trial is a server right (`trial`) on the account. The
   backup `still_pro_trial_30d` is accepted only to start that right (price zero, one per account,
   never lifetime). Each new product is
   added to `config/protected-purchases.json` in the same change, mapped onto the existing Still Pro
   benefit.
5. **Apple.** Verification accepts auto-renewable subscriptions (expiry from the signed transaction)
. Subscription refunds are recorded
   per transaction, so a refunded renewal ends that period and does not block the subscription
   forever (lifetime keeps today's rule). Upgrades between monthly and yearly follow Apple's
   `isUpgraded` flag. During Apple's billing grace period access continues; during billing retry
   without grace it ends at the stated expiry. RevenueCat webhooks for renewal, expiry, cancellation
   and billing problems update only the matching subscription right's expiry.
6. **Web (Chrome and Firefox).** Checkout today uses Stripe Managed Payments and imports receipts into
   RevenueCat. First confirm from Stripe's documentation that Managed Payments supports subscriptions
   and a cancel page for the customer; if it does, keep one authority (the existing Managed Payments
   and RevenueCat path) and add `mode: subscription` sessions for the recurring prices beside
   `mode: payment` for lifetime. If it does not, decide with the owner before building a second path.
   Either way: a subscription right is extended on each paid period and ended when the subscription
   ends; Settings links to the cancel page; the server refuses a subscription checkout for an account
   with a lifetime right and stops an active web renewal when that account buys lifetime. The
   seven-day voluntary web refund window applies to a subscription's first payment.
7. **Shipped clients keep working.** Clients up to the current version accept only offer
   `still-pro-v3`. The sales policy serves each client version the offer body it understands: old
   versions keep the lifetime-only `still-pro-v3` body; versions that ship this work get
   `still-pro-v4` (lifetime, yearly, monthly and trial). The purchase safety gate checks that every
   shipped client's policy grammar parses what production will serve before any policy change.
8. **One trial per person**, recorded on the server (browser trials, and Apple trials once linked).
   Account deletion removes the trial record with the account, so a deleted and recreated account can
   try again; keeping a record after deletion would need a privacy-policy change and is not proposed.
   `export-user-data` includes trial and subscription rights.
9. **Customer protection for new terms.** Extend `config/protected-purchases.json` to a schema that
   gives each item its own term (`lifetime`, `subscription`, `trial`), and extend
   `customer-protection.mjs` and its tests so subscription and trial products can be registered
   without being recorded as lifetime, while every lifetime rule stays as strict as today.
10. **Client constants.** Replace the compiled price, the `$rc_lifetime`-only package check, the
    single sales offer and the analytics `product` values with versioned, server- or store-supplied
    values in the new clients.

### 5. Where the offer appears

Every screen keeps today’s production layout (Still 3.1). Only the Still Pro parts change; the locked-row pill becomes a blue lock with “Pro” (owner review, 21 Dec 2026).

| Place | Apple apps (iPhone, iPad, Mac) | Safari extension | Chrome and Firefox |
|---|---|---|---|
| End of setup | The last step (“You’re set”) gains one Still Pro card with Try Still Pro free; Open Safari stays the main button, so the offer is easy to skip. Shown once. | n/a | The welcome page that opens after install gains the same card, with the site icons, under the setup steps. |
| Popup | n/a | A Still Pro card that opens the app | A Still Pro card: Try free, or the trial bar, or the day-27 and day-31 states |
| Settings | Still Pro screen (plans, trial, Restore) | n/a | Still Pro panel on the Settings page; signed out, buttons say "Sign in to…" |
| Locked Pro control | Tap opens the Still Pro screen (fixes #650) | Opens the Still app on the Still Pro screen | Popup: opens the Still Pro section of Settings, as today; Settings: scrolls to it |

### 6. A Still Pro card in place of removed Shorts and Reels

**Recommendation: do not build it.**

- **Safari (iPhone, iPad and Mac), where most people use Still:** guideline 4.4 bars marketing and
  purchases inside extensions. A card that sells Still Pro inside YouTube, Instagram or Facebook would
  break it and could put the whole app at risk in review.
- **Chrome:** the store's FAQ says ad injection cannot be bundled with other functionality. A
  reviewer could read Still's own promotion on someone else's page as an injected ad and remove the
  extension, which is the main desktop channel.
- **Firefox:** allowed only if clearly labelled as Still's and switched off by default, which removes
  most of the reach.
- **Trust and privacy:** people install Still to remove prompts from these pages. Showing a new one
  where a Short was breaks the "remove the invitation" promise in `STRATEGY.md`. A once-a-day limit
  needs a per-device record of page visits, which is close to what ADR 0004 rules out sending, even if
  it stays on the device.

The only low-risk version is card A on the canvas, a quiet "Still removed Shorts here" note with no
selling. It adds little and still changes the page, so it is not recommended either. The money is
better spent on the places above, where the person is already looking at Still.

### 7. Experiments

Run one experiment at a time, only on devices with usage sharing on, using PostHog feature flags and
experiments. Primary metrics are early in the funnel so results arrive sooner; purchases and lifetime
share are secondary. Every variant keeps the owner's plan order (monthly, yearly, lifetime) and keeps lifetime preselected and marked as the recommended plan. Claude reports a result only when PostHog shows it as significant and
the planned sample is reached; otherwise "no winner yet".

| Order | Experiment | Variants | Primary metric | Guardrail |
|---|---|---|---|---|
| E1 | End-of-setup offer | Shown (default) vs not shown (20% holdout) | New installs that start a trial within 7 days | Safari extension or browser extension still active on day 7 |
| E2 | Paywall emphasis | Trial first (default) vs lifetime first (Get lifetime as the main button, trial as a link) | Paywall views that start a trial or a checkout | Share of purchases that are lifetime |

The flag call sends only the existing analytics identity and the flag key; no page, video or search.
This needs the same ADR 0004 privacy note and store declaration check as new events.

### 8. Analytics changes

New events in the closed schema, each with an ADR 0004 privacy note, privacy policy update and
matching store declarations in the same pull request:

- `offer_shown` with `placement` (`setup`, `popup`, `settings`, `locked_control`, `trial_ending`,
  `trial_ended`) and `experiment_variant`;
- `trial_started` with the surface;
- `plan_chosen` with `plan` (`lifetime`, `yearly`, `monthly`);
- a `term` property on the existing server-authored `purchase_recorded`.

None carries a page, video, search, site visit or the control's name beyond the fixed list above.

## Scope

### In scope

The product rules, this plan, the mockup canvas, and after owner approval the work units below.

### Out of scope

- The card in place of Shorts and Reels (recommended against).
- Push notifications or emails about the trial.
- Changing the free tier or anything a past buyer has.
- Android.
- Any store, payment or production change without the owner saying so in chat for that change.

## Work units (small pull requests, in order, after owner approval)

Each goes through plan, work, PR, review, fixing review findings and merge, with the purchase safety
gate passing. No sales, download or conversion numbers go in any of them.

1. **Product rules and plan** (this branch). Files: `AGENTS.md`, `STRATEGY.md`, `CONCEPTS.md`,
   `docs/PRODUCT.md`, this plan. Verification: docs review; no code changes.
2. **Terms and expiry in the database.** Migration adding `term` and `expires_at`, the lifetime
   constraint and trigger, the union access read, the versioned token grammar (old grammar
   unchanged), and the per-item term in the customer-protection registry. Tests: every existing row is
   lifetime; a lifetime row cannot gain an expiry or change term; an expired subscription leaves a
   lifetime right active; old clients get byte-identical lifetime tokens and none for trial-only
   accounts; new tokens end at the earlier date. Extend `customer-protection.test.mjs`.
3. **Trials on the server.** Browser trial issue on the account, one per person; Apple free trial
   verification with expiry; trial ended on purchase. Tests for reuse refusals and day-31 expiry.
4. **Subscriptions on the server.** Apple auto-renewable verification and RevenueCat subscription
   events; Stripe subscription checkout, invoice and cancel webhooks, Customer Portal link; refuse
   subscriptions for lifetime owners; stop web renewal on lifetime purchase. Tests per event,
   including out-of-order and repeated webhooks.
5. **Per-version offers in the sales policy.** `still-pro-v4` for new versions only; old versions keep
   `still-pro-v3`; the purchase gate parses every shipped client's grammar against the planned body.
6. **Shared UI.** Still Pro screen with plans and trial, popup cards, locked controls,
   trial bar, day-27 and day-31 states, all strings in `packages/core/src/ui/strings.ts`, prices from
   the store or server. Fixes #650 for the shared paths.
7. **Apple apps.** StoreKit products (two subscriptions), the trial sign-in with no skip link,
   end-of-setup step, Manage Subscriptions, Restore, Safari handoff. Explain the account-based trial in
   the review notes; the trial purchase backup ships behind a flag, off.
8. **Chrome and Firefox.** First-run offer, Settings panel, popup, checkout modes, sign-in before
   trial or purchase.
9. **Analytics and experiments.** Events above with the ADR 0004 note, privacy policy and store
   declarations; PostHog flags and experiments E1 and E2 (configured only through the PostHog job).
10. **Store and payment setup (owner says yes in chat for each).** App Store Connect subscription
    group, two subscriptions and the backup trial purchase (held out of review); Stripe recurring prices; RevenueCat products and
    offering. Each through the agent jobs with the customer-protection check, and each new product
    appended to `config/protected-purchases.json` first.
11. **Release.** New versions added to the production sales list before any store release; release
    jobs as in `docs/release/`.

## Risks

| Risk | Mitigation |
|---|---|
| App Review rejects the required sign-in before the Apple trial (5.1.1(v)) | Review notes explain the trial is a free, account-based right on every device; purchases still skip sign-in; backup: Apple's free trial in-app purchase after sign-in, behind a flag. |
| App Review says the server trial unlocks paid features outside in-app purchase (3.1.1, which names a free "30-day Trial" in-app purchase as the approved pattern) | Backup: Apple's free trial in-app purchase after sign-in, behind a flag, with the account as the authority. |
| A subscription change touches a lifetime right | Database constraint and trigger, union access read, customer-protection tests. |
| Old app versions refuse all sales when the policy changes | Per-version offer bodies; the gate parses every shipped grammar first. |
| A webhook arrives late or twice | Idempotent handlers keyed by provider event; expiry only moves to the provider's stated date. |
| Old clients mishandle new tokens | Old grammar kept byte-identical; new grammar only for new versions; trial-only accounts get no old-grammar token. |
| A refunded subscription renewal blocks the subscription | Per-transaction refunds for subscriptions; lifetime refund rule unchanged. |
| Trial abuse with new emails | Accepted for a low-priced extra; one trial per account. |
| Paywall reads as pushy | Equal-size Not now, no countdowns, billed price shown plainly, nothing charged when a trial ends. |

## Open questions for the owner

1. Approve the plan-free trial (no payment, ends by itself) over a store trial that turns into a
   subscription? Recommended.
2. Approve not building the card in place of Shorts and Reels? Recommended.
3. Is the end-of-setup offer copy on the canvas right ("Want even fewer distractions?")?
4. When a web subscriber buys lifetime, refund the unused part of their subscription? Not
   recommended for the first version: cancelling the renewal is enough and keeps it simple.

## Status and verification

- 21 Dec 2026: product rules updated; this plan drafted and reviewed once independently against the
  code (token grammar, Apple refund keying, protection registry terms, Managed Payments, Apple
  ownership scans, Family Sharing, grace period, deletion and client constants added); mockup canvas
  created and waiting for the owner's comments. No code, store, payment or production change made.
- 21 Dec 2026: owner's seven canvas comments applied (plan order, blocking wording, free
  Shorts and Reels switches kept, free-blocking wording, Apple legal line, automatic plan changes);
  experiment E3 dropped because the owner chose the order.
- 21 Dec 2026: owner asked that every mockup start from the live product. The canvas was rebuilt
  from the production screen code of Still 3.1 (Firefox 3.1.2, iPhone and Mac 3.1.0), with only
  the Still Pro parts added; the lock sheet was dropped in favour of the existing Still Pro screens.
- 21 Dec 2026: owner asked to see the whole app and how every screen flows. The canvas now holds
  every production screen per surface (iPhone, iPad, Mac, Safari, Chrome, Firefox), tagged today,
  changed, new or Apple’s or Stripe’s own, with a flow map per surface and linked buttons. Two
  findings for the build: (1) on Apple the trial starts from today’s optional sign-in sheet, with
  “Try without an account”, as purchases do (ADR 0005); (2) four shipped strings say “No
  subscription” or “One-time purchase … No subscription” (Apple Settings Still Pro card and the
  browser purchase page lede) and must change in the same release that adds the plans.
- 22 Dec 2026: owner's setup-copy comments applied to the canvas (welcome text, Safari step
  subheading, bold names). The “Help improve Still?” screen was shown by mistake: the 3.1 Apple apps
  skip it (no approved purposes are wired), so setup is three steps; the canvas now matches. Open
  copy point: the Safari step says “allow it on YouTube, Instagram, Facebook and TikTok” in place of
  “every website”, which mirrors Safari’s “Always Allow on Every Website” button; confirm the iOS 27
  Settings wording on a device before release. Mac setup and the in-app help text use the same
  strings and change with them.
- 22 Dec 2026: owner asked that the direction of the setup and trial comments be applied to the
  screens not yet reviewed. Direction taken from the comments: say plainly what Still does and does
  not do; one clear benefit per heading; app, menu and button names in bold; name the four sites,
  never “every website”; repeat “no payment required” and “Free blocking of short videos keeps
  working” wherever a trial or plan is mentioned; one line for trial status; text below the button
  in Still Pro cards, as in Settings sync; fewer lines and no setup friction. Applied across iPhone,
  iPad, Mac, Chrome and Firefox: the Safari setup notice in Settings, Safari’s permission hint, the
  browser pin and permission steps, every Still Pro card and popup line, the trial and plan
  captions, restore and error lines, and the purchase page lede (“Free for 30 days. Then monthly,
  yearly or lifetime.”). Placeholder consent cards in the design fixtures are shown as the shipped
  “Share usage data” switch, on by default (ADR 0004); no setup step asks about usage data.
- 22 Dec 2026: owner decision: the free trial needs sign-in or sign-up on every surface and follows
  the account to every surface. The Apple trial purchase and Apple's trial sheet are removed; the
  trial is a server right on all surfaces. Canvas: iPhone trial sign-in (I5) has no skip link and
  says the code also creates an account; I6 is now the code step; Mac has its own trial sign-in and
  code (M16, M17); trial cards say "Works on every device where you're signed in." Buying on Apple
  keeps "Buy without an account". Owner page edits to the welcome card (no Optional tag, "your
  attention traps", centered price line) carried to the matching cards.
- 22 Dec 2026: owner chose Apple's free trial in-app purchase as the App Review backup (in place of
  the 1-month introductory offer). Built behind a flag, product created but held out of review.
- 22 Dec 2026: owner wording: the free-blocking line is “Free blocking of short video always works
  for free.” on every surface (replaces “Free blocking of short videos keeps working.”). Browser
  welcome trial button second line: “No payment required”.
- 22 Dec 2026: owner: remove the rating invitation ("Enjoying Still?", Rate Still / Not now) from the
  Chrome and Firefox popup. Removed from the canvas. Open: whether the Apple apps' review prompt
  (`RatingPrompt.swift`) goes too. The browser Still Pro card no longer has the "Sign in with your
  email first" line.
- 22 Dec 2026: browser sign-in consent line (`purchaseNotice` in `packages/core/src/ui/strings.ts`)
  proposed shorter: “By sending the code, you agree that Still uses your email for sign-in, Still Pro
  and sync.” It stays visible beside Send code, whose click is the consent; the AMO runbook's tick-box
  fallback is unchanged. Awaiting owner sign-off.
- 22 Dec 2026: owner: the Send code and Verify code buttons on every sign-in sheet are full width
  and centered, matching the email field.
- 22 Dec 2026: owner: the browser Still Pro page shows each service's logo in line before its
  "Blocking Options" heading, as the Apple Still Pro screen does. The plans sheet buy button is full
  width and centered. The browser day-31 card shows Get Still Pro with a See plans link (Restore
  purchase kept; the owner has not yet said whether it stays).
- 22 Dec 2026: the full build plan is `docs/plans/2026-12-22-1432-feat-still-pro-offer-build-plan.md`. It supersedes this plan's work units and server section where they differ; this plan stays the record of owner decisions.
