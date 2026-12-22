#!/usr/bin/env node
// The purchase watch: after any release, price, catalog, secret or portal change, look for buyers
// who could not buy. Runs every 6 hours (.github/workflows/purchase-watch.yml) and on demand.
//
//   node scripts/release/purchase-watch.mjs run [--dry-run]
//
// It reads PostHog (project 624923, HogQL through POST /api/projects/624923/query/, a personal key
// with Query Read in POSTHOG_AGENT_KEY) for the last 72 hours, by surface and app_version, counting
// devices (properties.$device_id, as docs/release/posthog-analytics.md says):
//
//   not-allowed     any purchase_failed with reason not_allowed (the sales list refused a version,
//                   as 3.0.1 was refused in December 2026). Any one device alarms.
//   failure-rate    purchase_failed per purchase_started against the same surface's prior 14 days.
//   no-outcome      purchase_started (older than 2 hours) with no completed, cancelled, failed,
//                   pending or checkout_returned event: a purchase that hung or lost its result.
//
// When any check alarms it opens, or updates, the one open issue titled "Purchase watch alert" and
// the run fails; when every check is clear it closes that issue. The repository, its issues and its workflow logs are
// public, so the issue and the log say only which check alarmed on which surface and version, and
// link the run. No count, ratio, device, person or event value is ever printed or written.
// --dry-run reads PostHog and prints the decision without touching any issue.

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const POSTHOG_HOST = "https://us.posthog.com";
export const PROJECT_ID = 624923;
export const ISSUE_TITLE = "Purchase watch alert";
export const WINDOW_HOURS = 72;
export const BASELINE_DAYS = 14;
export const GRACE_HOURS = 2;
/** Alarm thresholds. Public on purpose: they are rules, not business figures. */
export const THRESHOLDS = Object.freeze({
  // failure-rate: judged only with at least this many starting and failing devices.
  minStarted: 5,
  minFailed: 2,
  // Alarm when the rate is at least twice the baseline and at least 25 points above it,
  // or, with no baseline yet, when half of the starting devices fail.
  factor: 2,
  rise: 0.25,
  noBaseline: 0.5,
  // no-outcome: at least three devices and at least half of the devices that started.
  stuckDevices: 3,
  stuckShare: 0.5,
});
/** The closed analytics surface list (packages/core/src/analytics/events.ts ANALYTICS_SURFACES). */
export const SURFACES = Object.freeze(["chrome", "firefox", "firefox-android", "safari-ios", "safari-macos", "app-ios", "app-macos"]);
const VERSION = /^\d{1,4}(?:\.\d{1,4}){0,3}$/;
const TERMINAL = ["purchase_completed", "purchase_cancelled", "purchase_failed", "purchase_pending", "checkout_returned"];

// ── Queries (HogQL). Results are positional, in SELECT order. ─────────────────────────────────────

export const QUERIES = Object.freeze({
  failedByReason: `SELECT properties.surface AS surface, properties.app_version AS app_version, properties.reason AS reason,
  count(DISTINCT properties.$device_id) AS devices
FROM events
WHERE event = 'purchase_failed' AND timestamp >= now() - INTERVAL ${WINDOW_HOURS} HOUR
GROUP BY surface, app_version, reason
ORDER BY surface, app_version, reason
LIMIT 1000`,
  recentRates: `SELECT properties.surface AS surface, properties.app_version AS app_version,
  count(DISTINCT if(event = 'purchase_started', properties.$device_id, NULL)) AS started,
  count(DISTINCT if(event = 'purchase_failed', properties.$device_id, NULL)) AS failed
FROM events
WHERE event IN ('purchase_started', 'purchase_failed') AND timestamp >= now() - INTERVAL ${WINDOW_HOURS} HOUR
GROUP BY surface, app_version
ORDER BY surface, app_version
LIMIT 1000`,
  baselineRates: `SELECT properties.surface AS surface,
  count(DISTINCT if(event = 'purchase_started', properties.$device_id, NULL)) AS started,
  count(DISTINCT if(event = 'purchase_failed', properties.$device_id, NULL)) AS failed
FROM events
WHERE event IN ('purchase_started', 'purchase_failed')
  AND timestamp >= now() - INTERVAL ${BASELINE_DAYS * 24 + WINDOW_HOURS} HOUR
  AND timestamp < now() - INTERVAL ${WINDOW_HOURS} HOUR
GROUP BY surface
ORDER BY surface
LIMIT 100`,
  noOutcome: `SELECT surface, app_version, countIf(terminal = 0) AS stuck, count() AS started
FROM (
  SELECT properties.$device_id AS device, properties.surface AS surface, properties.app_version AS app_version,
    max(event != 'purchase_started') AS terminal
  FROM events
  WHERE event IN ('purchase_started', ${TERMINAL.map((e) => `'${e}'`).join(", ")})
    AND timestamp >= now() - INTERVAL ${WINDOW_HOURS} HOUR
  GROUP BY device, surface, app_version
  HAVING countIf(event = 'purchase_started' AND timestamp <= now() - INTERVAL ${GRACE_HOURS} HOUR) > 0
)
GROUP BY surface, app_version
ORDER BY surface, app_version
LIMIT 1000`,
});

export class WatchError extends Error {}

/** https://posthog.com/docs/api/queries: POST /api/projects/:id/query/ with a HogQLQuery. */
export async function runQuery(name, { key, fetcher = fetch }) {
  let reply;
  try {
    reply = await fetcher(`${POSTHOG_HOST}/api/projects/${PROJECT_ID}/query/`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query: { kind: "HogQLQuery", query: QUERIES[name] }, name: `purchase-watch ${name}` }),
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw new WatchError(`${name}: PostHog could not be reached`);
  }
  if (!reply.ok) throw new WatchError(`${name}: PostHog answered HTTP ${reply.status}`);
  let body;
  try {
    body = await reply.json();
  } catch {
    throw new WatchError(`${name}: PostHog's answer was not JSON`);
  }
  if (!Array.isArray(body?.results)) throw new WatchError(`${name}: PostHog's answer had no results`);
  return body.results;
}

// ── Decisions (pure) ───────────────────────────────────────────────────────────────────────────

/** A printable label for an event's surface and version; anything outside the closed set is masked. */
export function label(surface, version) {
  const s = SURFACES.includes(surface) ? surface : "unrecognised surface";
  const v = typeof version === "string" && VERSION.test(version) ? version : "unrecognised version";
  return `${s} ${v}`;
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

export function notAllowedAlarms(rows) {
  return rows.filter(([, , reason, devices]) => reason === "not_allowed" && num(devices) > 0).map(([surface, version]) => label(surface, version));
}

export function failureRateAlarms(recent, baseline, t = THRESHOLDS) {
  const base = new Map(baseline.map(([surface, started, failed]) => [surface, num(started) >= t.minStarted ? num(failed) / num(started) : null]));
  const alarms = [];
  for (const [surface, version, started, failed] of recent) {
    if (num(started) < t.minStarted || num(failed) < t.minFailed) continue;
    const rate = num(failed) / num(started);
    const b = base.get(surface) ?? null;
    if (b === null ? rate >= t.noBaseline : rate >= b * t.factor && rate - b >= t.rise) alarms.push(label(surface, version));
  }
  return alarms;
}

export function noOutcomeAlarms(rows, t = THRESHOLDS) {
  return rows
    .filter(([, , stuck, started]) => num(stuck) >= t.stuckDevices && num(started) > 0 && num(stuck) / num(started) >= t.stuckShare)
    .map(([surface, version]) => label(surface, version));
}

export const CHECKS = Object.freeze({
  "not-allowed": "purchases refused as not_allowed (a version the sales list does not admit)",
  "failure-rate": "purchase failures well above the same surface's previous 14 days",
  "no-outcome": "purchases started with no outcome at all (hung or lost)",
});

/** Read PostHog and decide. Returns { checks: { name: [labels] }, alarm: boolean }. */
export async function evaluate({ key, fetcher }) {
  const [failed, recent, baseline, stuck] = await Promise.all(["failedByReason", "recentRates", "baselineRates", "noOutcome"].map((q) => runQuery(q, { key, fetcher })));
  const checks = {
    "not-allowed": [...new Set(notAllowedAlarms(failed))],
    "failure-rate": [...new Set(failureRateAlarms(recent, baseline))],
    "no-outcome": [...new Set(noOutcomeAlarms(stuck))],
  };
  return { checks, alarm: Object.values(checks).some((l) => l.length) };
}

export function issueBody(checks, runUrl, now = new Date(), repoUrl = undefined) {
  const lines = [
    "The purchase watch found an alarm in the last 72 hours. This repository is public, so counts are never written here or in the run log; read them in PostHog with the queries in `scripts/release/purchase-watch.mjs`.",
    "",
  ];
  for (const [name, labels] of Object.entries(checks)) if (labels.length) lines.push(`- **${name}**: ${CHECKS[name]}. Surfaces and versions: ${labels.join(", ")}.`);
  lines.push("", repoUrl
      ? `What each alarm means and what to do: [purchase watch](${repoUrl}/blob/main/docs/release/purchase-gate.md#purchase-watch).`
      : "What each alarm means and what to do: docs/release/purchase-gate.md, section Purchase watch.", "", `Run: ${runUrl}`, `Checked: ${now.toISOString()}`, "", "This issue closes itself when every check is clear.");
  return lines.join("\n");
}

// ── GitHub issue (gh CLI with the run token) ───────────────────────────────────────────────────

export function ghRunner(env = process.env) {
  return (args) => execFileSync("gh", args, { encoding: "utf8", env: { PATH: env.PATH, HOME: env.HOME, GH_TOKEN: env.GH_TOKEN ?? env.GITHUB_TOKEN ?? "", GH_REPO: env.GH_REPO ?? env.GITHUB_REPOSITORY ?? "" } });
}

export function openIssue(gh) {
  const list = JSON.parse(gh(["issue", "list", "--state", "open", "--search", `"${ISSUE_TITLE}" in:title`, "--json", "number,title,body", "--limit", "50"]) || "[]");
  return list.find((issue) => issue.title === ISSUE_TITLE) ?? null;
}

/** Open, update or close the one alert issue. Returns what was done. */
export function syncIssue({ gh, alarm, body, runUrl }) {
  const existing = openIssue(gh);
  if (alarm) {
    if (!existing) {
      gh(["issue", "create", "--title", ISSUE_TITLE, "--body", body]);
      return "opened";
    }
    const strip = (text) => String(text ?? "").replace(/\nRun: .*\nChecked: .*\n/, "\n");
    const changed = strip(existing.body) !== strip(body);
    gh(["issue", "edit", String(existing.number), "--body", body]);
    if (changed) gh(["issue", "comment", String(existing.number), "--body", `The alarm changed. ${runUrl}`]);
    return changed ? "updated (alarm changed)" : "updated";
  }
  if (existing) {
    gh(["issue", "close", String(existing.number), "--comment", `Every purchase watch check is clear. ${runUrl}`]);
    return "closed";
  }
  return "none";
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const env = deps.env ?? process.env;
  const out = deps.out ?? process.stdout;
  const [command, ...rest] = argv;
  if (command !== "run" || rest.some((a) => a !== "--dry-run")) {
    out.write("usage: purchase-watch.mjs run [--dry-run]\n");
    return 2;
  }
  const dryRun = rest.includes("--dry-run");
  const key = String(env.POSTHOG_AGENT_KEY ?? "").trim();
  if (!key) {
    out.write("::warning::purchase-watch skipped: POSTHOG_AGENT_KEY is not set in the posthog-config environment\n");
    return 0;
  }
  const repoUrl = env.GITHUB_REPOSITORY ? `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${env.GITHUB_REPOSITORY}` : undefined;
  const runUrl = env.GITHUB_RUN_ID && repoUrl ? `${repoUrl}/actions/runs/${env.GITHUB_RUN_ID}` : "(local run)";
  let decision;
  try {
    decision = await evaluate({ key, fetcher: deps.fetch ?? fetch });
  } catch (error) {
    if (!(error instanceof WatchError)) throw error;
    out.write(`purchase-watch: could not read PostHog (${error.message}); the alert issue was not changed\n`);
    return 1;
  }
  for (const [name, labels] of Object.entries(decision.checks)) out.write(`purchase-watch: ${name}: ${labels.length ? `alarm (${labels.join(", ")})` : "clear"}\n`);
  if (dryRun) {
    out.write(`purchase-watch: ${decision.alarm ? "alarm" : "clear"} (dry run; no issue changed)\n`);
    return 0;
  }
  const action = syncIssue({ gh: deps.gh ?? ghRunner(env), alarm: decision.alarm, body: issueBody(decision.checks, runUrl, deps.now?.() ?? new Date(), repoUrl), runUrl });
  out.write(`purchase-watch: ${decision.alarm ? "alarm" : "clear"}; alert issue ${action}\n`);
  // An alarm also fails the run, so an agent reading run status sees it without opening the issue.
  return decision.alarm ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    process.stdout.write(`purchase-watch: ${error.message}\n`);
    process.exitCode = 1;
  }
}
