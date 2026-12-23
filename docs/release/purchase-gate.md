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
| Apple release | `submit` (before the submission) and `build-upload` (before the build check) | Built into `release-apple.yml` in two steps: the secret-free checks with `--surface apple=<version> --apple-platforms <platforms>` (the surfaces follow the `platforms` input, as the sales check does), then `--only apple-iap --fail-skipped`, the only step with the App Store Connect key |
| Production deploy | `production-sales-policy`, `purchase-secrets`, `purchase-functions`, `purchase-functions-sync-settings`, just before the apply step | Built into `supabase-production-deploy.yml` (see below) |
| A laptop | Checking committed files only | `node scripts/release/purchase-gate.mjs check --offline` (no network request at all) |

Options: `--surface <surface>[=<version>]` (repeatable; `chrome_desktop`, `firefox_desktop`,
`apple_mobile_host`, `apple_macos_host`, `apple` for the Apple hosts, or `server`),
`--apple-platforms both|ios|macos` (narrows `--surface apple` exactly as `release-apple.yml`'s
`platforms` input does: `ios` is `apple_mobile_host`, `macos` is `apple_macos_host`; default `both`),
`--only <check>,...`, `--advisory <check>` (report a failure as a warning), `--proposed-sales-body <file>`,
`--sales-source live|proposed` with `--sales-mode on|off` (`off` only with `proposed`),
`--live-body-advisory` (the live body's grammar result is a warning, for runs that do not change it),
`--proposed-mappings <file>` or `--proposed-mappings-env <PREFIX>`, `--fail-skipped`,
`--receipt <file>`, `--offline`. `purchase-gate.mjs protection --environment <name>`
(`payments-catalog`, `apple-release`, `supabase-production` or `posthog-config`; the last two are for the
[abilities check](agent-operations.md))
confirms, read-only with `GH_TOKEN`, that the environment is limited to `main` by a custom branch
policy and that admins cannot bypass it (the strict check `apple-release.mjs protection` makes).

A failed check exits 1 and prints `FAIL <code>` with a one-line reason. A check whose credentials are
absent prints `SKIPPED` with the reason and does not fail the gate, unless `--fail-skipped` is given
(the jobs that exist only for a keyed check pass it). `--sales-mode off`, the emergency sales-off
switch, turns every failure into a warning: nothing may keep sales running once the owner turns them
off. Fix the cause, never the gate.

### First deployment before catalog creation

Use the manual command below only for the server deployment that precedes catalog creation.
Keep both production trial switches off. The workflow checks existing lifetime products, all
shipped clients, Apple and checkout, then starts the six database and function rehearsals.
Verify each rehearsal separately. The workflow cannot certify a store release in this mode.

```sh
gh workflow run purchase-gate.yml --ref main -f surface=server -f before_catalog=true
```

After provisioning, run the default workflow. Require its combined receipt and verify the
monthly and yearly prices and their separate RevenueCat entitlement before enabling sales.
Recurring products must stay out of the lifetime access mapping.

## What each check proves

### `sales-list`

Production sells and admits every version on the reviewed list (the same question as
`sales-admission.mjs live --all-listed`), each `--surface` version is admitted, and the list is within
the 32 entries production accepts (it warns from 28). With `--sales-source proposed` it checks the
body a production-sales-policy change is about to publish instead of the live one, so a job that is
about to fix the live list is not blocked by it; an `off` body stops sales on purpose and is not
checked for admission. A proposed body must enable sales and admit each `--surface` version. Only a
body given with `--proposed-sales-body` is also compared with the reviewed list
(`proposed-body-drops-listed`): the committed body the deploy publishes is rendered from that list
itself, so comparing the two would always pass, and the deploy does not claim that check.

| Code | Meaning | Fix |
|---|---|---|
| `sales-list-not-admitted` | A listed version is missing from the live policy | Apply the production sales policy ([runbook](production-sales-policy.md)) |
| `sales-surface-not-admitted` | The version being released is not admitted | `sales-admission.mjs sync`, commit, apply, then release |
| `sales-off` | Live sales are off | Apply `production-sales-policy` with `policy_mode=on` |
| `sales-list-unreadable` | The product-policy function did not answer | Retry; check the function is deployed |
| `sales-list-over-cap` | More than 32 entries | Retire old entries (runbook retirement procedure) |
| `proposed-body-drops-listed` (only with `--proposed-sales-body`), `proposed-body-sales-off`, `proposed-body-missing`, `proposed-body-unreadable` | The body about to be published would refuse a listed version, or is not a sales body | Regenerate it with `sales-admission.mjs sync` |

### `shipped-grammars`

Every client someone may have installed can still parse the live production sales body, the committed
`on` and `off` bodies (or the proposed body). A client that cannot parse the body refuses every sale,
so a new offer ID, a new field or a 33rd build would stop all purchases on shipped apps.

How: the shipped commits are every `version.json` revision that declared the paid tier (except the
unsold revisions named in `scripts/release/sales-list.mjs`), every later commit that changed either
grammar file, and HEAD. For each distinct revision of `packages/shared-types/src/product-policy.ts`
the gate compiles the committed source with Node's own TypeScript stripper and parses the body with
it in an isolated child process: an empty environment, Node's permission model with read access to
the one compiled file only (no write, child process, worker or addon), the network globals deleted,
every module import refused and `process.getBuiltinModule` withdrawn. Old code from git never runs
in the gate's own process or sees its variables, and every step that runs this check holds no
secret. The Swift grammar (`StillKit/ProductPolicy.swift`) cannot run on a Linux runner, so the gate reads
its closed sets (schema, limits, environments, surfaces, channels, offers, sales fields) at the same
commit and refuses when they differ from the TypeScript twin's. That is faithful because both
implementations are pinned to identical verdicts by the shared vectors in
`packages/shared-types/fixtures/product-policy-vectors.json`, which `product-policy-vectors.test.ts`
and StillKit's `ProductPolicyVectorTests` both run, with the case count pinned. The browser extension
compiles the same TypeScript file.

| Code | Meaning | Fix |
|---|---|---|
| `shipped-grammar-refuses` | Clients built at the named commit refuse the body | Do not publish it. A new offer must first ship in every client and stay out of production until old versions are retired |

The live body's result is advisory (a warning) when the run is about to replace it
(`--sales-source proposed`) or does not change it (`--live-body-advisory`, the deploy's purchase
operations): a broken live body must never block its own repair or an unrelated fix.
| `swift-grammar-drift` | Swift and TypeScript closed sets differ at a commit | Fix the twin and its vectors |
| `grammar-unreadable`, `swift-grammar-unreadable` | A grammar file is missing or cannot be read | Investigate before any sales change |

### `access-mappings`

Run `node scripts/release/customer-protection.mjs coverage` whenever a product or access mapping
changes. Register each new product, price and entitlement in `config/protected-purchases.json` in
the same pull request as the code that recognises it. The scan checks Apple verification, the
Swift catalog and StoreKit file, RevenueCat mappings, web checkout and product-list templates.
For Stripe, record the logical name and the production secret name. Keep live IDs out of Git.

Registry schema 2 puts `term` on every item. The benefit defines which features the buyer gets.
Use `still_pro_v3` for the Pro extras and select the term by product.

| Product | Term |
|---|---|
| Every historical 1.x and Still Pro purchase, including retired Stripe prices | `lifetime` |
| `still_pro_monthly`, `still_pro_yearly` | `subscription` |
| `still_pro_trial_30d` (Apple backup only) | `trial` |

The backup trial can only start the account trial. Keep it out of Restore and RevenueCat grants.
Use a separate RevenueCat entitlement for subscriptions. Keep the lifetime entitlement and the
`still_sync` restoration path intact. Schema 1 files remain readable with lifetime benefits only.

The validator checks the ten original lifetime entries independently of the proposed registry.
If it names a missing or changed entry, restore the original identifier, term, benefit, stores
and secret bindings. Append new entries separately. For any future lifetime item, extend
`lifetimeItems` in `scripts/release/customer-protection.mjs` in the same change. Run
`node --test scripts/release/customer-protection.test.mjs` to check every lifetime entry and
verify that past buyers still get every Pro feature.

With proposed values the gate also dry-runs the
production server's own parsers under Deno through `scripts/release/purchase-gate-parsers.ts`:
`checkAccessProductMappings` (the list itself, at most 64 entries), `parseAppleProducts`,
`readAccessProductMappings` (the list bound to the active price `STRIPE_PRICE_ID` and the retired
prices `STRIPE_RETIRED_PRICE_IDS`, as every access route reads it) and `readManagedCheckoutBindings`
(the checkout bindings, including `STRIPE_PRICE_AMOUNT_MINOR`). Credentials are placeholders that
only satisfy their shape; Deno runs with no permission and receives only the values, on stdin. A
refusal shows the server's own reason code, the same text the server logs (setting, entry position
and rule, such as `ACCESS_PROVIDER_PRODUCTS_JSON:retired_0:no_mapping` or
`STRIPE_PRICE_AMOUNT_MINOR:missing_or_invalid`), never a value.

The gate then checks that every registered RevenueCat product is still mapped once on every store
its registry item lists (`still_sync` and `still_pro_v3` on `app_store`, which in RevenueCat carries
iPhone, iPad and Mac purchases alike, and `still_sync_web` on `rc_billing`), that the configured Stripe price is mapped, and that every retired
Stripe price keeps exactly one stripe entry, matching the server (`checkStripeMappings`): its buyers
are recognised only through that entry. The retired prices are the proposed `STRIPE_RETIRED_PRICE_IDS`
plus the registry's `retired_live_ids`; they are named by position, never by ID. A proposal that
changes the price must also list every registered retired price in `STRIPE_RETIRED_PRICE_IDS`
(`retired-price-not-listed`), because the server refuses a Stripe entry for a price it does not list.
One bad, duplicate or over-cap entry makes the server reject the whole mapping, which turns web
checkout off for everyone and can block past buyers' access renewals.

The mapping may change on its own (a mapping-only rotation passes; only the registry's retired prices
are required then, because the retired list is not proposed). A changed `STRIPE_PRICE_ID` or
`STRIPE_PRODUCT_ID` needs the mapping and both IDs in the same proposal, because the server binds the
mapping's Stripe entry to the price and a value not proposed cannot be read. The checkout binding
needs `STRIPE_PRICE_AMOUNT_MINOR` with the price; without it the server refuses checkout.

When `STRIPE_PRICE_AMOUNT_MINOR` is proposed, it is compared with the browser Still Pro price label
this commit builds into the next Chrome and Firefox release
(`packages/ext-chromium/lib/still-pro-web-price.json`). Equal passes. A staged amount above the label
fails (`web-price-label-below-charge`) in every run: whenever checkout is open the charge equals the
configured amount, so customers would be charged more than the extension shows. A staged amount below
the label never overcharges anyone, so it fails only in a price switch
(`web-price-label-above-new-price`): the commit a switch deploys must carry the new label, or the next
extension release keeps showing the old, higher price. Outside a switch it passes with a note: it is
the window of an increase whose higher label is released before the rotation, or a mistyped amount
that the server refuses at checkout. The deploy cannot read the current values, so it cannot tell
whether a run switches the price: there a staged amount below the label is a note, and the
`purchase-secrets` rotation, which knows, refuses a switch whose new amount differs from the committed
label (runbook `docs/release/purchase-routes-and-secrets.md`). Stripe Checkout shows the charged
amount before payment either way.

The proposed product IDs are compared with RevenueCat's by the `revenuecat` check in a run that has
both the proposal and `REVENUECAT_CATALOG_KEY` (`revenuecat-mapping-id-changed`); the deploy holds no
RevenueCat key, so run the gate with `--proposed-mappings <file>` and the key before staging a new
mapping.

| Code | Meaning |
|---|---|
| `coverage-missing` | Code recognises a product the registry does not protect |
| `mapping-parse-refused`, `apple-products-refused`, `mapping-binding-refused`, `checkout-bindings-refused` | The server would reject the proposed values (the server's reason follows the parser name) |
| `mapping-missing-protected-product` | A product a past buyer owns would no longer grant access, or a retired Stripe price is not mapped exactly once |
| `retired-price-not-listed` | A registered retired Stripe price is missing from the proposed `STRIPE_RETIRED_PRICE_IDS` |
| `mapping-pair-incomplete` | A changed price or product was proposed without the mapping and both IDs |
| `mapping-dry-run-unavailable` | Deno is missing, so the proposed values cannot be shown to parse |
| `web-price-label-below-charge` | The proposed amount is above the committed browser price label |
| `web-price-label-invalid` | The browser price label setting has no valid `still-pro-v3` USD amount |

### `stripe` (needs `STRIPE_CATALOG_KEY`)

Read-only, with a restricted key that can read products and prices: the configured price
(`STRIPE_LIVE_PRICE_ID`) is active, one-time, live and on the configured product
(`STRIPE_LIVE_PRODUCT_ID`), the product is active, the price is in usd (the only currency the server
sells in) and, when `STRIPE_LIVE_PRICE_AMOUNT_MINOR` is set, its `unit_amount` equals that configured
amount (the server refuses a completed checkout whose price has another amount), and every retired
price (registry `retired_live_ids` plus `STRIPE_RETIRED_PRICE_IDS`) can still be retrieved on a
registered product. Without the amount the comparison is not made and the note says so.
Requests use the API version the server pins. Endpoints:
[Retrieve a price](https://docs.stripe.com/api/prices/retrieve) (`GET /v1/prices/{id}`) and
[Retrieve a product](https://docs.stripe.com/api/products/retrieve) (`GET /v1/products/{id}`).
Codes: `stripe-price-missing`, `stripe-price-inactive`, `stripe-product-mismatch`,
`stripe-price-not-one-time`, `stripe-price-not-live`, `stripe-price-not-usd`,
`stripe-price-amount-mismatch`, `stripe-product-missing`,
`stripe-product-inactive`, `stripe-retired-price-missing`, `stripe-retired-price-moved`,
`stripe-config-invalid`, `stripe-unreadable`. Skipped without the key or the two live IDs.

### `revenuecat` (needs `REVENUECAT_CATALOG_KEY`)

Read-only, with a v2 secret key holding `project_configuration:projects:read` and
`project_configuration:entitlements:read`: every registered RevenueCat product, the configured Stripe
price and every retired Stripe price (registry `retired_live_ids` plus `STRIPE_RETIRED_PRICE_IDS`) is
attached to its benefit's entitlement, and the entitlement is
active. With proposed mapping values in the same run, each entry's `product_id` must be the RevenueCat
product with that store identifier (and app, when RevenueCat names one). The project is
`REVENUECAT_PROJECT_ID` when set, otherwise the key's only project. Endpoints:
[List projects](https://www.revenuecat.com/docs/api-v2/project) (`GET /v2/projects`),
[List entitlements and Get products attached to an entitlement](https://www.revenuecat.com/docs/api-v2/entitlement)
(`GET /v2/projects/{project_id}/entitlements`,
`GET /v2/projects/{project_id}/entitlements/{entitlement_id}/products`), following `next_page`.
Codes: `revenuecat-product-detached`, `revenuecat-mapping-id-changed`, `revenuecat-entitlement-missing`,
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
`checkout-probe-unexpected`, `checkout-probe-unreachable`, `checkout-route-unconfigured`. The
production deploy runs it as advisory: a Supabase outage must not block a repair or the off switch.

## What is skipped without keys

| Check | Needs | Where it is held |
|---|---|---|
| `stripe` | `STRIPE_CATALOG_KEY`, `STRIPE_LIVE_PRICE_ID`, `STRIPE_LIVE_PRODUCT_ID` (optional `STRIPE_RETIRED_PRICE_IDS`, `STRIPE_LIVE_PRICE_AMOUNT_MINOR`) | `payments-catalog` environment secrets, the same values as the deploy's `PROD_STRIPE_PRICE_ID`, `PROD_STRIPE_PRODUCT_ID`, `PROD_STRIPE_RETIRED_PRICE_IDS` and `PROD_STRIPE_PRICE_AMOUNT_MINOR` |
| `revenuecat` | `REVENUECAT_CATALOG_KEY` (optional variable `REVENUECAT_PROJECT_ID`) | `payments-catalog` environment |
| `apple-iap` | `ASC_ISSUER_ID`, `ASC_KEY_ID`, `ASC_PRIVATE_KEY` | `apple-release` environment |
| `access-mappings` dry run | proposed values (file or `PROD_*` staged secrets) and Deno | the deploy's purchase operations |

The gate only reads, but the two catalog keys are shared with the jobs that create products and
prices, so they also need write access: the [abilities check](agent-operations.md) names each
permission and proves it.

The release workflows hold no Stripe or RevenueCat key, so those checks are not run there; run
`purchase-gate.yml` for them. Its `providers` and `apple` jobs exist only for the keyed checks, so
they pass `--fail-skipped`: a missing key fails the job instead of reporting a pass. Create `payments-catalog` with a custom deployment branch policy that lists only `main` and admin
bypass off, before adding its secrets
(the owner adds them with `gh secret set --env payments-catalog`; agents never type keys).

## In the production deploy

The apply job runs the gate after the freshness check and immediately before the apply step, in two
steps:

1. **No secret** (the step runs every shipped grammar from git):
   - `production-sales-policy`: `--only sales-list,shipped-grammars,access-mappings,checkout-probe
     --surface server --sales-source proposed --sales-mode <policy_mode> --advisory checkout-probe`. The
     committed body being published must enable sales and parse on every shipped client. The live
     body is advisory, so a broken live body never blocks its repair. With `policy_mode=off` (the
     emergency switch) every failure is a warning, so an off run always passes.
   - `purchase-secrets`, `purchase-functions`, `purchase-functions-sync-settings`: `--only
     sales-list,shipped-grammars,checkout-probe --surface server --advisory sales-list --advisory
     checkout-probe --live-body-advisory`. These operations do not change the sales list or the live
     body, so neither may block them; the committed bodies must still parse on every shipped client.
2. **The staged values only** (`purchase-secrets` and the functions operations): `--only
   access-mappings --surface server --proposed-mappings-env PROD_`. The step receives only the staged
   mapping, product and price identifiers, the retired price list and the price amount
   (`PROD_STRIPE_PRICE_AMOUNT_MINOR`, `PROD_STRIPE_RETIRED_PRICE_IDS`; never a key, token, webhook
   secret or database URL) and dry-runs the server
   parsers of the commit being deployed against them. For the functions operations that proves the
   new parsers still accept the values the last rotation staged; when those are not held, the dry
   run is skipped and said so. The same check compares the staged amount with the browser price label
   (see `access-mappings`).

   **This step does not compare the staged amount with Stripe.** It deliberately holds no credential,
   so it cannot read the Price. Two other guards cover a wrong `PROD_STRIPE_PRICE_AMOUNT_MINOR`:
   - Before staging, run `purchase-gate.yml` (its `stripe` check, `payments-catalog` environment) with
     the mirrored `STRIPE_LIVE_PRICE_ID` and `STRIPE_LIVE_PRICE_AMOUNT_MINOR`; it reads the Price and
     fails `stripe-price-amount-mismatch` when they differ.
   - The authoritative guard is the checkout server itself: before every creation claim it reads the
     active Price from Stripe and refuses the checkout (502, nothing recorded, no claim spent) unless
     its amount, currency, type, product and active flag match configuration
     (`verifyActivePrice` in `supabase/functions/_shared/managed-checkout.ts`). A wrong amount stops
     new sales until it is fixed; it can never strand a customer's checkout.

The checkout probe is advisory in both, because a Supabase outage must not block a repair or the off
switch. `proposed-body-drops-listed` is not claimed here (see `sales-list`).

## The workflow

`purchase-gate.yml` (manual or `workflow_call`, main only): `gate` (no environment, no secret),
`providers` (`payments-catalog`), `apple` (`apple-release`, the key reaches one read-only step). Each
keyed job first runs `purchase-gate.mjs protection` with the run token (read-only) and stops unless
its environment is main-only by a custom branch policy with no admin bypass, then runs its checks with
`--fail-skipped`. Then
`rehearsals` (starts every `supabase-*-rehearsal.yml` on main with the run token, whatever files
changed; each accepts `workflow_dispatch` and does exactly what it does on a pull request), and an
always-run `receipt` job that combines every part into the `purchase-gate-receipt` artifact.

## Purchase watch

`purchase-watch.yml` runs every 6 hours (and by hand, with an optional dry run) in the
`posthog-config` environment with `POSTHOG_AGENT_KEY` (a personal key with Query Read). It sends
HogQL to PostHog project 624923 ([query API](https://posthog.com/docs/api/queries):
`POST /api/projects/624923/query/`) and counts devices (`properties.$device_id`) for the last 72 hours
by surface, `app_version` and channel: `apple` for `app_store` and `mac_app_store` purchases, `web`
for web checkout (`purchase_origin` `web` or `account`), judged apart so a failure on one channel is
not hidden by the other:

| Check | Alarms when | Likely cause |
|---|---|---|
| `not-allowed` | `purchase_failed` with reason `not_allowed` on a version the reviewed sales list (`PRODUCTION_SALES_BUILDS`) admits, from at least 2 devices and at least a fifth of that version's starting devices on that channel | The live sales list differs from the reviewed one, or sales are off |
| `failure-rate` | At least 5 devices started and 2 failed, and the failure share is at least twice the same surface and channel's previous 14 days and 25 points above it (or half, with no baseline) | A price, catalog, secret or portal change |
| `no-outcome` | At least 3 devices, and half of those that started more than 2 hours ago, have no completed, cancelled, failed, pending or checkout-returned event | A hung purchase or a lost result |

A `not_allowed` refusal of a version the list does not admit (a test build, a retired version) is
expected: the log names it and nothing alarms. The release tests already refuse a version that is not
on the list, so a listed version refused is the signal that matters.

On an alarm it opens or updates the single open issue titled **Purchase watch alert** that the
workflow's bot (`app/github-actions`) opened, and the run fails; when every check is clear it closes
that issue. An issue with the same title opened by anyone else is ignored, never edited or closed.
The issue and the log name only the check, the surface, the version and the channel, and link the
run; read the numbers in PostHog. Without the key a scheduled run fails (the watch would otherwise be
off without anyone noticing) and a manual run prints a warning and changes nothing.

The PostHog project key ships inside every client, so anyone can send purchase events, including
forged `purchase_failed` ones. The watch is a prompt to look, never proof: nothing acts on it
automatically, every alarm needs several devices, and surface, version and channel strings outside
the closed sets or the version shape are printed as "unrecognised".

Follow-up, not built: a write-free database summary (recovery-required rights, open checkouts
stranded by a configuration change, webhook failures) needs a migration with a read-only view and is
out of scope here.
