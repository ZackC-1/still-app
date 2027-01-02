---
title: Verify a checkout server change without live payments or production writes
date: 2026-12-08
category: conventions
track: knowledge
status: active
module: supabase/functions/_shared (managed checkout), release process
problem_type: workflow_issue
component: payments
severity: high
applies_when:
  - Changing create-web-checkout, complete-web-checkout, reconcile-entitlement or the payment webhook
  - Measuring purchase-path timing before and after a change
  - The owner has ruled out live checkouts or production data changes
tags: [checkout, qa-sandbox, deploy, compatibility, measurement, payments]
---

# Verify a checkout server change without live payments or production writes

## Context

Issue #612 (PR #618) shortened the server work behind Get Still Pro. The owner asked for
before-and-after timing and a production deploy, and also ruled out live checkouts and any production
data change except the sales list. Three assumptions failed along the way:

- **The shared QA sandbox is not separate from production.** The `qa-sandbox-*` functions and
  sandbox tables run inside the production Supabase project and database. The "Supabase production
  deploy" workflow deploys them (`qa-sandbox-functions`), and the sandbox checkout route is
  `qa-sandbox-create-web-checkout` (`scripts/backend/deploy/qa-function-bundles.mjs`). A test-mode
  checkout there writes production rows and sign-in sessions, so it is not an option when production
  writes are ruled out, however isolated the sandbox's roles and tables are.
- **The protected deploy cannot apply an unmerged branch.** Its apply job requires
  `github.ref == 'refs/heads/main'` (`.github/workflows/supabase-production-deploy.yml`). So an
  "after" number from any hosted environment only exists after merge.
- **A shared-function deploy reaches every released client at once.** `purchase-functions`
  redeploys every route whose bundle changed, and a `_shared` change usually changes most of them. Old extensions (3.0.0, 3.0.1) and old Apple apps keep calling it
  with their own request and response expectations.

## Guidance

1. **Measure locally, calibrated by write-free round trips.**
   - Run main's handler and the new handler through the real composed runtime against a fake
     network and database.
   - Set the fake delays from medians of about 10 requests that write nothing: the auth service's
     public `/auth/v1/health` endpoint, and an unauthenticated request to the payment provider's
     API host (a 401 is fine; only the round trip matters). Add a stated processing allowance for
     the create call.
   - Report the exact counts of live account confirmations, provider calls and database calls next
     to the modelled totals, labelled "modelled".
   - #618 went from 8 to 6 confirmations and from 4 to 2 provider calls; about 2.6 s became 1.7 to
     1.9 s.
2. **Add a per-step timing line that holds step names, counts and milliseconds only** (no identifiers), so real numbers appear
   after deploy without any test checkout. For #618 it is the create-web-checkout summary line.
3. **Check every released client before applying the deploy.** For each build commit of a shipped
   package, read its checkout client code (`git show <sha>:packages/core/src/sync/profile.ts` and the
   extension background) against the new server code. Check four things:
   - the request shape still accepted;
   - every status the server can now return mapped by the old client;
   - no response field renamed or removed;
   - checkouts already in flight across the deploy still validate (a session created by the old
     code and completed by the new code).

   Also confirm `node scripts/release/sales-admission.mjs live --all-listed` still admits every
   released version.
4. **Verify a changed provider request against the provider's documentation** when no live call is
   allowed, and prefer forms already proven in production. #618 added
   `expand[]=line_items` and `expand[]=line_items.data.price.product` to the create call. The docs
   allow `expand` on create, list `line_items` as includable and cap expansion at four levels. The
   same `data.price.product` expansion already ran in production on the line-item read, which stays
   as the fallback.
5. **Deploy plan-only first, then apply, and compare the two plans** (same revision, same function
   bundle hashes, no secret values changed) before approving. Afterwards smoke-test without an account: an unsigned
   `OPTIONS` should return 204, and a `POST` with no account should return 401.

## Why This Matters

A sandbox checkout, a quick live check or an unchecked deploy each looks harmless and each breaks a
stated limit. The sandbox writes production rows. A live checkout creates a payment session. A
create request the provider rejects would stop every client's purchases at once, including old
versions that cannot be updated quickly.

## When to Apply

- Any change under `supabase/functions/_shared` that the `purchase-functions` operation deploys.
- Any time someone proposes "time it in the QA sandbox" while production writes are ruled out.

## Examples

- Compatibility review for #618: Chrome and Firefox 3.0.0 and 3.0.1 built from 59a68c8a, c3b1b7e3
  and 647ba03b used the same request and response fields; Apple 3.0 and 3.0.1 only call
  reconcile-entitlement, whose code did not change. Verdict: safe to deploy.
- Smoke test after the deploy: `OPTIONS` returned 204 (about 1 s on the first request after the
  redeploy, about 0.15 s warm); `POST` with no account returned 401.

## Related

- `docs/solutions/logic-errors/a-version-bump-must-be-admitted-by-the-sales-policy.md`
- `docs/release/shared-hosted-sandbox-qa.md`
- `docs/release/production-sales-policy.md`
- Issue #612, PR #618

## Verify both sides of a checkout URL change

Exercise both Stripe paths, `/c/pay/` and `/g/pay/`, with synthetic sessions on
the exact checkout host. The server must match the bound session ID. Each browser
client checks the environment, URL and response status independently. An uncertain
operation may resume only after the provider confirms the same open unpaid session
and the account and sales checks pass again. Test the response as seen by the
extension and count provider POSTs across retries. Never rewrite a provider URL,
log its fragment or release a creation claim to retry.

## Check subscription setup before a buyer signs in

Read the Stripe account mode and compare the sandbox account with RevenueCat's QA
app. Match the active one-time and recurring prices by product, currency, amount,
interval, and the identifiers from the protected setup. A correct price display
does not establish whether a subscription can renew or a buyer can cancel.

Inspect Still's own webhook destination separately from RevenueCat's. A destination
can receive checkout and refund events while missing subscription and invoice
changes. Check the [event list](../../release/shared-hosted-sandbox-qa.md#check-how-stripe-reports-subscription-changes)
and confirm that unsigned input fails. Verify signed delivery later with a designated
test account.

The [subscription adapter](../../../supabase/functions/_shared/stripe-subscriptions.ts)
supplies a customer and return URL when it creates a portal session. Stripe therefore
uses the [default portal configuration](https://docs.stripe.com/api/customer_portal/sessions/create).
Check for an active default with cancellation at period end in each environment.
[Stripe configures sandbox and live portals separately](https://docs.stripe.com/customer-management/integrate-customer-portal).
A named configuration alone cannot establish that the default is ready. Preserve the
buyer’s remaining paid period when testing cancellation.
