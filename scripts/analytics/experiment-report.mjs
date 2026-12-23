// Read-only report for the private PostHog dashboard. Never log a report or
// the query responses. See docs/release/still-pro-experiment-report.md.
import { EXPERIMENTS } from "./posthog-config.mjs";

const DAY = 86_400_000;
const WEEK = 7 * DAY;
export const ASSUMPTIONS = Object.freeze({
  familyAlpha: 0.05, power: 0.8, minimumEffect: 0.05, looks: 8,
  // Standard normal quantiles for 1 - .05 / (2 * 8) and .80.
  critical: 2.7343687865331763, powerQuantile: 0.8416212335729144,
});

function check(ok) {
  if (!ok) throw Error("Experiment evidence is incomplete or inconsistent");
}

function spec(id) {
  check(Object.hasOwn(EXPERIMENTS, id));
  return EXPERIMENTS[id];
}

const count = value => Number.isSafeInteger(value) && value >= 0;
const timestamp = value => typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));

export function plannedSample(id) {
  const { variants } = spec(id);
  const { critical, powerQuantile, minimumEffect } = ASSUMPTIONS;
  const weights = variants.map(v => v.rollout_percentage / 100);
  // Worst-case Bernoulli variance is 1/4. Preserve the actual allocation
  // ratio in the variance of the difference. Round each arm up separately.
  const total = ((critical + powerQuantile) / minimumEffect) ** 2 * 0.25 / (weights[0] * weights[1]);
  return Object.fromEntries(variants.map((v, i) => [v.key, Math.ceil(total * weights[i])]));
}

function arm(successes, total) {
  return { successes, total, rate: total ? successes / total : null };
}

function wilson({total: n, rate: p}, z) {
  const scale = 1 + z*z/n;
  const middle = (p + z*z/(2*n)) / scale;
  const half = z * Math.sqrt(p*(1-p)/n + z*z/(4*n*n)) / scale;
  return [Math.max(0, middle-half), Math.min(1, middle+half)];
}

// Newcombe's score interval for two independent proportions. Sparse and
// all-zero counts retain uncertainty. A missing denominator has no estimate.
function comparison(control, challenger) {
  const pair = {control, challenger};
  if (!control.total || !challenger.total) return {...pair, difference:null, interval:null, significant:null};
  const a = control.rate, b = challenger.rate, difference = b - a;
  const [al, au] = wilson(control, ASSUMPTIONS.critical);
  const [bl, bu] = wilson(challenger, ASSUMPTIONS.critical);
  const interval = [difference - Math.hypot(b-bl, au-a), difference + Math.hypot(bu-b, a-al)];
  return { ...pair, difference, interval, significant: interval[0] > 0 || interval[1] < 0 };
}

function parseArms(rows, keys) {
  check(Array.isArray(rows) && rows.length <= 2);
  const byKey = new Map();
  for (const row of rows) {
    check(Array.isArray(row) && row.length === 8 && keys.includes(row[0]) && !byKey.has(row[0]) && row.slice(1).every(count));
    const [key, n, primary, retained, payers, paid, lifetime, unknown] = row;
    check(primary <= n && retained <= n && payers <= n && payers <= paid &&
      (payers > 0) === (paid > 0) && lifetime + unknown <= paid);
    byKey.set(key,{n,primary,retained,payers,paid,lifetime,unknown});
  }
  return keys.map(key => byKey.get(key) ?? {n:0, primary:0, retained:0, payers:0, paid:0, lifetime:0, unknown:0});
}

const noWarnings = value => value == null || (Array.isArray(value) && value.length === 0);

function providerDirection(result, keys, required) {
  if (result?.kind !== "ExperimentQuery" || !noWarnings(result.warnings) ||
    !Array.isArray(result.variant_results) || result.variant_results.length !== 1) return 0;
  const a = result.baseline, b = result.variant_results[0];
  if (![a,b].every((x,i) => x?.key === keys[i] && count(x.number_of_samples) &&
    x.number_of_samples >= required[keys[i]] && count(x.sum) && x.sum <= x.number_of_samples &&
    noWarnings(x.validation_failures))) return 0;
  if (b.method !== "frequentist" || b.significant !== true || !Number.isFinite(b.p_value) ||
    b.p_value < 0 || b.p_value >= ASSUMPTIONS.familyAlpha) return 0;
  return Math.sign(b.sum / b.number_of_samples - a.sum / a.number_of_samples);
}

function etaWeeks(elapsed, maturity, arms, required) {
  if (arms.every((a,i) => a.n >= required[i])) return 0;
  if (arms.some(a => !a.n) || elapsed <= maturity) return null;
  const observed = Math.max(0, elapsed - maturity);
  return Math.ceil(Math.max(0, ...arms.map((a,i) => (required[i] - a.n) / a.n * observed / WEEK)));
}

const points = n => (100*n).toFixed(2);
function metricLine(name, metric) {
  const format = arm => arm.total ? `${arm.successes}/${arm.total} (${points(arm.rate)}%)` : "no denominator";
  const pair = `${name} — ${format(metric.control)} vs ${format(metric.challenger)}`;
  if (!metric.interval) return pair + ". Difference and significance unavailable.";
  const [lo,hi] = metric.interval;
  return `${pair}. Difference ${points(metric.difference)} pp, adjusted interval [${points(lo)}, ${points(hi)}] pp, ${metric.significant ? "significant" : "not significant"}.`;
}

function privateSummary(result) {
  const { id, action, variant, reason, keys, required, metrics, weeksRemaining } = result;
  const verdict = action === "ship" ? `qualified winner is ${variant}` :
    action === "wait" ? "no winner yet" : "inconclusive after eight weeks. Keep control";
  const eta = weeksRemaining === null ? "Pace unavailable." : weeksRemaining === 0 ?
    "Planned sample reached." : `About ${weeksRemaining} more weeks at the current pace.`;
  return [
    `${id} · ${result.asOf} · ${verdict}. ${reason}`,
    `Mature sample — control ${metrics.primary.control.total}/${required.control}, ${keys[1]} ${metrics.primary.challenger.total}/${required[keys[1]]}. ${eta}`,
    "Rates show control first. Differences are challenger minus control. Intervals adjust for eight weekly looks at 95% family confidence per metric.",
    metricLine(id === "E1" ? "Trial by day 7 from first install" : "Trial or checkout in first paywall visit, 30-minute cap", metrics.primary),
    metricLine(id === "E1" ? "Guardrail, extension active on day 7" : "Guardrail, lifetime share of verified purchases", metrics.guardrail),
    metricLine(id === "E1" ? "Observed buyers per install" : "Observed buyers per paywall visitor", metrics.buyers),
    ...(id === "E1" ? [metricLine("Lifetime share of verified purchases", metrics.lifetime)] : []),
    "Only consented observations. Purchases require an unambiguous match to a checkout. See production totals separately.",
  ].join("\n\n");
}

/**
 * @typedef {"E1"|"E2"} ExperimentId
 * @typedef {[string,number,number,number,number,number,number,number]} AggregateRow
 * @typedef {{id:ExperimentId, startDate:string, now:Date, rows:AggregateRow[], posthog:object}} Evidence
 * @typedef {{id:ExperimentId, action:"wait"|"ship"|"keep-control", variant:string|null,
 *   summary:string, reason:string, weeksRemaining:number|null, metrics:object|null}} ExperimentReport
 * @param {Evidence} input Sanitized aggregate rows and the native primary ExperimentQuery response.
 * @returns {ExperimentReport} A private recommendation only. No mutation or logging.
 */
export function decideExperiment({id, startDate, now, rows, posthog}) {
  const keys = spec(id).variants.map(v => v.key);
  const required = plannedSample(id);
  check(timestamp(startDate) && now instanceof Date && Number.isFinite(now.getTime()));
  const elapsed = now.getTime() - Date.parse(startDate);
  check(elapsed >= 0);
  const maturity = id === "E1" ? 8*DAY : DAY/48;
  const arms = parseArms(rows,keys);
  check(elapsed >= maturity || arms.every(a => a.n === 0));
  const compare = (success, total) => comparison(...arms.map(a => arm(a[success],a[total])));
  const primary = compare("primary","n"), buyers = compare("payers","n"), lifetime = compare("lifetime","paid");
  const guardrail = id === "E1" ? compare("retained","n") : lifetime;
  const weeksRemaining = etaWeeks(elapsed, maturity, arms, keys.map(k=>required[k]));
  const provider = providerDirection(posthog,keys,required);
  const direction = Math.sign(primary.difference ?? 0);
  let action = "wait", variant = null, reason;
  if (elapsed >= ASSUMPTIONS.looks * WEEK) {
    action = "keep-control";
    variant = "control";
    reason = "The observation deadline has passed.";
  } else if (arms.some((a,i) => a.n < required[keys[i]])) reason = "Both mature arms must reach their planned samples.";
  else if (!primary.significant) reason = "The adjusted primary interval includes zero.";
  else if (!provider || provider !== direction) reason = "PostHog has not confirmed a significant result in the same direction.";
  else if (guardrail.difference === null || (id === "E2" && arms.some(a => a.unknown > 0))) {
    reason = "Guardrail evidence is incomplete.";
  } else if (direction * guardrail.difference < 0) reason = "The leading version has a worse observed guardrail.";
  else {
    action = "ship";
    variant = direction > 0 ? keys[1] : "control";
    reason = "The primary comparison and PostHog agree. The selected version preserves the observed guardrail versus control.";
  }
  const report = { id, action, variant, reason, asOf:now.toISOString(), keys, required, weeksRemaining,
    metrics:{primary,guardrail,buyers,lifetime} };
  return {...report, summary: privateSummary(report)};
}

// Device and person keys exist only inside PostHog. Every result is a count
// grouped by one of the two reviewed variant labels. Apple receipts carry a device.
// A web receipt has only a surface and person, so check every observed checkout on
// that surface before payment, including attempts before launch. Only post-exposure
// events can enter the cohort. Reject conflicting copies of one receipt before a
// checkout join could hide the conflicting evidence.
function cohortQuery(id, start, cutoff) {
  const definition = spec(id);
  const from = `fromUnixTimestamp64Milli(toInt64(${start.getTime()}))`;
  const until = `fromUnixTimestamp64Milli(toInt64(${cutoff.getTime()}))`;
  const setup = id === "E1";
  const flagProperty = "`$feature/" + definition.key + "`";
  const enrolled = setup ? `installed_at >= ${from} AND installed_at <= exposure_at
    AND exposure_at < installed_at + INTERVAL 7 DAY
    AND installed_at + INTERVAL 8 DAY <= ${until}` :
    `viewed_at >= ${from} AND viewed_at + INTERVAL 30 MINUTE <= ${until}
    AND (last_dismissal IS NULL OR last_dismissal < viewed_at)
    AND exposure_at >= viewed_at AND exposure_at < viewed_at + INTERVAL 30 MINUTE`;
  const success = setup ?
    "event = 'trial_started' AND timestamp < installed_at + INTERVAL 7 DAY" :
    `event IN ('trial_started','purchase_started') AND timestamp < viewed_at + INTERVAL 30 MINUTE
        AND (closed_at IS NULL OR timestamp < closed_at)`;
  return `WITH device_events AS (
  SELECT properties.$device_id AS device, person_id AS subject, event, timestamp,
    properties.surface AS surface, properties.variant AS variant,
    lower(toString(properties.returning)) AS returning_install,
    properties.${flagProperty} AS assigned
  FROM events
  WHERE properties.$device_id IS NOT NULL AND properties.$device_id != ''
    AND properties.surface IN ('chrome','firefox','safari-ios','safari-macos','app-ios','app-macos')
    AND timestamp < ${until}
    AND (event = 'purchase_started' OR ${setup ? "event = 'installed' OR " : ""}(timestamp >= ${from} AND
      ((event = 'experiment_exposed' AND properties.experiment = '${id}')
       OR event IN ('active','trial_started','paywall_viewed','paywall_dismissed'))))
), assignments AS (
  SELECT device,
    minIf(timestamp, event = 'installed') AS installed_at,
    minIf(timestamp, event = 'experiment_exposed') AS exposure_at,
    argMinIf(variant, timestamp, event = 'experiment_exposed') AS bucket
  FROM device_events
  GROUP BY device
  HAVING count(DISTINCT if(event = 'experiment_exposed', variant, NULL)) = 1
    AND countIf(event = 'experiment_exposed' AND (assigned IS NULL OR assigned != variant)) = 0
    AND bucket IN ('control','${definition.variants[1].key}')
), anchors AS (
  SELECT a.device AS device, a.bucket AS bucket, a.installed_at AS installed_at,
    a.exposure_at AS exposure_at,
    maxIf(e.timestamp, e.event = 'paywall_viewed' AND e.timestamp <= a.exposure_at) AS viewed_at,
    maxIf(e.timestamp, e.event = 'paywall_dismissed' AND e.timestamp <= a.exposure_at) AS last_dismissal,
    min(if(e.event IN ('paywall_dismissed','paywall_viewed') AND e.timestamp > a.exposure_at, e.timestamp, NULL)) AS closed_at
  FROM assignments a INNER JOIN device_events e ON e.device = a.device
  GROUP BY a.device, a.bucket, a.installed_at, a.exposure_at${setup ? `
  HAVING countIf(e.event = 'installed' AND e.timestamp = a.installed_at
    AND (e.returning_install IS NULL OR e.returning_install NOT IN ('false','0'))) = 0` : ""}
), eligible AS (
  SELECT * FROM anchors WHERE ${enrolled}
), observed AS (
  SELECT a.device AS device, a.bucket AS bucket, a.installed_at AS installed_at,
    a.viewed_at AS viewed_at, a.closed_at AS closed_at, e.timestamp AS timestamp, e.event AS event,
    e.surface AS surface, e.subject AS subject
  FROM eligible a INNER JOIN device_events e ON e.device = a.device
  WHERE e.timestamp >= a.exposure_at
), per_device AS (
  SELECT bucket, device, max(if(${success}, 1, 0)) AS converted,
    max(if(event = 'active' AND surface IN ('chrome','firefox','safari-ios','safari-macos')
      AND timestamp >= installed_at + INTERVAL 7 DAY AND timestamp < installed_at + INTERVAL 8 DAY, 1, 0)) AS retained
  FROM observed GROUP BY bucket, device
), audience AS (
  SELECT bucket, count() AS mature, sum(converted) AS converted_count, sum(retained) AS active_count
  FROM per_device GROUP BY bucket
), checkouts AS (
  SELECT o.subject AS subject, any(o.bucket) AS bucket, any(o.device) AS device,
    any(o.surface) AS surface, min(o.timestamp) AS checkout_at
  FROM observed o WHERE o.event = 'purchase_started' AND o.subject IS NOT NULL
  GROUP BY o.subject HAVING count(DISTINCT o.device) = 1 AND count(DISTINCT o.bucket) = 1 AND count(DISTINCT o.surface) = 1
), receipt_facts AS (
  SELECT person_id AS subject, uuid AS receipt, timestamp AS paid_at, properties.term AS term,
    properties.surface AS surface, properties.$device_id AS paid_device
  FROM events WHERE event = 'purchase_recorded' AND timestamp >= ${from} AND timestamp < ${until}
), receipts AS (
  SELECT f.receipt AS receipt, any(f.subject) AS subject, any(f.surface) AS surface,
    any(f.paid_at) AS paid_at, any(f.term) AS term, any(f.paid_device) AS paid_device
  FROM receipt_facts f
  GROUP BY f.receipt
  HAVING countIf(f.subject IS NULL OR f.surface IS NULL OR f.paid_device = '') = 0
    AND count(DISTINCT f.subject) = 1 AND count(DISTINCT f.surface) = 1 AND count(DISTINCT f.paid_at) = 1
    AND count(DISTINCT coalesce(f.term, 'unknown')) = 1 AND count(DISTINCT coalesce(f.paid_device, '')) = 1
), matched AS (
  SELECT r.receipt AS receipt, r.subject AS subject, r.surface AS surface,
    r.paid_at AS paid_at, r.term AS term, any(e.device) AS device
  FROM receipts r INNER JOIN device_events e ON e.subject = r.subject AND e.surface = r.surface
  WHERE e.event = 'purchase_started' AND e.timestamp <= r.paid_at
    AND (r.surface IN ('chrome','firefox') OR
      (r.surface IN ('app-ios','app-macos') AND r.paid_device IS NOT NULL AND r.paid_device != ''))
    AND (r.paid_device IS NULL OR r.paid_device = e.device)
  GROUP BY r.receipt, r.subject, r.surface, r.paid_at, r.term HAVING count(DISTINCT e.device) = 1
), sales AS (
  SELECT c.bucket AS bucket, count(DISTINCT c.device) AS buyers, count(DISTINCT r.receipt) AS paid,
    count(DISTINCT if(r.term = 'lifetime', r.receipt, NULL)) AS lifetime,
    count(DISTINCT if(r.term IS NULL OR r.term NOT IN ('monthly','yearly','lifetime'), r.receipt, NULL)) AS unknown
  FROM checkouts c INNER JOIN matched r ON c.subject = r.subject AND c.device = r.device AND c.surface = r.surface
  WHERE r.paid_at >= c.checkout_at GROUP BY c.bucket
)
SELECT a.bucket, a.mature, a.converted_count, a.active_count,
  coalesce(s.buyers, 0), coalesce(s.paid, 0), coalesce(s.lifetime, 0), coalesce(s.unknown, 0)
FROM audience a LEFT JOIN sales s ON s.bucket = a.bucket ORDER BY a.bucket LIMIT 3`;
}

/**
 * @param {ReturnType<import("./posthog-config.mjs").postHogClient>} client Injected, project-scoped PostHog client.
 * @param {NonNullable<Awaited<ReturnType<import("./posthog-config.mjs").loadExperimentState>>>} state Freshly verified running state.
 * @param {Date} [now] UTC instant. The local query uses completed weeks since launch.
 * @returns {Promise<ExperimentReport>} Promise resolving to a private report. Throws a fixed error on a failed read.
 */
export async function collectExperimentReport(client, state, now = new Date()) {
  try {
    const {id, startDate, experimentId, flagId} = state;
    const definition = spec(id);
    check(state.status === "running" && state.active === true && state.endDate === null && state.key === definition.key &&
      count(experimentId) && experimentId > 0 && count(flagId) && flagId > 0 && timestamp(startDate) &&
      state.primary?.kind === "ExperimentMetric" && state.primary.metric_type === "funnel");
    const start = new Date(startDate);
    const weeks = Math.min(ASSUMPTIONS.looks, Math.floor((now.getTime()-start.getTime())/WEEK));
    check(count(weeks));
    const cutoff = new Date(start.getTime()+weeks*WEEK);
    const input = {id,startDate,now:cutoff,rows:[],posthog:null};
    if (weeks < (id === "E1" ? 2 : 1)) return decideExperiment(input);
    async function query(q) {
      const response = await client("POST","query/",{query:q,refresh:"force_blocking"});
      const status = response?.query_status;
      check(response && !response.error && !response.hasMore && !response.has_more &&
        (status == null || (status.complete === true && !status.error)));
      return response;
    }
    let preliminary;
    try {
      const evidence = await query({kind:"HogQLQuery",query:cohortQuery(id,start,cutoff)});
      check(noWarnings(evidence.warnings));
      input.rows = evidence.results;
      preliminary = decideExperiment(input);
    } catch (error) {
      if (weeks < ASSUMPTIONS.looks) throw error;
      // A missed read cannot extend the experiment or manufacture a sample.
      const asOf = cutoff.toISOString();
      const reason = "The observation deadline has passed. Final counts are unavailable.";
      return {id, action:"keep-control", variant:"control", asOf, reason, weeksRemaining:null, metrics:null,
        summary:`${id} · ${asOf} · inconclusive after eight weeks. Keep control. ${reason}`};
    }
    if (weeks === ASSUMPTIONS.looks || preliminary.weeksRemaining !== 0) return preliminary;
    input.posthog = await query({kind:"ExperimentQuery",experiment_id:experimentId,metric:state.primary});
    return decideExperiment(input);
  } catch {
    throw Error("Weekly experiment evidence could not be verified");
  }
}
