#!/usr/bin/env node
// Project-scoped configuration. Planning reads metadata only. The weekly manager
// owns launch and shipment. No dashboard row, query result or key goes to stdout.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const API = "https://us.posthog.com/api/projects/624923/";
const OWNER = "still-app/posthog-config";
const objectId = (id) => Number.isSafeInteger(id) && id > 0;
function requireState(ok) {
  if (!ok) throw Error("PostHog contract or ownership check failed");
}

// Paths are relative. Never follow a provider-supplied next URL with a private key.
export function postHogClient({key, fetcher = fetch}) {
  requireState(typeof key === "string" && /^phx_[a-zA-Z0-9_-]+$/.test(key));
  return async (method, path, body) => {
    const routes = {
      GET: /^(?:(?:experiments|feature_flags|insights|dashboards)\/(?:[1-9]\d*\/|\?limit=100&offset=\d+)?|experiments\/[1-9]\d*\/timeseries_results\/\?metric_uuid=[0-9a-f-]{36})$/,
      POST: /^(?:(?:experiments|insights|dashboards|query)\/|experiments\/[1-9]\d*\/(?:launch|ship_variant)\/)$/,
      PATCH: /^(?:insights|dashboards)\/[1-9]\d*\/$/,
    };
    requireState(typeof path === "string" && Object.hasOwn(routes, method) && routes[method].test(path));
    try {
      const reply = await fetcher(API + path, {
        method, redirect: "error", signal: AbortSignal.timeout(45_000),
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      requireState(reply.ok && reply.status !== 202);
      return await reply.json();
    } catch {
      throw Error("PostHog request could not be confirmed");
    }
  };
}

async function list(client, resource) {
  const records = [];
  for (let page = 0; page < 100; page++) {
    const response = await client("GET", `${resource}/?limit=100&offset=${records.length}`);
    requireState(Array.isArray(response.results) && response.results.every(row => objectId(row.id)));
    records.push(...response.results);
    if (response.next === null) return records;
    requireState(typeof response.next === "string" && response.results.length > 0);
  }
  throw Error("PostHog inventory incomplete");
}

function single(rows, matches) {
  const found = rows.filter(matches);
  requireState(found.length <= 1);
  return found[0];
}

const filter = (key, ...value) => ({ type: "event", key, operator: "exact", value });
const event = (name, ...properties) => ({ kind: "EventsNode", event: name, properties });
const variants = (key, share) => [{ key: "control", rollout_percentage: 100-share }, { key, rollout_percentage: share }];
const funnel = (name, series, conversion_window, conversion_window_unit) => ({
  kind: "ExperimentMetric", metric_type: "funnel", name, goal: "increase", series, conversion_window, conversion_window_unit,
});

export const EXPERIMENTS = {
  E1: {
    key: "still-pro-setup-offer", name: "Still Pro E1 · End-of-setup offer", variants: variants("holdout", 20),
    primary: funnel("Trial start within 7 days of setup exposure", [event("trial_started")], 7, "day"),
    guardrail: {
      kind: "ExperimentMetric", metric_type: "retention", name: "Extension active on day 7 after setup exposure",
      goal: "increase", start_event: { kind: "ExperimentExposureNode" }, start_handling: "first_seen",
      completion_event: event("active", filter("surface","chrome","firefox","safari-ios","safari-macos")),
      retention_window_start: 7, retention_window_end: 8, retention_window_unit: "day",
    },
  },
  E2: {
    key: "still-pro-paywall-emphasis", name: "Still Pro E2 · Paywall emphasis", variants: variants("lifetime_first", 50),
    primary: funnel("Trial or checkout start within 30 minutes of paywall exposure", [
      event(null, { type: "hogql", key: "event IN ('trial_started', 'purchase_started')" }),
    ], 30, "minute"),
    guardrail: {
      kind: "ExperimentMetric", metric_type: "ratio", name: "Lifetime share of verified purchases", goal: "increase",
      numerator: event("purchase_recorded", filter("term","lifetime")), denominator: event("purchase_recorded"),
    },
  },
};

function experimentSpec(id) {
  requireState(Object.hasOwn(EXPERIMENTS, id));
  const spec = EXPERIMENTS[id];
  // PostHog creates the linked flag inactive when the experiment is a draft.
  return {
    name: spec.name, description: `${OWNER}/${id}`, feature_flag_key: spec.key, start_date: null, end_date: null,
    feature_flag: { ensure_experience_continuity: false, filters: {
      groups: [{ rollout_percentage: 100 }], multivariate: { variants: spec.variants },
    } },
    allow_unknown_events: true,
    exposure_criteria: {
      filterTestAccounts: false, multiple_variant_handling: "exclude",
      exposure_config: { kind: "ExperimentEventExposureConfig", event: "experiment_exposed",
        properties: [filter("experiment", id)] },
    },
    only_count_matured_users: true,
    stats_config: { method: "frequentist", frequentist: {alpha: 0.05}, baseline_variant_key: "control" },
    metrics: [spec.primary], metrics_secondary: [spec.guardrail],
  };
}

// The provider adds UUIDs, fingerprints and defaults to saved metrics.
function matches(actual, expected) {
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length &&
    expected.every((value, index) => matches(actual[index], value));
  if (expected && typeof expected === "object") return actual && Object.entries(expected).every(([key, v]) => matches(actual[key], v));
  return actual === expected;
}

const timestamp = value => typeof value === "string" && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value));

export async function loadExperimentState(client, id) {
  const spec = experimentSpec(id);
  const [experiments, flags] = await Promise.all([list(client, "experiments"), list(client, "feature_flags")]);
  const row = single(experiments, x => x.name === spec.name || x.description === spec.description ||
    x.feature_flag_key === spec.feature_flag_key || x.feature_flag?.key === spec.feature_flag_key);
  const binding = single(flags, x => x.key === spec.feature_flag_key);
  if (!row && !binding) return null;
  requireState(row && binding);
  const [exp, flag] = await Promise.all([client("GET", `experiments/${row.id}/`), client("GET", `feature_flags/${binding.id}/`)]);
  requireState(exp.id === row.id && flag.id === binding.id && exp.feature_flag?.id === flag.id &&
    exp.feature_flag.key === flag.key && exp.feature_flag_key === spec.feature_flag_key && flag.key === spec.feature_flag_key &&
    exp.name === spec.name && exp.description === spec.description && !exp.deleted && !exp.archived && !flag.deleted &&
    !exp.feature_flag_rule_id && !exp.holdout && !exp.excluded_variants?.length && !Object.keys(exp.scheduling_config ?? {}).length &&
    !exp.exposure_criteria?.activation_config && !exp.saved_metrics?.length && exp.only_count_matured_users === true &&
    matches(exp.exposure_criteria, spec.exposure_criteria) && matches(exp.stats_config, spec.stats_config) &&
    matches(exp.metrics, spec.metrics) && matches(exp.metrics_secondary, spec.metrics_secondary));
  const { start_date: startDate, end_date: endDate } = exp;
  const status = startDate === null ? "draft" : endDate === null ? "running" : "ended";
  requireState(status === "draft" ? endDate === null && flag.active === false :
    flag.active === true && timestamp(startDate) && (endDate === null || (timestamp(endDate) && Date.parse(endDate) >= Date.parse(startDate))));
  const { groups, multivariate, aggregation_group_type_index, payloads } = flag.filters;
  requireState(groups?.length === 1 && groups[0].rollout_percentage === 100 && groups[0].properties?.length === 0 &&
    !groups[0].variant && aggregation_group_type_index == null && !Object.keys(payloads ?? {}).length &&
    !flag.ensure_experience_continuity && !flag.evaluation_contexts?.length &&
    !flag.filters.super_groups?.length && !flag.filters.holdout_groups?.length && !flag.filters.early_access_feature);
  const actual = multivariate.variants.map(({key, rollout_percentage}) => ({key, rollout_percentage}));
  const expected = EXPERIMENTS[id].variants;
  requireState(actual.length === 2 && actual.every((v, i) => v.key === expected[i].key));
  if (status === "ended") requireState(actual.some(v => v.rollout_percentage === 100) && actual.some(v => v.rollout_percentage === 0));
  else requireState(isDeepStrictEqual(actual, expected));
  return { id, key: flag.key, experimentId: exp.id, flagId: flag.id, status, active: flag.active, startDate, endDate,
    variants: actual, primary: exp.metrics[0], guardrail: exp.metrics_secondary[0] };
}

export const DASHBOARD = { name: "Still Pro · Offer and trial health", description: `${OWNER}/offers` };

function chart(key, name, query) {
  return { name, description: `${OWNER}/offers/${key}`,
    query: {kind: "DataVisualizationNode", display: "ActionsTable", source: {kind: "HogQLQuery", query}} };
}

// Device counts refer to the same surface. A first impression starts a 24-hour
// window. Allow only fully observed windows to enter the denominator.
const clientScope = `properties.$device_id IS NOT NULL AND properties.$device_id != ''
  AND properties.surface IN ('chrome','firefox','safari-ios','safari-macos','app-ios','app-macos')
  AND timestamp >= now() - INTERVAL 31 DAY AND timestamp < now()`;
const placement = "properties.placement IN ('setup','popup','settings','locked_control','trial_ending','trial_ended')";
const paidTerm = "properties.term IN ('monthly','yearly','lifetime')";
const daily = ["trials_started","trials_ended_unconverted","trials_converted","trials_converted_late","purchases_monthly",
  "purchases_yearly","purchases_lifetime","renewals","cancellations","expiries","billing_failures","refunds"];
const cohorts = ["trials_started","trials_active","trials_ended_unconverted","trials_converted","converted_monthly",
  "converted_yearly","converted_lifetime","trials_converted_late","late_monthly","late_yearly","late_lifetime"];
const latest = names => names.map(k => `toInt64OrNull(toString(argMax(properties.${k}, created_at))) AS ${k}`).join(",\n  ");
const archive = name => `FROM events WHERE event = '${name}' AND distinct_id = 'still-lifecycle-aggregate'
  AND timestamp >= toStartOfDay(now(), 'UTC') - INTERVAL 90 DAY
  AND timestamp < toStartOfDay(now(), 'UTC') GROUP BY uuid`;

// Signing in changes the reporting identity, so every funnel follows the device.
const deviceScope = { type: "hogql", key: "properties.$device_id != ''" };
const step = (name, custom_name, ...properties) => ({ ...event(name, ...properties, deviceScope), name, custom_name });
function visual(key, name, source) {
  return { name, description: `${OWNER}/offers/${key}`, query: { kind: "InsightVizNode", source } };
}
const byEvent = property => ({ breakdownFilter: { breakdown: property, breakdown_type: "event", breakdown_limit: 15 } });
const funnelChart = (key, name, series, { breakdown = "surface", days = 1 } = {}) => visual(key, name, {
  kind: "FunnelsQuery", series, dateRange: { date_from: "-30d" }, ...byEvent(breakdown),
  funnelsFilter: { funnelVizType: "steps", funnelOrderType: "ordered", funnelWindowInterval: days,
    funnelWindowIntervalUnit: "day", funnelAggregateByHogQL: "properties.$device_id", breakdownAttributionType: "first_touch" },
});
const trendChart = (key, name, series, { breakdown, display = "ActionsBar", interval = "day", range = "-30d" } = {}) =>
  visual(key, name, { kind: "TrendsQuery", interval, dateRange: { date_from: range },
    series: series.map(s => ({ ...s, math: "hogql", math_hogql: "count(DISTINCT properties.$device_id)" })),
    ...(breakdown ? byEvent(breakdown) : {}), trendsFilter: { display } });

const trialTap = step("offer_tapped", "Tapped Try free", filter("action", "start_trial"));
const plansSeen = step("paywall_viewed", "Saw the plans");
const buyStarted = step("purchase_started", "Started buying");
const bought = step("purchase_completed", "Bought");

export const INSIGHTS = [
  funnelChart("funnel-trial", "Funnel · Offer shown to trial started, by surface", [
    step("offer_shown", "Saw the trial offer", filter("offer", "trial")), trialTap, step("trial_started", "Trial started")]),
  funnelChart("funnel-trial-placement", "Funnel · Offer shown to trial started, by placement", [
    step("offer_shown", "Saw the trial offer", filter("offer", "trial")), trialTap, step("trial_started", "Trial started")],
  { breakdown: "placement" }),
  funnelChart("funnel-trial-sign-in", "Funnel · Where signed-out people leave the trial", [trialTap,
    step("sign_in_opened", "Sign-in opened", filter("purpose", "trial")), step("code_requested", "Asked for a code"),
    step("signed_in", "Signed in"), step("trial_started", "Trial started")]),
  funnelChart("funnel-purchase", "Funnel · Plans seen to purchase, by surface", [plansSeen, buyStarted, bought], { days: 7 }),
  funnelChart("funnel-purchase-entry", "Funnel · Plans seen to purchase, by what opened the plans",
    [plansSeen, buyStarted, bought], { breakdown: "trigger", days: 7 }),
  funnelChart("funnel-purchase-term", "Funnel · Started buying to purchase, by plan", [buyStarted, bought], { breakdown: "term" }),
  funnelChart("funnel-locked", "Funnel · Locked switch to plans to purchase, by switch", [
    step("locked_switch_tapped", "Tapped a locked switch"),
    step("paywall_viewed", "Saw the plans", filter("trigger", "locked_switch")), buyStarted, bought], { breakdown: "switch", days: 7 }),
  funnelChart("funnel-web-checkout", "Funnel · Browser checkout handoff", [
    step("purchase_started", "Started buying", filter("purchase_origin", "web")),
    step("checkout_handoff", "Checkout ready", filter("stage", "url_ready")),
    step("checkout_handoff", "Payment tab opened", filter("stage", "tab_opened")), bought]),
  funnelChart("funnel-trial-end", "Funnel · Trial ending or ended notice to purchase", [
    step("offer_shown", "Saw the trial end notice", filter("placement", "trial_ending", "trial_ended")), buyStarted, bought],
  { breakdown: "placement", days: 14 }),
  trendChart("trend-trials", "Trials started per day, by surface", [step("trial_started", "Trial started")], { breakdown: "surface" }),
  trendChart("trend-trial-refusals", "Trial starts refused, by reason", [step("trial_start_failed", "Trial refused")], { breakdown: "reason" }),
  trendChart("trend-checkout", "What happened at checkout, per day", [buyStarted, bought, step("purchase_cancelled", "Cancelled"),
    step("purchase_failed", "Failed"), step("purchase_pending", "Waiting for confirmation")]),
  trendChart("trend-terms", "Plans people try to buy", [buyStarted], { breakdown: "term", display: "ActionsPie" }),
  trendChart("trend-restores", "Restore results", [step("restore_completed", "Restore finished")], { breakdown: "outcome" }),
  trendChart("trend-plans", "Active devices each week, by plan", [step("active", "Active device")],
    { breakdown: "plan", interval: "week", range: "-90d", display: "ActionsAreaGraph" }),
  chart("offer", "Offer funnel by placement and surface · consenting devices · 24h", `SELECT surface, placement, count() AS shown,
  countIf(taps > 0) AS tapped, countIf(taps > 0) / nullIf(count(), 0) AS tap_rate
FROM (
  SELECT surface, placement, device, countIf(event = 'offer_tapped' AND action != 'not_now'
    AND timestamp >= first_view AND timestamp < first_view + INTERVAL 24 HOUR) AS taps
  FROM (
    SELECT properties.surface AS surface, properties.placement AS placement, properties.$device_id AS device,
      properties.action AS action, event, timestamp,
      minIf(timestamp, event = 'offer_shown') OVER (PARTITION BY properties.$device_id, properties.surface, properties.placement) AS first_view
    FROM events WHERE event IN ('offer_shown','offer_tapped') AND ${placement} AND ${clientScope}
  ) WHERE first_view >= now() - INTERVAL 31 DAY AND first_view <= now() - INTERVAL 24 HOUR
  GROUP BY surface, placement, device
) GROUP BY surface, placement ORDER BY surface, placement`),
  chart("trial", "Trial funnel by surface · consenting devices · optional sign-in · 24h", `SELECT surface, count() AS offered,
  countIf(taps > 0) AS tapped, countIf(signins > 0) AS sign_in_opened, countIf(starts > 0) AS trial_started,
  countIf(refusals > 0) AS trial_start_failed, countIf(starts > 0) / nullIf(count(), 0) AS start_rate
FROM (
  SELECT surface, device, countIf(event = 'offer_tapped' AND action = 'start_trial') AS taps,
    countIf(event = 'sign_in_opened' AND purpose = 'trial') AS signins, countIf(event = 'trial_started') AS starts,
    countIf(event = 'trial_start_failed') AS refusals
  FROM (
    SELECT properties.surface AS surface, properties.$device_id AS device, event, timestamp,
      properties.purpose AS purpose, properties.action AS action,
      minIf(timestamp, event = 'offer_shown' AND properties.offer = 'trial')
        OVER (PARTITION BY properties.$device_id, properties.surface) AS first_view
    FROM events WHERE event IN ('offer_shown','offer_tapped','sign_in_opened','trial_started','trial_start_failed')
      AND ${clientScope}
  ) WHERE first_view >= now() - INTERVAL 31 DAY AND first_view <= now() - INTERVAL 24 HOUR
    AND timestamp >= first_view AND timestamp < first_view + INTERVAL 24 HOUR
  GROUP BY surface, device
) GROUP BY surface ORDER BY surface`),
  // The canonical purchase has no client device ID. Only already-consented
  // people can be matched, across surfaces, without exporting a person key.
  chart("trial-paid", "Trial to verified purchase · consenting people · full 30 days since start", `SELECT surface,
  count() AS mature_starts, countIf(paid > 0) AS converted,
  countIf(paid > 0) / nullIf(count(), 0) AS observed_conversion_rate
FROM (
  SELECT subject, surface, countIf(event = 'purchase_recorded' AND timestamp >= started_at AND timestamp < started_at + INTERVAL 30 DAY) AS paid
  FROM (
    SELECT person_id AS subject, event, timestamp,
      minIf(timestamp, event = 'trial_started') OVER (PARTITION BY person_id) AS started_at,
      argMinIf(properties.surface, timestamp, event = 'trial_started') OVER (PARTITION BY person_id) AS surface
    FROM events WHERE event IN ('trial_started','purchase_recorded') AND person_id IS NOT NULL
      AND timestamp >= now() - INTERVAL 90 DAY AND timestamp < now()
  ) WHERE started_at >= now() - INTERVAL 90 DAY AND started_at <= now() - INTERVAL 30 DAY
  GROUP BY subject, surface
) GROUP BY surface ORDER BY surface`),
  chart("actions", "Consent-based offer actions and trial refusals · devices · 31 days", `SELECT properties.surface AS surface, event,
  if(event = 'offer_tapped', properties.placement, '') AS placement,
  multiIf(event = 'offer_tapped', properties.action, event = 'restore_completed', properties.outcome, properties.reason) AS result,
  count(DISTINCT properties.$device_id) AS devices
FROM events WHERE event IN ('offer_tapped','trial_start_failed','restore_completed','manage_subscriptions_opened')
  AND ${clientScope} GROUP BY surface, event, placement, result ORDER BY surface, event, placement, result`),
  chart("checkout", "Checkout outcomes and restores · consenting devices · 31 days", `SELECT properties.surface AS surface,
  event, properties.purchase_origin AS channel, count(DISTINCT properties.$device_id) AS devices
FROM events WHERE event IN ('paywall_viewed','purchase_started','purchase_completed','purchase_cancelled',
  'purchase_pending','purchase_failed','checkout_returned','restore_started','restore_completed')
  AND ${clientScope} GROUP BY surface, event, channel ORDER BY surface, event, channel`),
  chart("terms", "Plan selections and verified purchases · consented events · 31 days", `SELECT properties.surface AS surface, event,
  multiIf(${paidTerm}, properties.term, event = 'purchase_recorded' AND properties.term IS NULL, 'lifetime', 'unknown') AS term,
  count(DISTINCT uuid) AS observations
FROM events WHERE event IN ('plan_selected','purchase_recorded') AND timestamp >= now() - INTERVAL 31 DAY
  AND timestamp < now() GROUP BY surface, event, term ORDER BY surface, event, term`),
  chart("exposures", "Experiment exposures by surface and variant · consenting devices · 31 days", `SELECT
  properties.surface AS surface, properties.experiment AS experiment, properties.variant AS variant,
  count(DISTINCT properties.$device_id) AS devices FROM events
WHERE event = 'experiment_exposed' AND ${clientScope}
  AND ((properties.experiment = 'E1' AND properties.variant IN ('control','holdout'))
    OR (properties.experiment = 'E2' AND properties.variant IN ('control','lifetime_first')))
GROUP BY surface, experiment, variant ORDER BY experiment, surface, variant`),
  chart("daily", "Lifecycle by channel · all production totals · closed UTC days", `SELECT argMax(properties.day, created_at) AS day,
  argMax(properties.channel, created_at) AS channel, ${latest(daily)}
${archive("still_lifecycle_daily")} ORDER BY day DESC, channel`),
  chart("cohort", "Trial starts · 30-day conversion when mature · late purchases separate · all production", `SELECT *,
  if(cohort_complete IN ('true', '1'), trials_converted / nullIf(trials_started, 0), NULL) AS conversion_rate
FROM (
  SELECT argMax(properties.start_day, created_at) AS start_day,
    lower(toString(argMax(properties.cohort_complete, created_at))) AS cohort_complete, ${latest(cohorts)}
  ${archive("still_trial_cohort")}
) ORDER BY start_day DESC`),
];

async function privateBoard(client) {
  const row = single(await list(client, "dashboards"), x => x.name === DASHBOARD.name || x.description === DASHBOARD.description);
  if (!row) return null;
  const board = await client("GET", `dashboards/${row.id}/`);
  requireState(board.id === row.id && board.description === DASHBOARD.description &&
    board.is_shared === false && !board.deleted && Array.isArray(board.tiles));
  return board;
}

const weekly = "## Still Pro weekly experiment summary";
function weeklyCard(board) {
  const tile = single(board.tiles, x => x.text?.body?.startsWith(weekly + "\n"));
  if (tile) requireState(objectId(tile.id) && objectId(tile.text.id) &&
    tile.text.body.startsWith(weekly + "\n\n") && tile.text.body.length > weekly.length + 2);
  return tile;
}

export async function readWeeklySummary(client) {
  const board = await privateBoard(client);
  requireState(board);
  return weeklyCard(board)?.text.body.slice(weekly.length + 2) ?? null;
}

export async function writeWeeklySummary(client, summary) {
  requireState(typeof summary === "string" && summary.length > 0 && summary.length <= 3800);
  const board = await privateBoard(client);
  requireState(board);
  const current = weeklyCard(board);
  const body = `${weekly}\n\n${summary}`;
  if (current?.text.body === body) return;
  const tile = current ? {id: current.id, text: {id: current.text.id, body}} : {text: {body}};
  await client("PATCH", `dashboards/${board.id}/`, { tiles: [tile] });
  const saved = await privateBoard(client);
  requireState(saved.id === board.id && weeklyCard(saved)?.text.body === body);
}

async function inspect(client, target) {
  requireState(["all","dashboards","E1","E2"].includes(target));
  const actions = [], baseline = [];
  for (const id of Object.keys(EXPERIMENTS)) {
    if (target !== id && target !== "all") continue;
    const state = await loadExperimentState(client, id);
    baseline.push(state);
    if (!state) actions.push({ label: `create ${id} flag and draft experiment`, type: "experiment", id, body: experimentSpec(id) });
  }
  let boardId;
  if (target === "dashboards" || target === "all") {
    const board = await privateBoard(client);
    boardId = board?.id;
    baseline.push({boardId, name: board?.name});
    if (!board || board.name !== DASHBOARD.name) actions.push({
      label: board ? "update dashboard" : "create dashboard", type: "dashboard", id: boardId, body: DASHBOARD,
    });
    const catalog = await list(client, "insights");
    for (const spec of INSIGHTS) {
      const row = single(catalog, x => x.name === spec.name || x.description === spec.description);
      if (!row) {
        actions.push({ label: `create ${spec.name}`, type: "insight", body: spec });
        continue;
      }
      const saved = await client("GET", `insights/${row.id}/`);
      requireState(board && saved.id === row.id && saved.description === spec.description &&
        isDeepStrictEqual(saved.dashboards, [boardId]) && !saved.deleted);
      baseline.push({ id: saved.id, name: saved.name, query: saved.query });
      if (saved.name !== spec.name || !matches(saved.query, spec.query)) {
        actions.push({ label: `update ${spec.name}`, type: "insight", id: saved.id, body: spec });
      }
    }
  }
  const digest = createHash("sha256").update(JSON.stringify({ API, target, baseline, actions })).digest("hex");
  return { digest, actions, boardId };
}

export async function planConfig(client, target) {
  const { digest, actions } = await inspect(client, target);
  return { digest, changes: actions.map(a => a.label) };
}

export async function applyConfig(client, target, digest) {
  requireState(typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest));
  const plan = await inspect(client, target);
  requireState(digest === plan.digest);
  let boardId = plan.boardId;
  for (const action of plan.actions) {
    if (action.type === "experiment") {
      requireState(await loadExperimentState(client, action.id) === null);
      const created = await client("POST", "experiments/", action.body);
      const state = await loadExperimentState(client, action.id);
      requireState(state?.status === "draft" && state.experimentId === created.id);
    } else if (action.type === "dashboard") {
      const saved = action.id ? await client("PATCH", `dashboards/${action.id}/`, action.body) :
        await client("POST", "dashboards/", action.body);
      boardId = saved.id;
      requireState(objectId(boardId) && (await privateBoard(client))?.id === boardId);
    } else {
      requireState(objectId(boardId) && (await privateBoard(client))?.id === boardId);
      if (action.id) await client("PATCH", `insights/${action.id}/`, action.body);
      else await client("POST", "insights/", { ...action.body, dashboards: [boardId] });
    }
  }
  requireState((await inspect(client, target)).actions.length === 0);
}

export async function main(argv, { client, out = console.log } = {}) {
  const [mode, target, digest] = argv;
  if (argv.length > 3 || !["plan", "apply"].includes(mode) || (mode === "plan" && digest)) return 2;
  try {
    client ??= postHogClient({key:process.env.POSTHOG_CONFIG_KEY});
    if (mode === "plan") {
      const result = await planConfig(client, target);
      out(`Configuration plan ${result.digest}`);
      for (const change of result.changes) out(change);
      if (!result.changes.length) out("Configuration already matches.");
    } else {
      await applyConfig(client, target, digest);
      out("Configuration verified.");
    }
    return 0;
  } catch {
    out("Configuration could not be verified. Inspect the private project and run a fresh plan.");
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
