# Production purchase routes and secrets: protected operations

This puts the production purchase routes and their function secrets on the hosted project (V3
go-live runbook steps 2.3 and 2.4, gap G3), and redeploys the App Review sign-in route
`review-signin` (runbook step 2.7). Every change goes through the protected **Supabase
production deploy** workflow (main only, no admin bypass; no owner approval since 21 Dec 2026).
Nothing here is done with the
Supabase CLI, in the Supabase dashboard or in the SQL editor.

The code is `scripts/backend/deploy/purchase-operations.mjs`. The closed route lists are
`PURCHASE_FUNCTIONS`, `SYNC_SETTINGS_FUNCTIONS` and `REVIEW_SIGNIN_FUNCTIONS` in
`scripts/backend/deploy/qa-function-bundles.mjs`.

## The operations

| Operation | What it does | Modes |
|---|---|---|
| `purchase-functions` | Deploys exactly these routes, in this order, as sealed single-file bundles built from the planned commit, each read back byte for byte: `product-policy` (verify_jwt false), `export-user-data` (true), `retry-web-cancellations` (false), `delete-user` (true), `verify-apple-access` (false), `link-apple-access` (true), `reconcile-entitlement` (true), `start-trial` (true), `manage-web-subscription` (true), `complete-web-checkout` (true), `revenuecat-webhook` (false), `stripe-webhook` (false), `create-web-checkout` (true). Completion and the webhooks deploy before `create-web-checkout` so a partial run leaves the new checkout writer off until its readers are ready. A route already at the planned source is left alone. Never deploy `create-web-checkout` on its own ahead of `complete-web-checkout` and `stripe-webhook`. | `plan-only`, `apply` |
| `purchase-functions-sync-settings` | Deploys `sync-settings` (verify_jwt true) alone. It serves the released 2.x apps' free sync, so it is a separate run with its own approval. | `plan-only`, `apply` |
| `purchase-secrets` | Copies each GitHub environment secret `PROD_<NAME>` to the function secret `<NAME>`, and sets `ACCESS_PROOF_ENVIRONMENT` to `production` itself. `apply` installs absent names and refuses if a name already holds a different value. `rotate` replaces only names that already hold a value. | `plan-only`, `apply`, `rotate` |
| `purchase-retry-schedule` | Verifies migrations 0031, 0033 and 0034 and the deployed worker, then activates the fixed private schedule only in apply mode. | `plan-only`, `baseline-only`, `apply` |
| `review-signin-function` | Deploys `review-signin` (verify_jwt false) alone, the same way as `sync-settings`: a sealed single-file bundle built from the planned commit and read back byte for byte, left alone if already at that source. It serves the App Review sign-in, so it is a separate run with its own approval. It never sets, rotates or changes a secret. | `plan-only`, `apply` |

`policy_mode` is always `none`; `migrations`, `functions`, `policy_expected_revision`,
`subjects_sha256` and `baseline_sha256` stay empty.

The purchase and review deployments require migration `0031`. The cancellation retry route accepts
only authenticated database jobs with one-use nonces. It retries both queues. The analytics
deployment also includes `delete-user`, so both sets of bundles must use the same reviewed handler.

Each function step refuses before any write unless:

- the hosted migration history holds every migration in `supabase/migrations` at the planned commit
  (no pending migration; for `sync-settings` this includes `0024`, the released-app settings guard);
- the purchase configuration names in `ROUTE_SECRETS[purchase-functions]` all exist, including
  the live Stripe bindings, production access signer, Apple verification and RevenueCat mappings,
  plus `ENTITLEMENT_WRITER_DB_URL` and `PRODUCT_POLICY_READER_DB_URL`;
- `SETTINGS_WRITER_DB_URL` exists for the separate `sync-settings` deployment;
- `REVIEW_SIGNIN_EMAIL`, `REVIEW_SIGNIN_CODE` and `ENTITLEMENT_WRITER_DB_URL` exist for the separate
  `review-signin` deployment. This check is by name only. The Management API's secret list carries
  each name and a digest of its value (sent to the runner over TLS); the operation keeps the names,
  drops the digests in memory without recording or comparing them, and compares secret names before
  and after the upload. It never sees a value. A missing name stops the run with
  `missing_secret:<NAME>`. No operation here can write the `REVIEW_SIGNIN_*` values; see
  [Review sign-in secrets](#review-sign-in-secrets).

Apply the reviewed production purchase secrets before deploying purchase functions. The gate checks
presence; a complete offline runtime-configuration check and provider read-back remain required
before enabling sales. Runtime handlers refuse incomplete or invalid configuration as a second check.

`purchase-secrets` refuses before any write if the Secrets-only token can read the project's
functions, a `PROD_*` name is unknown, a value has stray whitespace, a key group is incomplete, the
access-proof private key does not match its public key, or a product list is not a non-empty JSON
array. No value, and no digest of a value, appears in a plan, a log or a closing record.

## Activate cancellation retries

Use the protected **Supabase production deploy** workflow on `main` with the same reviewed
commit as `purchase-functions`. Select `purchase-retry-schedule`, leave `policy_mode` at
`none` and leave all optional inputs empty, including the QA baseline digest.

Each environment rotates through batches of up to 50 pending cancellations. A failed
read can skip a turn. Later sweeps revisit unacknowledged requests and change which
request goes first. Only a matching acknowledgement removes work. The original
request time still controls the overdue alert.

Migration 0034 is forward-only. Compare the pending count and fingerprint on either
side of the migration. If they differ, keep the relay paused and reconcile changes
against concurrent acknowledgements before proceeding. If the new readers need to
be reverted, use a reviewed forward migration restoring the two 0031 readers and
their verification checks. Preserve all outstanding requests and their timestamps.
Rehearse and verify both environments before enabling the relay again.

1. Run `plan-only` to inspect the worker digest and proposed 15-minute schedule.
2. Run `baseline-only` to verify the migration history, 0031, 0033 and 0034 catalog checks, secret
   names, deployed worker bytes and JWT setting. Only `ready` allows activation. An `active`
   result means that the exact binding already exists. Investigate all other outcomes without
   changing grants, previous jobs or the existing project binding.
3. Provision the dedicated relay login only after 0033 verifies. In a private psql session
   as the migration owner, use verified TLS and a new password from the secret manager.

   ```sql
   SET password_encryption = 'scram-sha-256';
   \password still_cancellation_relay
   ALTER ROLE still_cancellation_relay LOGIN;
   ```

   Store the URL as `STILL_CANCELLATION_RELAY_DB_URL` in the dedicated main-only `cancellation-relay`
   environment. Use the production session pooler on port 5432 with database `postgres`, user
   `still_cancellation_relay.<project-ref>` and a percent-encoded password. Never put it on
   the command line. The pinned public CA in `scripts/backend/certs/supabase-root-2021.crt`
   matches the [Supabase CLI](https://github.com/supabase/cli/blob/develop/apps/cli/src/command-internal/supabase-ca-templates/prod-ca-2021.ts).
   Run **Web cancellation relay** manually to check TLS and login permissions without redeeming a slot.
4. Run the protected `purchase-retry-schedule` operation in `apply` mode. It repeats the checks,
   then binds the deployment project to `still-retry-web-cancellations`. The closing record must
   show the schedule verified or unchanged. If readback fails, run `baseline-only` before
   any other change. Set repository variable `STILL_CANCELLATION_RELAY_ENABLED` to `true` only
   after the protected checks pass. To pause the relay, set that variable to `false` and
   disable its login with `ALTER ROLE still_cancellation_relay NOLOGIN PASSWORD NULL;`.

The runner requires psql 16 or newer and named pg_cron jobs. The database authorizes at most
one attempt per quarter-hour with pending work. The protected runner redeems that slot over
verified TLS and passes a two-minute, single-use credential to the fixed Edge Function.
The worker checks both queues. A missed run leaves the pending work for a later slot.
Provider confirmation is required to close the cancellation.

Treat the relay login as a sensitive database credential. Its single explicit application grant
does not remove any permissions the hosting provider gives to PUBLIC roles. Keep its secret
separate from analytics, development clients and provider keys.

The direct pg_net path remains inactive. The [outgoing request queue](https://supabase.com/docs/guides/database/extensions/pg_net)
can expose HTTP headers to database roles. Never loosen the 0031 transport check, edit provider-owned
grants, or send the relay credential through that queue. The two schedules cannot be active together.

## Secret names the owner creates

Create these in GitHub, **Settings, Environments, supabase-production, Environment secrets**. Values
come from the providers and never enter Git, a chat or a document.

| GitHub environment secret | Function secret | Needed |
|---|---|---|
| `PROD_ACCESS_PROOF_KEY_ID` | `ACCESS_PROOF_KEY_ID` | Required (group: access-proof key) |
| `PROD_ACCESS_PROOF_PRIVATE_KEY_PKCS8_BASE64` | `ACCESS_PROOF_PRIVATE_KEY_PKCS8_BASE64` | Required (group: access-proof key) |
| `PROD_ACCESS_PROOF_PUBLIC_KEY_HEX` | `ACCESS_PROOF_PUBLIC_KEY_HEX` | Required (group: access-proof key) |
| `PROD_ACCESS_APPLE_PRODUCTS_JSON` | `ACCESS_APPLE_PRODUCTS_JSON` | Required |
| `PROD_ACCESS_PROVIDER_PRODUCTS_JSON` | `ACCESS_PROVIDER_PRODUCTS_JSON` | Required (engineering builds it from the RevenueCat read-back, runbook V30; keep the legacy entries, see below) |
| `PROD_APP_STORE_SERVER_ISSUER_ID` | `APP_STORE_SERVER_ISSUER_ID` | Required |
| `PROD_APP_STORE_SERVER_KEY_ID` | `APP_STORE_SERVER_KEY_ID` | Required (group: App Store key) |
| `PROD_APP_STORE_SERVER_PRIVATE_KEY` | `APP_STORE_SERVER_PRIVATE_KEY` | Required (group: App Store key) |
| `PROD_APPLE_SANDBOX_REVIEW_ENABLED` | `APPLE_SANDBOX_REVIEW_ENABLED` | Optional; exact `true` or `false`, absent means off |
| `PROD_REVENUECAT_PROJECT_ID` | `REVENUECAT_PROJECT_ID` | Required |
| `PROD_REVENUECAT_ACCESS_SECRET_API_KEY` | `REVENUECAT_ACCESS_SECRET_API_KEY` | Required |
| `PROD_REVENUECAT_SECRET_API_KEY` | `REVENUECAT_SECRET_API_KEY` | Required, but already set since July: stage it only to replace it |
| `PROD_REVENUECAT_WEBHOOK_TOKEN` | `REVENUECAT_WEBHOOK_TOKEN` | Required, but already set since July: stage it only to replace it |
| `PROD_STRIPE_SECRET_API_KEY` | `STRIPE_SECRET_API_KEY` | Required |
| `PROD_STRIPE_ACCOUNT_ID` | `STRIPE_ACCOUNT_ID` | Required |
| `PROD_STRIPE_WEBHOOK_SECRET` | `STRIPE_WEBHOOK_SECRET` | Required |
| `PROD_STRIPE_API_VERSION` | `STRIPE_API_VERSION` | Required |
| `PROD_STRIPE_PRICE_ID` | `STRIPE_PRICE_ID` | Required: the active price every new web checkout uses |
| `PROD_STRIPE_PRICE_AMOUNT_MINOR` | `STRIPE_PRICE_AMOUNT_MINOR` | Required: the active price's unit amount in minor units (cents), digits only; checkout refuses a Stripe price whose amount differs |
| `PROD_STRIPE_RETIRED_PRICE_IDS` | `STRIPE_RETIRED_PRICE_IDS` | Optional: comma-separated (no spaces) live price IDs no longer sold; their buyers stay recognised and their open checkouts still complete. Only ever append |
| `PROD_STRIPE_PRODUCT_ID` | `STRIPE_PRODUCT_ID` | Required |
| `PROD_REVENUECAT_STRIPE_PUBLIC_API_KEY` | `REVENUECAT_STRIPE_PUBLIC_API_KEY` | Required |
| `PROD_WEB_RETURN_ORIGIN` | `WEB_RETURN_ORIGIN` | Required |
| `PROD_WEB_RETURN_PATHS_JSON` | `WEB_RETURN_PATHS_JSON` | Required |
| `PROD_TRIAL_ENABLED` | `TRIAL_ENABLED` | Optional, exact `true` or `false`, off by default |
| `PROD_APPLE_BACKUP_TRIAL_ENABLED` | `APPLE_BACKUP_TRIAL_ENABLED` | Optional, exact `true` or `false`, off by default |
| `PROD_STRIPE_MONTHLY_PRICE_ID` | `STRIPE_MONTHLY_PRICE_ID` | Optional recurring group, live monthly price |
| `PROD_STRIPE_MONTHLY_PRICE_AMOUNT_MINOR` | `STRIPE_MONTHLY_PRICE_AMOUNT_MINOR` | Optional recurring group, `99` USD cents |
| `PROD_STRIPE_YEARLY_PRICE_ID` | `STRIPE_YEARLY_PRICE_ID` | Optional recurring group, live yearly price |
| `PROD_STRIPE_YEARLY_PRICE_AMOUNT_MINOR` | `STRIPE_YEARLY_PRICE_AMOUNT_MINOR` | Optional recurring group, `599` USD cents |

"Required" means the name must hold a value after an `apply`: either staged now or already present.
A group's names are staged together or not at all. `ACCESS_PROOF_ENVIRONMENT` is not staged; the
operation writes `production`.

### Trial and subscription settings

A lifetime-only deployment can omit all six offer settings. Omission keeps any installed value,
including during rotation. Use an explicit `false` to switch off an installed flag. Keep both
trial flags off until the corresponding launch is authorized. The Apple backup also requires
the trial switch and the reviewed Apple product. Use `apply` for a first installation and
`rotate` for a different value on an installed flag.

Verify the live catalog first. Stage the four recurring fields together with the existing product,
lifetime price, retired list if present and provider mappings. The monthly and yearly prices must
differ from each other and from every active or retired lifetime price. The proposed-mapping gate
runs the server parsers before writing. It has no provider credentials. The catalog check verifies
the actual Stripe amounts and intervals. Keep recurring prices out of the lifetime mappings and
retired list. Keep previously sold prices available to the server when turning off new sales.

**`ACCESS_PROVIDER_PRODUCTS_JSON` keeps the legacy products.** The server recognises a RevenueCat
purchase only when its product has an entry in this list (`supabase/functions/_shared/revenuecat-access.ts`
skips every other product). Besides the 3.0 entries (`still_pro_v3` on the Apple apps and the live
Stripe price), the list must keep the legacy entries with store identifiers `still_sync` (the Apple
products, entitlement `still_sync`) and `still_sync_web` (RevenueCat Web Billing, entitlement
`still_sync`). Without them, no pre-3.0 paid purchase is recognised for anyone. Check this whenever
the list is built (runbook V30) and at the production read-back after `purchase-secrets` (runbook
V14), by product identifier only; never copy the setting's value into a document.

## Changing the live lifetime web price

The server accepts the active price (`STRIPE_PRICE_ID` at `STRIPE_PRICE_AMOUNT_MINOR`) and every retired
price (`STRIPE_RETIRED_PRICE_IDS`). Each production checkout records the price it was created with
(migration 0030) and is checked against that record, and the configuration fingerprint excludes the
price settings, so a switch strands no open checkout. Every past buyer keeps access: the retired list
only grows, and each retired price keeps its `ACCESS_PROVIDER_PRODUCTS_JSON` entry and its RevenueCat
product.

Before every creation claim the server reads the active Price from Stripe and refuses the checkout
(502; nothing is recorded and the customer's one open checkout is not used) unless its amount,
currency, one-time type, product and active flag match configuration. A wrong
`STRIPE_PRICE_AMOUNT_MINOR` therefore stops new sales until it is corrected; it never strands a
checkout. A checkout whose Session disagrees with its recorded price is never fulfilled: while unpaid
the server expires the Session and closes the checkout (`closed_unpaid`), which frees the customer to
try again. A checkout whose one creation request Stripe refused (for example, the price was archived
in the minutes the server still trusted its last price check) has no Session at all; fifteen minutes
after its creation claim, once a complete Stripe list of that window shows no Session for it, the
server closes it the same way.

**Correcting a wrong `STRIPE_PRICE_AMOUNT_MINOR`.** A Stripe price's amount never changes, so a new
amount without a new price is always a correction. Read the price's amount in the Stripe dashboard,
set `PROD_STRIPE_PRICE_AMOUNT_MINOR` (and `STRIPE_LIVE_PRICE_AMOUNT_MINOR` in the `payments-catalog`
environment) to it, run `purchase-gate.yml` (its `stripe` check fails if the mirrored amount differs
from the price), then run `purchase-secrets` `plan-only` and `rotate` with only that one value staged.
The rotation refuses a correction staged with any other changed value
(`price-amount-correction-must-stand-alone`), so a half-staged price switch cannot pass as one. It
strands nothing: the amount is outside the configuration fingerprint and every checkout records its
own price. A wrong correction cannot overcharge anyone either: the server keeps refusing every
checkout until the amount matches Stripe. Sales resume within ten minutes, when each running
instance next reads the price.

One-time setup, in this order:

1. Stage `PROD_STRIPE_PRICE_AMOUNT_MINOR` with the current price's amount and run `purchase-secrets`
   `apply` (it installs the absent name; the running code ignores it). The route gate now requires it.
2. Apply migration 0030 (`operation=migrations`, plan-only then apply).
3. Deploy `purchase-functions` at the merged commit. Checkouts opened before this deploy keep
   resolving: the server accepts their legacy fingerprint while it still matches, and on its first
   use (then every ten minutes per instance) moves every operation carrying the legacy fingerprint to
   the current one and records the current one as adopted (`production_adopt_checkout_binding`).
4. Precondition for every price switch, checked automatically: the adoption sweep has run at least
   once, and no unresolved checkout operation (any status but `refunded` and `closed_unpaid`) still
   carries a legacy fingerprint a sweep recorded. Those are operations the old code wrote after the
   last sweep; a switch changes the legacy fingerprint, so it would strand them. The `purchase-secrets`
   rotation that switches the price runs `scripts/backend/deploy/sql/purchase-unadopted-operations.sql`
   (read-only, counts only) and refuses (`purchase-price-switch-unsafe`) with
   `checkout-binding-never-adopted` until a sweep has run, or `checkout-operations-not-adopted` while
   such an operation remains. Operations stranded earlier by other secret changes, and resolved ones,
   do not count: a switch changes nothing for them.

   The sweep runs only where the server reads or prepares a checkout operation: `create-web-checkout`
   and `complete-web-checkout` (once per function instance on its first such read, then at most every
   ten minutes), and `stripe-webhook` when it handles a Checkout Session event. A sign-in, an access
   check or a RevenueCat webhook does not run it. Ordinary checkout traffic after step 3 is enough. To
   run it without starting a checkout, a signed-in account with a confirmed email can POST
   `complete-web-checkout` with `access_schema` 1, its released `surface` and `build`, and a freshly
   generated random `operation_id`: the server sweeps, finds no such operation and answers 404
   (`checkout_operation_not_found`); nothing is created, claimed or charged. If the rotation still
   refuses with `checkout-operations-not-adopted`, wait ten minutes (the old code may have written an
   operation after the last sweep), trigger it again and retry; if it keeps refusing, stop and ask
   engineering, and do not switch the price.

Each switch:

1. In Stripe, add the new one-time price to the same product. Never delete or archive the old price.
   In RevenueCat, add a product for the new price and attach it to the `still_pro_v3` entitlement.
   Never archive, delete or detach the old RevenueCat product: the server grants a purchase only when
   its product is listed on the entitlement as `active` (`getRights` in
   `supabase/functions/_shared/revenuecat-access.ts`), so archiving it would stop recognising every
   buyer of that price. Each price change adds a product to the entitlement; the server reads the
   entitlement's product list through all its pages (RevenueCat pages it,
   https://www.revenuecat.com/docs/api-v2/entitlement), up to 500 products after the first page.
2. Change the browser label setting, `packages/ext-chromium/lib/still-pro-web-price.json`, to the
   new amount and merge it before step 5: the rotation refuses a switch whose new amount differs from
   the label committed at the commit it runs (`price-switch-amount-above-web-price-label`,
   `price-switch-amount-below-web-price-label`). For a price increase, also release the extensions to
   the Chrome and Firefox stores before step 5, so no customer is shown less than they will be charged.
   For a decrease, release them only after step 5, and cut no extension release between merging the
   label and the rotation. Released extensions keep their label until they update, and Stripe Checkout
   shows the charged amount before payment. The deploy's purchase gate fails a staged amount above the
   committed label (`web-price-label-below-charge`) in every run; it cannot tell whether a run switches
   the price, so it only notes a staged amount below the label (the window of an increase whose label
   is already released).
3. Update the GitHub environment secrets together: append the outgoing price to
   `PROD_STRIPE_RETIRED_PRICE_IDS`, set `PROD_STRIPE_PRICE_ID` and `PROD_STRIPE_PRICE_AMOUNT_MINOR` to
   the new price, and add the new price's entry to `PROD_ACCESS_PROVIDER_PRODUCTS_JSON` (keep every
   existing entry). Mirror the price, amount and retired list in the `payments-catalog` environment
   (`STRIPE_LIVE_PRICE_ID`, `STRIPE_LIVE_PRICE_AMOUNT_MINOR`, `STRIPE_RETIRED_PRICE_IDS`) and run
   `purchase-gate.yml`: its `stripe` check reads the new Price and fails if its amount differs from the
   mirrored amount, and its `revenuecat` check confirms every price's product is on the entitlement.
   The deploy's purchase gate dry-runs the staged values with the server's own parsers before the
   rotation writes anything (`docs/release/purchase-gate.md`); it holds no Stripe key, so the
   `purchase-gate.yml` run above is the provider read-back, and the server's pre-claim check is the
   last guard.
4. Check the customer-protection plan against the updated secrets: `set_active_price` with
   `identifier` set to the new price and `previous_identifier` set to the outgoing price. It is refused
   unless the new price is the live price in `PROD_STRIPE_PRICE_ID`, the outgoing price is in
   `PROD_STRIPE_RETIRED_PRICE_IDS`, and the new price is not a retired one.
5. Run `purchase-secrets` `plan-only`, then `rotate` with only those four values staged. The rotation
   refuses (`purchase-price-switch-unsafe`) unless the outgoing price (matched by digest) is in the
   staged retired list, the amount and mapping list are staged with it, the mapping list names the new
   price and every retired price exactly once, the retired list only grew, and no checkout operation
   is on an unadopted fingerprint (setup step 4), and the new amount equals the committed browser label
   (step 2). A new `STRIPE_PRICE_AMOUNT_MINOR` without a new `STRIPE_PRICE_ID` is a correction, not a
   switch (see above). The first switch creates `STRIPE_RETIRED_PRICE_IDS` in the same write.
6. For a decrease, now release the extensions with the new label (step 2).

Apple review access requires migration 0027 and the matching native binding verifier. Enable the
separate review switch only after those gates pass. Apple sandbox transactions then issue local
device access from an isolated review ledger; they cannot link to an account or enter the live
payment ledger. Keep review purchases out of production conversion reporting. The RevenueCat
webhook configuration is unchanged. To turn review issuance off, stage `false` through the
protected secret rotation operation; already issued local proofs retain their existing deadlines.

**Not handled here, on purpose.** `ENTITLEMENT_WRITER_DB_URL`, `PRODUCT_POLICY_READER_DB_URL` and
`SETTINGS_WRITER_DB_URL` are database sign-ins: each URL's password must match its role's stored
verifier, so a staged copy would not work. The first is live since 2.x; the `qa-sandbox-secrets`
operation installs the other two with their logins. `purchase-secrets` only reports whether each is
present. `PRODUCT_POLICY_ADMIN_DB_URL` (and the `product-policy-admin` route) is needed only if
decision D1 picks the owner page.

**Production Managed Payments.** The closed route set includes `complete-web-checkout` with
JWT verification and `stripe-webhook` without gateway JWT verification (the handler verifies the raw
Stripe signature). Stripe configuration accepts live server keys only, pins the API version, and
checks provider identifiers and HTTPS return locations before staging. The runtime additionally
checks the complete mapping, signer and Apple configuration. All required configuration must exist
before the first purchase route upload. QA-prefixed values remain outside this operation.

The unused RevenueCat Web Billing checkout URL is no longer staged. Existing hosted values are
preserved; this operation never deletes an unrelated secret. The existing RevenueCat webhook
portal settings remain unchanged.

## Review sign-in secrets

The owner sets and replaces `REVIEW_SIGNIN_EMAIL` and `REVIEW_SIGNIN_CODE` in the Supabase
dashboard: the production project, **Edge Functions**, **Secrets**, then add or edit the secret by
name and paste the value from the private App Review record. Never type or paste a value into a
terminal, a file in this repository, a chat, an issue or a workflow input. Then check the reviewer
sign-in (runbook V20): the approved address with the new code signs in, and a wrong code or an
unrelated address is refused. Supabase documents that a changed secret is read on the next request
without a redeploy. If the old code still works, stop and ask engineering: `review-signin-function`
leaves a route already at the planned source alone, so it cannot force a redeploy of the same commit.

While `REVIEW_SIGNIN_EMAIL` or `REVIEW_SIGNIN_CODE` is unset (for example after the reviewer path is
retired), `review-signin-function` refuses with `missing_secret:<NAME>`, so a fix to `review-signin`
cannot be deployed through the operation until both are set again. With either unset, the deployed
route refuses every review sign-in.

The earlier way, `supabase secrets set` with a private env file followed by a Supabase CLI deploy, is
historical and is no longer used for production.

## Before the first run

1. Merge the release commit to `main` and note it. Every run below uses that one commit. The plan
   binds that commit to the current bytes on `main` of the purchase tooling files
   (`purchase-operations.mjs`, `qa-function-bundles.mjs`, `deploy.mjs` and the production deploy
   workflow, among others). After any merge that changes one of them, note a new release commit at or
   after that merge and plan again. An apply still waiting for approval across such a merge stops at
   the freshness check before writing anything; plan it again from the new commit.
2. Confirm the hosted migration tail with DB-01 (read-only, no approval):
   `gh workflow run supabase-readonly-checks.yml --ref main -f check=DB-01 -f account=none -f account_b=none`
   ([read-only checks](qa-readonly-database-checks.md)). The tail must include `0024` and every
   later migration on the release commit. If not, apply the pending migrations first (runbook 2.2,
   `operation=migrations`). The function steps check this again for themselves and refuse with
   `history_missing:<version>`.
3. Stage and apply the reviewed production purchase secrets before deploying purchase functions.
   Confirm the `SUPABASE_QA_SECRETS_ACCESS_TOKEN` environment secret still exists and is a Supabase
   token limited to project secrets. `purchase-secrets` uses only this token and refuses
   (`secrets_token_too_broad`) if it can read functions.

## The operator sequence

Every operation follows the same three moves. Replace `<sha>` with the release commit.

1. **Plan-only run (no approval, no secret, nothing written).** Engineering starts it and reads the
   plan in the run summary: the digest, the routes and their bundle hashes, or the secret names.
2. **Start the apply.** Engineering starts the same command with `mode=apply` (or `rotate`). No owner
   click is needed (owner decision, 21 Dec 2026). If the environment still names the owner as a
   required reviewer, GitHub waits for that approval as before.
3. **Apply.** The job re-derives the plan, refuses if it differs from the one shown, checks
   that `main` has not changed a bound file, runs the gates, writes, verifies, and posts a closing
   record. Engineering reads the closing record before the next step.

| Step | Plan-only (move 1) | Apply (moves 2 and 3) | Check after |
|---|---|---|---|
| 2.3 routes | `gh workflow run supabase-production-deploy.yml --ref main -f commit=<sha> -f operation=purchase-functions -f policy_mode=none -f mode=plan-only` | the same with `-f mode=apply` | V13: the closing record lists each route `created`, `deployed` or `unchanged`; the dashboard shows the new versions |
| 2.3 sync-settings (separate) | `... -f operation=purchase-functions-sync-settings -f policy_mode=none -f mode=plan-only` | the same with `-f mode=apply` | DB-01 matches all migrations at the pinned commit (foundation through 0027; final analytics integration also 0028/0029); a released 2.1 app still syncs settings |
| 2.4 secrets | `... -f operation=purchase-secrets -f policy_mode=none -f mode=plan-only` | the same with `-f mode=apply` | V14: every name appears in Edge Functions, Secrets (names only); the routes answer without `unavailable` |
| Replace a value later | `... -f operation=purchase-secrets -f policy_mode=none -f mode=plan-only` | the same with `-f mode=rotate`, with only the new `PROD_*` values staged | the closing record shows `replaced` for exactly those names |
| 2.7 review sign-in route (separate) | `... -f operation=review-signin-function -f policy_mode=none -f mode=plan-only` | the same with `-f mode=apply` | the closing record lists `review-signin` as `deployed` or `unchanged`; a request of about 3,000 bytes for an address that is not the review address gets 400 (not 404) |

Run the `sync-settings` step only when the route on production predates the commit (runbook V11) and
`0024` is applied. If its production version already equals the commit, the step reports `unchanged`
and writes nothing. The same holds for `review-signin-function`: if the deployed `review-signin`
already matches the commit, it reports `unchanged`.

## Undo and recovery

- A route: redeploy the previous reviewed commit through the same operation. A failed run stops at
  the attempted route and marks it `outcome-unknown`; the earlier routes in the record are verified.
- A secret: run `purchase-secrets` with `mode=rotate`. If a value leaked, rotate it at the provider
  first, then stage the new value and rotate here.
- Never retry a run that recorded `outcome-unknown` without reading its closing record first.

## How CI rehearses it

- Every plan job (and the pull-request **Supabase operation rehearsal**) compiles the real bundles,
  then rehearses all four operations on a throwaway database with the Management API and GitHub
  stubbed: refusals first, then routes, sync-settings, secrets apply, repeat, rotate, and
  review-signin (a pending migration, each missing review secret and an added route are refused;
  then only `review-signin` deploys and no secret changes), and a check that no value reaches any
  record.
- The pull-request **Supabase purchase function rehearsal** compiles the real routes, including
  `review-signin`, through the same compiler boundary and starts every sealed upload with no
  environment, no network and no write access. The `review-signin` upload must answer an oversized
  request with 400.
