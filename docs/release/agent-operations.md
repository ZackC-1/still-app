# Agent release operations

## Check release permissions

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

## Add the Still Pro subscription catalog

Use [Payments catalog](../../.github/workflows/payments-catalog.yml) on the current `main`.
It creates the approved monthly and yearly plans only. It cannot change the lifetime price,
switch the active offer, stage production secrets, charge a customer or publish a release.
The [price rotation runbook](purchase-routes-and-secrets.md) covers changes to the lifetime price.

1. Register the Stripe prices, RevenueCat entitlement, products and packages in
   [protected purchases](../../config/protected-purchases.json) with `term` set to
   `subscription`. Check the [purchase gate](purchase-gate.md) and the permissions above.
2. Plan Stripe first. Review the action names in the log. When `ready` is true, use the
   returned `digest` as `STRIPE_PLAN_DIGEST` at the same commit. Skip apply for an empty list.
3. Repeat with `REVENUECAT_PLAN_DIGEST`. A preview before both Stripe prices exist returns `ready: false`
   and no digest. Run a fresh plan after the Stripe job succeeds.
4. Run the full purchase gate before production rollout. The catalog job does not enable
   the new checkouts. Use the separate production configuration workflow for that step.

```sh
gh workflow run payments-catalog.yml --ref main -f operation=stripe -f mode=plan
gh workflow run payments-catalog.yml --ref main -f operation=stripe -f mode=apply -f plan_sha256="${STRIPE_PLAN_DIGEST:?}"
gh workflow run payments-catalog.yml --ref main -f operation=revenuecat -f mode=plan
gh workflow run payments-catalog.yml --ref main -f operation=revenuecat -f mode=apply -f plan_sha256="${REVENUECAT_PLAN_DIGEST:?}"
gh workflow run purchase-gate.yml --ref main
```

The workflow serializes runs. It checks that the `payments-catalog` environment only allows
`main` and forbids administrator bypass. The keys reach one step, after the sales and client
checks. The provider gate uses `--catalog-bootstrap` before creation to verify the existing
lifetime catalog and retired prices. After RevenueCat apply it checks the full provider catalog.

The job uses the existing `STRIPE_CATALOG_KEY`, `STRIPE_LIVE_PRODUCT_ID`, `STRIPE_LIVE_PRICE_ID`,
`STRIPE_RETIRED_PRICE_IDS`, `STRIPE_LIVE_PRICE_AMOUNT_MINOR` and `REVENUECAT_CATALOG_KEY` secrets.
Set the `REVENUECAT_PROJECT_ID` variable if the key has access to more than one project.
Keep the provider identifiers and API responses out of logs and tickets.

| Provider | What the job checks and adds |
|---|---|
| Stripe | Look up `still_pro_monthly` and `still_pro_yearly` among active and inactive [prices](https://docs.stripe.com/api/prices/list). [Create](https://docs.stripe.com/api/prices/create) missing recurring prices on the current product. Refuse a wrong amount, currency, interval, product, retired price or duplicate. |
| RevenueCat | Verify the original Apple and Stripe apps and a separate [product per Stripe price](https://www.revenuecat.com/docs/api-v2/product). Refuse a Stripe product-level mapping. Check the historical purchases, `still_pro_v3` and `$rc_lifetime`. Add only the four subscription products to the [entitlement](https://www.revenuecat.com/docs/api-v2/entitlement) `still_pro_subscription` and the matching [packages](https://www.revenuecat.com/docs/api-v2/package) `$rc_monthly` and `$rc_annual` in the existing `still_pro_v3` offering. The Apple backup trial stays outside this catalog. |

Apply re-reads both providers and checks the digest before writing. It reads the result again
and requires no remaining actions. If a request fails or readback disagrees, run a fresh plan.
It will pick up completed additions. Never remove a product or detach a purchase to make a
plan pass. A lifetime conflict requires investigation before any further catalog change.
