import { expect, it, vi } from "vitest";
import { AnalyticsClient, QUEUE_KEY } from "../client.js";
import { createPageAnalytics } from "../extension-host.js";
import { TEST_PRIVACY } from "./privacy-fixture.js";

vi.mock("@still/shared-types", async importOriginal => ({
  ...await importOriginal<typeof import("@still/shared-types")>(),
  PAID_TIER_ENABLED: false,
}));

it("keeps legacy usage working without evaluating offers, starting trial reporting or pairing dismissals", async () => {
  const data = new Map<string, unknown>();
  const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
  const client = new AnalyticsClient({
    ...TEST_PRIVACY,
    config: { key: "phc_test", host: "https://metrics.invalid" },
    surface: "chrome",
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
  });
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
