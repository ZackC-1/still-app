#!/usr/bin/env node
// The privileged half of the Apple release workflow (.github/workflows/release-apple.yml). Every
// command runs inside the `apple-release` environment, on main, with no admin bypass. Agents start
// runs without an owner click (owner decision, 21 Dec 2026); the safeguards are the checks here and
// in the workflow, not a person.
//
//   node scripts/release/apple-release.mjs check-inputs
//   node scripts/release/apple-release.mjs protection
//   node scripts/release/apple-release.mjs sales                       production must sell the version
//   node scripts/release/apple-release.mjs status       --dir <work>   read-only
//   node scripts/release/apple-release.mjs abilities    --dir <work>   changes nothing; can the key do a release?
//   node scripts/release/apple-release.mjs iap-plan     --dir <work>   read-only
//   node scripts/release/apple-release.mjs iap          --dir <work>   apply the verified creation plan
//   node scripts/release/apple-release.mjs submit       --dir <work>
//   node scripts/release/apple-release.mjs build-check  --dir <work>   read-only (before build-upload)
//   node scripts/release/apple-release.mjs web-bundles  --dir <work>   builds the web bundles, no key
//   node scripts/release/apple-release.mjs build-upload --dir <work>   experimental, macOS runner
//   node scripts/release/apple-release.mjs cleanup                     removes the key file
//   node scripts/release/apple-release.mjs receipt      --dir <work>
//
// Inputs come only from environment variables (never from command-line text built by the workflow):
//   RELEASE_MODE, RELEASE_VERSION, RELEASE_BUILD, RELEASE_PLATFORMS, RELEASE_NOTES,
//   RELEASE_MAC_RELEASE, RELEASE_CONFIRM_SUBMIT, RELEASE_IAP_PLAN
//   ASC_ISSUER_ID, ASC_KEY_ID, ASC_PRIVATE_KEY (App Manager key), GH_TOKEN, GitHub's GITHUB_* values
//
// It never changes an existing in-app purchase, a price or availability, never cancels a submission, never
// releases an approved version, and never retries a write. Public logs carry identifiers and states only.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PRODUCTION_SUPABASE_ORIGIN } from "./access-trust.mjs";
import { checkEnvironmentProtection } from "./chrome-release.mjs";
import { checkPlan, loadRegistry, resolveRegistry } from "./customer-protection.mjs";
import {
  APPLE_BACKUP_ID, APPLE_SUBSCRIPTION_IDS, applyAppleCatalog, attachFirstReview, firstReviewItems,
  planAppleCatalog, readAppleCatalog, readAppleSubmission, readReviewItems, remainingReviewItems,
} from "./apple-catalog.mjs";
import { adviceFor, describeMissing, liveSalesProblems } from "./sales-admission.mjs";
import { readVersions, ROOT } from "./version.mjs";
import {
  ABSENT_ID,
  APP,
  AppleRefusal,
  checkKeyValues,
  createAscClient,
  decideSubmission,
  decideVersion,
  makeToken,
  OPEN_SUBMISSION_STATES,
  pickBuild,
  pickIap,
  PLATFORMS,
  readPrivateKey,
  redact,
  releasePlan,
  SALES_SURFACE,
  SENT_STATES,
  SENT_SUBMISSION_STATES,
  summarizeBuild,
  summarizeSubmission,
  summarizeVersion,
  WHATS_NEW_MAX,
} from "./apple-store.mjs";

export const EXPECTED = Object.freeze({
  repository: "ZackC-1/still-app",
  repositoryId: "1278502679",
  ownerId: 257643931,
  environment: "apple-release",
  workflowPath: ".github/workflows/release-apple.yml",
  ref: "refs/heads/main",
});
export const MODES = Object.freeze(["status", "submit", "iap-plan", "iap", "build-upload", "abilities"]);
export const PLATFORM_CHOICES = Object.freeze(["both", "ios", "macos"]);
export const MAC_RELEASE_CHOICES = Object.freeze(["manual", "automatic"]);
// Apple marketing versions as the apps send them to the sales policy: 3.1 or 3.1.3.
const APPLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)(\.(0|[1-9]\d*))?$/;
const BUILD_NUMBER = /^[1-9]\d{0,8}$/;
const PLAN_MAX = 20_000;

/** Validate the dispatch inputs. Returns them normalized; throws AppleRefusal on anything off. */
export function checkInputs(env) {
  const mode = env.RELEASE_MODE ?? "";
  if (!MODES.includes(mode)) throw new AppleRefusal("input-invalid", `mode must be one of ${MODES.join(", ")}`);
  const version = env.RELEASE_VERSION ?? "";
  const build = env.RELEASE_BUILD ?? "";
  const needsBuild = mode === "submit" || mode === "build-upload" || mode === "abilities";
  if ((needsBuild || version !== "") && !APPLE_VERSION.test(version)) throw new AppleRefusal("input-invalid", "version must be the marketing version, like 3.1.3 (or 3.1)");
  if ((needsBuild || build !== "") && !BUILD_NUMBER.test(build)) throw new AppleRefusal("input-invalid", "build_number must be the App Store build number, a whole number like 18");
  const platformChoice = env.RELEASE_PLATFORMS || "both";
  if (!PLATFORM_CHOICES.includes(platformChoice)) throw new AppleRefusal("input-invalid", `platforms must be one of ${PLATFORM_CHOICES.join(", ")}`);
  const platforms = platformChoice === "both" ? [PLATFORMS.ios, PLATFORMS.macos] : [PLATFORMS[platformChoice]];
  const macRelease = env.RELEASE_MAC_RELEASE || "manual";
  if (!MAC_RELEASE_CHOICES.includes(macRelease)) throw new AppleRefusal("input-invalid", `mac_release must be one of ${MAC_RELEASE_CHOICES.join(", ")}`);
  const notes = String(env.RELEASE_NOTES ?? "").replace(/\r\n/g, "\n").trim();
  if (mode === "submit") {
    if (!notes) throw new AppleRefusal("input-invalid", "release_notes is required to submit (it becomes What's New in every language)");
    if (notes.length > WHATS_NEW_MAX) throw new AppleRefusal("input-invalid", `release_notes must be at most ${WHATS_NEW_MAX} characters`);
    if ([...notes].some((c) => (c < " " && c !== "\n" && c !== "\t") || c === "\u007f")) throw new AppleRefusal("input-invalid", "release_notes contains control characters");
  }
  const confirm = env.RELEASE_CONFIRM_SUBMIT ?? "";
  if (mode === "submit" && confirm !== `submit ${version}`) throw new AppleRefusal("input-invalid", `To submit for review, type exactly: submit ${version}`);
  if (mode !== "submit" && confirm !== "") throw new AppleRefusal("input-invalid", "confirm_submit is only used with submit; leave it empty");
  const planText = env.RELEASE_IAP_PLAN ?? "";
  if (mode === "iap") {
    if (!/^[a-f0-9]{64}$/.test(planText)) throw new AppleRefusal("input-invalid", "iap requires the SHA-256 digest from iap-plan");
    return { mode, version, build, platformChoice, platforms, macRelease, notes, confirm, digest: planText };
  }
  if (mode !== "iap-plan" && planText !== "") throw new AppleRefusal("input-invalid", "iap_plan is only used with iap-plan; leave it empty");
  let plan = null;
  if (planText !== "") {
    if (planText.length > PLAN_MAX) throw new AppleRefusal("input-invalid", `iap_plan must be at most ${PLAN_MAX} characters`);
    try {
      plan = JSON.parse(planText);
    } catch {
      throw new AppleRefusal("input-invalid", "iap_plan must be JSON (see scripts/release/customer-protection.mjs for the plan shape)");
    }
  }
  return { mode, version, build, platformChoice, platforms, macRelease, notes, confirm, plan };
}

/** The run must be the real workflow, started by hand, on main, in this repository. */
export function checkRunContext(env) {
  const problems = [];
  if (env.GITHUB_EVENT_NAME !== "workflow_dispatch") problems.push("not started by hand (workflow_dispatch)");
  if (env.GITHUB_REF !== EXPECTED.ref) problems.push("not running on main");
  if (env.GITHUB_REPOSITORY !== EXPECTED.repository || env.GITHUB_REPOSITORY_ID !== EXPECTED.repositoryId) problems.push("not the Still repository");
  if (env.GITHUB_REPOSITORY_OWNER_ID !== String(EXPECTED.ownerId)) problems.push("repository owner differs");
  if (env.GITHUB_WORKFLOW_REF !== `${EXPECTED.repository}/${EXPECTED.workflowPath}@${EXPECTED.ref}`) problems.push("not the release-apple workflow on main");
  if (problems.length) throw new AppleRefusal("run-context", `Refusing to run: ${problems.join("; ")}`);
}

/**
 * Read the environment's rules through GitHub's API and apply the shared release-environment check
 * in its strict form: a custom branch policy listing exactly main. Protected-branches mode refuses,
 * because nothing outside GitHub narrows who can use Apple's key.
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
  if (environment.unavailable) throw new AppleRefusal("github-unavailable", "GitHub environment settings could not be read");
  let branches;
  if (environment.json?.deployment_branch_policy?.custom_branch_policies === true) {
    const result = await get(`/environments/${EXPECTED.environment}/deployment-branch-policies?per_page=100`);
    if (result.unavailable) throw new AppleRefusal("github-unavailable", "GitHub branch rules could not be read");
    branches = result.json;
  }
  return checkEnvironmentProtection({ environment: environment.json ?? null, branches }, EXPECTED.environment, { requireMainOnly: true });
}

/**
 * Refuse unless production sells this version on the Apple surfaces asked for (the sales-admission
 * live check). Always asked, whatever version.json's paidTier says: Apple sells still_pro_v3 in every
 * shipped Apple version, so an unlisted version has every Buy refused.
 */
export async function assertSales({ inputs, versions, fetchImpl }) {
  const required = inputs.platforms.map((platform) => ({ surface: SALES_SURFACE[platform], build: inputs.version }));
  const problems = await liveSalesProblems(PRODUCTION_SUPABASE_ORIGIN, { ...versions, paidTier: true }, fetchImpl, required);
  if (problems.length) throw new AppleRefusal("sales-not-admitted", `Production cannot sell this version yet: ${problems.join("; ")}. ${adviceFor(problems)}`);
  return `production admits ${describeMissing(required)}`;
}

function writeJson(dir, name, value) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(value, null, 2) + "\n");
}
const readJson = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);

async function readApp(client) {
  const body = await client.get(`/v1/apps/${APP.id}`);
  const bundleId = body?.data?.attributes?.bundleId;
  if (bundleId !== APP.bundleId) throw new AppleRefusal("app-mismatch", `App ${APP.id} has bundle ${bundleId ?? "unknown"}, not ${APP.bundleId}`);
  return bundleId;
}

async function readVersionsFor(client, platforms) {
  const { data, included } = await client.list(`/v1/apps/${APP.id}/appStoreVersions`, { "filter[platform]": platforms, include: "build", limit: 200 });
  return data.map((v) => summarizeVersion(v, included));
}

async function readOpenSubmissions(client, platforms) {
  const { data } = await client.list("/v1/reviewSubmissions", { "filter[app]": APP.id, "filter[platform]": platforms, "filter[state]": OPEN_SUBMISSION_STATES, include: "appStoreVersionForReview", limit: 50 });
  return data.map(summarizeSubmission);
}

/** Read-only overview: versions, latest builds, the Still Pro purchase and open review submissions. */
export async function runStatus({ client, dir, log }) {
  const bundleId = await readApp(client);
  const platforms = [PLATFORMS.ios, PLATFORMS.macos];
  const versions = await readVersionsFor(client, platforms);
  const result = { app: APP.id, bundleId, platforms: {}, iaps: [], openSubmissions: [] };
  for (const platform of platforms) {
    const recent = versions
      .filter((v) => v.platform === platform)
      .sort((a, b) => String(b.createdDate).localeCompare(String(a.createdDate)))
      .slice(0, 3);
    const body = await client.get("/v1/builds", { "filter[app]": APP.id, "filter[preReleaseVersion.platform]": platform, sort: "-uploadedDate", include: "preReleaseVersion", limit: 5 });
    const builds = (body?.data ?? []).map((b) => summarizeBuild(b, body?.included ?? []));
    result.platforms[platform] = { versions: recent, builds };
    for (const v of recent) log(`${platform} version ${v.versionString}: ${v.state}, release ${v.releaseType}, build ${v.buildNumber ?? "none"}`);
    for (const b of builds) log(`${platform} build ${b.versionString} (${b.buildNumber}): ${b.processingState}${b.expired ? ", expired" : ""}, uploaded ${b.uploadedDate ?? "unknown"}`);
  }
  Object.assign(result, await readAppleCatalog(client));
  for (const iap of result.iaps) log(`In-app purchase ${iap.productId}: ${iap.state}, Family Sharing ${iap.familySharable ?? "unknown"}`);
  describeCatalog(result, log);
  result.openSubmissions = await readOpenSubmissions(client, platforms);
  if (!result.openSubmissions.length) log("Open review submissions: none");
  for (const s of result.openSubmissions) log(`Open review submission ${s.id} (${s.platform}): ${s.state}${s.submittedDate ? `, submitted ${s.submittedDate}` : ", not submitted"}`);
  for (const s of result.openSubmissions.filter(s => s.platform === "IOS" && s.state === "WAITING_FOR_REVIEW")) {
    s.review = await readAppleSubmission(client, result, s.id);
    if (s.review.missing.length) log(`Missing subscriptions from ${s.id}: ${s.review.missing.join(", ")}`);
  }
  writeJson(dir, "status.json", result);
  return result;
}

/**
 * Can this key do what a subscription release needs? Reads the subscription groups, then sends one
 * update naming a group that does not exist: a role that may not manage subscriptions is refused
 * (403), and any other role gets "not found". Nothing is created or changed.
 */
export async function runAbilities({ client, dir, log }) {
  await readApp(client);
  const { data } = await client.list(`/v1/apps/${APP.id}/subscriptionGroups`, { limit: 50 });
  log(`Subscription groups: ${data.length}`);
  try {
    await client.patch(`/v1/subscriptionGroups/${ABSENT_ID}`, { data: { type: "subscriptionGroups", id: ABSENT_ID, attributes: { referenceName: "ability check" } } });
    throw new AppleRefusal("abilities-unexpected", "App Store Connect accepted an update of a subscription group that should not exist");
  } catch (error) {
    if (error.code !== "asc-not-found" && error.code !== "asc-forbidden") throw error;
    writeJson(dir, "abilities.json", { subscriptionGroups: data.length, canWriteSubscriptions: error.code === "asc-not-found" });
    if (error.code === "asc-forbidden") throw error;
  }
  log("The key's role is not refused for subscriptions; nothing was changed");
}

function describeCatalog(catalog, log) {
  for (const group of catalog.groups) log(`Subscription group ${group.id}: ${group.referenceName}`);
  for (const sub of catalog.subscriptions) log(`Subscription ${sub.productId} in ${sub.groupId}: ${sub.state}, ${sub.period}, Family Sharing ${sub.familySharable ?? "unknown"}`);
  for (const id of [APP.iapProductId, ...APPLE_SUBSCRIPTION_IDS, APPLE_BACKUP_ID])
    if (![...catalog.iaps, ...catalog.subscriptions].some(item => item.productId === id)) log(`Missing product ${id}`);
}

/** An arbitrary protection check is read-only and never issues an apply digest. */
export async function runIapPlan({ client, inputs, dir, env, log, registry = loadRegistry() }) {
  await readApp(client);
  const catalog = await readAppleCatalog(client);
  for (const iap of catalog.iaps) log(`In-app purchase ${iap.productId} (${iap.type}): ${iap.state}`);
  describeCatalog(catalog, log);
  const resolved = resolveRegistry(registry, env);
  const plan = inputs.plan !== null ? { check: checkPlan(inputs.plan, resolved) } : planAppleCatalog(catalog, resolved, env.GITHUB_SHA);
  const { check } = plan;
  log(`Customer-protection check: ${check.ok ? "allowed" : "refused"}`);
  for (const r of check.refusals) log(`  ${r.code} at action ${r.action_index}: ${r.reason}`);
  if (plan.digest) log(`Create: ${plan.creates.join(", ") || "nothing"}. Plan SHA-256: ${plan.digest}`);
  writeJson(dir, "iap-plan.json", { ...catalog, ...plan });
  if (!check.ok) throw new AppleRefusal("customer-protection", "The plan failed customer protection. Nothing was changed.");
  return { ...catalog, ...plan };
}

async function verifyFirstReview(client, catalog, id, versionId) {
  const review = await readAppleSubmission(client, catalog, id);
  if (review.versionIds.length !== 1 || review.versionIds[0] !== versionId || review.missing.length)
    throw new AppleRefusal("readback-mismatch", `Check submission ${id} for app version ${versionId}. Missing subscription review: ${review.missing.join(", ") || "wrong app version"}`);
  return review;
}

/** Every check that needs no write, for every platform, before the first write. */
export async function planSubmit({ client, inputs }) {
  await readApp(client);
  const catalog = await readAppleCatalog(client);
  const lifetime = catalog.iaps.filter(i => i.productId === APP.iapProductId);
  if (lifetime.length !== 1) throw new AppleRefusal("iap-ambiguous", "Expected one Still Pro lifetime purchase");
  const [iap] = lifetime;
  // Existing lifetime access must still be approved before any write.
  if (iap.state !== "APPROVED")
    throw new AppleRefusal("iap-not-approved", `${APP.iapProductId} is ${iap.state}, not APPROVED. Submitting the app now could ship it without a purchasable Still Pro. Resolve the purchase in App Store Connect (it must be reviewed together with an app version the first time), then run again. Nothing was changed.`);
  const first = await firstReviewItems(client, catalog, inputs.platforms);
  const versions = await readVersionsFor(client, inputs.platforms);
  const submissions = await readOpenSubmissions(client, inputs.platforms);
  if (first === null) {
    const ios = versions.find(v => v.platform === "IOS" && v.versionString === inputs.version && v.buildNumber === inputs.build);
    const sent = submissions.find(s => s.platform === "IOS" && s.state === "WAITING_FOR_REVIEW" && s.versionForReviewId === ios?.id);
    if (!ios || !sent) throw new AppleRefusal("readback-mismatch", "No matching iOS version submission for the pending subscriptions");
    await verifyFirstReview(client, catalog, sent.id, ios.id);
  }
  const plans = [];
  for (const platform of inputs.platforms) {
    const reviewItems = platform === "IOS" ? first ?? [] : [];
    const body = await client.list("/v1/builds", {
      "filter[app]": APP.id,
      "filter[version]": inputs.build,
      "filter[preReleaseVersion.version]": inputs.version,
      "filter[preReleaseVersion.platform]": platform,
      include: "preReleaseVersion,appStoreVersion",
      limit: 10,
    });
    const build = pickBuild({ builds: body.data, included: body.included, versionString: inputs.version, buildNumber: inputs.build, platform });
    const decision = decideVersion({ versions: versions.filter((v) => v.platform === platform), versionString: inputs.version, buildId: build.id, platform });
    if (build.appStoreVersionId && build.appStoreVersionId !== decision.version?.id)
      throw new AppleRefusal("build-attached-elsewhere", `${platform} build ${inputs.build} is already attached to another version`);
    if (reviewItems.length && decision.action === "done") throw new AppleRefusal("readback-mismatch", "iOS was already sent without the first subscriptions");
    let submission = { action: "skip" };
    if (decision.action !== "done") {
      const draft = submissions.find((s) => s.platform === platform && s.state === "READY_FOR_REVIEW" && !s.submittedDate);
      const itemsBySubmission = {};
      // include=appStoreVersion is the documented way to see which version an item holds; an item
      // without that linkage holds something else, and the draft is then refused.
      if (draft && reviewItems.length) itemsBySubmission[draft.id] = remainingReviewItems(await readReviewItems(client, draft.id), reviewItems);
      else if (draft) itemsBySubmission[draft.id] = (await client.list(`/v1/reviewSubmissions/${draft.id}/items`, { include: "appStoreVersion", limit: 50 })).data;
      submission = decideSubmission({ submissions, itemsBySubmission, versionId: decision.version?.id ?? null, platform, mustHoldVersion: decision.action === "send" });
    }
    plans.push({ platform, build, decision, submission, reviewItems, release: releasePlan(platform, inputs.macRelease) });
  }
  return { iap, plans };
}

const ref = (type, id) => ({ data: { type, id } });

/**
 * Create or update the version, attach the build, set notes and release, submit; then read back.
 * A version already in an unsent submission (action "send") is not edited: its notes, release type
 * and phased release must already match, or the run stops before any write.
 */
async function applyPlatform({ client, inputs, plan, record }) {
  const { platform, build, release } = plan;
  const sendOnly = plan.decision.action === "send";
  const differs = (what) => new AppleRefusal("ready-version-differs", `${platform} ${inputs.version} is waiting to be sent for review with a different ${what}. Nothing was changed: send or edit it in App Store Connect, or run again with the same inputs.`);
  let versionId = plan.decision.version?.id ?? null;
  if (sendOnly) {
    if (plan.decision.version.releaseType !== release.releaseType) throw differs("release type");
  } else if (plan.decision.action === "create") {
    const created = await client.post("/v1/appStoreVersions", {
      data: {
        type: "appStoreVersions",
        attributes: { platform, versionString: inputs.version, releaseType: release.releaseType },
        relationships: { app: ref("apps", APP.id), build: ref("builds", build.id) },
      },
    });
    versionId = created?.data?.id;
    if (!versionId) throw new AppleRefusal("asc-unexpected", `Creating the ${platform} version returned no id`);
    record.steps.push("version created");
  } else {
    if (plan.decision.version.releaseType !== release.releaseType) {
      await client.patch(`/v1/appStoreVersions/${versionId}`, { data: { type: "appStoreVersions", id: versionId, attributes: { releaseType: release.releaseType } } });
      record.steps.push("release type set");
    }
    if (plan.decision.version.buildId !== build.id) {
      await client.patch(`/v1/appStoreVersions/${versionId}/relationships/build`, ref("builds", build.id));
      record.steps.push("build attached");
    }
  }
  record.versionId = versionId;

  const { data: localizations } = await client.list(`/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations`, { limit: 200 });
  if (!localizations.length) throw new AppleRefusal("no-localizations", `${platform} ${inputs.version} has no localizations to hold the release notes`);
  if (sendOnly && localizations.some((loc) => loc.attributes?.whatsNew !== inputs.notes)) throw differs("What's New text");
  let notesSet = 0;
  for (const loc of localizations) {
    if (loc.attributes?.whatsNew === inputs.notes) continue;
    await client.patch(`/v1/appStoreVersionLocalizations/${loc.id}`, { data: { type: "appStoreVersionLocalizations", id: loc.id, attributes: { whatsNew: inputs.notes } } });
    notesSet += 1;
  }
  record.localizations = localizations.map((l) => l.attributes?.locale ?? l.id);
  record.steps.push(`release notes set in ${notesSet} of ${localizations.length} languages`);

  if (release.phased) {
    let phased = null;
    try {
      phased = (await client.get(`/v1/appStoreVersions/${versionId}/appStoreVersionPhasedRelease`))?.data ?? null;
    } catch (error) {
      if (!(error instanceof AppleRefusal && / answered 404/.test(error.message))) throw error;
    }
    if (!phased) {
      if (sendOnly) throw differs("phased release (none is set)");
      await client.post("/v1/appStoreVersionPhasedReleases", {
        data: { type: "appStoreVersionPhasedReleases", attributes: { phasedReleaseState: "INACTIVE" }, relationships: { appStoreVersion: ref("appStoreVersions", versionId) } },
      });
      record.steps.push("phased release turned on");
    } else if (phased.attributes?.phasedReleaseState !== "INACTIVE") {
      throw new AppleRefusal("phased-release-state", `${platform} phased release is ${phased.attributes?.phasedReleaseState}, not INACTIVE`);
    }
  }

  // Read the version back before submitting: the right build and release type, still editable.
  const before = await client.get(`/v1/appStoreVersions/${versionId}`, { include: "build" });
  const check = summarizeVersion(before.data, before.included ?? []);
  if (check.buildId !== build.id || check.versionString !== inputs.version || check.releaseType !== release.releaseType)
    throw new AppleRefusal("readback-mismatch", `${platform} ${inputs.version} reads back with build ${check.buildNumber ?? "none"} and release ${check.releaseType}; not submitting`);

  let submissionId = plan.submission.submission?.id ?? null;
  if (plan.submission.action === "create") {
    const created = await client.post("/v1/reviewSubmissions", { data: { type: "reviewSubmissions", attributes: { platform }, relationships: { app: ref("apps", APP.id) } } });
    submissionId = created?.data?.id;
    if (!submissionId) throw new AppleRefusal("asc-unexpected", `Creating the ${platform} review submission returned no id`);
    record.steps.push("review submission created");
  }
  record.submissionId = submissionId;
  if (!(plan.submission.action === "reuse" && plan.submission.hasVersion)) {
    await client.post("/v1/reviewSubmissionItems", { data: { type: "reviewSubmissionItems", relationships: { reviewSubmission: ref("reviewSubmissions", submissionId), appStoreVersion: ref("appStoreVersions", versionId) } } });
    record.steps.push("version added to the submission");
  }
  if (plan.reviewItems.length) {
    await attachFirstReview(client, submissionId, versionId, plan.reviewItems);
    record.steps.push("group and both subscription versions verified in the iOS draft");
  }
  await client.patch(`/v1/reviewSubmissions/${submissionId}`, { data: { type: "reviewSubmissions", id: submissionId, attributes: { submitted: true } } });
  record.steps.push("submitted for review");
}

/** Read back what Apple now holds for one platform. */
async function readBack({ client, inputs, platform, versionId, submissionId, buildId }) {
  const v = await client.get(`/v1/appStoreVersions/${versionId}`, { include: "build" });
  const version = summarizeVersion(v.data, v.included ?? []);
  const submission = submissionId ? summarizeSubmission((await client.get(`/v1/reviewSubmissions/${submissionId}`)).data) : null;
  // Only a version Apple has received (or approved) is a success; READY_FOR_REVIEW means not yet sent.
  const ok =
    version.buildId === buildId &&
    version.versionString === inputs.version &&
    SENT_STATES.includes(version.state) &&
    (submission === null || SENT_SUBMISSION_STATES.includes(submission.state));
  return { platform, versionState: version.state, buildNumber: version.buildNumber, releaseType: version.releaseType, submissionState: submission?.state ?? null, ok };
}

export async function runSubmit({ client, inputs, dir, log }) {
  if (inputs.mode !== "submit" || inputs.confirm !== `submit ${inputs.version}`) throw new AppleRefusal("mode", "Submitting needs mode submit and the typed confirmation");
  const record = { iapState: null, platforms: [] };
  const save = () => writeJson(dir, "submit.json", record);
  const { iap, plans } = await planSubmit({ client, inputs });
  record.iapState = iap.state;
  for (const plan of plans) log(`${plan.platform}: build ${plan.build.buildNumber} is VALID; version ${plan.decision.action}; submission ${plan.submission.action}`);
  save();
  for (const plan of plans) {
    const entry = { platform: plan.platform, action: plan.decision.action, buildId: plan.build.id, buildNumber: plan.build.buildNumber, versionId: plan.decision.version?.id ?? null, submissionId: null, steps: [], readBack: null };
    record.platforms.push(entry);
    try {
      if (plan.decision.action === "done") entry.steps.push(plan.decision.note);
      else await applyPlatform({ client, inputs, plan, record: entry });
    } finally {
      save();
    }
    entry.readBack = await readBack({ client, inputs, platform: plan.platform, versionId: entry.versionId, submissionId: entry.submissionId, buildId: plan.build.id });
    save();
    log(`${plan.platform} ${inputs.version} (${entry.readBack.buildNumber}): ${entry.readBack.versionState}; submission ${entry.readBack.submissionState ?? "none"}; ${entry.steps.join(", ")}`);
    if (plan.reviewItems.length) {
      entry.readBack.review = await verifyFirstReview(client, await readAppleCatalog(client), entry.submissionId, entry.versionId);
      save();
    }
    if (!entry.readBack.ok) throw new AppleRefusal("readback-mismatch", `${plan.platform} does not read back as submitted with build ${plan.build.buildNumber}; check App Store Connect`);
  }
  const { data } = await client.list(`/v1/apps/${APP.id}/inAppPurchasesV2`, { "filter[productId]": APP.iapProductId, limit: 200 });
  record.iapStateAfter = pickIap(data, APP.iapProductId).state;
  save();
  if (record.iapStateAfter !== "APPROVED") throw new AppleRefusal("iap-not-approved", `${APP.iapProductId} now reads ${record.iapStateAfter}; check App Store Connect before the review completes`);
  return record;
}

/** Before an upload: the inputs match version.json, and skip platforms whose build is already in App Store Connect. */
export async function runBuildCheck({ client, inputs, versions, dir, log }) {
  if (inputs.version !== versions.apple || inputs.build !== String(versions.appleBuild))
    throw new AppleRefusal("version-mismatch", `This commit builds ${versions.apple} (${versions.appleBuild}) from version.json, not ${inputs.version} (${inputs.build})`);
  await readApp(client);
  if (inputs.mode === "abilities") {
    writeJson(dir, "build-check.json", { pending: inputs.platforms, uploaded: [] });
    log(`To build and sign, without uploading: ${inputs.platforms.join(", ")}`);
    return { pending: inputs.platforms, uploaded: [] };
  }
  const pending = [];
  const uploaded = [];
  for (const platform of inputs.platforms) {
    const body = await client.list("/v1/builds", { "filter[app]": APP.id, "filter[version]": inputs.build, "filter[preReleaseVersion.platform]": platform, include: "preReleaseVersion", limit: 10 });
    const same = body.data.map((b) => summarizeBuild(b, body.included)).filter((b) => b.buildNumber === inputs.build && b.platform === platform);
    if (same.some((b) => b.versionString !== inputs.version))
      throw new AppleRefusal("build-number-used", `${platform} build number ${inputs.build} is already used by another version; bump appleBuild in version.json`);
    if (same.length) {
      uploaded.push(platform);
      log(`${platform} ${inputs.version} (${inputs.build}) is already in App Store Connect (${same[0].processingState}); it will not be uploaded again`);
    } else pending.push(platform);
  }
  writeJson(dir, "build-check.json", { pending, uploaded });
  log(pending.length ? `To build and upload: ${pending.join(", ")}` : "Every requested build is already uploaded; nothing to build");
  return { pending, uploaded };
}

export const keyPath = (keyId, home = homedir()) => join(home, ".appstoreconnect", "private_keys", `AuthKey_${keyId}.p8`);

// xcodebuild and altool messages that mean Apple refused to sign or provision with this key.
const SIGNING_REFUSED = [/cloud signing/i, /no signing certificate/i, /no profiles for/i, /requires a provisioning profile/i, /doesn'?t include signing certificate/i, /provisioning profile .* doesn'?t/i, /not permitted to .*certificate/i, /no account for team/i, /code ?sign(ing)? error/i, /errSecInternalComponent/i];
const UPLOAD_REFUSED = [/ERROR ITMS-\d+/, /Failed to upload/i, /UPLOAD FAILED/i];

/** Classify a failed archive.sh run from its output: signing refused, upload refused, or other. */
export function classifyBuildFailure(lines) {
  const text = lines.join("\n");
  if (SIGNING_REFUSED.some((p) => p.test(text)))
    return new AppleRefusal("signing-refused", "Apple refused to sign or provision with this key. Cloud signing with an App Manager key may not be allowed (Apple ties cloud-managed distribution certificates to Admin or a signing permission). Build on the owner's Mac with apps/apple/scripts/archive.sh instead; see docs/release/01-apple-app-store.md.");
  if (UPLOAD_REFUSED.some((p) => p.test(text))) return new AppleRefusal("upload-refused", "App Store Connect refused the upload (see the ITMS error above). Nothing was submitted.");
  return new AppleRefusal("build-failed", "The archive or export failed (see the output above). Nothing was uploaded for this platform.");
}

export const ARCHIVE_SCRIPT = join(ROOT, "apps/apple/scripts/archive.sh");
// archive.sh with STILL_KEY_HANDSHAKE=1 prints this, then waits for one line on stdin before xcodebuild.
export const KEY_REQUEST = "==> Ready for the App Store Connect key";

/**
 * Run archive.sh (or `script`), feeding each output line to onLine. When it asks for the key
 * (KEY_REQUEST on stdout), provideKey() writes it and the script is told to go on; if that fails, the
 * script is stopped and the promise rejects. Resolves with the exit code.
 */
export function runArchiveScript({ env, onLine, provideKey, script = ARCHIVE_SCRIPT }) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn("bash", [script], { cwd: ROOT, env, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.on("error", () => {});
    let keyError = null;
    let keyGiven = false;
    const lines = (stream, isStdout) => {
      let buffered = "";
      const handle = (line) => {
        onLine(line);
        if (!isStdout || keyGiven || line.trim() !== KEY_REQUEST) return;
        keyGiven = true;
        try {
          provideKey();
          child.stdin.end("go\n");
        } catch (error) {
          keyError = error;
          child.kill("SIGTERM");
        }
      };
      stream.on("data", (chunk) => {
        buffered += chunk.toString("utf8");
        const parts = buffered.split("\n");
        buffered = parts.pop();
        for (const line of parts) handle(line);
      });
      stream.on("end", () => {
        if (buffered) handle(buffered);
        buffered = "";
      });
    };
    lines(child.stdout, true);
    lines(child.stderr, false);
    child.on("close", (code) => (keyError ? rejectRun(keyError) : resolveRun(code ?? 1)));
    child.on("error", () => resolveRun(1));
  });
}

const childEnvFrom = (env) => {
  const childEnv = { ...env };
  for (const name of ["ASC_PRIVATE_KEY", "GH_TOKEN", "ACCESS_PROOF_SERVER_DIGESTS_JSON"]) delete childEnv[name];
  return childEnv;
};

/**
 * Build both web bundles once, with archive.sh's checks (STILL_WEB_BUNDLES=only), before the key is
 * anywhere on the machine. Refuses if the key is in its environment or already on disk. build-upload
 * then archives with STILL_WEB_BUNDLES=prebuilt and writes the key only when archive.sh asks for it.
 */
export async function runWebBundles({ inputs, env, dir, log, runArchive = runArchiveScript, home = homedir() }) {
  const check = readJson(join(dir, "build-check.json"));
  if (!check || !Array.isArray(check.pending)) throw new AppleRefusal("build-check-missing", "Run build-check first");
  const pending = check.pending.filter((p) => inputs.platforms.includes(p));
  if (!pending.length) {
    writeJson(dir, "web-bundles.json", { built: false });
    log("Nothing to upload, so no web bundles are built");
    return { built: false };
  }
  if (env.ASC_PRIVATE_KEY) throw new AppleRefusal("key-present", "The web bundles are built without the App Store Connect key; remove ASC_PRIVATE_KEY from this step");
  if (env.ASC_KEY_ID && existsSync(keyPath(env.ASC_KEY_ID, home))) throw new AppleRefusal("key-present", "An App Store Connect key file is already on disk; refusing to run web builds next to it");
  const digestsPath = join(dir, "server-digests.json");
  const childEnv = childEnvFrom(env);
  for (const name of ["ASC_KEY_ID", "ASC_ISSUER_ID", "ASC_KEY_PATH", "STILL_KEY_HANDSHAKE"]) delete childEnv[name];
  Object.assign(childEnv, { STILL_WEB_BUNDLES: "only", DEVELOPMENT_TEAM: APP.team, ...(env.ACCESS_PROOF_SERVER_DIGESTS_JSON ? { ACCESS_SERVER_DIGESTS_FILE: digestsPath } : {}) });
  const secrets = [env.VITE_REVIEW_SIGNIN_EMAIL];
  try {
    mkdirSync(dir, { recursive: true });
    if (env.ACCESS_PROOF_SERVER_DIGESTS_JSON) writeFileSync(digestsPath, env.ACCESS_PROOF_SERVER_DIGESTS_JSON);
    const code = await runArchive({
      env: childEnv,
      onLine: (line) => log(redact(line, secrets).slice(0, 1000)),
      provideKey: () => {
        throw new AppleRefusal("key-requested", "archive.sh asked for the key while only building the web bundles");
      },
    });
    if (code !== 0) throw new AppleRefusal("web-build-failed", "The web bundles did not build or did not pass archive.sh's checks (see the output above). Nothing was archived or uploaded.");
  } finally {
    rmSync(digestsPath, { force: true });
  }
  writeJson(dir, "web-bundles.json", { built: true });
  log("Web bundles built and checked, with no App Store Connect key on this machine");
  return { built: true };
}

/**
 * Experimental: archive, export and upload each pending platform with apps/apple/scripts/archive.sh,
 * using the App Store Connect key for automatic (cloud) signing. The web bundles are already built
 * (web-bundles). For each platform the key is written to the one place altool reads it, readable only
 * by this user, when archive.sh asks for it just before xcodebuild, and removed as soon as that
 * platform's archive.sh ends (and again when this command ends, and in an always-run step).
 * In `abilities` mode it signs and exports each app and uploads nothing.
 */
export async function runBuildUpload({ inputs, env, dir, log, runArchive = runArchiveScript, home = homedir() }) {
  const check = readJson(join(dir, "build-check.json"));
  if (!check || !Array.isArray(check.pending)) throw new AppleRefusal("build-check-missing", "Run build-check first");
  const pending = check.pending.filter((p) => inputs.platforms.includes(p));
  const upload = inputs.mode === "build-upload";
  const record = { platforms: [] };
  if (!pending.length) {
    writeJson(dir, "build-upload.json", record);
    log("Nothing to upload");
    return record;
  }
  if (readJson(join(dir, "web-bundles.json"))?.built !== true) throw new AppleRefusal("web-bundles-missing", "Run web-bundles first: the web bundles are built before the key is written");
  checkKeyValues({ issuerId: env.ASC_ISSUER_ID, keyId: env.ASC_KEY_ID, privateKey: env.ASC_PRIVATE_KEY });
  const path = keyPath(env.ASC_KEY_ID, home);
  const digestsPath = join(dir, "server-digests.json");
  const pem = String(env.ASC_PRIVATE_KEY).includes("\n") ? String(env.ASC_PRIVATE_KEY).trim() : String(env.ASC_PRIVATE_KEY).trim().replace(/\\n/g, "\n");
  readPrivateKey(pem);
  const writeKey = () => {
    mkdirSync(join(home, ".appstoreconnect", "private_keys"), { recursive: true, mode: 0o700 });
    writeFileSync(path, pem + "\n", { mode: 0o600 });
    chmodSync(path, 0o600);
  };
  try {
    if (env.ACCESS_PROOF_SERVER_DIGESTS_JSON) writeFileSync(digestsPath, env.ACCESS_PROOF_SERVER_DIGESTS_JSON);
    for (const platform of pending) {
      const entry = { platform, artifact: null, sha256: null, uploaded: false, outcome: null };
      record.platforms.push(entry);
      rmSync(path, { force: true });
      const childEnv = childEnvFrom(env);
      delete childEnv.UPLOAD;
      Object.assign(childEnv, {
        ASC_KEY_PATH: path,
        ...(upload ? { UPLOAD: "1" } : {}),
        STILL_ARCHIVE_PLATFORM: platform === PLATFORMS.ios ? "ios" : "macos",
        STILL_BUILD_DIR: join(dir, `build-${platform}`),
        STILL_WEB_BUNDLES: "prebuilt",
        STILL_KEY_HANDSHAKE: "1",
        DEVELOPMENT_TEAM: APP.team,
        ...(env.ACCESS_PROOF_SERVER_DIGESTS_JSON ? { ACCESS_SERVER_DIGESTS_FILE: digestsPath } : {}),
      });
      const tail = [];
      const secrets = [env.ASC_PRIVATE_KEY, env.VITE_REVIEW_SIGNIN_EMAIL];
      let code;
      try {
        code = await runArchive({
          env: childEnv,
          provideKey: writeKey,
          onLine: (line) => {
            const clean = redact(line, secrets);
            tail.push(clean);
            if (tail.length > 400) tail.shift();
            log(clean.slice(0, 1000));
            const exported = /^==> Exported: (.+\.(ipa|pkg))$/.exec(line.trim());
            if (exported) entry.artifact = exported[1];
          },
        });
      } finally {
        // This platform's upload has ended: the key leaves the disk before anything else runs.
        rmSync(path, { force: true });
      }
      if (code !== 0) {
        const failure = classifyBuildFailure(tail);
        entry.outcome = failure.code;
        writeJson(dir, "build-upload.json", record);
        throw failure;
      }
      if (!entry.artifact || !existsSync(entry.artifact)) throw new AppleRefusal("artifact-missing", `${platform}: archive.sh finished but no exported package was found`);
      entry.sha256 = createHash("sha256").update(readFileSync(entry.artifact)).digest("hex");
      entry.artifact = entry.artifact.split("/").pop();
      entry.uploaded = upload;
      entry.outcome = upload ? "uploaded" : "signed";
      writeJson(dir, "build-upload.json", record);
      if (!upload) log(`${platform} ${inputs.version} (${inputs.build}) signed and exported; not uploaded.`);
      else log(`${platform} ${inputs.version} (${inputs.build}) uploaded: ${entry.artifact} ${entry.sha256}. Apple processes it next; run status to see it become VALID.`);
    }
  } finally {
    rmSync(path, { force: true });
    rmSync(digestsPath, { force: true });
  }
  return record;
}

/** A closing record with an allowlist of fields: identifiers, states and outcomes only. */
export function buildReceipt({ inputs, dir, outcome }) {
  const submit = readJson(join(dir, "submit.json"));
  const status = readJson(join(dir, "status.json"));
  const iapPlan = readJson(join(dir, "iap-plan.json"));
  const buildCheck = readJson(join(dir, "build-check.json"));
  const upload = readJson(join(dir, "build-upload.json"));
  const abilities = readJson(join(dir, "abilities.json"));
  return {
    mode: inputs?.mode ?? null,
    version: inputs?.version || null,
    build: inputs?.build || null,
    platforms: inputs?.platforms ?? null,
    macRelease: inputs?.mode === "submit" ? inputs.macRelease : null,
    status: status && {
      platforms: Object.fromEntries(Object.entries(status.platforms ?? {}).map(([p, v]) => [p, { versions: v.versions?.map((x) => ({ versionString: x.versionString, state: x.state, buildNumber: x.buildNumber })), latestBuild: v.builds?.[0] ? { versionString: v.builds[0].versionString, buildNumber: v.builds[0].buildNumber, processingState: v.builds[0].processingState } : null }])),
      iaps: status.iaps?.map((i) => ({ productId: i.productId, state: i.state, familySharable: i.familySharable })),
      groupIds: status.groups?.map(g => g.id),
      subscriptions: status.subscriptions,
      openSubmissions: status.openSubmissions?.map((s) => ({ id: s.id, platform: s.platform, state: s.state, review: s.review })),
    },
    iapPlan: iapPlan && {
      digest: iapPlan.digest, creates: iapPlan.creates, groupIds: iapPlan.groups?.map(g => g.id),
      subscriptions: iapPlan.subscriptions, iaps: iapPlan.iaps?.map(i => ({ productId: i.productId, state: i.state })),
      allowed: iapPlan.check ? iapPlan.check.ok : null,
    },
    submit: submit && {
      iapState: submit.iapState,
      iapStateAfter: submit.iapStateAfter ?? null,
      platforms: submit.platforms?.map((p) => ({ platform: p.platform, action: p.action, buildNumber: p.buildNumber, versionId: p.versionId, submissionId: p.submissionId, steps: p.steps, readBack: p.readBack })),
    },
    abilities: abilities && { subscriptionGroups: abilities.subscriptionGroups, canWriteSubscriptions: abilities.canWriteSubscriptions },
    buildCheck: buildCheck && { pending: buildCheck.pending, uploaded: buildCheck.uploaded },
    buildUpload: upload && { platforms: upload.platforms?.map((p) => ({ platform: p.platform, artifact: p.artifact, sha256: p.sha256, uploaded: p.uploaded, outcome: p.outcome })) },
    outcome: outcome || "unknown",
    finishedAt: new Date().toISOString(),
  };
}

function summaryMarkdown(receipt) {
  const rows = [
    ["Mode", receipt.mode],
    ["Version", receipt.version ? `${receipt.version}${receipt.build ? ` (${receipt.build})` : ""}` : "not given"],
    ["Platforms", receipt.platforms?.join(", ")],
  ];
  for (const p of receipt.submit?.platforms ?? []) rows.push([`${p.platform} submission`, p.readBack ? `${p.readBack.versionState}, build ${p.readBack.buildNumber}, review ${p.readBack.submissionState ?? "none"}` : `stopped after: ${p.steps.join(", ") || "nothing"}`]);
  if (receipt.submit) rows.push(["Still Pro purchase", `${receipt.submit.iapState ?? "unread"}${receipt.submit.iapStateAfter ? ` then ${receipt.submit.iapStateAfter}` : ""}`]);
  for (const p of receipt.buildUpload?.platforms ?? []) rows.push([`${p.platform} build`, `${p.outcome}${p.sha256 ? `, ${p.artifact} ${p.sha256}` : ""}`]);
  if (receipt.abilities) rows.push(["Key may manage subscriptions", receipt.abilities.canWriteSubscriptions ? "yes" : "no. Owner: store an App Store Connect key with the App Manager role in the apple-release environment (ASC_KEY_ID, ASC_PRIVATE_KEY)"]);
  if (receipt.iapPlan) rows.push(["Plan check", receipt.iapPlan.allowed === null ? "no plan given" : receipt.iapPlan.allowed ? "allowed" : "refused"]);
  if (receipt.iapPlan?.digest) rows.push([receipt.mode === "iap" ? "Created" : "Create", receipt.iapPlan.creates.join(", ") || "nothing"], ["Plan SHA-256", receipt.iapPlan.digest]);
  rows.push(["Job outcome", receipt.outcome]);
  return `## Apple App Store release\n\n| | |\n|---|---|\n${rows.map(([k, v]) => `| ${k} | ${String(v ?? "").replace(/\|/g, "/").replace(/\n/g, " ")} |`).join("\n")}\n`;
}

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

const COMMANDS = Object.freeze({
  "check-inputs": { dir: false, modes: MODES },
  protection: { dir: false, modes: MODES },
  sales: { dir: false, modes: ["submit", "build-upload", "abilities"] },
  status: { dir: true, modes: ["status"] },
  abilities: { dir: true, modes: ["abilities"] },
  "iap-plan": { dir: true, modes: ["iap-plan"] },
  iap: { dir: true, modes: ["iap"] },
  submit: { dir: true, modes: ["submit"] },
  "build-check": { dir: true, modes: ["build-upload", "abilities"] },
  "web-bundles": { dir: true, modes: ["build-upload", "abilities"] },
  "build-upload": { dir: true, modes: ["build-upload", "abilities"] },
  cleanup: { dir: false, modes: MODES },
  receipt: { dir: true, modes: MODES },
});

/**
 * Run one command. `deps` lets tests supply env, fetch, version.json values, a fake archive runner
 * and output sinks. Returns the exit code; never throws.
 */
export async function main(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const out = deps.stdout ?? ((s) => process.stdout.write(s));
  const err = deps.stderr ?? ((s) => process.stderr.write(s));
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const secrets = [env.ASC_PRIVATE_KEY, env.GH_TOKEN, env.VITE_REVIEW_SIGNIN_EMAIL];
  const say = (line) => out(redact(line, secrets) + "\n");
  const [command, ...rest] = argv;
  try {
    const spec = COMMANDS[command];
    if (!spec) throw new AppleRefusal("usage", `usage: apple-release.mjs <${Object.keys(COMMANDS).join("|")}> [--dir <work>]`);
    const dirArg = argValue(rest, "--dir");
    if (!(rest.length === 0 || (rest.length === 2 && rest[0] === "--dir" && dirArg && !dirArg.startsWith("--")))) throw new AppleRefusal("usage", "Only --dir <work> is accepted");
    if (spec.dir && !dirArg) throw new AppleRefusal("usage", "--dir is required");
    const dir = dirArg && resolve(dirArg);

    if (command === "cleanup") {
      if (env.ASC_KEY_ID && /^[A-Z0-9]{10}$/.test(env.ASC_KEY_ID)) rmSync(keyPath(env.ASC_KEY_ID, deps.home), { force: true });
      say("Key file removed (if it existed).");
      return 0;
    }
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
      for (const secret of secrets) if (typeof secret === "string" && secret.length >= 4 && (text.includes(secret) || markdown.includes(secret))) throw new AppleRefusal("receipt-leak", "The receipt would contain a secret value; not written");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "receipt.json"), text);
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, markdown);
      say(`Receipt written: ${receipt.outcome}`);
      return 0;
    }

    const inputs = checkInputs(env);
    checkRunContext(env);
    if (!spec.modes.includes(inputs.mode)) throw new AppleRefusal("mode", `${command} is not part of mode ${inputs.mode}`);
    if (command === "check-inputs") {
      say(`Inputs accepted: ${inputs.mode}${inputs.version ? ` ${inputs.version}` : ""}${inputs.build ? ` (${inputs.build})` : ""} for ${inputs.platforms.join(", ")}`);
      return 0;
    }
    if (command === "protection") {
      const issues = await readProtection({ fetchImpl, env });
      if (issues.length) throw new AppleRefusal("protection", `Release safeguards are not in place: ${issues.join(", ")}`);
      say("Release safeguards verified: no admin bypass, deployments only from a branch policy that lists main alone, any required reviewer is the owner alone.");
      return 0;
    }
    const versions = deps.versions ?? readVersions();
    if (command === "sales") {
      say(`Sales check: ${await assertSales({ inputs, versions, fetchImpl })}.`);
      return 0;
    }

    if (command === "web-bundles") {
      await runWebBundles({ inputs, env, dir, log: say, ...(deps.runArchive ? { runArchive: deps.runArchive } : {}), ...(deps.home ? { home: deps.home } : {}) });
      return 0;
    }

    const now = deps.now ?? Date.now;
    checkKeyValues({ issuerId: env.ASC_ISSUER_ID, keyId: env.ASC_KEY_ID, privateKey: env.ASC_PRIVATE_KEY });
    const tokenFor = () => makeToken({ issuerId: env.ASC_ISSUER_ID, keyId: env.ASC_KEY_ID, privateKey: env.ASC_PRIVATE_KEY, now: now() });
    if (command === "status") {
      await runStatus({ client: createAscClient({ fetchImpl, tokenFor, readOnly: true }), dir, log: say });
      return 0;
    }
    if (command === "abilities") {
      await runAbilities({ client: createAscClient({ fetchImpl, tokenFor, readOnly: false }), dir, log: say });
      return 0;
    }
    if (command === "iap-plan") {
      await runIapPlan({ client: createAscClient({ fetchImpl, tokenFor, readOnly: true }), inputs, dir, env, log: say, ...(deps.registry ? { registry: deps.registry } : {}) });
      return 0;
    }
    if (command === "iap") {
      const client = createAscClient({ fetchImpl, tokenFor, readOnly: false, catalogOnly: true });
      await readApp(client);
      const registry = resolveRegistry(deps.registry ?? loadRegistry(), env);
      const after = await applyAppleCatalog(client, await readAppleCatalog(client), registry, env.GITHUB_SHA, inputs.digest, say);
      writeJson(dir, "iap-plan.json", after);
      return 0;
    }
    if (command === "build-check") {
      await assertSales({ inputs, versions, fetchImpl });
      await runBuildCheck({ client: createAscClient({ fetchImpl, tokenFor, readOnly: true }), inputs, versions, dir, log: say });
      return 0;
    }
    if (command === "build-upload") {
      await runBuildUpload({ inputs, env, dir, log: say, ...(deps.runArchive ? { runArchive: deps.runArchive } : {}), ...(deps.home ? { home: deps.home } : {}) });
      return 0;
    }
    // submit: the sales check again, immediately before the first App Store Connect call.
    await assertSales({ inputs, versions, fetchImpl });
    await runSubmit({ client: createAscClient({ fetchImpl, tokenFor, readOnly: false }), inputs, dir, log: say });
    say(`Submitted ${inputs.version} (${inputs.build}) for review on ${inputs.platforms.join(", ")}.`);
    return 0;
  } catch (error) {
    const code = error instanceof AppleRefusal ? error.code : "unexpected";
    err(redact(`STOP (${code}): ${error?.message ?? error}`, secrets).slice(0, 1200) + "\n");
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
