import { assertEquals } from "@std/assert";
import { authenticatedClaims, signHs256 } from "../_shared/jwt.ts";
import { handleManageSubscription } from "./handler.ts";

const holder = "11111111-1111-4111-8111-111111111111", secret = "synthetic-only", origin = "https://example.test";
Deno.test("portal links are scoped to a confirmed signed-in holder with a matching environment at handoff", async () => {
  const jwt = await signHs256({ sub: holder, ...authenticatedClaims(origin), exp: Math.floor(Date.now()/1000) + 600 }, secret);
  const req = (body: unknown = {}, token = jwt) => new Request(origin, { method: "POST", headers: { Authorization: "Bearer " + token },
    body: JSON.stringify(body) });
  const calls: string[] = [], url = "https://billing.stripe.com/p/session/Synthetic";
  let allowed = true, invalidate = false;
  const deps = { jwtSecret: secret, expected: authenticatedClaims(origin), accounts: { confirmed: () => Promise.resolve(allowed) },
    limiter: { consume: () => Promise.resolve(0) }, canGrant: () => Promise.resolve(allowed),
    environment: "production" as const, subscriptions: { environment: "production" as const,
      portal: (id: string) => { calls.push(id); if (invalidate) allowed = false; return Promise.resolve(url); } } };
  assertEquals((await handleManageSubscription(req({}, "invalid"), deps)).status, 401);
  assertEquals((await handleManageSubscription(req({customer: "cus_Other"}), deps)).status, 400);
  assertEquals((await handleManageSubscription(req(), { ...deps, environment: "sandbox" })).status, 502);
  assertEquals(calls, []);
  assertEquals(await (await handleManageSubscription(req(), deps)).json(), { url });
  assertEquals(calls, [holder]);
  invalidate = true;
  assertEquals((await handleManageSubscription(req(), deps)).status, 403);
  assertEquals((await handleManageSubscription(req(), deps)).status, 403);
  assertEquals(calls, [holder, holder]);
});
