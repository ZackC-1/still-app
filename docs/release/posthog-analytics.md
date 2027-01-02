# PostHog usage analytics: setup and operations

Current for Still 2.1, with the V3 differences marked. The decision and its boundaries are
[ADR 0004](../adr/0004-first-party-usage-analytics.md), including its V3 consent section;
the build plan is [2026-09-23 usage analytics](../plans/2026-09-23-001-feat-usage-analytics-plan.md).
Portal state changes; verify it directly before acting. Never put keys in this file, a commit or chat.

## What sends what

| Surface | Sends | Consent |
|---|---|---|
| Chrome extension background | installs (returning or not) with setup complete at install, updates, active days, popup/options events | On by default; switch on the welcome page and in options (V3 has no one-time notice since 2026-10-12; 2.1 showed one) |
| Firefox extension background | the same | On exactly while the optional `technicalAndInteraction` permission is granted (offered in Firefox's install prompt; the settings switch requests or withdraws it); no notice |
| iPhone / Mac app web view | installs or updates, app opened, Mac extension enabled, opens, switch flips (`where: app`), active days, sign-in funnel | On by default; switch in the app (V3 has no one-time notice since 2026-10-12; 2.1 showed one) |
| Safari extension (iPhone / Mac) | setup complete, extension enabled, active days, popup events, under the app's install | Follows the app's switch (V3: the app's App Group permission, read only; nothing before the app has launched once) |
| Supabase `analytics-identify` | the signed-in account's email onto its person, and `account_created` once per new account | Called only while sharing is on |
| Supabase `delete-user` | deletes the account's person and events | Always, with the account |

After a V3 update, a Safari device can keep using Still before the host app first opens and records
the V3 sharing permission. That usage is absent from Safari analytics until the app opens. Allow
for that undercount when comparing Safari activity before and after a release.

In V3 the switch's subtext reads "Helps to improve Still. Never shares the websites, pages or videos
you visit." (ADR 0004, 2026-10-12). It must stay true to the closed event schema.

Three kinds of message reach PostHog:

- **Product events** from the apps and extensions (installed, active, opened, toggles, the sign-in
  funnel; `sharing_turned_off` in 2.1 only, `analytics_choice_made` in V3). Each is checked against `packages/core/src/analytics/events.ts` and
  carries `surface` (chrome, firefox, firefox-android, safari-ios, safari-macos, app-ios,
  app-macos), `store` (ios, macos, chrome, firefox), `device` (phone, tablet, desktop), `app_version` and `signed_in`, so
  Safari on an iPhone, an iPad and a Mac are separate lines in any chart. Switch flips carry
  `where` (popup, options, app).
- **Identity operations** from the apps and extensions. `$identify` links the install to the
  account: it carries Still's install/person ids, the account id, and the same person properties as
  product events (the surface and store in use, the version, the kind of device, and the first-seen
  day or time). It carries nothing else, and it is the only merge Still makes: ids are never
  aliased, and an install's ids never change once made.
- **Server events** from `analytics-identify`: the account's email as a person property, and one
  `account_created` per account, keyed only by the account id.

No page, video, search or free text can be sent, and content scripts (on the sites people visit)
send nothing.

## PostHog project settings (owner)

1. Use the US Cloud project that holds the key in the ignored `packages/*/.env` files.
2. The setup wizard turned on Session Replay, Error Tracking and "Self-driving" (AI) signals. The
   owner keeps Self-driving on (decision 2026-09-23), so the privacy policy discloses that PostHog
   passes usage data to its AI model providers. In the organization's AI settings, opt out of
   PostHog using the data to improve its own AI, which the policy does not permit. Leave Session
   Replay off unless the website adopts it deliberately (see Website below). If the list of AI
   providers in PostHog's subprocessor page changes, update the policy.
3. In project settings, turn on **Discard client IP data**. Every event also carries
   `$geoip_disable`, so no location is derived; the Apple privacy manifests declare no location, and
   the privacy policy says so. Country-level download numbers come from the stores' own reports.
4. Use a personal API key with **project: read** and **person: write**, restricted to this one
   project (not the whole organization). Project read proves the deletion target matches the
   receiving project; person write permits erasure. A wrong project must be refused rather than
   answered with "no person". The current protected switch requires both scopes.

## Historical 2.1 server setup (23 September 2026)

The commands below record the original deployment; they are not current production instructions.
Use the [protected analytics procedure](analytics-subjects-switch-on.md) for current secrets,
function updates, schedule and switch operations. Never run these legacy CLI commands against
production as a shortcut.

That deployment set these on the hosted project (`supabase secrets set --env-file <private file>`; never inline):
`POSTHOG_PROJECT_KEY`, `POSTHOG_HOST` (`https://us.i.posthog.com`), `POSTHOG_API_HOST`
(`https://us.posthog.com`), `POSTHOG_PROJECT_ID`, `POSTHOG_PERSONAL_API_KEY`. It deployed both
functions with the shared import map (without it the hosted bundler rejects the bare
`@supabase/supabase-js` import):

```bash
supabase functions deploy analytics-identify delete-user \
  --project-ref kikpgrreradotvvefdgd --import-map supabase/functions/deno.json
```

The historical check confirmed both were `ACTIVE` with `verify_jwt: true` (`supabase functions list`)
and that an unauthenticated POST to each returned 401. Either function skips its PostHog step quietly when its
settings are missing. Deployed 2026-09-23 (analytics-identify v1, delete-user v18), verified as above.

**Deletion follow-up.** If PostHog is down during an account deletion, the account is still deleted
and the function logs `ANALYTICS DELETION FAILED` with a fixed reason code (`http_5xx`, `http_4xx`,
`http_other`, `network`, `deletion_errors`, `not_queued`, `events_not_queued` or `unknown`). The log never names
the account. An account that never shared usage has no PostHog person: PostHog answers with
`persons_found: 0`, which counts as done, and the function logs the fixed line
`analytics deletion: no person`.

When a failure appears, match it to the account by time, not by searching PostHog for ids:

1. Note the time of the `ANALYTICS DELETION FAILED` line.
2. In the Supabase Auth audit log, find the nearest account-deletion entry at or before the time of
   that line. (Deleting an account can be retried, so the failure line can come later than the
   deletion entry.) The entry gives the deleted account's id. (Check the first time that the hosted
   project records these entries.)
3. In PostHog, open Persons and search for exactly that id. If a person is found by that id, delete
   it, with events. The id itself is the test: account ids are never reused, and an id taken from an
   account-deletion entry can never be someone's live anonymous id. The person may or may not carry
   the `email` property. A person re-created by late events after the deletion, or one whose email
   was never attached, has none, so a missing email is not a reason to keep it. An email that matches
   is only extra confirmation.

> **Warning.** Anonymous analytics ids are random UUIDs too, and most people never sign in. Never
> decide that a person belongs to a deleted account because its id is missing from the accounts
> table: that would delete live, anonymous usage, including ids that current accounts still use.
> Only an exact id taken from an account-deletion entry is a candidate.

A person can also reappear shortly after a successful deletion: events already on their way when the
account was deleted (an offline device, or PostHog's own ingestion delay) can arrive afterwards. The
weekly check below covers that case with the same steps.

**Wrong project.** `persons_found: 0` is also what PostHog returns for a wrong `POSTHOG_PROJECT_ID`
or environment when the personal key can reach that other project. To make that mistake loud, the
personal API key must be scoped to the single project that receives Still's events (step 4 above),
so a wrong id is refused (`http_4xx`). A run of `analytics deletion: no person` lines on every
deletion is the other sign to look for.

**One-time check after setting or changing the PostHog secrets (owner).** Send one test event with
a fresh, made-up distinct id to the project with the project key, wait a few minutes for it to be
ingested, then bulk-delete that distinct id with the personal key and project id the function uses.
The answer must show `persons_found: 1`. If it shows `0`, the function is pointed at the wrong
project or environment; fix the secrets before relying on account deletion.

**Existing accounts.** Accounts created before 2.1 get their email attached the next time a 2.1
surface identifies them. A one-time backfill (list auth users, set each email on its person) needs
the owner's explicit go-ahead because it writes every account's email to PostHog at once.

## Builds

Release builds need `VITE_POSTHOG_KEY` and `VITE_POSTHOG_HOST` in `packages/ext-chromium/.env`,
`packages/ext-safari/.env` and `packages/app-webview/.env`. A blank key ships no analytics and no
switch. Firefox source archives for AMO carry only the explicit allowlist of public values.

## Store declarations (owner, before submitting 2.1)

- **App Store Connect → App Privacy** (both iOS and macOS): add *Usage Data → Product Interaction*
  (Analytics) and *Identifiers → Device ID* (Analytics); add *Analytics* as a purpose on
  *Contact Info → Email Address* and *Identifiers → User ID*. All linked to the user, **not** used
  for tracking. Do **not** declare *Browsing History*: nothing about the sites people visit is
  collected (the per-service "blocking worked" signal was removed for exactly this reason).
- **Chrome Web Store → Privacy practices:** add *User activity* to the collected data, keep the
  existing disclosures, and re-certify the Limited Use statements.
- **Firefox AMO:** the manifest declares the optional permission, and Firefox shows it at install.
  Mention usage data in the listing's privacy section.
- **Chrome Web Store permission justification** for the new `alarms` permission: "Sends
  Still's usage statistics at a random later time, so they never reveal when a supported site was
  visited." It shows no warning to users.
- Confirm **Discard client IP data** is on in PostHog before publishing the privacy policy, which
  states it.
- The privacy policy (`docs/privacy.html`) and homepage wording must be published to
  `stillapp.fit` before or with the store submissions, so every declaration matches.

### V3 canonical purchase analytics follow-up

Before submitting a V3 iOS or macOS build containing canonical purchase/refund reporting, update
App Store Connect → App Privacy → Purchases → Purchase History to include **Analytics** alongside
**App Functionality**. Keep **Linked to you: Yes**, **Tracking: No**, and no browsing-history category.
The two canonical events use the current permitted per-device analytics identity; anonymous history
is not merged into a later signed-in subject. The Apple app manifest declares both purposes; the
Safari extension does not emit these purchase events. Its manifest declares Purchase History for
Analytics because its usage events can carry the device's confirmed plan.

Confirm the final archive's privacy report and publish the matching `docs/privacy.html` notice before
activation. Check [the label table](store-listing-copy.md#4-apple--app-privacy-the-label) and
[Apple's purpose definitions](https://developer.apple.com/app-store/app-privacy-details/).
These are portal/publication follow-ups; source changes alone do not prove they are complete.

## Website

Store links on `stillapp.fit` can carry campaign tags so each store's own dashboard shows the
website's share: `?utm_source=stillapp.fit&utm_medium=website&utm_campaign=<page>` for the Chrome
Web Store and AMO, and `?pt=<provider token>&ct=<page>` for the App Store (the provider token is in
App Store Connect → App Analytics → Campaigns and needs an Admin login). PostHog on the website is
optional; if added, use cookieless mode so no cookie banner is needed, and add it to the privacy
policy's website section first.

## Reading the data correctly

These definitions are the ones to build on. Several events mean slightly different things on
different surfaces, so label every insight with the definition it uses.

- **Installs.** `installed`, broken down by `store`. PostHog counts the first run with sharing on
  (an install with sharing off is counted later, on its real day, once sharing is turned on), so
  expect it to sit below the stores' own download numbers by a steady gap. Compare weekly.
- **Returning person.** Do not rely on the `returning` flag alone; iCloud and browser sync can
  arrive after an install decides. Use a HogQL insight: an `installed` is returning when the same
  person already has an earlier event from a different `$device_id`.
- **First store.** The `first_store` person property is set by whichever device signed in first.
  For "where did this person first install", use the `store` of the person's earliest `installed`
  (HogQL `argMin(properties.store, timestamp)` over `installed`).
- **Setup.** `setup_completed` is at install on Chrome and Firefox (they block from install), and
  the Safari extension's first run on iPhone, iPad and Mac. The Mac app also reports
  `setup_step {step: extension_enabled}`.
- **Active.** One `active` per install per local day, from real use only: opening a Still screen, a
  switch flip, or the content script's nudge when a supported site is opened. A background start by
  itself (a browser restart, the analytics alarm) records nothing. Events recorded from a nudge or a
  background start carry only their day (local midnight) and are sent later, so never read
  hour-of-day from them. When Safari can read an install timestamp from the same day and sharing
  identity, its setup events use one millisecond after that timestamp. An extension that runs
  before Still records the install uses the ordinary day-only timestamp. Historical events keep
  their original timestamps. Use weekly active persons as the headline and daily as a trend.
- **Opens.** `opened {where: popup|options}` is an extension screen; `opened {where: app}` is a launch
  of the iPhone/Mac app, which most people rarely reopen once set up.
- **Still Pro interest.** `locked_switch_tapped {site, switch, where}` records an available lock
  tap on a Still control. `paywall_viewed {trigger: locked_switch, site, switch, where}` also fires
  when that tap opens a separate offer screen: the browser popup, Safari popup or Settings, and
  the iPhone, iPad and Mac app. Browser Settings scrolls to the card on a lock tap. Get Still Pro
  taps report `paywall_viewed {trigger: upgrade_button, where}` once, before any sign-in or handoff.
  The browser Settings card's `settings_card` impression remains separate, and Mac dismissals
  carry the trigger from the corresponding opening.
- **Per-site options.** `site_section_opened {site, where}` records opening a YouTube, Instagram
  or Facebook options row in Still. It excludes closes and rows restored when the screen opens.
- **Browser checkout handoff from 3.1.2.** Under existing usage sharing, Still Settings sends
  `checkout_handoff` with only a fixed `stage` in addition to the usual event envelope.
  `url_ready` means Still accepted a checkout response. `tab_opened` means the browser
  created the tab. Neither proves the page loaded. `tab_failed` means no usable tab,
  `timeout` means the creation deadline elapsed, and `slow` means a non-timeout answer
  took at least eight seconds. A slow attempt can still open. Count each stage separately.
  Chrome User activity and Firefox optional technicalAndInteraction cover these Still UI
  actions. No extra hosts, identifiers, payment data, addresses or page contents are collected.
  Keep the separate purchase-result consent checks below.
- **Browser checkout.** `checkout_returned` reports `success` when a Settings page returns from
  a checkout it opened and Still confirms ownership and the paid result for that exact checkout.
  Other returns are `unknown`. `purchase_completed {purchase_origin: web, product: still-pro-v3}`
  completes the funnel once per operation in the browser session. A later verified observation
  can complete the funnel after an unknown return. The browser may count the same operation if
  another device paid it. Restores, existing access and unrelated purchases do not qualify.
  Firefox needs its optional financial and payment information grant to send either success
  signal. The server's `purchase_recorded` remains the verified sales record.
- **Sign-in drop-off.** Measure it as a funnel, `sign_in_opened → code_requested → signed_in` within
  24 hours. Group device funnels by `$device_id`. Signing in changes the analytics identity,
  so a person-based funnel loses the device across that step. Use `sign_in_opened {purpose: sync|purchase|restore|link}`
  to distinguish the routes. `sign_in_abandoned` only fires when someone presses the sheet's close
  button; a popup that closes because focus moved fires nothing, so it undercounts.
- **Device plan.** `plan` reflects confirmed access when an event is queued: `pro` for purchased
  access, `grandfathered` for legacy protection and `free` for confirmed missing access. It is
  omitted while access is checking, unavailable or otherwise inconclusive. Firefox omits it
  without the optional financial and payment information grant, regardless of the plan.
- **New accounts.** `account_created` is sent by the server once per account created since the 2.1
  launch, when the account first shares usage. Break it down by the person's first store. It counts
  only people who share usage.
- **Opt-out rate.** 2.1: `sharing_turned_off` is sent once when someone turns sharing off with
  Still's own switch (not when Firefox's permission is withdrawn in the add-on manager). V3 sends
  nothing when sharing is turned off, so the opt-out rate cannot be read from events; V3 records
  `analytics_choice_made {choice: share}` when someone turns it back on (with a new anonymous id, so
  that device starts a new person). Read Firefox separately: it is an opt-in sample.
- **Signed-in devices (V3).** A signed-in device reports under its own per-device subject (owner
  decision 50), which carries the account's email as a person property; two devices of one account
  are two persons with the same email. Until `ANALYTICS_SUBJECTS_ENABLED` is on, signed-in devices
  send nothing (their events wait on the device), so V3 numbers undercount signed-in people until
  then. Signed-out use, including everything before a first sign-in, is always reported.
- **Person split at upgrade (V3).** A device upgrading from 2.1 starts a new permission with new
  ids, so its 2.1 person and its V3 person are different people (V3 builds before 2026-10-12 also
  showed the notice again). Do
  not read the upgrade week as new installs: use `updated` (from 2.1) to separate them.
- **When one person counts as two.** Persons are an estimate. Expect some people to appear twice:
  someone who uses Still on Apple and in a browser without ever signing in; someone who signs out on
  a device and keeps using it (a fresh anonymous id, on purpose); a device whose first sync arrived
  after it had already made its own id (ids never change once made, so only a sign-in joins the two);
  and a device that stayed offline through an account deletion. Two people share one person when they share
  a Chrome profile or an Apple ID. Use distinct `$device_id` for install counts and persons for
  people, and treat the gap as the uncertainty.
- **Events before the account is confirmed.** While an extension or the Apple app is still
  confirming who is signed in, new events are held without a person, and nothing is sent. The
  confirmation gives them their person, once, in storage, and sends them. Failed installation or
  attribution remains pending and is retried before a send; a newer account answer cannot erase an
  unfinished forget. An event keeps that person through failed sends until it is delivered or its account is deleted; it is never re-attributed. If
  confirmation never comes (a lookup that keeps failing), those events wait; they are never sent under
  a guessed account. When an account is deleted, or a device learns its session ended, everything
  still waiting under it is dropped before any queued event is sent; if the device's storage refuses
  the drop, or cannot be read, no queued event is sent until it succeeds. In 2.1, the one standalone
  `sharing_turned_off` attempt is separate from the queue: it names the anonymous id once the
  account is forgotten, and is skipped altogether if the forget overtakes it.
- **Installs vs persons.** Shared Chrome profiles and shared Apple IDs merge people; signing out gives
  a device a fresh anonymous id. Chart distinct `$device_id` alongside persons.

## Weekly health checks

- `installed` by store against App Store Connect units and the Chrome/AMO dashboards.
- Persons whose distinct id is an account UUID but have no email (a stuck identify).
- The `code_failed` reason mix: a jump in `network` means the backend.
- The `delete-user` logs for `ANALYTICS DELETION FAILED` and `analytics deletion: no person`, and,
  for every account-deletion entry in the Auth audit log from the past week, the three steps under
  "Deletion follow-up" (search for the exact id from the audit entry and delete any person found by
  it, with or without an email; never infer a deleted account from an id missing from the accounts
  table): a device that was offline during the deletion can
  send events under it until it learns the session ended, and an extension background that receives
  the popup's forget request late (deletion waits at most 5 s for it) can send whatever it had
  queued in between. A forget also cannot survive process termination before storage accepts any
  record of it: the next process drops the account's queued events only if it learns that nobody is
  signed in, and can still send them if a different account is established first. Neither window is
  bounded by the client, and PostHog's ingestion delay adds to it; this check is the remedy. Delete any
  such person.
- PostHog's ingestion warnings: "cannot merge already identified" means an identify was refused.
- Known small inaccuracy: the Apple app keeps its once-a-day and once-ever markers in the web view's
  storage, which iOS can clear under storage pressure; that can repeat an `app_opened` step or an
  `active` for a day.

## Before relying on identity numbers

Run the plan's returning-user checks against the live project with two real devices (iPhone and Mac
on one Apple ID; two computers on one Google account; then sign in on both) and record the results
in the plan: which person survives, whether its email and first store are right, and whether any
ingestion warning appeared.

## The "Still growth" dashboard

Build these insights (all filterable by `store` and by the person property `first_store`):
daily `installed` by `store`; `installed` split by `returning`; the activation funnel
`installed → setup_completed → active` (plus `setup_step` by `step`); the sign-in funnel
`sign_in_opened → code_requested → signed_in` with `code_failed` by `reason` and
`sign_in_abandoned` by `stage`, plus new accounts from `account_created` (sent by the server once per
account); daily and weekly active persons from `active` by `store`; and
retention from `installed` to `active` at week 1 and week 4, split by `first_store`.

## Money questions

RevenueCat never holds money. App Store purchases are paid by Apple (App Store Connect → Payments
and Financial Reports). Web purchases, if any were ever live, would be in the connected Stripe
account. The App Manager API key cannot read sales or finance reports; reading them through the API
needs a key with the Sales and Finance roles.

## Per-device identities and device deletion (V3 activation requires hosted evidence)

Migration 0017 and the `analytics-erasure` function add per-device analytics identities and
"delete what this device shared". Migration 0018 and the matching `delete-user` change make account
deletion record those identities for deletion before the account is deleted. Read the [current activation handoff](../handoffs/2026-10-21-production-payment-activation.md) for dated hosted evidence. Existing secrets/functions runs do not establish schedule or switch activation; protected receipts control that claim.

**Hard gate.** The per-device path in `analytics-identify` stays off until its own setting,
`ANALYTICS_SUBJECTS_ENABLED`, is set to exactly `true`. Setting the database login for it does not
switch it on. Do not set it until all three of these are done:

1. Migration 0018 and the new `delete-user` are deployed and verified. Account deletion then first
   records every per-device identity of the account for deletion, and only then deletes the account.
2. Migration 0017's step that, when an account is deleted, keeps a record of that account's
   per-device identities so they are still deleted from PostHog afterwards, is deployed and its
   check passes (the trigger is present and always enabled, and its body is unchanged).
3. The rehearsal of a deletion through GoTrue itself is green: the "Supabase settings rehearsal"
   run that deletes accounts through GoTrue's admin endpoint and the real `delete-user` handler.

Until then no per-device identity is ever created, so an account deletion cannot leave one behind.

**Second hard gate: the apps and the server switch move together.** Per-device identities may be
connected to an app or extension, and the server switch above turned on, only in a build that
already has the account-bound hold: while someone is signed in and their device has no identity
yet, what they do waits, belongs only to that account, and is thrown away if they sign out or
another account signs in. V3 builds have the hold and are connected (Chrome and Firefox ask from
the settings page or popup, the Apple app at sign-in and launch, the Safari extension reads the
app's identity from the App Group). Until the switch is on they ask, get 503, and keep waiting;
older 2.1 clients never use this path.

**What the owner must do to switch signed-in analytics on** (each an owner-approved protected
deploy step; never the Supabase CLI from a working checkout):

1. Confirm the hard gate above (0017, 0018 and the current `delete-user` deployed and verified, the
   GoTrue deletion rehearsal green).
2. Set the function secrets `ANALYTICS_ERASER_DB_URL` (the eraser login), `ANALYTICS_EVENT_ID_SECRET`
   (at least 32 random characters) and, for the deletion worker, `ANALYTICS_ERASURE_WORKER_TOKEN`.
3. After foundation 0027 and separate reviewed migrations 0028/0029, deploy the final five-route set: `analytics-erasure`, `analytics-identify`, `delete-user`, `analytics-purchase`, `analytics-apple-purchase`. Canonical purchase reporting adds new routes and original-device attribution; source tests do not establish hosted delivery.
4. Schedule the deletion worker (`analytics-erasure`, called with the worker token, every 15
   minutes; see "How often to run the worker"). Without it, deleting an account only records the
   account's per-device subjects for deletion; their PostHog persons and events are deleted when the
   worker runs. Do not switch identities on before the worker is scheduled.
5. After a successful worker run and the project/deletion permission proof, the protected switch sets `ANALYTICS_SUBJECTS_ENABLED=true` and refreshes `analytics-identify`, `analytics-purchase`, `analytics-apple-purchase` and `create-web-checkout`. Use a designated production-channel package/account for acceptance. Test-project packages are deliberately refused identity; there is no separate Supabase sandbox project.

These steps are the four protected operations in
[analytics-subjects-switch-on.md](analytics-subjects-switch-on.md): secrets, functions (which also
deploys the current `delete-user`), the worker schedule, then the switch. Each refuses unless the
steps before it are verified, and none uses the Supabase CLI, the dashboard or the SQL editor. That
page also records the hosted state. There is no separate Supabase sandbox project: "sandbox first"
means the throwaway-database rehearsal every step runs before approval, then a production-channel
check right after switching on, with the one-approval switch-off ready. `analytics-identify` gives
an identity only to a device that sends `projectKeySha256` equal to the digest of the server's
`POSTHOG_PROJECT_KEY`; a test build (events in the PostHog test project) is answered
`{"state": "test_channel"}` and nothing is written, so test-project builds cannot obtain production analytics identities. Designated disposable accounts in production-channel packages are separate internal acceptance checks and must be excluded from launch reporting.

**Historical initial deploy order (do not replay applied migrations).** Deploy and verify 0016 on its own first, then 0017 on its own, then 0018 on its
own, then `delete-user`. The deploy planner refuses to list any two of these migrations together.
`delete-user` is safe to deploy before or after 0018: before it, its new first step simply fails
and the 0017 trigger still records everything. Then the owner sets the database login and the function secrets
(`ANALYTICS_ERASER_DB_URL`, `ANALYTICS_ERASURE_WORKER_TOKEN`, and `ANALYTICS_EVENT_ID_SECRET`, a
random value of at least 32 characters that keeps the "new account" event from being counted twice;
without it that event gets a random id), and deploys the reviewed analytics route set. Each is a separate approved step. Verify the existing worker schedule through its protected receipt and actual successful runs; do not infer it from function deployment.

**Account deletion and the `ANALYTICS CAPTURE DEFERRED` log line.** Once the eraser login is set,
`delete-user` first asks the database to record the account's per-device identities for deletion,
and waits at most 2.5 seconds. If that step fails or runs out of time, the account is still deleted,
and the function logs `ANALYTICS CAPTURE DEFERRED` with a reason of `storage` or `timeout` (never an
id or email). A reason of `config`, logged when the function starts, means the eraser login value
itself is malformed (for example an unencoded `%` in its password); deletion still works, without
this first step, until the value is corrected. Nothing is lost when this happens: the 0017 trigger records the same identities inside
the deletion itself. If the line appears more than occasionally, check the eraser login
(`ANALYTICS_ERASER_DB_URL`) and the database connection pooler. A deletion records an identity twice
when both steps run; that is expected, and PostHog deletion is safe to repeat.

**When a device shows "deleted".** PostHog deletes a person quickly but deletes that person's events
later, in a batch (on weekends for PostHog Cloud). A device is therefore shown "Your shared data has
been deleted." only after a check at least 8 days after PostHog last queued a deletion for it still
finds no one. Until then it shows "Confirming deletion with our providers…". Checks continue for 35 days
in case late events arrive.

**Watching the queue.** Each worker run claims up to 50 due jobs: 10 of them are always the oldest
jobs recorded past the limit below, and the rest go in priority order, signed-in history first. New
deletions are combined into PostHog requests of up to 1,000 ids; every follow-up check is its own
request. A run reports how many jobs and requests it handled, and logs the line
`analytics erasure overdue jobs: N` when any job has failed five times in a row (jobs keep retrying,
at most once a day). A deletion request is never refused for volume: past 200 new device jobs in
any 10 minutes, a job with no signed-in history is still recorded but worked after everything
else, except for its reserved share. Requests are limited per address (per /64 for IPv6), and each
account can add at most five new devices a day, so signed-in priority cannot be manufactured at
scale.

The daily device limit also counts sharing being switched back on: every Share starts a new device
identity, so one account can stop and restart sharing five times a day. After that, that day's
signed-in use on the device waits on the device unattributed and is sent the next day (anything
older than 30 days is dropped).

**How often to run the worker.** At normal volume, a run every 15 minutes is plenty. Each job is
claimed about four times in its life (the first deletion, then checks after 1 day, 8 days and 35
days). At the most the limit allows (200 new jobs every 10 minutes, kept up for weeks) that is
about 80 claims a minute, so keeping up needs a run every 30 seconds; a slower schedule only falls
behind while such a burst lasts, and catches up afterwards.

**Alert on the oldest due job.** Run this read-only query on a schedule and alert when the answer
is more than one hour (it means the worker is not running, or not keeping up):

```sql
select coalesce(max(now() - next_attempt_at), interval '0') as oldest_due
from private.analytics_erasure_jobs
where next_attempt_at <= now() and (lease_until is null or lease_until < now());
```

If the number of due jobs keeps growing, check the PostHog key and project settings first, then
the worker's schedule.

## Canonical purchase reporting coverage

The web canonical purchase slice records `purchase_recorded` and `purchase_refunded` only for
production purchases originally attributed by a consenting device and later reported by that same
origin while sharing remains enabled. A return to a Still screen supplies the fresh permission
check; payment webhooks and restore/access snapshots do not dispatch analytics. Reports carry
stable event IDs and canonical payment/full-refund times. Partial refunds are not reported as a
full reversal. Missing consent, a device that never returns, erased attribution or optional lock
contention can leave events absent. These events describe a **consented subset**, not financial
reconciliation or all sales. Supabase's canonical payment ledger remains the payment record.
Apple coverage is implemented separately; this web slice does not establish Apple completion.

The protected analytics switch also refreshes checkout because it caches original-attribution
configuration. A failed checkout refresh after disabling reporting produces an explicit incomplete
receipt; do not claim collection stopped until the same planned checkout bundle has been refreshed
and read back successfully. See plan003 for prerequisites and recovery evidence.

## Product analyst dashboards and publisher exports

The [acquisition dashboard](https://us.posthog.com/project/624923/dashboard/2447687) compares publisher downloads with observed first runs. The [adoption dashboard](https://us.posthog.com/project/624923/dashboard/2127972) covers setup, active use, feature configuration, optional sign-in, version mix and weekly return. The [upgrade dashboard](https://us.posthog.com/project/624923/dashboard/2242729) follows offer exposure through checkout to a verified sale. Use payment-provider records for total sales and refunds.

- **Usage and versions.** Daily and weekly active identities require the real-use `active` event. Use the device report for distinct reporting installations. The version report assigns each installation to its latest observed version within a store and period. Apple app and Safari version labels 3.0 and 3.0.0 describe the same release.
- **Participation.** Use reporting installations for coverage and active installations for the feature engagement denominator. Enabling sharing explicitly is a separate action. Default-on devices can participate without taking that action. Inactive and opted-out devices cannot report their current preference, and identity rotation can split a device. Dividing participation by cumulative store downloads cannot give a consent rate.
- **Features.** Direct successful changes are counted once per control. Global and site switches have historical data. Individual switches need builds containing the December 2 reporter. Defaults and content blocking can operate without a switch event.
- **Acquisition.** Daily source counts cover Apple total downloads (first downloads and redownloads), Chrome installs (new and returning), and AMO-attributed downloads. Each row retains the publisher's calendar date. Missing rows stay blank. Store regions describe acquisition geography. The app does not derive usage location.

### Refreshing aggregate reports

Use the Still listing in each publisher dashboard. Export daily Apple **Total Downloads → By Device** from App Store Connect, **Installs** from Chrome Web Store, and **Downloaded by Date** from Firefox Add-ons. Keep original files and normalized archives outside Git. Use a new output filename each time. The previous normalized archive retains history outside the new export window.

The import reads the `Installs` column of Chrome's total daily installs CSV. It counts new and returning installs. The imported date is timestamped at UTC midnight, while the app records first runs at the time they happen. Different day boundaries and returning installs, including installs that browser sync may trigger on other devices, could explain some of the gap. Confirm the contribution of each with the original exports before drawing a conclusion.

```sh
python3 scripts/analytics/store-downloads.py \
  --apple "$apple_csv" --chrome "$chrome_csv" --firefox "$firefox_csv" \
  --previous "$previous_archive" --csv "$next_archive" --sql "$downloads_sql"
python3 scripts/analytics/store-regions.py "$chrome_region_csv" > "$regions_sql"
```

Omit `--previous` on the first run. Each publisher is independently optional. For the separate Chrome geography snapshot export **Installs by region**, choosing the full period you want available in that report. Google can attribute fewer installs to a region than appear in its total installs report.

In the production project's SQL editor, compare the generated queries' store totals and date ranges with the source files. Update the existing `still_publisher_downloads` and `still_chrome_store_regions` views in place. Reopen the saved charts and change the dashboard date range to confirm the date filter binds to the report timestamp. The publisher reports are snapshots. New days appear after another import. The product activity and conversion reports update from incoming events.

## Still Pro offers and trials

The **PostHog configuration** workflow manages one private dashboard, **Still Pro · Offer and trial
health**, and two experiment drafts in project 624923. Existing acquisition, adoption and upgrade
dashboards stay in place. The workflow uses the main-only `posthog-config` environment and its
`POSTHOG_CONFIG_KEY`. Scope that personal key to this project. It needs read and write access to
dashboards, insights, feature flags and experiments, plus query read access for experiment results.

### Review and apply a configuration change

1. Dispatch `posthog-config.yml` on `main` in `plan` mode. Choose `dashboards`, `E1`, `E2` or `all`.
   A plan reads the project and prints the proposed operations and a digest. It creates nothing.
2. Check the operation list against the committed definitions in `scripts/analytics/posthog-config.mjs`.
   Dispatch `apply` on the same main revision with the same target and digest. The job checks main,
   recomputes the plan, applies matching changes and reads back the result. A stale digest fails.
3. Open the private dashboard and check that each table loads. Confirm the draft flags are inactive.
   A missing reference, duplicate name, foreign description, publicly shared destination or chart
   attached to another dashboard stops configuration. Inspect the private project and replan after a
   failure. Never paste an API response, key or business figures into a public log or issue.

The job creates a linked flag when it creates a draft. It cannot launch, end or replace a running
experiment. A separate weekly job controls launch and shipment. Configuration can update the owned
dashboard and its charts. It never deletes existing charts. The weekly report edits only the text
card headed **Still Pro weekly experiment summary** and checks that dashboard sharing is off before
and after the edit. Keep dashboard access within the private project.

### Reading the funnels and trends

Every chart counts consenting devices by `$device_id`, because signing in changes the person. The
trial funnels allow one day, the purchase funnels seven and the trial-end funnel fourteen. A funnel
keeps the surface, placement, switch or plan from its first step. `purchase_started` carries the
plan as `term` when the plans screen starts it. An older single-price purchase has no term.
Apple reports `restore_started` and `restore_completed` from this version on, for a Restore tap.
An unresolved check is `pending`. The trial charts stay empty until a build with trials is released.

### Reading the tables

- Offer views and taps use consenting devices by surface and placement. Each device's first view in
  the last 31 days opens a 24-hour window. The denominator includes only completed windows. A tap on
  **Not now** appears in the action table and does not count as proceeding.
- The trial funnel follows the same device and surface from its first trial offer for 24 hours.
  Sign-in is optional for an already signed-in person. Trial taps, sign-in opens for `trial`, fresh
  starts and refusals are separate outcomes after the offer. One device can retry after a refusal.
- The trial-to-paid table follows consenting people who started a trial in the last 90 days and had
  30 full days to buy. It counts an observed `purchase_recorded` at or after the start and before
  expiry, including purchases on another surface. It uses the trial's starting surface. The verified
  purchase has no device ID. A missing consented purchase can reflect a permission change or identity
  change. Use the production cohorts for business totals.
- Checkout health counts devices by event, surface and channel over 31 days. Plan mix counts unique
  event UUIDs for `plan_selected` and verified `purchase_recorded` separately. Only historical verified
  purchases with a missing term count as lifetime. The purchase watch uses a recent selection on the
  same device, build and surface as an estimate for attempts. Selections older than 30 minutes fall
  into the unknown group.
- The two production tables use only holder-free counts. They cover every recorded production
  channel, including devices with usage sharing turned off. They never join to consenting people.
  Daily totals use the UTC day of the event. Cohorts use the UTC day of the trial start. A trial
  ends after 720 hours. The rate becomes visible only after the whole start day has matured and
  there was at least one start. A late buyer is still counted among those who ended without
  converting. Late purchases appear separately and never increase the in-trial conversion rate.

### Lifecycle delivery

Migration 0032 creates `still_lifecycle_reporter` with login disabled. The provisioning and
revocation commands are in the header of `scripts/analytics/lifecycle-totals.py`. Put the dedicated
production session-pooler URL in `STILL_LIFECYCLE_READONLY_DB_URL` in `posthog-config` and make
`SUPABASE_PRODUCTION_PROJECT_REF` and `VITE_POSTHOG_KEY` available as variables. The existing
`POSTHOG_AGENT_KEY` needs Query Read for project 624923. The importer opens a read-only transaction
and assumes `still_lifecycle_reader`. Keep QA and migration credentials out of this environment.

Run **Lifecycle totals** manually with `apply` off after the first covered UTC day closes. A missing
day fails validation. After the preview passes and the totals match the ledger, set the repository
variable `STILL_LIFECYCLE_REPORTING_ENABLED` to `true`. Leave it unset or set it to `false` to pause
scheduled imports. Manual runs still require an explicit `apply` to publish.
The 02:37 UTC schedule publishes yesterday's data and reconciles earlier
covered days for gaps or corrections. It sends `still_lifecycle_daily` by day and channel and
`still_trial_cohort` by start day, using one fixed aggregate identity with person processing off.
A changed total replaces the full event with the same UUID, name, identity and UTC date.
[PostHog merges duplicates asynchronously](https://posthog.com/docs/data/events#event-deduplication).
Each chart takes the latest version of each UUID by `created_at` before it uses the totals.
The six-hour purchase watch reads a separate production cancellation count. Only an alarm or clear
decision reaches the issue writer. An unconfirmed cancellation older than 24 hours raises an alarm.

### Experiment definitions

Only devices that permit usage sharing request an assignment. Firefox also needs
`technicalAndInteraction`. Verified purchase reporting keeps its separate payment permission.
When assignment is unavailable, show the default and send no exposure. The transport adds
`$feature/still-pro-setup-offer` or `$feature/still-pro-paywall-emphasis` to the matching validated
`experiment_exposed` event so PostHog can read its variant. No other flag belongs on that event.

| Experiment | Assignment | Primary outcome | Guardrail |
| --- | --- | --- | --- |
| E1, `still-pro-setup-offer` | 80% control shows the final setup card, 20% holdout omits it | New installs starting a trial within 7 days | Extension still active on day 7 |
| E2, `still-pro-paywall-emphasis` | 50% control leads with the trial, 50% `lifetime_first` leads with lifetime | Trial or checkout started during the paywall visit | Lifetime share of verified purchases |

E1's native PostHog metric starts at setup exposure. The decision report must also check the
first-install window and day-7 extension activity. E2 treats a visit as ending after 30 minutes,
an operating assumption for the analysis. The first trial or checkout start within that window
counts once. The purchase mix guardrail uses verified purchases as its denominator. A missing
denominator supplies no evidence of safety. Neither experiment changes price, plan order or
lifetime preselection. Keep the default until the planned sample, significant result and
guardrail checks pass. After eight weeks without a qualifying winner, keep control.

See the [experiment report](still-pro-experiment-report.md) for the sample and decision rules and the [weekly manager](still-pro-experiment-manager.md) for activation and recovery.
