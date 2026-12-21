#!/usr/bin/env node
// Can the version in version.json sell Still Pro?
//
// The production sales policy lists the exact versions allowed to sell, per surface. A Buy from a
// version that is not listed is refused before any charge. Version 3.0.1 shipped on 3 December 2026
// without being listed, and every purchase attempt on it was refused until the list was corrected.
//
//   node scripts/release/sales-admission.mjs check            exit 1 unless the reviewed list in
//                                                             admits version.json on every surface
//                                                             and both SQL templates and pins match
//   node scripts/release/sales-admission.mjs sync             append any missing admissions and
//                                                             regenerate production sales SQL and pins
//   node scripts/release/sales-admission.mjs live             exit 1 unless the policy production
//                                                             serves right now admits it
//   node scripts/release/sales-admission.mjs live --only chrome_desktop=3.0.1
//                                                             the same, for exactly the named
//                                                             surface and version (repeatable)
//   node scripts/release/sales-admission.mjs live --all-listed
//                                                             exit 1 unless production sells and
//                                                             admits every surface and version on
//                                                             the reviewed list; prints the live
//                                                             revision (policy_expected_revision)
//
// `check` runs in CI on every change (scripts/release/release.test.mjs). `live` must pass before a
// package goes to any store: a list that is merged but not yet applied to production still refuses
// every Buy. Every command that builds a store package asks it first and refuses: package.mjs
// (Chrome and Firefox by hand), the Chrome release workflow before a store upload, the Firefox
// release workflow before a submission, and
// apps/apple/scripts/archive.sh. `live` sends the same public question the apps send, with no
// account, key or identifier, to the pinned production project (or to an https origin given as the
// next argument). Only sync writes, to local release files. Nothing here talks to a store.

import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PRODUCTION_SUPABASE_ORIGIN, sha256 } from "./access-trust.mjs";
import { MAX_SALES_BUILDS, PRODUCTION_SALES_BUILDS, PRODUCTION_SALES_SQL, SALES_SURFACES } from "./sales-list.mjs";
import { readVersions, ROOT } from "./version.mjs";

/** @typedef {{ surface: keyof typeof SALES_SURFACES, build: string }} SalesBuild */
/** The CLI build format, which also keeps quotes out of the SQL literal. */
export const BUILD_PATTERN = /^[a-z0-9][a-z0-9._-]{0,95}$/;
const SALES_LIST_PATH = "scripts/release/sales-list.mjs";
const BEGIN_LIST = "// BEGIN GENERATED SALES LIST: written by node scripts/release/sales-admission.mjs sync";
const END_LIST = "// END GENERATED SALES LIST";

export const POLICY_PATH = "/functions/v1/product-policy";

/** The admissions a paid release needs; none when the release line ships with the paid tier off. */
export function requiredSalesBuilds(versions) {
  if (!versions.paidTier) return [];
  return Object.entries(SALES_SURFACES).map(([surface, key]) => ({ surface, build: versions[key] }));
}

/** The entries of `required` that `builds` lacks. The match is exact, as it is in every client. */
export function missingFrom(required, builds) {
  const listed = Array.isArray(builds) ? builds : [];
  return required.filter((need) => !listed.some((entry) => entry?.surface === need.surface && entry?.build === need.build));
}

/** The required admissions of this version that `builds` lacks. */
export function missingSalesAdmissions(versions, builds) {
  return missingFrom(requiredSalesBuilds(versions), builds);
}

/**
 * `--only <surface>=<build>` pairs from a command line: the exact admissions one release needs (a
 * store upload of one package), instead of every surface at the version in version.json.
 * Returns null when none is given; throws on anything that is not a selling surface and a version.
 */
export function onlyOption(args) {
  const pairs = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] !== "--only") throw new Error(`unexpected argument ${args[i]}`);
    const [surface, build, ...extra] = String(args[i += 1] ?? "").split("=");
    if (!Object.hasOwn(SALES_SURFACES, surface) || extra.length || !BUILD_PATTERN.test(build ?? ""))
      throw new Error("--only needs <surface>=<version> for a selling surface");
    pairs.push({ surface, build });
  }
  return pairs.length ? pairs : null;
}

export function describeMissing(missing) {
  return missing.map(({ surface, build }) => `${surface} ${build}`).join(", ");
}

/**
 * Every committed revision of version.json that declared the paid tier on, whose versions the
 * reviewed list does not admit on every surface. `history` is [{ hash, versions }]; `exempt` names
 * revisions that never shipped as a paid release, by full commit hash.
 */
export function historicalSalesGaps(history, builds, exempt = []) {
  return history
    .filter(({ hash }) => !exempt.includes(hash))
    .map(({ hash, versions }) => ({ hash, missing: missingSalesAdmissions(versions, builds) }))
    .filter(({ missing }) => missing.length);
}

/** The admission list in a production-sales-policy SQL template's text. Throws when there is none. */
export function templateBuilds(sql) {
  const match = /v_template constant jsonb := '([^']+)'/.exec(sql);
  if (!match) throw new Error("no v_template in the sales policy SQL");
  const builds = JSON.parse(match[1]).builds;
  if (!Array.isArray(builds)) throw new Error("the sales policy template has no builds");
  return builds;
}

/**
 * Entries an earlier committed list admitted that `builds` no longer does. `previous` is
 * [{ hash, builds }]; `retired` names entries removed deliberately (the list holds at most 32).
 */
export function removedSalesBuilds(previous, builds, retired = []) {
  const seen = new Set();
  const removed = [];
  for (const { hash, builds: before } of previous)
    for (const entry of missingFrom(missingFrom(before, retired), builds)) {
      const key = `${entry.surface} ${entry.build}`;
      if (seen.has(key)) continue;
      seen.add(key);
      removed.push({ hash, ...entry });
    }
  return removed;
}

/**
 * @param {readonly SalesBuild[]} builds
 * @param {{off: string, on: string}} pins
 * @returns {string} The generated block including both marker lines and the final newline.
 */
export function renderSalesListBlock(builds, pins) {
  const declaration = "export const";
  return [
    BEGIN_LIST,
    `${declaration} PRODUCTION_SALES_BUILDS = Object.freeze(`,
    "  [",
    ...builds.map(({ surface, build }) => `    [${JSON.stringify(surface)}, ${JSON.stringify(build)}],`),
    "  ].map(([surface, build]) => Object.freeze({ surface, build })),",
    ");",
    `${declaration} PRODUCTION_SALES_SQL_SHA256 = Object.freeze({`,
    `  off: "${pins.off}",`,
    `  on: "${pins.on}",`,
    "});",
    END_LIST,
    "",
  ].join("\n");
}

/**
 * Plan the generated text without reading or writing files.
 * @param {{builds: readonly SalesBuild[], versions: object, templates: {off: object, on: object},
 *   sql: {off: string, on: string}, listText: string}} input
 * @returns {{appended: SalesBuild[], builds: SalesBuild[], sql: {off: string, on: string},
 *   sha256: {off: string, on: string}, listText: string}}
 */
export function planSalesSync({ builds, versions, templates, sql, listText }) {
  const appended = missingFrom(requiredSalesBuilds(versions), builds);
  const next = [...builds, ...appended];
  if (next.length > MAX_SALES_BUILDS) {
    throw new Error(`The sales list holds at most ${MAX_SALES_BUILDS} entries. See the retirement procedure in docs/release/production-sales-policy.md.`);
  }
  const seen = new Set();
  for (const { surface, build } of next) {
    if (!Object.hasOwn(SALES_SURFACES, surface)) throw new Error(`Unknown selling surface: ${surface}`);
    if (typeof build !== "string" || !BUILD_PATTERN.test(build)) throw new Error(`Invalid sales build: ${build}`);
    const key = `${surface} ${build}`;
    if (seen.has(key)) throw new Error(`Duplicate sales build: ${key}`);
    seen.add(key);
  }

  const nextSql = {};
  const pins = {};
  for (const mode of ["off", "on"]) {
    const line = /^ {2}v_template constant jsonb := '([^']*)';$/gm;
    if ([...sql[mode].matchAll(line)].length !== 1) {
      throw new Error(`${PRODUCTION_SALES_SQL[mode]} must contain exactly one v_template line`);
    }
    const literal = JSON.stringify({ ...templates[mode], builds: next.map(({ surface, build }) => ({ surface, build })) });
    nextSql[mode] = sql[mode].replace(line, () => `  v_template constant jsonb := '${literal}';`);
    pins[mode] = sha256(nextSql[mode]);
  }

  const lines = listText.split("\n");
  const begin = lines.indexOf(BEGIN_LIST);
  const end = lines.indexOf(END_LIST);
  if (begin === -1 || end <= begin || begin !== lines.lastIndexOf(BEGIN_LIST) || end !== lines.lastIndexOf(END_LIST)) {
    throw new Error(`${SALES_LIST_PATH} must contain exactly one ordered pair of generated list markers`);
  }
  const block = lines.slice(begin, end + 1).join("\n");
  const prefix = begin ? `${lines.slice(0, begin).join("\n")}\n` : "";
  const suffix = listText.slice(prefix.length + block.length);
  const markedBlock = block + (suffix ? "\n" : "");
  return {
    appended,
    builds: next,
    sql: nextSql,
    sha256: pins,
    listText: prefix + listText.slice(prefix.length).replace(markedBlock, () => renderSalesListBlock(next, pins)),
  };
}

/** Read and plan under root. Write only changed files, or report them with write=false. */
export async function syncSalesFiles({ write = true, root = ROOT } = {}) {
  // The release scripts ship in the Firefox source bundle. The backend tooling stays lazy because
  // it is outside the bundle and the packagers only use the live check.
  const { PRODUCTION_SALES_TEMPLATES } = await import("../backend/deploy/operations.mjs");
  const paths = [PRODUCTION_SALES_SQL.off, PRODUCTION_SALES_SQL.on, SALES_LIST_PATH];
  const texts = await Promise.all(paths.map((path) => readFile(join(root, path), "utf8")));
  const [off, on, listText] = texts;
  const plan = planSalesSync({
    builds: PRODUCTION_SALES_BUILDS,
    versions: readVersions(root),
    templates: PRODUCTION_SALES_TEMPLATES,
    sql: { off, on },
    listText,
  });

  const generated = [plan.sql.off, plan.sql.on, plan.listText];
  const changed = [];
  for (const [index, path] of paths.entries()) {
    if (texts[index] === generated[index]) continue;
    changed.push(path);
    if (write) await writeFile(join(root, path), generated[index]);
  }
  return { appended: plan.appended, changed };
}

/** Read the sales policy a deployed policy function serves: { policy } or { problem }, never a throw. */
export async function readLivePolicy(origin, fetcher = fetch) {
  let url;
  try {
    url = new URL(POLICY_PATH, origin);
  } catch {
    return { problem: "the origin is not a URL" };
  }
  if (url.protocol !== "https:" || url.origin !== origin.replace(/\/$/, "")) return { problem: "the origin must be a bare https origin" };
  let policy;
  try {
    const reply = await fetcher(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ namespace: "sales", environment: "production" }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (reply.status !== 200) return { problem: `the policy function answered ${reply.status}` };
    policy = await reply.json();
  } catch {
    return { problem: "the policy function could not be read" };
  }
  if (policy?.environment !== "production" || !Number.isSafeInteger(policy?.revision)) return { problem: "the answer is not a production sales policy" };
  return { policy };
}

/** What stops `policy` selling every one of `needs` now; empty means all of them can sell. */
function policyProblems(policy, needs) {
  const problems = [];
  if (policy.salesEnabled !== true) problems.push(`sales are off at revision ${policy.revision}`);
  const missing = missingFrom(needs, policy.builds);
  if (missing.length) problems.push(`revision ${policy.revision} does not admit ${describeMissing(missing)}`);
  return problems;
}

/**
 * Ask a deployed policy function the question the apps ask on Buy. Returns the problems found;
 * empty means every surface of this version can sell there now. Any failure is a problem, never a pass.
 * `required` narrows the question to exact admissions; a release line with the paid tier off needs
 * none, and is not asked about.
 */
export async function liveSalesProblems(origin, versions, fetcher = fetch, required = null) {
  const needs = versions.paidTier ? (required ?? requiredSalesBuilds(versions)) : [];
  if (!needs.length) return [];
  const { policy, problem } = await readLivePolicy(origin, fetcher);
  return problem ? [problem] : policyProblems(policy, needs);
}

/**
 * Ask whether production sells, and admits every entry of the reviewed list (`builds`), in one read.
 * Returns { revision, problems }: revision is the live sales revision when it could be read, which
 * the protected workflow takes as policy_expected_revision. Whatever version.json says, every listed
 * version is asked about: people keep old versions for weeks.
 */
export async function liveListedReport(origin, builds, fetcher = fetch) {
  if (!Array.isArray(builds) || !builds.length) return { revision: null, problems: ["the reviewed sales list is empty"] };
  const { policy, problem } = await readLivePolicy(origin, fetcher);
  return problem ? { revision: null, problems: [problem] } : { revision: policy.revision, problems: policyProblems(policy, builds) };
}

const USAGE = "usage: sales-admission.mjs check | sync | live [https://project-origin] [--only <surface>=<version>]... | live [https://project-origin] --all-listed\n";
/** Refuse (throw) unless production can sell the version in version.json on every surface now. */
export async function assertProductionSells(versions, fetcher = fetch) {
  const problems = await liveSalesProblems(PRODUCTION_SUPABASE_ORIGIN, versions, fetcher);
  if (problems.length) throw new Error(`Production cannot sell this version yet: ${problems.join("; ")}.\n${adviceFor(problems)}`);
}

const FIX = "Run node scripts/release/sales-admission.mjs sync (version.mjs sync, set and bump-build run it too), commit the list and both production-sales-policy SQL files, then apply it: docs/release/production-sales-policy.md.";
const SALES_OFF = "Production sales are off: apply production-sales-policy with policy_mode=on (docs/release/production-sales-policy.md).";
const UNREAD = "The live policy could not be checked: retry, and if it keeps failing check that the product-policy function is deployed and answering. Nothing was found missing from the list.";

/** What to do about `problems`: the list fix only when a version is missing, never for a failed read. */
export function adviceFor(problems) {
  const advice = [];
  if (problems.some((problem) => / does not admit /.test(problem))) advice.push(FIX);
  if (problems.some((problem) => /^sales are off /.test(problem))) advice.push(SALES_OFF);
  if (!advice.length) advice.push(UNREAD);
  return advice.join("\n");
}

async function main([command, ...rest]) {
  if (command === "sync") {
    try {
      const { appended, changed } = await syncSalesFiles({ write: true });
      const additions = appended.length ? `appended ${describeMissing(appended)}; ` : "";
      const message = changed.length
        ? `${additions}rewrote ${changed.join(", ")}`
        : "the sales list and both production SQL templates are current";
      process.stdout.write(`${message}\n`);
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    }
    return;
  }
  const versions = readVersions();
  const origin = rest[0]?.startsWith("https://") ? rest.shift() : PRODUCTION_SUPABASE_ORIGIN;
  if (command === "check") {
    const missing = missingSalesAdmissions(versions, PRODUCTION_SALES_BUILDS);
    if (missing.length) {
      process.stderr.write(`The reviewed sales list does not admit ${describeMissing(missing)}. Every Buy on that version would be refused.\n${FIX}\n`);
      process.exitCode = 1;
    }
    try {
      const { changed } = await syncSalesFiles({ write: false });
      if (changed.length) {
        for (const path of changed) process.stderr.write(`sales sync would rewrite ${path}\n`);
        process.stderr.write("run: node scripts/release/sales-admission.mjs sync\n");
        process.exitCode = 1;
      }
    } catch (error) {
      process.stderr.write(`${error.message}\nrun: node scripts/release/sales-admission.mjs sync\n`);
      process.exitCode = 1;
    }
    if (!process.exitCode) process.stdout.write("the reviewed sales list admits this version on every surface\n");
  } else if (command === "live" && rest.includes("--all-listed")) {
    if (rest.length !== 1) {
      process.stderr.write(`--all-listed takes no other option\n${USAGE}`);
      process.exitCode = 2;
      return;
    }
    const { revision, problems } = await liveListedReport(origin, PRODUCTION_SALES_BUILDS);
    if (problems.length) {
      process.stderr.write(`Production cannot sell every listed version: ${problems.join("; ")}.\n${adviceFor(problems)}\n`);
      if (revision !== null) process.stderr.write(`the live sales revision is ${revision}\n`);
      process.exitCode = 1;
    } else process.stdout.write(`production admits all ${PRODUCTION_SALES_BUILDS.length} listed versions at revision ${revision}\n`);
  } else if (command === "live") {
    let only;
    try {
      only = onlyOption(rest);
    } catch (error) {
      process.stderr.write(`${error.message}\n${USAGE}`);
      process.exitCode = 2;
      return;
    }
    const problems = await liveSalesProblems(origin, versions, fetch, only);
    if (problems.length) {
      process.stderr.write(`Production cannot sell this version yet: ${problems.join("; ")}.\n${adviceFor(problems)}\n`);
      process.exitCode = 1;
    } else if (!versions.paidTier) process.stdout.write("this release line does not sell, so it needs no admission\n");
    else process.stdout.write(`production admits ${only ? describeMissing(only) : "this version on every surface"}\n`);
  } else {
    process.stderr.write(USAGE);
    process.exitCode = 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
