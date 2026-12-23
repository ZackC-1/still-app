// Structural guards for the production deploy workflow. These parse the real YAML; they do not
// prove GitHub's runtime behavior, which the owner verifies in repository settings (gate G1).
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { parsers } from "prettier/plugins/yaml";
import {
  CLI_TARBALL_SHA256,
  CLI_VERSION,
  ENVIRONMENT_NAME,
  TOOLING_PATHS,
} from "./deploy.mjs";
import {
  OPERATIONS,
  POLICY_MODES,
  WORKFLOW_OPERATIONS,
  resolveOperation,
} from "./operations.mjs";
import { QA_OPERATION } from "./qa-functions.mjs";
import {
  ANALYTICS_OPERATIONS,
  SECRETS_OP as ANALYTICS_SECRETS_OP,
  SECRETS_TOKEN_ENV as ANALYTICS_SECRETS_TOKEN_ENV,
  SWITCH_OP as ANALYTICS_SWITCH_OP,
} from "./analytics-subjects.mjs";
import {
  QA_SECRETS_OPERATION,
  QA_SECRETS_TOKEN_ENV,
  STAGED_SECRETS,
} from "./qa-secrets.mjs";
import {
  FUNCTIONS_OP as PURCHASE_FUNCTIONS_OP,
  PURCHASE_OPERATIONS,
  REVIEW_OP as PURCHASE_REVIEW_OP,
  SECRETS_OP as PURCHASE_SECRETS_OP,
  SECRETS_TOKEN_ENV as PURCHASE_SECRETS_TOKEN_ENV,
  STAGED_SECRETS as PURCHASE_STAGED_SECRETS,
  SYNC_OP as PURCHASE_SYNC_OP,
} from "./purchase-operations.mjs";
import { MAPPING_NAMES } from "../../release/purchase-gate.mjs";

/** Secrets that reach the apply step only for one operation, as `operation == X && secret || ''`. */
const scoped = (operation, secret) =>
  `\${{ inputs.operation == '${operation}' && secrets.${secret} || '' }}`;
const SECRETS_ONLY = [
  QA_SECRETS_TOKEN_ENV,
  ...STAGED_SECRETS.map((item) => item.from),
];
/** The staged production purchase values (PROD_<NAME>), scoped to purchase-secrets alone. */
const PURCHASE_ONLY = PURCHASE_STAGED_SECRETS.map((item) => item.from);
/** The purchase gate's inputs: staged mapping, product and price identifiers and the price amount
 * only, never a credential. */
const GATE_ONLY = [
  "ACCESS_PROVIDER_PRODUCTS_JSON",
  "ACCESS_APPLE_PRODUCTS_JSON",
  "STRIPE_PRICE_ID",
  "STRIPE_PRODUCT_ID",
  "STRIPE_PRICE_AMOUNT_MINOR",
  "STRIPE_RETIRED_PRICE_IDS",
  "STRIPE_API_VERSION",
  "STRIPE_ACCOUNT_ID",
  "REVENUECAT_PROJECT_ID",
  "WEB_RETURN_ORIGIN",
  "WEB_RETURN_PATHS_JSON",
  "STRIPE_MONTHLY_PRICE_ID",
  "STRIPE_MONTHLY_PRICE_AMOUNT_MINOR",
  "STRIPE_YEARLY_PRICE_ID",
  "STRIPE_YEARLY_PRICE_AMOUNT_MINOR",
].map((name) => `PROD_${name}`);
const QA_GATE_ONLY = [
  "STRIPE_PRICE_ID", "STRIPE_PRICE_AMOUNT_MINOR", "STRIPE_PRODUCT_ID", "STRIPE_API_VERSION", "STRIPE_ACCOUNT_ID",
  "STRIPE_MONTHLY_PRICE_ID", "STRIPE_MONTHLY_PRICE_AMOUNT_MINOR", "STRIPE_YEARLY_PRICE_ID", "STRIPE_YEARLY_PRICE_AMOUNT_MINOR",
].map((name) => `QA_STAGE_${name}`);
const QA_GATE_STEP = "Purchase gate on the staged QA prices (read-only)";
const QA_GATE_IF = "inputs.operation == 'qa-sandbox-secrets' && inputs.mode != 'disable' && inputs.qa_stripe_setup == ''";
const SETUP_STEP = "Verify or install only the QA sandbox prices and trial switches";
const SETUP_IF = "inputs.operation == 'qa-sandbox-secrets' && inputs.qa_stripe_setup != '' && (inputs.mode == 'plan-only' || inputs.mode == 'apply')";
const SETUP_ONLY = [
  QA_SECRETS_TOKEN_ENV, "QA_STAGE_ACCESS_PROOF_KEY_ID", "QA_STAGE_ACCESS_PROOF_PUBLIC_KEY_HEX",
  "QA_STAGE_STRIPE_SECRET_API_KEY", ...QA_GATE_ONLY,
];
const GATE_STEP = "Purchase gate before a purchase or sales-policy change (read-only, no secret)";
const GATE_IF =
  "inputs.operation == 'production-sales-policy' || inputs.operation == 'purchase-secrets' || startsWith(inputs.operation, 'purchase-functions')";
const GATE_VALUES_STEP = "Purchase gate on the staged purchase values (read-only)";
const GATE_VALUES_IF = "inputs.operation == 'purchase-secrets' || startsWith(inputs.operation, 'purchase-functions')";

const WORKFLOWS = new URL("../../../.github/workflows/", import.meta.url);
const DEPLOY = "supabase-production-deploy.yml";

function value(node) {
  assert.equal(node.anchor ?? null, null);
  assert.equal(node.tag ?? null, null);
  if (node.type === "mapping" || node.type === "flowMapping") {
    return Object.fromEntries(
      node.children.map(({ children: [k, v] }) => [value(k), value(v)]),
    );
  }
  if (node.type === "sequence" || node.type === "flowSequence")
    return node.children.map(value);
  if (
    [
      "plain",
      "quoteDouble",
      "quoteSingle",
      "blockLiteral",
      "blockFolded",
    ].includes(node.type)
  )
    return node.value;
  if (
    [
      "mappingKey",
      "mappingValue",
      "sequenceItem",
      "flowSequenceItem",
      "documentBody",
    ].includes(node.type)
  ) {
    assert.ok(node.children.length <= 1);
    return node.children.length ? value(node.children[0]) : null;
  }
  assert.fail(`Unsupported workflow node: ${node.type}`);
}

async function load(name) {
  const text = await readFile(new URL(name, WORKFLOWS), "utf8");
  return {
    text,
    workflow: value((await parsers.yaml.parse(text)).children[0].children[1]),
  };
}

test("deploy workflow runs only on manual dispatch, serialized, with read-only token", async () => {
  const { workflow } = await load(DEPLOY);
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs).sort(), [
    "baseline_sha256",
    "commit",
    "functions",
    "migrations",
    "mode",
    "operation",
    "policy_expected_revision",
    "policy_mode",
    "qa_stripe_setup",
    "subjects_sha256",
  ]);
  assert.equal(workflow.on.workflow_dispatch.inputs.mode.default, "plan-only");
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.mode.options, [
    "plan-only",
    "apply",
    "baseline-only",
    "rotate",
    "disable",
  ]);
  assert.equal(workflow.on.workflow_dispatch.inputs.functions.default, "");
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(workflow.concurrency, {
    group: "supabase-production-deploy",
    "cancel-in-progress": "false",
  });
  for (const job of Object.values(workflow.jobs)) {
    for (const level of Object.values(job.permissions ?? {}))
      assert.equal(level, "read");
    assert.match(job.if, /github\.event_name == 'workflow_dispatch'/);
    assert.match(job.if, /github\.ref == 'refs\/heads\/main'/);
  }
});

test("every action in the deploy workflow is pinned to a full commit SHA", async () => {
  const { workflow } = await load(DEPLOY);
  const uses = Object.values(workflow.jobs).flatMap((job) =>
    job.steps.filter((s) => s.uses).map((s) => s.uses),
  );
  assert.ok(uses.length >= 5);
  for (const ref of uses)
    assert.match(ref, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, ref);
  for (const job of Object.values(workflow.jobs)) {
    const checkout = job.steps.find((s) =>
      s.uses?.startsWith("actions/checkout@"),
    );
    assert.equal(checkout.with["persist-credentials"], "false");
    assert.equal(checkout.with.ref, "${{ github.sha }}");
  }
});

test("only the approved apply job is bound to the environment and sees only the fixed deployment secrets", async () => {
  const { text, workflow } = await load(DEPLOY);
  const { plan, apply } = workflow.jobs;
  assert.deepEqual(Object.keys(workflow.jobs), ["plan", "apply"]);
  assert.equal(plan.environment, undefined);
  assert.equal(apply.environment, ENVIRONMENT_NAME);
  assert.equal(apply.needs, "plan");
  assert.match(apply.if, /inputs\.mode == 'apply'/);
  assert.match(apply.if, /needs\.plan\.outputs\.environment-ready == 'true'/);
  assert.deepEqual(
    [...text.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]),
    [
      ...GATE_ONLY,
      ...QA_GATE_ONLY,
      ...SETUP_ONLY,
      "SUPABASE_PRODUCTION_DB_URL",
      "SUPABASE_PRODUCTION_ACCESS_TOKEN",
      "QA_SANDBOX_SUBJECT_EMAILS_JSON",
      ...SECRETS_ONLY,
      ...PURCHASE_ONLY,
    ],
  );
  const allSecretSteps = apply.steps.filter((s) =>
    JSON.stringify(s).includes("secrets."),
  );
  assert.equal(allSecretSteps.length, 4);
  // The purchase gate's grammar part runs historical code from git, so it holds no secret at all.
  const gate = apply.steps.find((s) => s.name === GATE_STEP);
  assert.equal(gate.if, GATE_IF);
  assert.equal(gate.env, undefined);
  assert.doesNotMatch(JSON.stringify(gate), /secrets\.|PROD_|TOKEN/);
  assert.match(
    gate.run,
    /node scripts\/release\/purchase-gate\.mjs check --only sales-list,shipped-grammars,access-mappings,checkout-probe --surface server --sales-source proposed --sales-mode "\$DEPLOY_POLICY_MODE" --advisory checkout-probe\n/,
  );
  assert.match(
    gate.run,
    /node scripts\/release\/purchase-gate\.mjs check --only sales-list,shipped-grammars,checkout-probe --surface server --advisory sales-list --advisory checkout-probe --live-body-advisory\n/,
  );
  // Its staged-values part sees only the staged mapping and product identifiers, never a credential
  // or token, for the purchase operations alone, and runs only the check that reads them.
  const values = allSecretSteps[0];
  assert.equal(values.name, GATE_VALUES_STEP);
  assert.equal(values.if, GATE_VALUES_IF);
  assert.deepEqual(values.env, Object.fromEntries(GATE_ONLY.map((name) => [name, `\${{ secrets.${name} }}`])));
  for (const name of GATE_ONLY) assert.ok(PURCHASE_ONLY.includes(name), name);
  // Exactly the names the gate's access-mappings check reads (--proposed-mappings-env PROD_).
  assert.deepEqual([...GATE_ONLY].sort(), MAPPING_NAMES.map((name) => `PROD_${name}`).sort());
  assert.doesNotMatch(JSON.stringify(values), /TOKEN|SECRET_API_KEY|PRIVATE_KEY|WEBHOOK|DB_URL/);
  assert.equal(values.run, "node scripts/release/purchase-gate.mjs check --only access-mappings --surface server --proposed-mappings-env PROD_");
  assert.equal(apply.steps.indexOf(gate), apply.steps.indexOf(values) - 1, "the secret-free part runs first");
  const qaValues = allSecretSteps[1];
  assert.equal(qaValues.name, QA_GATE_STEP);
  assert.equal(qaValues.if, QA_GATE_IF);
  assert.deepEqual(qaValues.env, Object.fromEntries(QA_GATE_ONLY.map((name) => [name, `\${{ secrets.${name} }}`])));
  for (const name of QA_GATE_ONLY) assert.ok(SECRETS_ONLY.includes(name), name);
  assert.doesNotMatch(JSON.stringify(qaValues), /TOKEN|SECRET_API_KEY|PRIVATE_KEY|WEBHOOK|DB_URL/);
  assert.equal(qaValues.run, "node scripts/release/purchase-gate.mjs check --only access-mappings --surface server --proposed-mappings-env QA_STAGE_ --fail-skipped");
  assert.equal(apply.steps.indexOf(values), apply.steps.indexOf(qaValues) - 1);
  const setup = allSecretSteps[2];
  assert.equal(setup.name, SETUP_STEP);
  assert.equal(setup.if, SETUP_IF);
  assert.deepEqual(setup.env, {
    GH_TOKEN: "${{ github.token }}",
    ...Object.fromEntries(SETUP_ONLY.map(name => [name, `\${{ secrets.${name} }}`])),
  });
  assert.equal(setup.run, 'node scripts/release/qa-stripe-setup.mjs run "$RUNNER_TEMP/deploy-plan.json"');
  assert.equal(apply.steps.indexOf(setup), apply.steps.indexOf(qaValues) + 1);
  const secretSteps = allSecretSteps.slice(3);
  const applyStep = apply.steps.find((s) => s.id === "apply");
  assert.equal(
    secretSteps[0],
    applyStep,
    "every other secret reaches only the apply step",
  );
  assert.equal(apply.steps.indexOf(setup), apply.steps.indexOf(applyStep) - 1);
  assert.equal(applyStep.if, "inputs.qa_stripe_setup == ''");
  assert.equal(applyStep["timeout-minutes"], "10");
  assert.match(
    applyStep.run,
    /--receipt "\$RUNNER_TEMP\/deploy-receipt\.json"/,
  );
  // The always-run closing record follows it, holds no secret and reads only the receipt.
  const closing = apply.steps.at(-1);
  assert.equal(apply.steps.indexOf(applyStep), apply.steps.length - 2);
  assert.equal(closing.if, "always() && inputs.qa_stripe_setup == ''");
  assert.deepEqual(closing.env, {
    APPLY_OUTCOME: "${{ steps.apply.outcome }}",
    JOB_STATUS: "${{ job.status }}",
  });
  assert.match(closing.run, /deploy\.mjs final-summary --receipt/);
  assert.deepEqual(secretSteps[0].env, {
    SUPABASE_DB_URL: "${{ secrets.SUPABASE_PRODUCTION_DB_URL }}",
    // Least privilege: the functions token is withheld from qa-sandbox-secrets,
    // analytics-subjects-secrets and purchase-secrets, which use only the Secrets-only token.
    SUPABASE_PRODUCTION_ACCESS_TOKEN: `\${{ inputs.operation != '${QA_SECRETS_OPERATION}' && inputs.operation != '${ANALYTICS_SECRETS_OP}' && inputs.operation != '${PURCHASE_SECRETS_OP}' && secrets.SUPABASE_PRODUCTION_ACCESS_TOKEN || '' }}`,
    // The test-account list reaches the apply step only for qa-sandbox-subjects.
    QA_SANDBOX_SUBJECT_EMAILS_JSON: scoped(
      "qa-sandbox-subjects",
      "QA_SANDBOX_SUBJECT_EMAILS_JSON",
    ),
    // The staged QA values reach it only for qa-sandbox-secrets.
    ...Object.fromEntries(
      SECRETS_ONLY.map((name) => [name, scoped(QA_SECRETS_OPERATION, name)]),
    ),
    // The Secrets-only token also reaches the two analytics operations that write a secret and
    // purchase-secrets.
    [QA_SECRETS_TOKEN_ENV]: `\${{ (inputs.operation == '${QA_SECRETS_OPERATION}' || inputs.operation == '${ANALYTICS_SECRETS_OP}' || inputs.operation == '${ANALYTICS_SWITCH_OP}' || inputs.operation == '${PURCHASE_SECRETS_OP}') && secrets.${QA_SECRETS_TOKEN_ENV} || '' }}`,
    // The staged production purchase values reach it only for purchase-secrets.
    ...Object.fromEntries(
      PURCHASE_ONLY.map((name) => [name, scoped(PURCHASE_SECRETS_OP, name)]),
    ),
    GH_TOKEN: "${{ github.token }}",
  });
  assert.equal(SECRETS_ONLY.length, 27);
  assert.equal(PURCHASE_ONLY.length, 30);
  // review-signin-function checks its secrets on the hosted project by name; no value of them
  // (or any REVIEW_SIGNIN_* name) is ever handed to the workflow.
  assert.doesNotMatch(text, /REVIEW_SIGNIN_/);
  assert.ok(PURCHASE_ONLY.includes("PROD_APPLE_SANDBOX_REVIEW_ENABLED"));
  for (const name of PURCHASE_ONLY) assert.match(name, /^PROD_[A-Z0-9_]+$/);
  assert.equal(ANALYTICS_SECRETS_TOKEN_ENV, QA_SECRETS_TOKEN_ENV);
  assert.equal(PURCHASE_SECRETS_TOKEN_ENV, QA_SECRETS_TOKEN_ENV);
  assert.match(secretSteps[0].run, /deploy\.mjs apply /);
  assert.ok(!JSON.stringify(plan).includes("secrets."));
  assert.equal(
    apply.env.EXPECTED_PLAN_DIGEST,
    "${{ needs.plan.outputs.plan-digest }}",
  );
  assert.doesNotMatch(
    text,
    /pull_request_target|workflow_run|id-token|: write\b|SUPABASE_ACCESS_TOKEN/,
  );
});

test("untrusted inputs reach scripts only through environment variables", async () => {
  const { workflow } = await load(DEPLOY);
  for (const job of Object.values(workflow.jobs)) {
    for (const step of job.steps) {
      if (step.run)
        assert.doesNotMatch(
          step.run,
          /\$\{\{/,
          `expression inside run: ${step.name}`,
        );
    }
    assert.equal(job.env.DEPLOY_SHA, "${{ inputs.commit }}");
    assert.equal(job.env.DEPLOY_OPERATION, "${{ inputs.operation }}");
    assert.equal(job.env.DEPLOY_MIGRATIONS, "${{ inputs.migrations }}");
    assert.equal(job.env.DEPLOY_FUNCTIONS, "${{ inputs.functions }}");
  }
});

test("both jobs install the same checksum-pinned CLI and re-derive the plan before any secret", async () => {
  const { workflow } = await load(DEPLOY);
  for (const job of Object.values(workflow.jobs)) {
    const install = job.steps.find((s) =>
      s.name?.startsWith("Install pinned Supabase CLI"),
    );
    assert.ok(
      install.run.includes(
        `/v${CLI_VERSION}/supabase_${CLI_VERSION}_linux_amd64.tar.gz`,
      ),
    );
    assert.ok(
      install.run.includes(
        `${CLI_TARBALL_SHA256}  $RUNNER_TEMP/supabase.tgz" | sha256sum -c -`,
      ),
    );
    assert.ok(
      job.steps.some((s) =>
        s.run?.includes(`test "$(supabase --version)" = '${CLI_VERSION}'`),
      ),
    );
  }
  const { plan, apply } = workflow.jobs;
  assert.match(
    plan.steps.find((s) => s.id === "plan").run,
    /deploy\.mjs plan --out/,
  );
  assert.match(plan.steps.find((s) => s.id === "protection").run, /--require/);
  assert.match(
    plan.steps.find((s) => s.run?.includes("replay.sh")).run,
    /replay\.sh "\$RUNNER_TEMP\/deploy-plan\.json"/,
  );
  const names = apply.steps.map((s) => s.run ?? "");
  const order = [
    "protection --phase apply --require",
    "--expect-digest",
    "sha256sum -c",
    "--stage full",
    "git fetch --no-tags --prune origin +refs/heads/main:refs/remotes/origin/main",
    "deploy.mjs freshness --plan",
    "deploy.mjs apply",
    "deploy.mjs final-summary",
  ].map((needle) => names.findIndex((r) => r.includes(needle)));
  assert.ok(
    order.every((i) => i >= 0),
    String(order),
  );
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
    "apply steps out of order",
  );
});

test("the plan digest binds the workflow and every deploy tool", async () => {
  assert.ok(TOOLING_PATHS.includes(`.github/workflows/${DEPLOY}`));
  for (const path of TOOLING_PATHS)
    await readFile(new URL(`../../../${path}`, import.meta.url));
});

test("only deployment and the protected read-only server abilities check can use the production environment", async () => {
  for (const name of await readdir(WORKFLOWS)) {
    if (name === DEPLOY || !/\.ya?ml$/.test(name)) continue;
    const { text, workflow } = await load(name);
    const allowed = new Set();
    for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
      if (name === "abilities-check.yml" && id === "server") {
        assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
        assert.equal(job.if, "github.ref == 'refs/heads/main'");
        assert.equal(job.environment, ENVIRONMENT_NAME);
        assert.deepEqual(job.permissions, { contents: "read", actions: "read" });
        assert.equal(job.steps.length, 4);
        const [checkout, setup, protection, check] = job.steps;
        assert.match(checkout.uses, /^actions\/checkout@[0-9a-f]{40}$/);
        assert.equal(checkout.with.ref, "${{ github.sha }}");
        assert.equal(checkout.with["persist-credentials"], "false");
        assert.match(setup.uses, /^actions\/setup-node@[0-9a-f]{40}$/);
        assert.equal(protection.if, undefined);
        assert.equal(protection["continue-on-error"], undefined);
        assert.equal(protection.run, "node scripts/release/purchase-gate.mjs protection --environment supabase-production");
        assert.equal(check.if, undefined);
        assert.equal(check.run, "node scripts/release/abilities-check.mjs check --part server");
        for (const input of ["PROD_STRIPE_SECRET_API_KEY", "QA_STAGE_STRIPE_SECRET_API_KEY",
          "SUPABASE_PRODUCTION_ACCESS_TOKEN", "SUPABASE_QA_SECRETS_ACCESS_TOKEN", "SUPABASE_PRODUCTION_DB_URL"]) {
          allowed.add(input);
          assert.equal(check.env[input], "${{ secrets." + input + " }}");
          // The only two mentions are the environment key and its matching secret in this step.
          assert.equal(text.split(input).length, 3);
        }
        assert.deepEqual(Object.keys(check.env), [...allowed, "SUPABASE_PRODUCTION_PROJECT_REF"]);
        assert.equal(check.env.SUPABASE_PRODUCTION_PROJECT_REF, "${{ vars.SUPABASE_PRODUCTION_PROJECT_REF }}");
        continue;
      }
      const environment =
        typeof job.environment === "object"
          ? job.environment?.name
          : job.environment;
      assert.notEqual(
        String(environment ?? "").toLowerCase(),
        ENVIRONMENT_NAME,
        `${name} names ${ENVIRONMENT_NAME}`,
      );
    }
    for (const secret of [
      "SUPABASE_PRODUCTION_DB_URL",
      "SUPABASE_PRODUCTION_ACCESS_TOKEN",
      "QA_SANDBOX_SUBJECT_EMAILS_JSON",
      ...SECRETS_ONLY,
      ...PURCHASE_ONLY,
    ])
      if (!allowed.has(secret)) assert.ok(!text.includes(secret), name);
  }
});

test("operations are a closed choice that defaults to migrations and leaves migrations empty", async () => {
  const { workflow } = await load(DEPLOY);
  const { operation, migrations } = workflow.on.workflow_dispatch.inputs;
  assert.equal(operation.type, "choice");
  assert.equal(operation.required, "true");
  assert.equal(operation.default, "migrations");
  // Exactly the operations the planner knows; anything else is refused by the planner too.
  assert.deepEqual(operation.options, [
    "migrations",
    ...Object.keys(WORKFLOW_OPERATIONS),
    QA_OPERATION,
    QA_SECRETS_OPERATION,
    ...Object.keys(ANALYTICS_OPERATIONS),
    ...Object.keys(PURCHASE_OPERATIONS),
  ]);
  const { policy_mode, policy_expected_revision, subjects_sha256 } =
    workflow.on.workflow_dispatch.inputs;
  assert.equal(policy_mode.type, "choice");
  assert.equal(policy_mode.default, "none");
  assert.deepEqual(policy_mode.options, [...POLICY_MODES]);
  for (const input of [policy_expected_revision, subjects_sha256]) {
    assert.equal(input.type, "string");
    assert.equal(input.required, "false");
    assert.equal(input.default, "");
  }
  for (const job of Object.values(workflow.jobs)) {
    assert.equal(job.env.DEPLOY_POLICY_MODE, "${{ inputs.policy_mode }}");
    assert.equal(
      job.env.DEPLOY_POLICY_EXPECTED_REVISION,
      "${{ inputs.policy_expected_revision }}",
    );
    assert.equal(
      job.env.DEPLOY_SUBJECTS_SHA256,
      "${{ inputs.subjects_sha256 }}",
    );
  }
  assert.equal(migrations.required, "false");
  assert.equal(migrations.default, "");
  assert.doesNotMatch(workflow["run-name"], /secrets\.|commit|migrations \}\}/);
  assert.ok(TOOLING_PATHS.includes("scripts/backend/deploy/operations.mjs"));
  assert.ok(
    TOOLING_PATHS.includes("scripts/backend/deploy/sql/role-facts.sql"),
  );
});

test("every operation retains authority checks and uses only its fixed rehearsal path", async () => {
  const { workflow } = await load(DEPLOY);
  const { plan, apply } = workflow.jobs;
  assert.doesNotMatch(plan.if, /operation/);
  assert.equal(
    apply.if,
    "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && ((inputs.mode == 'plan-only' && inputs.operation == 'qa-sandbox-secrets' && startsWith(inputs.qa_stripe_setup, 'preview.')) || inputs.mode == 'apply' || (inputs.mode == 'baseline-only' && (inputs.operation == 'qa-sandbox-functions' || inputs.operation == 'purchase-retry-schedule')) || ((inputs.mode == 'rotate' || inputs.mode == 'disable') && inputs.operation == 'qa-sandbox-secrets') || (inputs.mode == 'rotate' && inputs.operation == 'analytics-subjects-secrets') || (inputs.mode == 'rotate' && inputs.operation == 'purchase-secrets')) && needs.plan.outputs.environment-ready == 'true'",
  );
  for (const [jobName, job] of Object.entries({ plan, apply })) {
    const conditionals = job.steps.filter((step) =>
      /operation|qa_stripe_setup/.test(step.if ?? ""),
    );
    const expected = new Map([
      [
        "denoland/setup-deno",
        "inputs.operation == 'qa-sandbox-functions' || startsWith(inputs.operation, 'analytics-') || startsWith(inputs.operation, 'purchase-functions') || inputs.operation == 'purchase-secrets' || inputs.operation == 'review-signin-function' || inputs.operation == 'purchase-retry-schedule'" +
          (jobName === "apply" ? " || (inputs.operation == 'qa-sandbox-secrets' && inputs.mode != 'disable')" : ""),
      ],
      [
        "Install pinned Supabase CLI (checksum verified)",
        "inputs.operation != 'qa-sandbox-functions'",
      ],
      [
        "Verify pinned Supabase CLI",
        "inputs.operation != 'qa-sandbox-functions'",
      ],
      ...(jobName === "plan"
        ? [
            [
              "Rehearse the exact change on a throwaway database (no production access)",
              "inputs.operation != 'qa-sandbox-functions'",
            ],
            [
              "Verify fixed QA operation and compiler boundary (no production access)",
              "inputs.operation == 'qa-sandbox-functions'",
            ],
          ]
        : [
            [
              "Extract the exact commit and re-verify every hash",
              "inputs.operation != 'qa-sandbox-functions'",
            ],
            [GATE_STEP, GATE_IF],
            [GATE_VALUES_STEP, GATE_VALUES_IF],
            [QA_GATE_STEP, QA_GATE_IF],
            [SETUP_STEP, SETUP_IF],
            ["Apply exactly the planned migrations or operation, then verify read-only", "inputs.qa_stripe_setup == ''"],
            ["Closing record (always; no secret)", "always() && inputs.qa_stripe_setup == ''"],
          ]),
    ]);
    assert.equal(conditionals.length, expected.size);
    for (const step of conditionals) {
      const key = step.uses?.startsWith("denoland/setup-deno@")
        ? "denoland/setup-deno"
        : step.name;
      assert.equal(step.if, expected.get(key), `${jobName}: ${key}`);
      expected.delete(key);
    }
    assert.equal(expected.size, 0);
    for (const step of job.steps.filter((s) => !conditionals.includes(s)))
      assert.ok(
        step.if === undefined || step.if === "always()",
        `${jobName}: ${step.name}`,
      );
    assert.equal(
      job.steps.find((s) => s.uses?.startsWith("denoland/setup-deno@")).with[
        "deno-version"
      ],
      "2.8.3",
    );
    assert.equal(
      job.env.DEPLOY_BASELINE_SHA256,
      "${{ inputs.baseline_sha256 }}",
    );
    assert.equal(
      job.env.SUPABASE_PRODUCTION_PROJECT_REF,
      "${{ vars.SUPABASE_PRODUCTION_PROJECT_REF }}",
    );
    assert.equal(job.env.DEPLOY_MODE, "${{ inputs.mode }}");
    assert.equal(job.env.QA_STRIPE_SETUP, "${{ inputs.qa_stripe_setup }}");
  }
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.qa_stripe_setup, {
    description: "qa-sandbox-secrets only. Use preview.TRUST with plan-only or DIGEST.TRUST with apply. TRUST is the candidate publicTrustSha256. Sets sandbox trial on, Apple backup off. Leave empty for ordinary operations.",
    required: "false", default: "", type: "string",
  });
  const bind = plan.steps.find(s => s.id === "plan").run;
  assert.ok(bind.includes('if [ -n "$QA_STRIPE_SETUP" ]; then\n  node scripts/release/qa-stripe-setup.mjs validate'));
  assert.match(bind, /qa-stripe-prices\.test\.mjs scripts\/release\/qa-stripe-setup\.test\.mjs/);
  assert.ok(bind.indexOf("qa-stripe-setup.mjs validate") < bind.indexOf("deploy.mjs plan --out"));
  const protection = plan.steps.find((s) => s.id === "protection");
  // Every mode but plan-only needs the protected environment ready before approval is requested.
  assert.match(protection.run, /if \[ "\$DEPLOY_MODE" != plan-only \] \|\| \[ -n "\$QA_STRIPE_SETUP" \]; then/);
  assert.match(protection.run, /protection --phase plan --require/);
  const qaRehearsal = plan.steps.findIndex(
    (s) =>
      s.name ===
      "Verify fixed QA operation and compiler boundary (no production access)",
  );
  assert.match(
    plan.steps[qaRehearsal].run,
    /qa-functions\.test\.mjs.*qa-function-bundles\.test\.mjs.*deploy\.test\.mjs/,
  );
  for (const job of [plan, apply]) {
    const derived = job.steps.find((s) =>
      s.run?.includes("deploy.mjs plan --out"),
    );
    assert.match(
      derived.run,
      /--source-dir "\$RUNNER_TEMP\/qa-source" --artifact-dir "\$RUNNER_TEMP\/qa-uploads"/,
    );
  }
  const planOrder = [
    "deploy.mjs plan --out",
    "protection --phase plan",
    "sha256sum -c",
    "replay.sh",
  ].map((needle) =>
    plan.steps.findIndex((s) => (s.run ?? "").includes(needle)),
  );
  assert.ok(
    planOrder.every((i) => i >= 0),
    `plan steps missing: ${planOrder}`,
  );
  assert.deepEqual(
    [...planOrder].sort((a, b) => a - b),
    planOrder,
  );
  const publish = plan.steps.findIndex((s) =>
    s.uses?.startsWith("actions/upload-artifact@"),
  );
  assert.ok(
    publish > planOrder.at(-1) && publish > qaRehearsal,
    "the plan is published after the rehearsal",
  );
  // The apply job: approval readback, re-derived digest, hash re-check, freshness, the one step
  // that both writes and verifies (deploy.mjs apply), then the always-run closing record.
  const applyRuns = apply.steps.map((s) => s.run ?? "");
  for (const needle of [
    "protection --phase apply --require",
    "--expect-digest",
    "--stage full",
    "deploy.mjs freshness --plan",
    "deploy.mjs apply --plan",
    "deploy.mjs final-summary",
  ])
    assert.equal(applyRuns.filter((r) => r.includes(needle)).length, 1, needle);
  const order = ["deploy.mjs freshness --plan", "scripts/release/purchase-gate.mjs check", "deploy.mjs apply --plan"].map(
    (needle) => applyRuns.findIndex((r) => r.includes(needle)),
  );
  assert.deepEqual([...order].sort((a, b) => a - b), order, "freshness, then the purchase gate, then apply");
});

test("the pull-request operation rehearsal has no environment or secret and covers every operation", async () => {
  const { text, workflow } = await load("supabase-operation-rehearsal.yml");
  // workflow_dispatch lets the purchase gate start it on main; it takes no input.
  assert.deepEqual(Object.keys(workflow.on), ["pull_request", "workflow_dispatch"]);
  assert.equal(workflow.on.workflow_dispatch, null);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(Object.keys(workflow.jobs), ["operation-rehearsal"]);
  const job = workflow.jobs["operation-rehearsal"];
  assert.equal(job.environment, undefined);
  assert.equal(job.permissions, undefined);
  assert.doesNotMatch(
    text,
    /secrets\.|SUPABASE_PRODUCTION_DB_URL|id-token|: write\b/,
  );
  assert.equal(job.if, "github.event_name == 'pull_request' || github.event_name == 'workflow_dispatch'");
  // Every registry row (every operation and mode) is rehearsed exactly once, and the secrets
  // operation in each of its writing modes.
  const rows = job.strategy.matrix.include;
  assert.deepEqual(rows.find((row) => row.operation === "qa-sandbox-admit-builds"), {
    operation: "qa-sandbox-admit-builds",
    policy_mode: "none",
    expected_revision: "23",
  });
  const analytics = (row) => Object.hasOwn(ANALYTICS_OPERATIONS, row.operation);
  const purchase = (row) => Object.hasOwn(PURCHASE_OPERATIONS, row.operation);
  assert.deepEqual(
    rows
      .filter((row) => row.operation !== QA_SECRETS_OPERATION && !analytics(row) && !purchase(row))
      .map((row) => resolveOperation(row.operation, row.policy_mode))
      .sort(),
    Object.keys(OPERATIONS).sort(),
  );
  // Each analytics plan rehearses the whole lifecycle; the switch row also builds the bundles.
  assert.deepEqual(
    rows.filter(analytics).map((row) => [row.operation, row.policy_mode, row.mode]),
    [
      [ANALYTICS_SECRETS_OP, "none", "apply"],
      [ANALYTICS_SWITCH_OP, "enable", "apply"],
    ],
  );
  // Each purchase plan rehearses all three purchase operations; the two function rows also build
  // the real purchase and sync-settings bundles through the compiler boundary.
  assert.deepEqual(
    rows.filter(purchase).map((row) => [row.operation, row.policy_mode, row.mode]),
    [
      [PURCHASE_FUNCTIONS_OP, "none", "apply"],
      [PURCHASE_SYNC_OP, "none", "apply"],
      [PURCHASE_SECRETS_OP, "none", "apply"],
      ["purchase-retry-schedule", "none", "apply"],
      [PURCHASE_REVIEW_OP, "none", "apply"],
    ],
  );
  const deno = job.steps.find((s) => s.uses?.startsWith("denoland/setup-deno@"));
  assert.equal(
    deno.if,
    "startsWith(matrix.operation, 'analytics-') || startsWith(matrix.operation, 'purchase-functions') || matrix.operation == 'review-signin-function' || matrix.operation == 'purchase-retry-schedule'",
  );
  assert.ok([PURCHASE_FUNCTIONS_OP, PURCHASE_SYNC_OP].every((name) => name.startsWith("purchase-functions")));
  assert.ok(!PURCHASE_SECRETS_OP.startsWith("purchase-functions"));
  assert.equal(PURCHASE_REVIEW_OP, "review-signin-function");
  assert.deepEqual(PURCHASE_OPERATIONS["purchase-retry-schedule"].modes, ["plan-only", "baseline-only", "apply"]);
  assert.equal(deno.with["deno-version"], "2.8.3");
  assert.deepEqual(
    rows
      .filter((row) => row.operation === QA_SECRETS_OPERATION)
      .map((row) => row.mode),
    ["apply", "rotate", "disable"],
  );
  const plan = job.steps.find((s) => (s.run ?? "").includes("deploy.mjs plan"));
  assert.equal(plan.env.DEPLOY_OPERATION, "${{ matrix.operation }}");
  assert.equal(plan.env.DEPLOY_POLICY_MODE, "${{ matrix.policy_mode }}");
  assert.equal(
    plan.env.DEPLOY_POLICY_EXPECTED_REVISION,
    "${{ matrix.expected_revision }}",
  );
  assert.equal(
    plan.env.DEPLOY_SUBJECTS_SHA256,
    "${{ matrix.subjects_sha256 }}",
  );
  assert.equal(plan.env.DEPLOY_MODE, "${{ matrix.mode || 'plan-only' }}");
  // A synthetic project ref: the rehearsal never reaches a hosted project.
  assert.match(plan.env.SUPABASE_PRODUCTION_PROJECT_REF, /^[a-z]{20}$/);
  assert.match(plan.run, /--source-dir "\$RUNNER_TEMP\/qa-source"/);
  assert.equal(plan.env.DEPLOY_MIGRATIONS, "");
  for (const step of job.steps)
    if (step.run) assert.doesNotMatch(step.run, /\$\{\{/, step.name);
  const replay = job.steps.findIndex((s) =>
    (s.run ?? "").includes("bash scripts/backend/deploy/replay.sh"),
  );
  assert.ok(replay > job.steps.indexOf(plan));
  assert.ok(
    job.steps.some((s) =>
      (s.run ?? "").includes(
        `${CLI_TARBALL_SHA256}  $RUNNER_TEMP/supabase.tgz" | sha256sum -c -`,
      ),
    ),
  );
  // Every action is pinned to the same full commit SHA the production deploy workflow uses.
  const production = (await load(DEPLOY)).workflow;
  const pinned = new Map(
    Object.values(production.jobs)
      .flatMap((j) => j.steps)
      .filter((s) => s.uses)
      .map((s) => s.uses.split("@"))
      .map(([action, sha]) => [action, sha]),
  );
  const uses = job.steps.filter((s) => s.uses).map((s) => s.uses);
  assert.ok(uses.length >= 2);
  for (const ref of uses) {
    assert.match(ref, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, ref);
    const [action, sha] = ref.split("@");
    assert.equal(
      sha,
      pinned.get(action),
      `${action} pin differs from production`,
    );
  }
  // The operation tests run with the other deploy tests on every pull request.
  const foundation = (await load("supabase-deploy.yml")).workflow;
  const tests = foundation.jobs.preview.steps.find((s) =>
    (s.run ?? "").includes("node --test"),
  );
  assert.match(tests.run, /scripts\/backend\/deploy\/operations\.test\.mjs/);
  // A glob covers qa-secrets.test.mjs and qa-secrets-operation.test.mjs (the foundation workflow
  // must never spell a secrets reference, so the file names are not written out).
  assert.ok(
    tests.run.includes('"scripts/backend/deploy/qa-secrets*.test.mjs"'),
  );
});

test("the purchase function rehearsal compiles the real routes with no environment, secret or production access", async () => {
  const { text, workflow } = await load("supabase-purchase-functions-rehearsal.yml");
  assert.deepEqual(Object.keys(workflow.on), ["pull_request", "workflow_dispatch"]);
  assert.equal(workflow.on.workflow_dispatch, null);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  const jobs = Object.values(workflow.jobs);
  assert.equal(jobs.length, 1);
  const [job] = jobs;
  assert.equal(job.environment, undefined);
  assert.equal(job.permissions, undefined);
  assert.equal(job.if, "github.event_name == 'pull_request' || github.event_name == 'workflow_dispatch'");
  assert.doesNotMatch(text, /secrets\.|SUPABASE_PRODUCTION|PROD_|id-token|: write\b/);
  const deno = job.steps.find((s) => s.uses?.startsWith("denoland/setup-deno@"));
  assert.equal(deno.with["deno-version"], "2.8.3");
  const compile = job.steps.find((s) => (s.run ?? "").includes("node --test"));
  assert.equal(compile.env.STILL_PURCHASE_BUNDLE_INTEGRATION, "1");
  assert.match(compile.run, /qa-function-bundles\.test\.mjs/);
  assert.match(compile.run, /purchase-operations\.test\.mjs/);
  // Every action is pinned to the same full commit SHA the production deploy workflow uses.
  const production = (await load(DEPLOY)).workflow;
  const pinned = new Map(
    Object.values(production.jobs)
      .flatMap((j) => j.steps)
      .filter((s) => s.uses)
      .map((s) => s.uses.split("@")),
  );
  for (const ref of job.steps.filter((s) => s.uses).map((s) => s.uses)) {
    const [action, sha] = ref.split("@");
    assert.match(sha, /^[0-9a-f]{40}$/, ref);
    assert.equal(sha, pinned.get(action), `${action} pin differs from production`);
  }
});

test("manual cancellation checks never redeem a slot and scheduled retries have only the relay login", async () => {
  const { workflow, text } = await load("cancellation-relay.yml");
  const job = workflow.jobs.relay;
  assert.deepEqual(Object.keys(workflow.on).sort(), ["schedule", "workflow_dispatch"]);
  assert.equal(job.if, "github.ref == 'refs/heads/main' && (github.event_name == 'workflow_dispatch' || vars.STILL_CANCELLATION_RELAY_ENABLED == 'true')");
  assert.equal(job.environment, "cancellation-relay");
  assert.deepEqual(job.permissions, { actions: "read", contents: "read" });
  assert.deepEqual(workflow.permissions, {});
  assert.equal(job.steps.length, 4);
  const [checkout, gate, testRelay, run] = job.steps;
  assert.match(checkout.uses, /^actions\/checkout@[0-9a-f]{40}$/);
  assert.equal(checkout.with.ref, "${{ github.sha }}");
  assert.equal(checkout.with["persist-credentials"], "false");
  assert.equal(gate.run, "node scripts/release/purchase-gate.mjs protection --environment cancellation-relay");
  assert.equal(gate.if, undefined);
  assert.equal(gate["continue-on-error"], undefined);
  assert.equal(testRelay.run, "python3 -B -m unittest scripts/backend/test_cancellation_relay.py");
  assert.deepEqual(Object.keys(run.env).sort(), ["STILL_CANCELLATION_RELAY_DB_URL", "SUPABASE_PRODUCTION_PROJECT_REF"]);
  assert.equal(run.env.STILL_CANCELLATION_RELAY_DB_URL, "${{ secrets.STILL_CANCELLATION_RELAY_DB_URL }}");
  assert.equal(text.split("secrets.").length, 2);
  assert.equal(run.run.trim(), [
    'if [ "$GITHUB_EVENT_NAME" = schedule ]; then',
    "  python3 -B scripts/backend/cancellation-relay.py apply",
    "else",
    "  python3 -B scripts/backend/cancellation-relay.py check",
    "fi",
  ].join("\n"));
});
