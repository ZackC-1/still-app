# Purchase gate and purchase watch

The owner's rule (21 December 2026): a purchase must never fail because an agent changed a release,
a price, a catalog, a secret or a store portal, and everyone who has bought Still Pro keeps lifetime
access to every Pro feature. Purchases have failed this way before: 3.0.1 shipped without a place on
the production sales list and every Buy on it was refused
([solution](../solutions/logic-errors/a-version-bump-must-be-admitted-by-the-sales-policy.md)), and
3.0 went live while its in-app purchase was still waiting for review
([solution](../solutions/integration-issues/asc-submission-silently-omits-first-iap.md)).

Two tools enforce the rule:

- **The purchase gate** (`scripts/release/purchase-gate.mjs check`) runs before a change and refuses it
  when any check fails.
- **The purchase watch** (`scripts/release/purchase-watch.mjs run`) runs every 6 hours after the change
  and raises an issue when real purchases start failing.

Both are read-only. Their output names checks, surfaces, versions and refusal codes, never a price, a
count, a live payment ID, a key or a provider's answer: this repository and its workflow logs are
public.

## How agents run the gate

| Where | When | How |
|---|---|---|
| Any time, everything | Before and after any release, price, catalog, secret or portal change | `gh workflow run purchase-gate.yml --ref main` (optionally `-f surface=chrome_desktop=3.1.2`). Reads the providers with their keys and starts every Supabase rehearsal. Read the run's `purchase-gate-receipt` artifact. |
| Chrome release | `upload` and `upload-and-submit` modes, after the sales check, before the build | Built into `release-chrome.yml` (`--surface chrome_desktop=<version>`) |
| Firefox release | `submit` mode, after the sales check, before any AMO request | Built into `release-firefox.yml` (`--surface firefox_desktop=<version>`) |
| Apple release | `submit` (before the submission) and `build-upload` (before the build check) | Built into `release-apple.yml` (`--surface apple=<version>`); here the Apple check runs too |
| Production deploy | `production-sales-policy`, `purchase-secrets`, `purchase-functions`, `purchase-functions-sync-settings`, just before the apply step | Built into `supabase-production-deploy.yml` (see below) |
| A laptop | Checking committed files only | `node scripts/release/purchase-gate.mjs check --offline` (no network request at all) |

Options: `--surface <surface>[=<version>]` (repeatable; `chrome_desktop`, `firefox_desktop`,
`apple_mobile_host`, `apple_macos_host`, `apple` for both Apple hosts, or `server`), `--only <check>,...`,
`--advisory <check>` (report a failure as a warning), `--proposed-sales-body <file>`,
`--sales-source live|proposed` with `--sales-mode on|off`, `--proposed-mappings <file>` or
`--proposed-mappings-env <PREFIX>`, `--receipt <file>`, `--offline`.

A failed check exits 1 and prints `FAIL <code>` with a one-line reason. A check whose credentials are
absent prints `SKIPPED` with the reason and does not fail the gate. Fix the cause, never the gate.

## What each check proves

### `sales-list`

Production sells and admits every version on the reviewed list (the same question as
`sales-admission.mjs live --all-listed`), each `--surface` version is admitted, and the list is within
the 32 entries production accepts (it warns from 28). With `--sales-source proposed` it checks the
body a production-sales-policy change is about to publish instead of the live one, so a job that is
about to fix the live list is not blocked by it; an `off` body stops sales on purpose and is not
checked for admission.

| Code | Meaning | Fix |
|---|---|---|
| `sales-list-not-admitted` | A listed version is missing from the live policy | Apply the production sales policy ([runbook](production-sales-policy.md)) |
| `sales-surface-not-admitted` | The version being released is not admitted | `sales-admission.mjs sync`, commit, apply, then release |
| `sales-off` | Live sales are off | Apply `production-sales-policy` with `policy_mode=on` |
| `sales-list-unreadable` | The product-policy function did not answer | Retry; check the function is deployed |
| `sales-list-over-cap` | More than 32 entries | Retire old entries (runbook retirement procedure) |
| `proposed-body-drops-listed`, `proposed-body-sales-off`, `proposed-body-missing`, `proposed-body-unreadable` | The body about to be published would refuse a listed version, or is not a sales body | Regenerate it with `sales-admission.mjs sync` |

### `shipped-grammars`

Every client someone may have installed can still parse the live production sales body, the committed
`on` and `off` bodies (or the proposed body). A client that cannot parse the body refuses every sale,
so a new offer ID, a new field or a 33rd build would stop all purchases on shipped apps.

How: the shipped commits are every `version.json` revision that declared the paid tier (except the
unsold revisions named in `scripts/release/sales-list.mjs`), every later commit that changed either
grammar file, and HEAD. For each distinct revision of `packages/shared-types/src/product-policy.ts`
the gate compiles the committed source with Node's own TypeScript stripper and parses the body with
it. The Swift grammar (`StillKit/ProductPolicy.swift`) cannot run on a Linux runner, so the gate reads
its closed sets (schema, limits, environments, surfaces, channels, offers, sales fields) at the same
commit and refuses when they differ from the TypeScript twin's. That is faithful because both
implementations are pinned to identical verdicts by the shared vectors in
`packages/shared-types/fixtures/product-policy-vectors.json`, which `product-policy-vectors.test.ts`
and StillKit's `ProductPolicyVectorTests` both run, with the case count pinned. The browser extension
compiles the same TypeScript file.

| Code | Meaning | Fix |
|---|---|---|
| `shipped-grammar-refuses` | Clients built at the named commit refuse the body | Do not publish it. A new offer must first ship in every client and stay out of production until old versions are retired |
| `swift-grammar-drift` | Swift and TypeScript closed sets differ at a commit | Fix the twin and its vectors |
| `grammar-unreadable`, `swift-grammar-unreadable` | A grammar file is missing or cannot be read | Investigate before any sales change |

### `access-mappings`

The customer-protection coverage check (`customer-protection.mjs coverage`): every product the server
and apps recognise is in `config/protected-purchases.json`. With proposed values it also dry-runs the
production server's own parsers (`parseAccessProductMappings`, `parseAppleProducts`,
`readManagedCheckoutBindings`) under Deno through `scripts/release/purchase-gate-parsers.ts`, with
placeholder credentials that only satisfy their shape, and checks that every registered RevenueCat
product, the configured Stripe price and every retired Stripe price is still mapped. One bad,
duplicate or over-cap entry makes the server reject the whole mapping, which turns web checkout off
for everyone and can block past buyers' access renewals.

| Code | Meaning |
|---|---|
| `coverage-missing` | Code recognises a product the registry does not protect |
| `mapping-parse-refused`, `apple-products-refused`, `checkout-bindings-refused` | The server would reject the proposed values |
| `mapping-missing-protected-product` | A product a past buyer owns would no longer grant access |
| `mapping-pair-incomplete` | The mapping, `STRIPE_PRICE_ID` and `STRIPE_PRODUCT_ID` must change together |
| `mapping-dry-run-unavailable` | Deno is missing, so the proposed values cannot be shown to parse |

### `stripe` (needs `STRIPE_CATALOG_KEY`)

Read-only, with a restricted key that can read products and prices: the configured price
(`STRIPE_LIVE_PRICE_ID`) is active, one-time, live and on the configured product
(`STRIPE_LIVE_PRODUCT_ID`), the product is active, and every retired price (registry
`retired_live_ids` plus `STRIPE_RETIRED_PRICE_IDS`) can still be retrieved on a registered product.
Requests use the API version the server pins. Endpoints:
[Retrieve a price](https://docs.stripe.com/api/prices/retrieve) (`GET /v1/prices/{id}`) and
[Retrieve a product](https://docs.stripe.com/api/products/retrieve) (`GET /v1/products/{id}`).
Codes: `stripe-price-missing`, `stripe-price-inactive`, `stripe-product-mismatch`,
`stripe-price-not-one-time`, `stripe-price-not-live`, `stripe-product-missing`,
`stripe-product-inactive`, `stripe-retired-price-missing`, `stripe-retired-price-moved`,
`stripe-config-invalid`, `stripe-unreadable`. Skipped without the key or the two live IDs.

### `revenuecat` (needs `REVENUECAT_CATALOG_KEY`)

Read-only, with a v2 secret key holding `project_configuration:projects:read` and
`project_configuration:entitlements:read`: every registered RevenueCat product, the configured Stripe
price and every retired Stripe price is attached to its benefit's entitlement, and the entitlement is
active. The project is `REVENUECAT_PROJECT_ID` when set, otherwise the key's only project. Endpoints:
[List projects](https://www.revenuecat.com/docs/api-v2/project) (`GET /v2/projects`),
[List entitlements and Get products attached to an entitlement](https://www.revenuecat.com/docs/api-v2/entitlement)
(`GET /v2/projects/{project_id}/entitlements`,
`GET /v2/projects/{project_id}/entitlements/{entitlement_id}/products`), following `next_page`.
Codes: `revenuecat-product-detached`, `revenuecat-entitlement-missing`,
`revenuecat-entitlement-archived`, `revenuecat-project-ambiguous`, `revenuecat-config-missing`,
`revenuecat-unreadable`.

### `apple-iap` (needs `ASC_ISSUER_ID`, `ASC_KEY_ID`, `ASC_PRIVATE_KEY`)

Read-only through the App Store Connect client in `scripts/release/apple-store.mjs`: `still_pro_v3` is
`APPROVED`. Endpoint:
[List all In-App Purchases for an app](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-apps-_id_-inapppurchasesv2)
(`GET /v1/apps/{id}/inAppPurchasesV2?filter[productId]=still_pro_v3`). Codes: `apple-iap-not-approved`,
`apple-unreadable`.

### `checkout-probe`

`supabase/config.toml` declares `create-web-checkout` with `verify_jwt = true`, and an unauthenticated
POST (no Authorization or apikey header, an empty JSON body) to
`https://<production project>.supabase.co/functions/v1/create-web-checkout` answers 401. That proves
the route is deployed and refuses anonymous callers. It writes nothing: the platform refuses the
request before the function runs, and the function itself refuses an unauthenticated caller before
any read or write. It does not prove the checkout configuration is complete (an unconfigured route
also answers 401 to an anonymous caller; it answers 502 only to a signed-in one). Codes:
`checkout-probe-unexpected`, `checkout-probe-unreachable`, `checkout-route-unconfigured`.

## What is skipped without keys

| Check | Needs | Where it is held |
|---|---|---|
| `stripe` | `STRIPE_CATALOG_KEY`, `STRIPE_LIVE_PRICE_ID`, `STRIPE_LIVE_PRODUCT_ID` (optional `STRIPE_RETIRED_PRICE_IDS`) | `payments-catalog` environment secrets |
| `revenuecat` | `REVENUECAT_CATALOG_KEY` (optional variable `REVENUECAT_PROJECT_ID`) | `payments-catalog` environment |
| `apple-iap` | `ASC_ISSUER_ID`, `ASC_KEY_ID`, `ASC_PRIVATE_KEY` | `apple-release` environment |
| `access-mappings` dry run | proposed values (file or `PROD_*` staged secrets) and Deno | the deploy's purchase operations |

The release workflows hold no Stripe or RevenueCat key, so those checks report `SKIPPED` there; run
`purchase-gate.yml` for them. Create `payments-catalog` limited to `main` before adding its secrets
(the owner adds them with `gh secret set --env payments-catalog`; agents never type keys).

## In the production deploy

The apply job runs the gate after the freshness check and immediately before the apply step:

- `production-sales-policy`: `--surface server --sales-source proposed --sales-mode <policy_mode>`. The
  body being published must admit every listed version and parse on every shipped client.
- `purchase-secrets`, `purchase-functions`, `purchase-functions-sync-settings`:
  `--surface server --advisory sales-list --proposed-mappings-env PROD_`. The gate step receives only
  the staged mapping and product identifiers (never a key, token or database URL) and dry-runs the
  server parsers of the commit being deployed against them. For the functions operations that proves
  the new parsers still accept the values the last rotation staged; when those are not held, the dry
  run is skipped and said so. The live sales list is advisory here because these operations do not
  change it, and a broken list must not block the fix of something else.

## The workflow

`purchase-gate.yml` (manual or `workflow_call`, main only): `gate` (no environment, no secret),
`providers` (`payments-catalog`), `apple` (`apple-release`, the key reaches one read-only step),
`rehearsals` (starts every `supabase-*-rehearsal.yml` on main with the run token, whatever files
changed; each accepts `workflow_dispatch` and does exactly what it does on a pull request), and an
always-run `receipt` job that combines every part into the `purchase-gate-receipt` artifact.

## Purchase watch

`purchase-watch.yml` runs every 6 hours (and by hand, with an optional dry run) in the
`posthog-config` environment with `POSTHOG_AGENT_KEY` (a personal key with Query Read). It sends
HogQL to PostHog project 624923 ([query API](https://posthog.com/docs/api/queries):
`POST /api/projects/624923/query/`) and counts devices (`properties.$device_id`) for the last 72 hours
by surface and `app_version`:

| Check | Alarms when | Likely cause |
|---|---|---|
| `not-allowed` | Any device gets `purchase_failed` with reason `not_allowed` | A version missing from the production sales list, or sales off |
| `failure-rate` | At least 5 devices started and 2 failed, and the failure share is at least twice the same surface's previous 14 days and 25 points above it (or half, with no baseline) | A price, catalog, secret or portal change |
| `no-outcome` | At least 3 devices, and half of those that started more than 2 hours ago, have no completed, cancelled, failed, pending or checkout-returned event | A hung purchase or a lost result |

On an alarm it opens or updates the single open issue titled **Purchase watch alert** and the run
fails; when every check is clear it closes the issue. The issue and the log name only the check, the
surface and the version, and link the run; read the numbers in PostHog. Surface and version strings
come from analytics events anyone could send, so anything outside the closed surface list or the
version shape is printed as "unrecognised". Without the key the run prints a warning and changes
nothing.

Follow-up, not built: a write-free database summary (recovery-required rights, open checkouts
stranded by a configuration change, webhook failures) needs a migration with a read-only view and is
out of scope here.
