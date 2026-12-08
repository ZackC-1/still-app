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
//   node scripts/release/sales-admission.mjs live <origin>    exit 1 unless the policy that
//                                                             production serves right now admits it
//
// `check` runs in CI on every change (scripts/release/release.test.mjs). Run `live` with the
// production project's origin before submitting a package to any store: a list that is merged but
// not yet applied to production still refuses every Buy. `live` sends the same public question the
// apps send, with no account, key or identifier. Nothing here writes anywhere or talks to a store.

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PRODUCTION_SALES_BUILDS } from "../backend/deploy/operations.mjs";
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

/** The required admissions that `builds` lacks. The match is exact, as it is in every client. */
export function missingSalesAdmissions(versions, builds) {
  const listed = Array.isArray(builds) ? builds : [];
  return requiredSalesBuilds(versions).filter(
    (need) => !listed.some((entry) => entry?.surface === need.surface && entry?.build === need.build),
  );
}

export function describeMissing(missing) {
  return missing.map(({ surface, build }) => `${surface} ${build}`).join(", ");
}

/**
 * Ask a deployed policy function the question the apps ask on Buy. Returns the problems found;
 * empty means every surface of this version can sell there now. Any failure is a problem, never a pass.
 */
export async function liveSalesProblems(origin, versions, fetcher = fetch) {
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
  const missing = missingSalesAdmissions(versions, policy.builds);
  if (missing.length) problems.push(`revision ${policy.revision} does not admit ${describeMissing(missing)}`);
  return problems;
}

const FIX = "Add the version to PRODUCTION_SALES_BUILDS and both production-sales-policy SQL templates, then apply it: docs/release/production-sales-policy.md.";

async function main([command, origin]) {
  const versions = readVersions();
  if (command === "check") {
    const missing = missingSalesAdmissions(versions, PRODUCTION_SALES_BUILDS);
    if (missing.length) {
      process.stderr.write(`The reviewed sales list does not admit ${describeMissing(missing)}. Every Buy on that version would be refused.\n${FIX}\n`);
      process.exitCode = 1;
    } else process.stdout.write("the reviewed sales list admits this version on every surface\n");
  } else if (command === "live" && origin) {
    const problems = await liveSalesProblems(origin, versions);
    if (problems.length) {
      process.stderr.write(`Production cannot sell this version yet: ${problems.join("; ")}.\n${FIX}\n`);
      process.exitCode = 1;
    } else process.stdout.write("production admits this version on every surface\n");
  } else {
    process.stderr.write("usage: sales-admission.mjs check | live <https://project-origin>\n");
    process.exitCode = 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
