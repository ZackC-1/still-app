import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runManager, syncStatus, main } from "./experiment-manager.mjs";
import { planConfig, applyConfig, DASHBOARD } from "./posthog-config.mjs";

const day = 86_400_000;
const start = Date.parse("2026-03-01T12:00:00.000Z");
const date = days => new Date(start + days * day);
const env = {
  GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "schedule", GITHUB_REF: "refs/heads/main",
  GITHUB_REPOSITORY: "ZackC-1/still-app", STILL_PRO_EXPERIMENT_RELEASE_SHA: "a".repeat(40),
};
const grant = (variant, action = "ship") => (_client, { id }) => ({
  id, variant, action, summary: `Private report for ${id} with sample 987654`,
});
const wait = grant(null, "wait");

async function project() {
  const board = { id: 3, is_shared: false, tiles: [], ...DASHBOARD };
  const experiments = [], flags = [], writes = [];
  const inventory = { experiments, feature_flags: flags, dashboards: [board] };
  const f = { board, experiments, flags, writes, today: 0 };
  async function client(method, path, body) {
    const [resource, id, action] = path.split("?")[0].split("/");
    const items = inventory[resource];
    const item = items?.find(row => row.id === Number(id));
    if (method === "GET") return structuredClone(id ? item : { results: items, next: null });
    if (path === "experiments/") {
      const spec = structuredClone(body);
      const flag = { id: 30 + flags.length, key: spec.feature_flag_key, active: false, ...spec.feature_flag };
      flag.filters.groups[0].properties = [];
      const exp = { id: 10 + experiments.length, ...spec, feature_flag: { id: flag.id, key: flag.key } };
      flags.push(flag);
      experiments.push(exp);
      return structuredClone(exp);
    }
    writes.push({ method, path, body });
    if (path === "dashboards/3/") {
      assert.equal(method, "PATCH");
      assert.deepEqual(Object.keys(body), ["tiles"]);
      assert.equal(body.tiles.length, 1);
      const tile = body.tiles[0];
      if (board.tiles.length) assert.deepEqual([tile.id, tile.text.id], [83, 93]);
      board.tiles = [{ id: 83, text: { id: 93, body: tile.text.body } }];
    } else {
      assert.equal(method, "POST");
      assert.equal(resource, "experiments");
      const flag = flags.find(x => x.id === item.feature_flag.id);
      if (action === "launch") {
        assert.equal(item.start_date, null);
        assert.deepEqual(body, {});
        item.start_date = date(f.today).toISOString();
        flag.active = true;
      } else {
        assert.equal(action, "ship_variant");
        assert.deepEqual(Object.keys(body), ["variant_key"]);
        assert.equal(item.end_date, null);
        assert.ok(item.start_date);
        item.end_date = date(f.today).toISOString();
        for (const v of flag.filters.multivariate.variants) v.rollout_percentage = v.key === body.variant_key ? 100 : 0;
      }
    }
    f.afterWrite?.(path);
    return structuredClone(item);
  }
  for (const id of ["E1", "E2"]) await applyConfig(client, id, (await planConfig(client, id)).digest);
  f.client = client;
  f.actions = () => writes.filter(w => w.method === "POST").map(w => [w.path, w.body]);
  f.apply = (days = 0, report = () => assert.fail("Unexpected data read")) => {
    f.today = days;
    return runManager(client, { apply: true, now: date(days), report });
  };
  return f;
}

test("default plan has no side effects and apply requires the release gate", async () => {
  const f = await project();
  const output = [];
  const run = (args, context) => main(args, { client: f.client, env: context, out: s => output.push(s) });
  assert.equal(await run([], {}), 0);
  assert.match(output[0], /Start the setup offer/);
  for (const bad of [{ STILL_PRO_EXPERIMENT_RELEASE_SHA: "" }, { GITHUB_REF: "refs/heads/topic" },
    { GITHUB_REPOSITORY: "another/repo" }, { GITHUB_EVENT_NAME: "pull_request" }, { GITHUB_ACTIONS: "false" }]) {
    assert.equal(await run(["apply"], { ...env, ...bad }), 1);
  }
  assert.equal(await run(["apply", "E2"], env), 2);
  assert.deepEqual(f.writes, []);
  assert.equal(await run(["apply"], env), 0);
  assert.equal(output.at(-1), "setup");
  assert.deepEqual(f.actions(), [["experiments/10/launch/", {}]]);
});

test("a waiting report stays private and a repeated run does not rewrite its card", async () => {
  const f = await project();
  await f.apply();
  const viewed = await runManager(f.client, { now: date(14), report: wait });
  assert.match(viewed.plan, /No winner yet/);
  assert.doesNotMatch(JSON.stringify(viewed), /987654|Private/);
  assert.equal(f.writes.length, 2);
  await f.apply(14, wait);
  await f.apply(14, wait);
  assert.match(f.board.tiles[0].text.body, /987654/);
  assert.equal(f.writes.length, 3);
  assert.deepEqual(f.actions(), [["experiments/10/launch/", {}]]);
});

test("a verified setup winner starts paywall once, then both completed experiments stay untouched", async () => {
  const f = await project();
  await f.apply();
  assert.equal((await f.apply(21, grant("holdout"))).status, "paywall");
  assert.equal((await f.apply(42, grant("lifetime_first"))).status, "complete");
  assert.deepEqual(f.actions(), [
    ["experiments/10/launch/", {}], ["experiments/10/ship_variant/", { variant_key: "holdout" }],
    ["experiments/11/launch/", {}], ["experiments/11/ship_variant/", { variant_key: "lifetime_first" }],
  ]);
  const count = f.writes.length;
  assert.equal((await f.apply(49)).status, "complete");
  assert.equal(f.writes.length, count);
});

test("timeout retains control and cannot be forced early or diverted to the challenger", async () => {
  const f = await project();
  await f.apply();
  const fallback = grant("control", "keep-control");
  await assert.rejects(f.apply(55, fallback));
  await assert.rejects(f.apply(56, grant("holdout", "keep-control")));
  await assert.rejects(f.apply(56, wait));
  assert.equal(f.actions().length, 1);
  await f.apply(56, fallback);
  assert.deepEqual(f.actions().slice(1), [
    ["experiments/10/ship_variant/", { variant_key: "control" }], ["experiments/11/launch/", {}],
  ]);
  await f.apply(112, fallback);
  assert.deepEqual(f.actions().at(-1), ["experiments/11/ship_variant/", { variant_key: "control" }]);
});

test("foreign flags, conflicting states and public dashboards stop all changes", async () => {
  for (const mutate of [
    f => f.flags[1].key = "another-flag",
    f => f.experiments[0].description = "another-owner",
    f => f.experiments[1].feature_flag.id = f.flags[0].id,
    f => f.flags[0].filters.groups[0].properties.push({key: "unreviewed"}),
    f => f.flags.pop(),
    f => f.board.is_shared = true,
    f => { f.experiments[1].start_date = date(0).toISOString(); f.flags[1].active = true; },
  ]) {
    const f = await project();
    mutate(f);
    await assert.rejects(f.apply());
    assert.deepEqual(f.writes, []);
  }
});

test("report errors, mismatched ids and unapproved variants never change either flag", async () => {
  const f = await project();
  await f.apply();
  for (const report of [() => { throw Error("data unavailable"); }, grant("lifetime_first"),
    () => ({ id: "E2", variant: "control", action: "ship", summary: "wrong report" }), grant(null, "unexpected")]) {
    await assert.rejects(f.apply(35, report));
  }
  assert.equal(f.writes.length, 2);
});

test("a changed binding during reporting or an incorrect shipment readback prevents the next launch", async () => {
  const f = await project();
  await f.apply();
  f.afterWrite = path => {
    if (path.startsWith("dashboards/")) f.experiments[0].id = 80;
  };
  await assert.rejects(f.apply(28, grant("holdout")));
  assert.equal(f.actions().length, 1);
  const g = await project();
  await g.apply();
  g.afterWrite = path => {
    if (path.endsWith("/ship_variant/")) {
      const variants = g.flags[0].filters.multivariate.variants;
      variants[0].rollout_percentage = 100;
      variants[1].rollout_percentage = 0;
    }
  };
  await assert.rejects(g.apply(28, grant("holdout")));
  assert.equal(g.actions().length, 2);
  assert.equal(g.experiments[1].start_date, null);
  g.afterWrite = null;
  await assert.rejects(g.apply(29));
  assert.equal(g.actions().length, 2);
});

test("a lost shipment or launch response resumes from the confirmed provider state without repeating a write", async () => {
  for (const path of ["experiments/10/ship_variant/", "experiments/11/launch/"]) {
    const f = await project();
    await f.apply();
    f.afterWrite = written => { if (written === path) throw Error("lost response"); };
    await assert.rejects(f.apply(21, grant("holdout")));
    f.afterWrite = null;
    assert.equal((await f.apply(22, wait)).status, "paywall");
    assert.equal(f.actions().length, 3);
    assert.match(f.actions()[2][0], /11\/launch/);
  }
});

test("only the bot's single marked issue gets a fixed public line and closure", () => {
  const issues = [], writes = [];
  function gh(args) {
    if (args.includes("--paginate")) return [issues];
    writes.push(args);
    const field = k => args.find(arg => arg.startsWith(k + "="))?.slice(k.length + 1);
    if (args.includes("POST")) {
      issues.push({ number: 73, title: field("title"), body: field("body"), state: "open",
        user: { login: "github-actions[bot]", type: "Bot" } });
    } else {
      assert.equal(args[0], "repos/ZackC-1/still-app/issues/73");
      Object.assign(issues[0], { body: field("body") ?? issues[0].body, state: field("state") });
    }
    return structuredClone(issues[0]);
  }
  assert.throws(() => syncStatus("private sample 987654", gh));
  syncStatus("setup", gh);
  issues.push({ ...issues[0], user: { login: "someone", type: "User" }, number: 74 });
  syncStatus("setup", gh);
  syncStatus("paywall", gh);
  syncStatus("complete", gh);
  syncStatus("complete", gh);
  assert.equal(writes.length, 3);
  assert.equal(issues[0].state, "closed");
  assert.equal(issues[1].state, "open");
  for (const change of writes) assert.doesNotMatch(change.find(arg => arg.startsWith("body=")), /\d|sample|holdout|lifetime_first/);
  issues.push({ ...issues[0], number: 75 });
  assert.throws(() => syncStatus("setup", gh));
  assert.equal(writes.length, 3);
});

test("provider exceptions never reach public output", async () => {
  const output = [];
  const code = await main(["apply"], { env, client: () => { throw Error("sensitive 987654"); }, out: s => output.push(s) });
  assert.equal(code, 1);
  assert.doesNotMatch(output.join(" "), /sensitive|987654/);
});

test("weekly workflow defaults to plan, serializes configuration, isolates secrets and checks release ancestry", async () => {
  const workflow = await readFile(new URL("../../.github/workflows/experiment-manager.yml", import.meta.url), "utf8");
  assert.match(workflow, /cron: "17 16 \* \* 1"/);
  assert.match(workflow, /default: plan/);
  assert.match(workflow, /group: posthog-configuration/);
  assert.match(workflow, /environment: posthog-config/);
  assert.match(workflow, /github.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /vars.STILL_PRO_EXPERIMENT_RELEASE_SHA != ''/);
  assert.match(workflow, /merge_base_commit.sha/);
  assert.match(workflow, /commits\/main/);
  const secretSteps = workflow.split("      - name:").filter(s => s.includes("secrets."));
  assert.equal(secretSteps.length, 1);
  assert.match(secretSteps[0], /secrets.POSTHOG_CONFIG_KEY/);
  assert.doesNotMatch(secretSteps[0], /GH_TOKEN|issues: write/);
  assert.match(secretSteps[0], /setup\|paywall\|complete/);
});

test("the real weekly report rejects a worse guardrail, waits on small samples and stops at the deadline", async () => {
  const f = await project();
  await f.apply();
  let rows = [["control", 8000, 800, 4000, 200, 200, 130, 0], ["holdout", 2000, 400, 900, 120, 120, 78, 0]];
  const queries = [];
  const client = (method, path, body) => {
    if (path !== "query/") return f.client(method, path, body);
    assert.equal(method, "POST");
    queries.push(body.query.kind);
    if (body.query.kind === "HogQLQuery") return {results: rows};
    return { kind: "ExperimentQuery",
      baseline: { key: "control", number_of_samples: 8000, sum: 800 },
      variant_results: [{ key: "holdout", number_of_samples: 2000, sum: 400, method: "frequentist",
        significant: true, p_value: 0.000001 }] };
  };
  const run = days => { f.today = days; return runManager(client, { now: date(days), apply: true }); };
  await run(7);
  assert.deepEqual(queries, []);
  assert.equal((await run(14)).status, "setup");
  assert.match(f.board.tiles[0].text.body, /worse observed guardrail/);
  assert.equal(f.actions().length, 1);
  rows = [["control", 100, 10, 50, 1, 1, 1, 0], ["holdout", 25, 10, 15, 1, 1, 1, 0]];
  await run(21);
  assert.match(f.board.tiles[0].text.body, /no winner yet/);
  assert.deepEqual(queries, ["HogQLQuery", "ExperimentQuery", "HogQLQuery"]);
  assert.equal((await run(56)).status, "paywall");
  assert.deepEqual(f.actions()[1], ["experiments/10/ship_variant/", {variant_key: "control"}]);
});
