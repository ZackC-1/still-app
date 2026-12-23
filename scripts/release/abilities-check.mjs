#!/usr/bin/env node
// Can the release jobs do every step they will be asked to do? Run by
// .github/workflows/abilities-check.yml before a build or a release starts, so a missing key,
// identifier or permission is found while nothing depends on it yet.
//
//   node scripts/release/abilities-check.mjs check --part <part>
//
// Parts, each run in the GitHub environment that holds its keys:
//   payments   payments-catalog: STRIPE_CATALOG_KEY, REVENUECAT_CATALOG_KEY and the live Stripe IDs
//   server     supabase-production: the Stripe keys the production and the test checkout use, and the
//              deploy tokens
//   posthog    posthog-config: POSTHOG_CONFIG_KEY
// The App Store Connect key is checked by release-apple.yml (mode `abilities`), the only workflow
// that may hold it; Chrome and Firefox by the `status` mode of their own release workflows.
//
// Nothing is created or changed. Read permission is one GET. Write permission is an update of an ID
// that does not exist: a key without the permission is refused (401 or 403), and a key with it is
// told the ID was not found, so the request can never change anything. Supabase is checked for read
// only: its deploy job is what proves write.
//
// The output names abilities, outcomes and owner steps. It never prints a key, an identifier, a
// price or an amount.
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { secretsTokenProbe } from "../backend/deploy/analytics-subjects.mjs";
import { REVENUECAT_API, STRIPE_API, serverStripeVersion } from "./purchase-gate.mjs";
import { POSTHOG_HOST, PROJECT_ID } from "./purchase-watch.mjs";

const TIMEOUT_MS = 20_000;
const ENVIRONMENT_PAGE = "GitHub, the still-app repository, Settings, Environments";
/** An ID no provider has issued. */
export const ABSENT = "stillabilitiesprobe0";

const ability = (name, state, note, step) => ({ name, state, note, ...(state === "ok" ? {} : { step }) });

/** One request. Returns { status, body } or { status: 0 } when the provider could not be reached. */
async function request(fetcher, method, url, headers, body) {
  let reply;
  try {
    reply = await fetcher(url, { method, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: "application/json", ...headers }, ...(body === undefined ? {} : { body }) });
  } catch {
    return { status: 0, body: null };
  }
  try {
    return { status: reply.status, body: await reply.json() };
  } catch {
    return { status: reply.status, body: null };
  }
}

const refused = (status) => status === 401 || status === 403;
const RETRY = "Run the check again. If it repeats, the provider is down or the key is wrong.";

function readOutcome(name, reply, step) {
  if (reply.status >= 200 && reply.status < 300) return ability(name, "ok", "read");
  if (refused(reply.status)) return ability(name, "missing", `the key is refused (HTTP ${reply.status})`, step);
  return ability(name, "unknown", reply.status ? `HTTP ${reply.status}` : "no answer", RETRY);
}

// How each provider says "that ID does not exist". A 404 without one of these is a wrong address,
// which proves nothing about the key.
const ABSENT_CODES = ["resource_missing", "not_found"];

/** `reply` answers an update of an ID that does not exist, or a request refused for `missingParameter`. */
export function writeOutcome(name, reply, step, { missingParameter } = {}) {
  if (refused(reply.status)) return ability(name, "missing", `the key may not write (HTTP ${reply.status})`, step);
  const code = reply.body?.error?.code ?? reply.body?.code ?? reply.body?.type;
  const absent = !missingParameter && reply.status === 404 && ABSENT_CODES.includes(code);
  // Stripe omits param when either customer identifier would satisfy the portal request.
  const error = reply.body?.error;
  const incomplete = missingParameter && reply.status === 400 && error?.code === "parameter_missing" &&
    (error.param === missingParameter ||
      (missingParameter === "customer" && error.param == null && error.message === "Must provide customer or customer_account."));
  if (absent || incomplete) return ability(name, "ok", "write allowed; nothing was changed");
  return ability(name, "unknown", reply.status ? `HTTP ${reply.status}` : "no answer", RETRY);
}

const valueAbility = (name, present, where) => ability(name, present ? "ok" : "missing", present ? "set" : "not set", `Set it in ${ENVIRONMENT_PAGE}, ${where}.`);

/** The key named `keyName`. A key of the other mode would pass every request and prove nothing. */
async function stripeAbilities({ env, environment, keyName, mode = "live", fetcher, version, reads, writes }) {
  const key = String(env[keyName] ?? "").trim();
  const stored = valueAbility(keyName, key, `${environment}, secret ${keyName}`);
  if (!key) return [stored];
  if (!new RegExp(`^(?:rk|sk)_${mode}_`).test(key)) return [ability(keyName, "missing", `not a ${mode}-mode key`, `Store the ${mode} restricted key in ${ENVIRONMENT_PAGE}, ${environment}, secret ${keyName}.`)];
  const step = (permission) => `In the Stripe dashboard${mode === "test" ? ", in the test account" : ""}, Developers, API keys, edit the restricted key stored as ${keyName} and set ${permission}.`;
  const headers = { Authorization: `Bearer ${key}`, "Stripe-Version": version };
  const asked = [
    ...reads.map(([name, path, permission]) => request(fetcher, "GET", `${STRIPE_API}${path}`, headers).then((r) => readOutcome(`${keyName}: ${name}`, r, step(permission)))),
    ...writes.map(([name, path, permission, options]) => request(fetcher, "POST", `${STRIPE_API}${path}`, { ...headers, "Content-Type": "application/x-www-form-urlencoded" }, "").then((r) => writeOutcome(`${keyName}: ${name}`, r, step(permission), options))),
  ];
  return [stored, ...(await Promise.all(asked))];
}

/** What the server asks of Stripe to sell, renew, cancel and refund. */
const serverStripe = (mode) => ({
  mode,
  reads: [
    ["read the account", "/account", "the account permission to Read"],
    ["read products", "/products?limit=1", "Products to Read"],
    ["read prices", "/prices?limit=1", "Prices to Read"],
    ["read charges", "/charges?limit=1", "Charges to Read"],
    ["read payments", "/payment_intents?limit=1", "PaymentIntents to Read"],
    ["read subscriptions", "/subscriptions?limit=1", "Subscriptions to Write"],
    ["read invoices", "/invoices?limit=1", "Invoices to Read"],
  ],
  writes: [
    ["change checkouts", `/checkout/sessions/cs_${mode}_${ABSENT}/expire`, "Checkout Sessions to Write"],
    ["change subscriptions", `/subscriptions/sub_${ABSENT}`, "Subscriptions to Write"],
    // No ID to name here: Stripe refuses the request for the customer it leaves out.
    ["open the customer portal", "/billing_portal/sessions", "Customer portal to Write", { missingParameter: "customer" }],
  ],
});
// No job holds a catalog key for the test account, so its one key also creates the test prices.
const TEST_CATALOG = [
  ["change products", `/products/prod_${ABSENT}`, "Products to Write"],
  ["change prices", `/prices/price_${ABSENT}`, "Prices to Write"],
  ["change webhook endpoints", `/webhook_endpoints/we_${ABSENT}`, "Webhook Endpoints to Write"],
  ["change customer portal settings", `/billing_portal/configurations/bpc_${ABSENT}`, "Customer portal to Write"],
];

async function checkPayments({ env, fetcher, version }) {
  const rcKey = String(env.REVENUECAT_CATALOG_KEY ?? "").trim();
  const abilities = [
    ...["STRIPE_LIVE_PRICE_ID", "STRIPE_LIVE_PRODUCT_ID"].map((name) => valueAbility(name, String(env[name] ?? "").trim(), `payments-catalog, secret ${name}`)),
    ...(await stripeAbilities({
      env,
      environment: "payments-catalog",
      keyName: "STRIPE_CATALOG_KEY",
      fetcher,
      version,
      reads: [
        ["read products", "/products?limit=1", "Products to Write"],
        ["read prices", "/prices?limit=1", "Prices to Write"],
        ["read webhook endpoints", "/webhook_endpoints?limit=1", "Webhook Endpoints to Write"],
        ["read customer portal settings", "/billing_portal/configurations?limit=1", "Customer portal to Write"],
      ],
      writes: [
        ["change products", `/products/prod_${ABSENT}`, "Products to Write"],
        ["change prices", `/prices/price_${ABSENT}`, "Prices to Write"],
        ["change webhook endpoints", `/webhook_endpoints/we_${ABSENT}`, "Webhook Endpoints to Write"],
        ["change customer portal settings", `/billing_portal/configurations/bpc_${ABSENT}`, "Customer portal to Write"],
      ],
    })),
    valueAbility("REVENUECAT_CATALOG_KEY", rcKey, "payments-catalog, secret REVENUECAT_CATALOG_KEY"),
  ];

  if (rcKey) {
    const step = "In RevenueCat, Project settings, API keys, edit the V2 key stored as REVENUECAT_CATALOG_KEY and set Project configuration to Read and write.";
    const headers = { Authorization: `Bearer ${rcKey}`, "Content-Type": "application/json" };
    const projects = await request(fetcher, "GET", `${REVENUECAT_API}/v2/projects?limit=100`, headers);
    abilities.push(readOutcome("REVENUECAT_CATALOG_KEY: read the project", projects, step));
    const wanted = String(env.REVENUECAT_PROJECT_ID ?? "").trim();
    const found = (projects.body?.items ?? []).filter((p) => !wanted || p?.id === wanted);
    if (projects.status === 200 && found.length !== 1) abilities.push(ability("RevenueCat project", "missing", `${found.length} projects match`, `Set the variable REVENUECAT_PROJECT_ID in ${ENVIRONMENT_PAGE}, payments-catalog.`));
    if (found.length === 1) {
      const root = `${REVENUECAT_API}/v2/projects/${encodeURIComponent(found[0].id)}`;
      abilities.push(
        ...(await Promise.all([
          ...["apps", "products", "entitlements", "offerings"].map((kind) => request(fetcher, "GET", `${root}/${kind}?limit=1`, headers).then((r) => readOutcome(`REVENUECAT_CATALOG_KEY: read ${kind}`, r, step))),
          ...["products", "entitlements", "offerings", "packages"].map((kind) => request(fetcher, "POST", `${root}/${kind}/${ABSENT}`, headers, JSON.stringify({ display_name: "abilities check" })).then((r) => writeOutcome(`REVENUECAT_CATALOG_KEY: change ${kind}`, r, step))),
        ])),
      );
    }
  }
  return abilities;
}

async function checkServer({ env, fetcher, version }) {
  const value = (name) => String(env[name] ?? "").trim();
  const ref = value("SUPABASE_PRODUCTION_PROJECT_REF");
  const refOk = /^[a-z]{20}$/.test(ref);
  const deploy = value("SUPABASE_PRODUCTION_ACCESS_TOKEN");
  const secrets = value("SUPABASE_QA_SECRETS_ACCESS_TOKEN");
  const read = (token, path) => request(fetcher, "GET", `https://api.supabase.com/v1/projects/${ref}/${path}`, { Authorization: `Bearer ${token}` });
  const replace = (name, access) => `In Supabase, Account, Access Tokens, create a token with ${access} and store it in ${ENVIRONMENT_PAGE}, supabase-production, secret ${name}.`;
  const deployStep = replace("SUPABASE_PRODUCTION_ACCESS_TOKEN", "Edge Functions and Secrets access");
  const secretsStep = replace("SUPABASE_QA_SECRETS_ACCESS_TOKEN", "Secrets access only");
  const [live, sandbox] = [serverStripe("live"), serverStripe("test")];
  const abilities = [
    ...(await stripeAbilities({ env, environment: "supabase-production", keyName: "PROD_STRIPE_SECRET_API_KEY", fetcher, version, ...live })),
    ...(await stripeAbilities({ env, environment: "supabase-production", keyName: "QA_STAGE_STRIPE_SECRET_API_KEY", fetcher, version, ...sandbox, writes: [...sandbox.writes, ...TEST_CATALOG] })),
    ability("SUPABASE_PRODUCTION_PROJECT_REF", refOk ? "ok" : "missing", refOk ? "set" : "not set, or not a project reference", "Set the repository variable SUPABASE_PRODUCTION_PROJECT_REF in GitHub, the still-app repository, Settings, Secrets and variables, Actions, Variables."),
    ...["SUPABASE_PRODUCTION_DB_URL", "SUPABASE_PRODUCTION_ACCESS_TOKEN", "SUPABASE_QA_SECRETS_ACCESS_TOKEN"].map((name) => valueAbility(name, value(name), `supabase-production, secret ${name}`)),
  ];
  if (deploy && refOk)
    abilities.push(
      readOutcome("SUPABASE_PRODUCTION_ACCESS_TOKEN: read the server functions", await read(deploy, "functions"), deployStep),
      readOutcome("SUPABASE_PRODUCTION_ACCESS_TOKEN: read the secret names", await read(deploy, "secrets"), deployStep),
    );
  if (secrets && refOk) {
    abilities.push(readOutcome("SUPABASE_QA_SECRETS_ACCESS_TOKEN: read the secret names", await read(secrets, "secrets"), secretsStep));
    // purchase-secrets refuses a token that reaches functions.
    const name = "SUPABASE_QA_SECRETS_ACCESS_TOKEN: reaches secrets only";
    const issue = await secretsTokenProbe({ fetchImpl: fetcher, projectRef: ref, token: secrets });
    if (issue === null) abilities.push(ability(name, "ok", "the server functions are refused"));
    else if (issue === "secrets_token_too_broad") abilities.push(ability(name, "missing", "it also reaches the server functions", secretsStep));
    else abilities.push(ability(name, "unknown", "no clear answer", RETRY));
  }
  return abilities;
}

async function checkPosthog({ env, fetcher }) {
  const key = String(env.POSTHOG_CONFIG_KEY ?? "").trim();
  const abilities = [valueAbility("POSTHOG_CONFIG_KEY", key, "posthog-config, secret POSTHOG_CONFIG_KEY")];
  if (!key) return abilities;
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const step = (scope) => `In PostHog, Settings, Personal API keys, edit the key stored as POSTHOG_CONFIG_KEY and add the scope ${scope}.`;
  const root = `${POSTHOG_HOST}/api/projects/${PROJECT_ID}`;
  // The scopes the experiment, dashboard and lifecycle jobs use (https://posthog.com/docs/api/scopes).
  const writes = [
    ["feature_flag:write", "feature_flags"],
    ["experiment:write", "experiments"],
    ["dashboard:write", "dashboards"],
    ["insight:write", "insights"],
  ];
  const query = JSON.stringify({ query: { kind: "HogQLQuery", query: "SELECT 1" }, name: "abilities-check" });
  return [
    ...abilities,
    ...(await Promise.all([
      ...writes.map(([scope, path]) => request(fetcher, "PATCH", `${root}/${path}/0/`, headers, "{}").then((r) => writeOutcome(`POSTHOG_CONFIG_KEY: ${scope}`, r, step(scope)))),
      request(fetcher, "POST", `${root}/query/`, headers, query).then((r) => readOutcome("POSTHOG_CONFIG_KEY: query:read", r, step("query:read"))),
    ])),
  ];
}

const PARTS = Object.freeze({ payments: checkPayments, server: checkServer, posthog: checkPosthog });

export async function checkPart(part, { env, fetcher = fetch, version = serverStripeVersion() } = {}) {
  return PARTS[part]({ env, fetcher, version });
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const env = deps.env ?? process.env;
  const out = deps.out ?? process.stdout;
  const err = deps.err ?? process.stderr;
  const [command, flag, part] = argv;
  if (command !== "check" || flag !== "--part" || !Object.hasOwn(PARTS, part ?? "")) {
    err.write(`usage: abilities-check.mjs check --part ${Object.keys(PARTS).join("|")}\n`);
    return 2;
  }
  const abilities = await checkPart(part, { env, fetcher: deps.fetch ?? fetch });
  const gaps = abilities.filter((a) => a.state !== "ok").length;
  out.write(`${abilities.map((a) => `abilities: ${part}: ${a.state.toUpperCase()}: ${a.name} (${a.note})${a.step ? `\n    -> ${a.step}` : ""}`).join("\n")}\n`);
  if (env.GITHUB_STEP_SUMMARY)
    appendFileSync(env.GITHUB_STEP_SUMMARY, `### ${part}: ${gaps ? `${gaps} missing or unknown` : "ready"}\n\n| Ability | Outcome | Owner step |\n|---|---|---|\n${abilities.map((a) => `| ${a.name} | ${a.state} (${a.note}) | ${a.step ?? ""} |`).join("\n")}\n`);
  return gaps ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
