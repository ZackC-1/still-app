# Shared-hosted sandbox QA

This runbook implements the activation sequence in
[the shared-hosted QA plan](../plans/2026-10-08-001-feat-shared-hosted-paid-sandbox-qa.md).
Use the existing hosted backend with the designated test accounts. Free blocking and optional free
settings sync remain independent of purchases. Source review, CI and merged PRs establish source
readiness; they do not establish hosted or installed-device acceptance.

## Before an approval packet

Freeze the reviewed source and capture a fresh read-only target baseline. Record the exact project,
migration history, prerequisite objects, production RPC definitions/owners/ACLs/security properties,
role memberships, enabled routes/JWT settings and configuration-name presence. Preserve private
account lists, credentials and database fingerprints outside Git and public CI logs.

Required 0015/0016/0019/0020/0021/0031 history, their current objects and the sandbox policy row must exist
and pass the current prerequisite and QA catalog gates. Earlier migration gates deliberately pin
their original schema and RPC bodies; running those unchanged against the latest schema is not a
valid prerequisite check. If current objects are missing, stop and prepare a separately reviewed
prerequisite change. A successful disposable-database rehearsal does not establish those objects
on the hosted target.

The generic migration workflow refuses caller-selected Edge Function deployment. The separate
fixed `qa-sandbox-functions` operation deploys only the ten sealed QA bundles through the
protected workflow. Its `baseline-only` mode is the read-only readiness check: when the catalog gate
fails, the closing record lists the fixed issue codes from the 0021 gate and the current
prerequisite query (for example `role_not_login:<role>`, `role_membership:<role>` or
`sandbox_sales_policy_missing`) and `missing_secret:<NAME>` for each absent required secret name.
It never lists catalog facts, digests or values. Do not deploy from a developer shell or treat the
synthetic foundation workflow as production authority.

The migration receipt can report `applied-verified-counts-changed` when a private full-row invariant
changes while catalog verification passes. Investigate that warning before preparing a function
activation packet. Concurrent production traffic can change those fingerprints, so the warning
does not identify the cause. A successful migration exit code alone never authorizes QA activation.

Every protected run checks that `supabase-production` is restricted to `main` with no admin bypass.
The separate GitHub reviewer requirement was removed on 21 Dec 2026. On 2026-10-09 the
pending database updates 0014 through 0021 began to be applied one protected run per step, each
from the last `main` commit on which that update was the newest one. PR #373 bound the deploy
configuration so this catch-up can run, and PR #374 lets the 0021 end-state check run before 0021
is applied. For this release confirm the hosted history matches the planned commit through `0031`.

## Exact route scope

The compiled client profile is `shared-hosted-sandbox`; it must agree with sandbox public trust in
the browser, WebView, Apple app and Safari extension. Unknown configuration holds requests and
never falls back to production. The sandbox has nine client routes and a separate provider receiver.

| Function | Gateway JWT | Authority |
| --- | --- | --- |
| `qa-sandbox-product-policy` | false | Public policy read through the existing narrow reader |
| `qa-sandbox-sync-settings` | true | Authenticated subject-owned free settings |
| `qa-sandbox-reconcile-entitlement` | true | Current Auth and fixed sandbox account access |
| `qa-sandbox-verify-apple-access` | false | Independently verified sandbox Apple local possession |
| `qa-sandbox-link-apple-access` | true | Deliberate account link; transfer also proves the source |
| `qa-sandbox-start-trial` | true | Enabled QA subject and eligible sandbox trial |
| `qa-sandbox-manage-web-subscription` | true | Enabled QA subject and verified test subscription owner |
| `qa-sandbox-create-web-checkout` | true | Enabled QA subject and persisted managed operation |
| `qa-sandbox-complete-web-checkout` | true | Bound operation and verified current provider evidence |
| `qa-sandbox-stripe-webhook` | false | Dedicated webhook signature and bound sandbox observation |

JWT configuration is only the gateway boundary. Retain each handler's Auth, membership, environment,
provider and ownership checks. A response or import acknowledgement never grants Pro; accepted
signed access committed by the existing client/native authority does.

## Packet contents

Bind the following to one proposed execution scope before requesting approval:

- Protected source commit/tree, exact function entrypoints/import tree and bundle hashes, pinned
  toolchain and deployment-operation digest.
- Actual target/catalog baseline, exact migration/role/grant diff, production-writer preservation
  checks, old production Edge/new SQL compatibility and exact reviewed forward restoration.
- Secret names from the [blank server template](../../supabase/functions/qa-sandbox.env.example),
  private configuration fingerprints and privately held QA subjects; no secret or account values.
- Verified dedicated Stripe test account, exact product/price and API version, RevenueCat QA
  app/product/entitlement mapping and permissions, Apple sandbox mapping and matched signer/trust.
- Named notification endpoints, provider changes, bounded positive/negative probes, monitoring,
  disable/recovery procedure and residual signed-proof validity window.

Account registry insertion, QA-role creation, secret installation and provider configuration are
external writes. Include each intended action explicitly. Existing production billing, global live
secrets and production Edge bundles stay outside this packet.

## Activation order

Each row is a separate owner approval or portal visit. Do not start a row until the one before it
is verified. Operations marked *planned* are being built as separate reviewed PRs; until one is on
protected `main` with CI green, its row is blocked.

| Step | What happens | How | Verify before moving on |
| --- | --- | --- | --- |
| A. Preconditions | Hosted history matches the planned commit including `0031`; the support PRs are merged; the private secret bundle passes the offline check | Local only | Offline check prints `PASS overall` (see below) |
| B. Provider settings | Dedicated QA Apple In-App Purchase key; RevenueCat and Stripe sandbox checks; Stripe webhook endpoint for `qa-sandbox-stripe-webhook`; provider mapping bound to the sandbox price | Owner portal visits | Names and IDs read back; no values in Git or chat |
| C. Secrets and logins | Owner stores the Secrets-only token; the 20 required bundle values and any authorized optional values are staged as write-only environment secrets; `qa-sandbox-secrets` with workflow `mode` `apply` (*planned*) sets LOGIN with generated passwords for the three narrow roles and installs every required secret | Protected run | Closing record lists names and installed/unchanged only; every `REQUIRED_SECRETS` name present by digest |
| D. First sales-policy entry | `qa-sandbox-sales-policy` mode `off` (*planned*) publishes sandbox revision 1 with sales off and no cutoff | Protected run | `sandbox_sales_policy_missing` no longer reported; production revisions unchanged |
| E. Readiness and deploy | `qa-sandbox-functions` `baseline-only`, then `apply` with that baseline digest; change nothing in between | Two protected runs | Readiness lists no issues; apply closing record `verified` with ten routes; production function versions unchanged |
| F. Test accounts | `qa-sandbox-subjects` mode `enable` (*planned*) makes the enabled memberships exactly the designated QA accounts (any other enabled member is switched off, never deleted), bound by `subjects_sha256` (see below) | Protected run | The plan shows the approved account count and it matches the QA accounts file; closing record `admitted` equals that count; non-member, expired-Auth and production-RPC negatives refused |
| G. Test sales on | Website return pages `/qa/success` and `/qa/cancel` answer 200; then `qa-sandbox-sales-policy` mode `on` (*planned*) | Protected run | Public sandbox policy read shows the new revision; cutoff row for sandbox only; production unchanged |

### Add the trial and recurring prices to an existing sandbox

Use the protected Supabase deployment workflow on the current `main` commit. This path assumes
the QA database roles and credentials already exist. It cannot provision or rotate them.

1. Select `qa-sandbox-secrets` with `mode=plan-only` and `qa_stripe_setup=preview.TRUST`. Leave all
   other operation inputs at their defaults. This preview uses protected credentials for reads.
   Check the test account, product, $9.99 lifetime price and the proposed monthly and yearly
   actions. Replace `TRUST` with the exact `trust.publicTrustSha256` from the verified build
   receipts. Require `candidateTrustMatched=true`. A masked log value cannot establish a match.
2. On the same commit, set `mode=apply` and supply `qa_stripe_setup=DIGEST.TRUST`.
   Use the full preview digest and the same candidate fingerprint.
   This can add $0.99 monthly and $5.99 yearly Stripe test prices. It verifies the mapping,
   writes only the five sandbox price fields and two sandbox trial switches, and checks the
   resulting secret inventory. The account trial is on and the Apple backup is off in QA.
   Never leave the setup input blank for this operation. A blank input selects the general
   installer, which has separate authority over database logins and credentials.
3. Require a verified receipt. If interrupted, inspect the test catalog and run a fresh
   preview before retrying. Preserve existing prices. Keep provider identifiers and credentials
   out of logs. Run a new `qa-sandbox-functions` baseline and verify the sandbox policy and
   designated accounts before testing. Prove a signed grant, expiry, and an actual sandbox
   purchase separately. The public trust comparison alone cannot prove those outcomes.

### Verify RevenueCat tracking for the two test subscriptions

Use the `payments-catalog` environment and the `revenuecat-qa` operation. The QA Stripe
setup returns `qaPricesSha256` after verified readback. Pin that value as
`QA_STRIPE_PRICES_SHA256`. Independently verify the Still App project, Still Payments QA app,
its existing lifetime product and the Stripe test catalog. The protected JSON input
`QA_REVENUECAT_CATALOG_PINS` contains only `projectId`, `appId`, `lifetimeProductId`,
`stripeAccountId`, `stripeProductId`, `lifetimePriceId`, `monthlyPriceId` and `yearlyPriceId`.
Never include an API key or a buyer identifier.

Run `plan` on current main and review both actions. Use `apply` with that exact
`plan_sha256` on the same commit. After a partial write, obtain a fresh plan. The only permitted
additions are the two QA Stripe receipt products. Keep offerings, packages and entitlements
unchanged. Verify receipt delivery and access separately with Stripe test mode.

### Check how Stripe reports subscription changes

In the dedicated Stripe sandbox, select the enabled endpoint for
`/functions/v1/qa-sandbox-stripe-webhook` on the approved backend. Verify the account, test mode,
URL and existing event selection before editing. Keep the URL, signing secret, API version and
all existing events. Leave the separate RevenueCat destination alone.

| What the QA service needs to hear about | Events |
| --- | --- |
| Checkout | `checkout.session.completed`, `checkout.session.expired`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed` |
| Refund | `charge.refunded` |
| Subscription | `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted` |
| Billing | `invoice.paid`, `invoice.payment_failed` |

Read the endpoint back after configuration. An unsigned request must fail. With a designated
test buyer, verify signed delivery in Stripe, then check the account's access and the recorded
billing period. A notification triggers a fresh subscription lookup. Replaying it must never
extend access or add a duplicate outcome. Verify cancellation at period end, failed payment,
renewal and a full refund separately. Keep this evidence separate from catalog setup.

Before admitting subscription builds in production, compare the live Still endpoint
(`/functions/v1/stripe-webhook`) with the same table. Verify the live destination independently.
Keep test purchases in the sandbox.

### Offline secret bundle check

Before staging any value, run the [offline bundle check](../../scripts/backend/qa-secret-bundle-check.ts)
against the private bundle and the public paid-sandbox trust record. The bundle is a JSON object
with 20 required `STILL_QA_SANDBOX_*` values and up to six optional offer settings. Omit unused
names entirely. The protected run generates the database URLs. It runs the real config readers with dummy database URLs that use the
exact role usernames, checks that the signer public key is in the public trust list and that the
list matches its recorded fingerprint, and confirms the approved return pages. It can read only
those two files, has no network permission, and prints one PASS or FAIL line per check name. The
exact command is in the script header. A PASS proves composition only, not provider permissions,
hosted reachability or purchase acceptance.

### Optional offer settings

The protected workflow maps `QA_STAGE_<NAME>` to `STILL_QA_SANDBOX_<NAME>`. The trial flags
`TRIAL_ENABLED` and `APPLE_BACKUP_TRIAL_ENABLED` accept only `true` or `false`. Leave both
off until authorized. Apple backup requires the trial switch. If the catalog is pending,
omit all four recurring settings. After verifying the test catalog, stage both test prices
`STRIPE_MONTHLY_PRICE_ID` and `STRIPE_YEARLY_PRICE_ID` with `STRIPE_MONTHLY_PRICE_AMOUNT_MINOR`
set to `99` and `STRIPE_YEARLY_PRICE_AMOUNT_MINOR` set to `599`. Use three distinct test price
IDs for lifetime, monthly and yearly. The protected workflow checks those proposed bindings
before apply or rotation. Provider credentials stay out of this check.

Omitting an optional setting keeps its current value. An absent flag starts off. To stop an
installed trial switch, stage `false` and use the protected rotation procedure, which also
rotates all three role passwords. Emergency disable needs no staged catalog and removes the
QA settings including the six optional names. The shared role URLs remain installed.

### Which builds the sandbox sales switch admits

The sandbox sales bodies list one build id per surface (`QA_SANDBOX_SALES_BUILDS` in
`scripts/backend/deploy/operations.mjs`). Extensions present their manifest version, unique per QA
test set (for test set 7, `2.1.1.351`). The Apple id `2.1.0` is not specific to one test set: every sandbox-routed Apple build at marketing version 2.1.0 matches it (Apple QA builds keep MARKETING_VERSION; the build number is not presented). The public App Store build is excluded because it reads the production policy environment, never this sandbox body. A new test set needs a reviewed change to those ids and
a new sandbox sales revision.

### Still Pro QA build admission after the production cutoff

Sandbox revision 23 added the three browser entries for `3.1.2.1529` from the QA branch
based on `24f49c1c`. It retained all 25 entries from revision 22.

The next candidate is integration commit `88df7bca` based on `a34714ca`. Its Chrome and
Firefox manifests both report `3.1.2.1532`. Verify the packaged manifests against that
commit before admission. Both Apple hosts already use the admitted marketing version
`3.1.0`, which covers every sandbox build with that marketing version.

1. Run [the protected QA operation](../../scripts/backend/README.md#qa-sandbox-sales-switch-and-test-accounts-owner-approved-operations)
   `qa-sandbox-admit-builds` in `plan-only` mode on the reviewed main commit with
   `policy_mode=none` and `policy_expected_revision=23`.
2. Check the prior digest and the proposed revision 24. It must retain all 28 entries in
   order and append only `chrome_desktop`, `firefox_desktop` and `firefox_android` for
   `3.1.2.1532`. That leaves one of the 32 slots free.
3. After review, run `apply` with the same inputs and verify the published sandbox policy
   before distributing the package. Record the verified revision on the package card.
   Both cutoffs and production policy must remain unchanged.

The old QA sales switches remain blocked. Stop on any mismatch. Never increment the
sequence or change the expected revision to get past a refusal.

### Building the test-account list

The `QA_SANDBOX_SUBJECT_EMAILS_JSON` environment secret is one JSON object,
`{"salt":"<random hex>","emails":["...", "..."]}`:

1. Take the emails **only** from the designated QA accounts file (actors 2 to 8; never actor 0 or
   9). `enable` cannot tell a mistyped real customer's email from a test account, so nothing else
   may be pasted in, and the owner checks the count the plan shows against that file.
2. Generate a fresh salt, at least 32 lower-case hex characters, for example `openssl rand -hex 32`.
   The salt keeps the public approval value from being checked by guessing emails. A missing or
   short salt is refused.
3. Stage the object as the environment secret (stdin only, never argv or chat), then run
   `node scripts/backend/deploy/deploy.mjs subjects-digest < <file>`. It prints only
   `subjects_sha256=<count>:<sha256> accounts=<count>`; dispatch with that exact `subjects_sha256`.

### Off switches (fastest first)

1. **Turn test sales off:** `qa-sandbox-sales-policy` mode `off` (*planned*) publishes a new sandbox
   revision with sales off. Test apps stop offering purchases on their next policy read. Once
   production has a paid cutoff, both sandbox sales switches (`off` and `on`) refuse by design
   (`operation-precondition`, `production_cutoff_present`); use `pause-qa-sandbox` instead.
2. **Stop the whole paid test lane:** `pause-qa-sandbox` (*planned*) sets `still_qa_sandbox_writer`
   NOLOGIN and ends its sessions, so every paid QA route answers unavailable at once. Free sync and
   production customers are untouched. `resume-qa-sandbox` restores LOGIN without changing the
   password.
3. **Remove test accounts:** `qa-sandbox-subjects` mode `disable` (*planned*) sets `enabled=false`
   and never deletes rows, so refund and removal recovery stays reachable. It stops new paid grants
   only: sandbox rights already granted are kept until refunded or transferred through the QA
   flows. To stop every paid QA function at once, use `pause-qa-sandbox`.
4. **Remove QA secrets:** `qa-sandbox-secrets` with workflow `mode` `disable` (*planned*) deletes only the
   `STILL_QA_SANDBOX_*` secrets and sets the QA writer NOLOGIN; the shared narrow-role URLs stay.

Until those operations are on `main`, the owner's emergency fallback is deleting
`STILL_QA_SANDBOX_ENTITLEMENT_WRITER_DB_URL` in the Supabase dashboard; paid QA routes then stop as
their running copies restart. Revoke the Secrets-only token when testing ends.

## Approved execution and acceptance

1. Recheck the target and source against the approved packet immediately before execution.
2. Apply only the approved schema/role change while QA initiation remains off. Repeat production
   writer and old Edge compatibility checks before installing QA authority or enabling purchases.
3. Install only approved inputs and deploy only the bound QA bundles through the reviewed protected
   operation. Read back composition and failure responses without issuing arbitrary rights.
4. Enable only approved QA subjects. Verify nonmember, expired Auth, wrong environment, malformed
   proof and production-preservation negatives before the first purchase.
5. Verify real sandbox purchase/import/reconciliation, local Apple ownership, deliberate link and
   transfer, Restore, full refund and recovery with bounded traffic. Preserve free sync and offline
   blocking throughout. Do not substitute mocked transport results for these checks.
6. Produce matched signed packages and record installed journeys on every supported surface.
   TestFlight and persistent Firefox/Android installation are separate acceptance checks.

Monitor fixed reason codes, latency, unavailable responses, operation backlog, webhook failures and
scope denials without receipts, JWTs, personal identities or browsing data. Stop on a QA-attributable
paid write outside sandbox scope, unmanaged checkout, cross-environment acceptance or unexpected
catalog/configuration drift. Designated QA accounts' own free-settings writes are expected.

## Database checks during QA

The programme's "Claude runs this" database steps (DB-01 to DB-38) use the protected
[read-only check route](qa-readonly-database-checks.md): one owner-approved workflow run per step,
a closed catalogue of reviewed SELECTs, a narrow read-only role limited to the owner's QA aliases,
a one-line public log and an encrypted full report. Its database part is a separate owner-approved install; until it is
installed, the owner pastes the programme's prepared read-only queries into the SQL editor instead.

## Disable and recover

Disable new initiation and account grants first. Retain paid operation, transaction and revocation
records; continue only reviewed recovery/refund work whose authority remains safe. Deleting a QA
account keeps its checkout operations with the account id cleared and deactivates its web rights
once migration 0022 is applied; before that, deletion removes the account's checkout operations
and leaves a paid right detached but active. Unsafe signing
authority requires unavailable responses, with existing bounded proof expiry recorded explicitly.

Restore only QA bundles changed by the packet. If the live RPC wrapper change regresses, use the
reviewed forward-restore SQL supplied by SQL PR #362, then repeat production-writer and old Edge
compatibility checks. Disabling QA alone does not restore changed production RPC bodies. Do not
delete ledgers, reverse prerequisite migrations, revoke production keys or alter production bundles
as an incidental rollback.

Keep outcomes in the release record and owner QA programme as PASS, FAIL or UNVERIFIED. Every
receipt identifies actual source/configuration/package provenance and whether its evidence came
from synthetic tests, disposable SQL, the hosted target or an installed device.

## Notification-driven sync candidate

Migration `0023_qa_settings_notifications.sql` adds private delivery hints for enabled QA accounts.
Apply it alone after history ends at0022, using the protected migration workflow and its exact
verification/invariant files. The new own-account receive policy does not grant client publishing;
ordinary production subscriptions keep their existing route. No QA function redeploy is needed.

Build the next candidate from a clean main commit using `paid-sandbox apple-all`. Verify its derived
manifest version against the reviewed sales-policy admission before applying that separate protected
operation. A policy-only merge also increments the QA sequence; never infer the next version from
the last packaged candidate. The admissions are test set 7 (2.1.1.351, decision A3), 2.1.1.361
(notification candidate, still on the Firefox Android emulator), the 20 Oct package 2.1.1.420, and the 22 Oct packages 2.1.1.1438 and 2.1.1.1444. The server accepts at most 32 build entries, so superseded packages that no device runs any more (357, 359, 370, 371, 374, 376, 379) were removed on 18 Oct 2026, and the 17 to 19 Oct packages (383, 385, 387, 392, 400) on 22 Oct 2026. Every QA package card
records the allowlist revision it was checked against (see `scripts/qa/README.md`). Source merge, migration application, admission and installed acceptance are separate gates.

Active clients refresh canonical settings after a private hint or channel join. A fallback read
also runs on one of two intervals (packages built from ISS-0079 onward; earlier packages used five
seconds). While the private channel is joined it is at most one read per five minutes
(`SETTINGS_FALLBACK_REFRESH_MS`), so an idle signed-in app should send no settings calls for
minutes at a time. Before the first join, and after a channel error, close or timeout until it
rejoins, it is one read per 20 seconds (`SETTINGS_FALLBACK_WITHOUT_NOTIFICATIONS_MS`).

Validate both authenticated peers, notification transport failure with HTTP still available,
offline recovery, concurrent edits and account isolation. Expect a peer change within about a
second while hints arrive, within about 20 seconds plus one request when the receiving peer's
notification channel is down but HTTP works, and on the next five-minute read only when a single
hint is lost while the channel still reports joined. Foreground (Apple) and coming back online
read at once. Record measured latencies from the exact package; local WebSocket tests cannot
establish hosted latency. Apple foreground/background and physical-device acceptance remain
explicit owner QA tasks.
