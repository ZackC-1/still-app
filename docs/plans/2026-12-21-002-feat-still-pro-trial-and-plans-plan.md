---
title: "Still Pro gains a 30-day trial and monthly, yearly and lifetime plans, with lifetime as the clear choice"
status: draft (mockups with the owner for review; no build work starts before approval)
date: 2026-12-21
owner: "Claude (owner: Zack)"
branch: "claude/pro-offer-plan"
---

# Still Pro gains a 30-day trial and monthly, yearly and lifetime plans

## Outcome

On every supported surface, a person who installs Still:

- keeps free blocking of YouTube Shorts, Instagram and Facebook Reels and the TikTok website, with no
  account, no payment and no time limit;
- is offered Still Pro once at the end of setup, and afterwards from the popup, Settings and any
  locked Pro control;
- can try every Pro extra free for 30 days with one tap and no payment;
- can then buy Still Pro for life (recommended and preselected), or subscribe yearly or monthly;
- sees, on day 31 without a plan, only the Pro extras switch off. Free blocking keeps working.

Everyone who already bought Still Pro, or the 1.x paid tier that restores as Still Pro, keeps lifetime
access to every Pro feature, including features added later, and is never shown a trial or a
subscription.

The goal is Still Pro purchases, chiefly lifetime. Monthly and yearly exist to make lifetime the
obvious deal. Experiments measure what helps, using early-funnel metrics because sales volume is small.

## Owner decisions (21 Dec 2026, chat)

| Decision | Detail |
|---|---|
| Free Still stays free | Short-form blocking on every supported surface, no account, no time limit. |
| Trial and plans | 30-day free trial of Still Pro, then $0.99 a month, $5.99 a year or $9.99 lifetime (US base prices). Lifetime is the goal. |
| Where the offer shows | End of setup (skippable); popups; Settings; locked Pro controls open the offer (issue #650). |
| Card in place of Shorts and Reels | Explore only: find out whether it is allowed and wise. Recommendation below: do not build it. |
| Past buyers | Lifetime access to every Pro feature forever, enforced by `config/protected-purchases.json` and `scripts/release/customer-protection.mjs`. Never weakened. |
| Experiments | Run them on the paywall; Claude reports statistically significant results. |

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
- Mockups for owner review: the Design canvas "Still Pro offer: trial and plans"
  (https://claude.ai/artifact/PLbnKy6vc21nL2G6HCbHtF), built from the Still design system and the
  8 Dec purchase flow board.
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
- every right signs the full Still Pro benefit list for a 30-day token;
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
lifetime is preselected.

| Surface | How the trial starts | Why |
|---|---|---|
| iPhone, iPad and Mac apps | A free non-consumable in-app purchase, "Still Pro 30-day Trial" (`still_pro_trial_30d`, price Free). The app shows the length, what ends and the later prices before Apple's sheet. | The only trial pattern 3.1.1 approves for an unlock that is not a subscription. No account and no payment needed. The Apple ID carries it, so it survives reinstall and reaches the person's other Apple devices through Restore, and it cannot be started twice on one Apple ID. |
| Safari extension (iPhone, iPad, Mac) | Its card opens the Still app on the Still Pro screen. | Extensions may not include purchases or marketing (4.4). Same handoff as today. |
| Chrome and Firefox | A server-issued trial right on the person's Still account. Signed out, Try free opens the existing email-code sign-in first. | Purchases there already need an account. A trial kept only in browser storage could be reset by reinstalling, and the server must stay the authority. Stripe's no-card trial would tie the trial to a subscription plan and create a Stripe subscription per trial, so it is not used. |

Rules for every surface:

- The trial ends exactly 30 days after it starts: Apple from the trial transaction's purchase date,
  browsers from the server's start time. The server issues a trial right with that end date; the
  Apple app also reads the date on the device so the trial ends offline too.
- One trial per person. A browser trial is refused for an account that already holds or used a trial
  or a paid right. An Apple trial is bound to the Apple ID; when it is linked to an account (the
  ADR 0005 link step), that account counts as having used its trial. A person with a new Apple ID and
  a new email could get a second trial; that is accepted for a low-priced extra.
- In RevenueCat the trial product is **not** attached to the Still Pro entitlement, because a
  non-consumable there unlocks forever. The Still server times it out.
- Past buyers and lifetime owners never see the trial. A subscriber never sees it either.
- Buying any plan during the trial ends the trial right at once; the plan's right takes over with no
  gap.

**Fallback if App Review refuses the free trial non-consumable:** add a "1 Month" free introductory
offer to the yearly and monthly subscriptions in App Store Connect, change the Apple paywall to say
what is charged after the month, and keep lifetime with no trial on Apple. This converts better per
trial but pushes people to a subscription instead of lifetime, and it charges people who forget, so it
is the second choice. The server and clients handle both shapes, so only store setup and copy change.

### 2. Day 31 and the notices before it

- Days 1 to 26: a quiet trial bar with days left on the Still Pro screen, in Settings and in the popup.
- From day 27: one trial-ending notice in the app and popup, with Not now. No push notification and
  no email in the first version (no new data processing). Nothing is ever charged because a trial
  ends.
- Day 31: the trial right expires. Pro controls switch off and show an Off pill; the person's Pro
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
| Subscriber buys lifetime | Lifetime right starts at once. Web: the server stops the Stripe renewal at the period end automatically. Apple: Still cannot cancel for them, so the app explains and opens Apple's Manage Subscriptions. |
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
3. **Tokens.** The issuer signs the same Still Pro benefits for every term (one entitlement), with the
   token ending at the earlier of 30 days and the right's expiry.
4. **Products.** Widen the product checks to `still_pro_monthly`, `still_pro_yearly` (one Apple
   subscription group) and `still_pro_trial_30d`, plus the web recurring prices. Each new product is
   added to `config/protected-purchases.json` in the same change, mapped onto the existing Still Pro
   benefit.
5. **Apple.** Verification accepts auto-renewable subscriptions (expiry from the signed transaction)
   and the free trial (price zero allowed only for that product). RevenueCat webhooks for renewal,
   expiry, cancellation and billing problems update only the matching subscription right's expiry.
6. **Stripe.** Web checkout creates `mode: subscription` sessions for the recurring prices and keeps
   `mode: payment` for lifetime. Webhooks extend a subscription right on each paid invoice and end it
   when the subscription ends. Account Settings links to the Stripe Customer Portal to cancel. The
   server refuses a subscription checkout for an account with a lifetime right, and stops an active
   web subscription's renewal when that account buys lifetime.
7. **Shipped clients keep working.** Clients up to the current version accept only offer
   `still-pro-v3`. The sales policy serves each client version the offer body it understands: old
   versions keep the lifetime-only `still-pro-v3` body; versions that ship this work get
   `still-pro-v4` (lifetime, yearly, monthly and trial). The purchase safety gate checks that every
   shipped client's policy grammar parses what production will serve before any policy change.
8. **One trial per person**, recorded on the server (browser trials, and Apple trials once linked).

### 5. Where the offer appears

| Place | Apple apps (iPhone, iPad, Mac) | Safari extension | Chrome and Firefox |
|---|---|---|---|
| End of setup | Last step: "Want even fewer distractions?", Try Still Pro free and an equal-size Not now. Shown once. | n/a | First-run page ends with the same offer beside "You're all set". |
| Popup | n/a | A Still Pro card that opens the app | A Still Pro card: Try free, or the trial bar, or the day-27 and day-31 states |
| Settings | Still Pro screen (plans, trial, Restore) | n/a | Still Pro panel on the Settings page; signed out, buttons say "Sign in to…" |
| Locked Pro control | Tap opens a short sheet: Try free for 30 days, See plans, Not now (fixes #650) | Same sheet; opens the app | Same sheet inside the popup and Settings |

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
experiments. Primary metrics are early in the funnel because purchases are few; purchases and
lifetime share are secondary. Claude reports a result only when PostHog shows it as significant and
the planned sample is reached; otherwise "no winner yet".

| Order | Experiment | Variants | Primary metric | Guardrail |
|---|---|---|---|---|
| E1 | End-of-setup offer | Shown (default) vs not shown (20% holdout) | New installs that start a trial within 7 days | Safari extension or browser extension still active on day 7 |
| E2 | Paywall emphasis | Trial first (default) vs lifetime first (Get lifetime as the main button, trial as a link) | Paywall views that start a trial or a checkout | Share of purchases that are lifetime |
| E3 | Plan order | Lifetime first vs monthly first | Checkouts started that are lifetime | Paywall closes |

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
   constraint and trigger, the union access read, issuer token expiry. Tests: every existing row is
   lifetime; a lifetime row cannot gain an expiry or change term; an expired subscription leaves a
   lifetime right active; token ends at the earlier date. Extend `customer-protection.test.mjs`.
3. **Trials on the server.** Browser trial issue on the account, one per person; Apple free trial
   verification with expiry; trial ended on purchase. Tests for reuse refusals and day-31 expiry.
4. **Subscriptions on the server.** Apple auto-renewable verification and RevenueCat subscription
   events; Stripe subscription checkout, invoice and cancel webhooks, Customer Portal link; refuse
   subscriptions for lifetime owners; stop web renewal on lifetime purchase. Tests per event,
   including out-of-order and repeated webhooks.
5. **Per-version offers in the sales policy.** `still-pro-v4` for new versions only; old versions keep
   `still-pro-v3`; the purchase gate parses every shipped client's grammar against the planned body.
6. **Shared UI.** Still Pro screen with plans and trial, popup cards, locked controls and lock sheet,
   trial bar, day-27 and day-31 states, all strings in `packages/core/src/ui/strings.ts`, prices from
   the store or server. Fixes #650 for the shared paths.
7. **Apple apps.** StoreKit products (two subscriptions, the free trial), end-of-setup step, Manage
   Subscriptions, Restore, Safari handoff. Before submission, ask App Review (submission notes or the
   App Review contact form) whether the free trial non-consumable is acceptable beside subscriptions;
   switch to the fallback if not.
8. **Chrome and Firefox.** First-run offer, Settings panel, popup, checkout modes, sign-in before
   trial or purchase.
9. **Analytics and experiments.** Events above with the ADR 0004 note, privacy policy and store
   declarations; PostHog flags and experiments E1 to E3 (configured only through the PostHog job).
10. **Store and payment setup (owner says yes in chat for each).** App Store Connect subscription
    group, two subscriptions and the trial purchase; Stripe recurring prices; RevenueCat products and
    offering. Each through the agent jobs with the customer-protection check, and each new product
    appended to `config/protected-purchases.json` first.
11. **Release.** New versions added to the production sales list before any store release; release
    jobs as in `docs/release/`.

## Risks

| Risk | Mitigation |
|---|---|
| App Review rejects the free trial purchase beside subscriptions | Ask first; fallback to a 1-month introductory offer is designed in. |
| A subscription change touches a lifetime right | Database constraint and trigger, union access read, customer-protection tests. |
| Old app versions refuse all sales when the policy changes | Per-version offer bodies; the gate parses every shipped grammar first. |
| A webhook arrives late or twice | Idempotent handlers keyed by provider event; expiry only moves to the provider's stated date. |
| Trial abuse with new emails or Apple IDs | Accepted for a low-priced extra; one trial per account and Apple ID. |
| Paywall reads as pushy | Equal-size Not now, no countdowns, billed price shown plainly, nothing charged when a trial ends. |

## Open questions for the owner

1. Approve the plan-free trial (no payment, ends by itself) over a store trial that turns into a
   subscription? Recommended.
2. Approve not building the card in place of Shorts and Reels? Recommended.
3. Is the end-of-setup offer copy on the canvas right ("Want even fewer distractions?")?

## Status and verification

- 21 Dec 2026: product rules updated; this plan drafted; mockup canvas created and waiting for the
  owner's comments. No code, store, payment or production change made.
