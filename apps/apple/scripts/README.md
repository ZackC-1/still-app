# Still Apple build and archive commands

Still 2.0 provides free blocking with optional account sync. Both paid-tier flags remain false;
RevenueCat identity plumbing remains active; purchase UI stays dormant. On mobile, blocking applies to
supported websites in Safari, not native social apps.

| Script | Behavior |
|---|---|
| `build.sh [ios-sim\|ios-device\|macos]` | Rebuilds the webview and Safari bundles, then builds the chosen app. Device/macOS commands allow provisioning updates; obtain approval before an external provisioning change. |
| `test.sh` | Runs real StillKit tests and workspace checks. It does not certify physical devices. |
| `archive.sh` | Rebuilds web resources, archives iOS and exports an App Store IPA with an ASC API key (`STILL_ARCHIVE_PLATFORM=macos` archives the Mac app and exports the Mac App Store `.pkg` instead; the Apple release workflow's experimental `build-upload` mode runs it per platform). It permits provisioning updates; `UPLOAD=1` additionally uploads. Both external actions require explicit approval. It applies the pinned production access trust (public keys from `scripts/release/production-access-keys.json`) to the web bundle and, for the archive only, to the four Info.plists, restoring the plists on exit; see [production access trust](../../../docs/release/versioning-and-packages.md#production-access-trust-still-pro-verification-keys). |
| `release-env-guard.sh`, `release-env-state.mjs`, `modern-sync-shipped` | Sourced by `archive.sh` before any build, and run by the Xcode extension-resources phase on Release builds. Refuses to archive when the web and Safari-extension builds disagree about cloud-sync configuration, the modern settings-sync flag or the Apple atomic flag. The state helper uses the real Vite and WXT env loaders and prints state tokens only, never a value. `modern-sync-shipped` says `not-shipped` today; the owner-approved change that ships the flag sets it to `shipped`, after which every archive must keep the flag. Tested by `release-env-guard.test.mjs` (part of `pnpm test:release`, no Xcode). |
| `store-trust-plist-check.mjs` | Run by all four targets' run-script phases on Release builds against the built Info.plist. Fails the build unless it carries `StillAccessEnvironment` = `production` and the pinned production keys, so a GUI or raw `xcodebuild archive` without `apple-apply` cannot ship without them. Simulator builds and QA builder builds (`STILL_NON_STORE_BUILD=YES`, passed by `paid-sandbox-qa.mjs`) are exempt; `archive.sh` passes `NO`. Tested by `store-trust-plist-check.test.mjs` (part of `pnpm test:release`). |
| `ExportOptions.plist` | Existing App Store export configuration. |

Use [current release status](../../../docs/release/history/2026-09-14-release-status.md) for submitted
artifacts and [the historical candidate record](../../../docs/release/history/2026-09-08-still-2-certification.md)
for its original hashes/tests. Source defaults are 2.0.0 (7); submitted Apple packages are 2.0.0 (8).
Do not reuse an earlier archive as proof for newer source or rebuild pending packages merely to sync Git.

## Local preparation

```sh
pnpm install --frozen-lockfile
pnpm --filter @still/app-webview build
pnpm --filter @still/ext-safari build
swift test --package-path apps/apple/StillKit
```

Provide only approved public Supabase configuration to the web build. The native RevenueCat
`appl_` key is public client configuration; server keys, signing private keys and credentials must
never enter app resources. Do not copy an entire ignored environment file into a source submission.

For a Release archive using existing local signing material, run from the repository root:

```sh
xcodebuild archive -project apps/apple/Still/Still.xcodeproj \
  -scheme 'Still (iOS)' -configuration Release -destination 'generic/platform=iOS' \
  -archivePath /private/tmp/still-ios-2.0.0.xcarchive
xcodebuild archive -project apps/apple/Still/Still.xcodeproj \
  -scheme 'Still (macOS)' -configuration Release -destination 'generic/platform=macOS' \
  -archivePath /private/tmp/still-macos-2.0.0.xcarchive
```

On a Release build the "Copy Safari Web Extension Resources" run-script phase first runs
`scripts/release-env-guard.sh` (the same release-build env guard as `archive.sh`), so these raw
commands refuse to build when the web and Safari-extension builds disagree about cloud-sync
configuration, exactly like the script. It checks both packages' production environments with the
real Vite and WXT loaders and never prints a value; it covers the extension build the phase runs,
and the prebuilt web bundle is checked through `packages/app-webview/dist/.env-state`, a token-only stamp (never a value) that `pnpm --filter @still/app-webview build` writes. A missing or differing stamp refuses; rebuild the web bundle. Node must be on PATH.

These raw commands also do not ask whether production may sell this version. Before a store archive
made this way, `node scripts/release/sales-admission.mjs live` must pass (`archive.sh` runs it itself);
see [production sales policy](../../../docs/release/production-sales-policy.md).

These raw commands do not apply the pinned production access trust, and a Release build refuses to finish
without it (`store-trust-plist-check.mjs`). For a store archive, apply it first
(`node scripts/release/access-trust.mjs apple-apply --backup <empty dir>`, plus `--server-secrets-json <file>`
once the release is paid; restore with `apple-restore` afterwards) and build the web bundle with the output of `node scripts/release/access-trust.mjs env`, as
`archive.sh` does.

These commands do not request provisioning updates or upload. Use unique archive/DerivedData
paths for each candidate. Missing signing profiles/certificates are a gate to resolve against the
concrete candidate, not permission to create or rotate them. Inspect nested extension signatures,
App Groups, versions, and bundled web resources. Development-signed archives do not establish
App Store export readiness.

After signed installation, verify the native webview, Safari extension, App Group propagation,
restart/background behavior, offline free blocking and the approved synthetic-account sync
journeys for the affected candidate. Preserve existing Mac/iPhone evidence and repeat only checks
needed by a change/failure. Physical iPad is owner-accepted skipped/unverified for this release.
Record device/OS, artifact hash and actual results. Deployment, production-account tests, privacy/store publication and submission remain
separate approval gates.
