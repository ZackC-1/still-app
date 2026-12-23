# Can the release jobs do the work?

This file holds the check only. The table of every job, its inputs and its guards is still to be written
([plan](../plans/2026-12-21-agent-operations.md), unit 9).

Agents release and configure Still through GitHub Actions jobs that hold the keys. Before a build or a
release starts, check that every job has what it needs. A gap found here costs one owner step; the same
gap found halfway through a release leaves the stores in different states.

```sh
gh workflow run abilities-check.yml --ref main
gh workflow run release-apple.yml --ref main -f mode=abilities -f version=<apple in version.json> -f build_number=<appleBuild in version.json>
gh workflow run release-chrome.yml --ref main -f mode=status -f commit=<newest commit on main> -f version=<extension in version.json> -f chrome_zip_sha256=<fingerprint a package-only run of that commit printed>
gh workflow run release-firefox.yml --ref main -f mode=status -f commit=<newest commit on main> -f version=<extension in version.json> -f firefox_zip_sha256=<fingerprint a package-only run of that commit printed>
gh workflow run purchase-gate.yml --ref main
```

Run the Apple line once to prove signing, then only when the App Store Connect key, its role or the
signing settings change: each run may register a development certificate (named "Created via API"), and
Apple limits how many a team can hold. Revoke unused ones in the Apple developer portal.

Read each run's summary. Every line is `ok`, `missing` (with the owner's exact step) or `unknown` (the
provider did not answer, or answered in a way that proves nothing). Send the owner every gap in one
message.

| Check | What it proves | What it cannot prove |
|---|---|---|
| [`abilities-check.yml`](../../.github/workflows/abilities-check.yml) | The Stripe, RevenueCat and PostHog keys exist, can read what the jobs read, and may write what the jobs write; the Supabase tokens exist and can read | Supabase write access (the deploy job proves it); dashboard settings with no API: RevenueCat's Stripe connection permissions and its Managed Payments switch |
| `release-apple.yml`, mode `abilities` | The key's role is not refused for subscriptions; both apps build and sign on GitHub's Mac | That Apple accepts the upload (nothing is uploaded) |
| Chrome and Firefox, mode `status` | The store accepts the job's sign-in and shows the live version | Listing text and privacy answers, which are edited in the dashboards |

## How write permission is checked without writing

The check updates an ID that does not exist. A key without the permission is refused (HTTP 401 or 403);
a key with it is told the ID was not found, so nothing can change. Any other answer proves nothing and is
`unknown`. Opening the Stripe customer portal has no ID to name, so that request leaves out the customer,
and only Stripe naming that missing customer counts. PostHog's `query:read` is one
`SELECT 1`. The tests in `scripts/release/abilities-check.test.mjs` fail if any other write is added.

## Adding a job

A job that needs a new key or permission adds its check to `abilities-check.mjs` in the same change.
Only `release-apple.yml` and the purchase gate's read-only check may hold the App Store Connect key.
