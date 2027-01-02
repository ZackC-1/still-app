# Product reporting and public website, December 2, 2026

1. Reconcile the public allowlist with the live Pages branch and the shipped product. Correct support, purchase and settings-sync descriptions. Build and test every public route and alias, publish the reviewed artifacts to Pages, and compare their served bytes.
2. Audit production insight definitions against the closed schema. Verify adoption, version mix, activation, feature configuration and upgrade queries on aggregate data before saving. State the counted identity and denominator on each report.
3. Reconcile acquisition against publisher-reported daily downloads or installs. Keep source definitions, time zones and missing days visible. Record which store sources are connected and which need access.
4. Verify branch ancestry and open pull requests before cleanup. Keep branches with unique work, production main and the publishing branch.

## Verification

- Reconciled all public routes against the Pages branch. The source adds two missing guides, corrects mobile support, describes the optional Pro extras and preserves the published refund terms. The allowlisted build and ten publication-contract tests pass.
- Verified the source exports against the private PostHog warehouse view for each of the four stores. A Chrome acquisition-region table uses publisher aggregates. The reporting runbook records units, missing-day handling, privacy boundaries and the refresh procedure.
- Replaced site-only measurement at the individual switch commit point. Existing host tests exercise successful writes, failures and retries. A packaged Chromium test verifies the worker receives one event and the setting survives reopening. The existing per-device consent controls and approved fixed property values apply.
- Preserved the open PR branches and both serving branches. The unassociated October operations branch has eleven commits outside main, including a solution document absent from main. It remains available for its owner.

### Cold-start consent display

A fresh packaged Chrome profile showed sharing off while the background returned on. The first signed-out account confirmation interrupted the settings page’s capability read. The switch now retries that read if the account generation changed. It does not wait for account lookup to display a stable device preference. The focused regression fails on the old implementation and passes for both enabled and explicitly disabled sharing on the revision. An isolated QA build was checked from a fresh profile through reopening.
