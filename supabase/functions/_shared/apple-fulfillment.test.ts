// deno-lint-ignore-file require-await
// Async test ports deliberately match production contracts.
import { assertEquals } from "@std/assert";
import { acceptsAppleProduct } from "./apple-products.ts";
import { handleLinkAppleAccess, handleVerifyAppleAccess, HttpConfirmedAppleAccounts, type AppleFulfillmentDeps } from "./apple-fulfillment.ts";
import { signHs256 } from "./jwt.ts";
import { authenticatedClaims } from "./jwt.ts";
import type { AppleAccessLink, AppleAccessCommit } from "./apple-access-store.ts";
import type { VerifiedAppleTransaction } from "./apple-access.ts";

const A = "11111111-1111-1111-1111-111111111111", B = "22222222-2222-2222-2222-222222222222", RIGHT = "33333333-3333-3333-3333-333333333333";
const OP = "44444444-4444-4444-4444-444444444444";
const SECRET = "synthetic-only-apple-test-secret";
const expected = authenticatedClaims("https://synthetic.example.invalid");
const evidence = { bundleId: "com.example.still", productId: "still_pro_v3", signedTransaction: "eyJhbGciOiJFUzI1NiJ9.e30.signature" };
const tx: VerifiedAppleTransaction = { key: "a".repeat(64), environment: "sandbox", bundleId: evidence.bundleId,
  productId: "still_pro_v3", originalTransactionId: "900719925474099312345", transactionId: "12345", active: true };
const userClaims = (holder: string) => ({ sub: holder, exp: Date.now()/1000 + 600, iss: expected.iss, role: "authenticated", aud: "authenticated" });
const token = (holder = A, patch = {}) => signHs256({ ...userClaims(holder), ...patch }, SECRET);
const body = () => ({ intendedAccountId: A, expectedOwnershipRevision: 0, operationId: OP, evidence });
function request(value: unknown, auth?: string, ip = "192.0.2.1") {
  return new Request("https://synthetic.example.invalid/functions/v1/apple", { method: "POST", headers: {
    "content-type": "application/json", ...(ip ? { "x-real-ip": ip } : {}), ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(value) });
}
function setup(transaction: VerifiedAppleTransaction = tx) {
  const calls: string[] = []; let link: AppleAccessLink | undefined;
  const controls = { authentic: true, fresh: true, confirmation: true, confirmedAccount: true, wait: 0, commitStatus: "linked" as AppleAccessCommit["status"], wrongHolder: false, issuerClockOffset: 0 };
  const deps: AppleFulfillmentDeps = { jwtSecret: SECRET, expected,
    limiter: { consume: async () => { calls.push("limit"); return controls.wait; } },
    accounts: { confirmed: async () => { calls.push("account"); return controls.confirmedAccount; } },
    access: { signer: { environment: "sandbox", sign: async (right, kind) => { calls.push("sign"); return JSON.stringify({ right, kind }); },
      signAppleBinding: async b => { calls.push("binding"); return JSON.stringify(b); } },
      verifier: { authenticate: async () => { calls.push("authenticate"); return controls.authentic ? transaction : null; },
        refresh: async () => { calls.push("refresh"); return controls.fresh ? transaction : null; } },
      store: { begin: async () => { calls.push("begin"); return OP; },
        commit: async (_tx, _token, supplied) => {
          calls.push("commit"); link = supplied;
          if (["stale", "owned_elsewhere", "revoked"].includes(controls.commitStatus)) return { status: controls.commitStatus } as AppleAccessCommit;
          return { status: supplied ? controls.commitStatus : "verified", issuer_time: 1000 + controls.issuerClockOffset,
            right: { right: RIGHT, holder: controls.wrongHolder ? B : supplied?.holder ?? RIGHT, revision: supplied ? 1 : 0, verified_at: 1000 } } as AppleAccessCommit;
        }, confirm: async () => { calls.push("confirm"); return controls.confirmation; } } } };
  return { deps, controls, calls, link: () => link };
}
Deno.test("accountless verification signs stable scoped local proof and transaction binding", async () => {
  const s = setup(); const response = await handleVerifyAppleAccess(request({ schema: 1, transaction: evidence }), s.deps);
  const result = await response.json();
  assertEquals(result.status, "verified"); assertEquals(result.localRight, RIGHT);
  assertEquals(JSON.parse(result.proofs[0]).right.holder, RIGHT);
  assertEquals(JSON.parse(result.nativeBinding).originalTransactionId, tx.originalTransactionId);
  assertEquals(s.link(), undefined);
  assertEquals(s.calls, ["limit", "authenticate", "begin", "refresh", "commit", "sign", "binding", "confirm"]);
});
Deno.test("production sandbox review uses isolated local store and never the account-link path", async () => {
  const live = setup({ ...tx, environment: "production" });
  const review = setup();
  const reviewEvidence = { ...evidence, signedTransaction: `e30.${btoa('{"environment":"Sandbox"}').replaceAll("=", "")}.signature` };
  const production = { ...live.deps.access!, signer: { ...live.deps.access!.signer, environment: "production" as const } };
  const isolated = { ...review.deps.access!, signer: production.signer };
  const deps = { ...live.deps, access: production, reviewAccess: isolated };
  const response = await (await handleVerifyAppleAccess(request({ schema: 1, transaction: reviewEvidence }), deps)).json();
  assertEquals(response.status, "verified");
  assertEquals(response.proofs.length, 1);
  assertEquals(JSON.parse(response.nativeBinding).schema, 2);
  assertEquals(JSON.parse(response.nativeBinding).environment, "production");
  assertEquals(JSON.parse(response.nativeBinding).transactionEnvironment, "sandbox");
  assertEquals(review.link(), undefined);
  assertEquals(live.calls.includes("begin"), false);
  const before = review.calls.length;
  live.controls.authentic = false; // Real production verifier rejects a sandbox transaction.
  await handleLinkAppleAccess(request({ ...body(), evidence: reviewEvidence }, await token()), deps);
  assertEquals(review.calls.length, before);
  assertEquals(live.calls.includes("commit"), false);
  const disabled = await (await handleVerifyAppleAccess(request({ schema: 1, transaction: reviewEvidence }), { ...deps, reviewAccess: undefined })).json();
  assertEquals(disabled.status, "unavailable");
  assertEquals(review.calls.length, before);
  review.controls.authentic = false;
  const forged = await (await handleVerifyAppleAccess(request({ schema: 1, transaction: reviewEvidence }), deps)).json();
  assertEquals(forged.status, "unavailable");
  assertEquals(review.calls.slice(before), ["authenticate"]);
});
Deno.test("first explicit link returns exact native session contract and derives holder solely from JWT", async () => {
  const s = setup(); const response = await handleLinkAppleAccess(request(body(), await token()), s.deps);
  const result = await response.json();
  assertEquals(Object.keys(result).sort(), ["accountProof", "issuerTime", "localProof", "nativeBinding", "ownershipRevision", "status"]);
  assertEquals(result.status, "linked"); assertEquals(JSON.parse(result.accountProof).right.holder, A);
  assertEquals(JSON.parse(result.localProof).right.holder, RIGHT);
  assertEquals(s.link(), { holder: A, operation: OP, expectedRevision: 0 });
});
Deno.test("family purchase can issue existing local proof/binding but cannot link or transfer account ownership", async () => {
  const family = { ...tx, localOnly: true as const };
  const local = setup(family);
  const result = await (await handleVerifyAppleAccess(request({ schema: 1, transaction: evidence }), local.deps)).json();
  assertEquals(result.status, "verified"); assertEquals(JSON.parse(result.proofs[0]).right.holder, RIGHT);
  for (const value of [body(), { ...body(), sourceAccountId: B, sourceAuthority: await token(B) }]) {
    const link = setup(family);
    assertEquals((await (await handleLinkAppleAccess(request(value, await token()), link.deps)).json()).status, "unavailable");
    assertEquals(link.calls.includes("begin"), false); assertEquals(link.calls.includes("commit"), false);
  }
});
Deno.test("forged, foreign, missing-expiry and anonymous account authority cannot mutate ownership", async t => {
  for (const patch of [{ iss: "https://foreign.example/auth/v1" }, { role: "service_role" }, { aud: "anon" },
    { exp: undefined }, { exp: 1 }, { is_anonymous: true }]) {
    await t.step(JSON.stringify(patch), async () => {
      const s = setup(); const response = await handleLinkAppleAccess(request(body(), await token(A, patch)), s.deps);
      assertEquals([401, 403].includes(response.status), true); assertEquals(s.calls.includes("commit"), false);
    });
  }
  const s = setup(); await handleLinkAppleAccess(request({ ...body(), intendedAccountId: B }, await token()), s.deps);
  assertEquals(s.calls.includes("authenticate"), false);
});
Deno.test("transfer needs two distinct fresh confirmed project account authorities", async t => {
  const first = body();
  await t.step("both authenticated accounts reach explicit CAS transfer", async () => {
    const s = setup(); await handleLinkAppleAccess(request({ ...first, sourceAccountId: B, sourceAuthority: await token(B) }, await token()), s.deps);
    assertEquals(s.link()?.sourceHolder, B);
    assertEquals(s.calls.filter(c => c === "account").length, 6);
  });
  for (const sourceAuthority of [await token(A), await token(B, { iss: "https://other.example/auth/v1" }), await token(B, { exp: 1 }), "forged"]) {
    await t.step("invalid source token", async () => {
      const s = setup(); const response = await handleLinkAppleAccess(request({ ...first, sourceAccountId: B, sourceAuthority }, await token()), s.deps);
      assertEquals(response.status, 403); assertEquals(s.calls.includes("commit"), false);
    });
  }
  await t.step("a supplied source string without its proof is rejected", async () => {
    const s = setup(); const response = await handleLinkAppleAccess(request({ ...first, sourceAccountId: B }, await token()), s.deps);
    assertEquals(response.status, 400); assertEquals(s.calls.includes("commit"), false);
  });
});
Deno.test("conflict/stale/refund/provider ambiguity/signing race return no access authority", async t => {
  for (const status of ["owned_elsewhere", "stale", "revoked"] as const) await t.step(status, async () => {
    const s = setup(); s.controls.commitStatus = status;
    assertEquals((await (await handleLinkAppleAccess(request(body(), await token()), s.deps)).json()).status, status === "revoked" ? "unavailable" : status);
    assertEquals(s.calls.includes("sign"), false);
  });
  for (const control of ["authentic", "fresh", "confirmation"] as const) await t.step(control, async () => {
    const s = setup(); s.controls[control] = false;
    const result = await (await handleVerifyAppleAccess(request({ schema: 1, transaction: evidence }), s.deps)).json();
    assertEquals(["unavailable", "stale"].includes(result.status), true); assertEquals("proofs" in result, false);
  });
  const s = setup(); s.controls.wrongHolder = true;
  assertEquals((await (await handleLinkAppleAccess(request(body(), await token()), s.deps)).json()).status, "unavailable");
  assertEquals(s.calls.includes("sign"), false);
});
Deno.test("input bytes, peer rate limit and missing configuration fail closed before provider work", async t => {
  for (const value of [{ schema: 1, transaction: evidence, environment: "sandbox" }, { schema: 1, transaction: { ...evidence, extra: A } },
    { schema: 1, transaction: { ...evidence, signedTransaction: "x".repeat(40_000) } }]) await t.step("invalid closed request", async () => {
      const s = setup(); assertEquals((await handleVerifyAppleAccess(request(value), s.deps)).status, 400);
      assertEquals(s.calls.includes("authenticate"), false);
    });
  const missing = setup(); await handleVerifyAppleAccess(request({ schema: 1, transaction: evidence }, undefined, ""), missing.deps);
  assertEquals(missing.calls, []);
  const limited = setup(); limited.controls.wait = 30;
  assertEquals((await handleVerifyAppleAccess(request({ schema: 1, transaction: evidence }), limited.deps)).status, 429);
  assertEquals(limited.calls, ["limit"]);
  const s = setup(); assertEquals((await (await handleVerifyAppleAccess(request({ schema: 1, transaction: evidence }), { ...s.deps, access: undefined })).json()).status, "unavailable");
});
Deno.test("live account confirmation binds the intended auth user and fails on unconfirmed/deleted responses", async () => {
  const original = globalThis.fetch; let user: unknown = { id: A, email_confirmed_at: new Date().toISOString(), is_anonymous: false };
  try {
    globalThis.fetch = async (input, init) => {
      assertEquals(input, "https://synthetic.example.invalid/auth/v1/user");
      assertEquals((init?.headers as Record<string,string>).Authorization, "Bearer synthetic-user-token");
      assertEquals(init?.redirect, "error");
      return new Response(JSON.stringify(user), { status: user ? 200 : 401 });
    };
    const accounts = new HttpConfirmedAppleAccounts("https://synthetic.example.invalid", "synthetic-public-key");
    assertEquals(await accounts.confirmed("synthetic-user-token", A), true);
    for (const bad of [{ id: B, email_confirmed_at: new Date().toISOString() }, { id: A },
      { id: A, email_confirmed_at: "nonsense" }, { id: A, email_confirmed_at: new Date().toISOString(), is_anonymous: true }, null]) {
      user = bad; assertEquals(await accounts.confirmed("synthetic-user-token", A), false);
    }
  } finally { globalThis.fetch = original; }
});

Deno.test("account authority lost during provider verification cannot commit a link", async () => {
  const s = setup();
  const deps: AppleFulfillmentDeps = { ...s.deps, access: { ...s.deps.access!, verifier: {
    ...s.deps.access!.verifier, refresh: async () => { s.controls.confirmedAccount = false; return tx; },
  } } };
  const result = await (await handleLinkAppleAccess(request(body(), await token()), deps)).json();
  assertEquals(result.status, "unavailable"); assertEquals(s.calls.includes("commit"), false);
});

Deno.test("stalled body cannot treat partial valid JSON as a completed ownership request", async () => {
  const s = setup(); let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new TextEncoder().encode(JSON.stringify({ schema: 1, transaction: evidence })));
  }, cancel() { cancelled = true; return new Promise(() => {}); } });
  const req = new Request("https://synthetic.example.invalid/apple", { method: "POST", headers: { "x-real-ip": "192.0.2.1" }, body: stream });
  assertEquals((await handleVerifyAppleAccess(req, s.deps)).status, 400);
  assertEquals(cancelled, true); assertEquals(s.calls.includes("authenticate"), false);
});

Deno.test("verified refund persists without stale link authority and never grants", async () => {
  for (const transfer of [false, true]) {
    const s = setup(); s.controls.commitStatus = "revoked";
    const deps: AppleFulfillmentDeps = { ...s.deps, access: { ...s.deps.access!, verifier: {
      ...s.deps.access!.verifier, refresh: async () => { s.controls.confirmedAccount = false; return { ...tx, active: false }; },
    } } };
    const value = transfer ? { ...body(), sourceAccountId: B, sourceAuthority: await token(B) } : body();
    assertEquals(await (await handleLinkAppleAccess(request(value, await token()), deps)).json(), { status: "unavailable" });
    assertEquals(s.calls.includes("commit"), true); assertEquals(s.link(), undefined);
    assertEquals(s.calls.includes("sign"), false); assertEquals(s.calls.includes("binding"), false);
  }
  const wrongScope = setup(); wrongScope.controls.commitStatus = "revoked";
  const deps = { ...wrongScope.deps, access: { ...wrongScope.deps.access!, verifier: {
    ...wrongScope.deps.access!.verifier, refresh: async () => ({ ...tx, active: false, key: "b".repeat(64) }),
  } } };
  await handleLinkAppleAccess(request(body(), await token()), deps);
  assertEquals(wrongScope.calls.includes("commit"), false);
});
Deno.test("Apple issuer clock must equal the freshly verified right clock before any signing", async () => {
  for (const offset of [-1, 1]) {
    for (const link of [false, true]) {
      const s = setup(); s.controls.issuerClockOffset = offset;
      const result = link ? await handleLinkAppleAccess(request(body(), await token()), s.deps) : await handleVerifyAppleAccess(request({ schema: 1, transaction: evidence }), s.deps);
      assertEquals(await result.json(), { status: "unavailable" }); assertEquals(s.calls.includes("sign"), false);
    }
  }
});


Deno.test("link and transfer authority lost while signing cannot return either proof", async t => {
  for (const lost of [A, B]) await t.step(lost === A ? "destination" : "source", async () => {
    const s = setup(); let lostDuringSigning = false;
    const deps: AppleFulfillmentDeps = { ...s.deps,
      accounts: { confirmed: async (_token, holder) => !(lostDuringSigning && holder === lost) },
      access: { ...s.deps.access!, signer: { ...s.deps.access!.signer,
        signAppleBinding: async binding => { lostDuringSigning = true; return JSON.stringify(binding); } } } };
    const result = await (await handleLinkAppleAccess(request({ ...body(), sourceAccountId: B, sourceAuthority: await token(B) }, await token()), deps)).json();
    assertEquals(result, { status: "stale" });
    assertEquals(s.calls.includes("confirm"), false);
  });
});
Deno.test("link JWT expires during signing and no authority escapes", async () => {
  const s = setup(); const originalNow = Date.now; const start = originalNow();
  const jwt = await token(A, { exp: Math.floor(start / 1000) + 600 });
  const deps: AppleFulfillmentDeps = { ...s.deps, access: { ...s.deps.access!, signer: { ...s.deps.access!.signer,
    signAppleBinding: async binding => { Date.now = () => start + 601_000; return JSON.stringify(binding); } } } };
  try { assertEquals(await (await handleLinkAppleAccess(request(body(), jwt), deps)).json(), { status: "stale" }); }
  finally { Date.now = originalNow; }
});

Deno.test("link and both transfer authorities remain current through final Auth and SQL latency", async t => {
  for (const boundary of ["link-auth", "link-sql", "destination-auth", "source-auth", "destination-during-source", "transfer-sql"] as const) {
    for (const expires of [false, true]) await t.step(`${boundary}: ${expires ? "expired" : "current"}`, async () => {
      const s = setup(); const old = Date.now; const start = old(); const transfer = !boundary.startsWith("link");
      const jwt = await token(A, { exp: start / 1000 + (boundary === "source-auth" ? 1200 : 600) });
      const sourceAuthority = await token(B, { exp: start / 1000 + (boundary === "source-auth" ? 600 : 1200) });
      let confirmations = 0;
      const advance = () => { if (expires) Date.now = () => start + 601_000; };
      const deps: AppleFulfillmentDeps = { ...s.deps,
        accounts: { confirmed: async () => {
          const call = ++confirmations;
          if ((boundary === "link-auth" && call === 3) || (boundary === "destination-auth" && call === 5) ||
            ((boundary === "source-auth" || boundary === "destination-during-source") && call === 6)) advance();
          return true;
        } },
        access: { ...s.deps.access!, store: { ...s.deps.access!.store,
          confirm: async (...args) => { const valid = await s.deps.access!.store.confirm(...args);
            if (boundary.endsWith("sql")) advance(); return valid; } } } };
      try {
        const value = transfer ? { ...body(), sourceAccountId: B, sourceAuthority } : body();
        const result = await (await handleLinkAppleAccess(request(value, jwt), deps)).json();
        assertEquals(result.status, expires ? "stale" : "linked");
        assertEquals("accountProof" in result, !expires); assertEquals("localProof" in result, !expires);
      } finally { Date.now = old; }
    });
  }
});

Deno.test("Apple schema 2 opt-in versions proofs independently of the existing native binding", async () => {
  const s = setup();
  const access = s.deps.access!;
  const deps: AppleFulfillmentDeps = { ...s.deps, access: { ...access, signer: { ...access.signer,
    signV2: (right, scope = "account") => Promise.resolve(scope + ":" + right.term) } } };
  const local = await (await handleVerifyAppleAccess(request({ schema: 1, access_schema: 2, transaction: evidence }), deps)).json();
  assertEquals([local.schema,local.proofs,JSON.parse(local.nativeBinding).schema], [2,["apple_local:lifetime"],1]);
  const linked = await (await handleLinkAppleAccess(request({ ...body(), access_schema: 2 }, await token()), deps)).json();
  assertEquals([linked.accountProof,linked.localProof], ["account:lifetime","apple_local:lifetime"]);
  assertEquals((await handleVerifyAppleAccess(request({ schema: 1, access_schema: 3, transaction: evidence }), deps)).status,400);
});

Deno.test("only schema 2 signs an Apple subscription and its local proof stops at the verified period", async () => {
  const monthly = { ...tx, productId: "still_pro_monthly" as const, subscriptionGroupId: "901", purchasedAt: 800,
    subscription: { autoRenew: true, billingRetry: false, signedAt: 900, expiresAt: 5000, refunded: false, renewal: false } };
  const s = setup(monthly);
  const base = s.deps.access!;
  const access = { ...base, signer: { ...base.signer, signV2: async (r: unknown) => JSON.stringify(r) } };
  const transaction = { ...evidence, productId: monthly.productId };
  const deps: AppleFulfillmentDeps = { ...s.deps, access };
  const old = await (await handleVerifyAppleAccess(request({ schema: 1, transaction }), deps)).json();
  assertEquals(old.status, "unavailable");
  assertEquals(s.calls.includes("commit"), false);
  for (const path of ["qa", "production", "review"]) {
    const review = path === "review";
    const signer = { ...access.signer, environment: "production" as const };
    const production = setup({ ...monthly, environment: "production" });
    const prod = { ...production.deps, access: { ...production.deps.access!, signer }, reviewAccess: { ...access, signer } };
    const current = await (await handleVerifyAppleAccess(request({ schema: 1, access_schema: 2,
      transaction: review ? { ...transaction, signedTransaction: "eyJhbGciOiJFUzI1NiJ9.eyJlbnZpcm9ubWVudCI6IlNhbmRib3gifQ.sig" } : transaction }), path === "qa" ? deps : prod)).json();
    assertEquals(current.status, "verified");
    assertEquals(production.calls.includes("commit"), path === "production");
    const binding = JSON.parse(current.nativeBinding);
    assertEquals(binding.environment, path === "qa" ? "sandbox" : "production");
    assertEquals([binding.productId, binding.expiresAt, binding.transactionEnvironment], [monthly.productId, 5000, review ? "sandbox" : undefined]);
    assertEquals(JSON.parse(current.proofs[0]).term, "subscription");
  }
  const linked = await (await handleLinkAppleAccess(request({ ...body(), access_schema: 2, evidence: transaction }, await token()), deps)).json();
  assertEquals([linked.status, JSON.parse(linked.accountProof).holder, JSON.parse(linked.localProof).holder], ["linked", A, RIGHT]);
});

Deno.test("a backup purchase never reaches either Apple proof route", async () => {
  const s = setup({ ...tx, productId: "still_pro_trial_30d" });
  const trial = { ...evidence, productId: "still_pro_trial_30d" };
  await handleVerifyAppleAccess(request({ schema: 1, access_schema: 2, transaction: trial }), s.deps);
  await handleLinkAppleAccess(request({ ...body(), access_schema: 2, evidence: trial }, await token()), s.deps);
  assertEquals(s.calls.includes("begin"), false);
});

Deno.test("new lifetime links retry queued web cancellations before the final account fence", async () => {
  const s = setup();
  const deps: AppleFulfillmentDeps = { ...s.deps, retryPendingCancellations: async () => {
    s.calls.push("retry"); throw new Error("temporary checkout failure");
  } };
  await handleVerifyAppleAccess(request({ schema: 1, transaction: evidence }), deps);
  assertEquals(s.calls.includes("retry"), false);
  const linked = await (await handleLinkAppleAccess(request(body(), await token()), deps)).json();
  assertEquals(linked.status, "linked");
  assertEquals(s.calls.filter(c => c === "retry").length, 1);
  assertEquals(s.calls.indexOf("retry") < s.calls.lastIndexOf("confirm"), true);
  s.controls.commitStatus = "owned_elsewhere";
  await handleLinkAppleAccess(request(body(), await token()), deps);
  assertEquals(s.calls.filter(c => c === "retry").length, 1);
});

Deno.test("App Review allows subscriptions only with schema 2 and keeps trial receipts off the device route", () => {
  for (const product of ["still_pro_monthly", "still_pro_yearly"]) {
    assertEquals(acceptsAppleProduct(product, 1, "device"), false);
    assertEquals(acceptsAppleProduct(product, 2, "device"), true);
    assertEquals(acceptsAppleProduct(product, 2, "backup"), false);
  }
  assertEquals(acceptsAppleProduct("still_pro_v3", 1, "device"), true);
  assertEquals(acceptsAppleProduct("still_pro_v3", 2, "device"), true);
  assertEquals(acceptsAppleProduct("still_pro_trial_30d", 2, "device"), false);
  assertEquals(acceptsAppleProduct("still_pro_trial_30d", 1, "backup"), false);
  assertEquals(acceptsAppleProduct("still_pro_trial_30d", 2, "backup"), true);
  assertEquals(acceptsAppleProduct("unregistered", 2, "device"), false);
});
