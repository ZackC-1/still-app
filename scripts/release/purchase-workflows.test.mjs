// Structural guards for .github/workflows/purchase-gate.yml, purchase-watch.yml and abilities-check.yml. They parse the
// real YAML; GitHub's runtime (environment branch rules) is not proven here. Each guard also runs
// against a copy broken the way it guards against, so a guard that can never fail is caught.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { parsers } from "prettier/plugins/yaml";

const WORKFLOWS = new URL("../../.github/workflows/", import.meta.url);
const PINNED = /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/;

function value(node) {
  assert.equal(node.anchor ?? null, null);
  assert.equal(node.tag ?? null, null);
  if (node.type === "mapping" || node.type === "flowMapping") return Object.fromEntries(node.children.map(({ children: [k, v] }) => [value(k), value(v)]));
  if (node.type === "sequence" || node.type === "flowSequence") return node.children.map(value);
  if (["plain", "quoteDouble", "quoteSingle", "blockLiteral", "blockFolded"].includes(node.type)) return node.value;
  if (["mappingKey", "mappingValue", "sequenceItem", "flowSequenceItem", "documentBody"].includes(node.type)) {
    assert.ok(node.children.length <= 1);
    return node.children.length ? value(node.children[0]) : null;
  }
  assert.fail(`Unsupported workflow node: ${node.type}`);
}
const parse = async (text) => value((await parsers.yaml.parse(text)).children[0].children[1]);
const steps = (job) => job.steps ?? [];
const runText = (job) => steps(job).map((s) => s.run ?? "").join("\n");
const secretSteps = (job) => steps(job).filter((s) => JSON.stringify(s).includes("secrets."));

const common = {
  "every action is pinned to a full commit": (_t, w) => {
    for (const job of Object.values(w.jobs)) for (const s of steps(job)) if (s.uses) assert.match(s.uses, PINNED, s.uses);
  },
  "every job runs on main only, with no default token permissions": (_t, w) => {
    assert.deepEqual(w.permissions, {});
    for (const job of Object.values(w.jobs)) assert.match(job.if, /github\.ref == 'refs\/heads\/main'/);
  },
  "inputs reach scripts only through environment variables": (t, w) => {
    for (const job of Object.values(w.jobs)) assert.ok(!/\$\{\{/.test(runText(job)), "expression inside run");
    assert.ok(!t.includes("github.event."));
  },
  "nothing silences failures, writes code or asks for an identity token": (t) => {
    for (const forbidden of ["continue-on-error", "set -x", "ACTIONS_STEP_DEBUG", "id-token", "contents: write", "pull_request_target", "persist-credentials: true"]) assert.ok(!t.includes(forbidden), forbidden);
  },
};

const GATE = {
  ...common,
  "starts by hand or from another workflow, never on push, pull request or schedule": (_t, w) => {
    assert.deepEqual(Object.keys(w.on), ["workflow_dispatch", "workflow_call"]);
    assert.deepEqual(Object.keys(w.on.workflow_dispatch.inputs), ["surface", "dispatch_rehearsals", "before_catalog"]);
    assert.deepEqual(Object.keys(w.jobs), ["gate", "providers", "apple", "rehearsals", "receipt"]);
  },
  "the pre-provisioning check is manual and cannot certify a release": (_t, w) => {
    assert.equal(w.on.workflow_dispatch.inputs.before_catalog.default, "false");
    assert.ok(!Object.hasOwn(w.on.workflow_call.inputs, "before_catalog"));
    assert.match(w.jobs.providers.env.BEFORE_CATALOG, /inputs\.before_catalog && github\.event_name == 'workflow_dispatch'/);
    assert.equal(w.jobs.providers.env.REQUESTED_SURFACE, "${{ inputs.surface }}");
    const run = runText(w.jobs.providers);
    assert.match(run, /if \[ "\$BEFORE_CATALOG" = true \]; then\s+test "\$REQUESTED_SURFACE" = server\s+node scripts\/release\/purchase-gate\.mjs check --only stripe,revenuecat --catalog-bootstrap --fail-skipped\s+else\s+node scripts\/release\/purchase-gate\.mjs check --only stripe,revenuecat --fail-skipped --receipt/);
    assert.match(w.jobs.receipt.if, /&& !inputs\.before_catalog$/);
  },
  "the gate job holds no secret and runs every secret-free check with full history": (_t, w) => {
    const gate = w.jobs.gate;
    assert.equal(gate.environment, undefined);
    assert.deepEqual(gate.permissions, { contents: "read" });
    assert.ok(!JSON.stringify(gate).includes("secrets."), "no secret anywhere in the gate job");
    assert.equal(steps(gate).find((s) => String(s.uses).startsWith("actions/checkout@")).with["fetch-depth"], "0");
    assert.match(runText(gate), /purchase-gate\.mjs check --only sales-list,shipped-grammars,access-mappings,checkout-probe --receipt "\$RUNNER_TEMP\/purchase-gate\/gate\.json" "\$@"/);
  },
  "provider keys reach one read-only step in payments-catalog": (_t, w) => {
    const job = w.jobs.providers;
    assert.ok(!JSON.stringify(job.env ?? {}).includes("secrets."), "secrets are step-scoped");
    assert.equal(job.environment, "payments-catalog");
    assert.deepEqual(job.permissions, { contents: "read", actions: "read" });
    const holders = secretSteps(job);
    assert.equal(holders.length, 1);
    assert.deepEqual(holders[0].env, {
      STRIPE_CATALOG_KEY: "${{ secrets.STRIPE_CATALOG_KEY }}",
      STRIPE_LIVE_PRICE_ID: "${{ secrets.STRIPE_LIVE_PRICE_ID }}",
      STRIPE_LIVE_PRODUCT_ID: "${{ secrets.STRIPE_LIVE_PRODUCT_ID }}",
      STRIPE_RETIRED_PRICE_IDS: "${{ secrets.STRIPE_RETIRED_PRICE_IDS }}",
      STRIPE_LIVE_PRICE_AMOUNT_MINOR: "${{ secrets.STRIPE_LIVE_PRICE_AMOUNT_MINOR }}",
      REVENUECAT_CATALOG_KEY: "${{ secrets.REVENUECAT_CATALOG_KEY }}",
      REVENUECAT_PROJECT_ID: "${{ vars.REVENUECAT_PROJECT_ID }}",
    });
    assert.match(holders[0].run, /purchase-gate\.mjs check --only stripe,revenuecat --fail-skipped --receipt/);
  },
  "each keyed job confirms its environment is main-only before any key, and fails when a check is skipped": (_t, w) => {
    for (const [name, environment, only] of [["providers", "payments-catalog", "stripe,revenuecat"], ["apple", "apple-release", "apple-iap"]]) {
      const job = w.jobs[name];
      const protection = steps(job).findIndex((s) => (s.run ?? "").trim() === `node scripts/release/purchase-gate.mjs protection --environment ${environment}`);
      const firstKey = steps(job).findIndex((s) => JSON.stringify(s).includes("secrets."));
      assert.ok(protection > 0 && protection < firstKey, `${name}: protection runs before the key`);
      assert.deepEqual(steps(job)[protection].env, { GH_TOKEN: "${{ github.token }}" });
      assert.match(steps(job)[firstKey].run, new RegExp(`check --only ${only} --fail-skipped --receipt`));
    }
  },
  "only the apple job reads the App Store Connect key, for the apple-iap check alone": (_t, w) => {
    const job = w.jobs.apple;
    assert.equal(job.environment, "apple-release");
    assert.deepEqual(job.permissions, { contents: "read", actions: "read" });
    const holders = secretSteps(job);
    assert.equal(holders.length, 1);
    assert.deepEqual(Object.keys(holders[0].env).sort(), ["ASC_ISSUER_ID", "ASC_KEY_ID", "ASC_PRIVATE_KEY"]);
    assert.match(holders[0].run, /purchase-gate\.mjs check --only apple-iap --fail-skipped --receipt "\$RUNNER_TEMP\/purchase-gate\/apple\.json"\s*$/);
    for (const [name, job2] of Object.entries(w.jobs)) if (name !== "apple") assert.ok(!JSON.stringify(job2).includes("ASC_") && job2.environment !== "apple-release", name);
  },
  "only the rehearsal dispatcher may write, and only to start workflows": (_t, w) => {
    const job = w.jobs.rehearsals;
    assert.deepEqual(job.permissions, { actions: "write" });
    assert.ok(!JSON.stringify(job).includes("secrets."));
    assert.match(job.if, /inputs\.dispatch_rehearsals/);
    assert.ok(!/gh (api|run cancel|run delete|secret|variable|release|pr|issue)/.test(runText(job)));
    for (const [name, other] of Object.entries(w.jobs)) if (name !== "rehearsals") assert.ok(!JSON.stringify(other.permissions ?? {}).includes("write"), name);
  },
  "the closing record always combines every part": (_t, w) => {
    const job = w.jobs.receipt;
    assert.deepEqual(job.needs, ["gate", "providers", "apple"]);
    assert.match(job.if, /^always\(\) && /);
    assert.equal(secretSteps(job).length, 0);
    assert.match(runText(job), /purchase-gate\.mjs combine --dir "\$RUNNER_TEMP\/purchase-gate\/parts" --expect gate,providers,apple --out/);
    assert.equal(steps(job).at(-1).with.name, "purchase-gate-receipt");
    assert.equal(steps(job).at(-1).if, "always()");
  },
};

const reporter = {
  STILL_LIFECYCLE_READONLY_DB_URL: "${{ secrets.STILL_LIFECYCLE_READONLY_DB_URL }}",
  SUPABASE_PRODUCTION_PROJECT_REF: "${{ vars.SUPABASE_PRODUCTION_PROJECT_REF }}",
};

function protectedReader(job, env) {
  assert.equal(job.environment, "posthog-config");
  assert.deepEqual(job.permissions, { contents: "read", actions: "read" });
  assert.ok(!JSON.stringify(job.env ?? {}).includes("secrets."));
  const protectedAt = steps(job).findIndex((s) => s.run === "node scripts/release/purchase-gate.mjs protection --environment posthog-config");
  assert.ok(protectedAt >= 0);
  const holders = secretSteps(job);
  assert.equal(holders.length, 1);
  assert.ok(steps(job).indexOf(holders[0]) > protectedAt);
  assert.deepEqual(holders[0].env, env);
  return holders[0];
}

const TOTALS = {
  ...common,
  "only an enabled schedule or an explicit apply publishes yesterday's totals": (_t, w) => {
    assert.deepEqual(Object.keys(w.on), ["schedule", "workflow_dispatch"]);
    assert.deepEqual(w.on.schedule, [{ cron: "37 2 * * *" }]);
    assert.equal(w.on.workflow_dispatch.inputs.apply.default, "false");
    assert.deepEqual(Object.keys(w.jobs), ["report"]);
    const job = w.jobs.report;
    assert.equal(job.if, "github.ref == 'refs/heads/main' && (github.event_name == 'workflow_dispatch' || vars.STILL_LIFECYCLE_REPORTING_ENABLED == 'true')");
    assert.equal(job.env.APPLY, "${{ github.event_name == 'schedule' || inputs.apply }}");
    const step = protectedReader(job, { ...reporter, POSTHOG_AGENT_KEY: "${{ secrets.POSTHOG_AGENT_KEY }}",
      POSTHOG_PROJECT_KEY: "${{ vars.VITE_POSTHOG_KEY }}" });
    assert.equal(step.run.trim(), [
      'if [ "$APPLY" = true ]; then',
      "  python3 -B scripts/analytics/lifecycle-totals.py apply",
      "else",
      "  python3 -B scripts/analytics/lifecycle-totals.py plan",
      "fi",
    ].join("\n"));
    assert.equal(job.outputs, undefined);
  },
};

const WATCH = {
  ...common,
  "runs every 6 hours and by hand": (_t, w) => {
    assert.deepEqual(Object.keys(w.on), ["schedule", "workflow_dispatch"]);
    assert.deepEqual(w.on.schedule, [{ cron: "17 */6 * * *" }]);
    assert.deepEqual(Object.keys(w.jobs), ["cancellations", "watch"]);
  },
  "the isolated reader passes only a closed alarm decision to the issue writer": (_t, w) => {
    const source = w.jobs.cancellations;
    const check = protectedReader(source, reporter);
    assert.equal(check.id, "check");
    assert.match(check.run, /lifecycle-totals\.py watch/);
    assert.match(check.run, /alarm\|clear/);
    assert.deepEqual(source.outputs, { decision: "${{ steps.check.outputs.decision }}" });
    assert.equal(w.jobs.watch.needs, "cancellations");
    assert.equal(w.jobs.watch.env.CANCELLATION_WATCH, "${{ needs.cancellations.outputs.decision }}");
    assert.ok(!JSON.stringify(w.jobs.watch).includes("DB_URL"));
  },
  "the PostHog key reaches one step; the token may only write issues": (_t, w) => {
    const job = w.jobs.watch;
    assert.equal(job.environment, "posthog-config");
    assert.deepEqual(job.permissions, { contents: "read", issues: "write" });
    const holders = secretSteps(job);
    assert.equal(holders.length, 1);
    assert.deepEqual(holders[0].env, { POSTHOG_AGENT_KEY: "${{ secrets.POSTHOG_AGENT_KEY }}", GH_TOKEN: "${{ github.token }}", GH_REPO: "${{ github.repository }}" });
    assert.match(holders[0].run, /purchase-watch\.mjs run --dry-run/);
    assert.match(holders[0].run, /purchase-watch\.mjs run\n/);
  },
};

const ABILITIES_KEYS = {
  payments: ["payments-catalog", ["STRIPE_CATALOG_KEY", "STRIPE_LIVE_PRICE_ID", "STRIPE_LIVE_PRODUCT_ID", "REVENUECAT_CATALOG_KEY"], ["REVENUECAT_PROJECT_ID"]],
  server: ["supabase-production", ["PROD_STRIPE_SECRET_API_KEY", "QA_STAGE_STRIPE_SECRET_API_KEY", "SUPABASE_PRODUCTION_ACCESS_TOKEN", "SUPABASE_QA_SECRETS_ACCESS_TOKEN", "SUPABASE_PRODUCTION_DB_URL"], ["SUPABASE_PRODUCTION_PROJECT_REF"]],
  posthog: ["posthog-config", ["POSTHOG_CONFIG_KEY"], []],
};
const ABILITIES = {
  ...common,
  "starts by hand only, with no input": (_t, w) => {
    assert.deepEqual(Object.keys(w.on), ["workflow_dispatch"]);
    assert.equal(w.on.workflow_dispatch, null);
    assert.deepEqual(Object.keys(w.jobs), Object.keys(ABILITIES_KEYS));
  },
  "each part reads only its own environment's keys, in one step, after the environment is confirmed": (_t, w) => {
    for (const [part, [environment, keys, variables]] of Object.entries(ABILITIES_KEYS)) {
      const job = w.jobs[part];
      assert.equal(job.environment, environment);
      assert.deepEqual(job.permissions, { contents: "read", actions: "read" });
      assert.ok(!JSON.stringify(job.env ?? {}).includes("secrets."), "secrets are step-scoped");
      const holders = secretSteps(job);
      assert.equal(holders.length, 1, part);
      assert.deepEqual(holders[0].env, Object.fromEntries([...keys.map((k) => [k, `\${{ secrets.${k} }}`]), ...variables.map((k) => [k, `\${{ vars.${k} }}`])]));
      assert.equal(holders[0].run, `node scripts/release/abilities-check.mjs check --part ${part}`);
      const protection = steps(job).findIndex((s) => s.run === `node scripts/release/purchase-gate.mjs protection --environment ${environment}`);
      assert.ok(protection > 0 && protection < steps(job).indexOf(holders[0]), `${part}: protection runs before the key`);
    }
  },
};

const GATE_BREAKS = [
  ["the pre-provisioning check is manual and cannot certify a release", (t) => t.replace(" && !inputs.before_catalog", "")],
  ["the pre-provisioning check is manual and cannot certify a release", (t) => t.replace('test "$REQUESTED_SURFACE" = server', "true")],
  ["starts by hand or from another workflow, never on push, pull request or schedule", (t) => t.replace("on:\n  workflow_dispatch:", "on:\n  push:\n    branches: [main]\n  workflow_dispatch:")],
  ["the gate job holds no secret and runs every secret-free check with full history", (t) => t.replace("      GATE_SURFACE: ${{ inputs.surface }}", "      GATE_SURFACE: ${{ inputs.surface }}\n      LEAK: ${{ secrets.STRIPE_CATALOG_KEY }}")],
  ["provider keys reach one read-only step in payments-catalog", (t) => t.replace("    environment: payments-catalog\n", "")],
  ["only the apple job reads the App Store Connect key, for the apple-iap check alone", (t) => t.replace("check --only apple-iap --fail-skipped --receipt", "check --only apple-iap,stripe --fail-skipped --receipt")],
  ["each keyed job confirms its environment is main-only before any key, and fails when a check is skipped", (t) => t.replace("check --only stripe,revenuecat --fail-skipped --receipt", "check --only stripe,revenuecat --receipt")],
  ["each keyed job confirms its environment is main-only before any key, and fails when a check is skipped", (t) => t.replace("        run: node scripts/release/purchase-gate.mjs protection --environment apple-release\n", "        run: echo skipped\n")],
  ["only the rehearsal dispatcher may write, and only to start workflows", (t) => t.replace("    environment: payments-catalog\n    permissions:\n      contents: read\n      actions: read\n", "    environment: payments-catalog\n    permissions:\n      contents: read\n      actions: write\n")],
  ["the closing record always combines every part", (t) => t.replace("needs: [gate, providers, apple]", "needs: [gate, providers]")],
  ["every action is pinned to a full commit", (t) => t.replace("actions/setup-node@820762786026740c76f36085b0efc47a31fe5020", "actions/setup-node@v7")],
  ["every job runs on main only, with no default token permissions", (t) => t.replace("    if: github.ref == 'refs/heads/main' && inputs.dispatch_rehearsals", "    if: inputs.dispatch_rehearsals")],
  ["inputs reach scripts only through environment variables", (t) => t.replace('set -- --surface "$GATE_SURFACE"', "set -- --surface ${{ inputs.surface }}")],
];
const TOTALS_BREAKS = [
  ["only an enabled schedule or an explicit apply publishes yesterday's totals", (t) => t.replace("vars.STILL_LIFECYCLE_REPORTING_ENABLED == 'true'", "true")],
  ["only an enabled schedule or an explicit apply publishes yesterday's totals", (t) => t.replace("default: false", "default: true")],
  ["only an enabled schedule or an explicit apply publishes yesterday's totals", (t) => t.replace("secrets.STILL_LIFECYCLE_READONLY_DB_URL", "secrets.SUPABASE_PRODUCTION_DB_URL")],
];
const WATCH_BREAKS = [
  ["the isolated reader passes only a closed alarm decision to the issue writer", (t) => t.replace("alarm|clear", "*")],
  ["runs every 6 hours and by hand", (t) => t.replace('cron: "17 */6 * * *"', 'cron: "17 */12 * * *"')],
  ["the PostHog key reaches one step; the token may only write issues", (t) => t.replace("      issues: write\n", "      issues: write\n      pull-requests: write\n")],
];
const ABILITIES_BREAKS = [
  ["starts by hand only, with no input", (t) => t.replace("on:\n  workflow_dispatch:", "on:\n  schedule:\n    - cron: \"0 0 * * *\"\n  workflow_dispatch:")],
  ["each part reads only its own environment's keys, in one step, after the environment is confirmed", (t) => t.replace("          POSTHOG_CONFIG_KEY:", "          POSTHOG_AGENT_KEY: ${{ secrets.POSTHOG_AGENT_KEY }}\n          POSTHOG_CONFIG_KEY:")],
  ["each part reads only its own environment's keys, in one step, after the environment is confirmed", (t) => t.replace("protection --environment supabase-production", "protection --environment posthog-config")],
  ["each part reads only its own environment's keys, in one step, after the environment is confirmed", (t) => t.replace("          SUPABASE_PRODUCTION_PROJECT_REF: ${{ vars.SUPABASE_PRODUCTION_PROJECT_REF }}\n", "")],
];

for (const [file, checks, breaks] of [["purchase-gate.yml", GATE, GATE_BREAKS], ["purchase-watch.yml", WATCH, WATCH_BREAKS], ["lifecycle-totals.yml", TOTALS, TOTALS_BREAKS], ["abilities-check.yml", ABILITIES, ABILITIES_BREAKS]]) {
  for (const [name, check] of Object.entries(checks)) {
    test(`${file}: ${name}`, async () => {
      const text = await readFile(new URL(file, WORKFLOWS), "utf8");
      check(text, await parse(text));
    });
  }
  test(`${file}: every guard fails on a copy broken the way it guards against`, async () => {
    const text = await readFile(new URL(file, WORKFLOWS), "utf8");
    for (const [name, breakIt] of breaks) {
      const broken = breakIt(text);
      assert.notEqual(broken, text, `break for "${name}" did not apply`);
      let failed = false;
      try {
        checks[name](broken, await parse(broken));
      } catch {
        failed = true;
      }
      assert.ok(failed, `"${name}" did not catch its break`);
    }
  });
}

test("the gate dispatches every Supabase rehearsal, and each one accepts workflow_dispatch", async () => {
  const gate = await parse(await readFile(new URL("purchase-gate.yml", WORKFLOWS), "utf8"));
  const dispatched = [...runText(gate.jobs.rehearsals).matchAll(/(supabase-[a-z-]+-rehearsal\.yml)/g)].map((m) => m[1]);
  const present = (await readdir(WORKFLOWS)).filter((n) => /^supabase-.*-rehearsal\.yml$/.test(n)).sort();
  assert.deepEqual([...dispatched].sort(), present);
  for (const name of present) {
    const w = await parse(await readFile(new URL(name, WORKFLOWS), "utf8"));
    assert.ok(Object.hasOwn(w.on, "workflow_dispatch"), `${name} cannot be dispatched`);
    for (const job of Object.values(w.jobs)) if (job.if) assert.match(job.if, /workflow_dispatch/, `${name} skips a dispatched run`);
  }
});
