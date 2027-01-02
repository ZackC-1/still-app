#!/usr/bin/env node
// The privileged half of the Firefox release workflow (.github/workflows/release-firefox.yml).
// Every command here runs inside the `firefox-release` environment, on main, with no admin bypass.
// Agents start releases without an owner click (owner decision, 21 Dec 2026); the safeguards are the
// checks in this file and the workflow, not a person. The AMO API key and secret arrive in
// AMO_JWT_ISSUER and AMO_JWT_SECRET (environment secrets), are used only to sign four-minute tokens,
// and are never printed.
//
//   node scripts/release/firefox-release.mjs check-inputs
//   node scripts/release/firefox-release.mjs protection
//   node scripts/release/firefox-release.mjs verify-artifact   --dir <work>
//   node scripts/release/firefox-release.mjs check-credentials                (before any AMO request)
//   node scripts/release/firefox-release.mjs status            --dir <work>   (reads AMO)
//   node scripts/release/firefox-release.mjs submit            --dir <work>   (writes to AMO)
//   node scripts/release/firefox-release.mjs receipt           --dir <work>
//
// Inputs come only from environment variables (never from command-line text built by the workflow):
//   RELEASE_MODE, RELEASE_COMMIT, RELEASE_VERSION, RELEASE_ZIP_SHA256, RELEASE_NOTES, RELEASE_CONFIRM_SUBMIT
//   PACKAGE_ZIP_SHA256, PACKAGE_SOURCE_SHA256   the fingerprints the unprivileged build job computed
//   AMO_JWT_ISSUER, AMO_JWT_SECRET, GH_TOKEN, and GitHub's own GITHUB_* values
//
// Node built-ins and local modules only: no npm package ever loads in the job holding the AMO secret.

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkEnvironmentProtection, EXPECTED as CHROME_EXPECTED } from "./chrome-release.mjs";
import { StoreRefusal } from "./chrome-store.mjs";
import {
  ADDON_SLUG,
  checkFirefoxManifest,
  createAmoClient,
  decideSubmission,
  parseFirefoxVersion,
  readAndroidDeferral,
  readZipEntry,
  redactAmo,
  summarizeVersions,
  validateCredentials,
} from "./firefox-amo.mjs";

export const EXPECTED = Object.freeze({
  repository: CHROME_EXPECTED.repository,
  repositoryId: CHROME_EXPECTED.repositoryId,
  ownerId: CHROME_EXPECTED.ownerId,
  environment: "firefox-release",
  workflowPath: ".github/workflows/release-firefox.yml",
  ref: "refs/heads/main",
});
export const MODES = Object.freeze(["package-only", "status", "submit"]);
export const MAX_RELEASE_NOTES = 500;
export const ANDROID_CONFIG_FILE = "packages/ext-chromium/wxt.config.ts";
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const zipName = (version) => `still-firefox-${version}.zip`;
export const sourceName = (version) => `still-source-${version}.zip`;

/** Validate the dispatch inputs. Returns them normalized; throws StoreRefusal on anything off. */
export function checkInputs(env) {
  const mode = env.RELEASE_MODE ?? "";
  if (!MODES.includes(mode)) throw new StoreRefusal("input-invalid", `mode must be one of ${MODES.join(", ")}`);
  const commit = env.RELEASE_COMMIT ?? "";
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new StoreRefusal("input-invalid", "commit must be a full 40-character lowercase commit SHA");
  const version = env.RELEASE_VERSION ?? "";
  if (!SEMVER.test(version)) throw new StoreRefusal("input-invalid", "version must look like 3.1.0");
  parseFirefoxVersion(version);
  const zipSha256 = env.RELEASE_ZIP_SHA256 ?? "";
  if (zipSha256 !== "" && !/^[0-9a-f]{64}$/.test(zipSha256)) throw new StoreRefusal("input-invalid", "firefox_zip_sha256 must be 64 lowercase hex characters");
  if (mode !== "package-only" && zipSha256 === "")
    throw new StoreRefusal("input-invalid", "firefox_zip_sha256 is required for this mode; run package-only first and copy the fingerprint it prints");
  const notes = (env.RELEASE_NOTES ?? "").trim();
  if (notes.length > MAX_RELEASE_NOTES) throw new StoreRefusal("input-invalid", `release_notes must be at most ${MAX_RELEASE_NOTES} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(notes)) throw new StoreRefusal("input-invalid", "release_notes must be plain text without control characters");
  if (mode === "submit" && notes === "") throw new StoreRefusal("input-invalid", "release_notes is required to submit: a short public note on what changed");
  const confirm = env.RELEASE_CONFIRM_SUBMIT ?? "";
  if (mode === "submit" && confirm !== `submit ${version}`) throw new StoreRefusal("input-invalid", `To submit to AMO, type exactly: submit ${version}`);
  if (mode !== "submit" && confirm !== "") throw new StoreRefusal("input-invalid", "confirm_submit is only used with submit; leave it empty");
  return { mode, commit, version, zipSha256, notes, confirm };
}

/** The run must be the real workflow, started by hand, on main, in this repository. */
export function checkRunContext(env) {
  const problems = [];
  if (env.GITHUB_EVENT_NAME !== "workflow_dispatch") problems.push("not started by hand (workflow_dispatch)");
  if (env.GITHUB_REF !== EXPECTED.ref) problems.push("not running on main");
  if (env.GITHUB_REPOSITORY !== EXPECTED.repository || env.GITHUB_REPOSITORY_ID !== EXPECTED.repositoryId) problems.push("not the Still repository");
  if (env.GITHUB_REPOSITORY_OWNER_ID !== String(EXPECTED.ownerId)) problems.push("repository owner differs");
  if (env.GITHUB_WORKFLOW_REF !== `${EXPECTED.repository}/${EXPECTED.workflowPath}@${EXPECTED.ref}`) problems.push("not the release-firefox workflow on main");
  if (problems.length) throw new StoreRefusal("run-context", `Refusing to run: ${problems.join("; ")}`);
}

/**
 * The firefox-release environment must allow only main (or protected branches) and have no admin
 * bypass; a required-reviewer rule is optional but, if present, must name the owner alone. Same rules
 * as chrome-release (chrome-release.mjs checkEnvironmentProtection). No approval record is read.
 */
export async function readProtection({ fetchImpl, env }) {
  const base = `https://api.github.com/repos/${EXPECTED.repository}`;
  const get = async (path) => {
    const response = await fetchImpl(`${base}${path}`, {
      method: "GET",
      redirect: "error",
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...(env.GH_TOKEN ? { Authorization: `Bearer ${env.GH_TOKEN}` } : {}) },
    });
    if (response.status === 404) return { missing: true };
    if (!response.ok) return { unavailable: response.status };
    return { json: await response.json() };
  };
  const environment = await get(`/environments/${EXPECTED.environment}`);
  if (environment.unavailable) throw new StoreRefusal("github-unavailable", "GitHub environment settings could not be read");
  let branches;
  if (environment.json?.deployment_branch_policy?.custom_branch_policies === true) {
    const result = await get(`/environments/${EXPECTED.environment}/deployment-branch-policies?per_page=100`);
    if (result.unavailable) throw new StoreRefusal("github-unavailable", "GitHub branch rules could not be read");
    branches = result.json;
  }
  return checkEnvironmentProtection({ environment: environment.json ?? null, branches }, EXPECTED.environment);
}

/**
 * The downloaded files must be byte-for-byte the ones the build job fingerprinted, the package must be
 * the one the caller named, and its manifest must be the listed Still add-on at this version without
 * Firefox for Android while that is deferred.
 */
export function verifyArtifact({ dir, inputs, packageSha256, sourceSha256, androidDeferred }) {
  const name = zipName(inputs.version);
  const source = sourceName(inputs.version);
  const sumsPath = join(dir, "SHA256SUMS.json");
  for (const file of [name, source, "SHA256SUMS.json"]) if (!existsSync(join(dir, file))) throw new StoreRefusal("package-missing", `The build job's ${file} is missing`);
  const bytes = readFileSync(join(dir, name));
  const sourceBytes = readFileSync(join(dir, source));
  const actual = sha256(bytes);
  const actualSource = sha256(sourceBytes);
  const sums = JSON.parse(readFileSync(sumsPath, "utf8"));
  if (sums.version !== inputs.version) throw new StoreRefusal("package-mismatch", `SHA256SUMS.json is for ${sums.version}, not ${inputs.version}`);
  if (sums.files?.[name]?.sha256 !== actual) throw new StoreRefusal("package-mismatch", "The package does not match its own SHA256SUMS.json");
  if (sums.files?.[source]?.sha256 !== actualSource) throw new StoreRefusal("package-mismatch", "The source archive does not match its own SHA256SUMS.json");
  if (actual !== packageSha256) throw new StoreRefusal("package-mismatch", "The package changed between the build job and this job");
  if (actualSource !== sourceSha256) throw new StoreRefusal("package-mismatch", "The source archive changed between the build job and this job");
  if (actual !== inputs.zipSha256) throw new StoreRefusal("package-mismatch", "The package does not match the requested fingerprint (firefox_zip_sha256)");
  const manifest = checkFirefoxManifest(readZipEntry(bytes, "manifest.json"), { version: inputs.version, androidDeferred });
  return { bytes, sourceBytes, sha256: actual, sourceSha256: actualSource, manifest };
}

function readJson(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
}

function writeJson(dir, name, value) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(value, null, 2) + "\n");
}

/**
 * Read what AMO holds and decide. Writes status.json. Reads only. In status mode a state that would
 * stop a submission is reported, not refused; in submit mode it is refused here, before any write.
 */
export async function runStatus({ client, inputs, dir }) {
  const summary = summarizeVersions(await client.fetchListing(), inputs.version);
  let decision;
  try {
    decision = decideSubmission(summary, inputs.version);
  } catch (error) {
    if (!(error instanceof StoreRefusal) || inputs.mode === "submit") throw error;
    decision = { action: "would-stop", note: `A submission would stop: ${error.code}. ${error.message}` };
  }
  const result = {
    action: decision.action,
    note: decision.note,
    versionState: summary.state,
    versionId: summary.versionId,
    currentVersion: summary.currentVersion,
    highestListed: summary.highestListed,
    otherAwaitingReview: summary.otherAwaitingReview,
  };
  writeJson(dir, "status.json", result);
  return result;
}

/**
 * Submit once: re-check that AMO has no such version, upload the verified package to the listed
 * channel, wait for validation, create the version with the source attached, set the release notes,
 * and read the version back. Writes submit.json as it goes, so the receipt shows how far it got.
 */
export async function runSubmit({ client, inputs, dir, artifact }) {
  if (inputs.mode !== "submit" || inputs.confirm !== `submit ${inputs.version}`) throw new StoreRefusal("mode", "Submitting needs submit mode and the typed confirmation");
  if (readJson(join(dir, "status.json"))?.action !== "proceed") throw new StoreRefusal("status-not-passed", "The AMO check did not clear this version for submission");
  const fresh = decideSubmission(summarizeVersions(await client.fetchListing(), inputs.version), inputs.version);
  if (fresh.action !== "proceed") throw new StoreRefusal("version-exists", `${fresh.note} Nothing was uploaded.`);

  const record = { uploadUuid: null, validation: null, versionId: null };
  const save = () => writeJson(dir, "submit.json", record);
  record.uploadUuid = await client.upload(artifact.bytes, zipName(inputs.version));
  save();
  const validation = await client.waitForUpload(record.uploadUuid);
  record.validation = validation.processed ? { valid: validation.valid, errors: validation.errors, warnings: validation.warnings, version: validation.version } : { processed: false };
  save();
  if (!validation.processed) throw new StoreRefusal("upload-still-processing", "AMO is still validating the upload. Nothing was submitted; run status later, then submit again.");
  if (validation.version !== inputs.version) throw new StoreRefusal("store-version-mismatch", `AMO read version ${validation.version} from the package, not ${inputs.version}. Nothing was submitted.`);
  if (validation.submitted) throw new StoreRefusal("upload-already-used", "AMO says this upload was already used. Nothing was submitted.");
  if (!validation.valid)
    throw new StoreRefusal("upload-invalid", `AMO's validator rejected the package (${validation.errors ?? "?"} errors). ${validation.messages.join(" | ")} Nothing was submitted.`);

  const created = await client.createVersion(record.uploadUuid, artifact.sourceBytes, sourceName(inputs.version));
  record.versionId = created.id;
  save();
  const stranded = `Version ${inputs.version} now exists on AMO (id ${created.id}) and may already be public. Do not run submit again for it; finish in the Developer Hub.`;
  if (created.version !== inputs.version) throw new StoreRefusal("store-version-mismatch", `AMO created version ${created.version}, not ${inputs.version}. ${stranded}`);
  try {
    await client.setNotes(created.id, inputs.notes);
  } catch (error) {
    throw new StoreRefusal(error.code ?? "notes-failed", `The release notes were not saved (${error.message}) ${stranded}`);
  }

  const back = await client.fetchVersion(created.id);
  const fileStatus = back?.file?.status ?? null;
  record.readBack = {
    version: back?.version ?? null,
    channel: back?.channel ?? null,
    fileStatus,
    state: back?.is_disabled === true || fileStatus === "disabled" ? "disabled" : fileStatus === "public" ? "live" : fileStatus === "unreviewed" ? "awaiting-review" : "unknown",
    // AMO documents `source` only for authors, and the same multipart request that created the
    // version carried the archive, so a missing field is reported, not treated as a failure.
    sourceAttached: [back?.source, created?.source].some((v) => typeof v === "string" && v !== ""),
    releaseNotesSet: back?.release_notes?.["en-US"] === inputs.notes,
  };
  save();
  const problems = [];
  if (record.readBack.version !== inputs.version) problems.push(`AMO reads back version ${record.readBack.version}`);
  if (record.readBack.channel !== "listed") problems.push(`the version is on the ${record.readBack.channel} channel`);
  if (!record.readBack.releaseNotesSet) problems.push("the release notes did not persist");
  if (record.readBack.state === "disabled" || record.readBack.state === "unknown") problems.push(`the file status is ${fileStatus}`);
  if (problems.length) throw new StoreRefusal("read-back-mismatch", `${problems.join("; ")}. ${stranded}`);
  return record;
}

/** A closing record with an allowlist of fields. No key, no secret, no raw AMO answer. */
export function buildReceipt({ inputs, dir, outcome }) {
  const status = readJson(join(dir, "status.json"));
  const submit = readJson(join(dir, "submit.json"));
  const verified = readJson(join(dir, "verified.json"));
  return {
    mode: inputs?.mode ?? null,
    commit: inputs?.commit ?? null,
    version: inputs?.version ?? null,
    addon: ADDON_SLUG,
    firefoxZipSha256: inputs?.zipSha256 || null,
    sourceZipSha256: typeof verified?.sourceSha256 === "string" && /^[0-9a-f]{64}$/.test(verified.sourceSha256) ? verified.sourceSha256 : null,
    status: status && {
      action: status.action,
      versionState: status.versionState,
      versionId: status.versionId,
      currentVersion: status.currentVersion,
      highestListed: status.highestListed,
      otherAwaitingReview: status.otherAwaitingReview,
    },
    submit: submit && {
      uploadUuid: submit.uploadUuid,
      validation: submit.validation,
      versionId: submit.versionId,
      readBack: submit.readBack ?? null,
    },
    outcome: outcome || "unknown",
    finishedAt: new Date().toISOString(),
  };
}

function summaryMarkdown(receipt) {
  const read = receipt.submit?.readBack;
  const rows = [
    ["Mode", receipt.mode],
    ["Version", receipt.version],
    ["Commit", receipt.commit],
    ["Package fingerprint (SHA-256)", receipt.firefoxZipSha256],
    ["Source fingerprint (SHA-256)", receipt.sourceZipSha256],
    ["AMO check", receipt.status ? `${receipt.status.action}: this version ${receipt.status.versionState} (current ${receipt.status.currentVersion ?? "none"}, highest listed ${receipt.status.highestListed ?? "none"})` : "not run"],
    ["Upload", receipt.submit?.validation ? JSON.stringify(receipt.submit.validation) : "not run"],
    ["Created version", receipt.submit?.versionId ?? "no"],
    ["Read back", read ? `${read.state} (${read.fileStatus}), channel ${read.channel}, source ${read.sourceAttached ? "attached" : "missing"}, notes ${read.releaseNotesSet ? "set" : "missing"}` : "not run"],
    ["Job outcome", receipt.outcome],
  ];
  return `## Firefox Add-ons release\n\n| | |\n|---|---|\n${rows.map(([k, v]) => `| ${k} | ${String(v ?? "").replace(/\|/g, "/")} |`).join("\n")}\n`;
}

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

/**
 * Run one command. `deps` lets tests supply env, a fake fetch, output sinks and the repository root;
 * the real entry point passes process values. Returns the exit code; never throws.
 */
export async function main(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const out = deps.stdout ?? ((s) => process.stdout.write(s));
  const err = deps.stderr ?? ((s) => process.stderr.write(s));
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const root = deps.root ?? ROOT;
  const secrets = [env.AMO_JWT_ISSUER, env.AMO_JWT_SECRET, env.GH_TOKEN];
  const say = (line) => out(redactAmo(line, secrets).slice(0, 600) + "\n");
  const setOutput = (key, value) => env.GITHUB_OUTPUT && appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`);
  const [command, ...rest] = argv;
  const known = ["check-inputs", "protection", "verify-artifact", "check-credentials", "status", "submit", "receipt"];
  try {
    if (!known.includes(command)) throw new StoreRefusal("usage", `usage: firefox-release.mjs <${known.join("|")}> [--dir <work>]`);
    const dirArg = argValue(rest, "--dir");
    if (!(rest.length === 0 || (rest.length === 2 && rest[0] === "--dir" && dirArg && !dirArg.startsWith("--")))) throw new StoreRefusal("usage", "Only --dir <work> is accepted");
    const dir = dirArg && resolve(dirArg);
    if (!["check-inputs", "protection", "check-credentials"].includes(command) && !dir) throw new StoreRefusal("usage", "--dir is required");
    if (env.GITHUB_ACTIONS === "true") for (const secret of [env.AMO_JWT_ISSUER, env.AMO_JWT_SECRET]) if (secret) out(`::add-mask::${secret}\n`);

    if (command === "receipt") {
      let inputs = null;
      try {
        inputs = checkInputs(env);
      } catch {
        // A receipt is still written for a run whose inputs were refused.
      }
      const receipt = buildReceipt({ inputs, dir, outcome: env.JOB_STATUS });
      const text = JSON.stringify(receipt, null, 2) + "\n";
      const markdown = summaryMarkdown(receipt);
      // The receipt is built from an allowlist, so this cannot trigger; it is the last line of defence.
      for (const secret of secrets) if (typeof secret === "string" && secret.length >= 4 && (text.includes(secret) || markdown.includes(secret))) throw new StoreRefusal("receipt-leak", "The receipt would contain a secret value; not written");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "receipt.json"), text);
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, markdown);
      say(`Receipt written: ${receipt.outcome}`);
      return 0;
    }

    const inputs = checkInputs(env);
    checkRunContext(env);
    if (command === "check-inputs") {
      say(`Inputs accepted: ${inputs.mode} ${inputs.version} at ${inputs.commit}`);
      return 0;
    }
    if (inputs.mode === "package-only") throw new StoreRefusal("mode", "package-only never reaches the store job");

    if (command === "protection") {
      const issues = await readProtection({ fetchImpl, env });
      if (issues.length) throw new StoreRefusal("protection", `Release safeguards are not in place: ${issues.join(", ")}`);
      say("Release safeguards verified: no admin bypass, main-only deployments, any required reviewer is the owner alone.");
      return 0;
    }
    if (command === "check-credentials") {
      // Runs before the first AMO request, so a missing or mistyped secret stops the job before any call.
      validateCredentials({ issuer: env.AMO_JWT_ISSUER, secret: env.AMO_JWT_SECRET });
      say("AMO credentials present and well formed.");
      return 0;
    }
    const androidDeferred = readAndroidDeferral(readFileSync(join(root, ANDROID_CONFIG_FILE), "utf8"));
    const verify = () => verifyArtifact({ dir: join(dir, "package"), inputs, packageSha256: env.PACKAGE_ZIP_SHA256 ?? "", sourceSha256: env.PACKAGE_SOURCE_SHA256 ?? "", androidDeferred });
    if (command === "verify-artifact") {
      const artifact = verify();
      writeJson(dir, "verified.json", { sha256: artifact.sha256, sourceSha256: artifact.sourceSha256, declaresAndroid: artifact.manifest.declaresAndroid });
      say(`Package verified: ${zipName(inputs.version)} ${artifact.sha256}; source ${sourceName(inputs.version)} ${artifact.sourceSha256}; add-on ${artifact.manifest.addonId}, ${artifact.manifest.declaresAndroid ? "lists" : "does not list"} Firefox for Android.`);
      return 0;
    }

    const client = createAmoClient({ fetchImpl, issuer: env.AMO_JWT_ISSUER, secret: env.AMO_JWT_SECRET, ...(deps.clientOptions ?? {}) });
    if (command === "status") {
      const result = await runStatus({ client, inputs, dir });
      setOutput("action", result.action);
      say(`AMO check: version ${inputs.version} is ${result.versionState}; ${result.action}. ${result.note}`);
      return 0;
    }
    const result = await runSubmit({ client, inputs, dir, artifact: verify() });
    say(`Submitted ${inputs.version} to AMO as version ${result.versionId}: ${result.readBack.state}, release notes set.`);
    if (!result.readBack.sourceAttached) say("Note: AMO did not report the source archive in its answer; it was sent with the version request. Check it in the Developer Hub.");
    return 0;
  } catch (error) {
    const code = error instanceof StoreRefusal ? error.code : "unexpected";
    err(redactAmo(`STOP (${code}): ${error?.message ?? error}`, secrets) + "\n");
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
