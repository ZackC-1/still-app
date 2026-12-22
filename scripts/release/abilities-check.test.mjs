// Tests for scripts/release/abilities-check.mjs. Every provider is a fake: no request leaves the
// machine, and no value here is a real key (the literals are built at run time so no secret scanner
// mistakes them for one).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ABSENT, main, PARTS, POSTHOG_SCOPES, writeOutcome } from "./abilities-check.mjs";

const key = (...parts) => parts.join("_");
const KEYS = {
  STRIPE_CATALOG_KEY: key("rk", "live", "catalogfixture"),
  STRIPE_LIVE_PRICE_ID: "price_fixture",
  STRIPE_LIVE_PRODUCT_ID: "prod_fixture",
  REVENUECAT_CATALOG_KEY: key("sk", "revenuecatfixture"),
  PROD_STRIPE_SECRET_API_KEY: key("rk", "live", "serverfixture"),
  SUPABASE_PRODUCTION_ACCESS_TOKEN: key("sbp", "fixture"),
  SUPABASE_PRODUCTION_PROJECT_REF: "abcdefghijklmnopqrst",
  POSTHOG_CONFIG_KEY: key("phx", "fixture"),
};

/** Providers that allow everything, except the requests `refuse` picks. */
function providers({ refuse = () => null } = {}) {
  const calls = [];
  const fetcher = async (input, init) => {
    const url = new URL(String(input));
    const method = init.method;
    calls.push({ method, host: url.host, path: url.pathname, body: init.body });
    const reply = (status, body) => new Response(JSON.stringify(body), { status });
    const refusal = refuse({ method, host: url.host, path: url.pathname });
    if (refusal) return reply(refusal, { error: { type: "invalid_request_error", message: "no permission" } });
    if (url.host === "us.posthog.com" && url.pathname.endsWith("/query/")) return reply(200, { results: [[1]] });
    if (method === "GET") return reply(200, url.pathname === "/v2/projects" ? { items: [{ id: "projfixture" }] } : { data: [], items: [] });
    if (url.host === "api.stripe.com" && url.pathname === "/v1/billing_portal/sessions") return reply(400, { error: { type: "invalid_request_error", code: "parameter_missing" } });
    if (url.host === "api.stripe.com") return reply(404, { error: { type: "invalid_request_error", code: "resource_missing" } });
    if (url.host === "api.revenuecat.com") return reply(404, { object: "error", type: "resource_missing" });
    return reply(404, { type: "invalid_request", code: "not_found" });
  };
  return { calls, fetcher };
}

async function check(part, { env = KEYS, refuse } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "abilities-"));
  const world = providers({ refuse });
  let text = "";
  const sink = { write: (chunk) => (text += chunk) };
  const receipt = join(dir, `${part}.json`);
  const code = await main(["check", "--part", part, "--receipt", receipt], { env, fetch: world.fetcher, out: sink, err: sink });
  const saved = readFileSync(receipt, "utf8");
  rmSync(dir, { recursive: true, force: true });
  return { code, text, saved, abilities: JSON.parse(saved).abilities, calls: world.calls };
}

for (const part of Object.keys(PARTS)) {
  test(`${part}: every key and permission present is ok, and no value is printed or kept`, async () => {
    const { code, text, saved, abilities } = await check(part);
    assert.equal(code, 0, text);
    assert.ok(abilities.length > 0 && abilities.every((a) => a.state === "ok" && !a.step));
    for (const value of [...Object.values(KEYS), "projfixture"]) assert.ok(!text.includes(value) && !saved.includes(value), "a value reached the output");
  });

  test(`${part}: no request can create, change or delete anything`, async () => {
    const { calls } = await check(part);
    for (const { method, path, body } of calls) {
      if (method === "GET") continue;
      const readOnlyQuery = path.endsWith("/query/") && JSON.parse(body).query.query === "SELECT 1";
      const absentTarget = path.includes(ABSENT) || path.endsWith("/0/");
      const refusedForItsMissingCustomer = path === "/v1/billing_portal/sessions" && body === "";
      assert.ok(["POST", "PATCH"].includes(method) && (readOnlyQuery || absentTarget || refusedForItsMissingCustomer), `${method} ${path}`);
    }
  });
}

test("each missing secret is named with the owner's step, and the check fails", async () => {
  const names = { payments: ["STRIPE_CATALOG_KEY", "REVENUECAT_CATALOG_KEY", "STRIPE_LIVE_PRICE_ID", "STRIPE_LIVE_PRODUCT_ID"], server: ["PROD_STRIPE_SECRET_API_KEY", "SUPABASE_PRODUCTION_ACCESS_TOKEN"], posthog: ["POSTHOG_CONFIG_KEY"] };
  for (const [part, secrets] of Object.entries(names))
    for (const name of secrets) {
      const { code, abilities } = await check(part, { env: { ...KEYS, [name]: "" } });
      assert.equal(code, 1, name);
      const gaps = abilities.filter((a) => a.state !== "ok");
      assert.deepEqual(gaps.map((a) => [a.name, a.state]), [[name, "missing"]]);
      assert.match(gaps[0].step, new RegExp(`secret ${name}`));
    }
});

test("a key that may read but not write is named with the permission to add", async () => {
  const stripe = await check("payments", { refuse: ({ method, path }) => method === "POST" && path.startsWith("/v1/prices/") && 403 });
  assert.equal(stripe.code, 1);
  assert.deepEqual(stripe.abilities.filter((a) => a.state !== "ok").map((a) => a.name), ["STRIPE_CATALOG_KEY: change prices"]);
  assert.match(stripe.text, /set Prices to Write/);

  const server = await check("server", { refuse: ({ path }) => path.startsWith("/v1/subscriptions") && 403 });
  assert.deepEqual(server.abilities.filter((a) => a.state !== "ok").map((a) => a.name), ["PROD_STRIPE_SECRET_API_KEY: read subscriptions", "PROD_STRIPE_SECRET_API_KEY: change subscriptions"]);

  const posthog = await check("posthog", { refuse: ({ path }) => path.includes("/experiments/") && 403 });
  assert.deepEqual(posthog.abilities.filter((a) => a.state !== "ok").map((a) => a.name), ["POSTHOG_CONFIG_KEY: experiment:write"]);
  assert.ok(POSTHOG_SCOPES.includes("experiment:write"));
});

test("an outage or a wrong address is unknown, never ok", async () => {
  const outage = await check("payments", { refuse: ({ host }) => host === "api.revenuecat.com" && 503 });
  assert.equal(outage.code, 1);
  assert.ok(outage.abilities.some((a) => a.state === "unknown"));
  assert.equal(writeOutcome("x", { status: 404, body: { message: "Unrecognized request URL" } }, "s").state, "unknown");
  assert.equal(writeOutcome("x", { status: 200, body: {} }, "s").state, "unknown");
  assert.equal(writeOutcome("x", { status: 0, body: null }, "s").state, "unknown");
});

test("combine reports every part, and a part that did not finish is a gap", async () => {
  const dir = mkdtempSync(join(tmpdir(), "abilities-"));
  const summary = join(dir, "summary.md");
  const combine = async (expect) => {
    let text = "";
    const code = await main(["combine", "--dir", dir, "--expect", expect], { env: { GITHUB_STEP_SUMMARY: summary }, out: { write: (c) => (text += c) } });
    return { code, text };
  };
  writeFileSync(join(dir, "payments.json"), JSON.stringify({ schema: 1, part: "payments", abilities: [{ name: "a", state: "ok", note: "set" }] }));
  assert.equal((await combine("payments")).code, 0);
  const partial = await combine("payments,server");
  assert.equal(partial.code, 1);
  assert.match(partial.text, /\| server \| this part \| unknown \|/);
  assert.match(readFileSync(summary, "utf8"), /not ready/);
  rmSync(dir, { recursive: true, force: true });
});

test("an unknown part or a missing receipt path is a usage error", async () => {
  const err = { write: () => {} };
  assert.equal(await main(["check", "--part", "apple", "--receipt", "x"], { env: {}, err }), 2);
  assert.equal(await main(["check", "--part", "payments"], { env: {}, err }), 2);
  assert.equal(await main([], { env: {}, err }), 2);
});
