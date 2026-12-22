# Can the release jobs do the work?

Agents release and configure Still through GitHub Actions jobs that hold the keys. Before a build or a
release starts, check that every job has what it needs. A gap found here costs one owner step; the same
gap found halfway through a release leaves the stores in different states.

```sh
gh workflow run abilities-check.yml --ref main
gh workflow run release-apple.yml --ref main -f mode=abilities -f version=<apple in version.json> -f build_number=<appleBuild in version.json>
gh workflow run release-chrome.yml --ref main -f mode=status
gh workflow run release-firefox.yml --ref main -f mode=status
gh workflow run purchase-gate.yml --ref main
```

Read each run's summary. Every line is `ok`, `missing` (with the owner's exact step) or `unknown` (the
provider did not answer, or answered in a way that proves nothing). Send the owner every gap in one
message.

| Check | What it proves | What it cannot prove |
|---|---|---|
| [`abilities-check.yml`](../../.github/workflows/abilities-check.yml) | The Stripe, RevenueCat, PostHog and Supabase keys exist, can read what the jobs read, and may write what the jobs write | Dashboard settings with no API: RevenueCat's Stripe connection permissions and its Managed Payments switch |
| `release-apple.yml`, mode `abilities` | The key's role is not refused for subscriptions; both apps build and sign on GitHub's Mac | That Apple accepts the upload (nothing is uploaded) |
| Chrome and Firefox, mode `status` | The store accepts the job's sign-in and shows the live version | Listing text and privacy answers, which are edited in the dashboards |

## How write permission is checked without writing

The check updates an ID that does not exist. A key without the permission is refused (HTTP 401 or 403);
a key with it is told the ID was not found, so nothing can change. Opening the Stripe customer portal has
no ID to name, so that request leaves out the customer Stripe requires. PostHog's `query:read` is one
`SELECT 1`. The tests in `scripts/release/abilities-check.test.mjs` fail if any other write is added.

Apple's `abilities` mode does create signing material: `xcodebuild` may register a development
certificate and refresh provisioning profiles for the team, as every cloud build does.

## Adding a job

A job that needs a new key or permission adds its check to `abilities-check.mjs` in the same change.
Only `release-apple.yml` and the purchase gate's read-only check may hold the App Store Connect key.
