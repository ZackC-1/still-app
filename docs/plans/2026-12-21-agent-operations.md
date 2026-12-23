---
title: "Agents can release and configure Still on every store and service without an owner gate"
status: in progress
date: 2026-12-21
owner: "Claude (owner: Zack)"
branch: "claude/agent-operations"
---

# Agents can release and configure Still on every store and service without an owner gate

## Outcome

Any coding agent working in this repository (Claude Code, Codex, a cloud session) can, with only
GitHub access and no owner click:

- publish a new version to the App Store (iPhone, iPad, Mac), the Chrome Web Store and Firefox
  Add-ons;
- create and change Still Pro products and prices in App Store Connect, Stripe and RevenueCat;
- update the production server, the sales list and their secrets (already possible today);
- read, create and change PostHog charts, dashboards, actions, cohorts and feature flags;
- run paywall experiments and get significance reports to guide product decisions.

Every such change runs as a GitHub Actions job that holds the credential. Agents start jobs and read
their results; they never hold a store or payment key. The owner's review is replaced by automatic
checks inside each job, the first of which is that **no change may remove anything an existing
customer bought**.

## Context and evidence

- Owner decisions, 21 Dec 2026 (chat): run paywall and timing experiments with statistically significant recommendations; choose fully automatic operation (no approval gates); "if a
  customer bought Still for a lifetime, they should maintain it for their lifetime, regardless of
  the new business models"; Claude must be able to edit PostHog tracking, charts and dashboards.
- Existing protected jobs: `.github/workflows/supabase-production-deploy.yml`
  (`scripts/backend/deploy/deploy.mjs`, `scripts/backend/approved-operation.mjs`) and
  `.github/workflows/release-chrome.yml` (`scripts/release/chrome-release.mjs`). Both refuse to run
  unless the environment requires exactly the owner as reviewer and the owner approved the run.
- `docs/release/chrome-publish-workflow.md`: the 18 Dec Chrome run stopped on missing environment
  variables (`build-values-missing`).
- `docs/release/purchase-routes-and-secrets.md`: the legacy products `still_sync` (Apple) and
  `still_sync_web` (RevenueCat Web Billing) must stay in `ACCESS_PROVIDER_PRODUCTS_JSON` or pre-3.0
  purchases stop being recognized.
- `docs/release/production-sales-policy.md` and
  `docs/solutions/logic-errors/a-version-bump-must-be-admitted-by-the-sales-policy.md`: a version
  must be on the sales list before it ships.
- ADR 0004: new analytics events need a privacy review and matching store declarations.

## Scope

### In scope

- A customer-protection registry and check used by every payment and store job.
- Removing the owner-reviewer requirement from the three environments and the code that demands it,
  while keeping every other safeguard.
- New jobs: Firefox release, Apple release and in-app purchase configuration, Stripe catalog,
  RevenueCat catalog, PostHog configuration.
- Configuring the Chrome job.
- One agent-facing guide listing every job, its inputs and its guards, linked from `AGENTS.md`.

### Out of scope

- Building Apple binaries in GitHub's cloud. Builds stay on the owner's Mac (`apps/apple/scripts/archive.sh`)
  for now; the Apple job uploads, configures and submits.
- New pricing itself (higher lifetime price, yearly plan). Those are separate owner decisions that
  these jobs will carry out.
- Changing Claude Code or Codex permission settings (owner-only).

## Assumptions and decisions

| Item | State | Evidence or owner |
|---|---|---|
| No required reviewer on `chrome-release`, `firefox-release`, `supabase-production` | Confirmed | Owner, 21 Dec 2026 |
| Environments stay limited to the `main` branch | Inferred | Keeps unreviewed branches from releasing |
| Customers keep every purchase for its full term | Confirmed | Owner, 21 Dec 2026 |
| Credentials live only as GitHub environment secrets | Inferred | Works for every agent runtime; nothing on laptops |
| Stripe key is a restricted key without refund, payout or transfer rights | Inferred | Least privilege; Still never needs them in a job |
| Apple key role is App Manager, not Admin | Inferred | Enough for versions, in-app purchases and submission |
| Workflow logs are public (public repository) | Confirmed | Jobs print identifiers and outcomes only, never revenue, customer data or secrets |

## Work units

### 1. Customer-protection registry and check

- Change: a committed registry of every product, price, entitlement and store identifier that any
  customer has ever bought (Apple `still_sync`, `still_pro_v3`; RevenueCat entitlements `still_sync`
  and the Still Pro entitlement; Stripe product and every price ever sold; `still_sync_web`). A
  shared check refuses any job plan that deletes, archives, renames, moves to another entitlement or
  removes from the access mapping any listed item, or that revokes an access right. Adding a new
  product requires mapping it onto an existing benefit and appending it to the registry in the same
  change. Add the rule to the product truths in `AGENTS.md`.
- Files: new `config/protected-purchases.json` (identifiers only), new
  `scripts/release/customer-protection.mjs` and test, `AGENTS.md`.
- Verification: unit tests for each refusal; a test that the registry covers every product in
  `ACCESS_PROVIDER_PRODUCTS_JSON` templates and `ACCESS_APPLE_PRODUCTS_JSON` examples.
- Status (21 Dec 2026): code complete on `claude/agent-operations`; `customer-protection.test.mjs`
  passes and runs in `pnpm test:release`. Live Stripe IDs are not committed: the Stripe items name
  `PROD_STRIPE_PRODUCT_ID` / `PROD_STRIPE_PRICE_ID` and a job resolves them at run time. Unit 6 must
  also allow more than one Stripe price in the runtime mapping (`stripeMappingsBoundTo` accepts only
  the current `STRIPE_PRICE_ID`), or a price change would drop past Stripe buyers from the mapping.
  (Done in unit 6: `STRIPE_RETIRED_PRICE_IDS`.)

### 2. Remove the owner gate, keep the other safeguards

- Change: the protection checks accept an environment with no required reviewer when it is limited
  to `main`, has no admin bypass and the run was started on `main`; they no longer require an owner
  approval record. Plan-only before apply, sales-list admission, package fingerprints and read-backs
  stay. Then remove `required_reviewers` from the three environments.
- Files: `scripts/release/chrome-release.mjs`, `scripts/backend/approved-operation.mjs`,
  `scripts/backend/deploy/deploy.mjs` and the other deploy modules that read protection, their
  tests, `docs/release/chrome-publish-workflow.md`, `scripts/backend/README.md`.
- Verification: updated tests; one plan-only production deploy run and one Chrome `status` run
  succeed with no approval.
- Dependencies: the environment change happens only after this code merges, or runs refuse.
- Status (21 Dec 2026): code complete on `claude/agent-operations`; the checks accept both the
  current owner-reviewer environments and environments with no reviewer, and no longer read an
  approval record. The read-only checks environment (`supabase-readonly-checks`) keeps its per-run
  owner gate (`requireOwnerApproval`). Remaining: merge, then the owner removes the reviewers, then
  the two live verification runs.

### 3. Chrome job configuration

- Change: set `CWS_EXTENSION_ID`, `CWS_PUBLISHER_ID` and the public build values in the
  `chrome-release` environment.
- Verification: a `package-only` run, then a `status` run.
- Dependencies: owner supplies the publisher ID.

### 4. Firefox release job

- Change: `release-firefox.yml` in the `firefox-release` environment: build the Firefox package and
  source archive from a `main` commit, check sales-list admission, upload as a listed version through
  the AMO v5 API with the source archive and release notes, read back the version state.
- Files: new workflow, new `scripts/release/firefox-release.mjs` and test,
  `docs/release/03-firefox-amo.md`.
- Verification: a dry-run mode that validates without submitting; then one real submission when a
  version is due.
- Dependencies: AMO credentials as environment secrets.
- Status (21 Dec 2026): code complete on `claude/firefox-release-job`: `release-firefox.yml`
  (`package-only`, `status`, `submit`), `scripts/release/firefox-package.mjs` (build job),
  `firefox-release.mjs` (store job) and `firefox-amo.mjs` (AMO v5 client), with
  `firefox-release.test.mjs` and `firefox-workflow.test.mjs` in `pnpm test:release`. `status` is the
  read-only dry run; `submit` attaches the source in the same request that creates the version.
  Remaining: merge, copy the public build values from `chrome-release` into `firefox-release`
  variables, then a `package-only` and a `status` run; one real `submit` when a version is due.

### 5. Apple job

- Change: `release-apple.yml` in a new `apple-release` environment with the App Store Connect key.
  Modes: `status`; `upload` (a build archived on the owner's Mac and handed over as an artifact);
  `attach-and-submit` (create or update the version, attach the build, set release notes, add any
  in-app purchase, submit for review, choose phased or automatic release); `iap` (create a new
  in-app purchase or price change, refusing anything the customer-protection check rejects).
  Read-back of version state and attached build after every step.
- Files: new workflow, new `scripts/release/apple-release.mjs` and test, `docs/release/01-apple-app-store.md`.
- Verification: `status` run; a dry-run `iap` plan; first real use on the next release.
- Dependencies: Apple key secrets.
- Status (21 Dec 2026): code complete on `claude/apple-release-job`, not yet run against Apple. The
  modes as built are `status`, `submit` (version, build, platforms, release notes, Mac release,
  typed confirmation; the sales-admission live check, a VALID unexpired build and an APPROVED
  `still_pro_v3` are required before any write), `iap-plan` (read-only: lists purchases and runs
  the customer-protection check; creating purchases or price changes is left for a later change),
  and an experimental `build-upload` that archives and uploads on a macOS runner with cloud signing,
  which Apple may refuse for an App Manager key. Covered by `apple-release.test.mjs` and
  `apple-workflow.test.mjs` in `pnpm test:release`. Remaining: the first `status` run (the key
  check), then a real `submit` on the next Apple release; a first `build-upload` attempt to learn
  whether cloud signing works with this key. See `docs/release/01-apple-app-store.md`.

### 6. Stripe catalog job

- Change: `payments-catalog.yml` operation `stripe`: create a product or price, switch the active
  price, update `PROD_STRIPE_PRICE_ID` through the existing `purchase-secrets` rotate path. Old
  prices are never deleted (Stripe keeps them; past buyers' access is tied to the registry).
- Server support for more than one price is in place (branch `claude/server-multi-price`): the
  server accepts the active Stripe price (`STRIPE_PRICE_ID`, amount from `STRIPE_PRICE_AMOUNT_MINOR`)
  and every retired live price (`STRIPE_RETIRED_PRICE_IDS`, a comma list kept in a secret, never
  committed) for access, refunds and open checkouts. Each production checkout records the price it
  was created with (migration 0030), and the configuration fingerprint no longer includes the price,
  so a switch strands no open checkout. `resolveRegistry` reads `PROD_STRIPE_RETIRED_PRICE_IDS`, and
  `set_active_price` is allowed only with `previous_identifier` naming the current live price, which
  must already be in that list. The `purchase-secrets` rotation of `STRIPE_PRICE_ID` refuses unless the
  outgoing price (matched by digest) is in the staged retired list, the amount and the mapping list are
  staged with it, and the mappings name the new price and every retired price once; the retired list
  may only grow.
- Purchase gate integration (21 Dec 2026, after PR #659 merged into this branch): the gate's Deno dry
  run passes `STRIPE_PRICE_AMOUNT_MINOR` and `STRIPE_RETIRED_PRICE_IDS` to the server's own parsers
  (`checkAccessProductMappings`, `readAccessProductMappings`, `readManagedCheckoutBindings`) and shows
  the server's refusal reason; the access-mappings check again requires every retired Stripe price
  (staged list plus registry) to keep exactly one mapping entry; the deploy's gate step receives
  `PROD_STRIPE_PRICE_AMOUNT_MINOR` and `PROD_STRIPE_RETIRED_PRICE_IDS` (still no key, token, webhook
  secret or database URL); the `stripe` check compares the price's unit amount with
  `STRIPE_LIVE_PRICE_AMOUNT_MINOR` when set and refuses a non-usd price; the `revenuecat` check
  requires the retired prices in `STRIPE_RETIRED_PRICE_IDS` to stay attached as well.
- Files: new workflow, new `scripts/release/payments-catalog.mjs` and test.
- Verification: plan-only output; first apply when a price change is decided.
- Dependencies: restricted Stripe key secret.

### 7. RevenueCat catalog job

- Change: the same job, operation `revenuecat`: create products, attach them to an existing
  entitlement and offering, read back. Refuses detaching or deleting registered items.
- Verification and dependencies: as unit 6, with a RevenueCat v2 secret key.

### 8. PostHog configuration

- Change: a PostHog personal key with insight, dashboard, query, action, cohort, event and property
  definition, feature flag and experiment scopes, stored as a secret for cloud agents and in the
  owner's private key folder for local agents. A small script for creating and updating charts and
  dashboards from committed definitions. New tracked events in the apps still follow ADR 0004: the
  agent writes the privacy note and store-declaration check in the same pull request, reviewed by a
  separate review agent instead of the owner.
- Files: `scripts/analytics/posthog-config.mjs`, `docs/release/posthog-analytics.md`.
- Verification: create and delete a test chart through the script.

### 10. Paywall experiments and significance reports

- Change: the apps and extensions read an experiment assignment (paywall placement, timing, copy,
  price shown) from PostHog feature flags, only on devices whose analytics switch is on; devices
  with analytics off get the default paywall and are not in any test. The assignment is added as a
  property on the existing paywall and purchase events (closed schema change, ADR 0004 privacy note
  in the same pull request). A report script reads each experiment's results through the query API
  and states, per metric, the difference, its confidence interval and whether it is significant,
  plus how many more weeks a test needs at current volume.
- Primary metrics are early funnel steps with enough volume (offer seen per install, Buy tapped per
  offer seen, sign-in completed); purchase per install is a secondary metric. Rare outcomes need far
  larger samples than common ones (a two-proportion test at 95% confidence and 80% power), so at
  Still's install volume a purchase-rate test can take months while an offer-seen test can finish in
  weeks. Each report states the sample it has, the sample it needs and the weeks remaining at current
  volume. Business figures stay in private reports, never in this repository.
- Price tests on Apple use separate in-app purchase products mapped to the same benefit (unit 1
  registry), never a change to an existing product.
- Files: `packages/core/src/analytics/events.ts`, the paywall hosts, new
  `scripts/analytics/experiment-report.mjs` and test, `docs/adr/0004-first-party-usage-analytics.md`
  note, store privacy declarations if the flag request is a new data flow.
- Store-listing experiments need no code: App Store product page optimization and Chrome listing
  changes can test screenshots and text for downloads.
- Dependencies: unit 8 key with feature flag and experiment scopes.

### 9. Agent operations guide

- Change: `docs/release/agent-operations.md`: one table of every job, how to start it with `gh`, its
  guards, and what to check after; a pointer in `AGENTS.md`.
- Status (22 Dec 2026): the guide exists and holds the abilities check only
  (`abilities-check.yml`, and mode `abilities` of `release-apple.yml`), not yet run in GitHub.
  Remaining: the table of every job and the pointer in `AGENTS.md`.

### 11. Purchase safety

- Change: owner requirement (21 Dec 2026) that no agent change to a release, price, catalog, secret or
  portal may make a purchase fail, and that past buyers keep lifetime access to every Pro feature. A
  read-only purchase gate (`scripts/release/purchase-gate.mjs check`) with seven checks: the live sales
  list and its 32-entry cap; every shipped client's sales-policy grammar against the live and proposed
  bodies (TypeScript from git at every paid `version.json` revision, Swift closed sets compared at the
  same commit); customer-protection coverage plus a Deno dry run of the server's own mapping parsers
  on proposed values; read-only Stripe, RevenueCat and App Store Connect checks that report SKIPPED
  without their keys; and an anonymous checkout-route probe that must answer 401.
  `.github/workflows/purchase-gate.yml` runs it with the provider keys and starts every Supabase
  rehearsal (now dispatchable). The Chrome, Firefox and Apple release workflows and the production
  deploy's purchase and sales-policy operations run it before any store or production write. A
  6-hourly purchase watch (`scripts/release/purchase-watch.mjs`, `.github/workflows/purchase-watch.yml`)
  reads PostHog and opens or closes one "Purchase watch alert" issue, printing no counts.
- Files: `scripts/release/purchase-gate.mjs`, `purchase-gate-parsers.ts`, `purchase-watch.mjs` and
  their tests, `purchase-workflows.test.mjs`, the two new workflows, the three release workflows, the
  production deploy workflow, four rehearsal workflows (a `workflow_dispatch` trigger only),
  `docs/release/purchase-gate.md`, `AGENTS.md`.
- Verification: `node --test` on the three new test files; `pnpm test:release`; the deploy workflow
  tests; `pnpm lint`. Every outside read in the tests is a fake; nothing called production or a
  provider while building it.
- Dependencies: the owner creates `payments-catalog` (a custom deployment branch policy listing only
  `main`, admin bypass off; the gate's `protection` step refuses anything else) with `STRIPE_CATALOG_KEY` (restricted,
  read products and prices), `STRIPE_LIVE_PRICE_ID`, `STRIPE_LIVE_PRODUCT_ID`, optional
  `STRIPE_RETIRED_PRICE_IDS` and `STRIPE_LIVE_PRICE_AMOUNT_MINOR`, `REVENUECAT_CATALOG_KEY` (v2,
  projects and entitlements read) and
  optional variable `REVENUECAT_PROJECT_ID`; and `posthog-config` with `POSTHOG_AGENT_KEY` (Query Read).
- Review fixes (21 Dec 2026, PR #659): the live body and the checkout probe no longer block a sales
  repair, the off switch or a purchase operation; Apple surfaces follow the `platforms` input; every
  store a registered product lists must stay mapped and retired Stripe prices waited for the
  multi-price server change (now required again, see unit 6); historical grammars run in an isolated child, and the gate steps that run
  them hold no secret; the keyed jobs fail on SKIPPED and check their environment first; the watch
  alarms only on listed versions, by channel, with at least two devices.
- Status (21 Dec 2026): code complete on `claude/purchase-safety-gate`, not yet run in GitHub.
  Remaining: merge; the owner adds the environments and keys; a first `purchase-gate.yml` run and a
  dry-run `purchase-watch.yml` run. Follow-up: a write-free database summary view (recovery-required
  rights, stranded open checkouts, webhook failures) needs a migration and is not built.

## Acceptance scenarios

1. Given a merged version bump on `main`, when an agent runs the Chrome, Firefox and Apple jobs, then
   each store receives the version with no owner action, and each job refuses if the version is not
   on the production sales list.
2. Given a plan that archives the Stripe price a past customer paid, when the Stripe job plans it,
   then the job refuses with `customer-protection`.
3. Given a new lifetime price, when the Stripe job applies it, then new checkouts use it and a
   past buyer's access is unchanged.
4. Given a request to remove `still_sync` from the access mapping, when any job plans it, then the
   job refuses.
5. Given the PostHog key, when an agent creates a dashboard chart, then it appears in PostHog and the
   script can update it.

## Risks and recovery

| Risk | Prevention | Recovery |
|---|---|---|
| A bad release reaches customers with no human check | Sales-list admission, fingerprints, read-backs; phased release on Apple | Pause phased release; submit a fix; Chrome and Firefox roll forward |
| A wrong price goes live | Plan-only first; prices are added, never deleted | Switch the active price back |
| A past buyer loses access | Customer-protection registry and check | Restore mapping from the registry; access rights are never deleted |
| A leaked agent session exposes a key | Keys only in GitHub secrets; scoped keys | Rotate the key in the provider and in GitHub |
| Public logs reveal business data | Jobs print identifiers and outcomes only | Delete the run log; rotate anything exposed |

## External and human gates

- Owner creates or chooses keys: Apple App Manager key, Stripe restricted key, RevenueCat v2 key,
  PostHog personal key with the scopes above; supplies the Chrome publisher ID; moves the AMO
  credentials into GitHub. The owner adds each with `gh secret set` (agents never type keys).
- Owner decides any change to Claude Code or Codex permission settings.
- Apple builds still need the owner's Mac and its signing keychain.
