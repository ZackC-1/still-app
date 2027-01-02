import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import {
  accountFence,
  narrowFence,
  pairedFence,
  refusingFence,
  tokenOnlyFence,
  withAuthenticatedUser,
} from "./auth.ts";
import { signHs256 } from "./jwt.ts";
import { mintHs256, TEST_EXPECTED_CLAIMS } from "./test-helpers.ts";
import { jsonResponse } from "./store.ts";
import { reconcileScopedAccess, type ScopedReconcileAccess } from "../reconcile-entitlement/handler.ts";
import { processManagedCheckout, type ManagedCheckoutProcessingDeps } from "./managed-checkout-processor.ts";
import type { CheckoutRecovery } from "./managed-checkout.ts";
import type { PurchaseOperation } from "./purchase-operation-store.ts";

// The shared gate is the whole per-function trust boundary (KTD5), consolidated from four
// copy-pasted preambles — so it gets its own suite. The per-handler tests keep covering the same
// paths end-to-end through their handlers; this pins the gate's contract directly.

const SECRET = "test-jwt-secret-at-least-32-characters-long!!";
const EXPECTED = TEST_EXPECTED_CLAIMS;
const AUTH = { jwtSecret: SECRET, expected: EXPECTED };
const A = "11111111-1111-1111-1111-111111111111";

function req(method: string, jwt?: string | null): Request {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (jwt) headers.Authorization = `Bearer ${jwt}`;
  return new Request("http://x", { method, headers, body: method === "POST" ? "{}" : null });
}

function spyBody() {
  const calls: string[] = [];
  const body = (userId: string) => {
    calls.push(userId);
    return Promise.resolve(jsonResponse(200, { ok: true }));
  };
  return { body, calls };
}

Deno.test("gate: OPTIONS preflight → 204 WITH the CORS headers (they ARE the preflight contract)", async () => {
  const { body, calls } = spyBody();
  const res = await withAuthenticatedUser(req("OPTIONS"), AUTH, body);
  assertEquals(res.status, 204);
  assertEquals(res.headers.get("access-control-allow-origin"), "*");
  assertEquals(res.headers.get("access-control-allow-methods"), "POST, OPTIONS");
  assertEquals(
    res.headers.get("access-control-allow-headers"),
    "authorization, x-client-info, apikey, content-type",
  );
  assertEquals(calls.length, 0);
});

Deno.test("gate: non-POST → 405 without running the body", async () => {
  const { body, calls } = spyBody();
  assertEquals((await withAuthenticatedUser(req("GET"), AUTH, body)).status, 405);
  assertEquals((await withAuthenticatedUser(req("DELETE"), AUTH, body)).status, 405);
  assertEquals(calls.length, 0);
});

Deno.test("gate: 401/405 rejections still carry CORS headers — browsers must read the error status", async () => {
  const { body } = spyBody();
  const unauth = await withAuthenticatedUser(req("POST", null), AUTH, body);
  assertEquals(unauth.status, 401);
  assertEquals(unauth.headers.get("access-control-allow-origin"), "*");
  const wrongMethod = await withAuthenticatedUser(req("GET"), AUTH, body);
  assertEquals(wrongMethod.status, 405);
  assertEquals(wrongMethod.headers.get("access-control-allow-origin"), "*");
});

Deno.test("gate: fails CLOSED on misconfiguration — ES256 token with no jwksUrl, or an empty secret", async () => {
  const { body, calls } = spyBody();
  // Hosted-shaped token reaching a gate configured without a JWKS endpoint → 401, never a throw.
  const hs = await mintHs256({ sub: A }, SECRET);
  assertEquals(
    (await withAuthenticatedUser(req("POST", hs), { jwtSecret: "", expected: EXPECTED }, body)).status,
    401,
  );
  assertEquals(calls.length, 0);
});

Deno.test("gate: missing / malformed Authorization → 401", async () => {
  const { body, calls } = spyBody();
  assertEquals((await withAuthenticatedUser(req("POST", null), AUTH, body)).status, 401);
  const noBearerHeaders = { Authorization: "Token abc" };
  const noBearer = new Request("http://x", { method: "POST", headers: noBearerHeaders, body: "{}" });
  assertEquals((await withAuthenticatedUser(noBearer, AUTH, body)).status, 401);
  assertEquals(calls.length, 0);
});

Deno.test("gate: signature-valid token with wrong claims → 401 (defense in depth)", async () => {
  const { body, calls } = spyBody();
  const evil = await signHs256(
    { sub: A, iss: "https://evil.example/auth/v1", aud: "authenticated", role: "authenticated" },
    SECRET,
  );
  assertEquals((await withAuthenticatedUser(req("POST", evil), AUTH, body)).status, 401);
  assertEquals(calls.length, 0);
});

Deno.test("gate: non-UUID subject → 401 — the body never sees an unproven id", async () => {
  const { body, calls } = spyBody();
  const jwt = await mintHs256({ sub: "not-a-uuid" }, SECRET);
  assertEquals((await withAuthenticatedUser(req("POST", jwt), AUTH, body)).status, 401);
  assertEquals(calls.length, 0);
});

Deno.test("gate: valid token → body runs exactly once with the VERIFIED subject", async () => {
  const { body, calls } = spyBody();
  const jwt = await mintHs256({ sub: A }, SECRET);
  const res = await withAuthenticatedUser(req("POST", jwt), AUTH, body);
  assertEquals(res.status, 200);
  assertEquals(calls, [A]);
});

Deno.test("gate: a throwing body → CORS-carrying 500 that leaks no detail (never the platform 500)", async () => {
  const jwt = await mintHs256({ sub: A }, SECRET);
  const res = await withAuthenticatedUser(req("POST", jwt), AUTH, () =>
    Promise.reject(new Error("pg: connection refused to db.internal:5432")),
  );
  assertEquals(res.status, 500);
  assertEquals(res.headers.get("access-control-allow-origin"), "*");
  const bodyJson = await res.json();
  assertEquals(bodyJson, { error: "internal" }); // no internal detail crosses the wire
});

Deno.test("gate: expired-but-signature-valid token → 401", async () => {
  const { body, calls } = spyBody();
  const expired = await signHs256(
    { sub: A, iss: EXPECTED.iss, aud: EXPECTED.aud, role: EXPECTED.role, exp: 1000 }, // 1970
    SECRET,
  );
  assertEquals((await withAuthenticatedUser(req("POST", expired), AUTH, body)).status, 401);
  assertEquals(calls.length, 0);
});

const B = "22222222-2222-2222-2222-222222222222";

function fenceToken(claims: { sub?: string; exp?: number; is_anonymous?: boolean } = {}) {
  return mintHs256({ sub: A, exp: Math.floor(Date.now() / 1000) + 60, ...claims }, SECRET);
}

Deno.test("fence: confirm makes exactly one live lookup per call and never caches", async () => {
  const token = await fenceToken();
  const calls: string[][] = [];
  const deps = { ...AUTH, accounts: {
    confirmed: (token: string, holder: string) => {
      calls.push([token, holder]);
      return Promise.resolve(true);
    },
  } };
  const fence = accountFence(deps, { token, holder: A });
  assertEquals(calls, []);
  assertEquals(Object.isFrozen(fence), true);
  for (let i = 0; i < 3; i++) assertEquals(await fence.confirm(), true);
  assertEquals(calls, [[token, A], [token, A], [token, A]]);
});

Deno.test("fence: a refused, throwing or missing lookup confirms nothing and never throws", async () => {
  const token = await fenceToken();
  const denied = { confirmed: () => Promise.resolve(false) };
  const rejected = { confirmed: () => Promise.reject(new Error("lookup failed")) };
  for (const accounts of [denied, rejected, undefined]) {
    const fence = accountFence({ ...AUTH, accounts }, { token, holder: A });
    assertEquals(await fence.confirm(), false);
    assertEquals(fence.current(), false);
  }

  let calls = 0;
  const accounts = { confirmed: () => { calls++; return Promise.resolve(true); } };
  for (const token of [
    await fenceToken({ sub: B }),
    await fenceToken({ is_anonymous: true }),
    await fenceToken({ exp: Math.floor(Date.now() / 1000) - 1 }),
  ]) {
    const fence = accountFence({ ...AUTH, accounts }, { token, holder: A });
    assertEquals(await fence.confirm(), false);
    assertEquals(fence.current(), false);
  }
  assertEquals(calls, 0);
});

Deno.test("fence: current is false before the first confirm and makes no lookup", async () => {
  let calls = 0;
  const accounts = { confirmed: () => { calls++; return Promise.resolve(true); } };
  const fence = accountFence({ ...AUTH, accounts }, { token: await fenceToken(), holder: A });
  assertEquals(fence.current(), false);
  assertEquals(calls, 0);
});

Deno.test("fence: the latest result wins", async () => {
  const deps = { ...AUTH, accounts: { confirmed: () => Promise.resolve(true) } };
  const fence = accountFence(deps, { token: await fenceToken(), holder: A });
  for (const allowed of [true, false, true]) {
    deps.accounts = { confirmed: () => Promise.resolve(allowed) };
    assertEquals(await fence.confirm(), allowed);
    assertEquals(fence.current(), allowed);
  }
});

Deno.test("fence: current turns false when the token's own expiry passes, with no new lookup", async () => {
  const realNow = Date.now;
  const exp = Math.floor(realNow() / 1000) + 60;
  let calls = 0;
  const accounts = { confirmed: () => { calls++; return Promise.resolve(true); } };
  const fence = accountFence({ ...AUTH, accounts }, { token: await fenceToken({ exp }), holder: A });
  try {
    assertEquals(await fence.confirm(), true);
    assertEquals(fence.current(), true);
    Date.now = () => exp * 1000 + 1;
    assertEquals(fence.current(), false);
    assertEquals(calls, 1);
  } finally {
    Date.now = realNow;
  }
});

Deno.test("fence: grant runs confirmation then the gate then checks the deadline", async () => {
  const realNow = Date.now;
  const exp = Math.floor(realNow() / 1000) + 60;
  const order: string[] = [];
  let confirmed = false;
  let allowed = false;
  const accounts = {
    confirmed: () => { order.push("confirm"); return Promise.resolve(confirmed); },
  };
  const fence = accountFence({ ...AUTH, accounts }, { token: await fenceToken({ exp }), holder: A }, () => {
    order.push("gate");
    if (allowed) Date.now = () => exp * 1000 + 1;
    return Promise.resolve(allowed);
  });

  try {
    assertEquals(await fence.grant(), false);
    assertEquals(order.splice(0), ["confirm"]);
    confirmed = true;
    assertEquals(await fence.grant(), false);
    assertEquals(order.splice(0), ["confirm", "gate"]);
    allowed = true;
    assertEquals(await fence.grant(), false);
    assertEquals(order, ["confirm", "gate"]);
  } finally {
    Date.now = realNow;
  }
});

Deno.test("fence: grant and grantReusing propagate a gate error unchanged", async () => {
  const accounts = { confirmed: () => Promise.resolve(true) };
  const error = new Error("gate failed");
  const fence = accountFence({ ...AUTH, accounts }, { token: await fenceToken(), holder: A },
    () => Promise.reject(error));
  assertStrictEquals(await assertRejects(fence.grant), error);
  assertStrictEquals(await assertRejects(fence.grantReusing), error);
});

Deno.test("fence: grantReusing skips lookup and skips the gate once confirmation fails", async () => {
  let calls = 0;
  let gates = 0;
  let confirmed = true;
  const accounts = { confirmed: () => { calls++; return Promise.resolve(confirmed); } };
  const fence = accountFence({ ...AUTH, accounts }, { token: await fenceToken(), holder: A },
    () => { gates++; return Promise.resolve(true); });
  assertEquals(await fence.confirm(), true);
  assertEquals(await fence.grantReusing(), true);
  assertEquals([calls, gates], [1, 1]);
  confirmed = false;
  assertEquals(await fence.confirm(), false);
  assertEquals(await fence.grantReusing(), false);
  assertEquals([calls, gates], [2, 1]);
});

Deno.test("pairedFence: confirms holder then source, stops at failure and needs both deadlines", async () => {
  let holderAllowed = false;
  let sourceAllowed = false;
  let gates = 0;
  const order: string[] = [];
  const gate = () => { gates++; return Promise.resolve(false); };
  const holder = accountFence({
    ...AUTH, accounts: { confirmed: () => { order.push("holder"); return Promise.resolve(holderAllowed); } },
  }, { token: await fenceToken(), holder: A }, gate);
  const source = accountFence({
    ...AUTH, accounts: { confirmed: () => { order.push("source"); return Promise.resolve(sourceAllowed); } },
  }, { token: await fenceToken({ sub: B }), holder: B }, gate);
  const pair = pairedFence(holder, source);

  assertEquals(Object.isFrozen(pair), true);
  assertEquals(await pair.confirm(), false);
  assertEquals(order.splice(0), ["holder"]);
  holderAllowed = true;
  assertEquals(await pair.confirm(), false);
  assertEquals(pair.current(), false);
  assertEquals(order.splice(0), ["holder", "source"]);
  sourceAllowed = true;
  assertEquals(await pair.grant(), true);
  assertEquals(pair.current(), true);
  assertEquals(order.splice(0), ["holder", "source"]);
  assertEquals(await pair.grantReusing(), true);
  assertEquals(order, []);
  holderAllowed = false;
  assertEquals(await holder.confirm(), false);
  assertEquals(pair.current(), false);
  assertEquals(await pair.grantReusing(), false);
  assertEquals(gates, 0);
});

Deno.test("narrowFence: base then extra gate then current, skips a refused base and propagates gate errors", async () => {
  const order: string[] = [];
  const error = new Error("extra gate failed");
  let baseAllowed = true;
  let gateFailure = false;
  const base = {
    confirm: () => { order.push("confirm"); return Promise.resolve(true); },
    current: () => { order.push("current"); return true; },
    grant: () => { order.push("grant"); return Promise.resolve(baseAllowed); },
    grantReusing: () => { order.push("reuse"); return Promise.resolve(baseAllowed); },
  };
  const fence = narrowFence(base, () => {
    order.push("extra");
    return gateFailure ? Promise.reject(error) : Promise.resolve(true);
  });

  assertEquals(Object.isFrozen(fence), true);
  assertEquals(await fence.confirm(), true);
  assertEquals(fence.current(), true);
  assertEquals(order.splice(0), ["confirm", "current"]);
  assertEquals(await fence.grant(), true);
  assertEquals(order.splice(0), ["grant", "extra", "current"]);
  assertEquals(await fence.grantReusing(), true);
  assertEquals(order.splice(0), ["reuse", "extra", "current"]);
  baseAllowed = false;
  assertEquals(await fence.grant(), false);
  assertEquals(await fence.grantReusing(), false);
  assertEquals(order.splice(0), ["grant", "reuse"]);
  baseAllowed = true;
  gateFailure = true;
  assertStrictEquals(await assertRejects(fence.grant), error);
  assertStrictEquals(await assertRejects(fence.grantReusing), error);
  assertEquals(order, ["grant", "extra", "reuse", "extra"]);
});

Deno.test("named fences never make a live call", async () => {
  for (const [fence, permitsGrant] of [[refusingFence, false], [tokenOnlyFence, true]] as const) {
    assertEquals(Object.isFrozen(fence), true);
    assertEquals(await fence.confirm(), true);
    assertEquals(fence.current(), true);
    assertEquals(await fence.grant(), permitsGrant);
    assertEquals(await fence.grantReusing(), permitsGrant);
  }
});

function compileOnlyFenceChecks(
  access: ScopedReconcileAccess,
  operation: PurchaseOperation,
  recovery: CheckoutRecovery,
  deps: ManagedCheckoutProcessingDeps,
): void {
  void reconcileScopedAccess(A, access, "t", {}, refusingFence);
  void processManagedCheckout(operation, recovery, deps, refusingFence);
  // @ts-expect-error: Reconcile requires all four fence methods.
  void reconcileScopedAccess(A, access, "t", {}, { confirm: () => Promise.resolve(true), current: () => true });
  // @ts-expect-error: Reconcile requires an explicit fence.
  void reconcileScopedAccess(A, access, "t", {});
  // @ts-expect-error: Checkout requires all four fence methods.
  void processManagedCheckout(operation, recovery, deps, { confirm: () => Promise.resolve(true), current: () => true });
  // @ts-expect-error: Checkout requires an explicit fence.
  void processManagedCheckout(operation, recovery, deps);
}

Deno.test("paid-route engines require an AccountFence (compile-time)", () => {
  assertEquals(typeof compileOnlyFenceChecks, "function");
});
