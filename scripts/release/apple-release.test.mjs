// Tests for the Apple release scripts. No network: App Store Connect, GitHub and the production sales
// policy are in-memory fakes, and the global fetch is replaced with one that throws, so a forgotten
// injection fails loudly instead of reaching Apple. The signing key is generated per run.
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { loadRegistry } from "./customer-protection.mjs";
import { PRODUCTION_SUPABASE_ORIGIN } from "./access-trust.mjs";
import { checkEnvironmentProtection } from "./chrome-release.mjs";
import { checkInputs, checkRunContext, classifyBuildFailure, EXPECTED, KEY_REQUEST, keyPath, main, runArchiveScript } from "./apple-release.mjs";
import { ABSENT_ID, APP, AppleRefusal, checkWrite, createAscClient, decideSubmission, decideVersion, makeToken, MAX_TOKEN_SECONDS, redact } from "./apple-store.mjs";

const { privateKey: KEY_OBJECT, publicKey: PUBLIC_KEY } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const PRIVATE_KEY = KEY_OBJECT.export({ format: "pem", type: "pkcs8" }).toString();
const ISSUER = "11111111-2222-4333-8444-555555555555";
const KEY_ID = "TESTKEY123";
const VERSION = "3.1.3";
const BUILD = "18";
const NOTES = "Fixes and a lower price for nothing, in plain words.";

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

const BASE_ENV = Object.freeze({
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_SHA: "a".repeat(40),
  GITHUB_REF: "refs/heads/main",
  GITHUB_REPOSITORY: EXPECTED.repository,
  GITHUB_REPOSITORY_ID: EXPECTED.repositoryId,
  GITHUB_REPOSITORY_OWNER_ID: String(EXPECTED.ownerId),
  GITHUB_WORKFLOW_REF: `${EXPECTED.repository}/${EXPECTED.workflowPath}@${EXPECTED.ref}`,
  ASC_ISSUER_ID: ISSUER,
  ASC_KEY_ID: KEY_ID,
  ASC_PRIVATE_KEY: PRIVATE_KEY,
});

const submitEnv = (extra = {}) => ({
  ...BASE_ENV,
  RELEASE_MODE: "submit",
  RELEASE_VERSION: VERSION,
  RELEASE_BUILD: BUILD,
  RELEASE_PLATFORMS: "both",
  RELEASE_NOTES: NOTES,
  RELEASE_MAC_RELEASE: "manual",
  RELEASE_CONFIRM_SUBMIT: `submit ${VERSION}`,
  ...extra,
});

const uploadEnv = (extra = {}) => ({ ...BASE_ENV, RELEASE_MODE: "build-upload", RELEASE_VERSION: VERSION, RELEASE_BUILD: BUILD, RELEASE_PLATFORMS: "both", ...extra });

const PAID = { apple: VERSION, appleBuild: Number(BUILD), extension: "3.1.2", paidTier: true };
const abilitiesEnv = (extra = {}) => ({ ...uploadEnv(), RELEASE_MODE: "abilities", ...extra });
const workDir = () => mkdtempSync(join(tmpdir(), "apple-release-test-"));

// Endpoint templates, for the coverage test (which drives its own runs and passes `hits`).
const template = (method, path) =>
  `${method} ${path
    .replace(/^\/v1\/apps\/\d+/, "/v1/apps/{id}")
    .replace(/^\/v1\/(appStoreVersions|appStoreVersionLocalizations|reviewSubmissions)\/[^/]+/, "/v1/$1/{id}")}`;

/**
 * A small, stateful App Store Connect. It answers the documented paths with documented fields and
 * enforces "one open version per platform". `calls` records every request.
 */
function makeWorld({ iapState = "APPROVED", builds, versions = [], submissions = [], policyBuilds, salesEnabled = true, failSubmitOnce = false, roleRefused = false, absentAccepted = false, hits = null } = {}) {
  const state = {
    builds: builds ?? [
      { id: "build-ios-18", platform: "IOS", versionString: VERSION, buildNumber: BUILD, processingState: "VALID", expired: false, appStoreVersionId: null },
      { id: "build-mac-18", platform: "MAC_OS", versionString: VERSION, buildNumber: BUILD, processingState: "VALID", expired: false, appStoreVersionId: null },
    ],
    versions: versions.map((v) => ({ ...v })),
    localizations: {},
    phased: {},
    submissions: submissions.map((s) => ({ ...s, items: [...(s.items ?? [])] })),
    iaps: [
      { id: "iap-pro", productId: APP.iapProductId, name: "Still Pro", type: "NON_CONSUMABLE", state: iapState },
      { id: "iap-sync", productId: APP.historicalIapProductId, name: "Still Sync", type: "NON_CONSUMABLE", state: "DEVELOPER_REMOVED_FROM_SALE" },
    ],
    subscriptionGroups: [],
    subscriptions: [],
    omitOnSubmit: null,
    roleRefused,
    absentAccepted,
    policyBuilds: policyBuilds ?? [
      { surface: "apple_mobile_host", build: VERSION },
      { surface: "apple_macos_host", build: VERSION },
    ],
    salesEnabled,
    failSubmitOnce,
    environment: {
      name: "apple-release",
      id: 42,
      can_admins_bypass: false,
      protection_rules: [{ type: "branch_policy" }],
      deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
    },
    branches: { total_count: 1, branch_policies: [{ name: "main", type: "branch" }] },
  };
  for (const v of state.versions) state.localizations[v.id] ??= [{ id: `loc-${v.id}-en`, locale: "en-US", whatsNew: "old" }];
  const calls = [];
  let counter = 0;
  const json = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const versionResource = (v) => ({
    type: "appStoreVersions",
    id: v.id,
    attributes: { platform: v.platform, versionString: v.versionString, appVersionState: v.state, releaseType: v.releaseType, createdDate: v.createdDate ?? "2026-12-01T00:00:00Z" },
    relationships: { build: { data: v.buildId ? { type: "builds", id: v.buildId } : null } },
  });
  const buildIncluded = (id) => {
    const b = state.builds.find((x) => x.id === id);
    return b ? [{ type: "builds", id: b.id, attributes: { version: b.buildNumber } }] : [];
  };
  const buildResource = (b) => ({
    type: "builds",
    id: b.id,
    attributes: { version: b.buildNumber, processingState: b.processingState, expired: b.expired, uploadedDate: "2026-12-20T00:00:00Z" },
    relationships: { preReleaseVersion: { data: { type: "preReleaseVersions", id: `pre-${b.id}` } }, appStoreVersion: { data: b.appStoreVersionId ? { type: "appStoreVersions", id: b.appStoreVersionId } : null } },
  });
  const submissionResource = (s) => ({
    type: "reviewSubmissions",
    id: s.id,
    attributes: { platform: s.platform, state: s.state, submittedDate: s.submittedDate ?? null },
    relationships: { appStoreVersionForReview: { data: s.versionForReview ? { type: "appStoreVersions", id: s.versionForReview } : null } },
  });
  const list = (q, key) => (q.get(key) ? q.get(key).split(",") : null);

  function asc(method, path, q, body) {
    if (method === "GET" && path === `/v1/apps/${APP.id}`) return json(200, { data: { type: "apps", id: APP.id, attributes: { bundleId: APP.bundleId, name: "Still" } } });
    if (method === "GET" && path === `/v1/apps/${APP.id}/appStoreVersions`) {
      const platforms = list(q, "filter[platform]");
      const data = state.versions.filter((v) => !platforms || platforms.includes(v.platform));
      return json(200, { data: data.map(versionResource), included: data.flatMap((v) => buildIncluded(v.buildId)), links: {} });
    }
    if (method === "GET" && path === "/v1/builds") {
      const versionFilter = q.get("filter[version]");
      const pre = q.get("filter[preReleaseVersion.version]");
      const platform = q.get("filter[preReleaseVersion.platform]");
      const data = state.builds.filter((b) => (!versionFilter || b.buildNumber === versionFilter) && (!pre || b.versionString === pre) && (!platform || b.platform === platform));
      return json(200, { data: data.map(buildResource), included: data.map((b) => ({ type: "preReleaseVersions", id: `pre-${b.id}`, attributes: { version: b.versionString, platform: b.platform } })) });
    }
    if (method === "GET" && path === `/v1/apps/${APP.id}/inAppPurchasesV2`) {
      const ids = list(q, "filter[productId]");
      const data = state.iaps.filter((i) => !ids || ids.includes(i.productId));
      return json(200, { data: data.map((i) => ({ type: "inAppPurchases", id: i.id, attributes: { productId: i.productId, name: i.name, inAppPurchaseType: i.type, state: i.state, familySharable: false } })) });
    }
    if (method === "GET" && path === `/v1/apps/${APP.id}/subscriptionGroups`) return json(200, { data: state.subscriptionGroups.map((g) => ({ type: "subscriptionGroups", id: g.id, attributes: { referenceName: g.referenceName } })) });
    if (method === "POST" && path === "/v1/subscriptionGroups") {
      assert.equal(body.data.relationships.app.data.id, APP.id);
      state.subscriptionGroups.push({ id: "123", ...body.data.attributes });
      return json(201, { data: { id: "123" } });
    }
    if (method === "GET" && path === "/v1/subscriptionGroups/123/subscriptions")
      return json(200, { data: state.subscriptions.map((attributes, n) => ({ type: "subscriptions", id: String(n + 500), attributes })) });
    if (method === "POST" && path === "/v1/subscriptions") {
      assert.equal(body.data.relationships.group.data.id, "123");
      state.subscriptions.push({ ...body.data.attributes, state: "MISSING_METADATA" });
      return json(201, { data: { id: String(state.subscriptions.length + 499) } });
    }
    if (method === "POST" && path === "/v2/inAppPurchases") {
      assert.equal(body.data.relationships.app.data.id, APP.id);
      state.iaps.push({ id: "800", ...body.data.attributes, type: body.data.attributes.inAppPurchaseType, state: "MISSING_METADATA" });
      return json(201, { data: { id: "800" } });
    }
    if (method === "GET" && /^\/v1\/(subscriptions|subscriptionGroups)\/\d+\/versions$/.test(path)) {
      const id = path.split("/")[3];
      const sent = state.submissions.some(s => s.submittedDate && s.items.some(i => i.entityId === "version-" + id));
      return json(200, { data: [{ type: id === "123" ? "subscriptionGroupVersions" : "subscriptionVersions",
        id: "version-" + id, attributes: { state: sent ? "WAITING_FOR_REVIEW" : "PREPARE_FOR_SUBMISSION" } }] });
    }
    if (method === "PATCH" && path === `/v1/subscriptionGroups/${ABSENT_ID}`) return state.absentAccepted ? json(200, { data: {} }) : state.roleRefused ? json(403, { errors: [{ code: "FORBIDDEN_ERROR", title: "role" }] }) : json(404, { errors: [{ code: "NOT_FOUND", title: "no such group" }] });
    if (method === "GET" && path === "/v1/reviewSubmissions") {
      assert.equal(q.get("filter[app]"), APP.id);
      const states = list(q, "filter[state]");
      const platforms = list(q, "filter[platform]");
      const data = state.submissions.filter((s) => (!states || states.includes(s.state)) && (!platforms || platforms.includes(s.platform)));
      return json(200, { data: data.map(submissionResource) });
    }
    let m;
    if ((m = /^\/v1\/reviewSubmissions\/([^/]+)\/items$/.exec(path)) && method === "GET") {
      // Relationship linkage appears only for the relationships asked for in include, as Apple serves it.
      const s = state.submissions.find((x) => x.id === m[1]);
      const asked = list(q, "include") ?? [];
      const kinds = { 6: ["appStoreVersion", "appStoreVersions"], 17: ["inAppPurchaseVersion", "inAppPurchaseVersions"], 18: ["subscriptionVersion", "subscriptionVersions"], 19: ["subscriptionGroupVersion", "subscriptionGroupVersions"] };
      const data = s.items.map((i, n) => {
        const [name, type] = kinds[i.typeCode];
        return {
          type: "reviewSubmissionItems",
          id: i.opaque ? `opaque-item-${n}` : Buffer.from(`${s.id}|${i.typeCode}|${i.entityId}`).toString("base64"),
          attributes: { state: "READY_FOR_REVIEW" },
          relationships: asked.includes(name) ? { [name]: { data: { type, id: i.entityId } } } : {},
        };
      });
      return json(200, { data });
    }
    if ((m = /^\/v1\/reviewSubmissions\/([^/]+)$/.exec(path))) {
      const s = state.submissions.find((x) => x.id === m[1]);
      if (method === "GET") return json(200, { data: submissionResource(s) });
      if (method === "PATCH") {
        assert.deepEqual(body, { data: { type: "reviewSubmissions", id: s.id, attributes: { submitted: true } } });
        if (state.failSubmitOnce) {
          state.failSubmitOnce = false;
          return json(500, { errors: [{ code: "UNEXPECTED_ERROR", title: "try again" }] });
        }
        s.state = "WAITING_FOR_REVIEW";
        s.submittedDate = "2026-12-21T12:00:00Z";
        for (const sub of state.subscriptions) sub.state = "WAITING_FOR_REVIEW";
        s.items = s.items.filter(i => i.entityId !== state.omitOnSubmit);
        for (const item of s.items) {
          const v = state.versions.find((x) => x.id === item.entityId);
          if (v) v.state = "WAITING_FOR_REVIEW";
        }
        return json(200, { data: submissionResource(s) });
      }
    }
    if (method === "POST" && path === "/v1/appStoreVersions") {
      const { attributes, relationships } = body.data;
      assert.equal(relationships.app.data.id, APP.id);
      if (state.versions.some((v) => v.platform === attributes.platform && ["PREPARE_FOR_SUBMISSION", "READY_FOR_REVIEW", "WAITING_FOR_REVIEW"].includes(v.state))) return json(409, { errors: [{ code: "STATE_ERROR", title: "open version" }] });
      const v = { id: `ver-${attributes.platform}-${++counter}`, platform: attributes.platform, versionString: attributes.versionString, state: "PREPARE_FOR_SUBMISSION", releaseType: attributes.releaseType, buildId: relationships.build?.data?.id ?? null };
      state.versions.push(v);
      state.builds.find((b) => b.id === v.buildId).appStoreVersionId = v.id;
      state.localizations[v.id] = [
        { id: `loc-${v.id}-en`, locale: "en-US", whatsNew: "" },
        { id: `loc-${v.id}-de`, locale: "de-DE", whatsNew: "" },
      ];
      return json(201, { data: versionResource(v) });
    }
    if ((m = /^\/v1\/appStoreVersions\/([^/]+)\/relationships\/build$/.exec(path)) && method === "PATCH") {
      const v = state.versions.find((x) => x.id === m[1]);
      v.buildId = body.data.id;
      state.builds.find((b) => b.id === v.buildId).appStoreVersionId = v.id;
      return json(204);
    }
    if ((m = /^\/v1\/appStoreVersions\/([^/]+)\/appStoreVersionLocalizations$/.exec(path)) && method === "GET")
      return json(200, { data: state.localizations[m[1]].map((l) => ({ type: "appStoreVersionLocalizations", id: l.id, attributes: { locale: l.locale, whatsNew: l.whatsNew } })) });
    if ((m = /^\/v1\/appStoreVersions\/([^/]+)\/appStoreVersionPhasedRelease$/.exec(path)) && method === "GET") {
      const p = state.phased[m[1]];
      return json(200, { data: p ? { type: "appStoreVersionPhasedReleases", id: `phased-${m[1]}`, attributes: { phasedReleaseState: p } } : null });
    }
    if ((m = /^\/v1\/appStoreVersions\/([^/]+)$/.exec(path))) {
      const v = state.versions.find((x) => x.id === m[1]);
      if (method === "GET") return json(200, { data: versionResource(v), included: buildIncluded(v.buildId) });
      if (method === "PATCH") {
        Object.assign(v, { releaseType: body.data.attributes.releaseType ?? v.releaseType });
        return json(200, { data: versionResource(v) });
      }
    }
    if ((m = /^\/v1\/appStoreVersionLocalizations\/([^/]+)$/.exec(path)) && method === "PATCH") {
      const loc = Object.values(state.localizations).flat().find((l) => l.id === m[1]);
      loc.whatsNew = body.data.attributes.whatsNew;
      return json(200, { data: { type: "appStoreVersionLocalizations", id: loc.id, attributes: { whatsNew: loc.whatsNew } } });
    }
    if (method === "POST" && path === "/v1/appStoreVersionPhasedReleases") {
      state.phased[body.data.relationships.appStoreVersion.data.id] = body.data.attributes.phasedReleaseState;
      return json(201, { data: { type: "appStoreVersionPhasedReleases", id: "phased-new", attributes: body.data.attributes } });
    }
    if (method === "POST" && path === "/v1/reviewSubmissions") {
      const s = { id: `sub-${body.data.attributes.platform}-${++counter}`, platform: body.data.attributes.platform, state: "READY_FOR_REVIEW", submittedDate: null, items: [] };
      state.submissions.push(s);
      return json(201, { data: submissionResource(s) });
    }
    if (method === "POST" && path === "/v1/reviewSubmissionItems") {
      const s = state.submissions.find((x) => x.id === body.data.relationships.reviewSubmission.data.id);
      const { subscriptionVersion, subscriptionGroupVersion } = body.data.relationships;
      if (subscriptionVersion || subscriptionGroupVersion) {
        s.items.push({ typeCode: subscriptionVersion ? 18 : 19, entityId: (subscriptionVersion ?? subscriptionGroupVersion).data.id });
        return json(201, { data: { type: "reviewSubmissionItems", id: "subscription-item" } });
      }
      s.items.push({ typeCode: 6, entityId: body.data.relationships.appStoreVersion.data.id });
      s.versionForReview = body.data.relationships.appStoreVersion.data.id;
      // Apple: added to a submission, not yet sent.
      state.versions.find((v) => v.id === s.versionForReview).state = "READY_FOR_REVIEW";
      return json(201, { data: { type: "reviewSubmissionItems", id: "item-new" } });
    }
    return json(404, { errors: [{ code: "NOT_FOUND", title: `no fake for ${method} ${path}` }] });
  }

  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, host: url.host, path: url.pathname, query: Object.fromEntries(url.searchParams), body, auth: init.headers?.Authorization ?? null });
    if (`${url.protocol}//${url.host}` === PRODUCTION_SUPABASE_ORIGIN) {
      assert.equal(url.pathname, "/functions/v1/product-policy");
      return json(200, { environment: "production", revision: 9, salesEnabled: state.salesEnabled, builds: state.policyBuilds });
    }
    if (url.host === "api.github.com") {
      if (url.pathname.endsWith("/environments/apple-release")) return json(200, state.environment);
      if (url.pathname.endsWith("/deployment-branch-policies")) return json(200, state.branches);
      return json(404, {});
    }
    assert.equal(url.host, "api.appstoreconnect.apple.com", `unexpected host ${url.host}`);
    assert.match(init.headers.Authorization, /^Bearer eyJ[\w-]+\.[\w-]+\.[\w-]+$/);
    assert.equal(init.redirect, "error");
    hits?.add(template(method, url.pathname));
    return asc(method, url.pathname, url.searchParams, body);
  };
  const ascCalls = () => calls.filter((c) => c.host === "api.appstoreconnect.apple.com");
  const writes = () => ascCalls().filter((c) => c.method !== "GET");
  return { state, calls, ascCalls, writes, fetchImpl };
}

async function run(argv, { env, world, versions = PAID, ...deps }) {
  const out = [];
  const err = [];
  const code = await main(argv, { env, fetchImpl: world.fetchImpl, versions, stdout: (s) => out.push(s), stderr: (s) => err.push(s), ...deps });
  return { code, out: out.join(""), err: err.join("") };
}

// ── Token ───────────────────────────────────────────────────────────────────────────────────────

test("the token is an ES256 JWT with kid, iss, aud appstoreconnect-v1 and a lifetime of at most 20 minutes", () => {
  const now = Date.UTC(2026, 11, 21, 12, 0, 0);
  const token = makeToken({ issuerId: ISSUER, keyId: KEY_ID, privateKey: PRIVATE_KEY, now });
  const [h, p, s] = token.split(".");
  const header = JSON.parse(Buffer.from(h, "base64url"));
  const payload = JSON.parse(Buffer.from(p, "base64url"));
  assert.deepEqual(header, { alg: "ES256", kid: KEY_ID, typ: "JWT" });
  assert.deepEqual(Object.keys(payload).sort(), ["aud", "exp", "iat", "iss"]);
  assert.equal(payload.iss, ISSUER);
  assert.equal(payload.aud, "appstoreconnect-v1");
  assert.equal(payload.iat, now / 1000);
  assert.ok(payload.exp - payload.iat <= MAX_TOKEN_SECONDS && payload.exp > payload.iat);
  const signature = Buffer.from(s, "base64url");
  assert.equal(signature.length, 64, "raw r||s, not DER");
  assert.ok(verify("sha256", Buffer.from(`${h}.${p}`), { key: PUBLIC_KEY, dsaEncoding: "ieee-p1363" }, signature));
});

test("the token refuses a long lifetime, a malformed key ID or issuer, and a key that is not P-256", () => {
  const base = { issuerId: ISSUER, keyId: KEY_ID, privateKey: PRIVATE_KEY };
  assert.throws(() => makeToken({ ...base, lifetimeSeconds: 1201 }), (e) => e.code === "key-invalid");
  assert.throws(() => makeToken({ ...base, keyId: "short" }), (e) => e.code === "key-invalid");
  assert.throws(() => makeToken({ ...base, issuerId: "not-a-uuid" }), (e) => e.code === "key-invalid");
  assert.throws(() => makeToken({ ...base, privateKey: "" }), (e) => e.code === "key-invalid");
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  assert.throws(() => makeToken({ ...base, privateKey: rsa }), (e) => e.code === "key-invalid");
  // A secret pasted with literal \n sequences still works.
  assert.ok(makeToken({ ...base, privateKey: PRIVATE_KEY.trim().replace(/\n/g, "\\n") }).startsWith("eyJ"));
});

test("redact removes tokens, bearer headers and private keys", () => {
  const token = makeToken({ issuerId: ISSUER, keyId: KEY_ID, privateKey: PRIVATE_KEY });
  const text = redact(`a ${token} b Bearer ${token} c ${PRIVATE_KEY} d`, []);
  assert.ok(!text.includes(token) && !text.includes("BEGIN PRIVATE KEY") && !text.includes(PRIVATE_KEY.split("\n")[1]));
});

// ── Inputs, run context and environment ─────────────────────────────────────────────────────────

test("inputs: submit needs version, build, notes and the typed confirmation; extras belong to their modes", () => {
  assert.deepEqual(checkInputs(submitEnv()).platforms, ["IOS", "MAC_OS"]);
  assert.deepEqual(checkInputs(submitEnv({ RELEASE_PLATFORMS: "macos" })).platforms, ["MAC_OS"]);
  const bad = [
    { RELEASE_CONFIRM_SUBMIT: "submit 3.1.2" },
    { RELEASE_NOTES: "  " },
    { RELEASE_NOTES: "x".repeat(4001) },
    { RELEASE_NOTES: "bell\u0007 in the notes" },
    { RELEASE_VERSION: "3.1.3-beta", RELEASE_CONFIRM_SUBMIT: "submit 3.1.3-beta" },
    { RELEASE_BUILD: "018" },
    { RELEASE_BUILD: "" },
    { RELEASE_PLATFORMS: "tvos" },
    { RELEASE_MAC_RELEASE: "phased" },
    { RELEASE_IAP_PLAN: "{}" },
  ];
  for (const extra of bad) assert.throws(() => checkInputs(submitEnv(extra)), (e) => e.code === "input-invalid", JSON.stringify(extra));
  assert.throws(() => checkInputs({ RELEASE_MODE: "status", RELEASE_CONFIRM_SUBMIT: "submit 3.1.3" }), (e) => e.code === "input-invalid");
  assert.throws(() => checkInputs({ RELEASE_MODE: "iap-plan", RELEASE_IAP_PLAN: "not json" }), (e) => e.code === "input-invalid");
  assert.throws(() => checkInputs({ RELEASE_MODE: "release" }), (e) => e.code === "input-invalid");
  assert.equal(checkInputs({ RELEASE_MODE: "status" }).mode, "status");
});

test("a run that is not the release-apple workflow on main refuses before any request", async () => {
  for (const extra of [{ GITHUB_REF: "refs/heads/feature" }, { GITHUB_EVENT_NAME: "push" }, { GITHUB_WORKFLOW_REF: `${EXPECTED.repository}/.github/workflows/other.yml@refs/heads/main` }, { GITHUB_REPOSITORY_ID: "1" }]) {
    assert.throws(() => checkRunContext({ ...BASE_ENV, ...extra }), (e) => e.code === "run-context");
    for (const command of ["status", "protection"]) {
      const world = makeWorld();
      const result = await run([command, ...(command === "status" ? ["--dir", workDir()] : [])], { env: { ...BASE_ENV, RELEASE_MODE: "status", ...extra }, world });
      assert.equal(result.code, 1);
      assert.match(result.err, /STOP \(run-context\)/);
      assert.equal(world.calls.length, 0);
    }
  }
});

test("protection: a custom branch policy listing exactly main, no admin bypass, the apple-release environment", async () => {
  const env = { ...BASE_ENV, RELEASE_MODE: "status", GH_TOKEN: "ghs_testtoken" };
  assert.equal((await run(["protection"], { env, world: makeWorld() })).code, 0);
  const cases = [
    (w) => (w.state.environment.can_admins_bypass = true),
    (w) => (w.state.environment.name = "chrome-release"),
    (w) => (w.state.branches = { total_count: 2, branch_policies: [{ name: "main" }, { name: "dev" }] }),
    (w) => (w.state.environment.protection_rules = [{ type: "required_reviewers", reviewers: [{ type: "User", reviewer: { id: 1 } }] }]),
    // Protected-branches mode: Chrome accepts it (Google's trust narrows it to main); Apple's key has no such second check.
    (w) => (w.state.environment.deployment_branch_policy = { protected_branches: true, custom_branch_policies: false }),
    (w) => (w.state.branches = { total_count: 1, branch_policies: [{ name: "main", type: "tag" }] }),
  ];
  for (const breakIt of cases) {
    const world = makeWorld();
    breakIt(world);
    const result = await run(["protection"], { env, world });
    assert.equal(result.code, 1);
    assert.match(result.err, /STOP \(protection\)/);
    assert.ok(!result.err.includes("ghs_testtoken"));
  }
});

test("the strict protection check is Apple's alone; Chrome and Firefox keep accepting protected branches", () => {
  const environment = { name: "apple-release", id: 42, can_admins_bypass: false, protection_rules: [], deployment_branch_policy: { protected_branches: true, custom_branch_policies: false } };
  assert.deepEqual(checkEnvironmentProtection({ environment }, "apple-release"), []);
  assert.deepEqual(checkEnvironmentProtection({ environment }, "apple-release", { requireMainOnly: true }), ["deployment-branches-not-main-only"]);
  const mainOnly = { ...environment, deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } };
  assert.deepEqual(checkEnvironmentProtection({ environment: mainOnly, branches: { total_count: 1, branch_policies: [{ name: "main", type: "branch" }] } }, "apple-release", { requireMainOnly: true }), []);
});

// ── Status ──────────────────────────────────────────────────────────────────────────────────────

test("status reads versions, builds, the Still Pro purchase and open submissions, and never writes", async () => {
  const world = makeWorld({
    versions: [{ id: "ver-old", platform: "IOS", versionString: "3.1.0", state: "READY_FOR_DISTRIBUTION", releaseType: "AFTER_APPROVAL", buildId: "build-ios-18" }],
    submissions: [{ id: "sub-open", platform: "MAC_OS", state: "WAITING_FOR_REVIEW", submittedDate: "2026-12-20T00:00:00Z" }],
  });
  const dir = workDir();
  const result = await run(["status", "--dir", dir], { env: { ...BASE_ENV, RELEASE_MODE: "status" }, world });
  assert.equal(result.code, 0, result.err);
  assert.equal(world.writes().length, 0);
  assert.match(result.out, /IOS version 3\.1\.0: READY_FOR_DISTRIBUTION, release AFTER_APPROVAL, build 18/);
  assert.match(result.out, /MAC_OS build 3\.1\.3 \(18\): VALID/);
  assert.match(result.out, /In-app purchase still_pro_v3: APPROVED/);
  assert.match(result.out, /Open review submission sub-open \(MAC_OS\): WAITING_FOR_REVIEW/);
  assert.ok(!result.out.includes(PRIVATE_KEY.split("\n")[1]) && !result.out.includes("eyJ"));
  const status = JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
  assert.equal(status.bundleId, APP.bundleId);
  const versionsCall = world.ascCalls().find((c) => c.path.endsWith("/appStoreVersions"));
  assert.equal(versionsCall.query["filter[platform]"], "IOS,MAC_OS");
  assert.equal(versionsCall.query.include, "build");
  assert.equal((await run(["receipt", "--dir", dir], { env: { ...BASE_ENV, RELEASE_MODE: "status", JOB_STATUS: "success" }, world })).code, 0);
  const receipt = readFileSync(join(dir, "receipt.json"), "utf8");
  assert.ok(!receipt.includes(PRIVATE_KEY.split("\n")[1]) && !receipt.includes(ISSUER));
  rmSync(dir, { recursive: true, force: true });
});

// ── Submit ──────────────────────────────────────────────────────────────────────────────────────

test("submit creates both versions, attaches the build, sets notes and release, submits and reads back", async () => {
  const world = makeWorld();
  const dir = workDir();
  const result = await run(["submit", "--dir", dir], { env: submitEnv(), world });
  assert.equal(result.code, 0, result.err);
  const writes = world.writes().map((c) => `${c.method} ${template(c.method, c.path).split(" ")[1]}`);
  assert.deepEqual(writes, [
    "POST /v1/appStoreVersions",
    "PATCH /v1/appStoreVersionLocalizations/{id}",
    "PATCH /v1/appStoreVersionLocalizations/{id}",
    "POST /v1/appStoreVersionPhasedReleases",
    "POST /v1/reviewSubmissions",
    "POST /v1/reviewSubmissionItems",
    "PATCH /v1/reviewSubmissions/{id}",
    "POST /v1/appStoreVersions",
    "PATCH /v1/appStoreVersionLocalizations/{id}",
    "PATCH /v1/appStoreVersionLocalizations/{id}",
    "POST /v1/reviewSubmissions",
    "POST /v1/reviewSubmissionItems",
    "PATCH /v1/reviewSubmissions/{id}",
  ]);
  const created = world.writes().filter((c) => c.path === "/v1/appStoreVersions");
  assert.deepEqual(created.map((c) => [c.body.data.attributes.platform, c.body.data.attributes.versionString, c.body.data.attributes.releaseType, c.body.data.relationships.build.data.id]), [
    ["IOS", VERSION, "AFTER_APPROVAL", "build-ios-18"],
    ["MAC_OS", VERSION, "MANUAL", "build-mac-18"],
  ]);
  assert.deepEqual(world.writes().find((c) => c.path === "/v1/appStoreVersionPhasedReleases").body.data.attributes, { phasedReleaseState: "INACTIVE" });
  for (const loc of Object.values(world.state.localizations).flat()) assert.equal(loc.whatsNew, NOTES);
  assert.deepEqual(world.state.versions.map((v) => [v.platform, v.state, v.buildId]), [
    ["IOS", "WAITING_FOR_REVIEW", "build-ios-18"],
    ["MAC_OS", "WAITING_FOR_REVIEW", "build-mac-18"],
  ]);
  // The sales policy was asked before the first App Store Connect request.
  const firstPolicy = world.calls.findIndex((c) => c.path === "/functions/v1/product-policy");
  const firstAsc = world.calls.findIndex((c) => c.host === "api.appstoreconnect.apple.com");
  assert.ok(firstPolicy >= 0 && firstPolicy < firstAsc);
  // No write ever touched a purchase.
  assert.ok(world.writes().every((c) => !/inAppPurchase/i.test(c.path)));
  const record = JSON.parse(readFileSync(join(dir, "submit.json"), "utf8"));
  assert.deepEqual(record.platforms.map((p) => [p.platform, p.readBack.versionState, p.readBack.buildNumber, p.readBack.submissionState]), [
    ["IOS", "WAITING_FOR_REVIEW", BUILD, "WAITING_FOR_REVIEW"],
    ["MAC_OS", "WAITING_FOR_REVIEW", BUILD, "WAITING_FOR_REVIEW"],
  ]);
  assert.equal(record.iapStateAfter, "APPROVED");

  // A second run finds both already submitted with this build and writes nothing.
  const before = world.writes().length;
  const again = await run(["submit", "--dir", workDir()], { env: submitEnv(), world });
  assert.equal(again.code, 0, again.err);
  assert.equal(world.writes().length, before);
  assert.match(again.out, /already WAITING_FOR_REVIEW with this build/);

  assert.equal((await run(["receipt", "--dir", dir], { env: submitEnv({ JOB_STATUS: "success" }), world })).code, 0);
  const receipt = JSON.parse(readFileSync(join(dir, "receipt.json"), "utf8"));
  assert.equal(receipt.submit.platforms.length, 2);
  assert.ok(!JSON.stringify(receipt).includes(NOTES), "release notes stay out of the receipt");
  rmSync(dir, { recursive: true, force: true });
});

test("submit with automatic Mac release on Mac only sets AFTER_APPROVAL and no phased release", async () => {
  const world = makeWorld();
  const result = await run(["submit", "--dir", workDir()], { env: submitEnv({ RELEASE_PLATFORMS: "macos", RELEASE_MAC_RELEASE: "automatic" }), world });
  assert.equal(result.code, 0, result.err);
  assert.equal(world.writes().find((c) => c.path === "/v1/appStoreVersions").body.data.attributes.releaseType, "AFTER_APPROVAL");
  assert.ok(!world.writes().some((c) => c.path === "/v1/appStoreVersionPhasedReleases"));
  const policyCall = world.calls.find((c) => c.path === "/functions/v1/product-policy");
  assert.ok(policyCall);
});

test("submit reuses the editable version: switches the build and release type, keeps notes already set", async () => {
  const world = makeWorld({
    versions: [{ id: "ver-ios", platform: "IOS", versionString: VERSION, state: "PREPARE_FOR_SUBMISSION", releaseType: "MANUAL", buildId: "build-ios-17" }],
    builds: [
      { id: "build-ios-17", platform: "IOS", versionString: VERSION, buildNumber: "17", processingState: "VALID", expired: false, appStoreVersionId: "ver-ios" },
      { id: "build-ios-18", platform: "IOS", versionString: VERSION, buildNumber: BUILD, processingState: "VALID", expired: false, appStoreVersionId: null },
    ],
  });
  world.state.localizations["ver-ios"] = [{ id: "loc-en", locale: "en-US", whatsNew: NOTES }];
  world.state.phased["ver-ios"] = "INACTIVE";
  const result = await run(["submit", "--dir", workDir()], { env: submitEnv({ RELEASE_PLATFORMS: "ios" }), world });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(
    world.writes().map((c) => `${c.method} ${c.path}`),
    ["PATCH /v1/appStoreVersions/ver-ios", "PATCH /v1/appStoreVersions/ver-ios/relationships/build", "POST /v1/reviewSubmissions", "POST /v1/reviewSubmissionItems", `PATCH /v1/reviewSubmissions/${world.state.submissions[0].id}`],
  );
  assert.deepEqual(world.writes()[0].body, { data: { type: "appStoreVersions", id: "ver-ios", attributes: { releaseType: "AFTER_APPROVAL" } } });
  assert.deepEqual(world.writes()[1].body, { data: { type: "builds", id: "build-ios-18" } });
});

test("submit reuses an empty unsubmitted draft submission, and refuses one that holds another item", async () => {
  const empty = makeWorld({ submissions: [{ id: "sub-draft", platform: "IOS", state: "READY_FOR_REVIEW", submittedDate: null }] });
  const ok = await run(["submit", "--dir", workDir()], { env: submitEnv({ RELEASE_PLATFORMS: "ios" }), world: empty });
  assert.equal(ok.code, 0, ok.err);
  assert.ok(!empty.writes().some((c) => c.path === "/v1/reviewSubmissions" && c.method === "POST"));
  assert.ok(empty.writes().some((c) => c.path === "/v1/reviewSubmissions/sub-draft" && c.method === "PATCH"));

  // A draft holding the in-app purchase (type 17): the July 2026 split. Refuse, change nothing.
  const split = makeWorld({ submissions: [{ id: "sub-iap", platform: "IOS", state: "READY_FOR_REVIEW", submittedDate: null, items: [{ typeCode: 17, entityId: "iap-pro" }] }] });
  const refused = await run(["submit", "--dir", workDir()], { env: submitEnv({ RELEASE_PLATFORMS: "ios" }), world: split });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /STOP \(draft-submission-has-other-items\)/);
  assert.equal(split.writes().length, 0);
});

test("a send that failed leaves the version READY_FOR_REVIEW; the rerun sends that draft, and only a sent version reads back green", async () => {
  const world = makeWorld({ failSubmitOnce: true });
  const first = await run(["submit", "--dir", workDir()], { env: submitEnv({ RELEASE_PLATFORMS: "ios" }), world });
  assert.equal(first.code, 1);
  assert.match(first.err, /STOP \(asc-error\)/);
  const [draft] = world.state.submissions;
  assert.deepEqual([world.state.versions[0].state, draft.state, draft.submittedDate], ["READY_FOR_REVIEW", "READY_FOR_REVIEW", null]);

  const before = world.writes().length;
  const dir = workDir();
  const again = await run(["submit", "--dir", dir], { env: submitEnv({ RELEASE_PLATFORMS: "ios" }), world });
  assert.equal(again.code, 0, again.err);
  assert.deepEqual(world.writes().slice(before).map((c) => `${c.method} ${c.path}`), [`PATCH /v1/reviewSubmissions/${draft.id}`], "the rerun only sends the draft");
  const items = world.ascCalls().find((c) => c.path === `/v1/reviewSubmissions/${draft.id}/items`);
  assert.equal(items.query.include, "appStoreVersion");
  const record = JSON.parse(readFileSync(join(dir, "submit.json"), "utf8"));
  assert.deepEqual([record.platforms[0].action, record.platforms[0].readBack.versionState, record.platforms[0].readBack.submissionState], ["send", "WAITING_FOR_REVIEW", "WAITING_FOR_REVIEW"]);
});

test("a READY_FOR_REVIEW version is refused, with no write, when no draft holds it or its notes differ", async () => {
  const ready = () => ({
    versions: [{ id: "ver-ios", platform: "IOS", versionString: VERSION, state: "READY_FOR_REVIEW", releaseType: "AFTER_APPROVAL", buildId: "build-ios-18" }],
    builds: [{ id: "build-ios-18", platform: "IOS", versionString: VERSION, buildNumber: BUILD, processingState: "VALID", expired: false, appStoreVersionId: "ver-ios" }],
  });
  // No unsent submission at all: before, this read back as done with nothing sent.
  const orphan = makeWorld(ready());
  const refused = await run(["submit", "--dir", workDir()], { env: submitEnv({ RELEASE_PLATFORMS: "ios" }), world: orphan });
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.err, /STOP \(ready-version-without-draft\)/);
  assert.equal(orphan.writes().length, 0);

  const differs = makeWorld({ ...ready(), submissions: [{ id: "sub-draft", platform: "IOS", state: "READY_FOR_REVIEW", submittedDate: null, versionForReview: "ver-ios", items: [{ typeCode: 6, entityId: "ver-ios" }] }] });
  differs.state.phased["ver-ios"] = "INACTIVE";
  const stopped = await run(["submit", "--dir", workDir()], { env: submitEnv({ RELEASE_PLATFORMS: "ios" }), world: differs });
  assert.equal(stopped.code, 1, stopped.out);
  assert.match(stopped.err, /STOP \(ready-version-differs\)/);
  assert.equal(differs.writes().length, 0);
});

test("a new version never reuses a draft holding an item that is not proven to be it", async () => {
  // One purchase item whose id does not decode: before, this draft was reused as if it held the
  // version, the version item was never added and the purchase was sent alone.
  const world = makeWorld({ submissions: [{ id: "sub-iap", platform: "IOS", state: "READY_FOR_REVIEW", submittedDate: null, items: [{ typeCode: 17, entityId: "iap-pro", opaque: true }] }] });
  const result = await run(["submit", "--dir", workDir()], { env: submitEnv({ RELEASE_PLATFORMS: "ios" }), world });
  assert.equal(result.code, 1, result.out);
  assert.match(result.err, /STOP \(draft-submission-has-other-items\)/);
  assert.equal(world.writes().length, 0);
});

const refusalCases = [
  ["a version the production sales list does not admit", { policyBuilds: [{ surface: "apple_mobile_host", build: "3.1.0" }] }, "sales-not-admitted", { noAsc: true }],
  ["sales switched off", { salesEnabled: false }, "sales-not-admitted", { noAsc: true }],
  ["a build still processing", { builds: [{ id: "b", platform: "IOS", versionString: VERSION, buildNumber: BUILD, processingState: "PROCESSING", expired: false }, { id: "m", platform: "MAC_OS", versionString: VERSION, buildNumber: BUILD, processingState: "VALID", expired: false }] }, "build-not-processed"],
  ["an expired build", { builds: [{ id: "b", platform: "IOS", versionString: VERSION, buildNumber: BUILD, processingState: "VALID", expired: true }, { id: "m", platform: "MAC_OS", versionString: VERSION, buildNumber: BUILD, processingState: "VALID", expired: false }] }, "build-expired"],
  ["a missing Mac build", { builds: [{ id: "b", platform: "IOS", versionString: VERSION, buildNumber: BUILD, processingState: "VALID", expired: false }] }, "build-missing"],
  ["Still Pro waiting for review", { iapState: "WAITING_FOR_REVIEW" }, "iap-not-approved"],
  ["Still Pro ready to submit", { iapState: "READY_TO_SUBMIT" }, "iap-not-approved"],
  ["another version open on iOS", { versions: [{ id: "v-other", platform: "IOS", versionString: "3.1.2", state: "PREPARE_FOR_SUBMISSION", releaseType: "MANUAL", buildId: null }] }, "other-version-open"],
  ["this version in review with another build", { versions: [{ id: "v-same", platform: "IOS", versionString: VERSION, state: "WAITING_FOR_REVIEW", releaseType: "AFTER_APPROVAL", buildId: "b-old" }], builds: [{ id: "b-old", platform: "IOS", versionString: VERSION, buildNumber: "17", processingState: "VALID", expired: false }, { id: "b", platform: "IOS", versionString: VERSION, buildNumber: BUILD, processingState: "VALID", expired: false }, { id: "m", platform: "MAC_OS", versionString: VERSION, buildNumber: BUILD, processingState: "VALID", expired: false }] }, "version-has-other-build"],
  ["a submission already waiting on Mac", { submissions: [{ id: "s", platform: "MAC_OS", state: "WAITING_FOR_REVIEW", submittedDate: "2026-12-20T00:00:00Z" }] }, "submission-open"],
];

for (const [name, worldOptions, code, { noAsc = false } = {}] of refusalCases) {
  test(`submit refuses ${name} and writes nothing`, async () => {
    const world = makeWorld(worldOptions);
    const result = await run(["submit", "--dir", workDir()], { env: submitEnv(), world });
    assert.equal(result.code, 1, result.out);
    assert.match(result.err, new RegExp(`STOP \\(${code}\\)`));
    assert.equal(world.writes().length, 0);
    if (noAsc) assert.equal(world.ascCalls().length, 0, "no App Store Connect request before the sales check passes");
  });
}

test("the sales check asks production even when version.json's paidTier is false, in sales, submit and build-check", async () => {
  const free = { ...PAID, paidTier: false };
  const unlisted = { policyBuilds: [{ surface: "apple_mobile_host", build: "3.1.0" }, { surface: "apple_macos_host", build: "3.1.0" }] };
  for (const [argv, env] of [
    [["sales"], submitEnv()],
    [["submit", "--dir", workDir()], submitEnv()],
    [["sales"], uploadEnv()],
    [["build-check", "--dir", workDir()], uploadEnv()],
  ]) {
    const world = makeWorld(unlisted);
    const result = await run(argv, { env, world, versions: free });
    assert.equal(result.code, 1, `${argv[0]}: ${result.out}`);
    assert.match(result.err, /STOP \(sales-not-admitted\)/);
    assert.ok(world.calls.some((c) => c.path === "/functions/v1/product-policy"), "production was asked");
    assert.equal(world.ascCalls().length, 0, "no App Store Connect request");
  }
  const listed = makeWorld();
  const ok = await run(["sales"], { env: submitEnv(), world: listed, versions: free });
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /production admits/);
});

test("submit refuses outside main even with every other input right", async () => {
  const world = makeWorld();
  const result = await run(["submit", "--dir", workDir()], { env: submitEnv({ GITHUB_REF: "refs/heads/claude/x" }), world });
  assert.equal(result.code, 1);
  assert.equal(world.calls.length, 0);
});

// ── In-app purchase plan ────────────────────────────────────────────────────────────────────────

test("iap-plan lists purchases and runs the customer-protection check, reading only", async () => {
  const env = { ...BASE_ENV, RELEASE_MODE: "iap-plan" };
  const none = makeWorld();
  const listed = await run(["iap-plan", "--dir", workDir()], { env, world: none, registry: catalogRegistry() });
  assert.equal(listed.code, 0, listed.err);
  assert.match(listed.out, /In-app purchase still_sync \(NON_CONSUMABLE\): DEVELOPER_REMOVED_FROM_SALE/);
  assert.match(listed.out, /still_pro_trial_30d/);

  const harmful = makeWorld();
  const plan = JSON.stringify({ actions: [{ action: "delete", provider: "apple", kind: "product", identifier: "still_sync" }] });
  const refused = await run(["iap-plan", "--dir", workDir()], { env: { ...env, RELEASE_IAP_PLAN: plan }, world: harmful });
  assert.equal(refused.code, 1);
  assert.match(refused.out, /customer-protection at action 0/);
  assert.match(refused.err, /STOP \(customer-protection\)/);
  assert.equal(harmful.writes().length, 0);

  const harmless = makeWorld();
  const okPlan = JSON.stringify({ actions: [{ action: "update_display", provider: "apple", kind: "product", identifier: "still_pro_v3" }] });
  const ok = await run(["iap-plan", "--dir", workDir()], { env: { ...env, RELEASE_IAP_PLAN: okPlan }, world: harmless });
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /Customer-protection check: allowed/);
  assert.equal(harmless.writes().length, 0);
});

// ── Client guards ───────────────────────────────────────────────────────────────────────────────

test("a read-only client refuses every write, and no client sends a write outside the allowlist", async () => {
  const world = makeWorld();
  const tokenFor = () => makeToken({ issuerId: ISSUER, keyId: KEY_ID, privateKey: PRIVATE_KEY });
  const reader = createAscClient({ fetchImpl: world.fetchImpl, tokenFor, readOnly: true });
  await assert.rejects(reader.post("/v1/reviewSubmissions", {}), (e) => e.code === "read-only");
  const writer = createAscClient({ fetchImpl: world.fetchImpl, tokenFor, readOnly: false });
  await assert.rejects(writer.patch("/v1/inAppPurchasesV2/iap-sync", { data: {} }), (e) => e.code === "write-not-allowed");
  await assert.rejects(writer.get("https://example.com/v1/apps"), (e) => e.code === "asc-origin");
  assert.equal(world.writes().length, 0);
  const refused = [
    ["POST", "/v1/inAppPurchaseSubmissions", { data: {} }],
    ["PATCH", "/v1/inAppPurchasesV2/x", { data: {} }],
    ["POST", "/v1/inAppPurchasePriceSchedules", { data: {} }],
    ["DELETE", "/v1/appStoreVersions/x", undefined],
    ["PATCH", "/v1/subscriptionGroups/12345", { data: { type: "subscriptionGroups", id: "12345" } }],
    ["POST", "/v1/subscriptionGroups", { data: { type: "subscriptionGroups" } }],
    ["PATCH", "/v1/reviewSubmissions/x", { data: { type: "reviewSubmissions", id: "x", attributes: { canceled: true } } }],
    ["PATCH", "/v1/reviewSubmissions/x", { data: { type: "reviewSubmissions", id: "x", attributes: { submitted: false } } }],
    ["PATCH", "/v1/appStoreVersions/x", { data: { type: "appStoreVersions", id: "x", relationships: { inAppPurchases: { data: [] } } } }],
  ];
  for (const [method, path, body] of refused) assert.throws(() => checkWrite(method, path, body), (e) => e instanceof AppleRefusal && e.code === "write-not-allowed", `${method} ${path}`);
  // Release notes may say "price" in plain text.
  checkWrite("PATCH", "/v1/appStoreVersionLocalizations/x", { data: { type: "appStoreVersionLocalizations", id: "x", attributes: { whatsNew: "A lower price and fewer bugs." } } });
});

test("a draft is reused only when proven empty or holding exactly this version, read from the documented relationship", () => {
  const draft = (extra = {}) => ({ id: "s", platform: "IOS", state: "READY_FOR_REVIEW", submittedDate: null, versionForReviewId: null, ...extra });
  const versionItem = (id) => ({ type: "reviewSubmissionItems", id: "opaque", relationships: { appStoreVersion: { data: { type: "appStoreVersions", id } } } });
  const purchaseItem = { type: "reviewSubmissionItems", id: "opaque", relationships: { inAppPurchaseVersion: { data: { type: "inAppPurchaseVersions", id: "p" } } } };
  const decide = (items, versionId, extra = {}, options = {}) => decideSubmission({ submissions: [draft(extra)], itemsBySubmission: { s: items }, versionId, platform: "IOS", ...options });
  const refusesWith = (code) => (e) => e instanceof AppleRefusal && e.code === code;
  // A new version (no id yet): only an empty draft. Before, a null versionForReviewId "matched" the null id
  // and an item whose id did not decode was taken for this version, so someone else's item was sent.
  assert.deepEqual(decide([], null).hasVersion, false);
  assert.throws(() => decide([{ id: "opaque" }], null), refusesWith("draft-submission-has-other-items"));
  assert.throws(() => decide([purchaseItem], null), refusesWith("draft-submission-has-other-items"));
  assert.throws(() => decide([versionItem("v")], null), refusesWith("draft-submission-has-other-items"));
  assert.throws(() => decide([], null, { versionForReviewId: "v-other" }), refusesWith("draft-submission-has-other-items"));
  // An existing version: empty, or exactly this version.
  assert.equal(decide([], "v").hasVersion, false);
  assert.equal(decide([versionItem("v")], "v").hasVersion, true);
  assert.equal(decide([versionItem("v")], "v", { versionForReviewId: "v" }).hasVersion, true);
  assert.throws(() => decide([versionItem("v-other")], "v"), refusesWith("draft-submission-has-other-items"));
  assert.throws(() => decide([{ id: Buffer.from("s|6|v").toString("base64") }], "v"), refusesWith("draft-submission-has-other-items"), "an undocumented id is not proof");
  assert.throws(() => decide([versionItem("v"), purchaseItem], "v"), refusesWith("draft-submission-has-other-items"));
  // A version already READY_FOR_REVIEW must be in the draft.
  assert.throws(() => decide([], "v", {}, { mustHoldVersion: true }), refusesWith("ready-version-without-draft"));
  assert.throws(() => decideSubmission({ submissions: [], itemsBySubmission: {}, versionId: "v", platform: "IOS", mustHoldVersion: true }), refusesWith("ready-version-without-draft"));
  assert.equal(decide([versionItem("v")], "v", {}, { mustHoldVersion: true }).hasVersion, true);
});

test("READY_FOR_REVIEW is not done: it is sent when it holds this build, and refused with another build", () => {
  const version = { id: "v", versionString: VERSION, state: "READY_FOR_REVIEW", buildId: "b", buildNumber: BUILD };
  assert.equal(decideVersion({ versions: [version], versionString: VERSION, buildId: "b", platform: "IOS" }).action, "send");
  assert.throws(() => decideVersion({ versions: [version], versionString: VERSION, buildId: "b2", platform: "IOS" }), (e) => e.code === "version-has-other-build");
  for (const state of ["WAITING_FOR_REVIEW", "IN_REVIEW", "WAITING_FOR_EXPORT_COMPLIANCE", "PENDING_DEVELOPER_RELEASE", "READY_FOR_DISTRIBUTION", "READY_FOR_SALE"])
    assert.equal(decideVersion({ versions: [{ ...version, state }], versionString: VERSION, buildId: "b", platform: "IOS" }).action, "done", state);
});

// ── Build check and experimental upload ─────────────────────────────────────────────────────────

test("build-check refuses inputs that differ from version.json and skips builds already uploaded", async () => {
  const mismatch = await run(["build-check", "--dir", workDir()], { env: uploadEnv({ RELEASE_BUILD: "19" }), world: makeWorld() });
  assert.equal(mismatch.code, 1);
  assert.match(mismatch.err, /STOP \(version-mismatch\)/);

  const world = makeWorld({ builds: [{ id: "b", platform: "IOS", versionString: VERSION, buildNumber: BUILD, processingState: "VALID", expired: false }] });
  const dir = workDir();
  const result = await run(["build-check", "--dir", dir], { env: uploadEnv(), world });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "build-check.json"), "utf8")), { pending: ["MAC_OS"], uploaded: ["IOS"] });
  assert.equal(world.writes().length, 0);

  const used = makeWorld({ builds: [{ id: "b", platform: "MAC_OS", versionString: "3.1.0", buildNumber: BUILD, processingState: "VALID", expired: false }] });
  const reused = await run(["build-check", "--dir", workDir()], { env: uploadEnv(), world: used });
  assert.equal(reused.code, 1);
  assert.match(reused.err, /STOP \(build-number-used\)/);

  const unlisted = makeWorld({ policyBuilds: [] });
  const refused = await run(["build-check", "--dir", workDir()], { env: uploadEnv(), world: unlisted });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /STOP \(sales-not-admitted\)/);
  assert.equal(unlisted.ascCalls().length, 0);
});

test("web-bundles builds both bundles with archive.sh's checks, with no key in its environment or on disk", async () => {
  const home = mkdtempSync(join(tmpdir(), "apple-home-"));
  const dir = workDir();
  writeFileSync(join(dir, "build-check.json"), JSON.stringify({ pending: ["IOS", "MAC_OS"], uploaded: [] }));
  const seen = [];
  const runArchive = async ({ env }) => {
    seen.push({ mode: env.STILL_WEB_BUNDLES, names: ["ASC_PRIVATE_KEY", "ASC_KEY_ID", "ASC_ISSUER_ID", "ASC_KEY_PATH", "STILL_KEY_HANDSHAKE", "GH_TOKEN"].filter((n) => n in env), digests: Boolean(env.ACCESS_SERVER_DIGESTS_FILE) });
    return 0;
  };
  // The workflow gives this step no ASC_* secret; an ASC_KEY_ID here only proves the child never sees it.
  const env = uploadEnv({ ASC_PRIVATE_KEY: "", ASC_ISSUER_ID: "", ASC_KEY_ID: KEY_ID, GH_TOKEN: "ghs_x", ACCESS_PROOF_SERVER_DIGESTS_JSON: "[]" });
  const result = await run(["web-bundles", "--dir", dir], { env, world: makeWorld(), runArchive, home });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(seen, [{ mode: "only", names: [], digests: true }], "one build, for both platforms");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "web-bundles.json"), "utf8")), { built: true });

  // The key in the environment, or already on disk, refuses before any build.
  const withKey = await run(["web-bundles", "--dir", dir], { env: uploadEnv(), world: makeWorld(), runArchive, home });
  assert.equal(withKey.code, 1);
  assert.match(withKey.err, /STOP \(key-present\)/);
  mkdirSync(join(home, ".appstoreconnect", "private_keys"), { recursive: true });
  writeFileSync(keyPath(KEY_ID, home), "stale");
  const onDisk = await run(["web-bundles", "--dir", dir], { env, world: makeWorld(), runArchive, home });
  assert.equal(onDisk.code, 1);
  assert.match(onDisk.err, /STOP \(key-present\)/);
  assert.equal(seen.length, 1);
  rmSync(home, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

test("build-upload refuses to write the key before the web bundles are built", async () => {
  const home = mkdtempSync(join(tmpdir(), "apple-home-"));
  const dir = workDir();
  writeFileSync(join(dir, "build-check.json"), JSON.stringify({ pending: ["IOS"], uploaded: [] }));
  let ran = false;
  const result = await run(["build-upload", "--dir", dir], { env: uploadEnv({ RELEASE_PLATFORMS: "ios" }), world: makeWorld(), runArchive: async () => ((ran = true), 0), home });
  assert.equal(result.code, 1);
  assert.match(result.err, /STOP \(web-bundles-missing\)/);
  assert.equal(ran, false);
  assert.ok(!existsSync(keyPath(KEY_ID, home)));
  rmSync(home, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

test("build-upload writes the key only when archive.sh asks for it, per platform, hides it from the child, and removes it after each upload", async () => {
  const home = mkdtempSync(join(tmpdir(), "apple-home-"));
  const dir = workDir();
  writeFileSync(join(dir, "build-check.json"), JSON.stringify({ pending: ["IOS", "MAC_OS"], uploaded: [] }));
  writeFileSync(join(dir, "web-bundles.json"), JSON.stringify({ built: true }));
  const seen = [];
  const runArchive = async ({ env, onLine, provideKey }) => {
    const path = keyPath(KEY_ID, home);
    // archive.sh's checks run here, before the key exists. Before, the key was already on disk.
    const before = existsSync(path);
    onLine("==> Using the web bundles built earlier (not rebuilding)…");
    provideKey();
    seen.push({ platform: env.STILL_ARCHIVE_PLATFORM, before, keyPath: env.ASC_KEY_PATH, mode: statSync(path).mode & 0o777, hasPrivateKey: "ASC_PRIVATE_KEY" in env, upload: env.UPLOAD, web: env.STILL_WEB_BUNDLES, handshake: env.STILL_KEY_HANDSHAKE, digests: env.ACCESS_SERVER_DIGESTS_FILE });
    const pkg = join(dir, `Still-${env.STILL_ARCHIVE_PLATFORM}.${env.STILL_ARCHIVE_PLATFORM === "ios" ? "ipa" : "pkg"}`);
    writeFileSync(pkg, `bytes for ${env.STILL_ARCHIVE_PLATFORM}`);
    onLine(`==> Exported: ${pkg}`);
    return 0;
  };
  const env = uploadEnv({ ACCESS_PROOF_SERVER_DIGESTS_JSON: "[]", VITE_REVIEW_SIGNIN_EMAIL: "review@example.invalid" });
  const result = await run(["build-upload", "--dir", dir], { env, world: makeWorld(), runArchive, home });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(seen.map((s) => [s.platform, s.before, s.keyPath, s.mode, s.hasPrivateKey, s.upload, s.web, s.handshake, Boolean(s.digests)]), [
    ["ios", false, keyPath(KEY_ID, home), 0o600, false, "1", "prebuilt", "1", true],
    ["macos", false, keyPath(KEY_ID, home), 0o600, false, "1", "prebuilt", "1", true],
  ]);
  assert.ok(!existsSync(keyPath(KEY_ID, home)), "key removed");
  const record = JSON.parse(readFileSync(join(dir, "build-upload.json"), "utf8"));
  assert.deepEqual(record.platforms.map((p) => [p.platform, p.artifact, p.uploaded, /^[0-9a-f]{64}$/.test(p.sha256)]), [
    ["IOS", "Still-ios.ipa", true, true],
    ["MAC_OS", "Still-macos.pkg", true, true],
  ]);
  rmSync(home, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

test("build-upload stops with a clear message when Apple refuses cloud signing, and still removes the key", async () => {
  const home = mkdtempSync(join(tmpdir(), "apple-home-"));
  const dir = workDir();
  writeFileSync(join(dir, "build-check.json"), JSON.stringify({ pending: ["IOS"], uploaded: [] }));
  writeFileSync(join(dir, "web-bundles.json"), JSON.stringify({ built: true }));
  const runArchive = async ({ onLine, provideKey }) => {
    provideKey();
    onLine('error: exportArchive: Cloud signing permission error. You haven\'t been given access to cloud-managed distribution certificates.');
    return 70;
  };
  const result = await run(["build-upload", "--dir", dir], { env: uploadEnv({ RELEASE_PLATFORMS: "ios" }), world: makeWorld(), runArchive, home });
  assert.equal(result.code, 1);
  assert.match(result.err, /STOP \(signing-refused\)/);
  assert.match(result.err, /owner's Mac/);
  assert.ok(!existsSync(keyPath(KEY_ID, home)));
  assert.equal(classifyBuildFailure(["ERROR ITMS-90189: Redundant Binary Upload"]).code, "upload-refused");
  assert.equal(classifyBuildFailure(["** ARCHIVE FAILED **"]).code, "build-failed");
  const cleanup = await run(["cleanup"], { env: uploadEnv(), world: makeWorld(), home });
  assert.equal(cleanup.code, 0);
  rmSync(home, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

test("abilities proves the key can work on subscriptions, and changes nothing", async () => {
  const world = makeWorld();
  const dir = workDir();
  const result = await run(["abilities", "--dir", dir], { env: abilitiesEnv(), world });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(world.writes().map((c) => `${c.method} ${c.path}`), [`PATCH /v1/subscriptionGroups/${ABSENT_ID}`], "the one write names a group that cannot exist");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "abilities.json"), "utf8")), { subscriptionGroups: 0, canWriteSubscriptions: true });

  const refusedDir = workDir();
  const refused = await run(["abilities", "--dir", refusedDir], { env: abilitiesEnv(), world: makeWorld({ roleRefused: true }) });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /STOP \(asc-forbidden\)/);
  const summary = join(refusedDir, "summary.md");
  assert.equal((await run(["receipt", "--dir", refusedDir], { env: abilitiesEnv({ GITHUB_STEP_SUMMARY: summary }), world: makeWorld() })).code, 0);
  assert.match(readFileSync(summary, "utf8"), /\| Key may manage subscriptions \| no\. Owner: store .*App Manager role/);

  const accepted = await run(["abilities", "--dir", workDir()], { env: abilitiesEnv(), world: makeWorld({ absentAccepted: true }) });
  assert.equal(accepted.code, 1);
  assert.match(accepted.err, /STOP \(abilities-unexpected\)/);
});

test("abilities signs both apps even when the build is already uploaded, and uploads nothing", async () => {
  const home = mkdtempSync(join(tmpdir(), "apple-home-"));
  const dir = workDir();
  const world = makeWorld();
  assert.equal((await run(["build-check", "--dir", dir], { env: abilitiesEnv(), world })).code, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "build-check.json"), "utf8")), { pending: ["IOS", "MAC_OS"], uploaded: [] });
  writeFileSync(join(dir, "web-bundles.json"), JSON.stringify({ built: true }));
  const uploads = [];
  const runArchive = async ({ env, onLine, provideKey }) => {
    provideKey();
    uploads.push("UPLOAD" in env);
    const pkg = join(dir, `Still-${env.STILL_ARCHIVE_PLATFORM}.${env.STILL_ARCHIVE_PLATFORM === "ios" ? "ipa" : "pkg"}`);
    writeFileSync(pkg, "signed bytes");
    onLine(`==> Exported: ${pkg}`);
    return 0;
  };
  // A stray UPLOAD in the environment must not turn the check into an upload.
  const result = await run(["build-upload", "--dir", dir], { env: abilitiesEnv({ UPLOAD: "1" }), world, runArchive, home });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(uploads, [false, false]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "build-upload.json"), "utf8")).platforms.map((p) => [p.platform, p.uploaded, p.outcome]), [
    ["IOS", false, "signed"],
    ["MAC_OS", false, "signed"],
  ]);
  assert.equal(world.writes().length, 0);
  assert.ok(!existsSync(keyPath(KEY_ID, home)));
  rmSync(home, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

test("the archive runner writes the key only at archive.sh's request and stops the script if it cannot", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "apple-handshake-"));
  const key = join(scratch, "AuthKey.p8");
  const script = join(scratch, "fake-archive.sh");
  writeFileSync(script, ['set -euo pipefail', '[ ! -f "$ASC_KEY_PATH" ] || { echo "key present during checks" >&2; exit 3; }', 'echo "==> Building nothing"', `echo "${KEY_REQUEST}"`, 'IFS= read -r _', '[ -f "$ASC_KEY_PATH" ] || exit 4', 'echo "==> Exported: /x/Still.ipa"'].join("\n") + "\n");
  const lines = [];
  let asked = 0;
  const env = { PATH: process.env.PATH, ASC_KEY_PATH: key };
  const code = await runArchiveScript({ script, env, onLine: (l) => lines.push(l), provideKey: () => (asked++, writeFileSync(key, "k")) });
  assert.equal(code, 0, lines.join("\n"));
  assert.equal(asked, 1);
  assert.deepEqual(lines, ["==> Building nothing", KEY_REQUEST, "==> Exported: /x/Still.ipa"]);
  rmSync(key);
  await assert.rejects(
    runArchiveScript({ script, env, onLine: () => {}, provideKey: () => { throw new AppleRefusal("key-write", "no"); } }),
    (e) => e.code === "key-write",
  );
  assert.ok(!existsSync(key));
  rmSync(scratch, { recursive: true, force: true });
});

test("archive.sh asks for the key only after every check and web step, and the prebuilt path runs no web build", () => {
  const script = readFileSync(new URL("../../apps/apple/scripts/archive.sh", import.meta.url), "utf8");
  const ask = script.indexOf(`echo "${KEY_REQUEST}"`);
  const firstXcode = script.indexOf("xcodebuild archive");
  assert.ok(ask > 0 && ask < firstXcode, "the request comes before the first xcodebuild");
  for (const step of ["pnpm --filter @still/app-webview build", "pnpm --filter @still/ext-safari build", 'review-email-check.mjs" bundle', "apple-apply", "sales-admission.mjs\" live"])
    assert.ok(script.lastIndexOf(step) < ask, `${step} runs before the key is asked for`);
  const prebuilt = script.slice(script.indexOf('if [ "$WEB_BUNDLES" = prebuilt ]; then'), script.indexOf("\nelse\n", script.indexOf('if [ "$WEB_BUNDLES" = prebuilt ]; then')));
  assert.ok(prebuilt.length > 0 && !prebuilt.includes("pnpm"), "prebuilt runs no pnpm");
  assert.ok(prebuilt.includes("dist/.env-state"), "prebuilt proves the bundle matches this environment");
  // Xcode's extension phase rebuilds the Safari bundle with pnpm unless the bundles are prebuilt.
  const phases = readFileSync(new URL("../../apps/apple/Still/Still.xcodeproj/project.pbxproj", import.meta.url), "utf8")
    .split("\n")
    .filter((line) => line.includes("shellScript") && line.includes("@still/ext-safari build"));
  assert.equal(phases.length, 2);
  for (const phase of phases) assert.ok(phase.includes('if [ \\"${STILL_WEB_BUNDLES:-}\\" != \\"prebuilt\\" ]; then\\n  ( cd \\"${REPO}\\" && \\"${PNPM}\\" --filter @still/ext-safari build )\\nfi'), "the rebuild is skipped when prebuilt");
});

// ── Coverage of the documented endpoints ────────────────────────────────────────────────────────

test("every App Store Connect endpoint the job uses is answered by a stub", async () => {
  const hits = new Set();
  // Read-only status, a fresh submit on both platforms (create path), an editable version with
  // another build (update path) and a failed send then its rerun (the draft's items).
  assert.equal((await run(["status", "--dir", workDir()], { env: { ...BASE_ENV, RELEASE_MODE: "status" }, world: makeWorld({ hits }) })).code, 0);
  assert.equal((await run(["submit", "--dir", workDir()], { env: submitEnv(), world: makeWorld({ hits }) })).code, 0);
  const editable = makeWorld({
    hits,
    versions: [{ id: "ver-ios", platform: "IOS", versionString: VERSION, state: "PREPARE_FOR_SUBMISSION", releaseType: "MANUAL", buildId: "build-ios-17" }],
    builds: [
      { id: "build-ios-17", platform: "IOS", versionString: VERSION, buildNumber: "17", processingState: "VALID", expired: false, appStoreVersionId: "ver-ios" },
      { id: "build-ios-18", platform: "IOS", versionString: VERSION, buildNumber: BUILD, processingState: "VALID", expired: false, appStoreVersionId: null },
    ],
  });
  assert.equal((await run(["submit", "--dir", workDir()], { env: submitEnv({ RELEASE_PLATFORMS: "ios" }), world: editable })).code, 0);
  const retry = makeWorld({ hits, failSubmitOnce: true });
  assert.equal((await run(["submit", "--dir", workDir()], { env: submitEnv({ RELEASE_PLATFORMS: "ios" }), world: retry })).code, 1);
  assert.equal((await run(["submit", "--dir", workDir()], { env: submitEnv({ RELEASE_PLATFORMS: "ios" }), world: retry })).code, 0);
  const expected = [
    "GET /v1/apps/{id}",
    "GET /v1/apps/{id}/appStoreVersions",
    "GET /v1/apps/{id}/inAppPurchasesV2",
    "GET /v1/apps/{id}/subscriptionGroups",
    "GET /v1/builds",
    "GET /v1/reviewSubmissions",
    "GET /v1/reviewSubmissions/{id}",
    "GET /v1/reviewSubmissions/{id}/items",
    "GET /v1/appStoreVersions/{id}",
    "GET /v1/appStoreVersions/{id}/appStoreVersionLocalizations",
    "GET /v1/appStoreVersions/{id}/appStoreVersionPhasedRelease",
    "POST /v1/appStoreVersions",
    "PATCH /v1/appStoreVersions/{id}",
    "PATCH /v1/appStoreVersions/{id}/relationships/build",
    "PATCH /v1/appStoreVersionLocalizations/{id}",
    "POST /v1/appStoreVersionPhasedReleases",
    "POST /v1/reviewSubmissions",
    "POST /v1/reviewSubmissionItems",
    "PATCH /v1/reviewSubmissions/{id}",
  ];
  assert.deepEqual([...hits].sort(), [...expected].sort());
});

const products = ["still_pro_monthly", "still_pro_yearly", "still_pro_trial_30d"];
function catalogRegistry() {
  const registry = loadRegistry();
  for (const identifier of products) {
    if (!registry.items.some(i => i.provider === "apple" && i.identifier === identifier))
      registry.items.push({ provider: "apple", kind: "product", identifier, benefit: "still_pro_v3", term: identifier === products[2] ? "trial" : "subscription" });
  }
  return registry;
}

async function catalogRun(world, mode, digest = "", registry = catalogRegistry(), extra = {}) {
  const dir = workDir();
  const env = { ...BASE_ENV, RELEASE_MODE: mode, RELEASE_IAP_PLAN: digest, ...extra };
  const result = await run([mode, "--dir", dir], { env, world, registry });
  const file = join(dir, "iap-plan.json");
  return { ...result, plan: existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null };
}

test("iap applies only a fresh, registered create plan, reads every creation back and leaves lifetime untouched", async () => {
  const world = makeWorld();
  const dry = await catalogRun(world, "iap-plan");
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.plan.digest, /^[a-f0-9]{64}$/);
  assert.equal(world.writes().length, 0);
  const applied = await catalogRun(world, "iap", dry.plan.digest);
  assert.equal(applied.code, 0, applied.err);
  assert.deepEqual(world.writes().map(w => w.path), ["/v1/subscriptionGroups", "/v1/subscriptions", "/v1/subscriptions", "/v2/inAppPurchases"]);
  assert.deepEqual(world.writes().slice(1).map(w => w.body.data.attributes.productId), products);
  assert.ok(world.writes().slice(1).every(w => w.method === "POST" && w.body.data.attributes.familySharable === false));
  assert.equal(world.writes()[3].body.data.attributes.inAppPurchaseType, "NON_CONSUMABLE");
  assert.deepEqual(world.state.subscriptions.map(s => s.subscriptionPeriod), ["ONE_MONTH", "ONE_YEAR"]);
  assert.equal((await catalogRun(world, "iap", dry.plan.digest)).code, 1);
  const fresh = await catalogRun(world, "iap-plan");
  assert.deepEqual(fresh.plan.creates, []);
  assert.equal((await catalogRun(world, "iap", fresh.plan.digest)).code, 0);
  assert.equal(world.writes().length, 4);
});

test("iap rejects arbitrary JSON, a different commit, unregistered products, drift and unapproved lifetime before writing", async () => {
  const world = makeWorld();
  const dry = await catalogRun(world, "iap-plan");
  const digest = dry.plan.digest;
  assert.equal((await catalogRun(world, "iap", '{"actions":[]}')).code, 1);
  assert.equal((await catalogRun(world, "iap", digest, catalogRegistry(), { GITHUB_SHA: "b".repeat(40) })).code, 1);
  const registry = catalogRegistry();
  registry.items = registry.items.filter(i => i.identifier !== products[1]);
  assert.equal((await catalogRun(world, "iap", digest, registry)).code, 1);
  world.state.subscriptionGroups.push({ id: "123", referenceName: "Still Pro" });
  assert.equal((await catalogRun(world, "iap", digest)).code, 1);
  world.state.iaps[0].state = "READY_TO_SUBMIT";
  assert.equal((await catalogRun(world, "iap-plan")).code, 1);
  assert.equal(world.writes().length, 0);
});

function firstSubscriptions(options) {
  const world = makeWorld(options);
  world.state.subscriptionGroups.push({ id: "123", referenceName: "Still Pro" });
  world.state.subscriptions = ["ONE_MONTH", "ONE_YEAR"].map((subscriptionPeriod, i) => ({
    productId: products[i], subscriptionPeriod, state: "READY_TO_SUBMIT", familySharable: false, groupLevel: 1,
  }));
  return world;
}

test("first subscription review attaches exact versions once, resumes a failed send and leaves the trial out", async () => {
  const world = firstSubscriptions({ failSubmitOnce: true });
  const submit = () => run(["submit", "--dir", workDir()], { env: submitEnv(), world });
  assert.equal((await submit()).code, 1);
  const again = await submit();
  assert.equal(again.code, 0, again.err);
  const [ios, mac] = world.state.submissions;
  assert.deepEqual(ios.items.map(i => i.entityId).sort(), [ios.versionForReview, "version-123", "version-500", "version-501"].sort());
  assert.deepEqual(mac.items.map(i => i.entityId), [mac.versionForReview]);
  assert.equal(world.writes().filter(w => w.path === "/v1/reviewSubmissionItems").length, 5);
});

test("status and submit detect a missing yearly item even when both products say waiting for review", async () => {
  const world = firstSubscriptions();
  world.state.omitOnSubmit = "version-501";
  const result = await run(["submit", "--dir", workDir()], { env: submitEnv(), world });
  assert.equal(result.code, 1);
  assert.match(result.err, /still_pro_yearly/);
  assert.equal(world.state.submissions.length, 1);
  const status = await run(["status", "--dir", workDir()], { env: { ...BASE_ENV, RELEASE_MODE: "status" }, world });
  assert.equal(status.code, 0, status.err);
  assert.match(status.out, /missing.*still_pro_yearly/i);
  const retry = await run(["submit", "--dir", workDir()], { env: submitEnv(), world });
  assert.equal(retry.code, 1);
  assert.equal(world.state.submissions.length, 1);
});

test("an incomplete or unsafe subscription catalog blocks submission before any write", async () => {
  for (const change of [s => s.pop(), s => s[0].familySharable = true, s => s[1].subscriptionPeriod = "ONE_MONTH", s => s[1].state = "MISSING_METADATA"]) {
    const world = firstSubscriptions();
    change(world.state.subscriptions);
    const result = await run(["submit", "--dir", workDir()], { env: submitEnv(), world });
    assert.equal(result.code, 1);
    assert.equal(world.writes().length, 0);
  }
});

test("catalog mode has no general release writes and other modes cannot create catalog records", async () => {
  const options = { tokenFor: () => "synthetic", fetchImpl: () => assert.fail("unexpected request"), readOnly: false };
  const catalog = createAscClient({ ...options, catalogOnly: true });
  await assert.rejects(catalog.post("/v1/reviewSubmissions", {}), { code: "write-not-allowed" });
  assert.throws(() => catalog.createCatalogItem(APP.iapProductId, "123"), { code: "write-not-allowed" });
  await assert.rejects(createAscClient(options).createCatalogItem(products[0], "123"), { code: "write-not-allowed" });
  await assert.rejects(createAscClient({ ...options, readOnly: true }).createCatalogItem(products[0], "123"), { code: "read-only" });
});

test("a concurrent change during creation stops the next write and a new plan resumes from Apple's state", async () => {
  const world = makeWorld();
  const dry = await catalogRun(world, "iap-plan");
  const fetch = world.fetchImpl;
  world.fetchImpl = async (path, init) => {
    const response = await fetch(path, init);
    if (init.method === "POST" && path.endsWith("/subscriptionGroups")) world.state.iaps[0].name = "Changed externally";
    return response;
  };
  const interrupted = await catalogRun(world, "iap", dry.plan.digest);
  assert.equal(interrupted.code, 1);
  assert.equal(world.writes().length, 1);
  const retry = await catalogRun(world, "iap-plan");
  assert.deepEqual(retry.plan.creates, products);
  assert.equal((await catalogRun(world, "iap", retry.plan.digest)).code, 0);
  assert.equal(world.writes().length, 4);
});

test("repeating submission verifies the pending iOS version and does not reattach subscriptions", async () => {
  const world = firstSubscriptions();
  const submit = () => run(["submit", "--dir", workDir()], { env: submitEnv(), world });
  assert.equal((await submit()).code, 0);
  const before = world.writes().length;
  const retry = await submit();
  assert.equal(retry.code, 0, retry.err);
  assert.equal(world.writes().length, before);
});
