// Tests for the Firefox release scripts. No network: every request goes to an in-memory fake of the
// AMO and GitHub APIs, and the global fetch is replaced with one that throws, so a forgotten
// injection fails loudly instead of reaching addons.mozilla.org.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { StoreRefusal } from "./chrome-store.mjs";
import {
  ADDON_GUID,
  ADDON_SLUG,
  AMO_ORIGIN,
  APPROVAL_NOTES,
  checkFirefoxManifest,
  compareFirefoxVersions,
  createAmoClient,
  decideSubmission,
  JWT_LIFETIME_SECONDS,
  readAndroidDeferral,
  readZipEntry,
  redactAmo,
  signJwt,
  summarizeVersions,
} from "./firefox-amo.mjs";
import { buildReceipt, checkInputs, checkRunContext, EXPECTED, main, sha256, sourceName, verifyArtifact, zipName } from "./firefox-release.mjs";
import { runPackage, verifyBuilt } from "./firefox-package.mjs";
import { liveSalesProblems, onlyOption } from "./sales-admission.mjs";
import { createZip } from "./zip.mjs";

const ISSUER = "user:12345678:901";
const SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const UUID = "5f2a9c3e7b1d4e6f8a0b2c4d6e8f0a1b";
const ADDON_PATH = `/api/v5/addons/addon/${ADDON_SLUG}`;
const LIST_PATH = `GET ${ADDON_PATH}/versions/?filter=all_without_unlisted&page_size=50`;
const ADDON = { guid: ADDON_GUID, status: "public", current_version: { version: "3.1.0" } };
const NOTES = "Faster blocking on YouTube.";

let realFetch;
before(() => {
  realFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("network access in a test");
  };
});
after(() => {
  globalThis.fetch = realFetch;
});

/**
 * An in-memory AMO. `routes` maps "METHOD /path" to a response, a list of responses (served in order,
 * last one repeating), or a function of the request. Writes are refused unless allowWrites is set,
 * and any address other than the AMO API is refused.
 */
function fakeAmo(routes, { allowWrites = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body, redirect: init.redirect });
    if (!url.startsWith(`${AMO_ORIGIN}/api/v5/`)) throw new Error(`test transport: off-site request to ${url}`);
    if (init.method !== "GET" && !allowWrites) throw new Error(`test transport: write denied (${init.method})`);
    const key = `${init.method} ${url.slice(AMO_ORIGIN.length)}`;
    let route = routes[key];
    if (route === undefined) throw new Error(`test transport: no route for ${key}`);
    if (Array.isArray(route)) route = route.length > 1 ? route.shift() : route[0];
    const r = typeof route === "function" ? route(init) : route;
    if (r instanceof Error) throw r;
    return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  };
  return { fetchImpl, calls, writes: () => calls.filter((c) => c.method !== "GET") };
}

const listed = (version, status = "public", extra = {}) => ({ id: 1000 + Number(version.split(".").join("")), version, channel: "listed", is_disabled: false, file: { status }, ...extra });
const listing = (...versions) => ({ [`GET ${ADDON_PATH}/`]: { body: ADDON }, [LIST_PATH]: { body: { count: versions.length, next: null, results: versions } } });
const noSleep = async () => {};
const clientOptions = { sleep: noSleep, pollIntervalMs: 10, pollTimeoutMs: 50 };
const client = (fetchImpl, extra = {}) => createAmoClient({ fetchImpl, issuer: ISSUER, secret: SECRET, ...clientOptions, ...extra });

const RUN_ENV = {
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REPOSITORY: "ZackC-1/still-app",
  GITHUB_REPOSITORY_ID: "1278502679",
  GITHUB_REPOSITORY_OWNER_ID: "257643931",
  GITHUB_WORKFLOW_REF: "ZackC-1/still-app/.github/workflows/release-firefox.yml@refs/heads/main",
  GITHUB_RUN_ID: "4242",
};

function workdir() {
  return mkdtempSync(join(tmpdir(), "still-firefox-test-"));
}

/** A real (tiny) Firefox package: a zip holding a manifest.json. */
function xpi({ version = "3.2.0", id = ADDON_GUID, android = false, extra = {} } = {}) {
  const manifest = { manifest_version: 3, version, browser_specific_settings: { gecko: { id }, ...(android ? { gecko_android: { strict_min_version: "142.0" } } : {}) }, ...extra };
  return createZip([
    { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
    { name: "background.js", data: Buffer.from("console.log('still');\n".repeat(50)) },
  ]);
}

/** A repository root whose wxt.config.ts says whether Firefox for Android is deferred. */
function fakeRoot(deferred = true) {
  const root = workdir();
  mkdirSync(join(root, "packages/ext-chromium"), { recursive: true });
  writeFileSync(join(root, "packages/ext-chromium/wxt.config.ts"), `export const FIREFOX_ANDROID_RELEASE_DEFERRED = ${deferred};\n`);
  return root;
}

/** A work directory holding the build job's three files. */
function stagedPackage({ version = "3.2.0", bytes = xpi({ version }), source = Buffer.from("PK source " + version) } = {}) {
  const dir = workdir();
  const pkg = join(dir, "package");
  mkdirSync(pkg);
  writeFileSync(join(pkg, zipName(version)), bytes);
  writeFileSync(join(pkg, sourceName(version)), source);
  const digest = sha256(bytes);
  const sourceDigest = sha256(source);
  writeFileSync(
    join(pkg, "SHA256SUMS.json"),
    JSON.stringify({ version, files: { [zipName(version)]: { sha256: digest }, [sourceName(version)]: { sha256: sourceDigest } } }),
  );
  return { dir, digest, sourceDigest, bytes, source };
}

function storeEnv(mode, digest, sourceDigest, extra = {}) {
  return {
    ...RUN_ENV,
    RELEASE_MODE: mode,
    RELEASE_COMMIT: COMMIT,
    RELEASE_VERSION: "3.2.0",
    RELEASE_ZIP_SHA256: digest,
    RELEASE_NOTES: mode === "submit" ? NOTES : "",
    RELEASE_CONFIRM_SUBMIT: mode === "submit" ? "submit 3.2.0" : "",
    PACKAGE_ZIP_SHA256: digest,
    PACKAGE_SOURCE_SHA256: sourceDigest,
    AMO_JWT_ISSUER: ISSUER,
    AMO_JWT_SECRET: SECRET,
    ...extra,
  };
}

function capture() {
  const out = [];
  const err = [];
  return { out, err, deps: { stdout: (s) => out.push(s), stderr: (s) => err.push(s) }, text: () => out.join("") + err.join("") };
}

function decodeJwt(token) {
  const [head, body, signature] = token.split(".");
  return { header: JSON.parse(Buffer.from(head, "base64url")), payload: JSON.parse(Buffer.from(body, "base64url")), signature, signed: `${head}.${body}` };
}

// ---- JWT ----

test("the JWT is HS256, names the API key as issuer, has a random jti and lives at most four minutes", () => {
  const now = Date.UTC(2026, 11, 21, 12, 0, 0);
  const token = signJwt({ issuer: ISSUER, secret: SECRET, now });
  const { header, payload, signature, signed } = decodeJwt(token);
  assert.deepEqual(header, { alg: "HS256", typ: "JWT" });
  assert.deepEqual(Object.keys(payload).sort(), ["exp", "iat", "iss", "jti"]);
  assert.equal(payload.iss, ISSUER);
  assert.equal(payload.iat, now / 1000);
  assert.equal(payload.exp - payload.iat, JWT_LIFETIME_SECONDS);
  assert.ok(JWT_LIFETIME_SECONDS <= 300, "AMO refuses tokens that live longer than five minutes");
  assert.match(payload.jti, /^[0-9a-f]{32}$/);
  assert.equal(signature, createHmac("sha256", SECRET).update(signed).digest("base64url"));
  assert.notEqual(decodeJwt(signJwt({ issuer: ISSUER, secret: SECRET, now })).payload.jti, payload.jti, "every token has its own jti");
  for (const [issuer, secret] of [["", SECRET], ["user:abc:1", SECRET], [ISSUER, "short"], [ISSUER, undefined]])
    assert.throws(() => signJwt({ issuer, secret }), (e) => e.code === "config-missing");
});

test("every AMO request carries a fresh JWT header and refuses redirects", async () => {
  const amo = fakeAmo(listing(listed("3.1.0")));
  await client(amo.fetchImpl).fetchListing();
  assert.equal(amo.calls.length, 2);
  for (const call of amo.calls) {
    assert.equal(call.redirect, "error");
    assert.match(call.headers.Authorization, /^JWT eyJ[\w-]+\.[\w-]+\.[\w-]+$/);
    assert.equal(decodeJwt(call.headers.Authorization.slice(4)).payload.iss, ISSUER);
  }
  assert.notEqual(amo.calls[0].headers.Authorization, amo.calls[1].headers.Authorization);
});

// ---- versions, packages and decisions ----

test("Firefox version comparison and format", () => {
  assert.ok(compareFirefoxVersions("3.10.0", "3.9.9") > 0);
  assert.equal(compareFirefoxVersions("3.2", "3.2.0"), 0);
  assert.ok(compareFirefoxVersions("3.1.0", "3.2.0") < 0);
  for (const bad of ["", "3..1", "03.1.0", "3.1.0-beta", "1.2.3.4.5", "v3"]) assert.throws(() => compareFirefoxVersions(bad, "1.0.0"), StoreRefusal, bad);
});

test("the zip reader finds manifest.json in a real package and checks it", () => {
  const bytes = xpi();
  assert.equal(JSON.parse(readZipEntry(bytes, "manifest.json")).version, "3.2.0");
  assert.equal(readZipEntry(bytes, "missing.json"), null);
  assert.throws(() => readZipEntry(Buffer.from("not a zip"), "manifest.json"), (e) => e.code === "package-unreadable");
});

test("the packaged manifest must be the listed add-on at this version, without Firefox for Android while deferred", () => {
  const manifestOf = (opts) => readZipEntry(xpi(opts), "manifest.json");
  assert.deepEqual(checkFirefoxManifest(manifestOf(), { version: "3.2.0", androidDeferred: true }), { version: "3.2.0", addonId: ADDON_GUID, declaresAndroid: false });
  assert.throws(() => checkFirefoxManifest(manifestOf({ android: true }), { version: "3.2.0", androidDeferred: true }), (e) => e.code === "android-deferred");
  assert.equal(checkFirefoxManifest(manifestOf({ android: true }), { version: "3.2.0", androidDeferred: false }).declaresAndroid, true, "once the owner ships Android, it may be listed");
  assert.throws(() => checkFirefoxManifest(manifestOf({ version: "3.1.9" }), { version: "3.2.0", androidDeferred: true }), (e) => e.code === "version-mismatch");
  assert.throws(() => checkFirefoxManifest(manifestOf({ id: "still-qa-sandbox@chartash.com" }), { version: "3.2.0", androidDeferred: true }), (e) => e.code === "addon-id-mismatch");
  assert.throws(() => checkFirefoxManifest(null, { version: "3.2.0", androidDeferred: true }), (e) => e.code === "package-unreadable");
});

test("the Android deferral is read from wxt.config.ts exactly once, and the committed value is still deferred", () => {
  assert.equal(readAndroidDeferral("export const FIREFOX_ANDROID_RELEASE_DEFERRED = true;"), true);
  assert.equal(readAndroidDeferral("export const FIREFOX_ANDROID_RELEASE_DEFERRED = false;"), false);
  for (const text of ["", "export const FIREFOX_ANDROID_RELEASE_DEFERRED = true;\nexport const FIREFOX_ANDROID_RELEASE_DEFERRED = true;", "const FIREFOX_ANDROID_RELEASE_DEFERRED = maybe;"])
    assert.throws(() => readAndroidDeferral(text), (e) => e.code === "android-deferral-unknown");
  assert.equal(readAndroidDeferral(readFileSync(new URL("../../packages/ext-chromium/wxt.config.ts", import.meta.url), "utf8")), true);
});

test("AMO state is summarized per version and unknown states are refused, never guessed", () => {
  const sum = (versions, version = "3.2.0", addon = ADDON) => summarizeVersions({ addon, versions }, version);
  assert.equal(sum([listed("3.1.0")]).state, "absent");
  assert.equal(sum([listed("3.1.0"), listed("3.2.0")]).state, "live");
  assert.equal(sum([listed("3.2.0", "unreviewed")]).state, "awaiting-review");
  assert.equal(sum([listed("3.2.0", "disabled")]).state, "disabled");
  assert.equal(sum([listed("3.2.0", "public", { is_disabled: true })]).state, "disabled");
  assert.deepEqual(sum([listed("3.1.0"), listed("3.1.1", "unreviewed")]).otherAwaitingReview, ["3.1.1"]);
  assert.equal(sum([listed("2.1.1"), listed("3.1.0"), listed("3.0.2")]).highestListed, "3.1.0");
  assert.throws(() => sum([listed("3.1.0", "approved-ish")]), (e) => e.code === "store-response-unexpected");
  assert.throws(() => sum([{ ...listed("3.1.0"), channel: "unlisted" }]), (e) => e.code === "store-response-unexpected");
  assert.throws(() => sum([listed("3.1.0")], "3.2.0", { ...ADDON, guid: "someone-else@example.com" }), (e) => e.code === "addon-id-mismatch");
});

test("a submission goes ahead only for an absent, strictly higher version with nothing else awaiting review", () => {
  const decide = (versions, addon = ADDON) => decideSubmission(summarizeVersions({ addon, versions }, "3.2.0"), "3.2.0");
  assert.equal(decide([listed("3.1.0")]).action, "proceed");
  assert.equal(decide([]).action, "proceed");
  assert.equal(decide([listed("3.2.0")]).action, "already-live");
  assert.equal(decide([listed("3.2.0", "unreviewed")]).action, "already-submitted");
  const refusals = [
    [[listed("3.2.0", "disabled")], "version-disabled"],
    [[listed("3.3.0")], "version-not-higher"],
    [[listed("3.2.0.1")], "version-not-higher"],
    [[listed("3.1.0"), listed("3.1.1", "unreviewed")], "other-version-awaiting-review"],
  ];
  for (const [versions, code] of refusals) assert.throws(() => decide(versions), (e) => e.code === code, code);
  assert.throws(() => decide([listed("3.1.0")], { ...ADDON, status: "disabled" }), (e) => e.code === "addon-disabled");
});

// ---- the transport ----

test("status only ever reads: a write-denying transport is enough, and pages are followed only on AMO", async () => {
  const page2 = `${AMO_ORIGIN}${ADDON_PATH}/versions/?filter=all_without_unlisted&page=2&page_size=50`;
  const amo = fakeAmo({
    [`GET ${ADDON_PATH}/`]: { body: ADDON },
    [LIST_PATH]: { body: { next: page2, results: [listed("3.1.0")] } },
    [`GET ${page2.slice(AMO_ORIGIN.length)}`]: { body: { next: null, results: [listed("3.2.0", "unreviewed")] } },
  });
  const { dir, digest, sourceDigest } = stagedPackage();
  const io = capture();
  assert.equal(await main(["status", "--dir", dir], { env: storeEnv("status", digest, sourceDigest), fetchImpl: amo.fetchImpl, root: fakeRoot(), clientOptions, ...io.deps }), 0, io.text());
  assert.deepEqual(amo.writes(), []);
  assert.match(io.text(), /version 3\.2\.0 is awaiting-review; already-submitted/);
  assert.equal(JSON.parse(readFileSync(join(dir, "status.json"), "utf8")).versionState, "awaiting-review");

  const evil = fakeAmo({ [`GET ${ADDON_PATH}/`]: { body: ADDON }, [LIST_PATH]: { body: { next: "https://evil.example/api/v5/x", results: [] } } });
  await assert.rejects(client(evil.fetchImpl).fetchListing(), (e) => e.code === "store-response-unexpected");
  assert.equal(evil.calls.length, 2, "the off-site page was never requested");
});

test("status reports a state that would stop a submission instead of failing; submit mode refuses it", async () => {
  const { dir, digest, sourceDigest } = stagedPackage();
  const amo = fakeAmo(listing(listed("3.3.0")));
  let io = capture();
  assert.equal(await main(["status", "--dir", dir], { env: storeEnv("status", digest, sourceDigest), fetchImpl: amo.fetchImpl, root: fakeRoot(), clientOptions, ...io.deps }), 0, io.text());
  assert.match(io.text(), /would-stop.*version-not-higher/);
  io = capture();
  assert.equal(await main(["status", "--dir", dir], { env: storeEnv("submit", digest, sourceDigest), fetchImpl: amo.fetchImpl, root: fakeRoot(), clientOptions, ...io.deps }), 1);
  assert.match(io.err.join(""), /STOP \(version-not-higher\)/);
});

test("reads are retried on server errors; writes never are", async () => {
  const amo = fakeAmo({ ...listing(listed("3.1.0")), [`GET ${ADDON_PATH}/`]: [{ status: 503, body: {} }, { body: ADDON }], "POST /api/v5/addons/upload/": { status: 503, body: {} } }, { allowWrites: true });
  await client(amo.fetchImpl).fetchListing();
  await assert.rejects(client(amo.fetchImpl).upload(new Uint8Array([1, 2]), "x.zip"), (e) => e.code === "store-http-503");
  assert.equal(amo.writes().length, 1, "the failed upload was not repeated");
});

/** Routes for a whole successful submission. */
function submitRoutes({ readBack = {}, validation = {}, existing = [listed("3.1.0")] } = {}) {
  const state = { notes: null, created: false };
  return {
    state,
    routes: {
      ...listing(...existing),
      "POST /api/v5/addons/upload/": () => ({ status: 202, body: { uuid: UUID, processed: false } }),
      [`GET /api/v5/addons/upload/${UUID}/`]: [
        { body: { uuid: UUID, processed: false } },
        { body: { uuid: UUID, processed: true, valid: true, submitted: false, version: "3.2.0", validation: { errors: 0, warnings: 2, messages: [] }, ...validation } },
      ],
      [`POST ${ADDON_PATH}/versions/`]: () => {
        state.created = true;
        return { status: 201, body: { id: 5555, version: "3.2.0" } };
      },
      [`PATCH ${ADDON_PATH}/versions/5555/`]: (init) => {
        state.notes = JSON.parse(init.body);
        return { body: { id: 5555 } };
      },
      [`GET ${ADDON_PATH}/versions/5555/`]: () => ({
        body: { id: 5555, version: "3.2.0", channel: "listed", is_disabled: false, file: { status: "unreviewed" }, source: "https://addons.mozilla.org/src/5555.zip", release_notes: state.notes?.release_notes ?? null, ...readBack },
      }),
    },
  };
}

test("submit end to end: re-check, upload once, wait, create with the source, set notes, read back, closing record", async () => {
  const { dir, digest, sourceDigest, bytes, source } = stagedPackage();
  const { routes, state } = submitRoutes();
  const amo = fakeAmo(routes, { allowWrites: true });
  const env = storeEnv("submit", digest, sourceDigest, { GITHUB_OUTPUT: join(dir, "github-output") });
  const root = fakeRoot();
  const io = capture();
  assert.equal(await main(["verify-artifact", "--dir", dir], { env, root, ...io.deps }), 0, io.text());
  assert.equal(await main(["status", "--dir", dir], { env, fetchImpl: amo.fetchImpl, root, clientOptions, ...io.deps }), 0, io.text());
  assert.match(readFileSync(join(dir, "github-output"), "utf8"), /^action=proceed$/m);
  assert.equal(await main(["submit", "--dir", dir], { env, fetchImpl: amo.fetchImpl, root, clientOptions, ...io.deps }), 0, io.text());

  const writes = amo.writes();
  assert.deepEqual(writes.map((w) => `${w.method} ${w.url.slice(AMO_ORIGIN.length)}`), ["POST /api/v5/addons/upload/", `POST ${ADDON_PATH}/versions/`, `PATCH ${ADDON_PATH}/versions/5555/`]);
  const upload = writes[0].body;
  assert.ok(upload instanceof FormData);
  assert.equal(upload.get("channel"), "listed");
  assert.equal(upload.get("upload").name, zipName("3.2.0"));
  assert.deepEqual(Buffer.from(await upload.get("upload").arrayBuffer()), Buffer.from(bytes), "the exact verified bytes are uploaded");
  const create = writes[1].body;
  assert.equal(create.get("upload"), UUID);
  assert.equal(create.get("source").name, sourceName("3.2.0"));
  assert.deepEqual(Buffer.from(await create.get("source").arrayBuffer()), source, "the source is attached in the same request that creates the version");
  assert.deepEqual(state.notes, { release_notes: { "en-US": NOTES }, approval_notes: APPROVAL_NOTES });
  assert.equal(writes[2].headers["Content-Type"], "application/json");

  const submit = JSON.parse(readFileSync(join(dir, "submit.json"), "utf8"));
  assert.deepEqual(submit.readBack, { version: "3.2.0", channel: "listed", fileStatus: "unreviewed", state: "awaiting-review", sourceAttached: true, releaseNotesSet: true });
  assert.equal(await main(["receipt", "--dir", dir], { env: { ...env, JOB_STATUS: "success" }, ...io.deps }), 0);
  const receipt = readFileSync(join(dir, "receipt.json"), "utf8");
  assert.equal(JSON.parse(receipt).submit.versionId, 5555);
  assert.equal(JSON.parse(receipt).sourceZipSha256, sourceDigest);
  for (const secret of [ISSUER, SECRET]) {
    assert.ok(!receipt.includes(secret));
    assert.ok(!io.text().includes(secret));
  }
});

test("submit refuses without the typed confirmation, without a cleared status, or when the version appeared meanwhile", async () => {
  const { dir, digest, sourceDigest } = stagedPackage();
  const root = fakeRoot();
  let amo = fakeAmo(submitRoutes().routes, { allowWrites: true });
  let io = capture();
  assert.equal(await main(["submit", "--dir", dir], { env: storeEnv("submit", digest, sourceDigest), fetchImpl: amo.fetchImpl, root, clientOptions, ...io.deps }), 1);
  assert.match(io.err.join(""), /status-not-passed/);
  writeFileSync(join(dir, "status.json"), JSON.stringify({ action: "proceed" }));
  io = capture();
  assert.equal(await main(["submit", "--dir", dir], { env: storeEnv("submit", digest, sourceDigest, { RELEASE_CONFIRM_SUBMIT: "submit 3.2.1" }), fetchImpl: amo.fetchImpl, root, clientOptions, ...io.deps }), 1);
  assert.match(io.err.join(""), /input-invalid/);
  io = capture();
  assert.equal(await main(["submit", "--dir", dir], { env: storeEnv("status", digest, sourceDigest), fetchImpl: amo.fetchImpl, root, clientOptions, ...io.deps }), 1);
  assert.match(io.err.join(""), /STOP \(mode\)/);
  amo = fakeAmo(submitRoutes({ existing: [listed("3.1.0"), listed("3.2.0", "unreviewed")] }).routes, { allowWrites: true });
  io = capture();
  assert.equal(await main(["submit", "--dir", dir], { env: storeEnv("submit", digest, sourceDigest), fetchImpl: amo.fetchImpl, root, clientOptions, ...io.deps }), 1);
  assert.match(io.err.join(""), /version-exists/);
  assert.deepEqual(amo.writes(), [], "a version that already exists is never uploaded again");
});

test("an invalid, unfinished or mismatched upload never creates a version", async () => {
  const cases = [
    [{ valid: false, validation: { errors: 2, warnings: 0, messages: [{ type: "error", id: ["manifest", "bad"], message: "Bad manifest" }] } }, /upload-invalid.*manifest\.bad: Bad manifest/],
    [{ version: "3.1.9" }, /store-version-mismatch/],
    [{ submitted: true }, /upload-already-used/],
  ];
  for (const [validation, pattern] of cases) {
    const { dir, digest, sourceDigest } = stagedPackage();
    writeFileSync(join(dir, "status.json"), JSON.stringify({ action: "proceed" }));
    const { routes, state } = submitRoutes({ validation });
    const io = capture();
    assert.equal(await main(["submit", "--dir", dir], { env: storeEnv("submit", digest, sourceDigest), fetchImpl: fakeAmo(routes, { allowWrites: true }).fetchImpl, root: fakeRoot(), clientOptions, ...io.deps }), 1);
    assert.match(io.err.join(""), pattern);
    assert.equal(state.created, false);
  }
  const { dir, digest, sourceDigest } = stagedPackage();
  writeFileSync(join(dir, "status.json"), JSON.stringify({ action: "proceed" }));
  const { routes, state } = submitRoutes();
  routes[`GET /api/v5/addons/upload/${UUID}/`] = { body: { uuid: UUID, processed: false } };
  const io = capture();
  assert.equal(await main(["submit", "--dir", dir], { env: storeEnv("submit", digest, sourceDigest), fetchImpl: fakeAmo(routes, { allowWrites: true }).fetchImpl, root: fakeRoot(), clientOptions, ...io.deps }), 1);
  assert.match(io.err.join(""), /upload-still-processing/);
  assert.equal(state.created, false);
});

test("a read-back without the notes, on the wrong channel or disabled, or a failed notes edit, fails loudly and says not to resubmit", async () => {
  for (const readBack of [{ release_notes: { "en-US": "something else" } }, { channel: "unlisted" }, { file: { status: "disabled" } }]) {
    const { dir, digest, sourceDigest } = stagedPackage();
    writeFileSync(join(dir, "status.json"), JSON.stringify({ action: "proceed" }));
    const io = capture();
    assert.equal(await main(["submit", "--dir", dir], { env: storeEnv("submit", digest, sourceDigest), fetchImpl: fakeAmo(submitRoutes({ readBack }).routes, { allowWrites: true }).fetchImpl, root: fakeRoot(), clientOptions, ...io.deps }), 1, JSON.stringify(readBack));
    assert.match(io.err.join(""), /read-back-mismatch.*Do not run submit again/);
  }
  const { dir, digest, sourceDigest } = stagedPackage();
  writeFileSync(join(dir, "status.json"), JSON.stringify({ action: "proceed" }));
  const { routes } = submitRoutes();
  routes[`PATCH ${ADDON_PATH}/versions/5555/`] = { status: 400, body: { release_notes: ["bad"] } };
  const io = capture();
  assert.equal(await main(["submit", "--dir", dir], { env: storeEnv("submit", digest, sourceDigest), fetchImpl: fakeAmo(routes, { allowWrites: true }).fetchImpl, root: fakeRoot(), clientOptions, ...io.deps }), 1);
  assert.match(io.err.join(""), /release notes were not saved.*id 5555.*Do not run submit again/);
  assert.equal(JSON.parse(readFileSync(join(dir, "submit.json"), "utf8")).versionId, 5555, "the receipt can name the stranded version");
});

test("AMO errors that echo the key, the secret or a token are redacted in every output", async () => {
  const { dir, digest, sourceDigest } = stagedPackage();
  const token = signJwt({ issuer: ISSUER, secret: SECRET });
  const amo = fakeAmo({ [`GET ${ADDON_PATH}/`]: { status: 401, body: { detail: `bad token ${token} for ${ISSUER} secret ${SECRET} header JWT ${token}` } } });
  const io = capture();
  assert.equal(await main(["status", "--dir", dir], { env: storeEnv("status", digest, sourceDigest), fetchImpl: amo.fetchImpl, root: fakeRoot(), clientOptions, ...io.deps }), 1);
  const text = io.text();
  assert.match(text, /store-access-denied/);
  for (const secret of [ISSUER, SECRET, token, token.split(".")[2]]) assert.ok(!text.includes(secret), "leaked");
  const offline = fakeAmo({ [`GET ${ADDON_PATH}/`]: new Error(`socket closed; secret=${SECRET}`) });
  await assert.rejects(client(offline.fetchImpl, { readRetries: 0 }).fetchListing(), (e) => e.code === "network" && !e.message.includes(SECRET));
  assert.equal(redactAmo(`JWT abc.def.ghi user:1:2 ${SECRET}`, [SECRET]), "JWT [redacted] user:[redacted] [redacted]");
});

test("credentials are checked before any request, and GitHub masks them", async () => {
  const io = capture();
  const env = storeEnv("status", "a".repeat(64), "b".repeat(64), { GITHUB_ACTIONS: "true" });
  assert.equal(await main(["check-credentials"], { env, ...io.deps }), 0, io.text());
  assert.ok(io.out.includes(`::add-mask::${SECRET}\n`) && io.out.includes(`::add-mask::${ISSUER}\n`));
  for (const extra of [{ AMO_JWT_ISSUER: "" }, { AMO_JWT_SECRET: "" }, { AMO_JWT_ISSUER: "not-a-key" }]) {
    const bad = capture();
    assert.equal(await main(["check-credentials"], { env: { ...env, ...extra }, ...bad.deps }), 1);
    assert.match(bad.err.join(""), /config-missing/);
  }
});

// ---- inputs and run context ----

test("inputs: mode, commit, version, fingerprint, release notes and the typed confirmation are all checked", () => {
  const ok = { RELEASE_MODE: "submit", RELEASE_COMMIT: COMMIT, RELEASE_VERSION: "3.2.0", RELEASE_ZIP_SHA256: "a".repeat(64), RELEASE_NOTES: `  ${NOTES} `, RELEASE_CONFIRM_SUBMIT: "submit 3.2.0" };
  assert.equal(checkInputs(ok).notes, NOTES);
  assert.equal(checkInputs({ ...ok, RELEASE_MODE: "package-only", RELEASE_ZIP_SHA256: "", RELEASE_NOTES: "", RELEASE_CONFIRM_SUBMIT: "" }).mode, "package-only");
  const bad = [
    { RELEASE_MODE: "upload" },
    { RELEASE_COMMIT: COMMIT.slice(1) },
    { RELEASE_COMMIT: COMMIT.toUpperCase() },
    { RELEASE_VERSION: "3.2" },
    { RELEASE_VERSION: "3.2.0-beta" },
    { RELEASE_ZIP_SHA256: "" },
    { RELEASE_ZIP_SHA256: "A".repeat(64) },
    { RELEASE_NOTES: "" },
    { RELEASE_NOTES: "x".repeat(501) },
    { RELEASE_NOTES: "bell\u0007" },
    { RELEASE_CONFIRM_SUBMIT: "submit" },
    { RELEASE_CONFIRM_SUBMIT: "Submit 3.2.0" },
    { RELEASE_MODE: "status", RELEASE_CONFIRM_SUBMIT: "submit 3.2.0" },
  ];
  for (const change of bad) assert.throws(() => checkInputs({ ...ok, ...change }), (e) => e.code === "input-invalid", JSON.stringify(change));
});

test("the run must be this repository's release-firefox workflow, started by hand on main", () => {
  checkRunContext(RUN_ENV);
  for (const [key, value] of [
    ["GITHUB_EVENT_NAME", "push"],
    ["GITHUB_REF", "refs/heads/feature"],
    ["GITHUB_REPOSITORY", "someone/still-app"],
    ["GITHUB_REPOSITORY_ID", "1"],
    ["GITHUB_REPOSITORY_OWNER_ID", "1"],
    ["GITHUB_WORKFLOW_REF", "ZackC-1/still-app/.github/workflows/release-chrome.yml@refs/heads/main"],
    ["GITHUB_WORKFLOW_REF", "ZackC-1/still-app/.github/workflows/release-firefox.yml@refs/heads/other"],
  ])
    assert.throws(() => checkRunContext({ ...RUN_ENV, [key]: value }), (e) => e.code === "run-context", key);
});

// ---- environment protection ----

function environment(overrides = {}) {
  return {
    id: 77,
    name: "firefox-release",
    can_admins_bypass: false,
    deployment_branch_policy: { protected_branches: true, custom_branch_policies: false },
    protection_rules: [{ type: "branch_policy" }],
    ...overrides,
  };
}

test("the protection command reads only GitHub's firefox-release settings and refuses when they drifted", async () => {
  const github = (env, branches) => {
    const fetchImpl = async (url, init) => {
      assert.equal(init.method, "GET");
      assert.ok(url.startsWith("https://api.github.com/repos/ZackC-1/still-app/environments/firefox-release"), url);
      const path = url.slice("https://api.github.com/repos/ZackC-1/still-app".length);
      const body = path === "/environments/firefox-release" ? env : path.startsWith("/environments/firefox-release/deployment-branch-policies") ? branches : undefined;
      if (body === undefined) return new Response("{}", { status: 404 });
      if (body === "forbidden") return new Response("{}", { status: 403 });
      return new Response(JSON.stringify(body), { status: 200 });
    };
    return fetchImpl;
  };
  const env = { ...RUN_ENV, RELEASE_MODE: "status", RELEASE_COMMIT: COMMIT, RELEASE_VERSION: "3.2.0", RELEASE_ZIP_SHA256: "a".repeat(64), GH_TOKEN: "ghs_testtoken123" };
  const run = async (fetchImpl, extraEnv = {}) => {
    const io = capture();
    const code = await main(["protection"], { env: { ...env, ...extraEnv }, fetchImpl, ...io.deps });
    return { code, text: io.text() };
  };
  const owner = [{ type: "required_reviewers", reviewers: [{ type: "User", reviewer: { id: EXPECTED.ownerId } }] }];
  const mainOnly = environment({ deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } });
  assert.equal((await run(github(environment()))).code, 0, "protected branches only, no reviewer: today's settings");
  assert.equal((await run(github(environment({ protection_rules: owner })))).code, 0, "an owner-only reviewer rule is accepted");
  assert.equal((await run(github(mainOnly, { total_count: 1, branch_policies: [{ name: "main", type: "branch" }] }))).code, 0, "a main-only custom policy is accepted");
  const refused = [
    [github(environment({ can_admins_bypass: true })), /admin-bypass-not-disabled/],
    [github(environment({ deployment_branch_policy: null })), /deployment-branches-not-restricted/],
    [github(mainOnly, { total_count: 2, branch_policies: [{ name: "main" }, { name: "dev" }] }), /deployment-branches-not-restricted/],
    [github(environment({ protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "User", reviewer: { id: 1 } }] }] })), /required-reviewer-not-exactly-owner/],
    [github(environment({ name: "chrome-release" })), /environment-missing/],
    [github(undefined), /environment-missing/],
    [github("forbidden"), /github-unavailable/],
  ];
  for (const [fetchImpl, pattern] of refused) {
    const { code, text } = await run(fetchImpl);
    assert.equal(code, 1, String(pattern));
    assert.match(text, pattern);
    assert.ok(!text.includes("ghs_testtoken123"));
  }
  assert.equal((await run(github(environment()), { GITHUB_REF: "refs/heads/feature" })).code, 1, "a run off main is refused");
  assert.equal((await run(github(environment()), { RELEASE_MODE: "package-only", RELEASE_ZIP_SHA256: "" })).code, 1, "package-only never reaches the store job");
});

// ---- package verification ----

test("the downloaded files must match their sums, the build job and the requested fingerprint", () => {
  const { dir, digest, sourceDigest } = stagedPackage();
  const pkg = join(dir, "package");
  const inputs = { version: "3.2.0", zipSha256: digest };
  const base = { dir: pkg, inputs, packageSha256: digest, sourceSha256: sourceDigest, androidDeferred: true };
  assert.equal(verifyArtifact(base).sha256, digest);
  assert.throws(() => verifyArtifact({ ...base, inputs: { ...inputs, zipSha256: "0".repeat(64) } }), /requested fingerprint/);
  assert.throws(() => verifyArtifact({ ...base, packageSha256: "0".repeat(64) }), /package changed between/);
  assert.throws(() => verifyArtifact({ ...base, sourceSha256: "0".repeat(64) }), /source archive changed between/);
  assert.throws(() => verifyArtifact({ ...base, inputs: { ...inputs, version: "3.2.1" } }), /missing/);
  writeFileSync(join(pkg, sourceName("3.2.0")), "tampered");
  assert.throws(() => verifyArtifact(base), /source archive does not match its own/);
  const android = stagedPackage({ bytes: xpi({ android: true }) });
  assert.throws(
    () => verifyArtifact({ dir: join(android.dir, "package"), inputs: { version: "3.2.0", zipSha256: android.digest }, packageSha256: android.digest, sourceSha256: android.sourceDigest, androidDeferred: true }),
    (e) => e.code === "android-deferred",
  );
  const io = capture();
  return main(["verify-artifact", "--dir", android.dir], { env: storeEnv("status", android.digest, android.sourceDigest), root: fakeRoot(true), ...io.deps }).then((code) => {
    assert.equal(code, 1);
    assert.match(io.err.join(""), /android-deferred/);
  });
});

test("the closing record keeps only allowlisted fields", () => {
  const dir = workdir();
  writeFileSync(join(dir, "status.json"), JSON.stringify({ action: "proceed", versionState: "absent", versionId: null, currentVersion: "3.1.0", highestListed: "3.1.0", otherAwaitingReview: [], raw: SECRET }));
  writeFileSync(join(dir, "submit.json"), JSON.stringify({ uploadUuid: UUID, validation: { valid: true }, versionId: 5555, token: SECRET }));
  writeFileSync(join(dir, "verified.json"), JSON.stringify({ sourceSha256: "b".repeat(64) }));
  const receipt = JSON.stringify(buildReceipt({ inputs: { mode: "submit", commit: COMMIT, version: "3.2.0", zipSha256: "a".repeat(64) }, dir, outcome: "failure" }));
  assert.ok(!receipt.includes(SECRET));
  assert.match(receipt, /"versionId":5555/);
});

// ---- the build job ----

test("the built files must carry the requested version, the listed manifest and, outside package-only, the approved fingerprint", () => {
  const bytes = xpi();
  const source = Buffer.from("source");
  const manifest = { version: "3.2.0", files: { [zipName("3.2.0")]: { sha256: sha256(bytes) }, [sourceName("3.2.0")]: { sha256: sha256(source) } } };
  const ok = { manifest, zipBytes: bytes, sourceBytes: source, inputs: { version: "3.2.0", zipSha256: "" }, androidDeferred: true };
  assert.equal(verifyBuilt(ok).digest, sha256(bytes));
  assert.equal(verifyBuilt({ ...ok, inputs: { version: "3.2.0", zipSha256: sha256(bytes) } }).sourceDigest, sha256(source));
  assert.throws(() => verifyBuilt({ ...ok, inputs: { version: "3.2.0", zipSha256: "1".repeat(64) } }), /not the approved/);
  assert.throws(() => verifyBuilt({ ...ok, manifest: { ...manifest, version: "3.1.0" } }), /says 3\.1\.0/);
  assert.throws(() => verifyBuilt({ ...ok, sourceBytes: Buffer.from("other") }), /source-3\.2\.0\.zip does not match/);
  const android = xpi({ android: true });
  assert.throws(() => verifyBuilt({ ...ok, zipBytes: android, manifest: { ...manifest, files: { ...manifest.files, [zipName("3.2.0")]: { sha256: sha256(android) } } } }), (e) => e.code === "android-deferred");
});

test("the build job builds only a commit on main and hands over exactly the package, the source and their sums", () => {
  const publicEnv = { VITE_SUPABASE_URL: "u", VITE_SUPABASE_ANON_KEY: "k", VITE_POSTHOG_KEY: "p", VITE_POSTHOG_HOST: "h" };
  const env = { ...RUN_ENV, ...publicEnv, RELEASE_MODE: "package-only", RELEASE_COMMIT: COMMIT, RELEASE_VERSION: "3.2.0", RELEASE_ZIP_SHA256: "", RELEASE_NOTES: "", RELEASE_CONFIRM_SUBMIT: "" };
  const fakeGit = ({ onMain = true, deferred = "true" } = {}) => (args) => {
    if (args[0] === "merge-base") {
      if (!onMain) throw new Error("not an ancestor");
      return "";
    }
    if (args[0] === "worktree" && args[1] === "add") {
      const dir = args[3];
      mkdirSync(join(dir, "packages/shared-types/src"), { recursive: true });
      mkdirSync(join(dir, "packages/ext-chromium"), { recursive: true });
      writeFileSync(join(dir, "packages/shared-types/src/entitlement.ts"), "export const PAID_TIER_ENABLED = true;\n");
      writeFileSync(join(dir, "packages/ext-chromium/wxt.config.ts"), `export const FIREFOX_ANDROID_RELEASE_DEFERRED = ${deferred};\n`);
      writeFileSync(join(dir, "version.json"), JSON.stringify({ extension: "3.2.0", apple: "3.2.0", appleBuild: 20, paidTier: true }));
    }
    return "";
  };
  const builds = [];
  const fakeBuild = ({ android = false } = {}) => ({ out, root, env: values }) => {
    builds.push({ root, values });
    mkdirSync(out, { recursive: true });
    const bytes = xpi({ android });
    const source = Buffer.from("source 3.2.0");
    writeFileSync(join(out, zipName("3.2.0")), bytes);
    writeFileSync(join(out, sourceName("3.2.0")), source);
    writeFileSync(join(out, "still-chrome-3.2.0.zip"), "chrome");
    const manifest = { version: "3.2.0", files: { [zipName("3.2.0")]: { sha256: sha256(bytes) }, [sourceName("3.2.0")]: { sha256: sha256(source) } } };
    writeFileSync(join(out, "SHA256SUMS.json"), JSON.stringify(manifest));
    return manifest;
  };
  const out = join(workdir(), "artifact");
  const result = runPackage({ env, out, build: fakeBuild(), git: fakeGit() });
  assert.equal(result.digest, sha256(xpi()));
  assert.deepEqual(readdirSync(out).sort(), ["SHA256SUMS.json", zipName("3.2.0"), sourceName("3.2.0")].sort());
  assert.deepEqual(builds[0].values, publicEnv);
  assert.throws(() => runPackage({ env, out, build: fakeBuild(), git: fakeGit({ onMain: false }) }), (e) => e.code === "commit-not-on-main");
  assert.throws(() => runPackage({ env, out, build: fakeBuild({ android: true }), git: fakeGit() }), (e) => e.code === "android-deferred");
  assert.equal(runPackage({ env, out, build: fakeBuild({ android: true }), git: fakeGit({ deferred: "false" }) }).androidDeferred, false);
  assert.throws(() => runPackage({ env, out, build: fakeBuild(), git: fakeGit({ deferred: "maybe" }) }), (e) => e.code === "android-deferral-unknown");
  assert.throws(() => runPackage({ env: { ...env, VITE_POSTHOG_KEY: "" }, out, build: fakeBuild(), git: fakeGit() }), (e) => e.code === "build-values-missing" && /firefox-release/.test(e.message));
  assert.throws(() => runPackage({ env: { ...env, RELEASE_MODE: "status", RELEASE_ZIP_SHA256: "2".repeat(64) }, out, build: fakeBuild(), git: fakeGit() }), (e) => e.code === "package-mismatch");
  assert.throws(() => runPackage({ env: { ...env, GITHUB_WORKFLOW_REF: RUN_ENV.GITHUB_WORKFLOW_REF.replace("firefox", "chrome") }, out, build: fakeBuild(), git: fakeGit() }), (e) => e.code === "run-context");
  assert.equal(builds.length, 4, "refusals before the build never start one");
  assert.ok(!existsSync(join(out, "still-chrome-3.2.0.zip")), "the Chrome package is never handed over");
});

// ---- sales admission ----

test("a Firefox submission is refused unless production's live sales policy admits firefox_desktop at that version", async () => {
  const versions = { extension: "3.2.0", apple: "3.2.0", appleBuild: 20, paidTier: true };
  const serve = (body, status = 200) => async () => new Response(JSON.stringify(body), { status });
  const only = onlyOption(["--only", "firefox_desktop=3.2.0"]);
  const policy = { environment: "production", revision: 7, salesEnabled: true, builds: [{ surface: "firefox_desktop", build: "3.2.0" }] };
  assert.deepEqual(await liveSalesProblems("https://project.example", versions, serve(policy), only), []);
  assert.deepEqual(await liveSalesProblems("https://project.example", versions, serve({ ...policy, builds: [{ surface: "chrome_desktop", build: "3.2.0" }] }), only), ["revision 7 does not admit firefox_desktop 3.2.0"]);
  assert.deepEqual(await liveSalesProblems("https://project.example", versions, serve({ ...policy, salesEnabled: false }), only), ["sales are off at revision 7"]);
  assert.deepEqual(await liveSalesProblems("https://project.example", versions, serve({}, 503), only), ["the policy function answered 503"]);
  assert.throws(() => onlyOption(["--only", "firefox_android=3.2.0"]), /selling surface/, "Firefox for Android is not a selling surface");
});

test("a read-back that omits the source field still succeeds and prints a note to check the Developer Hub", async () => {
  const { dir, digest, sourceDigest } = stagedPackage();
  writeFileSync(join(dir, "status.json"), JSON.stringify({ action: "proceed" }));
  const io = capture();
  const routes = submitRoutes({ readBack: { source: null } }).routes;
  assert.equal(await main(["submit", "--dir", dir], { env: storeEnv("submit", digest, sourceDigest), fetchImpl: fakeAmo(routes, { allowWrites: true }).fetchImpl, root: fakeRoot(), clientOptions, ...io.deps }), 0);
  assert.match(io.text(), /did not report the source archive/);
});
