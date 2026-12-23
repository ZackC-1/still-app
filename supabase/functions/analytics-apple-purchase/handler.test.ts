import { assertEquals } from "@std/assert";
import type { VerifiedAppleTransaction } from "../_shared/apple-access.ts";
import {
  type AppleAnalyticsDeps,
  handleApplePurchaseAnalytics,
} from "./handler.ts";
import type postgres from "postgres";
import { type AppleAnalyticsState, PgAppleAnalyticsStore } from "./store.ts";

const tx: VerifiedAppleTransaction = {
  key: "d".repeat(64),
  environment: "production",
  bundleId: "example.still",
  productId: "still_pro_yearly",
  transactionId: "123",
  originalTransactionId: "123",
  active: true,
  purchasedAt: 1000,
  subscription: {
    renewal: false,
    expiresAt: 9000,
    autoRenew: true,
    billingRetry: false,
    signedAt: 1100,
    refunded: false,
  },
};
const hash = "a".repeat(64);
const saleId = "11111111-1111-4111-8111-111111111111";
const commit = {
  action: "commit",
  access_schema: 2,
  capability: "c".repeat(64),
};
function fixture(transaction = tx) {
  const calls: string[] = [];
  let state: AppleAnalyticsState = {
    transaction: null,
    saleId,
    refundId: "22222222-2222-4222-8222-222222222222",
    purchasedAt: null,
    refundedAt: null,
    surface: "app-ios",
    appVersion: "3.2.0",
  };
  const deps: AppleAnalyticsDeps = {
    enabled: true,
    jwtSecret: "",
    projectKeySha256: hash,
    limiter: { consume: () => Promise.resolve(0) },
    verifier: {
      authenticate: () => Promise.resolve(transaction),
      refresh: () => Promise.resolve(transaction),
    },
    store: {
      prepare: () => Promise.resolve(true),
      read: () => Promise.resolve(state),
      commit: (_hash, _scope, verified) => {
        calls.push("commit");
        state = {
          ...state,
          transaction: verified,
          purchasedAt: verified.purchasedAt!,
          refundedAt: verified.fullRefundAt ?? null,
        };
        return Promise.resolve(state);
      },
    },
  };
  return {
    calls,
    send: async (extra: Record<string, unknown>, enabled = true) => {
      const body = {
        originProof: hash,
        projectKeySha256: hash,
        scope: { kind: "anonymous", anonIndex: 0 },
        ...(extra.action === "commit"
          ? {
            transaction: {
              bundleId: tx.bundleId,
              productId: transaction.productId,
              signedTransaction: "e30.e30.signature",
            },
          }
          : {}),
        ...extra,
      };
      const request = new Request("https://example.invalid", {
        method: "POST",
        headers: { "x-real-ip": "192.0.2.3" },
        body: JSON.stringify(body),
      });
      return (await handleApplePurchaseAnalytics(request, { ...deps, enabled }))
        .json();
    },
  };
}
Deno.test("Apple schema 2 reports only the verified term and reuses the receipt UUID on re-observation", async () => {
  for (
    const [productId, term] of [["still_pro_monthly", "monthly"], [
      "still_pro_yearly",
      "yearly",
    ], ["still_pro_v3", "lifetime"]] as const
  ) {
    const h = fixture({
      ...tx,
      productId,
      subscription: term === "lifetime" ? undefined : tx.subscription,
    });
    const result = await h.send(commit);
    assertEquals(result, {
      schema: 2,
      status: "canonical",
      events: [{
        event: "purchase_recorded",
        uuid: saleId,
        timestamp: new Date(1000).toISOString(),
        properties: {
          product: "still-pro-v3",
          purchase_origin: "app_store",
          term,
        },
      }],
    });
    assertEquals(await h.send({ ...commit, action: "observe" }), result);
  }
});
Deno.test("Apple usage off, test projects, sandbox, renewals, backup trials and term overrides never count", async () => {
  for (
    const transaction of [
      { ...tx, environment: "sandbox" as const },
      { ...tx, productId: "still_pro_trial_30d" as const },
      {
        ...tx,
        transactionId: "456",
        subscription: { ...tx.subscription!, renewal: true },
      },
      { ...tx, transactionId: "456" },
      { ...tx, localOnly: true as const },
      { ...tx, subscription: undefined },
    ]
  ) {
    const h = fixture(transaction);
    assertEquals((await h.send(commit)).status, "unavailable");
    assertEquals(h.calls, []);
  }
  const h = fixture();
  assertEquals((await h.send(commit, false)).status, "unavailable");
  for (
    const extra of [{ access_schema: 3 }, { term: "yearly" }, {
      projectKeySha256: "e".repeat(64),
    }, { access_schema: undefined }]
  ) {
    assertEquals((await h.send({ ...commit, ...extra })).status, "unavailable");
  }
  assertEquals(h.calls, []);
});

Deno.test("the Apple adapter persists the original payment facts without renewal details", async () => {
  let saved: unknown;
  const sql = Object.assign(() => Promise.resolve([{ value: null }]), {
    json(value: unknown) {
      saved = value;
      return value;
    },
  }) as unknown as ReturnType<typeof postgres>;
  await new PgAppleAnalyticsStore(sql).commit(hash, {
    originProof: hash,
    projectKeySha256: hash,
    holder: null,
    anonIndex: 0,
  }, { ...tx, subscriptionGroupId: "1001" });
  const { subscription: _period, ...payment } = tx;
  assertEquals(saved, payment);
});

Deno.test("schema 1 stays byte-compatible and schema 2 does not add a term to refunds", async () => {
  const h = fixture({
    ...tx,
    productId: "still_pro_v3",
    subscription: undefined,
  });
  const first = await h.send({ ...commit, access_schema: undefined });
  assertEquals(first, {
    schema: 1,
    status: "canonical",
    events: [{
      uuid: saleId,
      event: "purchase_recorded",
      timestamp: new Date(1000).toISOString(),
      properties: { product: "still-pro-v3", purchase_origin: "app_store" },
    }],
  });
  assertEquals(
    await h.send({ ...commit, access_schema: 1, action: "observe" }),
    first,
  );
  const sale = { ...tx };
  const receipt = fixture(sale);
  await receipt.send(commit);
  Object.assign(sale, { active: false, fullRefundAt: 2000 });
  const followup = await receipt.send({ ...commit, action: "observe" });
  assertEquals(
    followup.events.map((e: { properties: { term?: string } }) =>
      e.properties.term
    ),
    ["yearly", undefined],
  );
});
