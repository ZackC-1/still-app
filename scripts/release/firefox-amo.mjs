// The small part of the addons.mozilla.org (AMO) API v5 that Still's Firefox release workflow needs:
// read the add-on and its listed versions, upload a package, create a listed version from it with
// the complete source attached, set its release notes, and read the version back. Nothing else.
//
// API reference: https://mozilla.github.io/addons-server/topics/api/addons.html (uploads, versions)
// and https://mozilla.github.io/addons-server/topics/api/auth.html (JWT sign-in).
//
// Deliberately absent: deleting or disabling a version, editing the listing, and anything on the
// unlisted channel. Those stay in the AMO Developer Hub.
//
// Rules this module keeps:
//   - Node built-ins only. It runs in the one job that holds the AMO API secret, so no npm package is
//     ever loaded next to it.
//   - The API address and the add-on are constants. There is no flag or variable that can point the
//     credentials anywhere else; tests replace `fetch` instead.
//   - Every request carries its own JWT, signed with HMAC-SHA256, valid for at most four minutes
//     (AMO allows five), with a random one-time `jti`.
//   - Reads may be retried a few times. Upload, version creation and the notes edit are never
//     retried automatically: if an answer is lost, the next run's status check finds out.
//   - Every message that may reach a log goes through redactAmo(), so neither the API key, the
//     secret nor a signed token is ever printed.

import { createHmac, randomBytes } from "node:crypto";
import { crc32, inflateRawSync } from "node:zlib";
import { StoreRefusal } from "./chrome-store.mjs";

export const AMO_ORIGIN = "https://addons.mozilla.org";
export const ADDON_SLUG = "still-free-yourself";
export const ADDON_GUID = "still@chartash.com";
export const JWT_LIFETIME_SECONDS = 240;
// What AMO reviewers read with every version this workflow creates. No account details: reviewer
// access, when needed, is supplied privately by the owner.
export const APPROVAL_NOTES =
  "The complete source of this version is attached. AMO-BUILD-INSTRUCTIONS.md at the root of the source archive lists the toolchain, the public build values and the commands that rebuild the submitted package. Every feature works without an account.";

const ISSUER = /^user:\d{1,12}:\d{1,12}$/;
const FILE_STATES = new Set(["public", "unreviewed", "disabled"]);
const FIREFOX_VERSION = /^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){0,3}$/;

/**
 * Remove anything secret-looking from text before it is printed: the given values (API key and
 * secret), any signed token (three base64url parts starting with eyJ), and any JWT header.
 */
export function redactAmo(text, secrets = []) {
  let out = String(text ?? "");
  for (const secret of secrets) if (typeof secret === "string" && secret.length >= 4) out = out.split(secret).join("[redacted]");
  return out
    .replace(/eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted-token]")
    .replace(/\bJWT\s+[A-Za-z0-9._-]+/g, "JWT [redacted]")
    .replace(/user:\d+:\d+/g, "user:[redacted]")
    .slice(0, 600);
}

/** Firefox add-on versions as Still uses them: one to four dot-separated integers, no leading zeros. */
export function parseFirefoxVersion(text) {
  if (typeof text !== "string" || !FIREFOX_VERSION.test(text)) throw new StoreRefusal("version-invalid", `"${text}" is not a Firefox add-on version Still uses`);
  return text.split(".").map(Number);
}

/** Negative when a < b, zero when equal, positive when a > b. Missing parts count as zero. */
export function compareFirefoxVersions(a, b) {
  const [x, y] = [parseFirefoxVersion(a), parseFirefoxVersion(b)];
  for (let i = 0; i < 4; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** The AMO API key and secret must be present and well formed. Throws before any request. */
export function validateCredentials({ issuer, secret }) {
  if (typeof issuer !== "string" || !ISSUER.test(issuer)) throw new StoreRefusal("config-missing", "The AMO API key (AMO_JWT_ISSUER) is missing or malformed");
  if (typeof secret !== "string" || secret.length < 32) throw new StoreRefusal("config-missing", "The AMO API secret (AMO_JWT_SECRET) is missing or malformed");
}

const b64url = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

/** A short-lived HS256 JWT as AMO asks for it: iss = API key, random jti, iat, exp at most 4 minutes later. */
export function signJwt({ issuer, secret, now = Date.now(), jti = randomBytes(16).toString("hex") }) {
  validateCredentials({ issuer, secret });
  const iat = Math.floor(now / 1000);
  const head = b64url({ alg: "HS256", typ: "JWT" });
  const body = b64url({ iss: issuer, jti, iat, exp: iat + JWT_LIFETIME_SECONDS });
  const signature = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${signature}`;
}

// ---- reading a package without unpacking it ----

/** One file's bytes from a zip archive (stored or deflated entries), checked against its CRC. */
export function readZipEntry(bytes, wanted) {
  const buf = Buffer.from(bytes);
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65_535); i--)
    if (buf.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  if (end < 0) throw new StoreRefusal("package-unreadable", "The package is not a zip archive");
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new StoreRefusal("package-unreadable", "The package's zip directory is damaged");
    const method = buf.readUInt16LE(at + 10);
    const crc = buf.readUInt32LE(at + 16);
    const size = buf.readUInt32LE(at + 20);
    const nameLength = buf.readUInt16LE(at + 28);
    const extraLength = buf.readUInt16LE(at + 30);
    const commentLength = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    if (name !== wanted) continue;
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new StoreRefusal("package-unreadable", "The package's zip entry is damaged");
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const body = buf.subarray(start, start + size);
    const data = method === 0 ? body : method === 8 ? inflateRawSync(body) : null;
    if (!data) throw new StoreRefusal("package-unreadable", `Unsupported compression in ${wanted}`);
    if (crc32(data) >>> 0 !== crc) throw new StoreRefusal("package-unreadable", `${wanted} fails its checksum`);
    return data;
  }
  return null;
}

/** FIREFOX_ANDROID_RELEASE_DEFERRED as written in packages/ext-chromium/wxt.config.ts. Exactly once, or refuse. */
export function readAndroidDeferral(configText) {
  const matches = [...String(configText).matchAll(/export const FIREFOX_ANDROID_RELEASE_DEFERRED\s*=\s*(true|false)\s*;/g)];
  if (matches.length !== 1) throw new StoreRefusal("android-deferral-unknown", "Could not find exactly one FIREFOX_ANDROID_RELEASE_DEFERRED in packages/ext-chromium/wxt.config.ts");
  return matches[0][1] === "true";
}

/**
 * The packaged manifest must be the listed Still add-on at the requested version. While Firefox for
 * Android is deferred, it must not declare `gecko_android`, so AMO does not offer the version to
 * Firefox for Android (owner decision, 20 Oct 2026).
 */
export function checkFirefoxManifest(manifestBytes, { version, androidDeferred }) {
  if (!manifestBytes) throw new StoreRefusal("package-unreadable", "The package has no manifest.json");
  let manifest;
  try {
    manifest = JSON.parse(Buffer.from(manifestBytes).toString("utf8"));
  } catch {
    throw new StoreRefusal("package-unreadable", "The package's manifest.json is not JSON");
  }
  if (manifest.version !== version) throw new StoreRefusal("version-mismatch", `The package's manifest says ${manifest.version}, not ${version}`);
  const settings = manifest.browser_specific_settings ?? {};
  if (settings.gecko?.id !== ADDON_GUID) throw new StoreRefusal("addon-id-mismatch", `The package's add-on id is ${JSON.stringify(settings.gecko?.id)}, not ${ADDON_GUID}`);
  if (androidDeferred && "gecko_android" in settings)
    throw new StoreRefusal("android-deferred", "The package declares gecko_android while Firefox for Android is deferred (FIREFOX_ANDROID_RELEASE_DEFERRED). A store build must not list Firefox for Android.");
  return { version: manifest.version, addonId: settings.gecko.id, declaresAndroid: "gecko_android" in settings };
}

// ---- store state and decisions ----

/** One listed version from AMO, validated. Unknown states refuse. */
function versionSummary(v) {
  if (!v || typeof v !== "object" || typeof v.version !== "string") throw new StoreRefusal("store-response-unexpected", "AMO returned a version without a version number");
  const fileStatus = v.file?.status;
  if (!FILE_STATES.has(fileStatus)) throw new StoreRefusal("store-response-unexpected", `Unknown AMO file status ${JSON.stringify(fileStatus)} for ${v.version}`);
  if (v.channel !== "listed") throw new StoreRefusal("store-response-unexpected", `AMO returned a ${JSON.stringify(v.channel)} version in the listed versions`);
  parseFirefoxVersion(v.version);
  const state = v.is_disabled === true || fileStatus === "disabled" ? "disabled" : fileStatus === "public" ? "live" : "awaiting-review";
  return { id: v.id, version: v.version, state, fileStatus, isDisabled: v.is_disabled === true };
}

/** What AMO holds for `version`, and what else is listed. Never throws on store state, only on bad data. */
export function summarizeVersions({ addon, versions }, version) {
  parseFirefoxVersion(version);
  if (!addon || addon.guid !== ADDON_GUID) throw new StoreRefusal("addon-id-mismatch", `The AMO add-on ${ADDON_SLUG} is not ${ADDON_GUID}`);
  const listed = versions.map(versionSummary);
  const match = listed.find((v) => compareFirefoxVersions(v.version, version) === 0) ?? null;
  const highest = listed.reduce((best, v) => (best === null || compareFirefoxVersions(v.version, best.version) > 0 ? v : best), null);
  const pending = listed.filter((v) => v.state === "awaiting-review" && v !== match).map((v) => v.version);
  return {
    state: match ? match.state : "absent",
    versionId: match?.id ?? null,
    currentVersion: typeof addon.current_version?.version === "string" ? addon.current_version.version : null,
    addonStatus: typeof addon.status === "string" ? addon.status : null,
    highestListed: highest?.version ?? null,
    otherAwaitingReview: pending,
  };
}

/**
 * Decide whether a submission of `version` may go ahead. Returns { action, note }:
 *   proceed            AMO has no such version and the version is higher than every listed one
 *   already-live       a previous run finished; nothing is written
 *   already-submitted  a previous run created it and it awaits review; nothing is written
 * Throws StoreRefusal for every other case.
 */
export function decideSubmission(summary, version) {
  if (summary.addonStatus === "disabled" || summary.addonStatus === "deleted") throw new StoreRefusal("addon-disabled", "The add-on is disabled on AMO. Resolve it in the Developer Hub first.");
  if (summary.state === "live") return { action: "already-live", note: `Version ${version} is already live on AMO.` };
  if (summary.state === "awaiting-review") return { action: "already-submitted", note: `Version ${version} is already on AMO, awaiting review.` };
  if (summary.state === "disabled") throw new StoreRefusal("version-disabled", `Version ${version} exists on AMO but is disabled or rejected. AMO never accepts a version number twice: bump the version.`);
  if (summary.otherAwaitingReview.length)
    throw new StoreRefusal("other-version-awaiting-review", `Version ${summary.otherAwaitingReview.join(", ")} is awaiting review on AMO. Decide about it in the Developer Hub first; this workflow never disables a version.`);
  if (summary.highestListed !== null && compareFirefoxVersions(version, summary.highestListed) <= 0)
    throw new StoreRefusal("version-not-higher", `Version ${version} is not higher than the listed version ${summary.highestListed}.`);
  return { action: "proceed", note: summary.highestListed ? `AMO lists up to ${summary.highestListed}; ${version} is higher.` : `No listed version found; ${version} will be the first.` };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A client bound to one API key and the Still add-on. Throws before any request if anything is
 * missing. `fetchImpl` is required (tests pass a fake; the CLI passes the global fetch).
 */
export function createAmoClient({ fetchImpl, issuer, secret, sleep = defaultSleep, now = () => Date.now(), pollIntervalMs = 5_000, pollTimeoutMs = 600_000, readRetries = 3 }) {
  if (typeof fetchImpl !== "function") throw new StoreRefusal("config-missing", "No transport was provided");
  validateCredentials({ issuer, secret });
  const secrets = [issuer, secret];
  const addonPath = `/api/v5/addons/addon/${ADDON_SLUG}`;

  async function send(method, path, { body, json } = {}) {
    const url = path.startsWith(`${AMO_ORIGIN}/api/v5/`) ? path : `${AMO_ORIGIN}${path}`;
    if (!url.startsWith(`${AMO_ORIGIN}/api/v5/`)) throw new StoreRefusal("store-response-unexpected", "Refusing a request outside the AMO API");
    const headers = { Authorization: `JWT ${signJwt({ issuer, secret, now: now() })}`, Accept: "application/json" };
    let payload = body;
    if (json !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(json);
    }
    let response;
    try {
      response = await fetchImpl(url, { method, headers, body: payload, redirect: "error" });
    } catch (error) {
      throw new StoreRefusal("network", `AMO could not be reached (${redactAmo(error?.message, secrets)})`);
    }
    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      if (response.ok) throw new StoreRefusal("store-response-unexpected", "AMO answered with something that is not JSON");
    }
    if (!response.ok) {
      const detail = parsed && typeof parsed === "object" ? JSON.stringify(parsed) : text;
      const code = response.status === 401 || response.status === 403 ? "store-access-denied" : response.status === 429 ? "store-rate-limited" : `store-http-${response.status}`;
      const hint = code === "store-access-denied" ? " Check that the AMO API key belongs to an author of the add-on and that the runner's clock is right." : "";
      throw new StoreRefusal(code, `AMO refused the request (HTTP ${response.status}): ${redactAmo(detail, secrets)}.${hint}`);
    }
    return parsed;
  }

  async function read(path) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await send("GET", path);
      } catch (error) {
        const retryable = error.code === "network" || error.code === "store-rate-limited" || /^store-http-5\d\d$/.test(error.code ?? "");
        if (!retryable || attempt >= readRetries) throw error;
        await sleep(2 ** attempt * 2_000);
      }
    }
  }

  const client = {
    secrets,
    /** The add-on and every listed version (all pages), as AMO reports them to its author. */
    async fetchListing() {
      const addon = await read(`${addonPath}/`);
      const versions = [];
      let next = `${addonPath}/versions/?filter=all_without_unlisted&page_size=50`;
      for (let page = 0; next; page++) {
        if (page >= 40) throw new StoreRefusal("store-response-unexpected", "AMO returned too many pages of versions");
        const json = await read(next);
        if (!Array.isArray(json?.results)) throw new StoreRefusal("store-response-unexpected", "AMO returned no version list");
        versions.push(...json.results);
        next = json.next ?? null;
        if (next !== null && (typeof next !== "string" || !next.startsWith(`${AMO_ORIGIN}${addonPath}/versions/`)))
          throw new StoreRefusal("store-response-unexpected", "AMO pointed the version list somewhere unexpected");
      }
      return { addon, versions };
    },
    /** Upload the exact package bytes to the listed channel, once. Returns the upload's uuid. */
    async upload(bytes, fileName) {
      if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw new StoreRefusal("package-missing", "No package bytes to upload");
      const form = new FormData();
      form.append("upload", new Blob([bytes], { type: "application/zip" }), fileName);
      form.append("channel", "listed");
      const json = await send("POST", "/api/v5/addons/upload/", { body: form });
      if (typeof json?.uuid !== "string" || !/^[0-9a-f-]{32,36}$/.test(json.uuid)) throw new StoreRefusal("store-response-unexpected", "AMO did not return an upload id");
      return json.uuid;
    },
    /** Poll the upload (reads only) until AMO has validated it, or the wait runs out. */
    async waitForUpload(uuid) {
      for (let waited = 0; ; waited += pollIntervalMs) {
        const json = await read(`/api/v5/addons/upload/${uuid}/`);
        if (json?.processed === true) {
          const validation = json.validation ?? {};
          return {
            processed: true,
            valid: json.valid === true,
            submitted: json.submitted === true,
            version: typeof json.version === "string" ? json.version : null,
            errors: Number.isSafeInteger(validation.errors) ? validation.errors : null,
            warnings: Number.isSafeInteger(validation.warnings) ? validation.warnings : null,
            messages: Array.isArray(validation.messages)
              ? validation.messages.filter((m) => m?.type === "error").slice(0, 5).map((m) => redactAmo(`${m.id?.join?.(".") ?? m.id ?? "error"}: ${m.message ?? ""}`, secrets).slice(0, 200))
              : [],
          };
        }
        if (waited + pollIntervalMs > pollTimeoutMs) return { processed: false };
        await sleep(pollIntervalMs);
      }
    },
    /** Create the listed version from a validated upload with the complete source attached, once. */
    async createVersion(uuid, sourceBytes, sourceName) {
      if (!(sourceBytes instanceof Uint8Array) || sourceBytes.length === 0) throw new StoreRefusal("package-missing", "No source archive to attach");
      const form = new FormData();
      form.append("upload", uuid);
      form.append("source", new Blob([sourceBytes], { type: "application/zip" }), sourceName);
      const json = await send("POST", `${addonPath}/versions/`, { body: form });
      if (!Number.isSafeInteger(json?.id) || typeof json?.version !== "string") throw new StoreRefusal("store-response-unexpected", "AMO did not return the created version");
      return { id: json.id, version: json.version };
    },
    /** Set the public release notes (en-US) and the reviewer notes, once. */
    async setNotes(versionId, releaseNotes) {
      if (!Number.isSafeInteger(versionId)) throw new StoreRefusal("store-response-unexpected", "No version id to edit");
      return send("PATCH", `${addonPath}/versions/${versionId}/`, { json: { release_notes: { "en-US": releaseNotes }, approval_notes: APPROVAL_NOTES } });
    },
    /** Read one version back as its author sees it. */
    async fetchVersion(versionId) {
      if (!Number.isSafeInteger(versionId)) throw new StoreRefusal("store-response-unexpected", "No version id to read");
      return read(`${addonPath}/versions/${versionId}/`);
    },
  };
  return client;
}
