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
 * Ask a deployed policy function the question the apps ask on Buy. Returns the problems found;
 * empty means every surface of this version can sell there now. Any failure is a problem, never a pass.
 * `required` narrows the question to exact admissions; a release line with the paid tier off needs
 * none, and is not asked about.
 */
export async function liveSalesProblems(origin, versions, fetcher = fetch, required = null) {
  const needs = versions.paidTier ? (required ?? requiredSalesBuilds(versions)) : [];
  if (!needs.length) return [];
  let url;
  try {
    url = new URL(POLICY_PATH, origin);
  } catch {
    return ["the origin is not a URL"];
  }
  if (url.protocol !== "https:" || url.origin !== origin.replace(/\/$/, "")) return ["the origin must be a bare https origin"];
  let policy;
  try {
    const reply = await fetcher(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ namespace: "sales", environment: "production" }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (reply.status !== 200) return [`the policy function answered ${reply.status}`];
    policy = await reply.json();
  } catch {
    return ["the policy function could not be read"];
  }
  if (policy?.environment !== "production" || !Number.isSafeInteger(policy?.revision)) return ["the answer is not a production sales policy"];
  const problems = [];
  if (policy.salesEnabled !== true) problems.push(`sales are off at revision ${policy.revision}`);
  const missing = missingFrom(needs, policy.builds);
  if (missing.length) problems.push(`revision ${policy.revision} does not admit ${describeMissing(missing)}`);
  return problems;
}

const USAGE = "usage: sales-admission.mjs check | live [https://project-origin] [--only <surface>=<version>]...\n";
/** Refuse (throw) unless production can sell the version in version.json on every surface now. */
export async function assertProductionSells(versions, fetcher = fetch) {
  const problems = await liveSalesProblems(PRODUCTION_SUPABASE_ORIGIN, versions, fetcher);
  if (problems.length) throw new Error(`Production cannot sell this version yet: ${problems.join("; ")}.\n${FIX}`);
}

const FIX = "Add the version to PRODUCTION_SALES_BUILDS and both production-sales-policy SQL templates, then apply it: docs/release/production-sales-policy.md.";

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
      process.stderr.write(`Production cannot sell this version yet: ${problems.join("; ")}.\n${FIX}\n`);
      process.exitCode = 1;
    } else if (!versions.paidTier) process.stdout.write("this release line does not sell, so it needs no admission\n");
    else process.stdout.write(`production admits ${only ? describeMissing(only) : "this version on every surface"}\n`);
  } else {
    process.stderr.write(USAGE);
    process.exitCode = 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
