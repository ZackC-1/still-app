# Track 1 — Apple App Store: iOS, macOS and Safari

Current reference for Still 2.0.0, reviewed September 14, 2026. Use the
[dated release status](history/2026-09-14-release-status.md#store-snapshot) for the latest recorded portal
observations. This refresh did not recheck or change the portals. The iOS and macOS submissions
were recorded as version 2.0.0 build 8, waiting for review with manual release.

## Current product and listing

All four services and optional settings sync are free. No purchase or account is needed for
blocking. On iPhone/iPad, Still affects Safari websites, not native social apps. On Mac it runs in
Safari; Chrome and Firefox need their separate extensions. Install on each supported browser/device
and sign in with the same email for optional sync.

Use [listing copy](store-listing-copy.md), [public contacts](public-contact-addresses.md) and the
[current screenshot manifest](screenshots/store-ready/README.md#apple-app-store--iphone-ipad-and-mac).
The owner's later portal wording is intentional: do not overwrite it with repository drafts.
Keep submitted Mac screenshots in their accepted order: controls first, optional sync second.

| Field | Current value / source |
|---|---|
| App / extension | `com.chartash.still` / `com.chartash.still.Extension` |
| App Group / team | `group.com.chartash.still` / `UM9HVDH3P3` |
| App Store ID | `6784061138` |
| Support / privacy | `https://stillapp.fit/support/` / `https://stillapp.fit/privacy/` |
| App download | Free; verify the actual portal price before a future publication change. |
| Legacy Apple product | `still_sync`; preserve identity and historical ownership. |

## In-app-purchase presentation

The September 14 record reports the existing `still_sync` product at zero price and reviewer notes
updated to describe free access. Client paid-tier flags are false; purchase/restore controls are
dormant. No restore is needed for any 2.0.0 feature. Apple may still show an in-app-purchase label
because the product remains configured; that label does not mean the free features need a purchase.

Do not recreate the product, attach paid-upgrade instructions, change its territory availability,
or restore old promotional artwork as a release-cleanup step. App territory availability (142
regions in the owner's record) and IAP availability are separate. Retained RevenueCat/receipt
behavior is documented in [the monetization reference](../monetization-design.md).

## Review instructions

The current reviewer flow is:

1. Install/open Still, follow native onboarding, enable the Safari extension and grant website access.
2. Test all four services signed out. YouTube Shorts links open the normal player; ordinary
   YouTube/Instagram/Facebook content remains; the TikTok website is blocked.
3. Exercise global/per-service controls and persistence. There is no paid upgrade step.
4. Optionally sign in to test free settings sync. Supply review access only in private portal
   fields, matching the deployed review-sign-in configuration. Sign-out leaves blocking available;
   account deletion is in-app, and export help is available through `privacy@stillapp.fit`.
5. Explain the Safari-only mobile boundary and retained legacy purchase product in review notes.

For a V3 submission with Still Pro on ([ADR 0005](../adr/0005-apple-still-pro-purchase-starts-with-sign-in.md)),
signed out, Get Still Pro opens the email-code sign-in first, with a "Buy without an account" link
that goes straight to Apple's sheet; Restore never needs sign-in. Use these review notes (the
review account goes only in the private portal fields, never in this repository):

```
Still Pro is a one-time purchase that unlocks twelve extra controls in Safari on this device and in Still for Chrome and Firefox on the person's other computers. The Still account (an emailed six-digit code, no password) is how one purchase reaches the browsers that are not on Apple devices. Blocking YouTube Shorts and Reels, and settings sync, need no account and no purchase. Restore purchase works without signing in. Sign-in details for review: [review account]. Signing in is offered before purchase and can be skipped with 'Buy without an account'.
```

The [auth/reviewer runbook](extension-purchase-deploy-checklist.md) governs fixed-code access.
Do not rotate or disable the shared reviewer code while either submitted platform still needs it.
Never put account credentials in this repository.

## Privacy and assets

Review the retained SDK as well as optional account data. Current declarations cover email,
identifiers, purchase history and synced settings with their actual uses. Purchase analytics is
not itself advertising tracking. Use the published [privacy notice](https://stillapp.fit/privacy/)
and [retention reference](counter-retention.md); do not claim that signed-out Apple users send no
SDK data or that deleting an account erases all billing/provider records.

Preserve the owner-approved submitted screenshots. For a future replacement, capture the actual
candidate and verify dimensions, readability, privacy and platform scope against Apple's
[screenshot reference](https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/).
A native iPad screenshot is not proof of physical iPad testing.

## Build and submission provenance

The checked-in Xcode project defaults to marketing version 2.0.0, build 7. The submitted packages
are build 8. Follow [Apple build helpers](../../apps/apple/scripts/README.md) and the recorded
artifact manifest for the package being discussed; never infer its build number from current source
alone. Native deployment targets are iOS/iPadOS 15.0 and macOS 12.0.

Before submitting a new version, confirm production will sell it:
`node scripts/release/sales-admission.mjs live` must pass. See
[Every new version must be admitted before it ships](production-sales-policy.md#every-new-version-must-be-admitted-before-it-ships).

For a new authorized build: freeze source/public configuration, select an unused build number after
checking portal history, build configured webview/Safari resources, create signed Release archives
and distribution exports, and verify nested identifiers, entitlements, versions and hashes. iOS and
macOS archive/upload/review independently. Do not rebuild, withdraw or resubmit pending artifacts
merely to incorporate later documentation or development-tooling changes.

Before final publication, check each live review state, complete manual release when approved,
and verify the public version, free wording, screenshots and download links. Existing owner tests
remain credited to their actual artifacts. Physical iPad testing is owner-accepted skipped/unverified;
issue #153 retains the hosted account-lifecycle/final-certification work. Do not restart the full
Mac/iPhone test program because an old checklist is unchecked.

## How an agent releases the Apple apps

Agents release through the GitHub Actions workflow
[`release-apple.yml`](../../.github/workflows/release-apple.yml), started by hand from `main`. It runs
in the `apple-release` environment (main only, no admin bypass, no reviewer), which holds an App
Store Connect key with the App Manager role. Agents never hold the key. The logic lives in
[`apple-release.mjs`](../../scripts/release/apple-release.mjs) and
[`apple-store.mjs`](../../scripts/release/apple-store.mjs), and their tests run in `pnpm test:release`.

Not yet proven against Apple: no run has happened when this section was written. The first `status`
run is the key check.

| Mode | What it does | Writes |
|---|---|---|
| `status` | For iPhone/iPad and Mac: the newest versions with state, release type and attached build; the five newest builds with processing state; the `still_pro_v3` and `still_sync` purchase states; open review submissions | None |
| `submit` | Submits one version and build for review (details below) | Version, notes, build, release type, phased release, review submission |
| `iap-plan` | Lists every in-app purchase and runs the [customer-protection check](../../scripts/release/customer-protection.mjs) on an optional plan (JSON) | None |
| `build-upload` | Experimental. Archives, exports and uploads on a macOS runner (details below) | Uploads a build |
| `abilities` | Checks that the key's role may manage subscriptions, then builds and signs both apps on a macOS runner and uploads nothing ([why and when](agent-operations.md)) | None in App Store Connect; `xcodebuild` may register signing certificates and profiles |

Start a run with `gh`, for example:

```sh
gh workflow run release-apple.yml --ref main -f mode=status
gh workflow run release-apple.yml --ref main -f mode=submit -f version=3.1.3 -f build_number=18 \
  -f platforms=both -f mac_release=manual -f release_notes="Fixes and improvements." \
  -f confirm_submit="submit 3.1.3"
gh run watch   # then read the run summary and the apple-release-receipt artifact
```

Inputs: `mode`, `version` (the marketing version exactly as the apps send it to the sales policy, such
as `3.1.3`), `build_number`, `platforms` (`both`, `ios` or `macos`), `release_notes` (What's New, up to
4,000 characters), `mac_release` (`manual` or `automatic`), `confirm_submit` (exactly `submit
<version>`, submit only) and `iap_plan` (iap-plan only).

### What `submit` checks and does

It stops, before any App Store Connect write, unless all of these hold:

1. The run is the real workflow on `main`, and the environment still has its safeguards.
2. Production sells the version on each Apple surface asked for (`apple_mobile_host`,
   `apple_macos_host`), the same question `node scripts/release/sales-admission.mjs live --only
   apple_mobile_host=<version>` asks. It runs as its own step and again just before the first
   App Store Connect call.
3. App `6784061138` is `com.chartash.still`.
4. `still_pro_v3` is `APPROVED`. The 3.0 launch went live while it was waiting for review, and a
   first purchase must be reviewed together with an app version
   ([the split submission](../solutions/integration-issues/asc-submission-silently-omits-first-iap.md)).
   The job does not add a purchase to a submission; anything but `APPROVED` stops it.
5. Exactly one build with that number and version exists per platform, it is `VALID`, and it has
   not expired.
6. The platform has no other open version, and no open review submission other than an empty draft
   or a draft that holds only this version. Which version an item holds is read from the documented
   `appStoreVersion` relationship (`include=appStoreVersion`); a new version reuses only a draft that
   is proven empty. A draft holding anything else (for example the purchase) stops the run.

Then, per platform: it creates the version (or reuses the editable one with this version string),
attaches the build, sets What's New in every existing language, sets the release (iPhone and iPad:
release after approval, phased over seven days; Mac: `MANUAL` or `AFTER_APPROVAL`), reads the version
back, creates or reuses the review submission, adds the version and submits. It reads back the
version state, the attached build and the submission state, and checks that `still_pro_v3` is still
`APPROVED`.

A rerun is safe: a platform already waiting for review with the same build is reported and left
alone; one with a different build stops the run. A version in `READY_FOR_REVIEW` has been added to a
draft submission but not sent (Apple's [status reference](https://developer.apple.com/help/app-store-connect/reference/app-and-submission-statuses)),
for example when the final send failed. A rerun with the same inputs sends that draft and changes
nothing else; different notes, release type or build stop it. The run passes only when the version
reads back as received or approved by Apple (`WAITING_FOR_REVIEW`, `IN_REVIEW`,
`WAITING_FOR_EXPORT_COMPLIANCE`, `PENDING_DEVELOPER_RELEASE`, `PENDING_APPLE_RELEASE`, `ACCEPTED`,
`PROCESSING_FOR_DISTRIBUTION`, `READY_FOR_DISTRIBUTION`). A partial run (iPhone and iPad submitted,
Mac failed) is recovered by running `submit` again with the same inputs: the submitted platform is
reported and left alone, and the Mac continues. The job never changes an in-app purchase, a price
or availability (the client refuses those writes), never touches `still_sync`, never cancels a
review, never releases an approved version and never retries a write. Manual release of an approved
Mac version, and pausing a phased release, stay in App Store Connect.

### Experimental `build-upload`

It runs on a `macos-26` GitHub runner: the sales check, then `build-check` (the inputs must equal
`version.json` `apple` and `appleBuild`; a platform whose build is already in App Store Connect is
skipped), then `pnpm install`, then `web-bundles`, a step with no App Store Connect value that runs
[`archive.sh`](../../apps/apple/scripts/archive.sh) with `STILL_WEB_BUNDLES=only`: every archive check
and both web builds, once, and nothing else. Then `archive.sh` runs once per platform with `UPLOAD=1`,
`STILL_WEB_BUNDLES=prebuilt` (it checks the built bundles, including the review address count and the
web build stamp, without rebuilding; the Xcode phase copies the Safari extension without rebuilding
it) and `STILL_KEY_HANDSHAKE=1`. Only when `archive.sh` has finished its checks and asks for it is the
key written to `~/.appstoreconnect/private_keys/AuthKey_<id>.p8` (owner-only permissions); it is passed
to `xcodebuild -allowProvisioningUpdates -authenticationKey*` for automatic signing and to `xcrun altool
--upload-app`, and removed as soon as that platform's `archive.sh` ends, again when the step ends, and
again in an always-run step. `STILL_ARCHIVE_PLATFORM=macos` makes `archive.sh` archive `Still (macOS)`
and export the Mac App Store `.pkg` with the same export options. Run locally without these variables,
`archive.sh` builds the bundles itself as before.

Why experimental: cloud signing needs Apple's cloud-managed distribution certificates, which Apple
ties to the Admin role or a signing permission. On 22 Dec 2026 Apple refused the App Manager key: the
iPhone archive succeeded and the export stopped with "Cloud signing permission error". The job then stops
with `signing-refused`, uploads nothing, and the owner's Mac (`archive.sh` with local signing) stays
the way to build. The Mac `.pkg` also needs installer signing, which no run has proven. No npm
install or web build runs while the key file exists, but Xcode's own build phases (the repository's
copy and re-sign scripts) and `xcodebuild` itself do.

Environment values it needs (names only): secrets `ASC_ISSUER_ID`, `ASC_KEY_ID`, `ASC_PRIVATE_KEY`,
`VITE_REVIEW_SIGNIN_EMAIL`; variables `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`,
`VITE_POSTHOG_KEY`, `VITE_POSTHOG_HOST`, `VITE_MODERN_SETTINGS_SYNC_ENABLED`,
`ACCESS_PROOF_SERVER_DIGESTS_JSON`, `REVENUECAT_PUBLIC_API_KEY` (RevenueCat's public Apple key; without
it `archive.sh` refuses, because nobody could buy in the app). `status`, `submit` and `iap-plan` need only the three `ASC_*`
secrets.

### App Store Connect endpoints used

All from Apple's [App Store Connect API reference](https://developer.apple.com/documentation/appstoreconnectapi);
the token follows [Generating Tokens for API Requests](https://developer.apple.com/documentation/appstoreconnectapi/generating-tokens-for-api-requests)
(ES256, `kid`, `iss`, `aud` `appstoreconnect-v1`, at most 20 minutes; the job uses 15).

| Request | Reference |
|---|---|
| `GET /v1/apps/{id}` | [Read app information](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-apps-_id_) |
| `GET /v1/apps/{id}/appStoreVersions` | [List all app store versions for an app](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-apps-_id_-appstoreversions) |
| `GET /v1/appStoreVersions/{id}` | [Read app store version information](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-appstoreversions-_id_) |
| `GET /v1/builds` | [List builds](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-builds) |
| `GET /v1/apps/{id}/inAppPurchasesV2` | [List all In-App Purchases for an app](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-apps-_id_-inapppurchasesv2) |
| `GET /v1/apps/{id}/subscriptionGroups` | [List all subscription groups for an app](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-apps-_id_-subscriptiongroups) |
| `PATCH /v1/subscriptionGroups/{id}` (`abilities` only, for an ID that does not exist) | [Modify a subscription group](https://developer.apple.com/documentation/appstoreconnectapi/patch-v1-subscriptiongroups-_id_) |
| `GET /v1/reviewSubmissions` | [List Review Submissions for an App](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-reviewsubmissions) |
| `GET /v1/reviewSubmissions/{id}` | [Read Review Submission Information](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-reviewsubmissions-_id_) |
| `GET /v1/reviewSubmissions/{id}/items` | [List the Items in a Review Submission](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-reviewsubmissions-_id_-items) |
| `POST /v1/appStoreVersions` | [Create an app store version](https://developer.apple.com/documentation/appstoreconnectapi/post-v1-appstoreversions) |
| `PATCH /v1/appStoreVersions/{id}` | [Modify an app store version](https://developer.apple.com/documentation/appstoreconnectapi/patch-v1-appstoreversions-_id_) |
| `PATCH /v1/appStoreVersions/{id}/relationships/build` | [Modify the build for an app store version](https://developer.apple.com/documentation/appstoreconnectapi/patch-v1-appstoreversions-_id_-relationships-build) |
| `GET /v1/appStoreVersions/{id}/appStoreVersionLocalizations` | [List all app store version localizations](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-appstoreversions-_id_-appstoreversionlocalizations) |
| `PATCH /v1/appStoreVersionLocalizations/{id}` | [Modify an app store version localization](https://developer.apple.com/documentation/appstoreconnectapi/patch-v1-appstoreversionlocalizations-_id_) |
| `GET /v1/appStoreVersions/{id}/appStoreVersionPhasedRelease` | [Read the phased release information](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-appstoreversions-_id_-appstoreversionphasedrelease) |
| `POST /v1/appStoreVersionPhasedReleases` | [Create an app store version phased release](https://developer.apple.com/documentation/appstoreconnectapi/post-v1-appstoreversionphasedreleases) |
| `POST /v1/reviewSubmissions` | [Create a Review Submission](https://developer.apple.com/documentation/appstoreconnectapi/post-v1-reviewsubmissions) |
| `POST /v1/reviewSubmissionItems` | [Create a Review Submission Item](https://developer.apple.com/documentation/appstoreconnectapi/post-v1-reviewsubmissionitems) |
| `PATCH /v1/reviewSubmissions/{id}` (`submitted: true`) | [Modify a Review Submission](https://developer.apple.com/documentation/appstoreconnectapi/patch-v1-reviewsubmissions-_id_) |

One detail rests on observation rather than Apple's reference: whether Apple fills
`appStoreVersionForReview` on an unsubmitted draft. The job only uses it to refuse a draft that names
another version. The item id's observed encoding (`<submission>|<type code>|<entity>`) is no longer
read.

## Historical Apple procedures

The complete [previous Apple runbook](../archive/pre-2.0-reference-refresh/docs/release/01-apple-app-store.md)
preserves July rejection details, purchase-first decisions, promoted-IAP artwork history and the
old numbered checklists. Those procedures are not instructions for this free release.
