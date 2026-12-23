// Tests for scripts/release/abilities-check.mjs. Every provider is a fake: no request leaves the
// machine, and no value here is a real key (the literals are built at run time so no secret scanner
// mistakes them for one).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ABSENT, checkPart, main, writeOutcome } from "./abilities-check.mjs";

const key = (...parts) => parts.join("_");
const KEYS = {
  STRIPE_CATALOG_KEY: key("rk", "live", "catalogfixture"),
  STRIPE_LIVE_PRICE_ID: "price_fixture",
  STRIPE_LIVE_PRODUCT_ID: "prod_fixture",
  REVENUECAT_CATALOG_KEY: key("sk", "revenuecatfixture"),
  PROD_STRIPE_SECRET_API_KEY: key("rk", "live", "serverfixture"),
  QA_STAGE_STRIPE_SECRET_API_KEY: key("rk", "test", "serverfixture"),
  SUPABASE_PRODUCTION_ACCESS_TOKEN: key("sbp", "deployfixture"),
  SUPABASE_QA_SECRETS_ACCESS_TOKEN: key("sbp", "secretsfixture"),
  SUPABASE_PRODUCTION_DB_URL: "postgresql://fixture.invalid/postgres",
  SUPABASE_PRODUCTION_PROJECT_REF: "abcdefghijklmnopqrst",
  POSTHOG_CONFIG_KEY: key("phx", "fixture"),
};

// Every permission each part must ask a provider about. A request dropped from the check drops a row here.
const STRIPE_CATALOG = ["read products", "read prices", "read webhook endpoints", "read customer portal settings", "change products", "change prices", "change webhook endpoints", "change customer portal settings"];
const STRIPE_SERVER = ["read the account", "read products", "read prices", "read charges", "read payments", "read subscriptions", "read invoices", "change checkouts", "change subscriptions", "open the customer portal"];
const REVENUECAT = ["read apps", "read products", "read entitlements", "read offerings", "change products", "change entitlements", "change offerings", "change packages"];
const of = (name, permissions) => permissions.map((p) => `${name}: ${p}`);
const PERMISSIONS = {
  payments: [...of("STRIPE_CATALOG_KEY", STRIPE_CATALOG), ...of("REVENUECAT_CATALOG_KEY", REVENUECAT)],
  server: [...of("PROD_STRIPE_SECRET_API_KEY", STRIPE_SERVER), ...of("QA_STAGE_STRIPE_SECRET_API_KEY", [...STRIPE_SERVER, ...STRIPE_CATALOG.filter((p) => p.startsWith("change"))]), ...of("SUPABASE_PRODUCTION_ACCESS_TOKEN", ["read the server functions", "read the secret names"]), ...of("SUPABASE_QA_SECRETS_ACCESS_TOKEN", ["read the secret names"])],
  posthog: of("POSTHOG_CONFIG_KEY", ["feature_flag:write", "experiment:write", "dashboard:write", "insight:write", "query:read"]),
};

/** Providers that allow everything, except the requests `refuse` answers with a status. */
function providers({ refuse = () => null, projects = ["projfixture"] } = {}) {
  const calls = [];
  const fetcher = async (input, init) => {
    const url = new URL(String(input));
    const { method } = init;
    const bearer = init.headers.Authorization;
    calls.push({ method, host: url.host, path: url.pathname, body: init.body, bearer });
    const reply = (status, body) => new Response(JSON.stringify(body), { status });
    const refusal = refuse({ method, host: url.host, path: url.pathname });
    // Providers quote the key back in their refusals.
    if (refusal) return reply(refusal, { error: { type: "invalid_request_error", message: `no permission: ${bearer}` } });
    if (url.host === "api.supabase.com" && url.pathname.endsWith("/functions") && bearer.endsWith(KEYS.SUPABASE_QA_SECRETS_ACCESS_TOKEN)) return reply(403, { message: "Forbidden" });
    if (url.host === "us.posthog.com" && url.pathname.endsWith("/query/")) return reply(200, { results: [[1]] });
    if (method === "GET") return reply(200, url.pathname === "/v2/projects" ? { items: projects.map((id) => ({ id })) } : { data: [], items: [] });
    if (url.pathname === "/v1/billing_portal/sessions") return reply(400, { error: { type: "invalid_request_error", code: "parameter_missing", message: "Must provide customer or customer_account." } });
    if (url.host === "api.stripe.com") return reply(404, { error: { type: "invalid_request_error", code: "resource_missing" } });
    if (url.host === "api.revenuecat.com") return reply(404, { object: "error", type: "resource_missing" });
    return reply(404, { type: "invalid_request", code: "not_found" });
  };
  return { calls, fetcher };
}

/** Runs one part as the job does. `gaps` are the abilities that are not ok. */
async function check(part, { env = {}, ...world } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "abilities-"));
  const summary = join(dir, "summary.md");
  const { calls, fetcher } = providers(world);
  const values = { ...KEYS, ...env };
  let text = "";
  const sink = { write: (chunk) => (text += chunk) };
  const code = await main(["check", "--part", part], { env: { ...values, GITHUB_STEP_SUMMARY: summary }, fetch: fetcher, out: sink, err: sink });
  text += readFileSync(summary, "utf8");
  rmSync(dir, { recursive: true, force: true });
  for (const value of [...Object.values(KEYS), "projfixture"]) assert.ok(!text.includes(value), `${part}: a value reached the public log`);
  const gaps = (await checkPart(part, { env: values, fetcher: providers(world).fetcher })).filter((a) => a.state !== "ok");
  assert.equal(code, gaps.length ? 1 : 0, text);
  return { text, calls, gaps, names: gaps.map((a) => a.name) };
}

for (const [part, permissions] of Object.entries(PERMISSIONS)) {
  test(`${part}: every key and permission present is ok, and no request can change anything`, async () => {
    const { names, text, calls } = await check(part);
    assert.deepEqual(names, []);
    assert.match(text, new RegExp(`### ${part}: ready`));
    for (const { method, path, body } of calls) {
      if (method === "GET") continue;
      const readOnlyQuery = path.endsWith("/query/") && JSON.parse(body).query.query === "SELECT 1";
      const absentTarget = path.includes(ABSENT) || path.endsWith("/0/");
      const refusedForItsMissingCustomer = path === "/v1/billing_portal/sessions" && body === "";
      assert.ok(["POST", "PATCH"].includes(method) && (readOnlyQuery || absentTarget || refusedForItsMissingCustomer), `${method} ${path}`);
    }
  });

  for (const status of [401, 403])
    test(`${part}: a key refused everywhere (${status}) names every permission with the owner's step`, async () => {
      const { gaps, names } = await check(part, { refuse: ({ path }) => path !== "/v2/projects" && status });
      assert.deepEqual(names, permissions);
      for (const gap of gaps) assert.ok(gap.state === "missing" && gap.step, gap.name);
    });
}

test("each missing value is named with the owner's step, and the check fails", async () => {
  const names = {
    payments: ["STRIPE_CATALOG_KEY", "REVENUECAT_CATALOG_KEY", "STRIPE_LIVE_PRICE_ID", "STRIPE_LIVE_PRODUCT_ID"],
    server: ["PROD_STRIPE_SECRET_API_KEY", "QA_STAGE_STRIPE_SECRET_API_KEY", "SUPABASE_PRODUCTION_ACCESS_TOKEN", "SUPABASE_QA_SECRETS_ACCESS_TOKEN", "SUPABASE_PRODUCTION_DB_URL", "SUPABASE_PRODUCTION_PROJECT_REF"],
    posthog: ["POSTHOG_CONFIG_KEY"],
  };
  for (const [part, values] of Object.entries(names))
    for (const name of values) {
      const { gaps } = await check(part, { env: { [name]: "" } });
      assert.deepEqual(gaps.map((a) => [a.name, a.state]), [[name, "missing"]]);
      assert.match(gaps[0].step, new RegExp(`(secret|variable) ${name}`));
    }
  const wrong = await check("server", { env: { SUPABASE_PRODUCTION_PROJECT_REF: "not-a-ref" } });
  assert.deepEqual(wrong.names, ["SUPABASE_PRODUCTION_PROJECT_REF"]);
  assert.ok(!wrong.calls.some((c) => c.host === "api.supabase.com"), "no token is sent to a wrong address");
});

test("a Stripe key of the other mode is a gap, and is never used", async () => {
  for (const [part, name, mode] of [["payments", "STRIPE_CATALOG_KEY", "test"], ["server", "PROD_STRIPE_SECRET_API_KEY", "test"], ["server", "QA_STAGE_STRIPE_SECRET_API_KEY", "live"]]) {
    const wrong = key("rk", mode, "otherfixture");
    const { names, calls } = await check(part, { env: { [name]: wrong } });
    assert.deepEqual(names, [name]);
    assert.ok(!calls.some((c) => c.bearer === `Bearer ${wrong}`));
  }
});

test("each Stripe key asks only about its own mode's checkouts", async () => {
  const { calls } = await check("server");
  const asked = calls.filter((c) => c.path.includes("/checkout/sessions/")).map((c) => [c.bearer, c.path.split("/")[4]]);
  assert.deepEqual(asked, [["PROD", "live"], ["QA_STAGE", "test"]].map(([name, mode]) => [`Bearer ${KEYS[`${name}_STRIPE_SECRET_API_KEY`]}`, `cs_${mode}_${ABSENT}`]));
});

test("a key that may read but not write is named with the permission to add", async () => {
  const stripe = await check("payments", { refuse: ({ method, path }) => method === "POST" && path.startsWith("/v1/prices/") && 403 });
  assert.deepEqual(stripe.names, ["STRIPE_CATALOG_KEY: change prices"]);
  assert.match(stripe.text, /set Prices to Write/);
});

test("a secrets token that also reaches the functions is a gap", async () => {
  const wide = async (url, init) => (String(url).startsWith("https://api.supabase.com/") ? new Response("[]") : providers().fetcher(url, init));
  const gaps = (await checkPart("server", { env: KEYS, fetcher: wide })).filter((a) => a.state !== "ok");
  assert.deepEqual(gaps.map((a) => [a.name, a.state]), [["SUPABASE_QA_SECRETS_ACCESS_TOKEN: reaches secrets only", "missing"]]);
});

test("the RevenueCat project must be the one the jobs will change", async () => {
  for (const world of [{ projects: [] }, { projects: ["proja", "projb"] }, { env: { REVENUECAT_PROJECT_ID: "projother" } }]) {
    const { gaps } = await check("payments", world);
    assert.deepEqual(gaps.map((a) => [a.name, a.state]), [["RevenueCat project", "missing"]]);
    assert.match(gaps[0].step, /REVENUECAT_PROJECT_ID/);
  }
  assert.deepEqual((await check("payments", { projects: ["proja", "projb"], env: { REVENUECAT_PROJECT_ID: "projb" } })).names, []);
});

test("only the empty portal probe accepts Stripe's two missing-customer responses", () => {
  const probe = (error, options = { missingParameter: "customer" }) =>
    writeOutcome("portal", { status: 400, body: { error } }, "step", options).state;
  const missing = { code: "parameter_missing", message: "Must provide customer or customer_account." };
  assert.equal(probe({ code: "parameter_missing", param: "customer" }), "ok");
  assert.equal(probe(missing), "ok");
  assert.equal(probe(missing, {}), "unknown");
  assert.equal(probe(missing, { missingParameter: "flow" }), "unknown");
  assert.equal(writeOutcome("portal", { status: 404, body: { error: { code: "resource_missing" } } }, "step", { missingParameter: "customer" }).state, "unknown");
  assert.equal(probe({ ...missing, param: "return_url" }), "unknown");
  assert.equal(probe({ ...missing, code: "invalid_request_error" }), "unknown");
  assert.equal(probe({ code: "parameter_missing", message: "Must provide return_url." }), "unknown");
});

test("an outage or an answer that proves nothing is unknown, never ok", async () => {
  const outage = await check("payments", { refuse: ({ host }) => host === "api.revenuecat.com" && 503 });
  assert.deepEqual(outage.gaps.map((a) => a.state), ["unknown"]);
  const write = (status, body, options) => writeOutcome("x", { status, body }, "s", options).state;
  assert.equal(write(404, { message: "Unrecognized request URL" }), "unknown");
  assert.equal(write(200, {}), "unknown");
  assert.equal(write(0, null), "unknown");
  assert.equal(write(400, { error: { code: "parameter_missing", param: "customer" } }), "unknown", "only a request that leaves the parameter out on purpose");
  assert.equal(write(400, { error: { code: "parameter_missing", param: "flow" } }, { missingParameter: "customer" }), "unknown");
  assert.equal(write(422, { type: "parameter_error" }), "unknown");
});

test("anything but one known part is a usage error", async () => {
  const err = { write: () => {} };
  for (const argv of [["check", "--part", "apple"], ["check"], []]) assert.equal(await main(argv, { env: {}, err }), 2);
});
