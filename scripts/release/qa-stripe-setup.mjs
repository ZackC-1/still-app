// A narrow alternative to the full QA secrets installer. Never provision credentials,
// export provider values between steps, or give the price parser access to a token.
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  assertSamePlan, canonical, ENVIRONMENT_NAME, readProtection, requireProductionContext, sha256,
} from "../backend/deploy/deploy.mjs";
import { REQUIRED_SECRETS } from "../backend/deploy/qa-functions.mjs";
import {
  assertWritableName, managementApi, offerValueIssues, QA_SECRET_PREFIX, QA_SECRETS_KIND,
  QA_SECRETS_OPERATION, QA_SECRETS_TOKEN_ENV, RECURRING_PRICE_INPUTS, STAGE_PREFIX,
} from "../backend/deploy/qa-secrets.mjs";
import { PRODUCTION_SUPABASE_REF } from "./access-trust.mjs";
import { EXPECTED as REPOSITORY } from "./chrome-release.mjs";
import { parseArgs, runGate } from "./purchase-gate.mjs";
import { qaPricesSha256, runQaStripePrices } from "./qa-stripe-prices.mjs";

const AMOUNT = "STRIPE_PRICE_AMOUNT_MINOR";
const PRICES = [AMOUNT, ...RECURRING_PRICE_INPUTS];
const FLAGS = { TRIAL_ENABLED: "true", APPLE_BACKUP_TRIAL_ENABLED: "false" };
const PINS = ["STRIPE_ACCOUNT_ID", "STRIPE_PRODUCT_ID", "STRIPE_PRICE_ID", "STRIPE_API_VERSION"];
const hosted = name => QA_SECRET_PREFIX + name;
const staged = name => STAGE_PREFIX + name;
const digest = /^[a-f0-9]{64}$/;

class Refusal extends Error {}
function check(condition, code) {
  if (!condition) throw new Refusal("qa-setup-" + code);
}

export function validateSetup(env) {
  if (env.QA_STRIPE_SETUP === "") return "ordinary";
  check(env.DEPLOY_OPERATION === QA_SECRETS_OPERATION && env.DEPLOY_POLICY_MODE === "none" &&
    ["MIGRATIONS", "FUNCTIONS", "BASELINE_SHA256", "SUBJECTS_SHA256", "POLICY_EXPECTED_REVISION"]
      .every(name => env["DEPLOY_" + name] === ""), "operation-invalid");
  check(/^[0-9a-f]{40}$/.test(env.GITHUB_SHA) && env.DEPLOY_SHA === env.GITHUB_SHA &&
    env.SUPABASE_PRODUCTION_PROJECT_REF === PRODUCTION_SUPABASE_REF, "target-invalid");
  const [approval, candidate, ...extra] = (env.QA_STRIPE_SETUP ?? "").split(".");
  check(!extra.length && digest.test(candidate), "approval-invalid");
  if (env.DEPLOY_MODE === "plan-only" && approval === "preview") return "plan";
  check(env.DEPLOY_MODE === "apply" && digest.test(approval), "approval-invalid");
  return "apply";
}

function verifyBaseline(env, secrets) {
  const inventory = new Map(secrets.map(({ name, digest }) => [name, digest]));
  check(REQUIRED_SECRETS.every(name => name === hosted(AMOUNT) || inventory.has(name)), "baseline-missing");
  const kid = env.QA_STAGE_ACCESS_PROOF_KEY_ID;
  const publicKeyHex = env.QA_STAGE_ACCESS_PROOF_PUBLIC_KEY_HEX;
  check(/^[a-z0-9][a-z0-9._-]{0,95}$/.test(kid ?? "") && digest.test(publicKeyHex), "trust-invalid");
  for (const name of [...PINS, "STRIPE_SECRET_API_KEY", "ACCESS_PROOF_KEY_ID", "ACCESS_PROOF_PUBLIC_KEY_HEX"]) {
    const value = env[staged(name)];
    check(value && inventory.get(hosted(name)) === sha256(value), "baseline-mismatch");
  }
  for (const [name, expected] of [[AMOUNT, "999"], ["STRIPE_MONTHLY_PRICE_AMOUNT_MINOR", "99"], ["STRIPE_YEARLY_PRICE_AMOUNT_MINOR", "599"]]) {
    const previous = inventory.get(hosted(name));
    check(!previous || previous === sha256(expected), name === AMOUNT ? "lifetime-amount-mismatch" : "recurring-amount-mismatch");
  }
  for (const name of Object.keys(FLAGS)) {
    const previous = inventory.get(hosted(name));
    check(!previous || [sha256("true"), sha256("false")].includes(previous), "flag-invalid");
  }
  return sha256(JSON.stringify([{ kid, publicKeyHex, environment: "sandbox", purpose: "access" }]));
}

async function checkMappings(env, prices, gate) {
  const proposal = Object.fromEntries(PINS.map(name => [staged(name), env[staged(name)]]));
  Object.assign(proposal, prices);
  const values = name => FLAGS[name] ?? proposal[staged(name)];
  check(PRICES.every(name => prices[staged(name)]) && !offerValueIssues(values).length, "prices-incomplete");
  const results = await gate(parseArgs(["check", "--only", "access-mappings", "--surface", "server",
    "--proposed-mappings-env", STAGE_PREFIX, "--fail-skipped"]), { env: proposal });
  check(results.length === 1 && results[0].name === "access-mappings" && results[0].status === "pass", "mapping-refused");
}

// The receipt is the only output. The workflow supplies the re-derived deployment plan,
// and the QA catalog digest separately authorizes the exact Stripe state for this SHA.
export async function setup({ env, plan, platform = process.platform, fetcher = fetch, gate = runGate }) {
  const mode = validateSetup(env);
  check(mode !== "ordinary", "approval-invalid");
  requireProductionContext(env, platform);
  const repository = env.GITHUB_REPOSITORY;
  check(repository === REPOSITORY.repository && env.GITHUB_REPOSITORY_ID === REPOSITORY.repositoryId &&
    env.GITHUB_WORKFLOW_REF === repository + "/.github/workflows/supabase-production-deploy.yml@refs/heads/main" &&
    env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA && env.GH_TOKEN, "workflow-invalid");
  assertSamePlan(plan, env.EXPECTED_PLAN_DIGEST);
  check(plan.kind === QA_SECRETS_KIND && plan.operation === QA_SECRETS_OPERATION &&
    plan.environment === ENVIRONMENT_NAME && plan.projectRef === env.SUPABASE_PRODUCTION_PROJECT_REF &&
    plan.mode === env.DEPLOY_MODE && plan.revision === env.GITHUB_SHA &&
    plan.workflowRevision === env.GITHUB_SHA, "plan-invalid");
  const protection = await readProtection({ fetchImpl: fetcher, repository, token: env.GH_TOKEN });
  check(protection.ok, "protection-invalid");
  async function requireMain() {
    const response = await fetcher("https://api.github.com/repos/" + repository + "/git/ref/heads/main", {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { Authorization: "Bearer " + env.GH_TOKEN, Accept: "application/vnd.github+json" },
    });
    const tip = response.ok && await response.json();
    check(tip?.ref === "refs/heads/main" && tip.object?.type === "commit" && tip.object.sha === env.GITHUB_SHA, "main-moved");
    return tip.object.sha;
  }
  const mainSha = await requireMain();
  const api = managementApi({ projectRef: plan.projectRef, token: env[QA_SECRETS_TOKEN_ENV], fetchImpl: fetcher });
  const before = await api.list();
  // Compare inside the protected job. Log masking can truncate public fingerprints.
  const [approval, candidate] = env.QA_STRIPE_SETUP.split(".");
  check(verifyBaseline(env, before) === candidate, "candidate-trust-mismatch");
  const expected = new Map(before.map(({ name, digest }) => [name, digest]));
  const ensureUnchanged = async () => {
    check(canonical(await api.list()) === canonical(before), "baseline-changed");
    await requireMain();
  };
  const stripe = async (url, options) => {
    if (options.method !== "GET") {
      check(mode === "apply" && options.method === "POST", "read-only");
      // A partially configured hosted catalog needs a separate review before any new Price.
      check(!expected.has(hosted("STRIPE_MONTHLY_PRICE_ID")) && !expected.has(hosted("STRIPE_YEARLY_PRICE_ID")), "price-conflict");
      await ensureUnchanged();
    }
    return fetcher(url, options);
  };
  const report = await runQaStripePrices({ env, mode, digest: approval, mainSha, fetcher: stripe });
  const receipt = { mode, digest: report.digest, actions: report.actions, candidateTrustMatched: true };
  if (mode === "plan") return receipt;

  check(report.verified && Object.keys(report.staged).length === PRICES.length, "prices-incomplete");
  await checkMappings(env, report.staged, gate);
  const changes = [];
  for (const key of [...PRICES, ...Object.keys(FLAGS)]) {
    const name = hosted(key);
    assertWritableName(name);
    const value = FLAGS[key] ?? report.staged[staged(key)];
    const previous = expected.get(name);
    if (previous === sha256(value)) continue;
    check(!previous || Object.hasOwn(FLAGS, key), "price-conflict");
    changes.push({ name, value });
    expected.set(name, sha256(value));
  }
  await ensureUnchanged();
  if (changes.length) await api.write("POST", changes);
  const after = await api.list();
  check(after.length === expected.size && after.every(row => expected.get(row.name) === row.digest), "readback-mismatch");
  const fingerprint = qaPricesSha256({
    stripeAccountId: env.QA_STAGE_STRIPE_ACCOUNT_ID, stripeProductId: env.QA_STAGE_STRIPE_PRODUCT_ID,
    lifetimePriceId: env.QA_STAGE_STRIPE_PRICE_ID, monthlyPriceId: report.staged.QA_STAGE_STRIPE_MONTHLY_PRICE_ID,
    yearlyPriceId: report.staged.QA_STAGE_STRIPE_YEARLY_PRICE_ID,
  });
  return { ...receipt, verified: true, changed: changes.length, qaPricesSha256: fingerprint };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [command, file, ...extra] = process.argv.slice(2);
    if (command === "validate" && !file) validateSetup(process.env);
    else {
      check(command === "run" && file && !extra.length, "command-invalid");
      const plan = JSON.parse(await readFile(file, "utf8"));
      console.log(JSON.stringify(await setup({ env: process.env, plan })));
    }
  } catch (error) {
    const safe = error instanceof Refusal || error?.message === "qa-stripe-lifetime-amount-mismatch";
    console.error(safe ? error.message : "qa-setup-refused");
    process.exitCode = 1;
  }
}
