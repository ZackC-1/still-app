# Track 3 — Firefox Add-ons (AMO)

Current reference for Still 2.0.0, reviewed September 14, 2026. Use the
[dated release status](history/2026-09-14-release-status.md#store-snapshot) before an external action.

## Current distribution status — verified September 11, 2026

Still 2.0.0 was verified public on [AMO](https://addons.mozilla.org/en-US/firefox/addon/still-free-yourself/)
on September 11 and rechecked September 14. The recorded public API returned version 2.0.0,
status public and no payment required. Free/sync copy, current screenshots, complete sources and
reviewer notes were saved. This documentation refresh is not a fresh live API check.

Publication does not certify every store-installed host/account journey. Preserve candidate-specific
evidence and issue #153's remaining hosted lifecycle work; do not resubmit because an old audit row
remains unverified.

## Releasing a new version: the Firefox release workflow

Since 21 Dec 2026 any agent (or person) with access to the repository publishes a new desktop
version through `.github/workflows/release-firefox.yml`, with no owner click. It replaces uploading
by hand in the AMO Developer Hub, which stays available as the fallback for any problem.

Both jobs run on `main`, started by hand (**Run workflow** on the Actions tab, or
`gh workflow run release-firefox.yml --ref main -f mode=... -f commit=... -f version=...`). Pushes,
pull requests and merges never start it. The `build` job builds the Firefox package and the complete
source archive from the named commit and prints both fingerprints; it holds no secret. The `store` job
runs in the `firefox-release` environment, the only place the AMO API key and secret
(`AMO_JWT_ISSUER`, `AMO_JWT_SECRET`) exist.

| Mode | What happens | Touches AMO? |
|---|---|---|
| `package-only` (default) | Builds the commit, checks the packaged manifest and prints the package and source fingerprints (SHA-256). Both files are kept as the `firefox-package` run artifact. | No |
| `status` | Also reads the add-on's listed versions and reports whether this version is `live`, `awaiting-review`, `disabled` or `absent`, and whether a submission would go ahead. | Reads only |
| `submit` | Also uploads the package to the listed channel, waits for AMO's validator, creates the version with the source archive attached in the same request, sets the release notes (en-US) and reviewer notes, and reads the version back. | Yes |

Inputs: `commit` (full 40-character SHA on `main`), `version` (`version.json` `extension` at that
commit), `firefox_zip_sha256` (from a `package-only` run; required for `status` and `submit`),
`release_notes` (required for `submit`; plain text, at most 500 characters, public on the listing, so
no business numbers), `confirm_submit` (for `submit`, exactly `submit <version>`).

A normal release:

1. Bump `extension` in `version.json`, admit it on the sales list and merge
   ([versioning and packages](versioning-and-packages.md),
   [production sales policy](production-sales-policy.md#every-new-version-must-be-admitted-before-it-ships)).
2. Run `package-only` with that commit and version. Copy the package fingerprint from the run summary
   and test that exact zip from the `firefox-package` artifact.
3. Run `status` with the same commit, version and fingerprint. It should report the version `absent`
   and `proceed`.
4. Run `submit` with the same inputs plus `release_notes` and `confirm_submit`. **Treat this as
   publication:** AMO may approve a listed version automatically within minutes
   ([AMO publication lesson](../solutions/conventions/amo-continue-can-publish-an-update.md)). That is
   why the source archive goes up in the same request that creates the version.
5. Read the run summary: the read-back shows the version's state, that the source is attached and that
   the notes persisted. Run `status` later to see it move from `awaiting-review` to `live`.

What the store job checks before it writes anything, and refuses with `STOP (<reason>)` otherwise:

- the run is this workflow, started by hand, on `main`, in this repository (`run-context`);
- `firefox-release` allows only `main` or protected branches, has no admin bypass, and any required
  reviewer is the owner alone (`protection`; no reviewer is required since 21 Dec 2026);
- the package and source are byte-for-byte what the build job fingerprinted and the package is the one
  named in `firefox_zip_sha256` (`package-mismatch`);
- the packaged manifest is `still@chartash.com` at the requested version and, while
  `FIREFOX_ANDROID_RELEASE_DEFERRED` is true in `packages/ext-chromium/wxt.config.ts`, declares no
  `gecko_android` (`android-deferred`), so AMO does not offer the version to Firefox for Android;
- for `submit`, production's live sales policy admits `firefox_desktop` at this version
  (`sales-admission.mjs live --only "firefox_desktop=<version>"`; "Production cannot sell this version
  yet");
- for `submit`, AMO has no such version (a re-run after a finished submission reports
  `already-submitted` or `already-live` and writes nothing), nothing else is awaiting review
  (`other-version-awaiting-review`), the version is higher than every listed one
  (`version-not-higher`), and the validator accepts the upload (`upload-invalid`).

It never disables or deletes a version, edits the listing, uses the unlisted channel or retries a
write by itself. If a run stops after the version was created (`notes-failed`, `read-back-mismatch`),
the message says so: do not run `submit` again for that version; finish the missing part in the
Developer Hub. AMO never accepts the same version number twice.

Every run that reaches the store job leaves a `firefox-release-receipt` artifact and a run summary:
mode, version, commit, both fingerprints, what AMO reported, the upload and version identifiers and
the outcome. No key, secret or token is ever written to it. The API reference the job follows is
[AMO API v5: add-ons](https://mozilla.github.io/addons-server/topics/api/addons.html) and
[authentication](https://mozilla.github.io/addons-server/topics/api/auth.html) (an HS256 JWT per
request, at most four minutes long).

`firefox-release` environment settings the workflow needs (Settings, Environments):

| Kind | Name | Value |
|---|---|---|
| Secret | `AMO_JWT_ISSUER`, `AMO_JWT_SECRET` | The AMO API key and secret of an author of the add-on (already set). |
| Variable | `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_POSTHOG_KEY`, `VITE_POSTHOG_HOST` | The public build values, the same as `chrome-release`. Required. |
| Variable | `VITE_MODERN_SETTINGS_SYNC_ENABLED` | As in `chrome-release` (`true` for the 3.x paid line). |
| Variable | `ACCESS_PROOF_SERVER_DIGESTS_JSON` | As in `chrome-release`; required once the release declares the paid tier. |

Tests: `pnpm test:firefox-release` (also part of `pnpm test:release`, which CI runs) checks the
workflow's structure and the scripts against an in-memory fake of AMO and GitHub. Nothing in the tests
reaches the network; the first `status` run is the live proof of the AMO credentials.

## Artifact and manifest

The Firefox target shares `packages/ext-chromium` with Chrome and builds to `dist/firefox-mv3`.
It uses content-script Shorts redirection, without Chromium's DNR permission/rules.

Before submitting a new version, confirm production will sell it:
`node scripts/release/sales-admission.mjs live` must pass (the release workflow checks
`firefox_desktop` for you). See
[Every new version must be admitted before it ships](production-sales-policy.md#every-new-version-must-be-admitted-before-it-ships).

| Manifest field | Current source value |
|---|---|
| `manifest_version` | 3 |
| `gecko.id` | `still@chartash.com` — permanent identifier, not a contact mailbox |
| `gecko.strict_min_version` | `140.0` |
| `gecko.data_collection_permissions` | `required: ["authenticationInfo"]`; `optional: ["personallyIdentifyingInfo", "financialAndPaymentInfo", "technicalAndInteraction"]` |
| `gecko_android.strict_min_version` | `142.0` — Firefox for Android, first release with the built-in data-consent screen; QA sandbox packages only until Firefox on Android ships in a later update |
| Permissions | Storage, alarms and the four supported website hosts; no `<all_urls>` |

All blocking is free without an account. Optional email-code sign-in syncs settings for free;
there is no purchase requirement. Installing asks only for `authenticationInfo` and offers usage
data (`technicalAndInteraction`). `authenticationInfo` covers the sign-in session token, which
embeds the account's email address and goes, with every signed-in request, only to Still's own
backend. The email address as personal data (to request a sign-in code, or attached to usage
analytics) and purchase data (anything that references a purchase or checkout: starting or
completing a Still Pro checkout, purchase analytics) are optional data types: Firefox asks for them,
from the person's click, at Send code and at Get Still Pro, and those requests are never sent
without them (`lib/data-permission.ts`, `lib/firefox-data-guard.ts`). Still's own opt-in comes
before the email field for the settings-sync and Restore sign-ins ("Share your email for settings
sync?" or "... to restore Still Pro?", with a tick box). The sign-in from Get Still Pro has no
separate step: its notice ("By sending the code you agree that Still uses your email to sign you
in, keep Still Pro with your account and sync your settings. Still does not collect your browsing
history.") is always visible on the email step, between the field and Send code, and the click on
Send code is the agreement; Firefox's own prompt still comes from that click. If a reviewer asks
for an explicit action there, the agreed fallback is a tick box on that same step (#613). After
sign-in the same panel shows the price and Get Still Pro, whose click asks for the purchase data
permission. Receiving the account's Still
Pro status (Restore purchase, re-checks) sends only the session token and the anon key and needs no
grant. Blocking, the TikTok block and local settings need no grant.

Do not lower the Android floor or change the stable identifier
as metadata housekeeping. The first V3 store upload must not list Firefox for Android; when Android
ships in a later update, confirm AMO lists that version as compatible with Firefox for Android.

Store builds do not list Firefox for Android until it ships in a later update; QA sandbox packages
keep `gecko_android`. Check the built `manifest.json` before upload.

## Complete source reproduction

The release workflow builds and attaches the source archive itself. To reproduce by hand:

```bash
pnpm install --frozen-lockfile
pnpm --filter @still/ext-chromium build:firefox
pnpm --filter @still/ext-chromium zip:firefox
```

Use the candidate's pinned toolchain. Current main's toolchain is documented in the
[root README](../../README.md#development); submitted source archives retain their own lockfile and
build prerequisites. Do not retrofit them with current dependencies.

WXT's package-only source ZIP is insufficient for this monorepo. Pair the extension ZIP with the
complete tracked workspace, frozen lockfile, explicit allowlisted public build configuration (from
2.1 it must include `VITE_POSTHOG_KEY` and `VITE_POSTHOG_HOST`, which are public, or the rebuilt
add-on will not match the submitted one) and
its build instructions. `node scripts/release/package.mjs` produces the Firefox ZIP, the complete
source ZIP with `AMO-BUILD-INSTRUCTIONS.md`, and their hashes (see [versioning and packages](versioning-and-packages.md)). Never copy an ignored `.env` wholesale. Extract in a clean
directory, reproduce all packaged files and compare their contents before uploading. Store and
record source/package hashes together; ZIP timestamp differences are not payload differences.

## Listing, privacy and reviewer notes

Use [current listing copy](store-listing-copy.md#firefox-add-ons),
[public contacts](public-contact-addresses.md) and the
[current screenshot order/captions](screenshots/store-ready/README.md#firefox-add-ons-amo).
Set no payment required. Describe desktop Firefox plus optional free sync
with separate desktop Chrome and Safari installations on Mac/iPhone/iPad. State mobile support as
"On phones, Still works in Safari on iPhone and iPad." Native social apps are not
supported.

Disclose optional account authentication/settings and actual website access consistently with the
manifest and [privacy policy](https://stillapp.fit/privacy/). Do not claim free users make no
network requests or describe the source-available repository as open-source licensed.

Reviewers test all four services signed out, global/per-service controls, ordinary-content
preservation, and optional email-code sync. No purchase/restore/checkout step is needed. Supply
private account access privately if required, plus reproducible source instructions.

## Existing-listing update: publication boundary

**Continue after upload validation can publish an update before a later Submit Version button.**
Have the package, full source, notes and metadata ready before advancing. Do not assume review
will hold an upload as a draft. Check developer/public state after advancing and verify source
and notes persisted. See the [AMO publication lesson](../solutions/conventions/amo-continue-can-publish-an-update.md).

For a future authorized update, inspect the current validator and address actual findings. Preserve
historical warnings as evidence of their named package, not permission to dismiss new warnings.
The [previous Firefox runbook](../archive/pre-2.0-reference-refresh/docs/release/03-firefox-amo.md)
retains the old paid-launch instructions and validation history.
