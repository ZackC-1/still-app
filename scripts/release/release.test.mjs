import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateKeyPairSync } from "node:crypto";
import { readStoreTrust, sha256, TRUST_FILE } from "./access-trust.mjs";
import { amoInstructions, assertPaidBuildEnv, buildPackages, cleanEnv, PINNED_ENV_KEYS, PUBLIC_ENV_KEYS, sourceEntries, treeEntries, unlistedViteReferences } from "./package.mjs";
import { assertBuildHistory, bumpBuild, committedRevisions, compareSemver, findMismatches, isShallow, packageVersion, parseVersions, readVersions, ROOT, setVersion, sync } from "./version.mjs";
import { OPERATIONS, PRODUCTION_SALES_TEMPLATES } from "../backend/deploy/operations.mjs";
import { PRODUCTION_SALES_BUILDS, PRODUCTION_SALES_SQL_SHA256, SALES_SURFACES, UNSOLD_PAID_REVISIONS, RETIRED_SALES_BUILDS, OWNER_RETIRED_PAID_REVISIONS, PAID_HISTORY_EXEMPT, PRODUCTION_SALES_SQL } from "./sales-list.mjs";
import { adviceFor, assertProductionSells, describeMissing, historicalSalesGaps, liveListedReport, liveSalesProblems, missingSalesAdmissions, onlyOption, planSalesSync, removedSalesBuilds, requiredSalesBuilds, syncSalesFiles, templateBuilds } from "./sales-admission.mjs";
import { createZip } from "./zip.mjs";

// The lowest appleBuild ever recorded on main when this guard was written. Raise it with every
// shipped build; it must never be lowered.
const BUILD_FLOOR = 9;

// Built from parts so this file, which ships in the source bundle, never contains the marker itself.
const MARKER = ["PLANTED", "MARKER"].join("-");

const VERSION_FILES = ["version.json", "packages/ext-chromium/package.json", "packages/ext-safari/package.json", "apps/apple/Still/Still.xcodeproj/project.pbxproj"];

function copyVersionFiles() {
  const root = mkdtempSync(join(tmpdir(), "still-version-"));
  for (const file of VERSION_FILES) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    cpSync(join(ROOT, file), join(root, file));
  }
  return root;
}

function unzipFile(zip, name) {
  const run = spawnSync("unzip", ["-p", zip, name], { encoding: "buffer" });
  assert.equal(run.status, 0, `unzip -p ${name} failed`);
  return run.stdout;
}

// ---- one version source ----

test("every consumer agrees with version.json", () => {
  assert.deepEqual(findMismatches(), []);
});

test("version.json is well formed", () => {
  assert.throws(() => parseVersions('{"extension":"2.1","apple":"2.1.0","appleBuild":9}'), /extension/);
  assert.throws(() => parseVersions('{"extension":"2.1.1","apple":"2.1.0","appleBuild":0}'), /appleBuild/);
  assert.throws(() => parseVersions('{"extension":"2.1.1","apple":"2.1.0","appleBuild":"9"}'), /appleBuild/);
  assert.equal(parseVersions('{"extension":"2.1.1","apple":"2.1.0","appleBuild":9}').paidTier, false, "a missing paidTier means false");
  assert.throws(() => parseVersions('{"extension":"2.1.1","apple":"2.1.0","appleBuild":9,"paidTier":"false"}'), /paidTier/);
  assert.equal(parseVersions('{"extension":"2.1.1","apple":"2.1.0","appleBuild":9,"paidTier":true}').paidTier, true);
  // Apple may use a two-part marketing version (App Store Connect allows it); extensions may not.
  assert.equal(parseVersions('{"extension":"3.0.0","apple":"3.0","appleBuild":11}').apple, "3.0");
  assert.throws(() => parseVersions('{"extension":"3.0.0","apple":"3","appleBuild":11}'), /apple/);
  assert.throws(() => parseVersions('{"extension":"3.0.0","apple":"3.0.0.1","appleBuild":11}'), /apple/);
  assert.equal(packageVersion("3.0"), "3.0.0");
  assert.equal(packageVersion("3.0.1"), "3.0.1");
});

test("a disagreeing consumer is reported, and sync repairs it", () => {
  const root = copyVersionFiles();
  try {
    const pkg = join(root, "packages/ext-chromium/package.json");
    writeFileSync(pkg, readFileSync(pkg, "utf8").replace(/"version": "[^"]+"/, '"version": "9.9.9"'));
    const pbx = join(root, "apps/apple/Still/Still.xcodeproj/project.pbxproj");
    writeFileSync(pbx, readFileSync(pbx, "utf8").replace(`MARKETING_VERSION = ${readVersions(root).apple};`, "MARKETING_VERSION = 8.8.8;"));
    const problems = findMismatches(root);
    assert.equal(problems.length, 2, problems.join("\n"));
    sync(root);
    assert.deepEqual(findMismatches(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("changing a version in version.json reaches the manifest source and every Xcode target", () => {
  const root = copyVersionFiles();
  try {
    const old = readVersions(root).apple;
    setVersion("extension", "99.2.0", root);
    setVersion("apple", "99.2", root);
    assert.equal(JSON.parse(readFileSync(join(root, "packages/ext-chromium/package.json"), "utf8")).version, "99.2.0");
    assert.equal(JSON.parse(readFileSync(join(root, "packages/ext-safari/package.json"), "utf8")).version, "99.2.0");
    let pbx = readFileSync(join(root, "apps/apple/Still/Still.xcodeproj/project.pbxproj"), "utf8");
    assert.equal(pbx.match(/MARKETING_VERSION = 99\.2;/g).length, 8);
    assert.equal(pbx.match(new RegExp(`MARKETING_VERSION = ${old.replaceAll(".", "\\.")};`, "g")), null);
    assert.deepEqual(findMismatches(root), []);
    setVersion("apple", "99.2.1", root);
    pbx = readFileSync(join(root, "apps/apple/Still/Still.xcodeproj/project.pbxproj"), "utf8");
    assert.equal(pbx.match(/MARKETING_VERSION = 99\.2\.1;/g).length, 8);
    assert.equal(JSON.parse(readFileSync(join(root, "packages/ext-safari/package.json"), "utf8")).version, "99.2.1");
    assert.deepEqual(findMismatches(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("setVersion refuses to go backwards", () => {
  const root = copyVersionFiles();
  try {
    assert.throws(() => setVersion("extension", "2.0.9", root), /refusing to lower/);
    assert.equal(compareSemver("2.10.0", "2.9.0"), 1);
    assert.equal(compareSemver("3.0", "3.0.0"), 0);
    assert.equal(compareSemver("3.0", "2.1.0"), 1);
    assert.throws(() => setVersion("apple", "1.9", root), /refusing to lower/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- a released version must be allowed to sell ----

// 3.0.1 shipped on 3 December 2026 without being added to the production sales list, and every Buy
// on it was refused before any charge. A version change now fails here until the list admits it.
test("the production sales list admits the version this repository ships, on every selling surface", () => {
  const missing = missingSalesAdmissions(readVersions(), PRODUCTION_SALES_BUILDS);
  assert.deepEqual(missing, [], `the production sales list does not admit ${describeMissing(missing)}: every Buy on that version would be refused. `
    + "Run node scripts/release/sales-admission.mjs sync (version.mjs sync, set and bump-build run it too), commit the list and both production-sales-policy SQL files, then apply it: docs/release/production-sales-policy.md.");
});

test("a paid version missing from the sales list is reported per surface; the match is exact; a free line needs none", () => {
  const versions = { extension: "3.0.2", apple: "3.1", appleBuild: 17, paidTier: true };
  assert.deepEqual(requiredSalesBuilds(versions), [
    { surface: "chrome_desktop", build: "3.0.2" },
    { surface: "firefox_desktop", build: "3.0.2" },
    { surface: "apple_mobile_host", build: "3.1" },
    { surface: "apple_macos_host", build: "3.1" },
  ]);
  assert.deepEqual(Object.keys(SALES_SURFACES), ["chrome_desktop", "firefox_desktop", "apple_mobile_host", "apple_macos_host"]);
  assert.deepEqual(missingSalesAdmissions(versions, PRODUCTION_SALES_BUILDS), requiredSalesBuilds(versions));
  // An Apple 3.1 is not 3.1.0, and one surface's admission never covers another's.
  const near = [{ surface: "apple_mobile_host", build: "3.1.0" }, { surface: "chrome_desktop", build: "3.0.2" }, { surface: "apple_macos_host", build: "3.1" }];
  assert.deepEqual(missingSalesAdmissions(versions, near), [{ surface: "firefox_desktop", build: "3.0.2" }, { surface: "apple_mobile_host", build: "3.1" }]);
  assert.deepEqual(missingSalesAdmissions(versions, undefined), requiredSalesBuilds(versions));
  assert.deepEqual(missingSalesAdmissions({ ...versions, paidTier: false }, []), []);
  // Earlier versions stay admitted: people keep an old version for weeks after an update ships.
  for (const [surface, build] of [["chrome_desktop", "3.0.0"], ["firefox_desktop", "3.0.0"], ["apple_mobile_host", "3.0"], ["apple_macos_host", "3.0"]])
    assert.ok(PRODUCTION_SALES_BUILDS.some((entry) => entry.surface === surface && entry.build === build), `${surface} ${build} was removed from the sales list`);
});

test("the live check passes only on a production policy that is on and admits every surface; any failure is a problem", async () => {
  const versions = { extension: "3.0.1", apple: "3.0.1", appleBuild: 16, paidTier: true };
  const body = { schema: 1, environment: "production", revision: 2, salesEnabled: true, builds: requiredSalesBuilds(versions) };
  const calls = [];
  const serve = (status, json) => async (url, init) => {
    calls.push({ url: String(url), init });
    return { status, json: async () => json };
  };
  assert.deepEqual(await liveSalesProblems("https://project.example", versions, serve(200, body)), []);
  assert.equal(calls[0].url, "https://project.example/functions/v1/product-policy");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), { namespace: "sales", environment: "production" });
  assert.deepEqual(Object.keys(calls[0].init.headers), ["Content-Type"], "no key, token or identifier is sent");
  // The 3 December 2026 state: revision 1 admitted only the launch versions.
  const launch = { ...body, revision: 1, builds: [{ surface: "chrome_desktop", build: "3.0.0" }, { surface: "firefox_desktop", build: "3.0.0" }, { surface: "apple_mobile_host", build: "3.0" }, { surface: "apple_macos_host", build: "3.0" }] };
  assert.deepEqual(await liveSalesProblems("https://project.example", versions, serve(200, launch)),
    ["revision 1 does not admit chrome_desktop 3.0.1, firefox_desktop 3.0.1, apple_mobile_host 3.0.1, apple_macos_host 3.0.1"]);
  assert.deepEqual(await liveSalesProblems("https://project.example", versions, serve(200, { ...body, salesEnabled: false })), ["sales are off at revision 2"]);
  assert.deepEqual(await liveSalesProblems("https://project.example", versions, serve(503, body)), ["the policy function answered 503"]);
  assert.deepEqual(await liveSalesProblems("https://project.example", versions, serve(200, { ...body, environment: "sandbox" })), ["the answer is not a production sales policy"]);
  assert.deepEqual(await liveSalesProblems("https://project.example", versions, async () => { throw new Error("offline"); }), ["the policy function could not be read"]);
  const before = calls.length;
  // The list fix is advised only when a version is missing; a failed read says to retry instead.
  assert.match(adviceFor(["revision 1 does not admit chrome_desktop 3.0.1"]), /sales-admission\.mjs sync/);
  assert.match(adviceFor(["sales are off at revision 2"]), /policy_mode=on/);
  assert.doesNotMatch(adviceFor(["sales are off at revision 2"]), /sales-admission\.mjs sync/);
  for (const failure of ["the policy function answered 503", "the policy function could not be read", "the answer is not a production sales policy"]) {
    assert.match(adviceFor([failure]), /retry.*product-policy function/s, failure);
    assert.doesNotMatch(adviceFor([failure]), /sales-admission\.mjs sync/, failure);
  }
  for (const origin of ["http://project.example", "https://project.example/other", "not a url"])
    assert.equal((await liveSalesProblems(origin, versions, serve(200, body))).length, 1, origin);
  assert.equal(calls.length, before, "a refused origin is never contacted");
  // One package's upload asks about exactly its own surface and version, whatever version.json says.
  const chrome302 = onlyOption(["--only", "chrome_desktop=3.0.2"]);
  assert.deepEqual(chrome302, [{ surface: "chrome_desktop", build: "3.0.2" }]);
  assert.deepEqual(await liveSalesProblems("https://project.example", versions, serve(200, body), chrome302), ["revision 2 does not admit chrome_desktop 3.0.2"]);
  assert.deepEqual(await liveSalesProblems("https://project.example", versions, serve(200, launch), onlyOption(["--only", "apple_macos_host=3.0", "--only", "firefox_desktop=3.0.0"])), []);
  assert.equal(onlyOption([]), null);
  for (const bad of [["--only"], ["--only", "android=3.0.1"], ["--only", "chrome_desktop"], ["--only", "chrome_desktop=3.0.1=x"], ["--only", "chrome_desktop=3.0.1; rm"], ["chrome_desktop=3.0.1"]])
    assert.throws(() => onlyOption(bad), bad.join(" "));
  // A release line with the paid tier off sells nothing, so it is never asked about.
  const asked = calls.length;
  assert.deepEqual(await liveSalesProblems("https://project.example", { ...versions, paidTier: false }, serve(200, { ...body, salesEnabled: false })), []);
  assert.equal(calls.length, asked);
});

test("every command that builds a store package asks production first and refuses", async () => {
  const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
  // Apple: before anything is built. The question covers all four surfaces, so the Mac app, which
  // ships the same version from a raw archive, is asked about here too.
  const archive = read("apps/apple/scripts/archive.sh");
  const asks = archive.indexOf('node "$REPO/scripts/release/sales-admission.mjs" live\n');
  assert.ok(asks > 0 && asks < archive.indexOf("pnpm --filter @still/app-webview build"), "archive.sh must ask before it builds");
  // Chrome and Firefox by hand: the packaging command asks before it builds.
  const packager = read("scripts/release/package.mjs");
  const main = packager.slice(packager.indexOf("async function main(argv)"));
  const packagerAsks = main.indexOf("await assertProductionSells(readVersions());");
  assert.ok(packagerAsks > 0 && packagerAsks < main.indexOf("buildPackages({"), "package.mjs must ask before it builds");
  // The Chrome release workflow: chrome-workflow.test.mjs pins its step.
  for (const runbook of ["01-apple-app-store.md", "02-chrome-web-store.md", "03-firefox-amo.md"])
    assert.ok(read(`docs/release/${runbook}`).includes("sales-admission.mjs live"), `${runbook} lost the pre-submission check`);
  // What those commands call: silent when production sells, a refusal that names the gap when not.
  const versions = { extension: "3.0.1", apple: "3.0.1", appleBuild: 16, paidTier: true };
  const serve = (builds) => async () => ({ status: 200, json: async () => ({ schema: 1, environment: "production", revision: 2, salesEnabled: true, builds }) });
  await assertProductionSells(versions, serve(requiredSalesBuilds(versions)));
  await assert.rejects(assertProductionSells(versions, serve([])), /Production cannot sell this version yet: revision 2 does not admit chrome_desktop 3\.0\.1/);
  await assert.rejects(assertProductionSells(versions, async () => { throw new Error("offline"); }), (error) => /could not be read/.test(error.message) && /retry/.test(error.message) && !/sales-admission\.mjs sync/.test(error.message));
  await assert.rejects(assertProductionSells(versions, serve([])), /sales-admission\.mjs sync/);
});

// ---- one source for the production sales list ----

function salesSyncInputs() {
  return {
    builds: PRODUCTION_SALES_BUILDS,
    versions: readVersions(),
    templates: PRODUCTION_SALES_TEMPLATES,
    sql: Object.fromEntries(Object.entries(PRODUCTION_SALES_SQL).map(([mode, path]) => [mode, readFileSync(join(ROOT, path), "utf8")])),
    listText: readFileSync(join(ROOT, "scripts/release/sales-list.mjs"), "utf8"),
  };
}

test("the production sales SQL and its pins are exactly what the sales list generates", () => {
  const input = salesSyncInputs();
  const plan = planSalesSync(input);
  assert.deepEqual(plan.appended, []);
  assert.deepEqual(plan.sql, input.sql);
  assert.equal(plan.listText, input.listText);
  assert.deepEqual(plan.sha256, PRODUCTION_SALES_SQL_SHA256);
  for (const mode of ["off", "on"]) assert.equal(plan.sha256[mode], OPERATIONS[`production-sales-policy-${mode}`].sql.sha256);
});

test("a pretend version bump appends one entry per selling surface and changes only the builds and the pins", () => {
  const input = salesSyncInputs();
  const bump = { extension: "3.2.0", apple: "3.2", appleBuild: 18, paidTier: true };
  const plan = planSalesSync({ ...input, versions: bump });
  assert.deepEqual(plan.appended, [
    { surface: "chrome_desktop", build: "3.2.0" },
    { surface: "firefox_desktop", build: "3.2.0" },
    { surface: "apple_mobile_host", build: "3.2" },
    { surface: "apple_macos_host", build: "3.2" },
  ]);
  assert.deepEqual(plan.builds, [...PRODUCTION_SALES_BUILDS, ...plan.appended]);
  assert.ok(plan.builds.every(({ surface }) => surface !== "firefox_android"));
  let expectedList = input.listText.replace(
    "  ].map(([surface, build])",
    () => plan.appended.map(({ surface, build }) => `    ["${surface}", "${build}"],\n`).join("") + "  ].map(([surface, build])",
  );
  for (const mode of ["off", "on"]) {
    const previous = input.sql[mode].split("\n");
    const updated = plan.sql[mode].split("\n");
    assert.equal(updated.length, previous.length);
    assert.deepEqual(updated.flatMap((line, index) => line === previous[index] ? [] : [index + 1]), [9]);
    assert.deepEqual(templateBuilds(plan.sql[mode]), plan.builds);
    assert.equal(plan.sha256[mode], sha256(plan.sql[mode]));
    assert.notEqual(plan.sha256[mode], PRODUCTION_SALES_SQL_SHA256[mode]);
    expectedList = expectedList.replace(PRODUCTION_SALES_SQL_SHA256[mode], plan.sha256[mode]);
  }
  assert.equal(plan.listText, expectedList);
  assert.deepEqual(planSalesSync({ ...input, versions: { ...bump, apple: "3.1.0" } }).appended, plan.appended.slice(0, 2));

  const free = planSalesSync({ ...input, versions: { ...bump, paidTier: false } });
  assert.deepEqual(free.appended, []);
  assert.deepEqual(free.sql, input.sql);
  assert.equal(free.listText, input.listText);

  const again = planSalesSync({ ...input, ...plan, versions: bump });
  assert.deepEqual(again, { ...plan, appended: [] });
});

test("the sales generator refuses what it must never write", () => {
  const input = salesSyncInputs();
  const withBuilds = (extra) => planSalesSync({ ...input, builds: [...input.builds, ...extra] });
  const makeBuild = (build, surface = "chrome_desktop") => ({ surface, build });
  assert.throws(() => withBuilds(Array.from({ length: 21 }, (_, index) => makeBuild(`1.0.${index}`))), /32/);
  assert.throws(() => withBuilds([input.builds[0]]), /Duplicate sales build/);
  assert.throws(() => withBuilds([makeBuild("3.1.0", "firefox_android")]), /Unknown selling surface/);
  assert.throws(() => withBuilds([makeBuild("3.0.1'")]), /Invalid sales build/);
  for (const on of ["select 1;\n", input.sql.on.repeat(2)]) {
    assert.throws(() => planSalesSync({ ...input, sql: { ...input.sql, on } }), /exactly one v_template/);
  }
  assert.throws(() => planSalesSync({ ...input, listText: "" }), /generated list markers/);
});

test("sales-admission check passes on this repository", () => {
  const result = spawnSync(process.execPath, [join(ROOT, "scripts/release/sales-admission.mjs"), "check"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /the reviewed sales list admits this version on every surface/);
});

test("sales-admission check names drifted files", async () => {
  const root = mkdtempSync(join(tmpdir(), "still-sales-sync-"));
  const paths = ["version.json", ...Object.values(PRODUCTION_SALES_SQL), "scripts/release/sales-list.mjs"];
  try {
    for (const path of paths) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      cpSync(join(ROOT, path), join(root, path));
    }
    const original = readFileSync(join(root, PRODUCTION_SALES_SQL.on), "utf8");
    writeFileSync(join(root, PRODUCTION_SALES_SQL.on), original.replace(
      '{"surface":"apple_macos_host","build":"3.1.0"}',
      '{"surface":"apple_macos_host","build":"3.1.9"}',
    ));
    const before = paths.map((path) => readFileSync(join(root, path)));
    assert.deepEqual((await syncSalesFiles({ root, write: false })).changed, [PRODUCTION_SALES_SQL.on]);
    assert.deepEqual(paths.map((path) => readFileSync(join(root, path))), before);
    assert.deepEqual((await syncSalesFiles({ root })).changed, [PRODUCTION_SALES_SQL.on]);
    assert.equal(readFileSync(join(root, PRODUCTION_SALES_SQL.on), "utf8"), original);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the version commands that write consumers also run the sales sync", () => {
  const source = readFileSync(join(ROOT, "scripts/release/version.mjs"), "utf8");
  const main = source.slice(source.indexOf("function main("));
  const commands = [...main.matchAll(/command === "([^"]+)"/g)];
  assert.deepEqual(commands.map(([, command]) => command), ["check", "sync", "bump-build", "set"]);
  for (const [index, { 1: command, index: start }] of commands.entries()) {
    const branch = main.slice(start, commands[index + 1]?.index);
    if (command === "check") assert.doesNotMatch(branch, /syncSalesList\(\)/);
    else assert.match(branch, /syncSalesList\(\)/);
  }
});

// ---- every version that ever shipped paid stays able to sell ----

const SALES_SQL = ["on", "off"].map((mode) => PRODUCTION_SALES_SQL[mode]);

// The owner's rule (8 December 2026): production accepts purchases from the latest released version
// and from every earlier one. A revision whose paidTier is true may have been packaged and shipped,
// and its people keep it for weeks, so its versions must still be listed. Fails on a shallow clone.
test("every committed version.json that declared the paid tier is still admitted on every surface", () => {
  const history = committedRevisions("version.json").map(({ hash, text }) => ({ hash, versions: parseVersions(text) }));
  assert.ok(history.length >= 10, "the version.json history looks truncated");
  for (const { hash, approval } of OWNER_RETIRED_PAID_REVISIONS)
    assert.ok(typeof approval === "string" && approval.trim().length > 10, `${hash} needs the owner's approval on record`);
  for (const hash of PAID_HISTORY_EXEMPT)
    assert.ok(/^[0-9a-f]{40}$/.test(hash) && history.some((revision) => revision.hash === hash), `${hash} is not a committed revision of version.json`);
  const gaps = historicalSalesGaps(history, PRODUCTION_SALES_BUILDS, PAID_HISTORY_EXEMPT);
  assert.deepEqual(gaps, [], gaps.map(({ hash, missing }) => `${hash.slice(0, 8)} declares ${describeMissing(missing)}, which the sales list does not admit`).join("; "));
});

test("no entry ever committed to the production sales list has been dropped", () => {
  const previous = SALES_SQL.flatMap((path) => committedRevisions(path).map(({ hash, text }) => ({ hash, builds: templateBuilds(text) })));
  assert.ok(previous.length >= 4, "the sales policy history looks truncated");
  const removed = removedSalesBuilds(previous, PRODUCTION_SALES_BUILDS, RETIRED_SALES_BUILDS);
  assert.deepEqual(removed, [], removed.map(({ hash, surface, build }) => `${surface} ${build} (listed at ${hash.slice(0, 8)}) was removed`).join("; "));
  // The working copy's templates are the ones the deploy tests pin to PRODUCTION_SALES_BUILDS.
  for (const path of SALES_SQL) assert.deepEqual(templateBuilds(readFileSync(join(ROOT, path), "utf8")), PRODUCTION_SALES_BUILDS);
});

test("the history checks catch an unlisted paid version and a dropped entry, and honor only named exceptions", () => {
  const v = (extension, apple, paidTier) => ({ extension, apple, appleBuild: 1, paidTier });
  const launch = [["chrome_desktop", "3.0.0"], ["firefox_desktop", "3.0.0"], ["apple_mobile_host", "3.0"], ["apple_macos_host", "3.0"]].map(([surface, build]) => ({ surface, build }));
  // The 3 December 2026 state: 3.0.1 committed with the paid tier on while the list held only launch.
  const history = [{ hash: "free", versions: v("2.1.1", "2.1.0", false) }, { hash: "launch", versions: v("3.0.0", "3.0", true) }, { hash: "bump", versions: v("3.0.1", "3.0.1", true) }];
  assert.deepEqual(historicalSalesGaps(history, launch), [{ hash: "bump", missing: requiredSalesBuilds(history[2].versions) }]);
  assert.deepEqual(historicalSalesGaps(history, launch, ["bump"]), []);
  // A version later superseded still counts: dropping 3.0 from the list fails on the launch revision.
  assert.deepEqual(historicalSalesGaps(history, [...launch.slice(0, 2), ...requiredSalesBuilds(history[2].versions)]).map(({ hash }) => hash), ["launch"]);
  // The real history at 647ba03b (3.0.1) against the list as it stood before #609.
  const real = committedRevisions("version.json").map(({ hash, text }) => ({ hash, versions: parseVersions(text) }));
  const at3_0_1 = real.slice(0, real.findIndex(({ hash }) => hash.startsWith("647ba03b")) + 1);
  assert.deepEqual(historicalSalesGaps(at3_0_1, launch, UNSOLD_PAID_REVISIONS).map(({ hash }) => hash.slice(0, 8)), ["647ba03b"]);

  const listed = [{ hash: "a", builds: launch }, { hash: "b", builds: [...launch, { surface: "chrome_desktop", build: "3.0.1" }] }];
  assert.deepEqual(removedSalesBuilds(listed, launch), [{ hash: "b", surface: "chrome_desktop", build: "3.0.1" }]);
  assert.deepEqual(removedSalesBuilds(listed, launch.slice(1)), [{ hash: "a", surface: "chrome_desktop", build: "3.0.0" }, { hash: "b", surface: "chrome_desktop", build: "3.0.1" }]);
  assert.deepEqual(removedSalesBuilds(listed, launch.slice(1), [{ surface: "chrome_desktop", build: "3.0.0" }, { surface: "chrome_desktop", build: "3.0.1" }]), []);
  assert.deepEqual(removedSalesBuilds(listed, listed[1].builds), []);
  // Retiring a paid version passes the removal guard but not the paid-history guard: dropping 3.0
  // on Apple fails on every revision that shipped it until those revisions are owner-exempted too.
  const apple30 = launch.slice(2);
  const after = [...launch.slice(0, 2), ...requiredSalesBuilds(history[2].versions)];
  assert.deepEqual(removedSalesBuilds([{ hash: "a", builds: launch }], after, apple30), []);
  assert.deepEqual(historicalSalesGaps(history, after), [{ hash: "launch", missing: apple30 }]);
  assert.deepEqual(historicalSalesGaps(history, after, ["launch"]), []);
  assert.throws(() => templateBuilds("select 1;"), /no v_template/);
  assert.deepEqual(templateBuilds(`v_template constant jsonb := '${JSON.stringify({ builds: launch })}';`), launch);
});

test("the live check of every listed version reports the revision and every gap in one read", async () => {
  const listed = PRODUCTION_SALES_BUILDS;
  const calls = [];
  const serve = (status, json) => async (url, init) => {
    calls.push({ url: String(url), init });
    return { status, json: async () => json };
  };
  const body = { schema: 1, environment: "production", revision: 3, salesEnabled: true, builds: listed };
  assert.deepEqual(await liveListedReport("https://project.example", listed, serve(200, body)), { revision: 3, problems: [] });
  assert.equal(calls.length, 1, "one public read covers the whole list");
  assert.equal(calls[0].url, "https://project.example/functions/v1/product-policy");
  assert.deepEqual(JSON.parse(calls[0].init.body), { namespace: "sales", environment: "production" });
  assert.deepEqual(Object.keys(calls[0].init.headers), ["Content-Type"], "no key, token or identifier is sent");
  // A list merged but not applied: production still serves the older revision.
  const older = listed.filter(({ build }) => build !== "3.1.0");
  assert.deepEqual(await liveListedReport("https://project.example", listed, serve(200, { ...body, revision: 2, builds: older })),
    { revision: 2, problems: ["revision 2 does not admit chrome_desktop 3.1.0, firefox_desktop 3.1.0, apple_mobile_host 3.1.0, apple_macos_host 3.1.0"] });
  // An entry production lost is caught however old it is.
  assert.deepEqual((await liveListedReport("https://project.example", listed, serve(200, { ...body, builds: listed.slice(1) }))).problems, ["revision 3 does not admit chrome_desktop 3.0.0"]);
  assert.deepEqual(await liveListedReport("https://project.example", listed, serve(200, { ...body, salesEnabled: false })), { revision: 3, problems: ["sales are off at revision 3"] });
  assert.deepEqual(await liveListedReport("https://project.example", listed, serve(503, body)), { revision: null, problems: ["the policy function answered 503"] });
  assert.deepEqual(await liveListedReport("https://project.example", listed, async () => { throw new Error("offline"); }), { revision: null, problems: ["the policy function could not be read"] });
  const before = calls.length;
  assert.deepEqual((await liveListedReport("https://project.example", [], serve(200, body))).problems, ["the reviewed sales list is empty"]);
  assert.equal((await liveListedReport("http://project.example", listed, serve(200, body))).problems.length, 1);
  assert.equal(calls.length, before, "an empty list or a refused origin is never contacted");
  // The command line: a stubbed fetch through the real entry point, and a refused mix of options.
  const script = fileURLToPath(new URL("./sales-admission.mjs", import.meta.url));
  const stub = join(mkdtempSync(join(tmpdir(), "still-sales-")), "stub.mjs");
  try {
    for (const [builds, status, out] of [[listed, 0, /production admits all \d+ listed versions at revision 3/], [older, 1, /does not admit chrome_desktop 3\.1\.0[^]*the live sales revision is 3/]]) {
      writeFileSync(stub, `globalThis.fetch = async () => ({ status: 200, json: async () => (${JSON.stringify({ ...body, builds })}) });\n`);
      const run = spawnSync(process.execPath, ["--import", pathToFileURL(stub).href, script, "live", "--all-listed"], { encoding: "utf8" });
      assert.equal(run.status, status, run.stderr);
      assert.match(run.stdout + run.stderr, out);
    }
    // A failed read through the command line advises a retry, never a list change.
    writeFileSync(stub, "globalThis.fetch = async () => ({ status: 503, json: async () => ({}) });\n");
    const down = spawnSync(process.execPath, ["--import", pathToFileURL(stub).href, script, "live", "--all-listed"], { encoding: "utf8" });
    assert.equal(down.status, 1);
    assert.match(down.stderr, /answered 503[^]*retry/);
    assert.doesNotMatch(down.stderr, /sales-admission\.mjs sync|live sales revision/);
    const mixed = spawnSync(process.execPath, ["--import", pathToFileURL(stub).href, script, "live", "--all-listed", "--only", "chrome_desktop=3.1.0"], { encoding: "utf8" });
    assert.equal(mixed.status, 2);
  } finally {
    rmSync(dirname(stub), { recursive: true, force: true });
  }
});

// ---- the build counter only goes up ----

test("the current build number is at or above the recorded floor", () => {
  assert.ok(readVersions().appleBuild >= BUILD_FLOOR);
});

test("bumping the build counter increases it in every Xcode target and survives a version change", () => {
  const root = copyVersionFiles();
  try {
    const before = readVersions(root).appleBuild;
    assert.equal(bumpBuild(root), before + 1);
    setVersion("apple", "99.0", root);
    assert.equal(readVersions(root).appleBuild, before + 1, "a new marketing version must not reset the counter");
    const pbx = readFileSync(join(root, "apps/apple/Still/Still.xcodeproj/project.pbxproj"), "utf8");
    assert.equal(pbx.match(new RegExp(`CURRENT_PROJECT_VERSION = ${before + 1};`, "g")).length, 8);
    assert.deepEqual(findMismatches(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("version.json's appleBuild never decreased anywhere in git history", () => {
  // Fails (never skips) on a shallow clone: a truncated history would make this check pass vacuously.
  assert.ok(assertBuildHistory() >= BUILD_FLOOR);
});

test("the history checks see a version.json revision that lived only on a merged branch", () => {
  const root = mkdtempSync(join(tmpdir(), "still-history-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root, encoding: "utf8" });
  try {
    git("init", "-q", "-b", "main");
    const write = (extension) => writeFileSync(join(root, "version.json"), JSON.stringify({ extension, apple: "3.0", appleBuild: 1, paidTier: true }));
    write("3.0.0");
    git("add", "version.json");
    git("commit", "-qm", "base");
    git("checkout", "-qb", "side");
    write("3.0.9");
    git("commit", "-qam", "branch-only version");
    write("3.0.0");
    git("commit", "-qam", "back");
    git("checkout", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "merge", "side");
    // The merge result equals main's tree, so plain history simplification would hide 3.0.9.
    assert.ok(committedRevisions("version.json", root).some(({ text }) => JSON.parse(text).extension === "3.0.9"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a shallow clone is detected and the history check refuses to pass", () => {
  assert.equal(isShallow(ROOT), false, "run the release tests with full history (fetch-depth: 0 in CI)");
  const base = mkdtempSync(join(tmpdir(), "still-shallow-"));
  try {
    const clone = join(base, "clone");
    execFileSync("git", ["clone", "--quiet", "--depth", "1", `file://${ROOT}`, clone]);
    assert.equal(isShallow(clone), true);
    assert.throws(() => assertBuildHistory(clone), /shallow clone/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---- deterministic archives ----

test("zip bytes depend only on names and contents, not on order or timestamps", () => {
  const dir = mkdtempSync(join(tmpdir(), "still-zip-"));
  try {
    for (const [name, text] of [["b.txt", "bbbb bbbb bbbb bbbb"], ["a/c.txt", "cc"], ["a/a.txt", ""]]) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    const first = createZip(treeEntries(dir));
    utimesSync(join(dir, "b.txt"), new Date(2001, 1, 1), new Date(2001, 1, 1));
    utimesSync(join(dir, "a/c.txt"), new Date(2030, 5, 5), new Date(2030, 5, 5));
    const second = createZip([...treeEntries(dir)].reverse());
    assert.ok(first.equals(second));
    const file = join(dir, "t.zip");
    writeFileSync(file, first);
    assert.equal(spawnSync("unzip", ["-tq", file]).status, 0, "a standard unzip must accept the archive");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the AMO source bundle comes from tracked files only and carries build instructions", () => {
  const names = sourceEntries(ROOT, { allowDirty: true }).map((e) => e.name);
  assert.ok(names.includes("pnpm-lock.yaml"));
  assert.ok(names.includes("packages/ext-chromium/wxt.config.ts"));
  assert.ok(names.includes("version.json"));
  assert.ok(!names.some((n) => /(^|\/)\.env($|\.(?!example$))/.test(n)), "no .env file may be bundled");
  assert.ok(!names.some((n) => n.startsWith("apps/") || n.startsWith("supabase/") || n.includes("node_modules")));
});

// ---- the real packages ----

test("unlisted VITE_ variables read by shipped source stop the build, and the repo has none", () => {
  assert.deepEqual(unlistedViteReferences(ROOT), []);
  assert.ok(PUBLIC_ENV_KEYS.includes("VITE_MODERN_SETTINGS_SYNC_ENABLED"));
  const root = mkdtempSync(join(tmpdir(), "still-env-"));
  try {
    mkdirSync(join(root, "packages/ext-chromium/entrypoints"), { recursive: true });
    writeFileSync(join(root, "packages/ext-chromium/entrypoints/new.ts"), "const x = import.meta.env.VITE_BRAND_NEW_FLAG;\nconst y = import.meta.env.VITE_SUPABASE_URL;\nconst environment = import.meta.env.VITE_ACCESS_ENVIRONMENT;\nconst keys = import.meta.env.VITE_ACCESS_PUBLIC_KEYS;\nconst forbidden = import.meta.env.VITE_ACCESS_PRIVATE_KEY;\n");
    mkdirSync(join(root, "packages/ext-chromium/entrypoints/__tests__"), { recursive: true });
    writeFileSync(join(root, "packages/ext-chromium/entrypoints/__tests__/t.test.ts"), "VITE_ONLY_IN_TESTS");
    writeFileSync(join(root, "packages/ext-chromium/entrypoints/page.html"), "<title>%VITE_FROM_HTML%</title>");
    writeFileSync(join(root, "packages/ext-chromium/entrypoints/view.tsx"), "export const a = import.meta.env.WXT_TSX_FLAG;");
    for (const ext of ["jsx", "mts", "cts", "cjs"]) writeFileSync(join(root, `packages/ext-chromium/entrypoints/f.${ext}`), `x(VITE_IN_${ext.toUpperCase()});`);
    assert.deepEqual(unlistedViteReferences(root), ["VITE_ACCESS_PRIVATE_KEY", "VITE_BRAND_NEW_FLAG", "VITE_FROM_HTML", "VITE_IN_CJS", "VITE_IN_CTS", "VITE_IN_JSX", "VITE_IN_MTS", "WXT_TSX_FLAG"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("store packages refuse scoped QA trust inputs; rebuild instructions carry only the pinned production trust", () => {
  const values = {
    VITE_BACKEND_ROUTE_PROFILE: "shared-hosted-sandbox",
    VITE_ACCESS_ENVIRONMENT: "sandbox",
    VITE_ACCESS_PUBLIC_KEYS: JSON.stringify([{ kid: "qa", publicKeyHex: "a".repeat(64), purpose: "access", environment: "sandbox" }]),
    VITE_ACCESS_PRIVATE_KEY: MARKER,
  };
  const keys = Object.keys(values);
  const saved = keys.map((key) => [key, process.env[key]]);
  const dir = mkdtempSync(join(tmpdir(), "still-qa-trust-env-"));
  const out = join(dir, "out");
  try {
    for (const [key, value] of Object.entries(values)) process.env[key] = value;
    const stripped = cleanEnv({});
    const pinned = readStoreTrust(ROOT).env;
    const instructions = amoInstructions(readVersions(), JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")), values, pinned);
    for (const key of keys) {
      assert.equal(stripped[key], undefined, "ambient QA trust must be removed");
      if (PINNED_ENV_KEYS.includes(key)) assert.ok(instructions.includes(`\n${key}=${pinned[key]}\n`), `${key} comes only from ${TRUST_FILE}`);
      else assert.ok(!instructions.includes(`${key}=`), "store rebuild instructions must omit QA trust");
      assert.ok(!instructions.includes(values[key]), "no QA trust value reaches the instructions");
      assert.throws(() => buildPackages({ out, env: { [key]: values[key] }, allowDirty: true }), /not an allowed public build value/);
    }
    assert.ok(instructions.includes("\nVITE_ACCESS_ENVIRONMENT=production\n"));
    assert.equal(existsSync(out), false, "refused trust inputs must not create package output");
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("build environments drop VITE_ and WXT_ variables from the shell", () => {
  process.env.WXT_RELEASE_TEST_LEAK = "x";
  process.env.VITE_RELEASE_TEST_LEAK = "x";
  try {
    const env = cleanEnv({ VITE_SUPABASE_URL: "given" });
    assert.equal(env.WXT_RELEASE_TEST_LEAK, undefined);
    assert.equal(env.VITE_RELEASE_TEST_LEAK, undefined);
    assert.equal(env.VITE_SUPABASE_URL, "given");
    assert.ok(env.PATH);
  } finally {
    delete process.env.WXT_RELEASE_TEST_LEAK;
    delete process.env.VITE_RELEASE_TEST_LEAK;
  }
});

test("the release builder never reads the QA integration branch setting", () => {
  // Store versions come only from version.json; no STILL_QA_ input may steer a store package.
  for (const file of ["package.mjs", "version.mjs", "access-trust.mjs", "zip.mjs", "chrome-package.mjs", "chrome-release.mjs", "chrome-store.mjs"]) {
    const text = readFileSync(join(ROOT, "scripts/release", file), "utf8");
    assert.ok(!/STILL_QA_/.test(text), `${file} must not read STILL_QA_ inputs`);
  }
  assert.ok(!/STILL_QA_/.test(readFileSync(join(ROOT, "packages/ext-chromium/wxt.config.ts"), "utf8")), "the extension build must not read STILL_QA_ inputs");
  const saved = process.env.STILL_QA_INTEGRATION_BRANCH;
  try {
    delete process.env.STILL_QA_INTEGRATION_BRANCH;
    const without = { versions: readVersions(), mismatches: findMismatches(ROOT) };
    process.env.STILL_QA_INTEGRATION_BRANCH = "qa/integration-release-test";
    assert.deepEqual({ versions: readVersions(), mismatches: findMismatches(ROOT) }, without);
  } finally {
    if (saved === undefined) delete process.env.STILL_QA_INTEGRATION_BRANCH;
    else process.env.STILL_QA_INTEGRATION_BRANCH = saved;
  }
});

test("a symlink is refused rather than followed when zipping", () => {
  const dir = mkdtempSync(join(tmpdir(), "still-link-"));
  try {
    writeFileSync(join(dir, "real.txt"), "x");
    symlinkSync("/etc/hosts", join(dir, "link.txt"));
    assert.throws(() => treeEntries(dir), /symlink/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function cloneRepo(base) {
  const clone = join(base, "clone");
  execFileSync("git", ["clone", "--quiet", `file://${ROOT}`, clone]);
  return clone;
}

/** Put a fake `pnpm` first on PATH for the duration of `fn`; it records its calls and runs `body`. */
function withFakePnpm(body, fn) {
  const bin = mkdtempSync(join(tmpdir(), "still-fakepnpm-"));
  const calls = join(bin, "calls.log");
  writeFileSync(join(bin, "pnpm"), `#!/usr/bin/env node\nconst fs = require("node:fs");\nfs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");\n${body}\n`);
  chmodSync(join(bin, "pnpm"), 0o755);
  const saved = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${saved}`;
  try {
    return fn(() => (existsSync(calls) ? readFileSync(calls, "utf8") : ""));
  } finally {
    process.env.PATH = saved;
    rmSync(bin, { recursive: true, force: true });
  }
}

test("a tracked symlink is refused before anything is installed or built, and --out stays empty", () => {
  const base = mkdtempSync(join(tmpdir(), "still-trackedlink-"));
  try {
    const clone = cloneRepo(base);
    symlinkSync("/etc/hosts", join(clone, "packages/ext-chromium/public/tracked-link"));
    execFileSync("git", ["add", "-A"], { cwd: clone });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "tracked symlink"], { cwd: clone });
    const out = join(base, "out");
    withFakePnpm("process.exit(1);", (calls) => {
      assert.throws(() => buildPackages({ out, root: clone }), /symlink/);
      assert.equal(calls(), "", "pnpm must not run before the symlink refusal");
    });
    assert.equal(existsSync(out) ? readdirSync(out).length : 0, 0, "--out must contain nothing");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

/** Commit `edit(clone)` in a fresh clone and return it. */
function committedClone(base, edit, message) {
  const clone = cloneRepo(base);
  edit(clone);
  execFileSync("git", ["add", "-A"], { cwd: clone });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", message], { cwd: clone });
  return clone;
}

/** A fresh Ed25519 public key; the private half is never exported or kept. */
const freshPublicKeyHex = () => generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
/** Digests a server signing with `row` reports (all three are digests of public values). */
const serverDigestsFor = (row) => [
  { name: "ACCESS_PROOF_ENVIRONMENT", value: sha256(row.environment) },
  { name: "ACCESS_PROOF_KEY_ID", value: sha256(row.kid) },
  { name: "ACCESS_PROOF_PUBLIC_KEY_HEX", value: sha256(row.publicKeyHex) },
];
/** Rewrite a clone to the free (paid-off) declarations, whatever the committed release line declares. */
function asPaidOff(clone) {
  const edits = [
    ["packages/shared-types/src/entitlement.ts", "export const PAID_TIER_ENABLED = true;", "export const PAID_TIER_ENABLED = false;"],
    ["apps/apple/StillKit/Sources/StillKit/MonetizationConfig.swift", "public static let paidTierEnabled = true", "public static let paidTierEnabled = false"],
    ["version.json", '"paidTier": true', '"paidTier": false'],
  ];
  for (const [path, on, off] of edits) writeFileSync(join(clone, path), readFileSync(join(clone, path), "utf8").replace(on, off));
}
const pinKeys = (clone, keys) => writeFileSync(join(clone, TRUST_FILE), JSON.stringify({ about: "release test keys", keys }, null, 2) + "\n");

test("a committed non-production trust row, a paid release without a matching key, or an unreadable paid switch stops the build before anything is installed", () => {
  const cases = [
    ["sandbox row", (clone) => pinKeys(clone, [{ kid: "still-qa", publicKeyHex: freshPublicKeyHex(), environment: "sandbox", purpose: "access" }]), /accepts only production keys/],
    ["fixture row", (clone) => pinKeys(clone, JSON.parse(readFileSync(join(clone, "scripts/release/fixtures/access-trust/TEST-ONLY-production-access-keys.json"), "utf8")).keys), /TEST-ONLY fixture key/],
    ["paid, no keys", (clone) => {
      const path = join(clone, "packages/shared-types/src/entitlement.ts");
      writeFileSync(path, readFileSync(path, "utf8").replace("export const PAID_TIER_ENABLED = false;", "export const PAID_TIER_ENABLED = true;"));
      const version = join(clone, "version.json");
      writeFileSync(version, readFileSync(version, "utf8").replace('"paidTier": false', '"paidTier": true'));
    }, /declares the paid tier/],
    ["Swift-only paid switch, no keys", (clone) => {
      const path = join(clone, "apps/apple/StillKit/Sources/StillKit/MonetizationConfig.swift");
      writeFileSync(path, readFileSync(path, "utf8").replace("public static let paidTierEnabled = false", "public static let paidTierEnabled = true"));
    }, /declares the paid tier/],
    ["paid with a key but no server digests", (clone) => {
      pinKeys(clone, [{ kid: "still-access-test", publicKeyHex: freshPublicKeyHex(), environment: "production", purpose: "access" }]);
      const path = join(clone, "apps/apple/StillKit/Sources/StillKit/MonetizationConfig.swift");
      writeFileSync(path, readFileSync(path, "utf8").replace("public static let paidTierEnabled = false", "public static let paidTierEnabled: Bool = true"));
    }, /needs the server's secret digests/],
    ["reworded paid declaration", (clone) => {
      const path = join(clone, "packages/shared-types/src/entitlement.ts");
      writeFileSync(path, readFileSync(path, "utf8").replace("export const PAID_TIER_ENABLED = false;", "export const PAID_TIER_ENABLED = Boolean(0);"));
    }, /exactly one PAID_TIER_ENABLED/],
  ];
  for (const [name, edit, refusal] of cases) {
    const base = mkdtempSync(join(tmpdir(), "still-trust-refusal-"));
    try {
      const clone = committedClone(base, (c) => { asPaidOff(c); edit(c); }, name);
      const out = join(base, "out");
      withFakePnpm("process.exit(1);", (calls) => {
        assert.throws(() => buildPackages({ out, root: clone }), refusal, name);
        assert.equal(calls(), "", `${name}: pnpm must not run before the trust refusal`);
      });
      assert.equal(existsSync(out), false, `${name}: --out must not be created`);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
});

test("the shared package build (Chrome and Firefox) refuses a paid flag that differs from the declared paidTier, before installing", () => {
  const base = mkdtempSync(join(tmpdir(), "still-paidflag-"));
  try {
    const clone = cloneRepo(base);
    const commit = (message) => {
      execFileSync("git", ["add", "-A"], { cwd: clone });
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", message], { cwd: clone });
    };
    const flagPath = join(clone, "packages/shared-types/src/entitlement.ts");
    const versionPath = join(clone, "version.json");
    const out = join(base, "out");
    asPaidOff(clone);
    const refused = (expected) =>
      withFakePnpm("process.exit(1);", (calls) => {
        assert.throws(() => buildPackages({ out, root: clone }), (e) => e.code === "paid-flag-mismatch" && expected.test(e.message));
        assert.equal(calls(), "", "pnpm must not run when the flag and the declaration disagree");
      });
    // Flag on, line declares off.
    writeFileSync(flagPath, readFileSync(flagPath, "utf8").replace("PAID_TIER_ENABLED = false", "PAID_TIER_ENABLED = true"));
    commit("flag on");
    refused(/declares paidTier false/);
    // Flag off, line declares on.
    writeFileSync(flagPath, readFileSync(flagPath, "utf8").replace("PAID_TIER_ENABLED = true", "PAID_TIER_ENABLED = false"));
    writeFileSync(versionPath, readFileSync(versionPath, "utf8").replace('"paidTier": false', '"paidTier": true'));
    commit("declare on");
    refused(/declares paidTier true/);
    // Matching declarations still require pinned production trust and a matching server readback.
    writeFileSync(flagPath, readFileSync(flagPath, "utf8").replace("PAID_TIER_ENABLED = false", "PAID_TIER_ENABLED = true"));
    const key = { kid: "still-access-release-test", publicKeyHex: freshPublicKeyHex(), environment: "production", purpose: "access" };
    pinKeys(clone, [key]);
    commit("both on");
    withFakePnpm("process.exit(1);", (calls) => {
      assert.throws(() => buildPackages({ out, root: clone }), /needs the server's secret digests/);
      assert.equal(calls(), "", "matching declarations cannot bypass the server trust gate");
      const serverDigests = serverDigestsFor(key);
      assert.throws(() => buildPackages({ out, root: clone, serverDigests }), /VITE_MODERN_SETTINGS_SYNC_ENABLED=true/);
      const env = { VITE_SUPABASE_URL: "https://still-audit.invalid", VITE_SUPABASE_ANON_KEY: "public-audit-placeholder", VITE_MODERN_SETTINGS_SYNC_ENABLED: "true" };
      assert.throws(() => buildPackages({ out, root: clone, serverDigests, env }), /pnpm install --frozen-lockfile failed/);
      assert.notEqual(calls(), "", "matching declarations and server trust reach the install step");
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a paid release line needs a configured build with modern sync on; a free line does not", () => {
  const full = { VITE_SUPABASE_URL: "https://still-audit.invalid", VITE_SUPABASE_ANON_KEY: "public-audit-placeholder", VITE_MODERN_SETTINGS_SYNC_ENABLED: "true" };
  assertPaidBuildEnv(true, full);
  assertPaidBuildEnv(false, {});
  for (const env of [{}, { ...full, VITE_MODERN_SETTINGS_SYNC_ENABLED: undefined }, { ...full, VITE_MODERN_SETTINGS_SYNC_ENABLED: "1" }, { ...full, VITE_SUPABASE_ANON_KEY: "" }])
    assert.throws(() => assertPaidBuildEnv(true, env), (e) => e.code === "paid-needs-modern-sync");
});

test("a run that fails after the Chrome zip is ready leaves --out untouched", () => {
  const base = mkdtempSync(join(tmpdir(), "still-staging-"));
  try {
    const out = join(base, "out");
    const version = readVersions().extension;
    // Fake build: Chrome gets the right manifest version, Firefox a wrong one.
    const body = `const script = process.argv[4];
if (script === "build" || script === "build:firefox") {
  const dir = process.cwd() + "/packages/ext-chromium/dist/" + (script === "build" ? "chrome-mv3" : "firefox-mv3");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(dir + "/manifest.json", JSON.stringify({ version: script === "build" ? ${JSON.stringify(version)} : "0.0.0" }));
}`;
    // A paid release line needs matching server digests to reach the build at all.
    const [current] = readStoreTrust(ROOT).rows;
    const serverDigests = current ? serverDigestsFor(current) : undefined;
    const env = { VITE_SUPABASE_URL: "https://still-audit.invalid", VITE_SUPABASE_ANON_KEY: "public-audit-placeholder", VITE_MODERN_SETTINGS_SYNC_ENABLED: "true" };
    withFakePnpm(body, () => assert.throws(() => buildPackages({ out, root: ROOT, allowDirty: true, serverDigests, env }), /firefox manifest version 0\.0\.0/));
    assert.equal(existsSync(out) ? readdirSync(out).length : 0, 0, "no zip may be written when a later check fails");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("building twice gives byte-identical packages, and nothing untracked, stale or ignored in the checkout, nor a QA integration branch setting, reaches them", { timeout: 600_000 }, () => {
  const base = mkdtempSync(join(tmpdir(), "still-packages-"));
  // Everything is planted inside a throwaway clone, so a developer's own files are never touched and a
  // killed run leaves nothing behind in the real checkout. The clone also does the release PR's
  // one-file swap: fresh production public keys (private halves discarded) in the pinned trust file.
  const trustKeys = ["still-access-release-test", "still-access-release-standby"].map((kid) => ({ kid, publicKeyHex: freshPublicKeyHex(), environment: "production", purpose: "access" }));
  const clone = committedClone(base, (c) => pinKeys(c, trustKeys), "pin release test keys");
  const ext = join(clone, "packages/ext-chromium");
  const planted = {
    untracked: join(ext, "public/PLANTED-untracked.txt"),
    link: join(ext, "public/PLANTED-link"),
    staleDist: join(ext, "dist/chrome-mv3/PLANTED-stale.txt"),
    staleFirefox: join(ext, "dist/firefox-mv3/PLANTED-stale.txt"),
    env: join(ext, ".env.local"),
  };
  const plant = () => {
    mkdirSync(join(ext, "dist/chrome-mv3"), { recursive: true });
    mkdirSync(join(ext, "dist/firefox-mv3"), { recursive: true });
    writeFileSync(planted.untracked, MARKER);
    symlinkSync("/etc/hosts", planted.link);
    writeFileSync(planted.staleDist, MARKER);
    writeFileSync(planted.staleFirefox, MARKER);
    writeFileSync(planted.env, `VITE_POSTHOG_KEY=${MARKER}\n`);
  };
  const unplant = () => Object.values(planted).forEach((path) => rmSync(path, { force: true }));
  try {
    const env = { VITE_SUPABASE_URL: "https://still-audit.invalid", VITE_SUPABASE_ANON_KEY: "public-audit-placeholder",
      ...(readVersions(clone).paidTier ? { VITE_MODERN_SETTINGS_SYNC_ENABLED: "true" } : {}) };
    plant();
    const serverDigests = serverDigestsFor(trustKeys[0]);
    const a = buildPackages({ out: join(base, "a"), root: clone, env, allowDirty: true, serverDigests });
    unplant();
    // The QA builder's integration mode (scripts/qa/v3-profile.mjs) is selected by this variable. The
    // release builder ignores it entirely: the second build runs with it set and must match the first.
    const savedIntegration = process.env.STILL_QA_INTEGRATION_BRANCH;
    process.env.STILL_QA_INTEGRATION_BRANCH = "qa/integration-release-test";
    let b;
    try {
      b = buildPackages({ out: join(base, "b"), root: clone, env, allowDirty: true, serverDigests });
    } finally {
      if (savedIntegration === undefined) delete process.env.STILL_QA_INTEGRATION_BRANCH;
      else process.env.STILL_QA_INTEGRATION_BRANCH = savedIntegration;
    }
    assert.deepEqual(a, b);
    const versions = readVersions();
    assert.deepEqual(Object.keys(a.files), [`still-chrome-${versions.extension}.zip`, `still-firefox-${versions.extension}.zip`, `still-source-${versions.extension}.zip`]);
    for (const name of Object.keys(a.files)) {
      assert.ok(readFileSync(join(base, "a", name)).equals(readFileSync(join(base, "b", name))), `${name} differs between builds (planted files must not matter)`);
    }
    for (const name of Object.keys(a.files)) {
      const everything = spawnSync("unzip", ["-p", join(base, "a", name)], { encoding: "buffer", maxBuffer: 1 << 29 }).stdout;
      assert.ok(!everything.includes(MARKER), `${name} contains a planted file`);
      const listing = spawnSync("unzip", ["-Z1", join(base, "a", name)], { encoding: "utf8" }).stdout;
      assert.ok(!listing.includes("PLANTED"), `${name} lists a planted file`);
    }
    assert.equal(readFileSync(join(base, "a", "SHA256SUMS.json"), "utf8"), readFileSync(join(base, "b", "SHA256SUMS.json"), "utf8"));

    // The version inside every output is the one in version.json.
    for (const target of ["chrome", "firefox"]) {
      const manifest = JSON.parse(unzipFile(join(base, "a", `still-${target}-${versions.extension}.zip`), "manifest.json"));
      assert.equal(manifest.version, versions.extension);
    }
    const sourceZip = join(base, "a", `still-source-${versions.extension}.zip`);
    assert.equal(JSON.parse(unzipFile(sourceZip, "version.json")).extension, versions.extension);
    const instructions = unzipFile(sourceZip, "AMO-BUILD-INSTRUCTIONS.md").toString();
    assert.match(instructions, new RegExp(`version ${versions.extension.replaceAll(".", "\\.")}`));
    for (const key of PUBLIC_ENV_KEYS) assert.ok(instructions.includes(`${key}=`), `instructions list ${key}`);
    // The pinned production trust reaches both web packages, the instructions and the hash manifest.
    const trustJson = JSON.stringify(trustKeys);
    assert.ok(instructions.includes(`\nVITE_ACCESS_ENVIRONMENT=production\nVITE_ACCESS_PUBLIC_KEYS=${trustJson}\n`));
    for (const target of ["chrome", "firefox"]) {
      const everything = spawnSync("unzip", ["-p", join(base, "a", `still-${target}-${versions.extension}.zip`)], { encoding: "buffer", maxBuffer: 1 << 29 }).stdout;
      for (const key of trustKeys) assert.ok(everything.includes(key.publicKeyHex) && everything.includes(key.kid), `${target} carries ${key.kid}`);
    }
    assert.deepEqual(a.accessTrust, { environment: "production", kids: trustKeys.map((k) => k.kid), keysSha256: readStoreTrust(clone).sha256 });
    const sums = readFileSync(join(base, "a", "SHA256SUMS.txt"), "utf8");
    assert.equal(sums.trim().split("\n").length, 3);
    assert.ok(!sums.includes(base) && !readFileSync(join(base, "a", "SHA256SUMS.json"), "utf8").includes(base), "no machine path in the hash manifest");
  } finally {
    unplant();
    rmSync(base, { recursive: true, force: true });
  }
});

test("the Safari extension build carries the Apple version", { timeout: 300_000 }, () => {
  const run = spawnSync("pnpm", ["--filter", "@still/ext-safari", "build"], { cwd: ROOT, stdio: "ignore", env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("VITE_"))) });
  assert.equal(run.status, 0);
  const manifest = JSON.parse(readFileSync(join(ROOT, "packages/ext-safari/dist/safari-mv3/manifest.json"), "utf8"));
  assert.equal(manifest.version, packageVersion(readVersions().apple));
  // App Store Connect rejects the upload (ITMS-90849) unless the Safari web extension's description
  // is a non-empty string of at most 112 characters.
  assert.equal(typeof manifest.description, "string");
  assert.ok(manifest.description.trim().length > 0, "the Safari manifest has a description");
  assert.ok([...manifest.description].length <= 112, `Safari description is ${[...manifest.description].length} characters; Apple allows 112`);
});
