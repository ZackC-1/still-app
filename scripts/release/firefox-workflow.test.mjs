// Structural guards for .github/workflows/release-firefox.yml. They parse the real YAML; they do not
// prove GitHub's or AMO's runtime behaviour (the environment's branch rules and the store job's own
// checks do that). Each guard is checked against a deliberately broken copy too, so a guard that can
// never fail is caught.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { parsers } from "prettier/plugins/yaml";
import { PUBLIC_ENV_KEYS } from "./package.mjs";

const FILE = new URL("../../.github/workflows/release-firefox.yml", import.meta.url);
const PINNED = /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/;
// The store job holds the AMO secret in two steps; only these four pinned actions may run in it at
// all. Changing this list is a security decision, not a version bump.
const STORE_JOB_ACTIONS = [
  "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
  "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020",
  "actions/download-artifact@3e5f45b2cfb9172054b4087a40e8e0b5a5461e7c",
  "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
];
const SECRET_ENV = { AMO_JWT_ISSUER: "${{ secrets.AMO_JWT_ISSUER }}", AMO_JWT_SECRET: "${{ secrets.AMO_JWT_SECRET }}" };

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

async function parse(text) {
  return value((await parsers.yaml.parse(text)).children[0].children[1]);
}

async function load() {
  const text = await readFile(FILE, "utf8");
  return { text, workflow: await parse(text) };
}

const steps = (job) => job.steps ?? [];
const runText = (job) => steps(job).map((s) => s.run ?? "").join("\n");
const indexOfRun = (job, pattern) => steps(job).findIndex((s) => pattern.test(s.run ?? ""));

const checks = {
  "starts only by hand, with the three modes": (_t, w) => {
    assert.deepEqual(Object.keys(w.on), ["workflow_dispatch"]);
    const inputs = w.on.workflow_dispatch.inputs;
    assert.deepEqual(Object.keys(inputs), ["mode", "commit", "version", "firefox_zip_sha256", "release_notes", "confirm_submit"]);
    assert.equal(inputs.mode.default, "package-only");
    assert.deepEqual(inputs.mode.options, ["package-only", "status", "submit"]);
  },
  "no default token permissions; serialized runs": (_t, w) => {
    assert.deepEqual(w.permissions, {});
    assert.deepEqual(w.concurrency, { group: "release-firefox", "cancel-in-progress": "false" });
  },
  "every job asserts main and manual start": (_t, w) => {
    for (const job of Object.values(w.jobs)) {
      assert.match(job.if, /github\.event_name == 'workflow_dispatch'/);
      assert.match(job.if, /github\.ref == 'refs\/heads\/main'/);
      assert.match(steps(job)[0].run, /test "\$GITHUB_REF" = refs\/heads\/main/);
    }
  },
  "two jobs, least privilege, no identity token": (_t, w) => {
    assert.deepEqual(Object.keys(w.jobs), ["build", "store"]);
    assert.deepEqual(w.jobs.build.permissions, { contents: "read" });
    assert.deepEqual(w.jobs.store.permissions, { contents: "read", actions: "read" });
    assert.equal(w.jobs.store.needs, "build");
    assert.match(w.jobs.store.if, /inputs\.mode != 'package-only'/);
    assert.equal(w.jobs.build.environment, "firefox-release");
    assert.equal(w.jobs.store.environment, "firefox-release");
  },
  "the build job references no secret and builds with exactly the public values": (_t, w) => {
    assert.ok(!JSON.stringify(w.jobs.build).includes("secrets."), "secret in build job");
    const buildEnv = steps(w.jobs.build).find((s) => s.id === "package").env;
    const keys = [...PUBLIC_ENV_KEYS, "ACCESS_PROOF_SERVER_DIGESTS_JSON"];
    assert.deepEqual(Object.keys(buildEnv).sort(), [...keys].sort());
    for (const key of keys) assert.equal(buildEnv[key], `\${{ vars.${key} }}`);
    assert.equal(steps(w.jobs.build).find((s) => s.id === "package").run, 'node scripts/release/firefox-package.mjs --out "$RUNNER_TEMP/firefox-package"');
    assert.deepEqual(w.jobs.build.outputs, { "zip-sha256": "${{ steps.package.outputs.zip-sha256 }}", "source-sha256": "${{ steps.package.outputs.source-sha256 }}" });
  },
  "the AMO secrets reach only the three AMO steps, through step env": (t, w) => {
    const users = steps(w.jobs.store).filter((s) => JSON.stringify(s).includes("secrets."));
    assert.deepEqual(users.map((s) => s.run), [
      "node scripts/release/firefox-release.mjs check-credentials",
      'node scripts/release/firefox-release.mjs status --dir "$RUNNER_TEMP/firefox-release"',
      'node scripts/release/firefox-release.mjs submit --dir "$RUNNER_TEMP/firefox-release"',
    ]);
    for (const s of users) assert.deepEqual(s.env, SECRET_ENV);
    assert.ok(!JSON.stringify(w.jobs.store.env).includes("secrets."), "secrets are step-scoped, not job-wide");
    const names = [...t.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(names)].sort(), ["AMO_JWT_ISSUER", "AMO_JWT_SECRET"]);
  },
  "the store job checks run, protection and the exact files before any AMO request": (_t, w) => {
    const store = w.jobs.store;
    const at = (pattern) => indexOfRun(store, pattern);
    const inputs = at(/firefox-release\.mjs check-inputs$/);
    const protection = at(/firefox-release\.mjs protection$/);
    const verify = at(/firefox-release\.mjs verify-artifact /);
    const credentials = at(/firefox-release\.mjs check-credentials$/);
    const status = steps(store).findIndex((s) => s.id === "status");
    assert.ok(inputs > 0 && protection > inputs && verify > protection && credentials > verify && status > credentials, "order");
    for (const i of [inputs, protection, verify, credentials, status]) assert.equal(steps(store)[i].if, undefined, "these checks always run");
    assert.deepEqual(steps(store)[protection].env, { GH_TOKEN: "${{ github.token }}" });
  },
  "a submission stops before any AMO request when production cannot sell the version": (_t, w) => {
    const store = w.jobs.store;
    const sales = steps(store).findIndex((s) => (s.run ?? "").trim() === 'node scripts/release/sales-admission.mjs live --only "firefox_desktop=$RELEASE_VERSION"');
    assert.ok(sales > 0 && sales < indexOfRun(store, /check-credentials/), "the sales check must come before the first AMO step");
    assert.equal(steps(store)[sales].if, "inputs.mode == 'submit'");
    assert.equal(steps(store)[sales].env, undefined);
    assert.equal(store.env.RELEASE_VERSION, "${{ inputs.version }}");
  },
  "a submission passes the purchase gate after the sales check and before any AMO request": (_t, w) => {
    const store = w.jobs.store;
    const sales = steps(store).findIndex((s) => /sales-admission\.mjs live/.test(s.run ?? ""));
    const gate = steps(store).findIndex((s) => (s.run ?? "").trim() === 'node scripts/release/purchase-gate.mjs check --surface "firefox_desktop=$RELEASE_VERSION"');
    assert.ok(gate > sales && gate < indexOfRun(store, /check-credentials/), "the gate must come after the sales check and before the first AMO step");
    assert.equal(steps(store)[gate].if, "inputs.mode == 'submit'");
    assert.equal(steps(store)[gate].env, undefined, "the gate holds no AMO secret");
    assert.equal(steps(store).find((s) => String(s.uses).startsWith("actions/checkout@")).with["fetch-depth"], "0");
  },
  "submit needs submit mode and a cleared status in this run": (_t, w) => {
    const submit = steps(w.jobs.store).find((s) => /firefox-release\.mjs submit/.test(s.run ?? ""));
    assert.equal(submit.if, "inputs.mode == 'submit' && steps.status.outputs.action == 'proceed'");
  },
  "every action is pinned to a full commit, and the store job runs only the four allowlisted ones": (_t, w) => {
    for (const job of Object.values(w.jobs)) for (const s of steps(job)) if (s.uses) assert.match(s.uses, PINNED, s.uses);
    const used = steps(w.jobs.store).filter((s) => s.uses).map((s) => s.uses);
    assert.deepEqual([...new Set(used)].sort(), [...STORE_JOB_ACTIONS].sort());
    const setupNode = steps(w.jobs.store).filter((s) => String(s.uses).startsWith("actions/setup-node@"));
    assert.deepEqual(Object.keys(setupNode[0].with), ["node-version"], "no cache on setup-node in the store job");
  },
  "the store job installs nothing from npm": (_t, w) => {
    const run = runText(w.jobs.store);
    for (const forbidden of ["pnpm", "npm ", "npx", "yarn", "corepack", "package.mjs"]) assert.ok(!run.includes(forbidden), forbidden);
  },
  "inputs reach scripts only through environment variables": (t, w) => {
    for (const job of Object.values(w.jobs)) {
      const run = runText(job);
      assert.ok(!/\$\{\{/.test(run), `expression inside run: ${run.match(/.*\$\{\{.*/)?.[0]}`);
      assert.equal(job.env.RELEASE_NOTES, "${{ inputs.release_notes }}");
    }
    assert.ok(!t.includes("github.event."));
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
  "exact Node version in both jobs": (_t, w) => {
    const versions = Object.values(w.jobs).map((job) => steps(job).find((s) => String(s.uses).startsWith("actions/setup-node@")).with["node-version"]);
    assert.equal(new Set(versions).size, 1);
    assert.match(versions[0], /^\d+\.\d+\.\d+$/);
  },
  "a closing record is always written and kept": (_t, w) => {
    const store = steps(w.jobs.store);
    const receipt = store.find((s) => /firefox-release\.mjs receipt/.test(s.run ?? ""));
    assert.equal(receipt.if, "always()");
    assert.deepEqual(receipt.env, { JOB_STATUS: "${{ job.status }}" });
    const keep = store.at(-1);
    assert.equal(keep.if, "always()");
    assert.equal(keep.with.name, "firefox-release-receipt");
  },
};

for (const [name, check] of Object.entries(checks)) {
  test(`release-firefox workflow: ${name}`, async () => {
    const { text, workflow } = await load();
    check(text, workflow);
  });
}

const BREAKS = [
  ["starts only by hand, with the three modes", (t) => t.replace("on:\n  workflow_dispatch:", "on:\n  push:\n  workflow_dispatch:")],
  ["no default token permissions; serialized runs", (t) => t.replace("permissions: {}", "permissions: write-all")],
  ["every job asserts main and manual start", (t) => t.replace("if: github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'\n    runs-on", "if: github.event_name == 'workflow_dispatch'\n    runs-on")],
  ["two jobs, least privilege, no identity token", (t) => t.replace("      contents: read\n      actions: read\n", "      contents: read\n      actions: read\n      id-token: write\n")],
  ["the build job references no secret and builds with exactly the public values", (t) => t.replace("          VITE_POSTHOG_HOST: ${{ vars.VITE_POSTHOG_HOST }}\n", "          VITE_POSTHOG_HOST: ${{ vars.VITE_POSTHOG_HOST }}\n          AMO_JWT_SECRET: ${{ secrets.AMO_JWT_SECRET }}\n")],
  ["the AMO secrets reach only the three AMO steps, through step env", (t) => t.replace("      PACKAGE_ZIP_SHA256: ${{ needs.build.outputs.zip-sha256 }}\n", "      PACKAGE_ZIP_SHA256: ${{ needs.build.outputs.zip-sha256 }}\n      AMO_JWT_SECRET: ${{ secrets.AMO_JWT_SECRET }}\n")],
  ["the AMO secrets reach only the three AMO steps, through step env", (t) => t.replace("          JOB_STATUS: ${{ job.status }}\n", "          JOB_STATUS: ${{ job.status }}\n          AMO_JWT_SECRET: ${{ secrets.AMO_JWT_SECRET }}\n")],
  ["the store job checks run, protection and the exact files before any AMO request", (t) => t.replace("        run: node scripts/release/firefox-release.mjs protection\n", "        if: inputs.mode == 'submit'\n        run: node scripts/release/firefox-release.mjs protection\n")],
  ["a submission passes the purchase gate after the sales check and before any AMO request", (t) => t.replace("        if: inputs.mode == 'submit'\n        run: node scripts/release/purchase-gate.mjs", "        if: inputs.mode == 'status'\n        run: node scripts/release/purchase-gate.mjs")],
  ["a submission passes the purchase gate after the sales check and before any AMO request", (t) => t.replace("          # Full history: the purchase gate reads every shipped sales-policy grammar from git.\n          fetch-depth: 0\n", "")],
  ["a submission stops before any AMO request when production cannot sell the version", (t) => t.replace('live --only "firefox_desktop=$RELEASE_VERSION"', 'live --only "chrome_desktop=$RELEASE_VERSION"')],
  ["a submission stops before any AMO request when production cannot sell the version", (t) => t.replace("        if: inputs.mode == 'submit'\n        run: node scripts/release/sales-admission.mjs", "        if: inputs.mode == 'status'\n        run: node scripts/release/sales-admission.mjs")],
  ["submit needs submit mode and a cleared status in this run", (t) => t.replace("if: inputs.mode == 'submit' && steps.status.outputs.action == 'proceed'", "if: inputs.mode == 'submit'")],
  ["every action is pinned to a full commit, and the store job runs only the four allowlisted ones", (t) => t.replace("      - name: Verify both are byte-for-byte the approved files\n", "      - uses: actions/cache@v4\n        with:\n          path: ~/.npm\n          key: npm\n      - name: Verify both are byte-for-byte the approved files\n")],
  ["the store job installs nothing from npm", (t) => t.replace("run: node scripts/release/firefox-release.mjs protection", "run: pnpm install && node scripts/release/firefox-release.mjs protection")],
  ["inputs reach scripts only through environment variables", (t) => t.replace('run: node scripts/release/firefox-package.mjs --out "$RUNNER_TEMP/firefox-package"', 'run: node scripts/release/firefox-package.mjs --out "$RUNNER_TEMP/${{ inputs.version }}"')],
  ["nothing silences failures or turns on debug output", (t) => t.replace("        id: status\n", "        id: status\n        continue-on-error: true\n")],
  ["checkouts keep no credentials and use the dispatched main commit", (t) => t.replace("ref: ${{ github.sha }}", "ref: ${{ inputs.commit }}")],
  ["exact Node version in both jobs", (t) => t.replace('node-version: "22.23.3"', 'node-version: "22"')],
  ["a closing record is always written and kept", (t) => t.replace("      - name: Closing record (always; no secret)\n        if: always()\n", "      - name: Closing record (always; no secret)\n")],
];

test("every Firefox workflow guard fails on a copy broken the way it guards against", async () => {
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
