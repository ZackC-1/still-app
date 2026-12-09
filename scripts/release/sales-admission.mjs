#!/usr/bin/env node
// Can the version in version.json sell Still Pro?
//
// The production sales policy lists the exact versions allowed to sell, per surface. A Buy from a
// version that is not listed is refused before any charge. Version 3.0.1 shipped on 3 December 2026
// without being listed, and every purchase attempt on it was refused until the list was corrected.
//
//   node scripts/release/sales-admission.mjs check            exit 1 unless the reviewed list in
//                                                             scripts/backend/deploy/operations.mjs
//                                                             admits version.json on every surface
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
// (Chrome and Firefox by hand), the Chrome release workflow before a store upload, and
// apps/apple/scripts/archive.sh. `live` sends the same public question the apps send, with no
// account, key or identifier, to the pinned production project (or to an https origin given as the
// next argument). Nothing here writes anywhere or talks to a store.

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PRODUCTION_SUPABASE_ORIGIN } from "./access-trust.mjs";
import { readVersions } from "./version.mjs";

/** Each selling surface, and the version.json key whose value it sends, verbatim, with a Buy. */
export const SALES_SURFACES = Object.freeze({
  chrome_desktop: "extension",
  firefox_desktop: "extension",
  apple_mobile_host: "apple",
  apple_macos_host: "apple",
});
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
    if (!Object.hasOwn(SALES_SURFACES, surface) || extra.length || !/^[a-z0-9][a-z0-9._-]{0,95}$/.test(build ?? ""))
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

const USAGE = "usage: sales-admission.mjs check | live [https://project-origin] [--only <surface>=<version>]... | live [https://project-origin] --all-listed\n";
/** Refuse (throw) unless production can sell the version in version.json on every surface now. */
export async function assertProductionSells(versions, fetcher = fetch) {
  const problems = await liveSalesProblems(PRODUCTION_SUPABASE_ORIGIN, versions, fetcher);
  if (problems.length) throw new Error(`Production cannot sell this version yet: ${problems.join("; ")}.\n${adviceFor(problems)}`);
}

const FIX = "Add the version to PRODUCTION_SALES_BUILDS and both production-sales-policy SQL templates, then apply it: docs/release/production-sales-policy.md.";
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
  const versions = readVersions();
  const origin = rest[0]?.startsWith("https://") ? rest.shift() : PRODUCTION_SUPABASE_ORIGIN;
  if (command === "check") {
    // Loaded here only: the packagers import this file and have no use for the deploy tooling.
    const { PRODUCTION_SALES_BUILDS } = await import("../backend/deploy/operations.mjs");
    const missing = missingSalesAdmissions(versions, PRODUCTION_SALES_BUILDS);
    if (missing.length) {
      process.stderr.write(`The reviewed sales list does not admit ${describeMissing(missing)}. Every Buy on that version would be refused.\n${FIX}\n`);
      process.exitCode = 1;
    } else process.stdout.write("the reviewed sales list admits this version on every surface\n");
  } else if (command === "live" && rest.includes("--all-listed")) {
    if (rest.length !== 1) {
      process.stderr.write(`--all-listed takes no other option\n${USAGE}`);
      process.exitCode = 2;
      return;
    }
    const { PRODUCTION_SALES_BUILDS } = await import("../backend/deploy/operations.mjs");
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
