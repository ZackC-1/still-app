---
title: "Still Pro trial and plans build handoff"
status: active
created: 2026-12-22T16:41:00-08:00
source: claude
intended_receiver: codex
---

# Still Pro trial and plans build handoff

The build is at the end of its first unit, U0 (the ability check). **No Still Pro product code is
written.** What exists is the approved plan, the ability check that proves each key can do its work,
and the list of gaps only the owner can close.

## Repository state

- Repository: `/Users/zack/Projects/still-app` (GitHub `ZackC-1/still-app`, public).
- Worktree: `/Users/zack/Projects/still-app/.claude/worktrees/eloquent-gates-d18116` (machine-local).
  Nothing unfinished is in it; use a new worktree.
- Branch: none open for the build. `origin/main` was at `dd3d8e03` when this was
  written, and holds everything this session built.
- Plan branch: `origin/claude/pro-offer-plan` at `8e998415`, draft PR ZackC-1/still-app#658. It holds
  the plan, the origin plan and the product rules (`AGENTS.md`, `STRATEGY.md`, `CONCEPTS.md`,
  `docs/PRODUCT.md`), and **is not on main yet**. It merges into main without conflicts (checked
  22 Dec). It is checked out in the worktree `pro-offer`, which belongs to the planning session.
- Dirty files: none from this session. The main checkout is on `codex/analytics-freshness`, which is
  other work.

## Objective

Run the plan to the end: a signed-in person tries every Still Pro extra free for 30 days, then keeps
it monthly ($0.99), yearly ($5.99) or for life ($9.99). Free blocking never changes. Done means every
line of the plan's Definition of Done is true.

The plan is `docs/plans/2026-12-22-1432-feat-still-pro-offer-build-plan.md` on the plan branch. What
matters there:

- **Goal Capsule:** order of the three PRs and the stop conditions.
- **Owner Approvals:** what the owner already approved, and what is never allowed.
- **Key Technical Decisions (KTD1 to KTD20):** settled design. They win on mechanism.
- **Implementation Units:** the unit table with dependencies, then each unit's files and tests.
- **Verification Contract, Definition of Done, Operational Notes:** gates and the run order.
- **Appendix A1:** approved wording, to be used as written.

Approved screens: <https://claude.ai/artifact/PLbnKy6vc21nL2G6HCbHtF> (private to the owner's account;
ask the owner for an export if you cannot open it).

## What the owner decided

These are the owner's own words or answers, not this session's reading.

- In this session, 22 Dec: "I approve the Owner Approvals in the build plan as my own: merge, deploy to
  production, create the products at the listed prices, bump versions onto the sales list, turn on the
  trial, submit to all stores and release (Apple phased over 7 days), switch on the backup trial if App
  Review rejects the account trial, and start the experiments. Ask me only for missing abilities, the
  publishing review, or a store rejection."
- 22 Dec, to the planning session: "Yes, add it", for the weekly experiment job (U24, part of PR2).
- Now: continue this project with Codex. The approvals above were given to a Claude session. Whether they
  carry over to Codex was not asked; it is the owner's to confirm.
- The owner is not technical. Report in plain words, with one step at a time.

## Completed

- **Ability check:** `scripts/release/abilities-check.mjs` and `.github/workflows/abilities-check.yml`
  (ZackC-1/still-app#663). It asks each provider for a change to something that does not exist, so it
  proves write access and changes nothing. How to run it: `docs/release/agent-operations.md`.
- **Apple cloud build fix and Stripe test key check** (ZackC-1/still-app#664). `archive.sh` stopped on
  GitHub's Mac before signing, and then reported success. Both are fixed, with tests that run the whole
  script with stand-in Apple tools.
- **Two GitHub secrets set** in the environment `payments-catalog`: `STRIPE_LIVE_PRICE_ID` and
  `STRIPE_LIVE_PRODUCT_ID`. The purchase gate then passed in full.
- **GitHub variable set** in the environment `apple-release`: `REVENUECAT_PUBLIC_API_KEY`.

## Ability results

From the live runs on main, 22 Dec (Pacific time). "ok" means the provider accepted a real request.

| Area | Result |
|---|---|
| GitHub: sign-in, workflows, merging | ok |
| Stripe live catalog key, RevenueCat catalog key, PostHog key | ok, read and write |
| Supabase production tokens, project and database address | ok; write access is proved only by a deploy |
| Stripe live server key (`PROD_STRIPE_SECRET_API_KEY`) | **missing 3 permissions**, see gap 1 |
| Stripe test key (`QA_STAGE_STRIPE_SECRET_API_KEY`) | ok, except one unclear answer, see below |
| Purchase gate | ok, every part |
| Chrome and Firefox release jobs | ok; both report 3.1.2 live |
| App Store Connect key, role for subscriptions | ok, not refused |
| Apple app builds on GitHub's Mac | iPhone app builds and archives. The Mac app is not tested; the job stopped before it |
| Apple store signing on GitHub's Mac | **refused by Apple**, see gap 2 |
| Sign-up email | ok; a new address gets only a code |
| Website and privacy policy (`gh-pages` branch) | ok, GitHub access is enough |

**The unclear answer:** the check that opens the Stripe customer portal with the test key gets HTTP 400
without naming the missing customer. The permission itself is not refused, because a refusal is 403. The
likely cause is that the test account has no saved portal settings; that is this session's reading, not
proved. Until it is settled, `abilities-check.yml` stays red even after gap 1 is closed, and the live key
may give the same answer. The code is `writeOutcome` in `scripts/release/abilities-check.mjs`; it does not
print Stripe's error code yet.

## Blockers and human gates

The plan says to write no code until the owner closes these gaps and a rerun shows ok.

1. **Stripe live server key (needed for monthly and yearly plans on Chrome and Firefox).** In Stripe, in
   live mode: Developers, API keys, the "..." next to the restricted key stored as
   `PROD_STRIPE_SECRET_API_KEY`, Edit key. Set **Subscriptions** to Write, **Invoices** to Read and
   **Customer portal** to Write, then save. The key value stays the same, so nothing is copied to GitHub.
2. **Apple store signing (needed at release; the server work does not use it).** Apple answered "Cloud
   signing permission error": the current key has the App Manager role, and store signing in the cloud
   needs an Admin key. The owner picks one:
   - **An Admin key (this session's recommendation, because releases then need nobody at a Mac).** In App
     Store Connect: Users and Access, Integrations, App Store Connect API, Team Keys, "+", role Admin.
     Put its key ID in `ASC_KEY_ID` and the whole downloaded file in `ASC_PRIVATE_KEY`, both in the
     GitHub environment `apple-release`. `ASC_ISSUER_ID` stays the same. An Admin key can do more in the
     account than today's key; only jobs on main can use it.
   - **The owner's Mac.** Each Apple release is exported there with `apps/apple/scripts/archive.sh`, and
     the owner answers one keychain prompt. This is how earlier releases were made. No key changes.
3. **Sign-in to App Store Connect in a browser (needed at release, not now).** The App Store privacy
   answers have no API. The owner signs in, or makes those edits from exact instructions.
4. **Chrome Web Store dashboard (needed at release, not now).** Listing text and the Privacy tab have no
   API. Claude's browser could not open the dashboard. Plan it as an owner step after the review page.
5. **RevenueCat's Stripe connection (confirm, probably done).** No API shows the switch "Use Managed
   Payments when available". The October setup record says it is on.
6. **Optional: the read-only production database check.** Its login failed on 22 Dec and has probably
   expired. Fix: step 2 of the setup in `docs/release/qa-readonly-database-checks.md`, then store the new
   `STILL_QA_READONLY_DB_URL` in the environment `supabase-readonly-checks`. The release does not need it.

After the owner's fixes, rerun:

```sh
gh workflow run abilities-check.yml --ref main
gh workflow run release-apple.yml --ref main -f mode=abilities -f version=3.1.0 -f build_number=17
```

## Remaining

1. Owner closes gaps 1 and 2; the unclear portal answer is settled; the reruns show ok. Whether server
   work may start while gap 2 is open is the owner's call, because the plan says to wait for every gap.
2. Finish the checkout-price deploy from ZackC-1/still-app#660. It failed on 22 Dec before any write; the
   cause is fixed by ZackC-1/still-app#662. Use the protected **Supabase production deploy** workflow, from
   a main commit that includes #662, each step planned first and then applied: `purchase-secrets`, then
   migration `0030`, then `purchase-functions`. The absent `PROD_STRIPE_RETIRED_PRICE_IDS` is accepted.
   Runbook: `docs/release/purchase-routes-and-secrets.md`.
3. PR1, server: U1 to U9 and U21. Start from `origin/main` and merge `origin/claude/pro-offer-plan` into
   the new branch, so the plan and product rules land with it. The next migration is `0031`.
4. Deploy PR1 with the trial switched off, then create the store and payment products.
5. PR2, every client: U10 to U20, then U24.
6. PR3, release: the owner's one review page (U23), then U22, release and experiment E1.

## Facts that save time

Checked in this session. Verify any that decide a change.

- **Old clients:** `reconcile-entitlement` accepts exactly `{"access_schema":1}` and refuses anything else.
  Schema 2 must be a separate request, and schema 1 replies must stay byte-identical.
- **Rights table:** `private.access_rights` comes from migrations `0019` and `0020`, with QA twins in
  `0021`. `0020` stops a RevenueCat snapshot from turning off Apple rows. The new account-trial source
  needs the same protection.
- **Stripe Managed Payments** supports subscriptions through Checkout. Leave out the automatic tax,
  adaptive pricing, payment method, invoice creation and customer update fields. This answers the open
  question in U7.
- **RevenueCat** has API routes for products, entitlements, offerings and packages. Stripe products may
  need an import in its dashboard.
- **The Mac's bash is 3.2.** Write `${NAME}…`, never `$NAME…`. An exit trap can turn a failed script into
  a success.
- **Chrome and Firefox `status` runs** need the commit, the version and the package fingerprint. The guide
  has the full commands.
- **Merging:** main needs an up-to-date branch, and force-push is denied. Merge main into the branch.

## Verification performed

| Command or manual check | Result | Time |
|---|---|---|
| Ability check on main, [run 51209872231](https://github.com/ZackC-1/still-app/actions/runs/51209872231) | PostHog and payments pass; server fails on gap 1 and the unclear answer | 22 Dec, 16:36 |
| Apple cloud build and signing, [run 51209876674](https://github.com/ZackC-1/still-app/actions/runs/51209876674) | iPhone archive succeeded; export refused ("Cloud signing permission error"); nothing uploaded | 22 Dec, 16:36 |
| Purchase gate on main, [run 51206639182](https://github.com/ZackC-1/still-app/actions/runs/51206639182) | Passed, every part | 22 Dec, 16:17 |
| Production deploy, plan only: `purchase-secrets` ([51199162637](https://github.com/ZackC-1/still-app/actions/runs/51199162637)) and migration `0030` ([51199167094](https://github.com/ZackC-1/still-app/actions/runs/51199167094)) | Passed; nothing written | 22 Dec, 15:35 |
| Chrome ([51203888171](https://github.com/ZackC-1/still-app/actions/runs/51203888171)) and Firefox ([51203892419](https://github.com/ZackC-1/still-app/actions/runs/51203892419)) status | Passed | 22 Dec, 16:02 |
| CI on ZackC-1/still-app#663 and ZackC-1/still-app#664 | All checks passed | 22 Dec |
| Full `pnpm test:release` on #663 | 403 pass, 0 fail | 22 Dec |

## External state

Checked on 22 Dec, Pacific time.

- Production: no Still Pro trial or subscription change is deployed. The #660 checkout-price deploy is
  not applied. This session created no product in App Store Connect, Stripe or RevenueCat.
- Stores: Chrome and Firefox report 3.1.2 live. This session did not submit or change any store item.
- Hosted sign-in: one unconfirmed test sign-up remains from the sign-up email check. It has no data.
- Apple developer account: an `abilities` run may register a development certificate named "Created via
  API". Unused ones can be revoked there.

## Next safe action

Read the plan on the plan branch, then ask the owner whether the gaps above are closed. If they are,
rerun the ability check and read its result before any code or deploy.

Do not change:

- anything a past buyer relies on, or the $9.99 lifetime price;
- the `pro-offer` worktree, or the main checkout;
- a store submission that is in review.

## Relevant references

- Strategy: `STRATEGY.md`, and its newer version on the plan branch.
- Plan: `docs/plans/2026-12-22-1432-feat-still-pro-offer-build-plan.md` (plan branch). In Codex:
  `$ce-work docs/plans/2026-12-22-1432-feat-still-pro-offer-build-plan.md`.
- Purchase protection: `config/protected-purchases.json`, `docs/release/purchase-gate.md`.
- Release guide: `docs/release/agent-operations.md`.
- Working state in claude-mem: list `still-pro-trial-build-20261222`.
- PRs: ZackC-1/still-app#658 (plan), ZackC-1/still-app#660, ZackC-1/still-app#662, ZackC-1/still-app#663,
  ZackC-1/still-app#664.
