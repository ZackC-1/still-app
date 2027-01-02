# Still 2.0.0 release runbook

Start with [September 25 release status](history/2026-09-25-release-status.md) for the Still 2.1 rollout:
Firefox 2.1.1 public, Chrome 2.1.1 and Apple 2.1.0 (9) in review. The
[September 14 status](history/2026-09-14-release-status.md) still holds the 2.0 owner decisions and evidence.
It records the latest known store observations, source/website integration, completed owner checks,
accepted privacy policy and remaining certification. Portal state must be checked live before action;
a dated record is not a claim of current approval.

Still removes YouTube Shorts and Instagram/Facebook Reels and blocks the TikTok website for free.
Blocking works without an account; optional email-code sign-in enables free settings sync.
On iPhone/iPad, Still works in Safari websites, not native social apps. See [PRODUCT.md](../PRODUCT.md).

## Current release boundaries

- The owner submitted Apple iOS/macOS 2.0.0 build 8 and Chrome 2.0.0 for review; Firefox 2.0.0 was
  verified public. Preserve exact submitted packages, source archives and owner-edited portal text.
- Website changes are published separately from `gh-pages`. The current site describes free Still;
  the owner will wait for the store rollout before broad promotion.
- Issues #149–#152 were completed and closed. Migration 0013, reviewed Edge revisions and the
  later review-sign-in logging update were deployed. The approved retention policy was published.
- Existing Mac/iPhone tests remain credited to their actual scope. Physical iPad is explicitly
  skipped/unverified under the owner's accepted exception; do not request that unavailable device again.
- Issue #153 remains for hosted disposable-account lifecycle evidence and final certification.
  Synthetic tests, a package upload and public availability are separate kinds of evidence.

## Where release files live

| What | Where | In Git |
|---|---|---|
| Store runbooks, listing copy, analytics and privacy references | `docs/release/*.md` | Yes |
| Dated release records (status, certification, audits) | [`docs/release/history/`](history/) | Yes |
| Current store images, one folder per store (+ `web/` for the site's sharing image) | [`docs/release/screenshots/store-ready/`](screenshots/store-ready/README.md) | Yes |
| Tools and captures that make those images | [`docs/release/screenshots/source/`](screenshots/source/frames/README.md) | Yes |
| Earlier store images kept for reference (2.0) | [`docs/release/screenshots/archive/`](screenshots/archive/) | Yes |
| Uploaded packages: `release-builds/<version>/<store>/` (`chrome`, `firefox`, `apple`) with each version's `UPLOAD-README` and `upload-manifest` (SHA-256s) | `release-builds/` at the repo root | No (local only) |
| 2.0 certification working evidence and receipts | `docs/build/2.0-release-evidence/` | No (local only) |

Each package's SHA-256 is also recorded in its dated release record, so the evidence survives even
if the local files are lost. Keep the packages that were submitted; delete intermediate test builds
once a version ships.

## Tracks and references

| Track | Reference |
|---|---|
| V3 go-live | [V3 go-live runbook](v3-go-live-runbook.md): ordered, owner-verifiable checklist from release candidate to live in all three stores with real payments, including numbered read-backs, the open engineering gaps and the rollback map. |
| Apple iOS/macOS + Safari | [Apple runbook](01-apple-app-store.md): submitted build provenance, free reviewer flow, legacy IAP presentation and manual release. |
| Chrome desktop | [Chrome runbook](02-chrome-web-store.md): configured ZIP, free listing/privacy and public verification. Owner-approved, keyless upload and submission: [Chrome release workflow](chrome-publish-workflow.md). |
| Firefox desktop | [Firefox runbook](03-firefox-amo.md): complete reproducible sources, consent declaration and publication boundary. Agent-run upload and submission with the source attached: [Firefox release workflow](03-firefox-amo.md#releasing-a-new-version-the-firefox-release-workflow). |
| Mobile Safari | [Mobile validation](06-mobile-blocking-validation.md): expected behavior and exact evidence boundaries. |
| RevenueCat | [Retained infrastructure](04-revenuecat.md): identity/receipt/webhook continuity; paid gates remain disabled. |
| Auth and reviewer access | [Account/reviewer reference](extension-purchase-deploy-checklist.md): OTP and private fixed-code configuration. |
| Backend retention | [Counter runbook](counter-retention.md): current behavior, safe maintenance and recovery. |
| QA database checks | [Read-only check route](qa-readonly-database-checks.md): owner-approved, read-only verification of the owner QA programme's DB-xx steps. |
| Before a build or release | [Abilities check](agent-operations.md): proves every release job has the keys and permissions it needs, and names the owner's step for each gap. |
| Purchase safety | [Purchase gate and purchase watch](purchase-gate.md): the read-only checks every release, catalog, secret and portal change must pass, what each refusal means, and the 6-hourly watch for failed purchases. |
| Production purchase routes and secrets | [Protected operations](purchase-routes-and-secrets.md): deploy the purchase routes and `sync-settings`, and copy the `PROD_*` environment secrets to the function secrets, each as a planned run on `main` (no owner approval since 21 Dec 2026). |
| Sync log noise | [Expected log noise](sync-log-noise.md): why older 2.1 apps' refused saves show up in server logs after new sync, and how to filter them. |
| Usage analytics | [PostHog runbook](posthog-analytics.md): project settings, function secrets, store privacy declarations and the growth dashboard. Switching on signed-in (per-device) analytics: [protected operations](analytics-subjects-switch-on.md). |
| Marketing and assets | [Listing drafts](store-listing-copy.md), [screenshot manifest](screenshots/store-ready/README.md), [public contacts](public-contact-addresses.md). |
| Evidence | [Validation index](VALIDATION.md), [September 8 historical candidate](history/2026-09-08-still-2-certification.md), [September 11 contact candidate](history/2026-09-11-public-contact-update.md). |

## Next release actions

1. Check Apple/Chrome review state. After approval, complete the selected publication steps and
   verify each public version, free-feature wording, screenshots and download destination.
2. Complete or locate hosted disposable-account seed/switch/export/delete/re-create evidence for
   #153. Use only approved disposable accounts; preserve already-completed user tests.
3. Keep physical iPad coverage marked skipped/unverified. Check email capacity before promotion.

Do not rebuild or resubmit solely to align Git. Current source's Apple build default is 7, while
submitted Apple artifacts are build 8. A future new build needs a deliberate unused number,
frozen source/configuration and its own hashes/tests. Later documentation/dependency commits do
not retroactively become the source of submitted binaries.

## Stable identifiers

| Item | Value |
|---|---|
| Apple app / extension | `com.chartash.still` / `com.chartash.still.Extension` |
| App Group / team | `group.com.chartash.still` / `UM9HVDH3P3` |
| Firefox add-on | `still@chartash.com` |
| Purchase identifiers (V3 and historical) | [Canonical mapping](../monetization-design.md#purchase-identifiers) |
| Website host permissions | YouTube, Instagram, Facebook and TikTok only |

No Android or native social-app blocking is advertised. Historical runbooks remain in
[the reference archive](../archive/pre-2.0-reference-refresh/README.md) and dated records retain
original observations. They do not override current behavior or reopen completed gates.
