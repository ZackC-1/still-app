// App Store Connect API pieces for the Apple release workflow (.github/workflows/release-apple.yml):
// the signed token, a small client that refuses any write it does not know, and pure functions that
// read Apple's answers. scripts/release/apple-release.mjs drives them. Node built-ins only.
//
// Every endpoint and field used here is taken from Apple's App Store Connect API reference
// (https://developer.apple.com/documentation/appstoreconnectapi); docs/release/01-apple-app-store.md
// lists each one with its page. The App Manager key arrives in ASC_PRIVATE_KEY and is never printed.

import { createPrivateKey, sign } from "node:crypto";

export const API_ORIGIN = "https://api.appstoreconnect.apple.com";
export const APP = Object.freeze({
  id: "6784061138",
  bundleId: "com.chartash.still",
  team: "UM9HVDH3P3",
  iapProductId: "still_pro_v3",
  // Bought by 1.x and 2.x customers. Nothing here ever writes to it; status only reads it.
  historicalIapProductId: "still_sync",
});
export const PLATFORMS = Object.freeze({ ios: "IOS", macos: "MAC_OS" });
export const SALES_SURFACE = Object.freeze({ IOS: "apple_mobile_host", MAC_OS: "apple_macos_host" });

// Generating Tokens for API Requests: App Store Connect rejects most tokens that live longer than 20 minutes.
export const MAX_TOKEN_SECONDS = 1200;
export const TOKEN_SECONDS = 900;
export const AUDIENCE = "appstoreconnect-v1";

// Version states (AppVersionState). A version in an editable state can take a new build and notes.
export const EDITABLE_STATES = Object.freeze(["PREPARE_FOR_SUBMISSION", "DEVELOPER_REJECTED", "REJECTED", "METADATA_REJECTED", "INVALID_BINARY"]);
// Already handed to Apple: a rerun with the same build reports it, a different build refuses.
export const SUBMITTED_STATES = Object.freeze(["WAITING_FOR_REVIEW", "IN_REVIEW", "READY_FOR_REVIEW", "WAITING_FOR_EXPORT_COMPLIANCE"]);
export const APPROVED_STATES = Object.freeze(["PENDING_DEVELOPER_RELEASE", "PENDING_APPLE_RELEASE", "ACCEPTED", "PROCESSING_FOR_DISTRIBUTION", "READY_FOR_DISTRIBUTION"]);
// ReviewSubmission.Attributes.state values that mean the submission is still open.
export const OPEN_SUBMISSION_STATES = Object.freeze(["READY_FOR_REVIEW", "WAITING_FOR_REVIEW", "IN_REVIEW", "UNRESOLVED_ISSUES", "CANCELING", "COMPLETING"]);
export const WHATS_NEW_MAX = 4000;

export class AppleRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.name = "AppleRefusal";
    this.code = code;
  }
}

/** Remove the given secret values, any JWT and any bearer header from text before it is printed. */
export function redact(text, secrets = []) {
  let out = String(text ?? "");
  for (const secret of secrets) if (typeof secret === "string" && secret.length >= 4) out = out.split(secret).join("[redacted]");
  return out
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "[redacted-token]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted-key]");
}

const ISSUER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_ID = /^[A-Z0-9]{10}$/;

/** The .p8 contents as a key object. Accepts a secret pasted with literal "\n" sequences. Throws AppleRefusal. */
export function readPrivateKey(text) {
  let pem = String(text ?? "").trim();
  if (!pem.includes("\n") && pem.includes("\\n")) pem = pem.replace(/\\n/g, "\n");
  if (!/^-----BEGIN PRIVATE KEY-----\n[\s\S]+\n-----END PRIVATE KEY-----$/.test(pem))
    throw new AppleRefusal("key-invalid", "ASC_PRIVATE_KEY must be the full contents of the AuthKey .p8 file");
  let key;
  try {
    key = createPrivateKey({ key: pem, format: "pem" });
  } catch {
    throw new AppleRefusal("key-invalid", "ASC_PRIVATE_KEY could not be read as a private key");
  }
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1")
    throw new AppleRefusal("key-invalid", "ASC_PRIVATE_KEY must be an App Store Connect (P-256) key");
  return key;
}

/** Check the three key values without printing them. Throws AppleRefusal naming what is wrong. */
export function checkKeyValues({ issuerId, keyId, privateKey }) {
  if (!ISSUER.test(String(issuerId ?? ""))) throw new AppleRefusal("key-invalid", "ASC_ISSUER_ID is missing or is not an issuer ID (a UUID)");
  if (!KEY_ID.test(String(keyId ?? ""))) throw new AppleRefusal("key-invalid", "ASC_KEY_ID is missing or is not a 10-character key ID");
  return readPrivateKey(privateKey);
}

const b64url = (input) => Buffer.from(input).toString("base64url");

/**
 * A signed App Store Connect token: header {alg: ES256, kid, typ: JWT}, payload {iss, iat, exp, aud},
 * signed with ECDSA P-256 / SHA-256 in the raw r||s form JWS requires.
 */
export function makeToken({ issuerId, keyId, privateKey, now = Date.now(), lifetimeSeconds = TOKEN_SECONDS }) {
  const key = checkKeyValues({ issuerId, keyId, privateKey });
  if (!Number.isInteger(lifetimeSeconds) || lifetimeSeconds < 60 || lifetimeSeconds > MAX_TOKEN_SECONDS)
    throw new AppleRefusal("key-invalid", `token lifetime must be 60 to ${MAX_TOKEN_SECONDS} seconds`);
  const iat = Math.floor(now / 1000);
  const header = b64url(JSON.stringify({ alg: "ES256", kid: keyId, typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iss: issuerId, iat, exp: iat + lifetimeSeconds, aud: AUDIENCE }));
  const signature = sign("sha256", Buffer.from(`${header}.${payload}`), { key, dsaEncoding: "ieee-p1363" });
  return `${header}.${payload}.${signature.toString("base64url")}`;
}

// The only writes any job may send, as METHOD and path pattern. Nothing touches in-app purchases,
// prices, availability or a submission's cancellation.
const ID = "[A-Za-z0-9_-]+";
export const ALLOWED_WRITES = Object.freeze([
  ["POST", /^\/v1\/appStoreVersions$/],
  ["PATCH", new RegExp(`^/v1/appStoreVersions/${ID}$`)],
  ["PATCH", new RegExp(`^/v1/appStoreVersions/${ID}/relationships/build$`)],
  ["PATCH", new RegExp(`^/v1/appStoreVersionLocalizations/${ID}$`)],
  ["POST", /^\/v1\/appStoreVersionPhasedReleases$/],
  ["POST", /^\/v1\/reviewSubmissions$/],
  ["POST", /^\/v1\/reviewSubmissionItems$/],
  ["PATCH", new RegExp(`^/v1/reviewSubmissions/${ID}$`)],
]);

/** Refuse a write outside ALLOWED_WRITES, or one that would cancel a submission or change a price. */
export function checkWrite(method, path, body) {
  if (!ALLOWED_WRITES.some(([m, pattern]) => m === method && pattern.test(path))) throw new AppleRefusal("write-not-allowed", `${method} ${path} is not a write this job may send`);
  // Field names and resource types only: release notes may say "price" in plain text.
  const names = [];
  const walk = (value) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object")
      for (const [k, v] of Object.entries(value)) {
        names.push(k);
        if (k === "type" && typeof v === "string") names.push(v);
        walk(v);
      }
  };
  walk(body ?? {});
  if (names.some((n) => /inAppPurchase|price|availabilit|^canceled$/i.test(n))) throw new AppleRefusal("write-not-allowed", `${method} ${path} would touch purchases, prices, availability or cancel a submission`);
  if (/^\/v1\/reviewSubmissions\/[^/]+$/.test(path)) {
    const attributes = body?.data?.attributes ?? {};
    if (Object.keys(attributes).join(",") !== "submitted" || attributes.submitted !== true) throw new AppleRefusal("write-not-allowed", "A review submission may only be changed to submitted: true");
  }
}

function queryString(query) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== "") params.set(k, Array.isArray(v) ? v.join(",") : String(v));
  const text = params.toString();
  return text ? `?${text}` : "";
}

async function errorSummary(response) {
  try {
    const body = await response.json();
    const first = body?.errors?.[0];
    if (first) return `${first.code ?? ""} ${first.title ?? ""}${first.detail ? `: ${first.detail}` : ""}`.trim().slice(0, 300);
  } catch {
    // fall through
  }
  return "no error detail";
}

/**
 * A client for the App Store Connect API. `tokenFor()` returns a fresh token for each request.
 * readOnly refuses every write. GETs follow `links.next` (same origin only, at most 20 pages).
 * Nothing is retried: a failed write stops the job and a rerun reads the state again first.
 */
export function createAscClient({ fetchImpl, tokenFor, readOnly = true, origin = API_ORIGIN, timeoutMs = 30_000 }) {
  if (typeof fetchImpl !== "function") throw new AppleRefusal("internal", "no fetch implementation");
  const request = async (method, pathOrUrl, body) => {
    const url = pathOrUrl.startsWith("https://") ? pathOrUrl : `${origin}${pathOrUrl}`;
    const parsed = new URL(url);
    if (parsed.origin !== origin) throw new AppleRefusal("asc-origin", "App Store Connect pointed to another address; refusing to follow it");
    if (method !== "GET") {
      if (readOnly) throw new AppleRefusal("read-only", `${method} ${parsed.pathname} refused: this mode only reads`);
      checkWrite(method, parsed.pathname, body);
    }
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        headers: { Authorization: `Bearer ${tokenFor()}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      if (error instanceof AppleRefusal) throw error;
      throw new AppleRefusal("asc-unavailable", `${method} ${parsed.pathname} could not reach App Store Connect`);
    }
    if (response.status === 401) throw new AppleRefusal("asc-unauthorized", "App Store Connect refused the key (401). Check ASC_ISSUER_ID, ASC_KEY_ID and ASC_PRIVATE_KEY, and that the key is active.");
    if (response.status === 403) throw new AppleRefusal("asc-forbidden", `${method} ${parsed.pathname}: the key's role does not allow this (403): ${await errorSummary(response)}`);
    if (!response.ok) throw new AppleRefusal("asc-error", `${method} ${parsed.pathname} answered ${response.status}: ${await errorSummary(response)}`);
    if (response.status === 204) return null;
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  };
  return {
    readOnly,
    async get(path, query) {
      return request("GET", `${path}${queryString(query)}`);
    },
    /** GET a list and every following page; returns { data, included }. */
    async list(path, query) {
      const data = [];
      const included = [];
      let next = `${path}${queryString(query)}`;
      for (let page = 0; next; page += 1) {
        if (page >= 20) throw new AppleRefusal("asc-paging", `${path} has more pages than this job reads`);
        const body = await request("GET", next);
        data.push(...(body?.data ?? []));
        included.push(...(body?.included ?? []));
        next = body?.links?.next ?? null;
      }
      return { data, included };
    },
    post: (path, body) => request("POST", path, body),
    patch: (path, body) => request("PATCH", path, body),
  };
}

// ── Reading Apple's answers (pure) ──────────────────────────────────────────────────────────────

const findIncluded = (included, type, id) => (included ?? []).find((r) => r?.type === type && r?.id === id) ?? null;
const relId = (resource, name) => resource?.relationships?.[name]?.data?.id ?? null;

/** A version's state: appVersionState, or the deprecated appStoreState when only that is given. */
export const versionState = (version) => version?.attributes?.appVersionState ?? version?.attributes?.appStoreState ?? null;

/** One app store version with its attached build number (from `include=build`). */
export function summarizeVersion(version, included = []) {
  const buildId = relId(version, "build");
  const build = buildId ? findIncluded(included, "builds", buildId) : null;
  return {
    id: version.id,
    platform: version.attributes?.platform ?? null,
    versionString: version.attributes?.versionString ?? null,
    state: versionState(version),
    releaseType: version.attributes?.releaseType ?? null,
    createdDate: version.attributes?.createdDate ?? null,
    buildId,
    buildNumber: build?.attributes?.version ?? null,
  };
}

/** One build with its marketing version (from `include=preReleaseVersion`). */
export function summarizeBuild(build, included = []) {
  const pre = findIncluded(included, "preReleaseVersions", relId(build, "preReleaseVersion"));
  return {
    id: build.id,
    buildNumber: build.attributes?.version ?? null,
    versionString: pre?.attributes?.version ?? null,
    platform: pre?.attributes?.platform ?? null,
    processingState: build.attributes?.processingState ?? null,
    expired: build.attributes?.expired ?? null,
    uploadedDate: build.attributes?.uploadedDate ?? null,
    appStoreVersionId: relId(build, "appStoreVersion"),
  };
}

export function summarizeIap(iap) {
  return { id: iap.id, productId: iap.attributes?.productId ?? null, name: iap.attributes?.name ?? null, type: iap.attributes?.inAppPurchaseType ?? null, state: iap.attributes?.state ?? null };
}

export function summarizeSubmission(submission) {
  return {
    id: submission.id,
    platform: submission.attributes?.platform ?? null,
    state: submission.attributes?.state ?? null,
    submittedDate: submission.attributes?.submittedDate ?? null,
    versionForReviewId: relId(submission, "appStoreVersionForReview"),
  };
}

/**
 * A review submission item id has been observed to be base64 of "<submissionId>|<typeCode>|<entityId>",
 * with type code 6 for an app store version and 17 for an in-app purchase (docs/solutions/integration-issues/
 * asc-submission-silently-omits-first-iap.md). Apple does not document it, so a failure to decode is "unknown".
 */
export function decodeSubmissionItemId(id) {
  try {
    const parts = Buffer.from(String(id), "base64").toString("utf8").split("|");
    if (parts.length !== 3 || !/^\d+$/.test(parts[1])) return null;
    return { submissionId: parts[0], typeCode: Number(parts[1]), entityId: parts[2] };
  } catch {
    return null;
  }
}

/** Exactly one in-app purchase with this product id, or a refusal. */
export function pickIap(iaps, productId) {
  const matches = iaps.filter((iap) => iap.attributes?.productId === productId);
  if (matches.length !== 1) throw new AppleRefusal("iap-ambiguous", `Expected exactly one in-app purchase ${productId}, found ${matches.length}`);
  return summarizeIap(matches[0]);
}

/** The build to attach: exactly one, processed (VALID), not expired, with the right version and platform. */
export function pickBuild({ builds, included, versionString, buildNumber, platform }) {
  const summaries = builds.map((b) => summarizeBuild(b, included)).filter((b) => b.buildNumber === buildNumber && b.versionString === versionString && b.platform === platform);
  if (summaries.length === 0) throw new AppleRefusal("build-missing", `No ${platform} build ${buildNumber} for version ${versionString} is in App Store Connect. Upload it first (build-upload, or archive.sh on the owner's Mac).`);
  if (summaries.length > 1) throw new AppleRefusal("build-ambiguous", `${summaries.length} ${platform} builds answer to ${versionString} (${buildNumber}); refusing to choose`);
  const [build] = summaries;
  if (build.processingState !== "VALID") throw new AppleRefusal("build-not-processed", `${platform} build ${buildNumber} is ${build.processingState ?? "in an unknown state"}, not VALID. Wait for processing, then run again.`);
  if (build.expired !== false) throw new AppleRefusal("build-expired", `${platform} build ${buildNumber} has expired (or its expiry is unknown); upload a new build`);
  return build;
}

/**
 * Decide what to do with the versions of one platform, before any write:
 *   { action: "create" }                         no version with this string, and nothing else open
 *   { action: "update", version }                an editable version with this string
 *   { action: "done", version, note }            already submitted or approved with this build
 * Throws AppleRefusal on anything ambiguous.
 */
export function decideVersion({ versions, versionString, buildId, platform }) {
  const same = versions.filter((v) => v.versionString === versionString);
  if (same.length > 1) throw new AppleRefusal("version-ambiguous", `${same.length} ${platform} versions are named ${versionString}`);
  const others = versions.filter((v) => v.versionString !== versionString && (EDITABLE_STATES.includes(v.state) || SUBMITTED_STATES.includes(v.state) || v.state === "PENDING_DEVELOPER_RELEASE" || v.state === "PENDING_APPLE_RELEASE"));
  if (same.length === 1) {
    const [version] = same;
    if (EDITABLE_STATES.includes(version.state)) {
      if (others.length) throw new AppleRefusal("other-version-open", `${platform} ${others[0].versionString} is also open (${others[0].state}); resolve it in App Store Connect first`);
      return { action: "update", version };
    }
    if (SUBMITTED_STATES.includes(version.state) || APPROVED_STATES.includes(version.state)) {
      if (version.buildId !== buildId) throw new AppleRefusal("version-has-other-build", `${platform} ${versionString} is ${version.state} with build ${version.buildNumber ?? "unknown"}, not the requested build. Nothing was changed.`);
      return { action: "done", version, note: `${platform} ${versionString} is already ${version.state} with this build` };
    }
    throw new AppleRefusal("version-state", `${platform} ${versionString} is ${version.state}; this job does not change a version in that state`);
  }
  if (others.length) throw new AppleRefusal("other-version-open", `${platform} ${others[0].versionString} is open (${others[0].state}); App Store Connect allows one open version per platform`);
  return { action: "create" };
}

/**
 * Decide which review submission to use for one platform:
 *   { action: "create" } | { action: "reuse", submission, hasVersion }
 * Only an unsubmitted draft (READY_FOR_REVIEW, no submittedDate) that is empty, or holds exactly this
 * version and nothing else, is reused. Any other open submission refuses: it may hold the in-app
 * purchase or another item (the July 2026 split submission).
 */
export function decideSubmission({ submissions, itemsBySubmission, versionId, platform }) {
  const open = submissions.filter((s) => s.platform === platform && OPEN_SUBMISSION_STATES.includes(s.state));
  if (!open.length) return { action: "create" };
  if (open.length > 1) throw new AppleRefusal("submission-ambiguous", `${open.length} ${platform} review submissions are open; resolve them in App Store Connect first`);
  const [submission] = open;
  if (submission.state !== "READY_FOR_REVIEW" || submission.submittedDate)
    throw new AppleRefusal("submission-open", `A ${platform} review submission is already ${submission.state}; nothing was changed`);
  const items = itemsBySubmission[submission.id] ?? [];
  const decoded = items.map((item) => decodeSubmissionItemId(item.id));
  const isOurs = (d) => d?.typeCode === 6 && d.entityId === versionId;
  if (items.length === 0 && !submission.versionForReviewId) return { action: "reuse", submission, hasVersion: false };
  if (items.length === 1 && (submission.versionForReviewId === versionId || isOurs(decoded[0])) && (decoded[0] === null || isOurs(decoded[0])))
    return { action: "reuse", submission, hasVersion: true };
  throw new AppleRefusal("draft-submission-has-other-items", `An unsubmitted ${platform} review submission holds ${items.length} other item(s), possibly the in-app purchase. Open it in App Store Connect and decide; nothing was changed.`);
}

/** The release attributes per platform: iOS releases in phases after approval; Mac as asked. */
export function releasePlan(platform, macRelease) {
  if (platform === "IOS") return { releaseType: "AFTER_APPROVAL", phased: true };
  return { releaseType: macRelease === "automatic" ? "AFTER_APPROVAL" : "MANUAL", phased: false };
}
