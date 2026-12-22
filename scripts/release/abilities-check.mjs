#!/usr/bin/env node
// Can the release jobs do every step they will be asked to do? Run by
// .github/workflows/abilities-check.yml before a build or a release starts, so a missing key,
// identifier or permission is found while nothing depends on it yet.
//
//   node scripts/release/abilities-check.mjs check --part <part> --receipt <file>
//   node scripts/release/abilities-check.mjs combine --dir <dir> --expect <part>[,<part>]
//
// Parts, each run in the GitHub environment that holds its keys:
//   payments   payments-catalog: STRIPE_CATALOG_KEY, REVENUECAT_CATALOG_KEY and the live Stripe IDs
//   server     supabase-production: the Stripe key production checkout uses, and the deploy token
//   posthog    posthog-config: POSTHOG_CONFIG_KEY
// The App Store Connect key is checked by release-apple.yml (mode `abilities`), the only workflow
// that may hold it; Chrome and Firefox by the `status` mode of their own release workflows.
//
// Nothing is created or changed. Read permission is one GET. Write permission is an update of an ID
// that does not exist: a key without the permission is refused (401 or 403), and a key with it gets
// "not found" or "invalid", so the request can never change anything.
//
// The output names abilities, outcomes and owner steps. It never prints a key, an identifier, a
// price or an amount.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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

export function readOutcome(name, reply, step) {
  if (reply.status >= 200 && reply.status < 300) return ability(name, "ok", "read");
  if (refused(reply.status)) return ability(name, "missing", `the key is refused (HTTP ${reply.status})`, step);
  return ability(name, "unknown", reply.status ? `HTTP ${reply.status}` : "no answer", RETRY);
}

// How each provider says "that ID does not exist". A 404 without one of these is a wrong address,
// which proves nothing about the key.
const ABSENT_CODES = ["resource_missing", "not_found"];

/** `reply` answers an update of an ID that does not exist. */
export function writeOutcome(name, reply, step) {
  if (refused(reply.status)) return ability(name, "missing", `the key may not write (HTTP ${reply.status})`, step);
  const code = reply.body?.error?.code ?? reply.body?.code ?? reply.body?.type;
  if ([400, 409, 422].includes(reply.status) || (reply.status === 404 && ABSENT_CODES.includes(code))) return ability(name, "ok", "write allowed; nothing was changed");
  return ability(name, "unknown", reply.status ? `HTTP ${reply.status}` : "no answer", RETRY);
}

const valueAbility = (name, present, where) => ability(name, present ? "ok" : "missing", present ? "set" : "not set", `Set it in ${ENVIRONMENT_PAGE}, ${where}.`);

async function stripeAbilities({ key, keyName, fetcher, version, reads, writes }) {
  const step = (permission) => `In the Stripe dashboard, Developers, API keys, edit the restricted key stored as ${keyName} and set ${permission}.`;
  const headers = { Authorization: `Bearer ${key}`, "Stripe-Version": version };
  const asked = [
    ...reads.map(([name, path, permission]) => request(fetcher, "GET", `${STRIPE_API}${path}`, headers).then((r) => readOutcome(`${keyName}: ${name}`, r, step(permission)))),
    ...writes.map(([name, path, permission]) => request(fetcher, "POST", `${STRIPE_API}${path}`, { ...headers, "Content-Type": "application/x-www-form-urlencoded" }, "").then((r) => writeOutcome(`${keyName}: ${name}`, r, step(permission)))),
  ];
  return Promise.all(asked);
}

async function checkPayments({ env, fetcher, version }) {
  const abilities = [];
  const stripeKey = String(env.STRIPE_CATALOG_KEY ?? "").trim();
  const rcKey = String(env.REVENUECAT_CATALOG_KEY ?? "").trim();
  abilities.push(valueAbility("STRIPE_CATALOG_KEY", stripeKey, "payments-catalog, secret STRIPE_CATALOG_KEY"));
  abilities.push(valueAbility("REVENUECAT_CATALOG_KEY", rcKey, "payments-catalog, secret REVENUECAT_CATALOG_KEY"));
  for (const name of ["STRIPE_LIVE_PRICE_ID", "STRIPE_LIVE_PRODUCT_ID"]) abilities.push(valueAbility(name, String(env[name] ?? "").trim(), `payments-catalog, secret ${name}`));

  if (stripeKey) {
    abilities.push(
      ...(await stripeAbilities({
        key: stripeKey,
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
    );
  }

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
          ...["products", "entitlements", "offerings", "packages"].map((kind) => request(fetcher, "POST", `${root}/${kind}/${ABSENT}`, headers, "{}").then((r) => writeOutcome(`REVENUECAT_CATALOG_KEY: change ${kind}`, r, step))),
        ])),
      );
    }
  }
  return abilities;
}

async function checkServer({ env, fetcher, version }) {
  const abilities = [];
  const stripeKey = String(env.PROD_STRIPE_SECRET_API_KEY ?? "").trim();
  const token = String(env.SUPABASE_PRODUCTION_ACCESS_TOKEN ?? "").trim();
  const ref = String(env.SUPABASE_PRODUCTION_PROJECT_REF ?? "").trim();
  abilities.push(valueAbility("PROD_STRIPE_SECRET_API_KEY", stripeKey, "supabase-production, secret PROD_STRIPE_SECRET_API_KEY"));
  abilities.push(valueAbility("SUPABASE_PRODUCTION_ACCESS_TOKEN", token, "supabase-production, secret SUPABASE_PRODUCTION_ACCESS_TOKEN"));
  if (stripeKey)
    abilities.push(
      ...(await stripeAbilities({
        key: stripeKey,
        keyName: "PROD_STRIPE_SECRET_API_KEY",
        fetcher,
        version,
        reads: [
          ["read prices", "/prices?limit=1", "Prices to Read"],
          ["read charges", "/charges?limit=1", "Charges to Read"],
          ["read payments", "/payment_intents?limit=1", "PaymentIntents to Read"],
          ["read subscriptions", "/subscriptions?limit=1", "Subscriptions to Write"],
          ["read invoices", "/invoices?limit=1", "Invoices to Read"],
        ],
        writes: [
          ["change checkouts", `/checkout/sessions/cs_live_${ABSENT}/expire`, "Checkout Sessions to Write"],
          ["change subscriptions", `/subscriptions/sub_${ABSENT}`, "Subscriptions to Write"],
          ["open the customer portal", `/billing_portal/sessions`, "Customer portal to Write"],
        ],
      })),
    );
  if (token)
    abilities.push(
      readOutcome(
        "SUPABASE_PRODUCTION_ACCESS_TOKEN: read the server functions",
        /^[a-z]{20}$/.test(ref) ? await request(fetcher, "GET", `https://api.supabase.com/v1/projects/${ref}/functions`, { Authorization: `Bearer ${token}` }) : { status: 0 },
        "In Supabase, Account, Access Tokens, replace the token stored as SUPABASE_PRODUCTION_ACCESS_TOKEN.",
      ),
    );
  return abilities;
}

/** Scopes the experiment, dashboard and lifecycle jobs use (https://posthog.com/docs/api/scopes). */
export const POSTHOG_SCOPES = Object.freeze(["feature_flag:write", "experiment:write", "dashboard:write", "insight:write", "query:read"]);

async function checkPosthog({ env, fetcher }) {
  const key = String(env.POSTHOG_CONFIG_KEY ?? "").trim();
  const abilities = [valueAbility("POSTHOG_CONFIG_KEY", key, "posthog-config, secret POSTHOG_CONFIG_KEY")];
  if (!key) return abilities;
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const step = (scope) => `In PostHog, Settings, Personal API keys, edit the key stored as POSTHOG_CONFIG_KEY and add the scope ${scope}.`;
  const root = `${POSTHOG_HOST}/api/projects/${PROJECT_ID}`;
  const writes = [
    ["feature_flag:write", "feature_flags"],
    ["experiment:write", "experiments"],
    ["dashboard:write", "dashboards"],
    ["insight:write", "insights"],
  ];
  const replies = await Promise.all([
    ...writes.map(([, path]) => request(fetcher, "PATCH", `${root}/${path}/0/`, headers, "{}")),
    request(fetcher, "POST", `${root}/query/`, headers, JSON.stringify({ query: { kind: "HogQLQuery", query: "SELECT 1" }, name: "abilities-check" })),
  ]);
  writes.forEach(([scope], i) => abilities.push(writeOutcome(`POSTHOG_CONFIG_KEY: ${scope}`, replies[i], step(scope))));
  abilities.push(readOutcome("POSTHOG_CONFIG_KEY: query:read", replies.at(-1), step("query:read")));
  return abilities;
}

export const PARTS = Object.freeze({ payments: checkPayments, server: checkServer, posthog: checkPosthog });

export async function checkPart(part, { env, fetcher = fetch, version = serverStripeVersion() } = {}) {
  return PARTS[part]({ env, fetcher, version });
}

export function render(part, abilities) {
  const lines = abilities.map((a) => `abilities: ${part}: ${a.state.toUpperCase()}: ${a.name} (${a.note})${a.step ? `\n    -> ${a.step}` : ""}`);
  return lines.join("\n");
}

/** Every part's receipt as one report. A part with no readable receipt is itself a gap. */
export function combine(dir, expected) {
  const rows = [];
  for (const part of expected) {
    const file = join(dir, `${part}.json`);
    let receipt = null;
    try {
      receipt = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
    } catch {
      // Reported below as a part that did not finish.
    }
    if (!Array.isArray(receipt?.abilities)) rows.push({ part, ...ability("this part", "unknown", "it did not finish", "Open the run's failed job and fix its cause.") });
    else rows.push(...receipt.abilities.map((a) => ({ part, ...a })));
  }
  return { rows, ready: rows.every((r) => r.state === "ok") };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const env = deps.env ?? process.env;
  const out = deps.out ?? process.stdout;
  const err = deps.err ?? process.stderr;
  const at = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  if (argv[0] === "check" && Object.hasOwn(PARTS, at("--part") ?? "") && at("--receipt")) {
    const part = at("--part");
    const abilities = await checkPart(part, { env, fetcher: deps.fetch ?? fetch });
    out.write(`${render(part, abilities)}\n`);
    mkdirSync(dirname(resolve(at("--receipt"))), { recursive: true });
    writeFileSync(at("--receipt"), `${JSON.stringify({ schema: 1, part, abilities }, null, 2)}\n`);
    return abilities.every((a) => a.state === "ok") ? 0 : 1;
  }
  if (argv[0] === "combine" && at("--dir") && at("--expect")) {
    const { rows, ready } = combine(at("--dir"), at("--expect").split(","));
    const table = `| Part | Ability | Outcome | Owner step |\n|---|---|---|---|\n${rows.map((r) => `| ${r.part} | ${r.name} | ${r.state} | ${r.step ?? ""} |`).join("\n")}\n`;
    out.write(`${table}\nabilities: ${ready ? "every ability is ok" : `${rows.filter((r) => r.state !== "ok").length} missing or unknown`}\n`);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `### Abilities: ${ready ? "ready" : "not ready"}\n\n${table}`);
    return ready ? 0 : 1;
  }
  err.write(`usage: abilities-check.mjs check --part ${Object.keys(PARTS).join("|")} --receipt <file> | combine --dir <dir> --expect <part>[,<part>]\n`);
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
