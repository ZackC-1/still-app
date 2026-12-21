# Chrome Web Store release workflow

`.github/workflows/release-chrome.yml` builds the Chrome package and, step by step, puts it in the
Chrome Web Store. Any agent or person with access to the repository can start it; no owner click is
needed (owner decision, 21 Dec 2026). The checks below take the place of an approval. It replaces uploading the zip by hand in the
dashboard, which stays available as the fallback for any problem.

## What it will and will not do

- It starts only when someone presses **Run workflow** on the Actions tab, on `main`. Pushes, pull
  requests and merges never start it. Merging a change to the workflow publishes nothing.
- Both jobs run in the `chrome-release` environment, which allows only `main` and has no admin
  bypass. The store job checks those settings before it does anything (`protection`). It no longer
  needs or reads an approval. If the environment still names the owner as a required reviewer,
  GitHub waits for that approval as before and the run still works.
- There is no stored password, key or refresh token. GitHub proves to Google that this exact workflow
  file, on `main`, in `chrome-release`, started by hand, is asking. Google then lends it a Chrome Web
  Store token for at most 15 minutes (5 minutes for read-only checks). If that sign-in fails, the run
  stops. There is no other way in.
- It never cancels a review, never changes a rollout percentage, never tries to skip review and never
  repeats an upload or a submission on its own. Cancelling a review is done in the dashboard.
- Chrome is submitted with automatic publishing turned off: after `upload`, the update is submitted
  for review in the dashboard with automatic publication unchecked (`upload-and-submit` asks for
  automatic publication, so it is not used for a held release). Once Google approves it, the item
  is held (Chrome keeps an approved item for up to 30 days) until the owner publishes all stores
  together. When published it goes to everyone: Still is too small for Chrome's partial rollouts
  (that needs more than 10,000 weekly users). To undo a bad release, ship a higher version with the
  earlier code, or cancel in the dashboard while it is still in review or held.

## Modes

| Mode | What happens | Touches the store? |
|---|---|---|
| `package-only` (default) | Builds the chosen commit and prints the package fingerprint (SHA-256). The zip is kept as a run artifact for testing. | No |
| `status` | Also signs in read-only and reports the store's published and in-review versions. | Reads only |
| `upload` | Also uploads the package as a dashboard draft. Nothing is sent for review. | Draft only |
| `upload-and-submit` | Also submits that draft for Google's review. Needs `confirm_submit` typed exactly as `submit <version>`. | Yes |

Inputs: `commit` (full 40-character SHA on `main`), `version` (must equal `version.json` `extension` at
that commit), `chrome_zip_sha256` (the fingerprint from a `package-only` run; required for every other
mode), `confirm_submit`.

## A normal release

1. Bump `extension` in `version.json` (see [versioning and packages](versioning-and-packages.md)) and merge.
2. Run `package-only` with that commit and version. Copy the fingerprint from the run summary and
   download the `chrome-package` artifact.
3. Test that exact zip (load it unpacked). The fingerprint names exactly what you tested; the build uses a
   fixed Node version, so a zip built on your own computer may have a different fingerprint.
4. Run `upload` with the same commit, version and fingerprint. The package becomes a dashboard draft; nothing is sent for review. Before it builds, an
   `upload` or `upload-and-submit` run asks production whether this version may sell Still Pro and
   stops with "Production cannot sell this version yet" when it may not. Apply the sales list first:
   [production sales policy](production-sales-policy.md#every-new-version-must-be-admitted-before-it-ships).
5. In the Chrome Developer Dashboard, check the draft, then submit it for review with automatic
   publication unchecked.
6. Once Google approves it, the item is held. The owner publishes it in the dashboard together with the
   other stores (go-live runbook 6.4 and 8.1).

   `upload-and-submit` submits with automatic publication, so the update goes live as soon as Google
   approves it. Use it only for a release that is not held. It uploads again before submitting, because
   the store does not report a draft's version. Whether the store accepts the same version over an
   existing draft has not been observed yet; if it refuses, submit that draft in the dashboard instead.

**While a run is in progress, nobody changes a draft by hand in the dashboard** (no manual package upload,
no discarding the draft). The store keeps only one draft and reports only the state of the most recent
upload, not which package it was. The run waits on that state after uploading. A hand-made change in the
meantime could make the run treat someone else's upload as its own, and then submit it. Wait until the
run has finished (its summary shows the outcome) before touching the dashboard.

Before uploading, the run checks that the store has a lower version and that nothing else is in review.
If a previous run already submitted this version, a re-run reports that and writes nothing.

## Owner settings this workflow needs

In GitHub **Settings, Environments, `chrome-release`, Environment variables** (variables, not secrets):

| Name | Value |
|---|---|
| `CWS_WORKLOAD_IDENTITY_PROVIDER`, `CWS_SERVICE_ACCOUNT` | Already set (October 1 setup). |
| `CWS_PUBLISHER_ID` | From the Chrome Developer Dashboard, Account. |
| `CWS_EXTENSION_ID` | `midpefhbieafmeboompbboemeahjjnkf` (public; it is in the store address). |
| `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_POSTHOG_KEY`, `VITE_POSTHOG_HOST` | The public build values the shipped extension uses. Required. |
| `VITE_MODERN_SETTINGS_SYNC_ENABLED` | Only if the release turns modern sync on; otherwise leave unset. |

These are identifiers and public values, not credentials. GitHub shows a step's variables in the run log,
and this repository's logs are public, so they will be visible there. None of them lets anyone publish:
publishing needs a run of this workflow on `main`, which Google checks before lending a token.

Required environment settings (the `protection` step refuses without them):

- **Deployment branches and tags:** **Selected branches and tags** with only `main`, or **Protected
  branches only**. The workflow and Google also refuse anything but `main`.
- **Allow administrators to bypass configured protection rules:** off.
- **Required reviewers:** none (owner decision, 21 Dec 2026). If reviewers are kept, the only reviewer
  must be the owner.

## When a run stops

Every refusal starts with `STOP (<reason>)`. The common ones:

| Reason | Meaning and what to do |
|---|---|
| `input-invalid` | A typo in the inputs. Fix and run again. |
| `package-mismatch` | The rebuilt package is not the one with that fingerprint. Run `package-only` again and test the new zip. |
| `commit-not-on-main` / `version-mismatch` | The commit is not on `main`, or its `version.json` says another version. |
| `paid-flag-mismatch` | The commit's paid-tier flag (`PAID_TIER_ENABLED`) differs from the `paidTier` its `version.json` declares (a missing `paidTier` counts as false). Make them match on purpose, in one reviewed commit. |
| `paid-flag-unknown` | The paid-tier flag could not be found exactly once in `packages/shared-types/src/entitlement.ts`. Restore the single declaration. |
| `protection` | The environment settings changed: admin bypass turned on, deployments allowed from a branch other than `main`, or a required reviewer other than the owner. Restore the settings above. `oidc-subject-changed` means the repository was renamed or switched to GitHub's new token format, so Google's trust rule must be updated before any run can sign in. |
| `store-access-denied` | Keyless sign-in or the dashboard's service-account link is not working. There is no fallback: upload by hand while it is fixed. |
| `version-not-higher` | The store already has this or a higher version. Bump the version. |
| `other-version-in-review` / `staged-submission-exists` | Something else is in review or waiting. Decide in the dashboard; the workflow never cancels it. |
| `item-warned` / `item-taken-down` | Google has flagged the item. Handle it in the dashboard first. |
| `upload-still-processing` | Google is still processing the upload. Run `status` later; do not upload again. |
| `store-version-mismatch` | The store read a different version than expected. Nothing was submitted, or (after submitting) cancel in the dashboard. |

Each run that reaches the store leaves a `chrome-release-receipt` artifact and a short summary on the run
page: mode, version, commit, fingerprint, what the store reported, and the outcome. No token or publisher
ID is ever written to it.

## Things that break sign-in on purpose

Google's trust rule names this file path, `main`, the `chrome-release` environment, a manual start and
this repository. Renaming or copying the workflow file, renaming the repository, opting the repository
into GitHub's immutable token subjects, or running it from another branch all make sign-in fail. Change
Google's rule first (owner action), never the other way round.

## Tests

`pnpm test:chrome-release` (also part of `pnpm test:release`, which CI runs) checks the workflow file's
structure and the store script against an in-memory fake store. Nothing in the tests reaches the network.
They cannot prove Google's or GitHub's live behaviour; the first `status` run is the live proof of keyless
sign-in.
