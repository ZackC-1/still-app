# Weekly Still Pro experiments

The release agent starts the experiment sequence only after the owner has tested the candidate, approved publication and the new versions are available. The weekly job then runs without further owner input.

## Before activation

1. In the protected `posthog-config` environment, store the scoped `POSTHOG_CONFIG_KEY` described in [PostHog analytics](posthog-analytics.md). Keep the dashboard private. Use the configuration workflow to create both experiment drafts and the dashboard from a reviewed plan.
2. Run **Weekly Still Pro experiments** from the current `main` with its default `plan` input. Confirm it proposes starting the setup offer experiment. A plan reads the project, including read-only queries for an active experiment. It leaves flags, dashboards and GitHub issues unchanged.
3. After release verification, set the **repository** variable `STILL_PRO_EXPERIMENT_RELEASE_SHA` to the full commit SHA of the released client revision on `main`. Record the release evidence with the release runbook. The variable is the release agent's attestation. The workflow verifies ancestry and current branch head, which alone cannot prove store availability.
4. Dispatch the same workflow with `apply` to start the setup experiment. Otherwise the first scheduled run after activation will start it. Confirm the setup experiment is active, the paywall experiment remains a draft, and the status issue was opened by GitHub Actions.

The job runs on Mondays at 16:17 UTC. It shares the `posthog-configuration` concurrency group with the configuration job. Clearing the release variable prevents further scheduled or manual applies. It leaves any active assignments unchanged.

## Decisions and reporting

The setup offer experiment compares the default with a 20% holdout. The paywall experiment then compares trial-first with lifetime-first at equal allocation. The client fetches assignments only with usage sharing enabled. Default behavior applies with sharing disabled. Neither variant changes prices, plan order or lifetime preselection.

The [private report](still-pro-experiment-report.md) defines the mature sample, significance threshold and guardrails. An inconclusive result keeps the current split until the first check at or after day 56, when the control is retained. A late or missed workflow can postpone applying that decision. The report excludes later observations. A qualifying result retains the selected variant for the existing audience. The manager uses PostHog's [experiment launch and shipment operations](https://posthog.com/docs/api/experiments) and preserves the [existing flag targeting](https://github.com/PostHog/posthog/blob/master/products/experiments/backend/presentation/views.py#L855).

One text card on the private dashboard holds the latest report. A final decision records the experiment, flag, start time and selected variant before shipment. The note describes the selection. Provider readback confirms the rollout. The public **Still Pro experiment status** issue contains only a fixed status line. The bot closes that issue when the second experiment finishes. Later runs make no experiment changes.

## Recovery

- If a request times out, run a fresh plan. The manager reads both experiments and flags and checks the private decision before continuing after a shipment. An already confirmed shipment or launch is never replayed.
- If the provider requires approval or returns a partial change, inspect both flags, their targeting, the experiment dates and the private decision. The manager stops on a mismatch. Resolve the discrepancy through the protected project before retrying. Never force a launch or adjust a split to make a check pass.
- If only the public status failed, rerun the workflow. It locates the single marked bot issue, verifies ownership and skips an unchanged line. A duplicate marked issue stops synchronization.
- Never paste report contents or raw provider replies into the public repository or workflow logs.

Run the offline checks with `node --test scripts/analytics/{posthog-config,experiment-report,experiment-manager}.test.mjs`.
