# Weekly Still Pro experiment report

The weekly manager uses `scripts/analytics/experiment-report.mjs` to decide whether an experiment
has enough evidence to ship. The report only reads PostHog. It has no CLI, reads no credentials
and does not launch an experiment or modify a flag. Keep the full report on the private PostHog
dashboard. Public logs and the status issue may include the experiment name and its state only.

## Before launch

The approved design calls for 95% confidence and 80% power. The planning effect below is an
assumption, not an estimate of Still's current conversion rate. Record any revision in a reviewed
change **before** applying the configuration and starting the experiment. Never lower a target
after viewing outcomes.

| Planning input | Value |
| --- | --- |
| Smallest effect used for planning | 5 percentage points, absolute |
| Variance for each binary outcome | 0.25, the maximum over all baseline probabilities |
| Two-sided family error rate | 0.05 across at most eight weekly looks per experiment |
| Per-look error budget | 0.05 / 8, with normal critical value 2.7343687865 |
| Power | 0.80, with normal quantile 0.8416212336 |
| E1 allocation | 80% control and 20% holdout |
| E2 allocation | 50% control and 50% lifetime first |

For a control share `w` and an absolute detectable difference `d`, the conservative normal
approximation for total sample size is
`(critical + powerQuantile)² × 0.25 / (d² × w × (1 − w))`. Multiply by each arm's allocation and
round each result up. E1 needs 6,394 mature control installs and 1,599 holdout installs.
E2 needs 2,558 mature devices in each arm. Those are design targets. They reveal no business volume.
The effect determines the planned sample size. The decision itself uses the confidence interval,
the guardrail and PostHog confirmation.

To change the design before launch, edit `ASSUMPTIONS` in `experiment-report.mjs`. Recalculate
`critical` as the standard normal quantile at `1 − familyAlpha / (2 × looks)` and `powerQuantile`
at `power`. Keep the provider alpha, variants and allocations in `posthog-config.mjs` aligned.
Update the design table, sample assertions and manager timing tests together. Re-run the plan.
The current eight-week maximum is an owner decision.

## Who enters each comparison

Only consenting observations enter the report. The client must have received a real assignment.
The custom `experiment_exposed` record must carry the matching `$feature/<flag key>` property.
Exclude mixed assignments. An installation with no exposure, including a default shown during a
flag outage, contributes nothing. Device and person keys remain inside PostHog. The query returns
only two possible variant labels and aggregate counts. It never uses the production lifecycle
events or the synthetic aggregate identity.

**E1, end-of-setup offer.** The first observed `installed` for the device must be on or after
launch, marked as a new install and at or before exposure. The query checks older install history
before applying the launch cutoff. Exposure must occur before the seventh anniversary of the install,
measured in 24-hour days. Count the device once if it starts a trial after exposure and before
168 hours have elapsed from installation. The guardrail counts extension activity from hour 168
inclusive until hour 192 exclusive. Opening only the Apple host app does not count. Both arms
use the same eight-day maturity requirement. The provider's native funnel starts at exposure,
so the installation-based comparison must independently confirm the result.

**E2, paywall emphasis.** The unit is the first exposed paywall visit per device. Record
`paywall_viewed` at or before sending the exposure for that visit. The latest corresponding view
must be less than 30 minutes before exposure. Count the first trial or checkout start at or after
exposure, before dismissal, the next view or the 30-minute limit, whichever comes first. The
30-minute window is an analysis assumption. Wait for that full window before counting the device.
The guardrail is lifetime purchases divided by all verified purchases. A missing denominator or an
unrecognized term prevents a winner.

For both experiments, match server purchases only after a checkout start on an eligible device.
Require exactly one eligible checkout device and arm per consenting person. Count a verified
receipt once by event UUID. The purchase mix includes later verified payments up to the weekly
cutoff, separately from whether a start fit the primary window. The report shows observed buyers
per eligible device as a secondary metric. A consent change, anonymous identity change, delayed
payment or ambiguous match can reduce observed sales. Use the holder-free daily series to assess
production volume separately.

## Decision and timing

1. Use completed seven-day periods measured from the verified launch timestamp. A retry in the
   same week uses the same event-time cutoff. Before the first mature window the report returns
   `wait`. E1 has no mature denominator in the first week.
2. Check each arm's actual mature count. Estimate weeks remaining from the slower arm's average
   weekly pace after subtracting the observation window. A missing pace stays unavailable. The
   estimate cannot replace the sample check.
3. Calculate the challenger rate minus the control rate and a Newcombe difference interval using
   Wilson score limits. Each interval uses the two-sided Bonferroni critical value above. The
   primary interval must exclude zero. Other intervals describe uncertainty and cannot select a
   winner. A zero numerator with a nonzero denominator is a measured zero. An empty denominator
   has no rate or interval.
4. Request the configured native [PostHog experiment metric](https://posthog.com/docs/experiments/metrics)
   through the [query API](https://posthog.com/docs/api/queries) with a forced refresh.
   [PostHog's frequentist result](https://posthog.com/docs/experiments/statistics-frequentist)
   must identify the same arms and direction, meet both sample targets, explicitly report
   significance and have a p-value below 0.05. A warning or failed result validation blocks
   shipment. This is a second check against live provider data. It cannot override the weekly
   event-time cutoff or repair missing local evidence.
5. Require a measured guardrail in both arms. The leading arm's observed guardrail must be at
   least as high as its counterpart's. This rule rejects any observed decline. It does not
   establish statistical equivalence, especially when there are few purchases.
6. Until all conditions pass, report **no winner yet** and leave assignment unchanged. On day
   56 or later, retain control if no earlier decision shipped. Cap the final evidence at day 56.
   A failed final read reports unavailable figures and still retains control. An earlier failed
   read raises a fixed error for the manager to retry. Never infer a winner from an outage.

## Manager interface

Call `collectExperimentReport(client, state, now)` with the existing project-scoped PostHog client
and a freshly verified, running `loadExperimentState(client, id)` result. `now` is an optional
JavaScript `Date`. Separately verify the live binding again before a write.

| Action | Variant | Meaning |
| --- | --- | --- |
| `wait` | `null` | Continue with existing allocation |
| `ship` | Exact control or challenger key | The evidence supports that version |
| `keep-control` | `control` | Inconclusive at the deadline |

`summary` contains private figures for `writeWeeklySummary`. `reason` explains the decision,
`asOf` is the UTC cutoff, `weeksRemaining` is a whole-week estimate or null and `metrics` contains
the rate pairs, differences, intervals and significance indicators. If the final read fails,
`metrics` is null. The manager can use `readWeeklySummary` to verify a previous private write.

The pure `decideExperiment` function accepts `id`, `startDate`, `now`, `rows` and `posthog`.
Each row contains the variant key, mature devices, primary successes, day-seven active devices,
observed buyers, verified purchases, lifetime purchases and unclassified purchases, in that order.
`posthog` is the native `ExperimentQuery` result. These inputs are private.

Run `node --test scripts/analytics/experiment-report.test.mjs scripts/analytics/posthog-config.test.mjs`
with the repository's Node version. Synthetic SQLite fixtures exercise the cohort joins and
boundary conditions with adapters for ClickHouse functions. Check the native HogQL query and
experiment response in the protected read-only run before enabling automatic shipment.
