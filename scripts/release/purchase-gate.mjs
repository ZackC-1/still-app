#!/usr/bin/env node
// The purchase gate: one command every release, catalog, secret and portal job runs before it
// changes anything a purchase depends on. Owner rule (21 Dec 2026): purchases must never fail
// because of an agent's release, price, catalog, secret or portal change, and every past buyer keeps
// lifetime access to every Pro feature.
//
//   node scripts/release/purchase-gate.mjs check [--surface <surface>[=<version>]]...
//       [--proposed-sales-body <file>] [--sales-source live|proposed] [--sales-mode on|off]
//       [--proposed-mappings <file>] [--proposed-mappings-env <PREFIX>]
//       [--only <check>[,<check>]] [--advisory <check>]... [--receipt <file>] [--offline]
//
// --offline makes no network request at all: the live sales list, the live body, the provider
// checks and the checkout probe report SKIPPED. Use it on a laptop to check committed files only.
//
// Checks (each one function below, each with fakes in purchase-gate.test.mjs):
//   sales-list        production sells and admits every version on the reviewed list
//                     (sales-admission.mjs live --all-listed), plus each --surface's version, and the
//                     list is within the 32-entry cap. With --sales-source proposed the committed
//                     production-sales-policy body (or --proposed-sales-body) is checked instead of
//                     the live one, so a job that is about to fix the live list is not blocked by it.
//   shipped-grammars  every client that may be installed today can parse the live and proposed
//                     production sales bodies: the TypeScript product-policy grammar is taken from git
//                     at every paid version.json revision and every later grammar change, and the
//                     Swift grammar's closed sets are compared with the TypeScript twin at the same
//                     commit (the shared vectors pin the two to identical verdicts). A new offer id
//                     that shipped clients reject is refused here.
//   access-mappings   the customer-protection coverage check, and, for proposed values, the server's
//                     own parsers (purchase-gate-parsers.ts under Deno) plus "every registered product
//                     is still mapped".
//   stripe            read-only, needs STRIPE_CATALOG_KEY and the live IDs (STRIPE_LIVE_PRICE_ID,
//                     STRIPE_LIVE_PRODUCT_ID, optional STRIPE_RETIRED_PRICE_IDS): the configured price
//                     and product exist and are active, and every registered retired price is still
//                     retrievable.
//   revenuecat        read-only, needs REVENUECAT_CATALOG_KEY: every registered product is attached to
//                     its entitlement.
//   apple-iap         read-only, needs ASC_ISSUER_ID, ASC_KEY_ID, ASC_PRIVATE_KEY: still_pro_v3 is
//                     APPROVED in App Store Connect.
//   checkout-probe    an unauthenticated POST to the production create-web-checkout route answers 401
//                     (the route is deployed and refuses anonymous callers; nothing is written).
//
// A provider check whose credentials are absent reports SKIPPED with the reason; it never passes
// silently and never fails the gate. Any FAIL exits 1 with its refusal code; usage errors exit 2.
// Output is identifiers and outcomes only (the repository and its workflow logs are public): no
// price, count, live payment ID, key or provider response body is ever printed.
// See docs/release/purchase-gate.md.

import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PRODUCTION_SUPABASE_ORIGIN } from "./access-trust.mjs";
import { APP, checkKeyValues, createAscClient, makeToken, pickIap } from "./apple-store.mjs";
import { checkCoverage, identifiersFromSources, identifiersFromTemplates, loadRegistry, templateFiles } from "./customer-protection.mjs";
import { BUILD_PATTERN, describeMissing, liveListedReport, liveSalesProblems, missingFrom, POLICY_PATH } from "./sales-admission.mjs";
import { MAX_SALES_BUILDS, PAID_HISTORY_EXEMPT, PRODUCTION_SALES_BUILDS, SALES_SURFACES } from "./sales-list.mjs";
import { committedRevisions, parseVersions, readVersions, ROOT } from "./version.mjs";

export const CHECKS = Object.freeze(["sales-list", "shipped-grammars", "access-mappings", "stripe", "revenuecat", "apple-iap", "checkout-probe"]);
export const GRAMMAR_PATHS = Object.freeze({
  ts: "packages/shared-types/src/product-policy.ts",
  swift: "apps/apple/StillKit/Sources/StillKit/ProductPolicy.swift",
});
export const CHECKOUT_ROUTE = "create-web-checkout";
export const STRIPE_API = "https://api.stripe.com/v1";
export const REVENUECAT_API = "https://api.revenuecat.com";
/** A list this close to the cap needs the retirement procedure soon; reported, not refused. */
export const SALES_LIST_WARN_AT = MAX_SALES_BUILDS - 4;
const TIMEOUT_MS = 15_000;

// ── Results ─────────────────────────────────────────────────────────────────────────────────────

/** { name, status: pass|fail|skipped|warn, problems: [{code, detail}], notes: [string] } */
export function result(name, problems = [], notes = []) {
  return { name, status: problems.length ? "fail" : "pass", problems, notes };
}
export function skipped(name, reason) {
  return { name, status: "skipped", problems: [], notes: [reason] };
}
const problem = (code, detail) => ({ code, detail });

// ── Shared reads ────────────────────────────────────────────────────────────────────────────────

/**
 * A fetch that asks the product-policy function once per run and replays the bytes, so the sales
 * list check (through sales-admission.mjs) and the grammar check read exactly the same live body.
 */
export function cachingPolicyFetch(fetcher = fetch) {
  let cached = null;
  const wrapped = async (url, init) => {
    if (String(url).endsWith(POLICY_PATH)) {
      if (!cached) {
        cached = (async () => {
          const reply = await fetcher(url, init);
          return { status: reply.status, bytes: new Uint8Array(await reply.arrayBuffer()) };
        })();
      }
      const { status, bytes } = await cached;
      return new Response(bytes.slice(), { status, headers: { "Content-Type": "application/json" } });
    }
    return fetcher(url, init);
  };
  wrapped.liveBody = async (origin) => {
    try {
      const reply = await wrapped(new URL(POLICY_PATH, origin), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ namespace: "sales", environment: "production" }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (reply.status !== 200) return null;
      return new Uint8Array(await reply.arrayBuffer());
    } catch {
      return null;
    }
  };
  return wrapped;
}

/** The committed production-sales-policy body for `mode`, rendered exactly as the apply renders it. */
export async function committedSalesBody(mode, revision) {
  // Lazy, as in sales-admission.mjs: the backend tooling is not part of the Firefox source bundle.
  const { PRODUCTION_SALES_TEMPLATES, renderSalesBody } = await import("../backend/deploy/operations.mjs");
  return new TextEncoder().encode(renderSalesBody(PRODUCTION_SALES_TEMPLATES[mode], revision));
}

// ── a. Sales list ───────────────────────────────────────────────────────────────────────────────

/**
 * @param {{ fetcher, origin?, builds?, versions?, surfaces?: {surface, build?}[],
 *   source?: "live"|"proposed", proposedBodies?: {label, bytes}[], salesMode?: "on"|"off" }} input
 */
export async function checkSalesList({ fetcher, origin = PRODUCTION_SUPABASE_ORIGIN, builds = PRODUCTION_SALES_BUILDS, versions, surfaces = [], source = "live", proposedBodies = [], salesMode = "on" }) {
  const problems = [];
  const notes = [];
  if (builds.length > MAX_SALES_BUILDS) problems.push(problem("sales-list-over-cap", `the reviewed list holds ${builds.length} entries; production accepts at most ${MAX_SALES_BUILDS}`));
  else if (builds.length >= SALES_LIST_WARN_AT) notes.push(`the reviewed list is ${MAX_SALES_BUILDS - builds.length} entries from its cap; plan a retirement (docs/release/production-sales-policy.md)`);
  const required = surfaces.map(({ surface, build }) => ({ surface, build: build ?? versions?.[SALES_SURFACES[surface]] }));
  if (source === "proposed") {
    if (salesMode === "off") {
      notes.push("an off policy stops new sales on purpose; admission is not checked for it");
      return result("sales-list", problems, notes);
    }
    for (const { label, bytes } of proposedBodies) {
      let body;
      try {
        body = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        problems.push(problem("proposed-body-unreadable", `${label} is not JSON`));
        continue;
      }
      if (body?.salesEnabled !== true) problems.push(problem("proposed-body-sales-off", `${label} does not enable sales`));
      const missing = missingFrom([...builds, ...required], body?.builds);
      if (missing.length) problems.push(problem("proposed-body-drops-listed", `${label} does not admit ${describeMissing(missing)}`));
      if (Array.isArray(body?.builds) && body.builds.length > MAX_SALES_BUILDS) problems.push(problem("sales-list-over-cap", `${label} lists more than ${MAX_SALES_BUILDS} builds`));
    }
    if (!proposedBodies.length) problems.push(problem("proposed-body-missing", "no proposed sales body to check"));
    return result("sales-list", problems, notes);
  }
  const { revision, problems: listed } = await liveListedReport(origin, builds, fetcher);
  for (const text of listed) problems.push(problem(salesCode(text), text));
  if (required.length && versions) {
    const surfaceProblems = await liveSalesProblems(origin, { ...versions, paidTier: true }, fetcher, required);
    for (const text of surfaceProblems) if (!listed.includes(text)) problems.push(problem(salesCode(text, "sales-surface-not-admitted"), text));
  }
  if (revision !== null) notes.push(`live sales revision ${revision}`);
  return result("sales-list", problems, notes);
}

function salesCode(text, notAdmitted = "sales-list-not-admitted") {
  if (/ does not admit /.test(text)) return notAdmitted;
  if (/^sales are off /.test(text)) return "sales-off";
  return "sales-list-unreadable";
}

// ── b. Shipped clients' grammar ────────────────────────────────────────────────────────────────

const gitText = (root, args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

/**
 * Commits whose product-policy grammar may be inside a client someone has installed: every paid,
 * non-exempt version.json revision, every later commit that changed either grammar file, and HEAD
 * (the next release). Throws on a shallow clone (committedRevisions does).
 */
export function shippedGrammarCommits(root = ROOT) {
  const paid = committedRevisions("version.json", root)
    .filter(({ hash, text }) => parseVersions(text).paidTier && !PAID_HISTORY_EXEMPT.includes(hash))
    .map(({ hash }) => hash);
  if (!paid.length) return ["HEAD"];
  const later = gitText(root, ["log", "--full-history", "--format=%H", `${paid[0]}..HEAD`, "--", GRAMMAR_PATHS.ts, GRAMMAR_PATHS.swift]).split("\n").filter(Boolean);
  return [...new Set([...paid, ...later, "HEAD"])];
}

/** The blob id of `path` at `commit`, or null when the file is absent there. */
function blobAt(root, commit, path) {
  try {
    return gitText(root, ["rev-parse", `${commit}:${path}`]).trim();
  } catch {
    return null;
  }
}

/** Import one committed revision of product-policy.ts, compiled with Node's own TypeScript stripper. */
export async function loadTsGrammar(source, workDir, name) {
  if (/^\s*import\s/m.test(source)) throw new Error("this grammar revision imports other modules; it cannot be checked in isolation");
  const emit = process.emitWarning;
  let code;
  try {
    process.emitWarning = () => {}; // stripTypeScriptTypes is experimental and says so on every call
    code = stripTypeScriptTypes(source, { mode: "transform" });
  } finally {
    process.emitWarning = emit;
  }
  const file = join(workDir, `${name}.mjs`);
  writeFileSync(file, code);
  return import(pathToFileURL(file).href);
}

/** The closed sets a Swift ProductPolicy revision declares, or null when one cannot be read. */
export function swiftGrammarSets(source) {
  const int = (name) => Number(new RegExp(`static let ${name}\\s*=\\s*(\\d+)`).exec(source)?.[1] ?? NaN);
  const list = (name) => {
    const m = new RegExp(`static let ${name}(?:\\s*:\\s*\\[String\\])?\\s*=\\s*\\[([^\\]]*)\\]`).exec(source);
    return m ? [...m[1].matchAll(/"([^"]*)"/g)].map((x) => x[1]) : null;
  };
  const envelope = list("envelopeFields");
  const salesExtra = /static let salesFields\s*=\s*envelopeFields\s*\+\s*\[([^\]]*)\]/.exec(source);
  const sets = {
    schema: int("schema"),
    maxBytes: int("maxBytes"),
    maxBuilds: int("maxBuilds"),
    maxDepth: int("maxDepth"),
    environments: list("environments"),
    surfaces: list("surfaces"),
    salesChannels: list("salesChannels"),
    salesOffers: list("salesOffers"),
    salesFields: envelope && salesExtra ? [...envelope, ...[...salesExtra[1].matchAll(/"([^"]*)"/g)].map((x) => x[1])] : null,
  };
  return Object.values(sets).some((v) => v === null || Number.isNaN(v)) ? null : sets;
}

/** The same closed sets from a loaded TypeScript grammar module. */
export function tsGrammarSets(grammar) {
  return {
    schema: grammar.PRODUCT_POLICY_SCHEMA,
    maxBytes: grammar.PRODUCT_POLICY_MAX_BYTES,
    maxBuilds: grammar.PRODUCT_POLICY_MAX_BUILDS,
    maxDepth: grammar.PRODUCT_POLICY_MAX_DEPTH,
    environments: [...grammar.PRODUCT_POLICY_ENVIRONMENTS],
    surfaces: [...grammar.PRODUCT_POLICY_SURFACES],
    salesChannels: [...grammar.SALES_CHANNELS],
    salesOffers: [...grammar.SALES_OFFERS],
    salesFields: Object.keys(grammar.SALES_POLICY_FIELDS),
  };
}

/** Parse `bytes` with one grammar: null when accepted, else the refusal kind. */
export function grammarVerdict(grammar, bytes) {
  try {
    grammar.parseProductPolicy("sales", bytes);
    return null;
  } catch (error) {
    return error?.kind ?? "invalid";
  }
}

/**
 * @param {{ bodies: {label, bytes}[], revisions: {commit, ts: string|null, swift: string|null, tsBlob, swiftBlob}[],
 *   load: (source, name) => Promise<grammar> }} input
 */
export async function checkShippedGrammars({ bodies, revisions, load }) {
  const problems = [];
  const notes = [];
  if (!bodies.length) return skipped("shipped-grammars", "no sales body could be read to check");
  const grammars = new Map();
  const pairs = new Set();
  for (const { commit, ts, swift, tsBlob, swiftBlob } of revisions) {
    const short = commit === "HEAD" ? "HEAD" : commit.slice(0, 8);
    if (ts === null) {
      problems.push(problem("grammar-unreadable", `${GRAMMAR_PATHS.ts} is missing at ${short}`));
      continue;
    }
    if (!grammars.has(tsBlob)) {
      try {
        grammars.set(tsBlob, { grammar: await load(ts, `grammar-${tsBlob}`), first: short });
      } catch (error) {
        grammars.set(tsBlob, { error: error.message, first: short });
      }
    }
    const entry = grammars.get(tsBlob);
    if (entry.error) {
      problems.push(problem("grammar-unreadable", `the grammar at ${short} could not be loaded: ${entry.error}`));
      continue;
    }
    const pair = `${tsBlob} ${swiftBlob}`;
    if (pairs.has(pair)) continue;
    pairs.add(pair);
    if (swift === null) {
      problems.push(problem("swift-grammar-unreadable", `${GRAMMAR_PATHS.swift} is missing at ${short}`));
      continue;
    }
    const swiftSets = swiftGrammarSets(swift);
    if (!swiftSets) problems.push(problem("swift-grammar-unreadable", `the Swift grammar's closed sets could not be read at ${short}`));
    else if (JSON.stringify(swiftSets) !== JSON.stringify(tsGrammarSets(entry.grammar)))
      problems.push(problem("swift-grammar-drift", `the Swift and TypeScript grammars declare different closed sets at ${short}`));
  }
  for (const [, entry] of grammars) {
    if (entry.error) continue;
    for (const { label, bytes } of bodies) {
      const verdict = grammarVerdict(entry.grammar, bytes);
      if (verdict) problems.push(problem("shipped-grammar-refuses", `clients built at ${entry.first} (and later until the grammar changed) refuse the ${label} (${verdict}); every sale on them would be refused`));
    }
  }
  notes.push(`${grammars.size} distinct grammar revision(s) across ${revisions.length} shipped or pending commit(s); ${bodies.map((b) => b.label).join(", ")}`);
  return result("shipped-grammars", problems, notes);
}

/** Read every grammar revision a shipped or pending client may hold, from git. */
export function readGrammarRevisions(root = ROOT) {
  return shippedGrammarCommits(root).map((commit) => {
    const tsBlob = blobAt(root, commit, GRAMMAR_PATHS.ts);
    const swiftBlob = blobAt(root, commit, GRAMMAR_PATHS.swift);
    return {
      commit,
      tsBlob,
      swiftBlob,
      ts: tsBlob ? gitText(root, ["cat-file", "blob", tsBlob]) : null,
      swift: swiftBlob ? gitText(root, ["cat-file", "blob", swiftBlob]) : null,
    };
  });
}

// ── c. Access mappings ─────────────────────────────────────────────────────────────────────────

/** Proposed values from a JSON file or from PREFIX<NAME> environment variables. Never printed. */
export const MAPPING_NAMES = Object.freeze([
  "ACCESS_PROVIDER_PRODUCTS_JSON",
  "ACCESS_APPLE_PRODUCTS_JSON",
  "STRIPE_PRICE_ID",
  "STRIPE_PRODUCT_ID",
  "STRIPE_API_VERSION",
  "STRIPE_ACCOUNT_ID",
  "REVENUECAT_PROJECT_ID",
  "WEB_RETURN_ORIGIN",
  "WEB_RETURN_PATHS_JSON",
]);
export function proposedFromEnv(env, prefix) {
  const values = {};
  for (const name of MAPPING_NAMES) {
    const value = env[`${prefix}${name}`];
    if (typeof value === "string" && value.trim() !== "") values[name] = value;
  }
  return Object.keys(values).length ? values : null;
}

/** Run purchase-gate-parsers.ts under Deno with the proposed values on stdin. */
export function denoParsers(root = ROOT, command = "deno") {
  return (values) =>
    new Promise((resolvePromise, reject) => {
      const child = spawn(command, ["run", "--config", "supabase/functions/deno.json", "--frozen", "--no-prompt", "--quiet", "scripts/release/purchase-gate-parsers.ts"], {
        cwd: root,
        stdio: ["pipe", "pipe", "ignore"],
      });
      let out = "";
      child.on("error", (error) => reject(new Error(error.code === "ENOENT" ? "deno is not installed" : "deno could not start")));
      child.stdout.on("data", (chunk) => (out += chunk));
      child.on("close", (code) => {
        try {
          if (code !== 0) throw new Error();
          const { checks } = JSON.parse(out.trim().split("\n").at(-1));
          if (!Array.isArray(checks)) throw new Error();
          resolvePromise(checks);
        } catch {
          reject(new Error(`the server parsers did not run (exit ${code})`));
        }
      });
      child.stdin.end(JSON.stringify(values));
    });
}

const PARSER_CODES = Object.freeze({
  "provider-mappings-parse": "mapping-parse-refused",
  "apple-products-parse": "apple-products-refused",
  "checkout-bindings": "checkout-bindings-refused",
});

function listOf(value) {
  if (Array.isArray(value)) return value.map(String);
  const text = String(value ?? "").trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    try {
      return JSON.parse(text).map(String);
    } catch {
      return [text];
    }
  }
  return text.split(/[\s,]+/).filter(Boolean);
}

/** Registered products that `mappingText` no longer maps (identifiers only). */
export function unmappedRegistered(registry, mappingText, priceId, retiredPriceIds = []) {
  let entries;
  try {
    entries = JSON.parse(mappingText);
  } catch {
    return ["(the proposed mapping is not JSON)"];
  }
  if (!Array.isArray(entries)) return ["(the proposed mapping is not a list)"];
  const mapped = new Set(entries.map((e) => String(e?.store_identifier ?? "").toLowerCase()));
  const stripeMapped = new Set(entries.filter((e) => e?.store === "stripe").map((e) => String(e?.store_identifier ?? "")));
  const missing = [];
  for (const item of registry.items) {
    if (item.provider !== "revenuecat" || item.kind !== "product") continue;
    if (item.identifier) {
      if (!mapped.has(item.identifier.toLowerCase())) missing.push(item.identifier);
    } else if (item.stores?.includes("stripe")) {
      if (priceId && !stripeMapped.has(priceId)) missing.push(`${item.logical_name} (the configured Stripe price)`);
      for (const id of new Set([...(item.retired_live_ids ?? []), ...retiredPriceIds]))
        if (!stripeMapped.has(id)) missing.push(`${item.logical_name} (a retired Stripe price)`);
    }
  }
  return missing;
}

/**
 * @param {{ registry, coverage: () => {identifier, field, source}[], proposed: object|null,
 *   runParsers: (values) => Promise<{name, pass}[]>, retiredPriceIds?: string[] }} input
 */
export async function checkAccessMappings({ registry, coverage, proposed, runParsers, retiredPriceIds = [] }) {
  const problems = [];
  const notes = [];
  const missing = coverage();
  for (const m of missing) problems.push(problem("coverage-missing", `${m.identifier} (${m.field} in ${m.source}) is not in config/protected-purchases.json`));
  if (!missing.length) notes.push("every product the server and apps recognise is registered");
  if (!proposed) {
    notes.push("no proposed mapping values; the server parsers were not dry-run");
    return result("access-mappings", problems, notes);
  }
  const hasMapping = Boolean(proposed.ACCESS_PROVIDER_PRODUCTS_JSON);
  const hasPrice = Boolean(proposed.STRIPE_PRICE_ID);
  if (hasMapping !== hasPrice || (hasPrice && !proposed.STRIPE_PRODUCT_ID))
    problems.push(problem("mapping-pair-incomplete", "ACCESS_PROVIDER_PRODUCTS_JSON, STRIPE_PRICE_ID and STRIPE_PRODUCT_ID are changed together or not at all: the server binds the mapping to the price, and the value not proposed here cannot be read"));
  let checks = [];
  try {
    checks = await runParsers(proposed);
  } catch (error) {
    problems.push(problem("mapping-dry-run-unavailable", `${error.message}; the proposed values cannot be shown to parse`));
  }
  for (const { name, pass } of checks) if (!pass) problems.push(problem(PARSER_CODES[name] ?? "mapping-parse-refused", `the production server's parser refuses the proposed values (${name})`));
  if (hasMapping) {
    const retired = [...retiredPriceIds, ...listOf(proposed.STRIPE_RETIRED_PRICE_IDS)];
    for (const id of unmappedRegistered(registry, proposed.ACCESS_PROVIDER_PRODUCTS_JSON, proposed.STRIPE_PRICE_ID, retired))
      problems.push(problem("mapping-missing-protected-product", `${id} is no longer mapped; its past buyers would lose access`));
  }
  if (checks.length) notes.push(`server parsers: ${checks.map((c) => `${c.name} ${c.pass ? "accepts" : "refuses"}`).join(", ")}`);
  return result("access-mappings", problems, notes);
}

export function defaultCoverage(root = ROOT) {
  return () => checkCoverage(loadRegistry(), [...identifiersFromSources((p) => readFileSync(join(root, p), "utf8")), ...identifiersFromTemplates(templateFiles(root))]);
}

// ── d. Providers (read-only) ───────────────────────────────────────────────────────────────────

/** The Stripe API version the production server pins, read from its source. */
export function serverStripeVersion(root = ROOT) {
  const m = /export const STRIPE_API_VERSION = "([^"]+)"/.exec(readFileSync(join(root, "supabase/functions/_shared/managed-checkout.ts"), "utf8"));
  if (!m) throw new Error("STRIPE_API_VERSION not found in managed-checkout.ts");
  return m[1];
}

async function readJson(fetcher, url, headers) {
  let reply;
  try {
    reply = await fetcher(url, { method: "GET", headers: { Accept: "application/json", ...headers }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    return { error: "unreachable" };
  }
  if (reply.status === 404) return { missing: true, status: 404 };
  if (!reply.ok) return { error: `HTTP ${reply.status}`, status: reply.status };
  try {
    return { body: await reply.json(), status: reply.status };
  } catch {
    return { error: "unreadable answer" };
  }
}

/**
 * The live Stripe IDs, which are never committed. Catalog jobs hold them as STRIPE_LIVE_PRICE_ID,
 * STRIPE_LIVE_PRODUCT_ID and STRIPE_RETIRED_PRICE_IDS (payments-catalog environment); the production
 * deploy holds the same values as its PROD_* staged secrets, which only that workflow may name.
 */
export function liveStripeIds(env) {
  const pick = (...names) => names.map((n) => String(env[n] ?? "").trim()).find(Boolean) ?? "";
  return {
    price: pick("STRIPE_LIVE_PRICE_ID", "PROD_STRIPE_PRICE_ID"),
    product: pick("STRIPE_LIVE_PRODUCT_ID", "PROD_STRIPE_PRODUCT_ID"),
    retired: listOf(pick("STRIPE_RETIRED_PRICE_IDS", "PROD_STRIPE_RETIRED_PRICE_IDS")),
  };
}

const STRIPE_ID = { price: /^price_[A-Za-z0-9]{1,200}$/, prod: /^prod_[A-Za-z0-9]{1,200}$/ };

/** https://docs.stripe.com/api/prices/retrieve and https://docs.stripe.com/api/products/retrieve */
export async function checkStripe({ env, fetcher, registry, stripeVersion }) {
  const key = String(env.STRIPE_CATALOG_KEY ?? "").trim();
  if (!key) return skipped("stripe", "STRIPE_CATALOG_KEY is not set");
  const { price, product, retired: retiredFromEnv } = liveStripeIds(env);
  if (!price || !product) return skipped("stripe", "STRIPE_LIVE_PRICE_ID and STRIPE_LIVE_PRODUCT_ID are not both set");
  const problems = [];
  if (!STRIPE_ID.price.test(price) || !STRIPE_ID.prod.test(product)) return result("stripe", [problem("stripe-config-invalid", "the configured Stripe price or product ID is not a Stripe ID")]);
  const headers = { Authorization: `Bearer ${key}`, ...(stripeVersion ? { "Stripe-Version": stripeVersion } : {}) };
  const priceRead = await readJson(fetcher, `${STRIPE_API}/prices/${price}`, headers);
  if (priceRead.missing) problems.push(problem("stripe-price-missing", "the configured price does not exist"));
  else if (priceRead.error) problems.push(problem("stripe-unreadable", `the configured price could not be read (${priceRead.error})`));
  else {
    const p = priceRead.body;
    if (p?.object !== "price" || p.active !== true) problems.push(problem("stripe-price-inactive", "the configured price is not active"));
    if (p?.product !== product) problems.push(problem("stripe-product-mismatch", "the configured price belongs to another product"));
    if (p?.type !== "one_time") problems.push(problem("stripe-price-not-one-time", "the configured price is not a one-time price"));
    if (p?.livemode !== true) problems.push(problem("stripe-price-not-live", "the configured price is not a live-mode price"));
  }
  const productRead = await readJson(fetcher, `${STRIPE_API}/products/${product}`, headers);
  if (productRead.missing) problems.push(problem("stripe-product-missing", "the configured product does not exist"));
  else if (productRead.error) problems.push(problem("stripe-unreadable", `the configured product could not be read (${productRead.error})`));
  else if (productRead.body?.object !== "product" || productRead.body.active !== true) problems.push(problem("stripe-product-inactive", "the configured product is not active"));
  const priceItem = registry.items.find((i) => i.provider === "stripe" && i.kind === "price");
  const productItem = registry.items.find((i) => i.provider === "stripe" && i.kind === "product");
  const products = new Set([product, ...(productItem?.retired_live_ids ?? [])]);
  const retired = [...new Set([...(priceItem?.retired_live_ids ?? []), ...retiredFromEnv])].filter((id) => id !== price);
  for (const [index, id] of retired.entries()) {
    const label = `retired price ${index + 1} of ${retired.length}`;
    if (!STRIPE_ID.price.test(id)) {
      problems.push(problem("stripe-config-invalid", `${label} is not a Stripe price ID`));
      continue;
    }
    const read = await readJson(fetcher, `${STRIPE_API}/prices/${id}`, headers);
    if (read.missing) problems.push(problem("stripe-retired-price-missing", `${label} can no longer be retrieved`));
    else if (read.error) problems.push(problem("stripe-unreadable", `${label} could not be read (${read.error})`));
    else if (!products.has(read.body?.product)) problems.push(problem("stripe-retired-price-moved", `${label} belongs to an unregistered product`));
  }
  return result("stripe", problems, [`configured price and product read; ${retired.length} retired price(s) checked`]);
}

/** Follow RevenueCat v2 list pages (`next_page`, same origin only, at most 20 pages). */
async function rcList(fetcher, path, headers) {
  const items = [];
  let next = path;
  for (let page = 0; next; page += 1) {
    if (page >= 20) return { error: "too many pages" };
    if (!next.startsWith("/v2/")) return { error: "RevenueCat pointed to another address" };
    const read = await readJson(fetcher, `${REVENUECAT_API}${next}`, headers);
    if (read.error || read.missing) return { error: read.error ?? "HTTP 404" };
    if (!Array.isArray(read.body?.items)) return { error: "unreadable answer" };
    items.push(...read.body.items);
    next = typeof read.body.next_page === "string" && read.body.next_page ? read.body.next_page : null;
  }
  return { items };
}

/**
 * https://www.revenuecat.com/docs/api-v2/project (GET /v2/projects) and
 * https://www.revenuecat.com/docs/api-v2/entitlement (GET /v2/projects/{id}/entitlements,
 * GET /v2/projects/{id}/entitlements/{id}/products). Needs the project_configuration
 * projects:read and entitlements:read permissions.
 */
export async function checkRevenueCat({ env, fetcher, registry }) {
  const key = String(env.REVENUECAT_CATALOG_KEY ?? "").trim();
  if (!key) return skipped("revenuecat", "REVENUECAT_CATALOG_KEY is not set");
  const headers = { Authorization: `Bearer ${key}` };
  const problems = [];
  const projects = await rcList(fetcher, "/v2/projects?limit=100", headers);
  if (projects.error) return result("revenuecat", [problem("revenuecat-unreadable", `projects could not be listed (${projects.error})`)]);
  const wanted = String(env.REVENUECAT_PROJECT_ID ?? "").trim();
  const candidates = wanted ? projects.items.filter((p) => p?.id === wanted) : projects.items;
  if (candidates.length !== 1)
    return result("revenuecat", [problem("revenuecat-project-ambiguous", `expected exactly one project${wanted ? " with the configured ID" : " for this key"}, found ${candidates.length}`)]);
  const project = encodeURIComponent(candidates[0].id);
  const entitlements = await rcList(fetcher, `/v2/projects/${project}/entitlements?limit=100`, headers);
  if (entitlements.error) return result("revenuecat", [problem("revenuecat-unreadable", `entitlements could not be listed (${entitlements.error})`)]);
  const stripePrice = liveStripeIds(env).price;
  const attached = new Map();
  let checked = 0;
  for (const item of registry.items) {
    if (item.provider !== "revenuecat" || item.kind !== "product") continue;
    const lookup = registry.items.find((e) => e.provider === "revenuecat" && e.kind === "entitlement" && e.benefit === item.benefit)?.identifier;
    const ids = item.identifier ? [item.identifier] : [...(stripePrice ? [stripePrice] : []), ...(item.retired_live_ids ?? [])];
    const label = (id) => (item.identifier ? id : `${item.logical_name}${id === stripePrice ? "" : " (retired)"}`);
    if (!item.identifier && !stripePrice) problems.push(problem("revenuecat-config-missing", `${item.logical_name} cannot be checked: STRIPE_LIVE_PRICE_ID is not set`));
    if (!lookup) {
      problems.push(problem("revenuecat-entitlement-missing", `no registered entitlement for benefit ${item.benefit}`));
      continue;
    }
    if (!attached.has(lookup)) {
      const entitlement = entitlements.items.find((e) => e?.lookup_key === lookup);
      if (!entitlement) attached.set(lookup, { error: "revenuecat-entitlement-missing" });
      else if (entitlement.state && entitlement.state !== "active") attached.set(lookup, { error: "revenuecat-entitlement-archived" });
      else {
        const products = await rcList(fetcher, `/v2/projects/${project}/entitlements/${encodeURIComponent(entitlement.id)}/products?limit=100`, headers);
        attached.set(lookup, products.error ? { error: "revenuecat-unreadable" } : { ids: new Set(products.items.map((p) => p?.store_identifier)) });
      }
    }
    const entry = attached.get(lookup);
    if (entry.error) {
      problems.push(problem(entry.error, `entitlement ${lookup} could not be confirmed`));
      continue;
    }
    for (const id of ids) {
      checked += 1;
      if (!entry.ids.has(id)) problems.push(problem("revenuecat-product-detached", `${label(id)} is not attached to entitlement ${lookup}`));
    }
  }
  return result("revenuecat", dedupe(problems), [`${checked} registered product(s) checked against their entitlements`]);
}

function dedupe(problems) {
  const seen = new Set();
  return problems.filter((p) => !seen.has(`${p.code} ${p.detail}`) && seen.add(`${p.code} ${p.detail}`));
}

/** https://developer.apple.com/documentation/appstoreconnectapi/get-v1-apps-_id_-inapppurchasesv2 */
export async function checkAppleIap({ env, fetcher, now = Date.now }) {
  if (!env.ASC_ISSUER_ID || !env.ASC_KEY_ID || !env.ASC_PRIVATE_KEY) return skipped("apple-iap", "ASC_ISSUER_ID, ASC_KEY_ID and ASC_PRIVATE_KEY are not all set");
  try {
    checkKeyValues({ issuerId: env.ASC_ISSUER_ID, keyId: env.ASC_KEY_ID, privateKey: env.ASC_PRIVATE_KEY });
    const tokenFor = () => makeToken({ issuerId: env.ASC_ISSUER_ID, keyId: env.ASC_KEY_ID, privateKey: env.ASC_PRIVATE_KEY, now: now() });
    const client = createAscClient({ fetchImpl: fetcher, tokenFor, readOnly: true });
    const { data } = await client.list(`/v1/apps/${APP.id}/inAppPurchasesV2`, { "filter[productId]": APP.iapProductId, limit: 200 });
    const iap = pickIap(data, APP.iapProductId);
    if (iap.state !== "APPROVED") return result("apple-iap", [problem("apple-iap-not-approved", `${APP.iapProductId} is ${iap.state}, not APPROVED; a release now could ship without a purchasable Still Pro`)]);
    return result("apple-iap", [], [`${APP.iapProductId} is APPROVED`]);
  } catch (error) {
    return result("apple-iap", [problem("apple-unreadable", `App Store Connect could not confirm ${APP.iapProductId} (${error.code ?? "error"})`)]);
  }
}

// ── e. Live checkout probe ─────────────────────────────────────────────────────────────────────

/** The create-web-checkout route must exist in supabase/config.toml with verify_jwt = true. */
export function checkoutRouteConfigured(configText) {
  const block = new RegExp(`^\\[functions\\.${CHECKOUT_ROUTE}\\]\\s*$([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, "m").exec(configText);
  return Boolean(block && /^verify_jwt\s*=\s*true\s*$/m.test(block[1]));
}

/** An unauthenticated POST: no Authorization or apikey header, an empty JSON body. Writes nothing. */
export async function checkCheckoutProbe({ fetcher, origin = PRODUCTION_SUPABASE_ORIGIN, configText }) {
  if (!checkoutRouteConfigured(configText)) return result("checkout-probe", [problem("checkout-route-unconfigured", `supabase/config.toml has no [functions.${CHECKOUT_ROUTE}] with verify_jwt = true`)]);
  const url = new URL(`/functions/v1/${CHECKOUT_ROUTE}`, origin);
  if (url.protocol !== "https:") return result("checkout-probe", [problem("checkout-probe-origin", "the production origin is not https")]);
  let reply;
  try {
    reply = await fetcher(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    return result("checkout-probe", [problem("checkout-probe-unreachable", `${CHECKOUT_ROUTE} could not be reached`)]);
  }
  await reply.body?.cancel?.();
  if (reply.status !== 401) return result("checkout-probe", [problem("checkout-probe-unexpected", `${CHECKOUT_ROUTE} answered ${reply.status} to an anonymous request, not 401`)]);
  return result("checkout-probe", [], [`${CHECKOUT_ROUTE} is deployed and refuses anonymous callers (401)`]);
}

// ── The command ────────────────────────────────────────────────────────────────────────────────

export class UsageError extends Error {}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== "check") throw new UsageError("the only command is check");
  const options = { surfaces: [], advisory: [], only: null, salesSource: "live", salesMode: "on", offline: false };
  const value = (i, flag) => {
    const v = rest[i + 1];
    if (v === undefined || v.startsWith("--")) throw new UsageError(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    if (flag === "--surface") {
      const [surface, build, ...extra] = value(i, flag).split("=");
      if (surface === "server") options.surfaces.push({ surface });
      else if (surface === "apple") options.surfaces.push({ surface: "apple_mobile_host", build }, { surface: "apple_macos_host", build });
      else if (Object.hasOwn(SALES_SURFACES, surface)) options.surfaces.push({ surface, build });
      else throw new UsageError(`unknown surface ${surface} (${[...Object.keys(SALES_SURFACES), "apple", "server"].join(", ")})`);
      if (extra.length || (build !== undefined && !BUILD_PATTERN.test(build))) throw new UsageError("--surface takes <surface> or <surface>=<version>");
      i += 1;
    } else if (flag === "--proposed-sales-body") {
      options.proposedSalesBody = value(i, flag);
      i += 1;
    } else if (flag === "--proposed-mappings") {
      options.proposedMappings = value(i, flag);
      i += 1;
    } else if (flag === "--proposed-mappings-env") {
      options.proposedMappingsEnv = value(i, flag);
      if (!/^[A-Z][A-Z0-9_]*_$/.test(options.proposedMappingsEnv)) throw new UsageError("--proposed-mappings-env takes a prefix such as PROD_");
      i += 1;
    } else if (flag === "--sales-source") {
      options.salesSource = value(i, flag);
      if (!["live", "proposed"].includes(options.salesSource)) throw new UsageError("--sales-source is live or proposed");
      i += 1;
    } else if (flag === "--sales-mode") {
      options.salesMode = value(i, flag);
      if (!["on", "off"].includes(options.salesMode)) throw new UsageError("--sales-mode is on or off");
      i += 1;
    } else if (flag === "--only") {
      options.only = value(i, flag).split(",");
      i += 1;
    } else if (flag === "--advisory") {
      options.advisory.push(value(i, flag));
      i += 1;
    } else if (flag === "--receipt") {
      options.receipt = value(i, flag);
      i += 1;
    } else if (flag === "--offline") options.offline = true;
    else throw new UsageError(`unknown option ${flag}`);
  }
  for (const name of [...(options.only ?? []), ...options.advisory]) if (!CHECKS.includes(name)) throw new UsageError(`unknown check ${name} (${CHECKS.join(", ")})`);
  if (options.proposedMappings && options.proposedMappingsEnv) throw new UsageError("use --proposed-mappings or --proposed-mappings-env, not both");
  return options;
}

/** Run the selected checks. `deps` replaces every outside read in tests. */
export async function runGate(options, deps = {}) {
  const env = deps.env ?? process.env;
  const root = deps.root ?? ROOT;
  const fetcher = cachingPolicyFetch(deps.fetch ?? fetch);
  const registry = deps.registry ?? loadRegistry();
  const selected = (name) => !options.only || options.only.includes(name);
  const versions = deps.versions ?? readVersions(root);
  const surfaces = options.surfaces.filter(({ surface }) => surface !== "server");
  const results = [];
  const NETWORK = ["stripe", "revenuecat", "apple-iap", "checkout-probe"];
  const guard = async (name, run) => {
    if (!selected(name)) return;
    if (options.offline && (NETWORK.includes(name) || (name === "sales-list" && options.salesSource === "live"))) {
      results.push(skipped(name, "--offline: no network request was made"));
      return;
    }
    try {
      results.push(await run());
    } catch (error) {
      results.push(result(name, [problem(`${name}-error`, `the check could not run: ${error.message}`)]));
    }
  };

  // Bodies the shipped clients must parse: what production serves now and what a change would serve.
  const proposedBodies = [];
  if (options.proposedSalesBody) proposedBodies.push({ label: "proposed sales body", bytes: new Uint8Array(readFileSync(options.proposedSalesBody)) });
  const needBodies = selected("shipped-grammars") || (selected("sales-list") && options.salesSource === "proposed");
  let liveBytes = null;
  if (needBodies) {
    if (!options.offline) liveBytes = await fetcher.liveBody(deps.origin ?? PRODUCTION_SUPABASE_ORIGIN);
    if (!options.proposedSalesBody) {
      let revision;
      try {
        revision = JSON.parse(new TextDecoder().decode(liveBytes ?? new Uint8Array())).revision + 1 || 1;
      } catch {
        revision = 1;
      }
      const render = deps.committedSalesBody ?? committedSalesBody;
      const modes = options.salesSource === "proposed" ? [options.salesMode] : ["on", "off"];
      for (const mode of modes) proposedBodies.push({ label: `committed ${mode} sales body`, bytes: await render(mode, revision) });
    }
  }

  await guard("sales-list", () =>
    checkSalesList({
      fetcher,
      origin: deps.origin,
      versions,
      surfaces,
      source: options.salesSource,
      salesMode: options.salesMode,
      proposedBodies: options.salesSource === "proposed" ? proposedBodies : [],
    }));
  await guard("shipped-grammars", async () => {
    const bodies = [...(liveBytes ? [{ label: "live production sales body", bytes: liveBytes }] : []), ...proposedBodies];
    const work = mkdtempSync(join(tmpdir(), "purchase-gate-"));
    try {
      const outcome = await checkShippedGrammars({
        bodies,
        revisions: (deps.readGrammarRevisions ?? readGrammarRevisions)(root),
        load: deps.loadGrammar ?? ((source, name) => loadTsGrammar(source, work, name)),
      });
      if (!liveBytes) outcome.notes.push(options.offline ? "--offline: only committed bodies were checked" : "the live body could not be read (see sales-list); only committed bodies were checked");
      return outcome;
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
  await guard("access-mappings", () => {
    let proposed = null;
    if (options.proposedMappings) proposed = JSON.parse(readFileSync(options.proposedMappings, "utf8"));
    else if (options.proposedMappingsEnv) proposed = proposedFromEnv(env, options.proposedMappingsEnv);
    return checkAccessMappings({
      registry,
      coverage: deps.coverage ?? defaultCoverage(root),
      proposed,
      runParsers: deps.runParsers ?? denoParsers(root),
      retiredPriceIds: liveStripeIds(env).retired,
    });
  });
  await guard("stripe", () => checkStripe({ env, fetcher, registry, stripeVersion: deps.stripeVersion ?? serverStripeVersion(root) }));
  await guard("revenuecat", () => checkRevenueCat({ env, fetcher, registry }));
  await guard("apple-iap", () => checkAppleIap({ env, fetcher, now: deps.now }));
  await guard("checkout-probe", () =>
    checkCheckoutProbe({ fetcher, origin: deps.origin, configText: deps.configText ?? readFileSync(join(root, "supabase/config.toml"), "utf8") }));

  for (const r of results) if (r.status === "fail" && options.advisory.includes(r.name)) r.status = "warn";
  return results;
}

/** The closing record: check names, outcomes and refusal codes. No detail text, value or ID. */
export function receiptOf(results, meta = {}) {
  return {
    schema: 1,
    tool: "purchase-gate",
    ...meta,
    outcome: results.some((r) => r.status === "fail") ? "refused" : "passed",
    checks: results.map((r) => ({ name: r.name, status: r.status, codes: [...new Set(r.problems.map((p) => p.code))] })),
  };
}

export function render(results) {
  const lines = [];
  for (const r of results) {
    const codes = [...new Set(r.problems.map((p) => p.code))].join(", ");
    const head = { pass: "PASS", fail: `FAIL ${codes}`, warn: `WARN ${codes} (advisory)`, skipped: "SKIPPED" }[r.status];
    lines.push(`purchase-gate: ${r.name}: ${head}`);
    for (const p of r.problems) lines.push(`  - ${p.code}: ${p.detail}`);
    for (const n of r.notes) lines.push(`  · ${n}`);
  }
  const failed = results.filter((r) => r.status === "fail");
  lines.push(failed.length ? `purchase-gate: REFUSED (${[...new Set(failed.flatMap((r) => r.problems.map((p) => p.code)))].join(", ")}). See docs/release/purchase-gate.md.` : "purchase-gate: passed");
  return lines.join("\n");
}

/**
 * Merge the per-job receipts of one gate workflow run (each written with --receipt <dir>/<part>.json)
 * into one closing record. A part that is missing, unreadable or refused makes the run refused.
 */
export function combineReceipts(dir, expected) {
  const parts = {};
  const checks = [];
  for (const part of expected) {
    const file = join(dir, `${part}.json`);
    let receipt;
    try {
      receipt = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
    } catch {
      receipt = null;
    }
    if (receipt?.tool !== "purchase-gate" || !Array.isArray(receipt.checks)) {
      parts[part] = "missing";
      continue;
    }
    parts[part] = receipt.outcome === "passed" ? "passed" : "refused";
    for (const c of receipt.checks) checks.push({ part, name: String(c.name), status: String(c.status), codes: (c.codes ?? []).map(String) });
  }
  const extra = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json") && !expected.includes(f.slice(0, -5))) : [];
  const outcome = Object.values(parts).every((p) => p === "passed") && !extra.length ? "passed" : "refused";
  return { schema: 1, tool: "purchase-gate", outcome, parts, checks };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const out = deps.out ?? process.stdout;
  const err = deps.err ?? process.stderr;
  if (argv[0] === "combine") {
    const at = (flag) => argv[argv.indexOf(flag) + 1];
    if (!argv.includes("--dir") || !argv.includes("--out") || !argv.includes("--expect")) {
      err.write("usage: purchase-gate.mjs combine --dir <dir> --expect <part>[,<part>] --out <file>\n");
      return 2;
    }
    const combined = combineReceipts(at("--dir"), at("--expect").split(","));
    writeFileSync(at("--out"), `${JSON.stringify(combined, null, 2)}\n`);
    for (const [part, state] of Object.entries(combined.parts)) out.write(`purchase-gate: ${part}: ${state}\n`);
    for (const c of combined.checks) out.write(`purchase-gate: ${c.part}/${c.name}: ${c.status}${c.codes.length ? ` (${c.codes.join(", ")})` : ""}\n`);
    out.write(`purchase-gate: ${combined.outcome}\n`);
    return combined.outcome === "passed" ? 0 : 1;
  }
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    err.write(`${error.message}\nusage: purchase-gate.mjs check [--surface <surface>[=<version>]]... [--proposed-sales-body <file>] [--sales-source live|proposed] [--sales-mode on|off] [--proposed-mappings <file> | --proposed-mappings-env <PREFIX>] [--only <check>,...] [--advisory <check>]... [--receipt <file>] [--offline]\n`);
    return 2;
  }
  const results = await runGate(options, deps);
  out.write(`${render(results)}\n`);
  const env = deps.env ?? process.env;
  const receipt = receiptOf(results, { surfaces: options.surfaces.map(({ surface }) => surface) });
  if (options.receipt) writeFileSync(options.receipt, `${JSON.stringify(receipt, null, 2)}\n`);
  if (env.GITHUB_STEP_SUMMARY && !deps.noSummary) {
    const rows = receipt.checks.map((c) => `| ${c.name} | ${c.status} | ${c.codes.join(", ")} |`);
    appendFileSync(env.GITHUB_STEP_SUMMARY, `### Purchase gate: ${receipt.outcome}\n\n| Check | Outcome | Refusal |\n|---|---|---|\n${rows.join("\n")}\n`);
  }
  return results.some((r) => r.status === "fail") ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    process.stderr.write(`purchase-gate: ${error.message}\n`);
    process.exitCode = 2;
  }
}
