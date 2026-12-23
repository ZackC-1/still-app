---
title: Verify the QA reader before interpreting trial history
category: integration-issues
track: bug
problem_type: integration_issue
module: scripts/backend/qa-checks
applies_when: Protected QA reads fail or an incomplete checkout makes a trial account look used
date: 2026-12-23
status: active
tags: [supabase, qa, trials]
---

## Connection failure

When several checks fail with SQLSTATE XX000 before producing a report, check the dedicated
reader’s login expiry. XX000 alone does not identify the cause. In this case the role still
had LOGIN and the expected restrictions, but its password had passed its 60-day expiry.
The same protected checks could read again after renewal.

Use the [QA runbook](../../release/qa-readonly-database-checks.md#one-time-setup) to renew the
reader with the existing owner helper. Replace only the protected connection URL for a routine
password renewal. Keep the report recipient and reference key so previously keyed results stay
comparable. Verify the expiry and restrictions, then rerun the protected workflow. Keep report
details local. Do not use a broader database role to read account data.

## A failed assertion can still be a successful read

DB-02 tests the entire registry. A deliberately deleted account can make the aggregate fail.
Review the encrypted rows for the requested labels and check confirmation, scope and enabled
sandbox membership individually. DB-15 requires zero operations as well as zero rights. A
closed unpaid checkout fails that assertion without consuming a trial.

For the sandbox, compare the following evidence with
[the server eligibility rule](../../../supabase/migrations/0031_access_right_terms.sql#L100).

- DB-09 separates paid, refunded and closed unpaid operations from held rights. Even an inactive
  right counts as history. The legacy entitlement row count alone cannot establish a purchase.
- DB-17 includes Apple links in either direction.
- DB-20 with the candidate first and a different registered account second reports the first
  account’s sandbox revocations and the sandbox-wide transfer count. A zero transfer count
  rules out a transfer for every candidate. A nonzero total cannot identify the parties.
  If attribution is uncertain, leave eligibility unconfirmed.
- Check all reports before starting a trial. A successful start consumes the one trial.

## Verification

The protected reader produced encrypted reports after credential renewal. The empty-account
assertion reported one checkout and zero rights. The detailed checks independently showed
a closed unpaid operation, no revocation, no Apple link and no transfer. No trial was consumed.
