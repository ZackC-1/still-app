import { expect, it, vi } from "vitest";
import { createAppAnalytics } from "../apple-app.js";
import { AnalyticsClient, QUEUE_KEY } from "../client.js";
import { createExtensionAnalyticsHost, createPageAnalytics } from "../extension-host.js";
import { isAppClientEvent, validateEvent } from "../events.js";
import { readAppleCanonicalReceipt } from "../apple-canonical-receipt.js";
import { TEST_PRIVACY } from "./privacy-fixture.js";

vi.mock("@still/shared-types", async importOriginal => ({
  ...await importOriginal<typeof import("@still/shared-types")>(),
  PAID_TIER_ENABLED: false,
}));

function harness(surface: "chrome" | "firefox" = "chrome") {
  const data = new Map<string, unknown>();
  const batches: { event: string; properties: Record<string, unknown> }[][] = [];
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    batches.push(JSON.parse(String(init?.body)).batch);
    return new Response("{}", { status: 200 });
  });
  const deps = {
    ...TEST_PRIVACY,
    config: { key: "phc_test", host: "https://metrics.invalid" },
    surface,
    appVersion: "2.1.0",
    store: {
      get: async key => data.get(key),
      set: async (key, value) => { data.set(key, structuredClone(value)); },
    },
    identity: async () => ({
      installId: "11111111-1111-4111-8111-111111111111",
      anchorId: "22222222-2222-4222-8222-222222222222",
      created: false, returning: false,
    }),
    consent: async () => true,
    fetch,
    now: Date.now,
    uuid: () => crypto.randomUUID(),
    schedule: () => {},
  } satisfies ConstructorParameters<typeof AnalyticsClient>[0];
  return { client: new AnalyticsClient(deps), fetch, data, batches, deps };
}

it("installs no offer methods in a dormant extension worker", () => {
  const { deps } = harness();
  const host = createExtensionAnalyticsHost({
    ...deps,
    local: deps.store,
    noticeApplies: false,
    isTrustedPage: () => true,
  });
  expect(host.client).not.toHaveProperty("assignedVariant");
  expect(host.client).not.toHaveProperty("trackTrialStarted");
});

it("keeps legacy usage working without evaluating offers, starting trial reporting or pairing dismissals", async () => {
  const { client, fetch, data } = harness();
  await client.confirm("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", { accountId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" });
  const observation = await client.captureObservation();
  expect(observation).not.toBeNull();
  await client.trackTrialStarted({
    started: true,
    access: { schema: 2, environment: "production", status: "verified", offer: { trial: "running", subscription: null } },
  }, "options", observation);
  for (const key of ["E1", "E2"] as const) {
    const assignment = await client.assignedVariant(key);
    expect(assignment.variant).toBe("control");
    await assignment.exposed();
  }
  expect(createPageAnalytics({ send: vi.fn() }).paywallViewed).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
  await client.track("active", {});
  expect(data.get(QUEUE_KEY)).toMatchObject([{ event: "active" }]);
});

it("admits old usage but rejects offer and management events at admission and after downgrade", async () => {
  const { client, data, batches } = harness("firefox");
  const name = "manage_subscriptions_opened";
  const props = { where: "options", reason: "manage" } as const;
  expect(isAppClientEvent(name)).toBe(false);
  expect(validateEvent(name, props)).toBeNull();
  expect(validateEvent("sign_in_opened", { purpose: "trial" })).toBeNull();
  expect(validateEvent("paywall_viewed", { where: "options", trigger: "trial_ended" })).toBeNull();
  await client.confirm(null);
  await client.track(name, props);
  await client.trackOnce("management", name, props);
  await client.trackUnchecked("experiment_exposed", { experiment: "E1", variant: "holdout" });
  await client.track("active", {});
  const queue = data.get(QUEUE_KEY) as { event: string; properties: Record<string, unknown> }[];
  expect(queue.map(row => row.event)).toEqual(["active"]);
  const active = queue[0]!;
  // Retain the valid permission, account generation and identity from an admitted event.
  data.set(QUEUE_KEY, [
    { ...active, uuid: crypto.randomUUID(), event: name, properties: { ...active.properties, ...props } },
    { ...active, uuid: crypto.randomUUID(), properties: { ...active.properties, plan: "monthly" } },
    active,
  ]);
  await client.flush();
  expect(batches.flat().map(row => row.event)).toEqual(["active"]);
  expect(batches.flat()[0]?.properties).not.toHaveProperty("plan");
  expect(data.get(QUEUE_KEY)).toEqual([]);
});

it("removes a queued paid plan when a downgraded Firefox host lacks the permission reader", async () => {
  const { client, data, batches } = harness("firefox");
  await client.confirm(null);
  await client.track("active", {});
  const [event] = data.get(QUEUE_KEY) as { properties: Record<string, unknown> }[];
  data.set(QUEUE_KEY, [{ ...event, properties: { ...event!.properties, plan: "pro" } }]);
  await client.flush();
  expect(batches.flat().map(row => row.event)).toEqual(["active"]);
  expect(batches.flat()[0]?.properties).not.toHaveProperty("plan");
});

it("fails closed in a Firefox extension host if the financial permission reader disappears", async () => {
  const { deps, data, batches } = harness("firefox");
  let reader: (() => Promise<boolean>) | undefined = async () => true;
  const host = createExtensionAnalyticsHost({
    ...deps,
    local: deps.store,
    noticeApplies: false,
    isTrustedPage: () => true,
    get purchaseDataAllowed() { return reader; },
    plan: () => "pro",
  });
  await host.client.confirm(null);
  await host.client.track("active", {}, { quiet: true });
  expect(data.get(QUEUE_KEY)).toMatchObject([{ properties: { plan: "pro" } }]);
  reader = undefined;
  await host.client.flush();
  expect(batches.flat().map(row => row.event)).toEqual(["active"]);
  expect(batches.flat()[0]?.properties).not.toHaveProperty("plan");
  host.stop();
});

it("keeps schema-one Apple receipts and rejects term-bearing receipts in a dormant client", () => {
  const receipt = {
    uuid: crypto.randomUUID(), event: "purchase_recorded", timestamp: new Date().toISOString(),
    properties: { product: "still-pro-v3", purchase_origin: "app_store" },
  };
  expect(readAppleCanonicalReceipt(receipt, 1)).toEqual(receipt);
  expect(readAppleCanonicalReceipt(receipt, 2)).toBeNull();
  const refund = { ...receipt, event: "purchase_refunded" };
  expect(readAppleCanonicalReceipt(refund, 1)).toEqual(refund);
  expect(readAppleCanonicalReceipt(refund, 2)).toBeNull();
  const newer = { ...receipt, properties: { ...receipt.properties, term: "monthly" } };
  expect(readAppleCanonicalReceipt(newer)).toBeNull();
  expect(readAppleCanonicalReceipt(newer, 2)).toBeNull();
});

it("omits trial and paywall observation in dormant Apple hosts", () => {
  const context = vi.fn(async () => null);
  const app = createAppAnalytics({
    bridge: {
      analyticsContext: context,
      setAnalyticsConsent: async () => false,
      acknowledgeAnalyticsNotice: async () => {},
    },
    store: { get: async () => undefined, set: async () => {} },
    config: {},
  });
  expect(app.observeTrial).toBeUndefined();
  expect(app.assignedVariant).toBeUndefined();
  expect(app.ui.paywallViewed).toBeUndefined();
  expect(context).not.toHaveBeenCalled();
});
