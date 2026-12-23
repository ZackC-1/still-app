// Structural guards for .github/workflows/release-apple.yml. They parse the real YAML; they do not
// prove GitHub's or Apple's runtime behaviour (the environment's branch rules do that, and
// apple-release.mjs rechecks them). Each guard is also run against a deliberately broken copy, so a
// guard that can never fail is caught.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { parsers } from "prettier/plugins/yaml";
import { PUBLIC_ENV_KEYS } from "./package.mjs";

const WORKFLOWS = new URL("../../.github/workflows/", import.meta.url);
const FILE = "release-apple.yml";
const PINNED = /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/;
const ALLOWED_ACTIONS = [
  "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
  "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020",
  "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
];
const KEY_SECRETS = { ASC_ISSUER_ID: "${{ secrets.ASC_ISSUER_ID }}", ASC_KEY_ID: "${{ secrets.ASC_KEY_ID }}", ASC_PRIVATE_KEY: "${{ secrets.ASC_PRIVATE_KEY }}" };

// Same plain-data YAML reader as chrome-workflow.test.mjs: no anchors, no tags.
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
async function load() {
  const text = await readFile(new URL(FILE, WORKFLOWS), "utf8");
  return { text, workflow: await parse(text) };
}
const steps = (job) => job.steps ?? [];
const runText = (job) => steps(job).map((s) => s.run ?? "").join("\n");
const command = (s) =>
  /apple-release\.mjs ([a-z-]+)/.exec(s.run ?? "")?.[1] ??
  (s.if === "inputs.mode == 'iap'" && /purchase-gate\.mjs check /.test(s.run ?? "") ? "catalog-gate" : /purchase-gate\.mjs check --only apple-iap /.test(s.run ?? "") ? "purchase-gate-iap" : /purchase-gate\.mjs check /.test(s.run ?? "") ? "purchase-gate" : null);
// The secret-free part: surfaces from the platforms input, as apple-release.mjs sales asks them.
const GATE_RUN = 'node scripts/release/purchase-gate.mjs check --only sales-list,shipped-grammars,access-mappings,checkout-probe --surface "apple=$RELEASE_VERSION" --apple-platforms "$RELEASE_PLATFORMS"';
// The keyed part: the read-only App Store Connect check alone, which must not pass without running.
const GATE_IAP_RUN = "node scripts/release/purchase-gate.mjs check --only apple-iap --fail-skipped";
const at = (job, name) => steps(job).findIndex((s) => command(s) === name);

const checks = {
  "starts only by hand, read-only by default": (_t, w) => {
    assert.deepEqual(Object.keys(w.on), ["workflow_dispatch"]);
    const inputs = w.on.workflow_dispatch.inputs;
    assert.equal(inputs.mode.default, "status");
    assert.deepEqual(inputs.mode.options, ["status", "submit", "iap-plan", "iap", "build-upload", "abilities"]);
    assert.deepEqual(inputs.platforms.options, ["both", "ios", "macos"]);
    assert.deepEqual(inputs.mac_release.options, ["manual", "automatic"]);
    assert.equal(inputs.mac_release.default, "manual");
  },
  "no default token permissions; serialized runs": (_t, w) => {
    assert.deepEqual(w.permissions, {});
    assert.deepEqual(w.concurrency, { group: "release-apple", "cancel-in-progress": "false" });
  },
  "every job asserts main and manual start, in the apple-release environment": (_t, w) => {
    assert.deepEqual(Object.keys(w.jobs).sort(), ["build-upload", "connect"]);
    for (const job of Object.values(w.jobs)) {
      assert.match(job.if, /github\.event_name == 'workflow_dispatch'/);
      assert.match(job.if, /github\.ref == 'refs\/heads\/main'/);
      assert.match(steps(job)[0].run, /test "\$GITHUB_REF" = refs\/heads\/main/);
      assert.equal(job.environment, "apple-release");
      assert.deepEqual(job.permissions, { contents: "read", actions: "read" });
    }
    assert.match(w.jobs.connect.if, /&& inputs\.mode != 'build-upload'$/);
    assert.equal(steps(w.jobs.connect)[at(w.jobs.connect, "abilities")].if, "inputs.mode == 'abilities'");
    assert.match(w.jobs["build-upload"].if, /\(inputs\.mode == 'build-upload' \|\| inputs\.mode == 'abilities'\)$/);
  },
  "every action is pinned to a full commit, and only three actions are used": (_t, w) => {
    const used = new Set();
    for (const job of Object.values(w.jobs))
      for (const s of steps(job))
        if (s.uses) {
          assert.match(s.uses, PINNED, s.uses);
          used.add(s.uses);
        }
    assert.deepEqual([...used].sort(), [...ALLOWED_ACTIONS].sort());
  },
  "inputs reach scripts only through environment variables": (t, w) => {
    for (const job of Object.values(w.jobs)) assert.ok(!/\$\{\{/.test(runText(job)), "expression inside run");
    assert.ok(!t.includes("github.event."));
  },
  "the key reaches only the steps that call App Store Connect": (_t, w) => {
    const keySteps = { connect: ["status", "abilities", "iap-plan", "iap", "purchase-gate-iap", "submit"], "build-upload": ["purchase-gate-iap", "build-check", "build-upload"] };
    for (const [name, job] of Object.entries(w.jobs)) {
      assert.ok(!JSON.stringify(job.env ?? {}).includes("secrets."), "secrets are step-scoped, not job-wide");
      for (const s of steps(job)) {
        const holds = JSON.stringify(s.env ?? {}).includes("ASC_PRIVATE_KEY");
        assert.equal(holds, keySteps[name].includes(command(s)), `${s.name} key exposure`);
        if (holds) for (const [k, v] of Object.entries(KEY_SECRETS)) assert.equal(s.env[k], v);
      }
    }
  },
  "the sales check runs before submitting and before building": (_t, w) => {
    const connect = w.jobs.connect;
    const sales = at(connect, "sales");
    assert.ok(sales > at(connect, "protection") && sales < at(connect, "submit"));
    assert.equal(steps(connect)[sales].if, "inputs.mode == 'submit'");
    assert.equal(steps(connect)[at(connect, "submit")].if, "inputs.mode == 'submit'");
    const build = w.jobs["build-upload"];
    const buildSales = at(build, "sales");
    assert.ok(buildSales > at(build, "protection") && buildSales < at(build, "build-check") && at(build, "build-check") < at(build, "build-upload"));
    assert.equal(steps(build)[buildSales].if, undefined, "the build job always asks");
  },
  "the purchase gate runs after the sales check, before submitting and before building": (_t, w) => {
    const connect = w.jobs.connect;
    const build = w.jobs["build-upload"];
    for (const [job, before, condition] of [[connect, "submit", "inputs.mode == 'submit'"], [build, "build-check", undefined]]) {
      const gate = at(job, "purchase-gate");
      const iap = at(job, "purchase-gate-iap");
      assert.ok(gate > at(job, "sales") && gate < iap && iap < at(job, before));
      assert.equal(steps(job).filter((s) => command(s) === "purchase-gate").length, 1);
      assert.equal(steps(job).filter((s) => command(s) === "purchase-gate-iap").length, 1);
      assert.equal(steps(job)[gate].if, condition);
      assert.equal(steps(job)[iap].if, job === connect ? "inputs.mode == 'submit' || inputs.mode == 'iap'" : condition);
      assert.equal(steps(job)[gate].run, GATE_RUN);
      assert.equal(steps(job)[iap].run, GATE_IAP_RUN);
      // The part that runs historical grammar code from git holds no secret and no variable.
      assert.equal(steps(job)[gate].env, undefined);
    }
    // The gate reads every shipped grammar from git, so both checkouts keep full history.
    for (const job of [connect, build]) assert.equal(steps(job).find((s) => String(s.uses).startsWith("actions/checkout@")).with["fetch-depth"], "0");
  },
  "catalog writes require both gates and an explicit iap dispatch": (_t, w) => {
    const job = w.jobs.connect;
    const gate = at(job, "catalog-gate");
    assert.ok(gate > at(job, "protection") && gate < at(job, "purchase-gate-iap") && at(job, "purchase-gate-iap") < at(job, "iap"));
    assert.equal(steps(job)[gate].run, GATE_RUN.split(" --surface")[0]);
    assert.equal(steps(job)[gate].env, undefined);
    assert.equal(steps(job)[at(job, "iap")].if, "inputs.mode == 'iap'");
    assert.equal(steps(job)[at(job, "iap-plan")].if, "inputs.mode == 'iap-plan'");
  },
  "protection is checked with the run token before any key step": (_t, w) => {
    for (const job of Object.values(w.jobs)) {
      const p = at(job, "protection");
      assert.ok(p > 0);
      assert.deepEqual(steps(job)[p].env, { GH_TOKEN: "${{ github.token }}" });
      const firstKey = steps(job).findIndex((s) => JSON.stringify(s.env ?? {}).includes("ASC_PRIVATE_KEY"));
      assert.ok(p < firstKey);
    }
  },
  "the build job installs before the key is on disk, and always removes it": (_t, w) => {
    const build = w.jobs["build-upload"];
    const installs = steps(build).flatMap((s, i) => (/\bpnpm install\b/.test(s.run ?? "") ? [i] : []));
    assert.equal(installs.length, 1);
    assert.ok(installs[0] > at(build, "build-check") && installs[0] < at(build, "build-upload"));
    const cleanup = steps(build)[at(build, "cleanup")];
    assert.equal(cleanup.if, "always()");
    assert.deepEqual(cleanup.env, { ASC_KEY_ID: "${{ secrets.ASC_KEY_ID }}" });
    assert.ok(at(build, "cleanup") > at(build, "build-upload"));
    assert.ok(!runText(w.jobs.connect).includes("pnpm"), "the connect job installs nothing");
  },
  "the build step gets exactly the public build values, the review address and the digests": (_t, w) => {
    const build = w.jobs["build-upload"];
    for (const [name, extra] of [["web-bundles", []], ["build-upload", Object.keys(KEY_SECRETS)]]) {
      const step = steps(build)[at(build, name)];
      const publicValues = [...PUBLIC_ENV_KEYS, "ACCESS_PROOF_SERVER_DIGESTS_JSON", "REVENUECAT_PUBLIC_API_KEY"];
      const expected = [...publicValues, "VITE_REVIEW_SIGNIN_EMAIL", ...extra];
      assert.deepEqual(Object.keys(step.env).sort(), [...expected].sort(), name);
      for (const key of publicValues) assert.equal(step.env[key], `\${{ vars.${key} }}`);
      assert.equal(step.env.VITE_REVIEW_SIGNIN_EMAIL, "${{ secrets.VITE_REVIEW_SIGNIN_EMAIL }}");
    }
  },
  "the web bundles are built in their own step, without the key, before the archive": (_t, w) => {
    const build = w.jobs["build-upload"];
    const web = at(build, "web-bundles");
    const install = steps(build).findIndex((s) => /\bpnpm install\b/.test(s.run ?? ""));
    assert.ok(web > install && web < at(build, "build-upload"));
    assert.ok(!JSON.stringify(steps(build)[web].env ?? {}).includes("ASC_"), "no App Store Connect value in the web build step");
    assert.equal(steps(build)[web].if, undefined);
    assert.ok(!/\bpnpm\b(?! install)/.test(runText(build)), "no other step runs pnpm");
  },
  "nothing silences failures or turns on debug output": (t) => {
    for (const forbidden of ["continue-on-error", "set -x", "ACTIONS_STEP_DEBUG", "ACTIONS_RUNNER_DEBUG", "::stop-commands::"]) assert.ok(!t.includes(forbidden), forbidden);
  },
  "checkouts keep no credentials and use the dispatched main commit": (_t, w) => {
    for (const job of Object.values(w.jobs)) {
      const co = steps(job).filter((s) => String(s.uses).startsWith("actions/checkout@"));
      assert.equal(co.length, 1);
      assert.equal(co[0].with["persist-credentials"], "false");
      assert.equal(co[0].with.ref, "${{ github.sha }}");
    }
  },
  "the two jobs of one abilities run keep separate closing records": (_t, w) => {
    const names = Object.values(w.jobs).map((job) => steps(job).at(-1).with.name);
    assert.equal(new Set(names).size, names.length);
  },
  "a closing record is always written": (_t, w) => {
    for (const job of Object.values(w.jobs)) {
      const receipt = steps(job)[at(job, "receipt")];
      assert.equal(receipt.if, "always()");
      assert.deepEqual(receipt.env, { JOB_STATUS: "${{ job.status }}" });
    }
  },
};

for (const [name, check] of Object.entries(checks)) {
  test(`release-apple workflow: ${name}`, async () => {
    const { text, workflow } = await load();
    check(text, workflow);
  });
}

/**
 * The one other reader: purchase-gate.yml's apple job, which reads still_pro_v3's state and nothing
 * else. It runs on main only, with a read-only token, and the key reaches exactly one step whose
 * command is the read-only apple-iap check.
 */
export function checkGateAppleReader(text, w) {
  const readers = Object.entries(w.jobs).filter(([, job]) => JSON.stringify(job).includes("apple-release") || JSON.stringify(job).includes("ASC_"));
  assert.deepEqual(readers.map(([name]) => name), ["apple"]);
  const job = w.jobs.apple;
  assert.equal(job.environment, "apple-release");
  assert.deepEqual(job.permissions, { contents: "read", actions: "read" });
  assert.equal(job.if, "github.ref == 'refs/heads/main'");
  assert.ok(!JSON.stringify(job.env ?? {}).includes("secrets."));
  const holders = steps(job).filter((s) => JSON.stringify(s.env ?? {}).includes("ASC_"));
  assert.equal(holders.length, 1);
  assert.deepEqual(holders[0].env, KEY_SECRETS);
  assert.match(holders[0].run, /node scripts\/release\/purchase-gate\.mjs check --only apple-iap --fail-skipped --receipt "\$RUNNER_TEMP\/purchase-gate\/apple\.json"\s*$/);
  assert.ok(!text.includes("appstoreconnect"));
  for (const forbidden of ["continue-on-error", "set -x", "ACTIONS_STEP_DEBUG"]) assert.ok(!text.includes(forbidden), forbidden);
}

test("no other workflow can reach apple-release or the App Store Connect key, except the read-only purchase gate", async () => {
  for (const name of await readdir(WORKFLOWS)) {
    if (name === FILE || !/\.ya?ml$/.test(name)) continue;
    const text = await readFile(new URL(name, WORKFLOWS), "utf8");
    if (name === "purchase-gate.yml") {
      checkGateAppleReader(text, await parse(text));
      continue;
    }
    for (const forbidden of ["apple-release", "ASC_PRIVATE_KEY", "ASC_KEY_ID", "ASC_ISSUER_ID", "appstoreconnect"]) assert.ok(!text.includes(forbidden), `${name} mentions ${forbidden}`);
  }
});

test("the purchase gate's Apple reader check fails on a copy that widens it", async () => {
  const text = await readFile(new URL("purchase-gate.yml", WORKFLOWS), "utf8");
  const breaks = [
    (t) => t.replace("node scripts/release/purchase-gate.mjs check --only apple-iap", "node scripts/release/purchase-gate.mjs check --only apple-iap,stripe"),
    (t) => t.replace("    environment: apple-release\n    permissions:\n      contents: read\n      actions: read\n", "    environment: apple-release\n    permissions:\n      contents: write\n      actions: read\n"),
    (t) => t.replace("      - name: Read the in-app purchase state (GET only)", "      - name: Extra\n        env:\n          ASC_PRIVATE_KEY: ${{ secrets.ASC_PRIVATE_KEY }}\n        run: echo hi\n      - name: Read the in-app purchase state (GET only)"),
  ];
  checkGateAppleReader(text, await parse(text));
  for (const breakIt of breaks) {
    const broken = breakIt(text);
    assert.notEqual(broken, text);
    await assert.rejects(async () => checkGateAppleReader(broken, await parse(broken)));
  }
});

const BREAKS = [
  ["catalog writes require both gates and an explicit iap dispatch", (t) => t.replace("if: inputs.mode == 'iap'\n        env:", "if: inputs.mode == 'iap-plan'\n        env:")],
  ["starts only by hand, read-only by default", (t) => t.replace("on:\n  workflow_dispatch:", "on:\n  push:\n    branches: [main]\n  workflow_dispatch:")],
  ["starts only by hand, read-only by default", (t) => t.replace("        default: status\n", "        default: submit\n")],
  ["no default token permissions; serialized runs", (t) => t.replace("permissions: {}", "permissions:\n  contents: write")],
  ["every job asserts main and manual start, in the apple-release environment", (t) => t.replace("if: github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && (inputs.mode == 'build-upload'", "if: github.event_name == 'workflow_dispatch' && (inputs.mode == 'build-upload'")],
  ["every job asserts main and manual start, in the apple-release environment", (t) => t.replace("    runs-on: macos-26\n    timeout-minutes: 120\n    environment: apple-release\n", "    runs-on: macos-26\n    timeout-minutes: 120\n")],
  ["every action is pinned to a full commit, and only three actions are used", (t) => t.replace("actions/setup-node@820762786026740c76f36085b0efc47a31fe5020", "actions/setup-node@v7")],
  ["inputs reach scripts only through environment variables", (t) => t.replace('run: node scripts/release/apple-release.mjs status --dir "$RUNNER_TEMP/apple-release"', 'run: node scripts/release/apple-release.mjs status --dir "$RUNNER_TEMP/${{ inputs.version }}"')],
  ["the key reaches only the steps that call App Store Connect", (t) => t.replace("          JOB_STATUS: ${{ job.status }}\n        run: node scripts/release/apple-release.mjs receipt", "          JOB_STATUS: ${{ job.status }}\n          ASC_PRIVATE_KEY: ${{ secrets.ASC_PRIVATE_KEY }}\n        run: node scripts/release/apple-release.mjs receipt")],
  ["the key reaches only the steps that call App Store Connect", (t) => t.replace("      RELEASE_IAP_PLAN: ${{ inputs.iap_plan }}\n    steps:", "      RELEASE_IAP_PLAN: ${{ inputs.iap_plan }}\n      ASC_PRIVATE_KEY: ${{ secrets.ASC_PRIVATE_KEY }}\n    steps:")],
  ["the sales check runs before submitting and before building", (t) => t.replace("        if: inputs.mode == 'submit'\n        run: node scripts/release/apple-release.mjs sales", "        if: inputs.mode == 'status'\n        run: node scripts/release/apple-release.mjs sales")],
  ["every job asserts main and manual start, in the apple-release environment", (t) => t.replace("if: inputs.mode == 'abilities'", "if: inputs.mode == 'status'")],
  ["every job asserts main and manual start, in the apple-release environment", (t) => t.replace("&& inputs.mode != 'build-upload'", "&& inputs.mode != 'build-upload' && inputs.mode != 'abilities'")],
  ["the sales check runs before submitting and before building", (t) => t.replace("      - name: Refuse a version production cannot sell\n        run: node scripts/release/apple-release.mjs sales\n", "")],
  ["the purchase gate runs after the sales check, before submitting and before building", (t) => t.replace("      - name: Refuse an upload while anything would stop purchases (purchase gate, no secret)\n", "      - name: Refuse an upload while anything would stop purchases (purchase gate, no secret)\n        if: inputs.mode == 'status'\n")],
  ["the purchase gate runs after the sales check, before submitting and before building", (t) => t.replace('--surface "apple=$RELEASE_VERSION" --apple-platforms "$RELEASE_PLATFORMS"', '--surface "apple=$RELEASE_VERSION"')],
  ["the purchase gate runs after the sales check, before submitting and before building", (t) => t.replace("check --only apple-iap --fail-skipped", "check --only apple-iap")],
  ["the key reaches only the steps that call App Store Connect", (t) => t.replace("      - name: Refuse an upload while anything would stop purchases (purchase gate, no secret)\n", "      - name: Refuse an upload while anything would stop purchases (purchase gate, no secret)\n        env:\n          ASC_ISSUER_ID: ${{ secrets.ASC_ISSUER_ID }}\n          ASC_KEY_ID: ${{ secrets.ASC_KEY_ID }}\n          ASC_PRIVATE_KEY: ${{ secrets.ASC_PRIVATE_KEY }}\n")],
  ["the purchase gate runs after the sales check, before submitting and before building", (t) => t.replace("          # Full history: the purchase gate reads every shipped sales-policy grammar from git.\n          fetch-depth: 0\n", "")],
  ["protection is checked with the run token before any key step", (t) => t.replace("      - name: Confirm the environment safeguards are unchanged (read-only)\n        env:\n          GH_TOKEN: ${{ github.token }}\n        run: node scripts/release/apple-release.mjs protection\n      # A version", "      # A version")],
  ["the build job installs before the key is on disk, and always removes it", (t) => t.replace("      - name: Remove the key file (always)\n        if: always()\n", "      - name: Remove the key file (always)\n")],
  ["the build job installs before the key is on disk, and always removes it", (t) => t.replace("      - name: Install the workspace (before the key exists on disk)\n        run: pnpm install --frozen-lockfile\n", "").replace("      - name: Remove the key file (always)\n", "      - name: Install after the key\n        run: pnpm install --frozen-lockfile\n      - name: Remove the key file (always)\n")],
  ["the build step gets exactly the public build values, the review address and the digests", (t) => t.replace("          VITE_REVIEW_SIGNIN_EMAIL: ${{ secrets.VITE_REVIEW_SIGNIN_EMAIL }}", "          VITE_REVIEW_SIGNIN_EMAIL: ${{ vars.VITE_REVIEW_SIGNIN_EMAIL }}")],
  ["the build step gets exactly the public build values, the review address and the digests", (t) => t.replace("          REVENUECAT_PUBLIC_API_KEY: ${{ vars.REVENUECAT_PUBLIC_API_KEY }}\n        run: node scripts/release/apple-release.mjs web-bundles", "          REVENUECAT_PUBLIC_API_KEY: ${{ vars.REVENUECAT_PUBLIC_API_KEY }}\n          ASC_PRIVATE_KEY: ${{ secrets.ASC_PRIVATE_KEY }}\n        run: node scripts/release/apple-release.mjs web-bundles")],
  ["the web bundles are built in their own step, without the key, before the archive", (t) => t.replace("          REVENUECAT_PUBLIC_API_KEY: ${{ vars.REVENUECAT_PUBLIC_API_KEY }}\n        run: node scripts/release/apple-release.mjs web-bundles", "          REVENUECAT_PUBLIC_API_KEY: ${{ vars.REVENUECAT_PUBLIC_API_KEY }}\n          ASC_KEY_ID: ${{ secrets.ASC_KEY_ID }}\n        run: node scripts/release/apple-release.mjs web-bundles")],
  ["the web bundles are built in their own step, without the key, before the archive", (t) => t.replace('        run: node scripts/release/apple-release.mjs web-bundles --dir "$RUNNER_TEMP/apple-release"\n', '        run: node scripts/release/apple-release.mjs web-bundles --dir "$RUNNER_TEMP/apple-release"\n      - name: Rebuild the web bundle\n        run: pnpm --filter @still/app-webview build\n')],
  ["nothing silences failures or turns on debug output", (t) => t.replace("        if: inputs.mode == 'submit'\n        env:", "        if: inputs.mode == 'submit'\n        continue-on-error: true\n        env:")],
  ["checkouts keep no credentials and use the dispatched main commit", (t) => t.replace("persist-credentials: false", "persist-credentials: true")],
  ["the two jobs of one abilities run keep separate closing records", (t) => t.replace("name: apple-build-receipt", "name: apple-release-receipt")],
  ["a closing record is always written", (t) => t.replace("      - name: Closing record (always; no secret)\n        if: always()\n", "      - name: Closing record (always; no secret)\n")],
];

test("every workflow guard fails on a copy broken the way it guards against", async () => {
  const { text } = await load();
  for (const [name, breakIt] of BREAKS) {
    const broken = breakIt(text);
    assert.notEqual(broken, text, `break for "${name}" did not apply`);
    checks[name](text, await parse(text));
    let failed = false;
    try {
      checks[name](broken, await parse(broken));
    } catch {
      failed = true;
    }
    assert.ok(failed, `guard "${name}" did not catch its break`);
  }
});
