# Still product specification — 2.x shipped, V3 direction approved

Status: current reference for shipped 2.x behavior (reviewed September 14, 2026), with the approved
V3 direction incorporated October 6, 2026. [STRATEGY.md](../STRATEGY.md) defines product direction;
[the release record](release/history/2026-09-14-release-status.md) distinguishes submitted artifacts,
public availability and verification. Per-release records live in
[release/history/](release/history/). This specification describes behavior, not store approval.

## Included functionality

Still removes short-form video from supported websites. All four services and optional settings
sync are free in this release. Blocking requires neither an account nor a purchase. There is no
promise of permanent pricing.

| Service | Behavior while enabled |
|---|---|
| YouTube | Remove Shorts shelves and entry points; open direct Shorts links in the normal watch player. Preserve ordinary videos, search and navigation. |
| Instagram | Remove Reels surfaces and stop the Reels feed. Preserve ordinary posts and messages. A shared single-Reel link (`instagram.com/reel/<code>`) stays playable; Still only stops moving on to the next Reel and the Reels feed. A profile's Reels are not browsable: its Reels tab is hidden and its address (`instagram.com/<name>/reels/`) opens the profile's posts, Reel tiles leave the profile grid without holes, and a profile's post viewer moving on from one Reel to the next returns to the profile (V3). Explore stays visible (hiding it is a Still Pro extra), but its Reel tiles leave the grid without holes, and its post viewer moving on from a Reel to the next item goes Home (V3). In shipped 2.x, direct Reels routes show Still's placeholder; the single-Reel behavior is the V3 owner decision (October 10, 2026). |
| Facebook | Remove Reels surfaces and stop the Reels feed. Preserve ordinary posts and messages. A shared single-Reel link (`facebook.com/reel/<id>`) stays playable; Still only stops moving on to the next Reel and the Reels feed. In shipped 2.x, direct Reels routes show Still's placeholder; the single-Reel behavior is the V3 behavior. |
| TikTok | Block the whole website, including its web profiles and messages. The native app is unaffected. |

Controls consist of a global switch and one switch per service. A fresh install defaults to all
four services enabled. Choices persist locally and are read without waiting for the network.
The previous pause-on-this-site UI is removed; the legacy `pauses` field remains compatible storage
data and is normalized/ignored by current blocking. There are no per-surface user toggles, timers,
schedules, counters or hard locks. Users can disable Still or revoke its website permissions.

## Supported installations

| Installation | Scope |
|---|---|
| Chrome/Chromium extension | Desktop websites; Chrome Web Store package. |
| Firefox extension | Desktop websites; separate Firefox build from the same WXT project. Firefox for Android is deferred to a later update. |
| Still for Mac | Native container app and Safari Web Extension. |
| Still for iPhone/iPad | Native container app and Safari Web Extension; websites opened in Safari only. |

Install Still separately on every browser/device. The Apple app does not install the Chrome or
Firefox extensions. Mobile support means websites in Safari on iPhone and iPad. Firefox on
Android is deferred to a later update. There
is no Android app or Google Play artifact; mobile Chrome and native YouTube, Instagram, Facebook
and TikTok apps are outside the support scope.

Source deployment targets are iOS/iPadOS 15.0 and macOS 12.0. The Firefox manifest sets desktop
`strict_min_version: 140.0`. Store builds omit `gecko_android` until Firefox on Android ships in a later
update; QA sandbox packages keep `gecko_android.strict_min_version: 142.0` (the first Firefox for Android release
with the built-in data-consent screen). A deployment target or supported-platform
claim is not proof that each OS/device combination was physically tested; Firefox for Android has
no physical-device verification yet. Physical iPad coverage
is explicitly skipped/unverified under the owner's accepted exception.

## Setup and optional account

1. Install the appropriate store package. On Apple, enable Still's Safari extension and allow
   access to the supported websites. Follow [setup](https://stillapp.fit/setup/).
2. Use the global and service switches. No account or payment screen is required.
3. Optionally sign in with the same email address on installations whose settings should sync.
   The documented cross-platform path uses an emailed six-digit code. Do not describe Google
   sign-in or a magic-link click as the current shared sign-in flow.
4. The account view reports sync state and supports sign-out and account deletion. Data-export
   requests go to `privacy@stillapp.fit`; an authenticated export endpoint exists, but the product
   does not promise a visible export button.

The Apple native Sign in with Apple integration is retained in source; it is not a requirement to
activate blocking or the same-email sync instructions. Review-only fixed-code sign-in is restricted
to the privately configured reviewer address. Ordinary users receive normal OTP email.

## Settings sync and account safety

One settings document belongs to each Supabase account UUID; there is no separate desktop/mobile
profile. Entitlements are separate from settings and never accepted from client-writable preferences.
Migration `0012_profiles_write_free_sync.sql` allows authenticated users to sync without an entitlement.

In builds with popup-driven Safari sync, open the updated Still app once to make an existing sign-in available to Safari. After that, opening the popup fetches account settings and changing a switch sends the edit even with the app closed. Offline edits stay saved locally and retry on the next popup or app use.

Initial account reconciliation is deliberately more precise than “latest device clock wins”:

| Situation | Result |
|---|---|
| Empty account; local settings have never belonged to another account | Seed the account from this device. |
| Empty account; the device retains another account's identity or a prior cloud anchor | Start from Still's defaults, preventing cross-account copying. |
| Existing account; another person last synced here | Adopt the account's settings. |
| First sync with an existing account; no cloud anchor | A believable strictly newer local timestamp may win; ties, invalid/future local timestamps and unreadable server timestamps go to the account. |
| Previously synced device | Compare the saved complete server-row state. Publish local edits only if the account has not advanced; otherwise adopt the account. |

The server stamps accepted writes with a timestamp, version and write ID. Realtime updates,
local storage notifications and the Apple App Group bridge propagate changes to active contexts.
Failed uploads retry with bounded backoff and recover on reconnect; an old acknowledgement must
not overwrite a newer local edit. A displayed last-sync time means an exchange with the account,
not confirmed delivery to every device.

Sign-out stops this installation's sync and clears its local session, including when remote
revocation fails; it does not deliberately sign out other devices. Local blocking continues.
The last-synced-account marker survives sign-out/deletion to prevent settings leaking between users.
Session-lifecycle guards discard delayed work from a previous sign-in, including A → B → A changes.
Offline blocking continues from local settings and trusted rules; syncing needs connectivity.

## Still Pro (V3 direction, approved — not yet shipped)

Shipped 2.x has no Pro tier: everything above is free. The approved V3 direction adds an optional
Still Pro tier: twelve extras (YouTube Related videos, end-of-video suggestions, autoplay
prevention, comments hiding, live chat hiding; Instagram Explore, Stories/Highlights, suggested
accounts, Threads links; Facebook Stories, Video tab, sidebar ads), all Off on fresh installs, for a
$9.99 US-base one-time lifetime payment with a seven-day voluntary web refund window (Apple
purchases follow Apple's refund process). One qualifying purchase covers supported surfaces
through the approved Restore flow. Free blocking and sync never require Pro. Full contract:
[V3 release record](release/history/v3/README.md).

Trial and plans (approved 21 Dec 2026, not yet built): Still Pro gains a 30-day free trial of the
extras and monthly and yearly subscriptions beside lifetime, which the offer recommends. Prices
come from each store, never from app code. When a trial or subscription ends, the Pro extras turn
off and free blocking and sync keep working. Past buyers keep lifetime access to every Pro feature
and are never offered a subscription. Behavior per surface, server changes and rollout:
[the Still Pro build plan](plans/2026-12-22-1432-feat-still-pro-offer-build-plan.md). The trial follows the signed-in account and ends without charging. Apple purchase and Restore remain available without sign-in under [ADR 0008](adr/0008-account-trial-and-subscriptions.md). This
section becomes the shipped description only when those builds are released.

Apple purchase and sign-in (V3, [ADR 0005](adr/0005-apple-still-pro-purchase-starts-with-sign-in.md)):
signed out, Get Still Pro in the iPhone and Mac apps opens the email-code sign-in first ("Sign In
to get Still Pro"), with a "Buy without an account" link that goes straight to Apple's sheet; the
email and code steps are the same size (#613). Cancelling opens no Apple sheet. After sign-in the purchase continues
without a second tap and, once verified, is linked to that account (same account and session,
purchased not family-shared, same ownership revision; otherwise Still Pro stays on the device only).
A failed link keeps Still Pro on the device and offers Try again. Restore works signed out. A signed-out
holder sees "Sign in to keep Still Pro with your account." with Sign in and Not now. The Safari
popup's Get Still Pro opens the app; Chrome and Firefox purchases already need an account. On the
Chrome and Firefox Settings page, signed out, Get Still Pro opens the same sign-in panel with the
email notice above Send code (no separate notice step; settings-sync and Restore sign-ins keep
theirs), and once signed in the panel shows the price and a Get Still Pro that opens checkout in a
new tab (#613).

## Retained purchase infrastructure

In shipped 2.x, `PAID_TIER_ENABLED` and `MonetizationConfig.paidTierEnabled` are both `false`.
Purchase/restore UI and actions are dormant. Receipt checks, RevenueCat identity, historical
entitlements and webhook processing remain present. An entitlement, purchase restore or RevenueCat
response is not needed for free blocking or sync. Do not grant fake Pro entitlements to implement
free access. V3 preparation activates this infrastructure deliberately per the direction above;
2.x artifacts in review or in the stores keep their free behavior.

Keep historical purchases compatible with the separate V3 catalog; use the
[purchase identifier table](monetization-design.md#purchase-identifiers).
Apple configures RevenueCat anonymously, then uses the Supabase UUID for account identity;
browser extensions do not initialize a RevenueCat SDK. The historical Apple product's zero-price observation
is recorded separately from the disabled client gates and from app-download pricing in the
[dated release record](release/history/2026-09-14-release-status.md#store-snapshot).

See [purchase compatibility](monetization-design.md) and
[ADR 0003](adr/0003-entitlement-authority-receipt-and-server.md). Release activation requires an
explicit product decision, coordinated client/server/store changes and fresh verification.

## Privacy and operations

Blocking executes on-device; Still does not collect browsing history. Host permissions are limited
to YouTube, Instagram, Facebook and TikTok. Configured clients may fetch signed rule data, and
optional account use sends authentication/settings data. The retained Apple RevenueCat SDK and
service-provider logs mean “nothing ever leaves the device when signed out” is not a valid claim.

From 2.1, usage analytics goes to PostHog under [ADR 0004](adr/0004-first-party-usage-analytics.md):
installs and updates by store, returning installs, setup, toggles, the sign-in funnel and active
days. Nothing about the sites people visit is ever sent: no page, video, search or visit. It starts on
with a per-device **Share usage data** switch on Chrome and the Apple apps (the Safari extension
follows the app; 2.1 also showed a one-time notice, which V3 replaces with the switch alone: "Helps to
improve Still. Never shares the websites, pages or videos you visit."); Firefox sends nothing until
its optional
`technicalAndInteraction` permission is granted. Signed-in usage is linked to the account, and the
server attaches the email. Account deletion also deletes the PostHog person and events.

Account deletion removes active auth/settings/account-entitlement records, linked security
counters and the account's PostHog usage record. Separate support emails and historical billing/event records remain until separately
deleted; provider logs/backups expire on their own schedules. Temporary shared-connection counters
finish their short security window. Do not promise immediate erasure of all provider copies.
Use the published [privacy policy](https://stillapp.fit/privacy/) and
[retention runbook](release/counter-retention.md).

Public contacts: `support@stillapp.fit`, `privacy@stillapp.fit`, `hello@stillapp.fit`. Earlier web
purchases have a seven-day refund window; Apple handles Apple purchase refunds. The owner currently
uses manual operational monitoring; check email capacity before a large campaign.

## Version and evidence boundaries

The Chrome and Firefox package is version 2.1.1. Its 2.1.0 packages were submitted on September 24,
2026 without the Facebook Reels fixes (#213, #218), and Firefox never reuses a version number. The
Safari extension and Xcode's checked-in marketing version are 2.1.0, default build number 9. The
2.0.0 Apple packages in App Store Connect are build 8. Apple 2.1.0 build 9 was submitted for iOS
and macOS review on September 25, 2026 ([release status](release/history/2026-09-25-release-status.md)).
These are distinct facts. A new build must use a valid unused portal build number and record its
exact source, configuration and hashes. Do not rebuild or resubmit pending artifacts to synchronize
documentation, and do not claim submitted binaries were built from later documentation/tooling commits.

The owner has already performed extensive Mac/iPhone testing. Preserve its recorded scope; do not
restart that program because an older checklist has empty boxes. The hosted disposable-account
lifecycle/final certification remains tracked in issue #153; physical iPad coverage remains
skipped/unverified. Store rollout is separate from CI and device certification.

## Implementation references

- Flags: `packages/shared-types/src/entitlement.ts`, `apps/apple/StillKit/Sources/StillKit/MonetizationConfig.swift`.
- Settings/reconciliation: `packages/shared-types/src/settings.ts`, `packages/core/src/sync/service.ts`,
  `packages/core/src/storage/cache.ts`, `supabase/migrations/0012_profiles_write_free_sync.sql`.
- Apple propagation: `apps/apple/StillKit/Sources/StillKit/SettingsBridge.swift`, `StillSettings.swift`.
- Browser platforms: `packages/ext-chromium/wxt.config.ts`; Apple targets: `apps/apple/Still/Still.xcodeproj/project.pbxproj`.
- [Architecture](ARCHITECTURE.md), [sync isolation](solutions/logic-errors/invalidate-sync-work-by-session-lifecycle.md),
  [sync recovery](solutions/logic-errors/recover-settings-uploads-without-losing-newer-edits.md),
  [local sign-out](solutions/security-issues/supabase-signout-leaves-local-session-on-revoke-failure.md).
- [V3 release record](release/history/v3/README.md), [v2 record](release/history/v2/README.md),
  [v1 record](release/history/v1/README.md).

The [original v1 specification](Still-Spec-v1.md) is preserved as historical design input. It does
not override this specification or current strategy.
