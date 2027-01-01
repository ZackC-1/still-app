import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  EXPERIMENTS, DASHBOARD, INSIGHTS, loadExperimentState, postHogClient, planConfig, applyConfig, writeWeeklySummary, readWeeklySummary, main,
} from "./posthog-config.mjs";

function project() {
  const items = { experiments: [], feature_flags: [], dashboards: [], insights: [] };
  const writes = [];
  let serial = 1;
  async function client(method, path, body) {
    const [resource, id] = path.split("?")[0].split("/");
    const list = items[resource];
    const obj = list?.find(item => item.id === Number(id));
    if (method === "GET") return structuredClone(id ? obj : { results: list, next: null });
    writes.push({ method, path, body });
    if (method === "POST") {
      const created = { id: serial++, ...structuredClone(body) };
      if (resource === "experiments") {
        const flag = { ...created.feature_flag, id: serial++, key: body.feature_flag_key, active: false };
        flag.filters.groups[0].properties = [];
        items.feature_flags.push(flag);
        created.feature_flag = { id: flag.id, key: flag.key };
      }
      if (resource === "dashboards") Object.assign(created, { tiles: [], is_shared: false });
      list.push(created);
      return structuredClone(created);
    }
    assert.equal(method, "PATCH");
    if (body.tiles) {
      const tile = body.tiles[0];
      if (!tile.id) obj.tiles.push({ id: serial++, text: { id: serial++, ...tile.text } });
      else Object.assign(obj.tiles.find(t => t.id === tile.id).text, tile.text);
    } else Object.assign(obj, body);
    return structuredClone(obj);
  }
  async function configure(target) {
    const p = await planConfig(client, target);
    await applyConfig(client, target, p.digest);
  }
  return { items, writes, client, configure };
}

test("E2 plans one draft with one bound flag, and changes nothing else on apply or retry", async () => {
  const { client, items, writes, configure } = project();
  const p = await planConfig(client, "E2");
  assert.deepEqual(p.changes, ["create E2 flag and draft experiment"]);
  assert.match(p.digest, /^[a-f0-9]{64}$/);
  assert.equal(writes.length, 0);
  await assert.rejects(applyConfig(client, "E1", p.digest));
  assert.equal(writes.length, 0);
  await applyConfig(client, "E2", p.digest);
  await configure("E2");
  assert.deepEqual(writes.map(w => w.path), ["experiments/"]);
  assert.equal(items.feature_flags[0].key, "still-pro-paywall-emphasis");
  assert.deepEqual(items.feature_flags[0].filters.multivariate.variants.map(v => v.rollout_percentage), [50,50]);
  assert.equal(items.experiments[0].start_date, null);
  assert.equal(items.experiments[0].metrics[0].conversion_window, 30);
  assert.match(JSON.stringify(items.experiments[0].metrics), /trial_started.*purchase_started/);
  assert.match(JSON.stringify(items.experiments[0].metrics_secondary), /purchase_recorded.*lifetime/);
  assert.equal((await loadExperimentState(client, "E2")).status, "draft");
  await assert.rejects(loadExperimentState(client, "E3"));
});

test("bound E1 permits only the approved initial allocation or a shipped variant after the end", async () => {
  const { client, items, configure } = project();
  await configure("E1");
  const exp = items.experiments[0], flag = items.feature_flags[0];
  assert.equal(flag.key, "still-pro-setup-offer");
  assert.deepEqual(EXPERIMENTS.E1.variants.map(v => v.rollout_percentage), [80,20]);
  assert.equal(exp.only_count_matured_users, true);
  assert.equal(exp.stats_config.frequentist.alpha, 0.05);
  assert.equal(exp.metrics[0].conversion_window, 7);
  assert.equal(exp.metrics_secondary[0].retention_window_start, 7);
  assert.match(JSON.stringify(exp.exposure_criteria), /experiment_exposed.*E1/);
  flag.active = true;
  await assert.rejects(loadExperimentState(client, "E1"));
  exp.start_date = "2026-12-10T00:00:00Z";
  assert.equal((await loadExperimentState(client, "E1")).status, "running");
  flag.filters.multivariate.variants[0].rollout_percentage = 100;
  flag.filters.multivariate.variants[1].rollout_percentage = 0;
  await assert.rejects(loadExperimentState(client, "E1"));
  exp.end_date = "2026-12-21T00:00:00Z";
  assert.equal((await loadExperimentState(client, "E1")).status, "ended");
  flag.filters.multivariate.variants[1].key = "unknown";
  await assert.rejects(loadExperimentState(client, "E1"));
});

test("no adoption of another flag, experiment, provider drift or permissive first read", async () => {
  for (const corrupt of [
    x => x.experiments.splice(0),
    x => x.feature_flags.splice(0),
    x => x.feature_flags.push(x.feature_flags[0]),
    x => x.experiments[0].description = "foreign",
    x => x.experiments[0].feature_flag.id++,
    x => x.feature_flags[0].filters.groups[0].rollout_percentage = 25,
    x => x.experiments[0].metrics[0].conversion_window++,
    x => x.experiments[0].exposure_criteria.exposure_config.event = "$pageview",
    x => x.experiments[0].end_date = "2026-01-01T00:00:00Z",
  ]) {
    const { items, configure, writes } = project();
    await configure("E1");
    corrupt(items);
    await assert.rejects(configure("E1"));
    assert.equal(writes.length, 1);
  }
});

test("private dashboard updates only its own drifted chart, refuses foreign or externally shared destinations", async () => {
  const { configure, writes, items, client } = project();
  await configure("dashboards");
  assert.equal(items.dashboards.length, 1);
  assert.equal(items.insights.length, INSIGHTS.length);
  assert.equal(items.experiments.length, 0);
  const board = items.dashboards[0];
  assert.equal(board.name, DASHBOARD.name);
  assert.equal(await readWeeklySummary(client), null);
  await writeWeeklySummary(client, "Weekly test");
  assert.equal(await readWeeklySummary(client), "Weekly test");
  await writeWeeklySummary(client, "Next week");
  assert.equal(board.tiles.length, 1);
  assert.match(board.tiles[0].text.body, /Next week/);
  assert.equal(await readWeeklySummary(client), "Next week");
  board.tiles.push(structuredClone(board.tiles[0]));
  await assert.rejects(readWeeklySummary(client));
  board.tiles.pop();
  writes.length = 0;
  await configure("dashboards");
  assert.equal(writes.length, 0);
  items.insights[0].query = {};
  await configure("dashboards");
  assert.deepEqual(writes.map(w => w.method), ["PATCH"]);
  items.insights[0].dashboards.push(999);
  await assert.rejects(configure("dashboards"));
  items.insights[0].dashboards.pop();
  board.is_shared = true;
  await assert.rejects(writeWeeklySummary(client, "private"));
  await assert.rejects(readWeeklySummary(client));
  await assert.rejects(configure("dashboards"));
  assert.equal(writes.length, 1);
});

test("aggregate charts select one latest revision per UUID, protect incomplete cohorts and empty denominators", () => {
  const charts = INSIGHTS.map(i => i.query.source.query).filter(Boolean);
  const grouped = charts.filter(q => q.includes("still-lifecycle-aggregate") && q.includes("argMax("));
  assert.equal(grouped.length, 2);
  for (const q of grouped) {
    assert.match(q, /GROUP BY uuid/);
    assert.match(q, /created_at/);
    assert.doesNotMatch(q, /\$device_id|person_id/);
  }
  const cohort = grouped.find(q => q.includes("still_trial_cohort"));
  assert.match(cohort, /cohort_complete.*nullIf\(trials_started, 0\)/s);
  assert.match(cohort, /trials_converted_late/);
  const consented = charts.filter(q => !grouped.includes(q)).join("\n");
  assert.doesNotMatch(consented, /still_trial_cohort|still_lifecycle_daily/);
  for (const token of ["offer_shown","offer_tapped","placement","surface","trial_start_failed","trial_started","sign_in_opened",
    "plan_selected","purchase_recorded","purchase_cancelled","restore_completed","manage_subscriptions_opened","monthly","yearly","lifetime"]) {
    assert.ok(consented.includes(token), token);
  }
});

test("visual charts count devices, and every step can be reported by a client", async () => {
  const visuals = INSIGHTS.filter(i => i.query.kind === "InsightVizNode").map(i => i.query.source);
  const funnels = visuals.filter(q => q.kind === "FunnelsQuery");
  assert.ok(funnels.length >= 9);
  for (const q of funnels) {
    // Signing in changes the person, so a person funnel would lose everyone at that step.
    assert.equal(q.funnelsFilter.funnelAggregateByHogQL, "properties.$device_id");
    assert.ok(q.series.length >= 2);
  }
  for (const q of visuals.filter(q => q.kind === "TrendsQuery"))
    assert.ok(q.series.every(s => s.math_hogql === "count(DISTINCT properties.$device_id)"));
  const schema = await readFile(new URL("../../packages/core/src/analytics/events.ts", import.meta.url), "utf8");
  for (const s of visuals.flatMap(q => q.series)) assert.ok(schema.includes(`    ${s.event}: {`) || schema.includes(`  ${s.event}: {`), s.event);
});

test("the API client accepts only pinned project routes, rejects redirects and never prints private errors", async () => {
  const urls = [];
  const client = postHogClient({ key: "phx_synthetic", fetcher: async (url, init) => {
    assert.equal(init.redirect, "error");
    urls.push(url);
    return Response.json({ private: "sensitive" }, {status: 403});
  }});
  for (const route of ["../", "https://foreign.invalid/", "experiments/12/?key=bad", "users/", "dashboards/0/"]) {
    await assert.rejects(client("GET", route));
  }
  assert.equal(urls.length, 0);
  await assert.rejects(client("GET","experiments/1/"), error => !String(error).includes("sensitive"));
  assert.deepEqual(urls, ["https://us.posthog.com/api/projects/624923/experiments/1/"]);
  let text = "";
  assert.equal(await main(["plan","E1"], { client: async () => { throw Error("sensitive"); }, out: s => text += s }), 1);
  assert.doesNotMatch(text, /sensitive/);
});

test("configuration workflow keeps write access behind a protected, explicit plan digest", async () => {
  const yml = await readFile(new URL("../../.github/workflows/posthog-config.yml",import.meta.url),"utf8");
  assert.match(yml, /workflow_dispatch:/);
  assert.doesNotMatch(yml, /pull_request|schedule:|permissions: write|contents: write|continue-on-error/);
  assert.match(yml, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(yml, /default: plan/);
  assert.match(yml, /environment: posthog-config/);
  assert.match(yml, /protection --environment posthog-config[\s\S]+secrets\.POSTHOG_CONFIG_KEY/);
  assert.match(yml, /posthog-config\.mjs "\$MODE" "\$TARGET" "\$PLAN_DIGEST"/);
  assert.equal((yml.match(/secrets\./g) ?? []).length, 1);
});

test("the trial-to-paid comparison is ordered and mature, with no account or device outputs", () => {
  const sql = INSIGHTS.find(i => i.description.endsWith("/trial-paid")).query.source.query;
  assert.match(sql, /event = 'trial_started'/);
  assert.match(sql, /event = 'purchase_recorded'/);
  assert.match(sql, /timestamp >= started_at AND timestamp < started_at \+ INTERVAL 30 DAY/);
  assert.match(sql, /started_at <= now\(\) - INTERVAL 30 DAY/);
  assert.match(sql, /nullIf\(count\(\), 0\)/);
  assert.doesNotMatch(sql.split("FROM")[0], /person_id|device_id|distinct_id/);
  assert.doesNotMatch(sql, /still_lifecycle|still_trial_cohort/);
});

test("stale plans and missing provider acknowledgments never silently succeed", async () => {
  const {client, configure, items, writes} = project();
  await configure("dashboards");
  items.insights[0].query = {};
  const p = await planConfig(client, "dashboards");
  items.insights[0].query = { kind: "foreign" };
  writes.length = 0;
  await assert.rejects(applyConfig(client, "dashboards", p.digest));
  assert.equal(writes.length, 0);
  const falseSuccess = async (method, path, body) =>
    method === "POST" ? { id: 1 } : client(method, path, body);
  const draft = await planConfig(client, "E1");
  await assert.rejects(applyConfig(falseSuccess, "E1", draft.digest));
});

test("read-only state cannot accept extra targeting, split changes or scheduled overrides", async () => {
  for (const change of [
    (exp, flag) => flag.filters.groups[0].properties.push({ key: "country" }),
    (exp, flag) => flag.filters.multivariate.variants[0].rollout_percentage = 99,
    (exp, flag) => flag.filters.payloads = { control: "different" },
    (exp, flag) => flag.filters.super_groups = [{ properties: [] }],
    exp => exp.scheduling_config = { start_date: "2026-12-01" },
    exp => exp.exposure_criteria.activation_config = { event: "active" },
    exp => exp.feature_flag_rule_id = "other",
  ]) {
    const { configure, client, items } = project();
    await configure("E2");
    change(items.experiments[0], items.feature_flags[0]);
    await assert.rejects(loadExperimentState(client, "E2"));
  }
});
