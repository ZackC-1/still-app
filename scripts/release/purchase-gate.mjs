#!/usr/bin/env node
// The purchase gate: one command every release, catalog, secret and portal job runs before it
// changes anything a purchase depends on. Owner rule (21 Dec 2026): purchases must never fail
// because of an agent's release, price, catalog, secret or portal change, and every past buyer keeps
// lifetime access to every Pro feature.
//
//   node scripts/release/purchase-gate.mjs check [--surface <surface>[=<version>]]...
//       [--apple-platforms both|ios|macos] [--proposed-sales-body <file>]
//       [--sales-source live|proposed] [--sales-mode on|off] [--live-body-advisory]
//       [--proposed-mappings <file>] [--proposed-mappings-env <PREFIX>]
//       [--only <check>[,<check>]] [--advisory <check>]... [--fail-skipped] [--receipt <file>] [--offline]
//   node scripts/release/purchase-gate.mjs protection --environment payments-catalog|apple-release|supabase-production|posthog-config|cancellation-relay
//   node scripts/release/purchase-gate.mjs combine --dir <dir> --expect <part>[,<part>] --out <file>
//
// --offline makes no network request at all: the live sales list, the live body, the provider
// checks and the checkout probe report SKIPPED. Use it on a laptop to check committed files only.
// --surface apple[=<version>] means both Apple hosts unless --apple-platforms narrows it, exactly as
// release-apple.yml's platforms input does (ios: apple_mobile_host, macos: apple_macos_host).
//
// Checks (each one function below, each with fakes in purchase-gate.test.mjs):
//   sales-list        production sells and admits every version on the reviewed list
//                     (sales-admission.mjs live --all-listed), plus each --surface's version, and the
//                     list is within the 32-entry cap. With --sales-source proposed the committed
//                     production-sales-policy body (or --proposed-sales-body) is checked instead of
//                     the live one, so a job that is about to fix the live list is not blocked by it.
//   shipped-grammars  every client that may be installed today can parse the live and proposed
//                     production sales bodies: the TypeScript product-policy grammar is taken from git
//                     at every paid version.json revision and every later grammar change and run in an
//                     isolated child (empty environment, Node permission model, no imports, no
//                     network globals), and the Swift grammar's closed sets are compared with the
//                     TypeScript twin at the same commit (the shared vectors pin the two to identical
//                     verdicts). A new offer id that shipped clients reject is refused here. The live
//                     body's result is advisory with --sales-source proposed or --live-body-advisory.
//   access-mappings   the customer-protection coverage check, and, for proposed values, the server's
//                     own parsers (purchase-gate-parsers.ts under Deno: the mapping list, its binding
//                     to the active and retired Stripe prices, and the checkout bindings with the
//                     configured amount) plus "every registered product is still mapped on every
//                     store the registry lists, and every retired Stripe price keeps exactly one entry",
//                     and a proposed STRIPE_PRICE_AMOUNT_MINOR is not above the committed browser price
//                     label (packages/ext-chromium/lib/still-pro-web-price.json); below it is a note
//                     (the purchase-secrets rotation refuses a price switch below it).
//   stripe            read-only, needs STRIPE_CATALOG_KEY and the live IDs (STRIPE_LIVE_PRICE_ID,
//                     STRIPE_LIVE_PRODUCT_ID, optional STRIPE_RETIRED_PRICE_IDS and
//                     STRIPE_LIVE_PRICE_AMOUNT_MINOR): the configured price and product exist and are
//                     active, the price is in usd at the configured amount (when it is set), and every
//                     registered or listed retired price is still retrievable.
//   revenuecat        read-only, needs REVENUECAT_CATALOG_KEY: every registered product, the active
//                     Stripe price and every retired one is attached to its entitlement, and proposed
//                     mapping product IDs match RevenueCat's.
//   apple-iap         read-only, needs ASC_ISSUER_ID, ASC_KEY_ID, ASC_PRIVATE_KEY: still_pro_v3 is
//                     APPROVED. Pending subscriptions must share the iOS version submission and
//                     every submitted product must have a server-side App Review route.
//   checkout-probe    an unauthenticated POST to the production create-web-checkout route answers 401
//                     (the route is deployed and refuses anonymous callers; nothing is written).
//
// A provider check whose credentials are absent reports SKIPPED with the reason; it never passes
// silently and never fails the gate unless --fail-skipped is given (the jobs that exist only for a
// keyed check pass it). --sales-mode off (the emergency sales-off switch) turns every failure into a
// warning. Any FAIL exits 1 with its refusal code; usage errors exit 2.
// Output is identifiers and outcomes only (the repository and its workflow logs are public): no
// price, count, live payment ID, key or provider response body is ever printed.
// See docs/release/purchase-gate.md.

import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PRODUCTION_SUPABASE_ORIGIN } from "./access-trust.mjs";
import { acceptsAppleProduct, isAppleSubscription } from "../../supabase/functions/_shared/apple-products.ts";
import { APP, checkKeyValues, createAscClient, makeToken, PLATFORMS, SALES_SURFACE, summarizeSubmission, summarizeVersion } from "./apple-store.mjs";
import { APPLE_BACKUP_ID, APPLE_SUBSCRIPTION_IDS, firstReviewItems, readAppleCatalog, readAppleSubmission } from "./apple-catalog.mjs";
import { checkEnvironmentProtection, EXPECTED as REPOSITORY } from "./chrome-release.mjs";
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

/**
 * { name, status: pass|fail|skipped|warn, problems: [{code, detail, advisory?}], notes: [string] }.
 * A check fails when any problem is not advisory; one whose problems are all advisory warns.
 */
export function result(name, problems = [], notes = []) {
  const status = problems.some((p) => !p.advisory) ? "fail" : problems.length ? "warn" : "pass";
  return { name, status, problems, notes };
}
export function skipped(name, reason) {
  return { name, status: "skipped", problems: [], notes: [reason] };
}
const problem = (code, detail, advisory = false) => (advisory ? { code, detail, advisory: true } : { code, detail });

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
 *   source?: "live"|"proposed", proposedBodies?: {label, bytes, fromFile?}[], salesMode?: "on"|"off" }} input
 *
 * A committed body is rendered from the reviewed list itself (operations.mjs renderSalesBody of
 * PRODUCTION_SALES_BUILDS), so comparing it with that list would always pass: only a body given with
 * --proposed-sales-body (fromFile) is checked for dropping a listed version. Every proposed body is
 * still checked for each --surface version and for enabling sales.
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
    for (const { label, bytes, fromFile = false } of proposedBodies) {
      let body;
      try {
        body = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        problems.push(problem("proposed-body-unreadable", `${label} is not JSON`));
        continue;
      }
      if (body?.salesEnabled !== true) problems.push(problem("proposed-body-sales-off", `${label} does not enable sales`));
      if (fromFile) {
        const missing = missingFrom(builds, body?.builds);
        if (missing.length) problems.push(problem("proposed-body-drops-listed", `${label} does not admit ${describeMissing(missing)}`));
      } else notes.push(`${label} is rendered from the reviewed list, so it is not compared with that list`);
      const missingSurfaces = missingFrom(required.filter((r) => r.build), body?.builds);
      if (missingSurfaces.length) problems.push(problem("sales-surface-not-admitted", `${label} does not admit ${describeMissing(missingSurfaces)}`));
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

/** Compile one committed revision of product-policy.ts with Node's own TypeScript stripper. */
function compileTsGrammar(source, workDir, name) {
  if (/^\s*import\s/m.test(source)) throw new Error("this grammar revision imports other modules; it cannot be checked in isolation");
  const emit = process.emitWarning;
  let code;
  try {
    process.emitWarning = () => {}; // stripTypeScriptTypes is experimental and says so on every call
    code = stripTypeScriptTypes(source, { mode: "transform" });
  } finally {
    process.emitWarning = emit;
  }
  const file = join(realpathSync(workDir), `${name}.mjs`);
  writeFileSync(file, code);
  return file;
}

/** Import one committed revision of product-policy.ts in this process. Tests only: see evaluateTsGrammar. */
export async function loadTsGrammar(source, workDir, name) {
  return import(pathToFileURL(compileTsGrammar(source, workDir, name)).href);
}

/**
 * The child that runs one historical grammar. It starts with an empty environment under Node's
 * permission model (read access to the one compiled file only: no write, child process, worker or
 * native addon), deletes the network globals, refuses every module import but the grammar file, and
 * withdraws process.getBuiltinModule before the grammar loads. It prints the grammar's closed sets
 * and its verdict on each body, nothing else.
 */
const GRAMMAR_RUNNER = `
const url = process.argv[1];
const { registerHooks } = process.getBuiltinModule("node:module");
for (const name of ["fetch", "WebSocket", "EventSource", "XMLHttpRequest"]) delete globalThis[name];
if (typeof registerHooks === "function")
  registerHooks({ resolve(specifier, context, next) { if (specifier !== url) throw new Error("the grammar may not import " + specifier); return next(specifier, context); } });
process.getBuiltinModule = undefined;
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const bodies = JSON.parse(Buffer.concat(chunks).toString("utf8")).map((b) => new Uint8Array(Buffer.from(b, "base64")));
const grammar = await import(url);
const tsGrammarSets = ${tsGrammarSets.toString()};
const grammarVerdict = ${grammarVerdict.toString()};
process.stdout.write(JSON.stringify({ sets: tsGrammarSets(grammar), verdicts: bodies.map((b) => { const v = grammarVerdict(grammar, b); return v === null ? null : String(v); }) }));
`;

/**
 * Run one committed revision of product-policy.ts on `bodies` in an isolated child (GRAMMAR_RUNNER):
 * old code from git never runs inside the gate's own process or sees its environment.
 * Returns { sets, verdicts } with verdicts aligned to bodies (null when accepted).
 */
export async function evaluateTsGrammar(source, workDir, name, bodies, { timeoutMs = 30_000 } = {}) {
  const file = compileTsGrammar(source, workDir, name);
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ["--permission", `--allow-fs-read=${file}`, "--input-type=module", "-e", GRAMMAR_RUNNER, pathToFileURL(file).href], {
      env: {},
      stdio: ["pipe", "pipe", "ignore"],
      timeout: timeoutMs,
    });
    let out = "";
    child.on("error", () => reject(new Error("the isolated grammar runner could not start")));
    child.stdout.on("data", (chunk) => (out += chunk));
    child.on("close", (code) => {
      try {
        if (code !== 0) throw new Error();
        const parsed = JSON.parse(out);
        if (!parsed?.sets || !Array.isArray(parsed.verdicts) || parsed.verdicts.length !== bodies.length) throw new Error();
        resolvePromise(parsed);
      } catch {
        reject(new Error(`the grammar did not run in isolation (exit ${code})`));
      }
    });
    child.stdin.end(JSON.stringify(bodies.map((b) => Buffer.from(b).toString("base64"))));
  });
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
 * @param {{ bodies: {label, bytes, advisory?}[], revisions: {commit, ts: string|null, swift: string|null, tsBlob, swiftBlob}[],
 *   evaluate: (source, name, bodies: Uint8Array[]) => Promise<{sets, verdicts: (string|null)[]}> }} input
 *
 * A body marked advisory (the live body, when the run is about to replace it or does not change
 * it) reports a refusal as a warning instead of failing the check.
 */
export async function checkShippedGrammars({ bodies, revisions, evaluate }) {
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
        grammars.set(tsBlob, { ...(await evaluate(ts, `grammar-${tsBlob}`, bodies.map((b) => b.bytes))), first: short });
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
    else if (JSON.stringify(swiftSets) !== JSON.stringify(entry.sets))
      problems.push(problem("swift-grammar-drift", `the Swift and TypeScript grammars declare different closed sets at ${short}`));
  }
  for (const [, entry] of grammars) {
    if (entry.error) continue;
    bodies.forEach(({ label, advisory = false }, index) => {
      const verdict = entry.verdicts[index];
      if (verdict)
        problems.push(problem("shipped-grammar-refuses", `clients built at ${entry.first} (and later until the grammar changed) refuse the ${label} (${verdict}); every sale on them would be refused${advisory ? " (advisory: this run does not publish that body)" : ""}`, advisory));
    });
  }
  notes.push(`${grammars.size} distinct grammar revision(s) across ${revisions.length} shipped or pending commit(s); ${bodies.map((b) => b.label + (b.advisory ? " (advisory)" : "")).join(", ")}`);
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
const RECURRING_NAMES = ["STRIPE_MONTHLY_PRICE_ID", "STRIPE_MONTHLY_PRICE_AMOUNT_MINOR",
  "STRIPE_YEARLY_PRICE_ID", "STRIPE_YEARLY_PRICE_AMOUNT_MINOR"];
export const MAPPING_NAMES = Object.freeze([
  ...RECURRING_NAMES,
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
]);
export function proposedFromEnv(env, prefix) {
  const values = {};
  for (const name of MAPPING_NAMES) {
    const value = env[`${prefix}${name}`];
    if (typeof value === "string" && value.trim() !== "") values[name] = value;
  }
  return Object.keys(values).length ? values : null;
}

/** Only what Deno needs to find itself and its module cache. */
export function denoEnv(env) {
  return Object.fromEntries(["PATH", "HOME", "DENO_DIR", "XDG_CACHE_HOME", "TMPDIR", "NO_COLOR"].filter((n) => typeof env[n] === "string").map((n) => [n, env[n]]));
}

/** Run purchase-gate-parsers.ts under Deno with the proposed values on stdin. */
export function denoParsers(root = ROOT, command = "deno") {
  return (values) =>
    new Promise((resolvePromise, reject) => {
      const child = spawn(command, ["run", "--config", "supabase/functions/deno.json", "--frozen", "--no-prompt", "--quiet", "scripts/release/purchase-gate-parsers.ts"], {
        cwd: root,
        // The values go in on stdin; the child gets no other variable of this job (and Deno runs with
        // no permission, so it could not read one anyway).
        env: denoEnv(process.env),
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
  "provider-mappings-bound": "mapping-binding-refused",
  "checkout-bindings": "checkout-bindings-refused",
});
/** The server's refusal reasons are fixed codes (setting, entry position, rule); anything else is dropped. */
const SERVER_REASON = /^[A-Za-z0-9_:>]{1,120}$/;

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

/** The retired live Stripe prices a proposal must keep recognising: the registry's retired_live_ids
 * plus the retired list (STRIPE_RETIRED_PRICE_IDS), never the configured price itself. */
export function retiredStripePrices(registry, retired = [], priceId = "") {
  const fromRegistry = registry.items.filter((i) => i.live_id_secret === "PROD_STRIPE_PRICE_ID").flatMap((i) => i.retired_live_ids ?? []);
  return [...new Set([...fromRegistry, ...retired])].filter((id) => id && id !== priceId);
}

/**
 * Registered products that `mappingText` no longer maps (identifiers only). A registered RevenueCat
 * product needs one entry per store its registry item lists (still_sync on app_store AND on
 * mac_app_store), the configured Stripe price needs a stripe entry, and every retired Stripe price
 * (`retired`, from retiredStripePrices) needs exactly one stripe entry, as the server requires
 * (checkStripeMappings in revenuecat-access.ts): its buyers are recognised only through that entry.
 * Live price IDs are never committed, so a retired price is named by its position, not its ID.
 */
export function unmappedRegistered(registry, mappingText, priceId, retired = []) {
  let entries;
  try {
    entries = JSON.parse(mappingText);
  } catch {
    return ["(the proposed mapping is not JSON)"];
  }
  if (!Array.isArray(entries)) return ["(the proposed mapping is not a list)"];
  const pairs = new Set(entries.map((e) => `${String(e?.store ?? "")} ${String(e?.store_identifier ?? "")}`));
  const stripeCount = (id) => entries.filter((e) => e?.store === "stripe" && e?.store_identifier === id).length;
  const missing = [];
  // Only perpetual products belong in the lifetime issuer's mapping. Subscription
  // prices and Apple periods are checked independently against the live catalog.
  for (const item of lifetimeRegistry(registry).items) {
    if (item.provider !== "revenuecat" || item.kind !== "product") continue;
    if (item.identifier) {
      for (const store of item.stores ?? []) if (!pairs.has(`${store} ${item.identifier}`)) missing.push(`${item.identifier} on ${store}`);
    } else if (item.stores?.includes("stripe")) {
      if (priceId && !pairs.has(`stripe ${priceId}`)) missing.push(`${item.logical_name} (the configured Stripe price)`);
      retired.forEach((id, index) => {
        const count = stripeCount(id);
        if (count !== 1) missing.push(`${item.logical_name} (retired Stripe price ${index + 1} of ${retired.length}${count > 1 ? `, mapped ${count} times instead of once` : ""})`);
      });
    }
  }
  return missing;
}

/** The browser Still Pro price label this commit builds into the next Chrome and Firefox release. */
export const WEB_PRICE_LABEL_PATH = "packages/ext-chromium/lib/still-pro-web-price.json";
/** The label's amount in minor units (USD), or null when the setting has no valid still-pro-v3 entry. */
export function webPriceLabelAmount(root = ROOT) {
  try {
    const entry = JSON.parse(readFileSync(join(root, WEB_PRICE_LABEL_PATH), "utf8"))?.["still-pro-v3"];
    return entry?.currency === "USD" && Number.isSafeInteger(entry.amountMinor) && entry.amountMinor > 0 ? entry.amountMinor : null;
  } catch {
    return null;
  }
}

/**
 * The browser label (WEB_PRICE_LABEL_PATH) against a proposed STRIPE_PRICE_AMOUNT_MINOR. Equal passes.
 *
 * Which direction is safe: whenever checkout is open, the charge equals the configured amount (the
 * server refuses every checkout whose Stripe Price amount differs, verifyActivePrice), so the
 * configured amount is what a customer pays.
 *   - Above the label always fails: a customer would pay more than the extension shows, whether this
 *     is a price switch or a correction of a mistyped amount to the real (higher) Stripe amount.
 *   - Below the label never overcharges anyone, so it fails only in a price switch (`priceSwitch`
 *     true): the commit a switch deploys must carry the new label, or the next extension release
 *     would keep showing the old, higher price. A decrease therefore commits its new label before the
 *     rotation and releases it after. Outside a switch it passes with a note: it is the window of an
 *     increase (the higher label is released before the rotation), or a mistyped correction, which
 *     the server's pre-claim check refuses at checkout instead of charging.
 * This gate cannot read the current values, so in the deploy it does not know whether a run switches
 * the price (`priceSwitch` null): below the label is then a note, and the purchase-secrets rotation,
 * which compares digests and knows, refuses a switch to an amount that differs from the committed
 * label (switchLabelIssues in scripts/backend/deploy/purchase-operations.mjs). Stripe Checkout shows
 * the charged amount before payment either way. Returns { problems, notes }; never an amount.
 */
export function webPriceLabelCheck(amountText, label, priceSwitch = null) {
  const amount = amountMinor(String(amountText ?? ""));
  if (amount === null) return { problems: [], notes: ["no valid proposed STRIPE_PRICE_AMOUNT_MINOR; the browser price label was not compared"] };
  if (label === null) return { problems: [problem("web-price-label-invalid", `${WEB_PRICE_LABEL_PATH} has no valid still-pro-v3 USD amount`)], notes: [] };
  if (amount > label) return { problems: [problem("web-price-label-below-charge", `the staged STRIPE_PRICE_AMOUNT_MINOR is above the browser label in ${WEB_PRICE_LABEL_PATH}; release the extensions with the new label before the price rotation`)], notes: [] };
  if (amount < label && priceSwitch === true) return { problems: [problem("web-price-label-above-new-price", `a price switch stages a STRIPE_PRICE_AMOUNT_MINOR below the browser label in ${WEB_PRICE_LABEL_PATH}; commit the new label before the rotation (release it after), or the next extension release shows the old, higher price`)], notes: [] };
  if (amount < label && priceSwitch === false) return { problems: [], notes: [`the browser label in ${WEB_PRICE_LABEL_PATH} is above the staged amount and this is not a price switch: either an increase whose higher label is already released (expected until the rotation), or a wrong amount, which the server refuses at checkout; no customer is charged more than shown`] };
  if (amount < label) return { problems: [], notes: [`the browser label in ${WEB_PRICE_LABEL_PATH} is above the staged amount: fine outside a price switch (an increase whose label is released first, or a wrong amount the server refuses at checkout); a price switch to this amount is refused by the purchase-secrets rotation until the new label is committed; no customer is charged more than shown`] };
  return { problems: [], notes: ["the browser price label equals the staged STRIPE_PRICE_AMOUNT_MINOR"] };
}

/**
 * @param {{ registry, coverage: () => {identifier, field, source}[], proposed: object|null,
 *   runParsers: (values) => Promise<{name, pass}[]>, webPriceLabel?: () => number|null,
 *   priceSwitch?: boolean|null }} input (priceSwitch: whether the proposal switches the live price;
 *   null when unknown, as in the deploy, which cannot read the current values)
 *
 * Proposed values may change the mapping alone (a mapping-only rotation). A changed Stripe price or
 * product needs the mapping and both IDs in the same proposal: the server binds the mapping's Stripe
 * entry to the price, and a value not proposed here cannot be read.
 */
export async function checkAccessMappings({ registry, coverage, proposed, runParsers, sandbox = false, webPriceLabel = () => webPriceLabelAmount(), priceSwitch = null }) {
  const problems = [];
  const notes = [];
  const missing = coverage();
  for (const m of missing) problems.push(problem("coverage-missing", `${m.identifier} (${m.field} in ${m.source}) is not in config/protected-purchases.json`));
  if (!missing.length) notes.push("every product the server and apps recognise is registered");
  if (!proposed && sandbox) return skipped("access-mappings", "no sandbox price proposal");
  if (!proposed) {
    notes.push("no proposed mapping values; the server parsers were not dry-run");
    return result("access-mappings", problems, notes);
  }
  const hasMapping = Boolean(proposed.ACCESS_PROVIDER_PRODUCTS_JSON);
  const hasPrice = Boolean(proposed.STRIPE_PRICE_ID);
  const hasProduct = Boolean(proposed.STRIPE_PRODUCT_ID);
  const recurring = RECURRING_NAMES.some((name) => proposed[name]);
  if (recurring && (!hasPrice || !hasProduct || !RECURRING_NAMES.every((name) => proposed[name]) ||
    proposed.STRIPE_MONTHLY_PRICE_AMOUNT_MINOR !== "99" || proposed.STRIPE_YEARLY_PRICE_AMOUNT_MINOR !== "599")) {
    problems.push(problem("recurring-configuration-invalid", "stage both approved recurring prices with the lifetime product and price"));
  }
  if (sandbox && (hasMapping || !hasPrice || !hasProduct || !proposed.STRIPE_PRICE_AMOUNT_MINOR))
    problems.push(problem("sandbox-price-proposal-invalid", "the sandbox gate accepts an isolated Stripe price proposal"));
  if (!sandbox && (hasPrice || hasProduct) && !(hasMapping && hasPrice && hasProduct))
    problems.push(problem("mapping-pair-incomplete", "a changed STRIPE_PRICE_ID or STRIPE_PRODUCT_ID needs ACCESS_PROVIDER_PRODUCTS_JSON and both IDs proposed together: the server binds the mapping to the price, and a value not proposed here cannot be read"));
  else if (hasMapping && !hasPrice) notes.push("a mapping-only proposal: its Stripe entry is not compared with a configured price here");
  let checks = [];
  try {
    checks = await runParsers(sandbox ? { ...proposed, sandboxPriceCheck: "true" } :
      { ...proposed, sandboxPriceCheck: "false" });
    if ((recurring || sandbox) && !checks.some(({ name }) => name === "checkout-bindings"))
      problems.push(problem("recurring-parser-unavailable", "the checkout parser did not verify the staged prices"));
  } catch (error) {
    problems.push(problem("mapping-dry-run-unavailable", `${error.message}; the proposed values cannot be shown to parse`));
  }
  for (const { name, pass, reason } of checks) {
    if (pass) continue;
    const why = typeof reason === "string" && SERVER_REASON.test(reason) ? `${name}: ${reason}` : name;
    problems.push(problem(PARSER_CODES[name] ?? "mapping-parse-refused", `the production server's parser refuses the proposed values (${why})`));
  }
  // The retired list a full proposal stages; absent means none. A mapping-only proposal does not
  // stage it, so only the registry's retired prices are required there.
  const proposedRetired = listOf(proposed.STRIPE_RETIRED_PRICE_IDS);
  if (hasPrice && !sandbox) {
    const listed = new Set(proposedRetired);
    const unlisted = retiredStripePrices(registry, [], proposed.STRIPE_PRICE_ID).filter((id) => !listed.has(id));
    if (unlisted.length)
      problems.push(problem("retired-price-not-listed", `${unlisted.length} registered retired Stripe price(s) are not in STRIPE_RETIRED_PRICE_IDS; the server would stop recognising their buyers`));
  }
  if (hasMapping) {
    const retired = retiredStripePrices(registry, proposedRetired, proposed.STRIPE_PRICE_ID);
    for (const id of unmappedRegistered(registry, proposed.ACCESS_PROVIDER_PRODUCTS_JSON, proposed.STRIPE_PRICE_ID, retired))
      problems.push(problem("mapping-missing-protected-product", `${id} is no longer mapped exactly once; its past buyers would lose access`));
    notes.push(`${retired.length} retired Stripe price(s) required to keep exactly one mapping entry`);
    notes.push("each mapping's product_id is compared with RevenueCat by the revenuecat check, in a run that has its key");
  }
  if (checks.length) notes.push(`server parsers: ${checks.map((c) => `${c.name} ${c.pass ? "accepts" : "refuses"}`).join(", ")}`);
  if (proposed.STRIPE_PRICE_AMOUNT_MINOR && !sandbox) {
    const label = webPriceLabelCheck(proposed.STRIPE_PRICE_AMOUNT_MINOR, webPriceLabel(), priceSwitch);
    problems.push(...label.problems);
    notes.push(...label.notes);
  }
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
export function lifetimeRegistry(registry) {
  return { ...registry, items: registry.items.filter((item) => item.term === "lifetime") };
}

export function liveStripeIds(env) {
  const pick = (...names) => names.map((n) => String(env[n] ?? "").trim()).find(Boolean) ?? "";
  return {
    price: pick("STRIPE_LIVE_PRICE_ID", "PROD_STRIPE_PRICE_ID"),
    product: pick("STRIPE_LIVE_PRODUCT_ID", "PROD_STRIPE_PRODUCT_ID"),
    retired: listOf(pick("STRIPE_RETIRED_PRICE_IDS", "PROD_STRIPE_RETIRED_PRICE_IDS")),
    amount: pick("STRIPE_LIVE_PRICE_AMOUNT_MINOR", "PROD_STRIPE_PRICE_AMOUNT_MINOR"),
  };
}

/** The server's STRIPE_PRICE_AMOUNT_MINOR rule (parsePriceAmountMinor): digits, at most 100,000,000. */
export function amountMinor(text) {
  if (!/^[1-9][0-9]{0,8}$/.test(text)) return null;
  const amount = Number(text);
  return amount <= 100_000_000 ? amount : null;
}

const STRIPE_ID = { price: /^price_[A-Za-z0-9]{1,200}$/, prod: /^prod_[A-Za-z0-9]{1,200}$/ };

/** https://docs.stripe.com/api/prices/retrieve and https://docs.stripe.com/api/products/retrieve */
export async function checkStripe({ env, fetcher, registry, stripeVersion }) {
  const key = String(env.STRIPE_CATALOG_KEY ?? "").trim();
  if (!key) return skipped("stripe", "STRIPE_CATALOG_KEY is not set");
  const { price, product, retired: retiredFromEnv, amount: amountText } = liveStripeIds(env);
  if (!price || !product) return skipped("stripe", "STRIPE_LIVE_PRICE_ID and STRIPE_LIVE_PRODUCT_ID are not both set");
  const problems = [];
  if (!STRIPE_ID.price.test(price) || !STRIPE_ID.prod.test(product)) return result("stripe", [problem("stripe-config-invalid", "the configured Stripe price or product ID is not a Stripe ID")]);
  const amount = amountText ? amountMinor(amountText) : null;
  if (amountText && amount === null)
    problems.push(problem("stripe-config-invalid", "the configured amount is not whole minor units (the server refuses it: STRIPE_PRICE_AMOUNT_MINOR:missing_or_invalid)"));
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
    // The server sells in usd only and charges STRIPE_PRICE_AMOUNT_MINOR; a checkout whose price has
    // another unit amount is refused at completion (lineItems in managed-checkout.ts).
    if (p?.currency !== "usd") problems.push(problem("stripe-price-not-usd", "the configured price is not in usd, the only currency the server sells in"));
    if (amount !== null && p?.unit_amount !== amount)
      problems.push(problem("stripe-price-amount-mismatch", "the configured price's unit amount differs from the configured STRIPE_PRICE_AMOUNT_MINOR; the server would refuse every completed checkout"));
  }
  const productRead = await readJson(fetcher, `${STRIPE_API}/products/${product}`, headers);
  if (productRead.missing) problems.push(problem("stripe-product-missing", "the configured product does not exist"));
  else if (productRead.error) problems.push(problem("stripe-unreadable", `the configured product could not be read (${productRead.error})`));
  else if (productRead.body?.object !== "product" || productRead.body.active !== true) problems.push(problem("stripe-product-inactive", "the configured product is not active"));
  const lifetime = lifetimeRegistry(registry);
  const priceItem = lifetime.items.find((i) => i.provider === "stripe" && i.kind === "price");
  const productItem = lifetime.items.find((i) => i.provider === "stripe" && i.kind === "product");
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
  return result("stripe", problems, [
    `configured price and product read; ${retired.length} retired price(s) checked`,
    amountText ? "the price's unit amount was compared with the configured amount" : "no configured amount (STRIPE_LIVE_PRICE_AMOUNT_MINOR); the price's unit amount was not compared",
  ]);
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
export async function checkRevenueCat({ env, fetcher, registry, mapping = null, subscriptionPrices = {} }) {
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
  const { price: stripePrice, retired: retiredFromEnv } = liveStripeIds(env);
  const attached = new Map();
  const expectedTerms = new Map();
  const recurringIds = new Map([
    ["PROD_STRIPE_MONTHLY_PRICE_ID", subscriptionPrices.monthly],
    ["PROD_STRIPE_YEARLY_PRICE_ID", subscriptionPrices.yearly],
  ]);
  let checked = 0;
  for (const item of registry.items) {
    if (item.provider !== "revenuecat" || item.kind !== "product") continue;
    const lookup = registry.items.find((e) => e.provider === "revenuecat" && e.kind === "entitlement" && e.benefit === item.benefit && e.term === item.term)?.identifier;
    const recurring = item.term === "subscription";
    const liveId = recurring ? recurringIds.get(item.live_id_secret) : stripePrice;
    const retired = recurring ? [] : [...(item.retired_live_ids ?? []), ...retiredFromEnv];
    const ids = item.identifier ? [item.identifier] : [...new Set([liveId, ...retired].filter(Boolean))];
    const label = (id) => item.identifier ?? (item.logical_name + (id === liveId ? "" : " (retired)"));
    if (!item.identifier && !STRIPE_ID.price.test(liveId ?? "")) problems.push(problem("revenuecat-config-missing", `${item.logical_name} cannot be checked without a valid price`));
    for (const id of ids) {
      if (expectedTerms.has(id) && expectedTerms.get(id) !== item.term)
        problems.push(problem("revenuecat-term-conflict", "one store identifier has more than one access term"));
      expectedTerms.set(id, item.term);
    }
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
        attached.set(lookup, products.error ? { error: "revenuecat-unreadable" } : { ids: new Set(products.items.map((p) => p?.store_identifier)), products: products.items });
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
  // A correct attachment does not rule out a second attachment granting lifetime to a subscriber.
  for (const [key, entry] of attached) {
    const entitlement = registry.items.find((e) => e.provider === "revenuecat" && e.kind === "entitlement" && e.identifier === key);
    for (const id of entry.ids ?? []) {
      if ((expectedTerms.has(id) && expectedTerms.get(id) !== entitlement.term) || id === APPLE_BACKUP_ID)
        problems.push(problem("revenuecat-term-conflict", `entitlement ${key} contains a product with the wrong term`));
    }
  }
  const notes = [`${checked} registered product(s) checked against their entitlements`];
  notes.push(...(await storeCoverageNotes(fetcher, project, headers, registry, attached)));
  if (mapping) {
    const read = [...attached.values()].filter((e) => e.products).flatMap((e) => e.products);
    problems.push(...changedMappingIds(mapping, read));
    notes.push("the proposed mapping's product IDs were compared with RevenueCat");
  }
  return result("revenuecat", dedupe(problems), notes);
}

/**
 * Report only: for each registered RevenueCat product with a fixed identifier, the store types of
 * the RevenueCat apps that carry it, next to the stores the registry expects. Identifiers and store
 * types only. https://www.revenuecat.com/docs/api-v2/app (GET /v2/projects/{id}/apps).
 */
export async function storeCoverageNotes(fetcher, project, headers, registry, attached) {
  const apps = await rcList(fetcher, `/v2/projects/${project}/apps?limit=100`, headers);
  if (apps.error) return [`store coverage not read (apps: ${apps.error})`];
  const typeOf = new Map(apps.items.map((a) => [a?.id, typeof a?.type === "string" ? safeId(a.type) : "(unrecognised)"]));
  const read = [...attached.values()].filter((e) => e.products).flatMap((e) => e.products);
  const notes = [];
  for (const item of registry.items) {
    if (item.provider !== "revenuecat" || item.kind !== "product" || !item.identifier) continue;
    const found = [...new Set(read.filter((p) => p?.store_identifier === item.identifier).map((p) => typeOf.get(p?.app_id) ?? "(no app)"))].sort();
    const expected = [...(item.stores ?? [])].sort();
    const missing = expected.filter((s) => !found.includes(s));
    notes.push(`store coverage: ${safeId(item.identifier)} is on ${found.join(", ") || "no store"}; registry expects ${expected.join(", ") || "none"}${missing.length ? `; not in RevenueCat: ${missing.join(", ")}` : ""}`);
  }
  return notes;
}

/**
 * Proposed mapping entries whose product_id is not the RevenueCat product with that store
 * identifier (and app, when RevenueCat names one). A changed ID makes the server ignore that
 * product's purchases. Identifiers only; no product ID is printed.
 */
export function changedMappingIds(mappingText, rcProducts) {
  let entries;
  try {
    entries = JSON.parse(mappingText);
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];
  const problems = [];
  for (const entry of entries) {
    const sameStoreId = rcProducts.filter((p) => p?.store_identifier === entry?.store_identifier && (!p?.app_id || p.app_id === entry?.app_id));
    if (!sameStoreId.length) continue; // not attached: the registry checks above report it
    if (!sameStoreId.some((p) => p?.id === entry?.product_id))
      problems.push(problem("revenuecat-mapping-id-changed", `the proposed mapping for ${entry.store === "stripe" ? "the Stripe price" : safeId(entry.store_identifier)} on ${safeId(entry.store)} names another product ID than RevenueCat's`));
  }
  return problems;
}

/** An identifier fit for a public log, or a placeholder. */
const safeId = (value) => (typeof value === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(value) ? value : "(unrecognised)");

function dedupe(problems) {
  const seen = new Set();
  return problems.filter((p) => !seen.has(`${p.code} ${p.detail}`) && seen.add(`${p.code} ${p.detail}`));
}

// A workflow retry knows the requested marketing version and build. A scheduled check
// has no release inputs and must find a unique waiting iOS version for this app.
async function appleSubscriptionsTogether(client, catalog, env, plans) {
  const submit = env.RELEASE_MODE === "submit";
  const waiting = plans.some(s => s.state === "WAITING_FOR_REVIEW");
  if (!submit && !waiting) return true;
  if (submit && !waiting) {
    // The release job attaches these draft revisions, then calls readAppleSubmission again after sending.
    const platforms = env.RELEASE_PLATFORMS === "macos" ? [PLATFORMS.macos] : [PLATFORMS.ios];
    if (!(await firstReviewItems(client, catalog, platforms))?.length) return true;
  }
  const { data, included } = await client.list(`/v1/apps/${APP.id}/appStoreVersions`, {
    "filter[platform]": PLATFORMS.ios, include: "build", limit: 200,
  });
  const versions = data.map(row => summarizeVersion(row, included)).filter(v => v.platform === PLATFORMS.ios &&
    (submit ? v.versionString === env.RELEASE_VERSION : v.state === "WAITING_FOR_REVIEW"));
  if (!waiting) return versions.every(v => !["WAITING_FOR_REVIEW", "IN_REVIEW"].includes(v.state));
  const [version] = versions;
  if (versions.length !== 1 || !version.id || !version.buildNumber || version.state !== "WAITING_FOR_REVIEW" ||
      (submit && version.buildNumber !== env.RELEASE_BUILD)) return false;
  const submissions = (await client.list("/v1/reviewSubmissions", {
    "filter[app]": APP.id, "filter[platform]": PLATFORMS.ios, "filter[state]": "WAITING_FOR_REVIEW",
    include: "appStoreVersionForReview", limit: 50,
  })).data.map(summarizeSubmission).filter(s => s.platform === PLATFORMS.ios && s.state === "WAITING_FOR_REVIEW" &&
    s.versionForReviewId === version.id && s.submittedDate);
  if (submissions.length !== 1 || !submissions[0].id) return false;
  const review = await readAppleSubmission(client, catalog, submissions[0].id);
  return !review.missing.length && review.versionIds.length === 1 && review.versionIds[0] === version.id;
}

/** https://developer.apple.com/documentation/appstoreconnectapi/get-v1-apps-_id_-inapppurchasesv2 */
export async function checkAppleIap({ env, fetcher, now = Date.now }) {
  if (!env.ASC_ISSUER_ID || !env.ASC_KEY_ID || !env.ASC_PRIVATE_KEY) return skipped("apple-iap", "ASC_ISSUER_ID, ASC_KEY_ID and ASC_PRIVATE_KEY are not all set");
  try {
    checkKeyValues({ issuerId: env.ASC_ISSUER_ID, keyId: env.ASC_KEY_ID, privateKey: env.ASC_PRIVATE_KEY });
    const tokenFor = () => makeToken({ issuerId: env.ASC_ISSUER_ID, keyId: env.ASC_KEY_ID, privateKey: env.ASC_PRIVATE_KEY, now: now() });
    const client = createAscClient({ fetchImpl: fetcher, tokenFor, readOnly: true });
    const catalog = await readAppleCatalog(client);
    const lifetime = catalog.iaps.filter(i => i.productId === APP.iapProductId);
    if (lifetime.length !== 1 || lifetime[0].state !== "APPROVED" || lifetime[0].type !== "NON_CONSUMABLE")
      return result("apple-iap", [problem("apple-iap-not-approved", `Expected one approved non-consumable ${APP.iapProductId}`)]);
    const products = [...catalog.iaps, ...catalog.subscriptions];
    const expected = [...APPLE_SUBSCRIPTION_IDS, APPLE_BACKUP_ID];
    const pending = p => ["WAITING_FOR_REVIEW", "IN_REVIEW"].includes(p.state);
    if (!acceptsAppleProduct(APP.iapProductId, 1, "device") || !acceptsAppleProduct(APP.iapProductId, 2, "device") ||
        !acceptsAppleProduct(APPLE_BACKUP_ID, 2, "backup") ||
        APPLE_SUBSCRIPTION_IDS.some(id => !acceptsAppleProduct(id, 2, "device")) ||
        catalog.subscriptions.some(p => pending(p) && !isAppleSubscription(p.productId)) ||
        catalog.iaps.some(p => pending(p) && (p.type !== "NON_CONSUMABLE" || isAppleSubscription(p.productId) ||
          !acceptsAppleProduct(p.productId, 2, p.productId === APPLE_BACKUP_ID ? "backup" : "device"))))
      return result("apple-iap", [problem("apple-sandbox-unsupported", "A product has no compatible App Review route")]);
    const plans = catalog.subscriptions.filter(s => APPLE_SUBSCRIPTION_IDS.includes(s.productId));
    if (!await appleSubscriptionsTogether(client, catalog, env, plans))
      return result("apple-iap", [problem("apple-submission-mismatch", "Both subscriptions must be waiting with the exact iOS version and build")]);
    const notes = [`${APP.iapProductId} is APPROVED`];
    for (const id of expected) {
      const item = products.find(p => p.productId === id);
      notes.push(item ? `${id} is ${item.state}` : `${id} is planned and missing from the Apple catalog`);
    }
    return result("apple-iap", [], notes);
  } catch (error) {
    if (error.code === "apple-catalog") return result("apple-iap", [problem("apple-submission-mismatch", "Apple catalog or first review revisions are incomplete")]);
    return result("apple-iap", [problem("apple-unreadable", `App Store Connect could not confirm the Still Pro catalog (${error.code ?? "error"})`)]);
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

/** release-apple.yml's platforms input. */
export const APPLE_PLATFORM_CHOICES = Object.freeze(["both", ...Object.keys(PLATFORMS)]);

/**
 * The Apple sales surfaces one release sells on, exactly as apple-release.mjs asks the sales list:
 * ios is apple_mobile_host, macos is apple_macos_host, both is both.
 */
export function appleSurfaces(choice) {
  if (!APPLE_PLATFORM_CHOICES.includes(choice)) throw new UsageError(`--apple-platforms is ${APPLE_PLATFORM_CHOICES.join(", ")}`);
  const platforms = choice === "both" ? [PLATFORMS.ios, PLATFORMS.macos] : [PLATFORMS[choice]];
  return platforms.map((platform) => SALES_SURFACE[platform]);
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== "check") throw new UsageError("the only command is check");
  const options = { surfaces: [], advisory: [], only: null, salesSource: "live", salesMode: "on", offline: false, liveBodyAdvisory: false, failSkipped: false };
  let applePlatforms = null;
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
      else if (surface === "apple") options.surfaces.push({ surface: "apple", build });
      else if (Object.hasOwn(SALES_SURFACES, surface)) options.surfaces.push({ surface, build });
      else throw new UsageError(`unknown surface ${surface} (${[...Object.keys(SALES_SURFACES), "apple", "server"].join(", ")})`);
      if (extra.length || (build !== undefined && !BUILD_PATTERN.test(build))) throw new UsageError("--surface takes <surface> or <surface>=<version>");
      i += 1;
    } else if (flag === "--apple-platforms") {
      applePlatforms = value(i, flag);
      appleSurfaces(applePlatforms);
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
    } else if (flag === "--catalog-bootstrap") options.catalogBootstrap = true;
    else if (flag === "--offline") options.offline = true;
    else if (flag === "--live-body-advisory") options.liveBodyAdvisory = true;
    else if (flag === "--fail-skipped") options.failSkipped = true;
    else throw new UsageError(`unknown option ${flag}`);
  }
  for (const name of [...(options.only ?? []), ...options.advisory]) if (!CHECKS.includes(name)) throw new UsageError(`unknown check ${name} (${CHECKS.join(", ")})`);
  if (options.proposedMappingsEnv === "QA_STAGE_" &&
      (options.only?.join(",") !== "access-mappings" || options.receipt || !options.failSkipped || options.advisory.length))
    throw new UsageError("sandbox prices require the isolated access-mappings check without a release receipt");
  if (options.catalogBootstrap && (options.salesMode !== "on" || options.salesSource !== "live" || options.only?.join(",") !== "stripe,revenuecat" || !options.failSkipped ||
    options.receipt || options.offline || options.advisory.length || options.surfaces.length || options.proposedMappings || options.proposedMappingsEnv))
    throw new UsageError("--catalog-bootstrap requires --only stripe,revenuecat --fail-skipped and cannot certify a release");
  if (options.proposedMappings && options.proposedMappingsEnv) throw new UsageError("use --proposed-mappings or --proposed-mappings-env, not both");
  if (options.salesMode === "off" && options.salesSource !== "proposed") throw new UsageError("--sales-mode off describes a proposed sales policy: use it with --sales-source proposed");
  if (applePlatforms !== null && !options.surfaces.some(({ surface }) => surface === "apple")) throw new UsageError("--apple-platforms needs --surface apple[=<version>]");
  options.surfaces = options.surfaces.flatMap(({ surface, build }) => (surface === "apple" ? appleSurfaces(applePlatforms ?? "both").map((s) => ({ surface: s, build })) : [{ surface, ...(surface === "server" ? {} : { build }) }]));
  return options;
}

/** Run the selected checks. `deps` replaces every outside read in tests. */
export async function runGate(options, deps = {}) {
  const env = deps.env ?? process.env;
  const root = deps.root ?? ROOT;
  const fetcher = cachingPolicyFetch(deps.fetch ?? fetch);
  const registered = deps.registry ?? loadRegistry();
  const registry = options.catalogBootstrap ? lifetimeRegistry(registered) : registered;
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
  const readProposed = () => {
    if (options.proposedMappings) return JSON.parse(readFileSync(options.proposedMappings, "utf8"));
    if (options.proposedMappingsEnv) return proposedFromEnv(env, options.proposedMappingsEnv);
    return null;
  };

  // Bodies the shipped clients must parse: what production serves now and what a change would serve.
  // The live body is advisory when this run is about to replace it (--sales-source proposed) or does
  // not change it (--live-body-advisory): a broken live body must not block its own repair.
  const liveAdvisory = options.salesSource === "proposed" || options.liveBodyAdvisory;
  const proposedBodies = [];
  if (options.proposedSalesBody) proposedBodies.push({ label: "proposed sales body", bytes: new Uint8Array(readFileSync(options.proposedSalesBody)), fromFile: true });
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
    const bodies = [...(liveBytes ? [{ label: "live production sales body", bytes: liveBytes, advisory: liveAdvisory }] : []), ...proposedBodies];
    const work = mkdtempSync(join(tmpdir(), "purchase-gate-"));
    try {
      const outcome = await checkShippedGrammars({
        bodies,
        revisions: (deps.readGrammarRevisions ?? readGrammarRevisions)(root),
        evaluate: deps.evaluateGrammar ?? ((source, name, bytes) => evaluateTsGrammar(source, work, name, bytes)),
      });
      if (!liveBytes) outcome.notes.push(options.offline ? "--offline: only committed bodies were checked" : "the live body could not be read (see sales-list); only committed bodies were checked");
      return outcome;
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
  await guard("access-mappings", () =>
    checkAccessMappings({
      registry,
      coverage: deps.coverage ?? defaultCoverage(root),
      proposed: readProposed(),
      sandbox: options.proposedMappingsEnv === "QA_STAGE_",
      runParsers: deps.runParsers ?? denoParsers(root),
    }));
  let prices;
  const readPrices = async () => {
    if (!registry.items.some((item) => item.provider === "stripe" && item.term === "subscription")) return {};
    const reader = deps.readSubscriptionPrices ?? (await import("./payments-catalog.mjs")).readSubscriptionPrices;
    prices ??= reader({ env, fetcher, stripeVersion: deps.stripeVersion ?? serverStripeVersion(root) });
    return prices;
  };
  await guard("stripe", async () => {
    const report = await checkStripe({ env, fetcher, registry, stripeVersion: deps.stripeVersion ?? serverStripeVersion(root) });
    if (report.status === "pass") await readPrices();
    return report;
  });
  await guard("revenuecat", async () => checkRevenueCat({
    env, fetcher, registry, mapping: readProposed()?.ACCESS_PROVIDER_PRODUCTS_JSON ?? null,
    subscriptionPrices: env.REVENUECAT_CATALOG_KEY ? await readPrices() : {},
  }));
  await guard("apple-iap", () => checkAppleIap({ env, fetcher, now: deps.now }));
  await guard("checkout-probe", () =>
    checkCheckoutProbe({ fetcher, origin: deps.origin, configText: deps.configText ?? readFileSync(join(root, "supabase/config.toml"), "utf8") }));

  for (const r of results) {
    if (r.status === "fail" && options.advisory.includes(r.name)) r.status = "warn";
    // The emergency sales-off switch is never blocked: an off policy stops new sales on purpose, and
    // a broken live body, an outage or a stale check must not keep sales running.
    if (r.status === "fail" && options.salesMode === "off") {
      r.status = "warn";
      r.notes.push("advisory: --sales-mode off is never blocked");
    }
    // Jobs that exist only for a keyed check must not pass without running it.
    if (r.status === "skipped" && options.failSkipped) {
      r.status = "fail";
      r.problems.push(problem("check-skipped", `${r.name} did not run (${r.notes.join("; ")}) and --fail-skipped was given`));
    }
  }
  return results;
}

/** The environments whose keys the gate and abilities-check.yml read. */
export const GATE_ENVIRONMENTS = Object.freeze(["payments-catalog", "apple-release", "supabase-production", "posthog-config", "cancellation-relay"]);

/**
 * Read-only: `environment` exists, admins cannot bypass it, and only main may use it (a custom
 * branch policy listing exactly main), the strict form apple-release.mjs uses. Returns issue codes.
 */
export async function readEnvironmentProtection(environment, { env = process.env, fetcher = fetch } = {}) {
  if (!GATE_ENVIRONMENTS.includes(environment)) throw new UsageError(`--environment is ${GATE_ENVIRONMENTS.join(" or ")}`);
  const base = `https://api.github.com/repos/${REPOSITORY.repository}`;
  const get = async (path) => {
    const reply = await fetcher(`${base}${path}`, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...(env.GH_TOKEN ? { Authorization: `Bearer ${env.GH_TOKEN}` } : {}) },
    });
    if (reply.status === 404) return { missing: true };
    if (!reply.ok) return { unavailable: true };
    return { json: await reply.json() };
  };
  const found = await get(`/environments/${environment}`);
  if (found.unavailable) return ["github-unavailable"];
  let branches;
  if (found.json?.deployment_branch_policy?.custom_branch_policies === true) {
    const read = await get(`/environments/${environment}/deployment-branch-policies?per_page=100`);
    if (read.unavailable) return ["github-unavailable"];
    branches = read.json;
  }
  return checkEnvironmentProtection({ environment: found.json ?? null, branches }, environment, { requireMainOnly: true });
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
    for (const p of r.problems) lines.push(`  - ${p.code}${p.advisory && r.status === "fail" ? " (advisory)" : ""}: ${p.detail}`);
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
  if (argv[0] === "protection") {
    const environment = argv[1] === "--environment" && argv.length === 3 ? argv[2] : null;
    if (!GATE_ENVIRONMENTS.includes(environment)) {
      err.write(`usage: purchase-gate.mjs protection --environment ${GATE_ENVIRONMENTS.join("|")}\n`);
      return 2;
    }
    let issues;
    try {
      issues = await readEnvironmentProtection(environment, { env: deps.env ?? process.env, fetcher: deps.fetch ?? fetch });
    } catch {
      issues = ["github-unavailable"];
    }
    out.write(issues.length ? `purchase-gate: ${environment} safeguards are not in place: ${issues.join(", ")}\n` : `purchase-gate: ${environment} is main-only with no admin bypass\n`);
    return issues.length ? 1 : 0;
  }
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    err.write(`${error.message}\nusage: purchase-gate.mjs check [--surface <surface>[=<version>]]... [--apple-platforms both|ios|macos] [--proposed-sales-body <file>] [--sales-source live|proposed] [--sales-mode on|off] [--live-body-advisory] [--proposed-mappings <file> | --proposed-mappings-env <PREFIX>] [--only <check>,...] [--advisory <check>]... [--fail-skipped] [--receipt <file>] [--offline]\n`);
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
