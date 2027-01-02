#!/usr/bin/env bash
#
# archive.sh — archive the iOS app and export a signed App Store .ipa (U20), or the Mac app and a
# signed .pkg, using an App Store Connect API key so it runs unattended in CI once the key exists.
# Optionally uploads to App Store Connect. The Apple release workflow's experimental build-upload
# mode runs it once per platform (scripts/release/apple-release.mjs build-upload).
#
# Prerequisites (HUMAN, one-time — see README.md and docs/CONNECTIONS.md Tier 2):
#   • Apple Developer Program active; the app's App ID has App Groups + Sign in with Apple + IAP.
#   • An App Store Connect API key (.p8) with App Manager role.
#
# Required env:
#   ASC_KEY_ID        the API key id (e.g. ABC123XYZ)
#   ASC_ISSUER_ID     the API key issuer id (UUID)
#   ASC_KEY_PATH      path to the AuthKey_*.p8
# Optional env:
#   DEVELOPMENT_TEAM  defaults to UM9HVDH3P3
#   ACCESS_SERVER_DIGESTS_FILE  `supabase secrets list -o json` output (digests only); required once the
#                     release declares the paid tier (see docs/release/versioning-and-packages.md)
#   VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY  exported production public inputs, required when
#                     access trust is pinned; shared by both web bundles and all native plists
#   VITE_REVIEW_SIGNIN_EMAIL  the App Review sign-in address (owner-supplied, never committed); required.
#                     Exported or in packages/app-webview/.env. The archive refuses without it, and
#                     after the web build checks the built page carries it exactly once (count only).
#   REVENUECAT_PUBLIC_API_KEY  RevenueCat's public Apple key (appl_...), when it is not in
#                     Still/Config/Secrets.local.xcconfig. The archive refuses with neither.
#   UPLOAD=1          also upload the .ipa (or .pkg) to App Store Connect via altool. altool finds the
#                     key by ASC_KEY_ID in ~/.appstoreconnect/private_keys (or ./private_keys).
#   STILL_ARCHIVE_PLATFORM  ios (default) or macos. macos archives "Still (macOS)" and exports the
#                     Mac App Store .pkg, which needs Mac App and Mac Installer Distribution signing.
#   STILL_WEB_BUNDLES build (default): build both web bundles, then archive.
#                     only: run every check, build both web bundles and stop; no App Store Connect key
#                     or ASC_* value is needed. prebuilt: do not build them; run every check and prove
#                     the bundles already built match this environment (the web build stamp, the review
#                     address once in the built page, the Safari extension manifest), then archive. The
#                     Xcode phase then copies the Safari extension without rebuilding it.
#   STILL_KEY_HANDSHAKE=1  after every check and web step, print "==> Ready for the App Store Connect key"
#                     and wait for one line on stdin before the first xcodebuild. The release workflow
#                     writes the key file only then, so no web build tooling runs while it is on disk.
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
PROJECT_DIR="$HERE/../Still"
BUILD_DIR="${STILL_BUILD_DIR:-$HERE/../build}"
TEAM="${DEVELOPMENT_TEAM:-UM9HVDH3P3}"

WEB_BUNDLES="${STILL_WEB_BUNDLES:-build}"
case "$WEB_BUNDLES" in build|only|prebuilt) ;; *) echo "STILL_WEB_BUNDLES must be build, only or prebuilt" >&2; exit 1 ;; esac

if [ "$WEB_BUNDLES" != only ]; then
  : "${ASC_KEY_ID:?set ASC_KEY_ID (App Store Connect API key id)}"
  : "${ASC_ISSUER_ID:?set ASC_ISSUER_ID (App Store Connect API key issuer id)}"
  : "${ASC_KEY_PATH:?set ASC_KEY_PATH (path to AuthKey_*.p8)}"
fi

case "${STILL_ARCHIVE_PLATFORM:-ios}" in
  ios)
    SCHEME="Still (iOS)"; DESTINATION="generic/platform=iOS"; ALTOOL_TYPE=ios; PACKAGE_GLOB='*.ipa'
    ARCHIVE="$BUILD_DIR/Still.xcarchive"; EXPORT_DIR="$BUILD_DIR/export" ;;
  macos)
    SCHEME="Still (macOS)"; DESTINATION="generic/platform=macOS"; ALTOOL_TYPE=macos; PACKAGE_GLOB='*.pkg'
    ARCHIVE="$BUILD_DIR/Still-macOS.xcarchive"; EXPORT_DIR="$BUILD_DIR/export-macos" ;;
  *) echo "STILL_ARCHIVE_PLATFORM must be ios or macos" >&2; exit 1 ;;
esac
mkdir -p "$BUILD_DIR"

# Refuse before building anything if the two web builds would disagree about cloud sync (U3-W4 P6).
# Presence and equality only; no value is ever printed. See release-env-guard.sh.
# shellcheck source=release-env-guard.sh
source "$HERE/release-env-guard.sh"
release_env_guard "$REPO/packages/app-webview" "$REPO/packages/ext-safari" "$HERE/modern-sync-shipped" \
  || exit 1
release_revenuecat_key_guard "$PROJECT_DIR/Config/Secrets.local.xcconfig" || exit 1
# App Review must be able to sign in: refuse a release archive whose web bundle has no review address.
# Presence and shape only; the value is never printed. See review-email-check.mjs.
node "$HERE/review-email-check.mjs" env "$REPO/packages/app-webview"

# Production access trust (V3 release enablement, G5). The PUBLIC Still Pro verification keys come
# only from scripts/release/production-access-keys.json: the web bundle gets them as
# VITE_ACCESS_ENVIRONMENT / VITE_ACCESS_PUBLIC_KEYS, and the four Info.plists get the same rows
# (StillAccessEnvironment, StillAccessTrustKeys) for this archive only. The plists are restored
# exactly on exit. The check refuses non-production rows, the TEST-ONLY fixture key, and an empty
# list once the release declares the paid tier. A paid release also needs ACCESS_SERVER_DIGESTS_FILE: the
# path to `supabase secrets list -o json` output (digests only), which must match a pinned key. No
# private key is involved anywhere here.
TRUST="$REPO/scripts/release/access-trust.mjs"
SERVER_GATE=()
if [ -n "${ACCESS_SERVER_DIGESTS_FILE:-}" ]; then SERVER_GATE=(--server-secrets-json "$ACCESS_SERVER_DIGESTS_FILE"); fi
TRUST_BACKUP="$(mktemp -d "${TMPDIR:-/tmp}/still-store-trust.XXXXXX")"
restore_store_trust() { node "$TRUST" apple-restore --backup "$TRUST_BACKUP" && rm -rf "$TRUST_BACKUP"; }
# The Mac's bash 3.2 reports success from an exit trap after an unset variable stops the script, so
# only a run that reached one of its two ends counts as finished.
FINISHED=0
on_exit() {
  local status=$?
  restore_store_trust || status=1
  if [ "$status" = 0 ] && [ "$FINISHED" != 1 ]; then echo "archive.sh stopped before it finished" >&2; status=1; fi
  exit "$status"
}
trap on_exit EXIT
node "$TRUST" check ${SERVER_GATE[@]+"${SERVER_GATE[@]}"}
# Explicit exported inputs take precedence over both packages' .env files. Validate before building;
# apple-apply consumes these same inputs and refuses incomplete or non-production configuration.
node "$TRUST" apple-config-check
# Refuse to build a version the production sales list does not admit: every Buy on it would be
# refused before any charge (3.0.1, December 2026). One public question, no account or key.
# See docs/release/production-sales-policy.md.
node "$REPO/scripts/release/sales-admission.mjs" live
export VITE_BACKEND_ROUTE_PROFILE=production
while IFS='=' read -r key value; do
  case "$key" in VITE_ACCESS_ENVIRONMENT|VITE_ACCESS_PUBLIC_KEYS) export "$key=$value" ;; *) echo "unexpected trust line" >&2; exit 1 ;; esac
done < <(node "$TRUST" env)

if [ "$WEB_BUNDLES" = prebuilt ]; then
  echo "==> Using the web bundles built earlier (not rebuilding)…"
  # The built page must match this environment: its build stamp, and the review address exactly once.
  release_env_guard "$REPO/packages/app-webview" "$REPO/packages/ext-safari" "$HERE/modern-sync-shipped" \
    "$REPO/packages/app-webview/dist/.env-state" || exit 1
  node "$HERE/review-email-check.mjs" bundle "$REPO/packages/app-webview"
  if [ ! -f "$REPO/packages/ext-safari/dist/safari-mv3/manifest.json" ]; then
    echo "the Safari extension bundle is not built (packages/ext-safari/dist/safari-mv3); build it first" >&2
    exit 1
  fi
else
  echo "==> Building the shared web bundle…"
  ( cd "$REPO" && pnpm --filter @still/app-webview build )
  node "$HERE/review-email-check.mjs" bundle "$REPO/packages/app-webview"
  echo "==> Building the Safari extension bundle…"
  # The app targets' "Copy Safari Web Extension Resources" phases hard-fail without
  # packages/ext-safari/dist/safari-mv3/manifest.json — dist/ is gitignored, so a clean checkout
  # archive dies at that phase unless the extension is built first.
  ( cd "$REPO" && pnpm --filter @still/ext-safari build )
fi
if [ "$WEB_BUNDLES" = only ]; then
  echo "==> Web bundles built and checked; nothing archived."
  FINISHED=1
  exit 0
fi

echo "==> Writing production access trust into the Apple plists (restored on exit)…"
node "$TRUST" apple-apply --backup "$TRUST_BACKUP" ${SERVER_GATE[@]+"${SERVER_GATE[@]}"}

if [ "${STILL_KEY_HANDSHAKE:-0}" = "1" ]; then
  echo "==> Ready for the App Store Connect key"
  IFS= read -r _ || { echo "the App Store Connect key was not provided" >&2; exit 1; }
  if [ ! -f "$ASC_KEY_PATH" ]; then echo "no key file at ASC_KEY_PATH" >&2; exit 1; fi
fi

echo "==> Archiving ${SCHEME}…"
cd "$PROJECT_DIR"
xcodebuild archive \
  -scheme "$SCHEME" \
  -destination "$DESTINATION" \
  -archivePath "$ARCHIVE" \
  -allowProvisioningUpdates \
  -authenticationKeyPath "$ASC_KEY_PATH" \
  -authenticationKeyID "$ASC_KEY_ID" \
  -authenticationKeyIssuerID "$ASC_ISSUER_ID" \
  DEVELOPMENT_TEAM="$TEAM" \
  STILL_NON_STORE_BUILD=NO \
  ${REVENUECAT_PUBLIC_API_KEY:+"REVENUECAT_PUBLIC_API_KEY=$REVENUECAT_PUBLIC_API_KEY"}

echo "==> Exporting a signed App Store package ($PACKAGE_GLOB)…"
xcodebuild -exportArchive \
  -archivePath "$ARCHIVE" \
  -exportPath "$EXPORT_DIR" \
  -exportOptionsPlist "$HERE/ExportOptions.plist" \
  -allowProvisioningUpdates \
  -authenticationKeyPath "$ASC_KEY_PATH" \
  -authenticationKeyID "$ASC_KEY_ID" \
  -authenticationKeyIssuerID "$ASC_ISSUER_ID"

IPA="$(/usr/bin/find "$EXPORT_DIR" -name "$PACKAGE_GLOB" | head -1)"
if [ -z "$IPA" ]; then echo "no $PACKAGE_GLOB was exported" >&2; exit 1; fi
echo "==> Exported: $IPA"

if [ "${UPLOAD:-0}" = "1" ]; then
  echo "==> Uploading to App Store Connect…"
  xcrun altool --upload-app -f "$IPA" -t "$ALTOOL_TYPE" \
    --apiKey "$ASC_KEY_ID" --apiIssuer "$ASC_ISSUER_ID"
  echo "==> Uploaded."
else
  echo "==> Skipping upload (set UPLOAD=1 to upload via altool, or drop the package into Transporter)."
fi
FINISHED=1
echo "==> Done."
