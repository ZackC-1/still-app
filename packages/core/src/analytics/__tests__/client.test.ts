import { TEST_PERMISSION, TEST_PRIVACY } from "./privacy-fixture.js";
import type { AnalyticsPermission } from "../consent.js";
import { describe, it, expect, vi } from "vitest";
import {
  AnalyticsClient,
  BATCH_SIZE,
  MAX_QUEUE,
  QUEUE_KEY,
  analyticsConfigured,
  type AnalyticsClientDeps,
} from "../client.js";
import type { AnalyticsIdentity, AnalyticsKeyValue } from "../identity.js";

const U1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const U2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const IDENTITY: AnalyticsIdentity = {
  installId: "11111111-1111-4111-8111-111111111111",
  anchorId: "22222222-2222-4222-8222-222222222222",
  created: false,
  returning: false,
};

function memory(): AnalyticsKeyValue & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = {};
  return {
    data,
    get: async (k) => structuredClone(data[k]),
    set: async (k, v) => void (data[k] = structuredClone(v)),
  };
}

function harness(over: Partial<AnalyticsClientDeps> = {}) {
  const store = memory();
  let consent = true;
  let clock = new Date(2026, 8, 23, 10, 0, 0).getTime();
  let seq = 0;
  const bodies: {
    api_key: string;
    batch: { event: string; properties: Record<string, unknown> }[];
  }[] = [];
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(init.body as string));
    return new Response("{}", { status: 200 });
  });
  const timers: (() => void)[] = [];
  const client = new AnalyticsClient({
    ...TEST_PRIVACY,
    config: { key: "phc_test", host: "https://us.i.posthog.com" },
    surface: "chrome",
    appVersion: "2.1.0",
    store,
    identity: async () => IDENTITY,
    consent: async () => consent,
    fetch: fetch as unknown as typeof globalThis.fetch,
    now: () => clock,
    uuid: () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`,
    schedule: (run) => void timers.push(run),
    ...over,
  });
  return {
    client,
    store,
    fetch,
    bodies,
    timers,
    setConsent: (v: boolean) => void (consent = v),
    advanceDays: (d: number) => void (clock += d * 86_400_000),
    queue: () =>
      ((store.data[QUEUE_KEY] as unknown[] | undefined) ?? []) as {
        event: string;
        properties: Record<string, unknown>;
      }[],
  };
}

describe("analyticsConfigured", () => {
  it("needs a key and an https host", () => {
    expect(
      analyticsConfigured({ key: "phc_x", host: "https://us.i.posthog.com" }),
    ).toBe(true);
    expect(
      analyticsConfigured({ key: "", host: "https://us.i.posthog.com" }),
    ).toBe(false);
    expect(
      analyticsConfigured({ key: "phc_x", host: "http://us.i.posthog.com" }),
    ).toBe(false);
    expect(analyticsConfigured({ key: "phc_x" })).toBe(false);
  });
});

describe("AnalyticsClient", () => {
  it("queues a valid event with surface, store, version and person properties, then sends it", async () => {
    const h = harness();
    await h.client.track("service_toggled", {
      service: "instagram",
      enabled: false,
      where: "popup",
    });
    expect(h.timers).toHaveLength(1);
    await h.client.flush();
    expect(h.fetch).toHaveBeenCalledWith(
      "https://us.i.posthog.com/batch/",
      expect.objectContaining({ method: "POST" }),
    );
    const [sent] = h.bodies[0]!.batch;
    expect(h.bodies[0]!.api_key).toBe("phc_test");
    expect(sent!.event).toBe("master_toggled");
    expect(sent!.properties).toMatchObject({
      site: "instagram",
      cause: "direct",
      enabled: false,
      distinct_id: IDENTITY.anchorId,
      $device_id: IDENTITY.installId,
      surface: "chrome",
      store: "chrome",
      app_version: "2.1.0",
      signed_in: false,
    });
    expect(h.queue()).toHaveLength(0);
  });

  it("drops events that do not match the schema", async () => {
    const h = harness();
    await h.client.trackUnchecked("active", {
      url: "https://www.youtube.com/shorts/abc",
    });
    await h.client.trackUnchecked("page_view", {});
    expect(h.queue()).toHaveLength(0);
  });

  it("sends nothing while analytics is off, and discards what was waiting when it turns off", async () => {
    const h = harness();
    await h.client.track("active", {});
    expect(h.queue()).toHaveLength(1);
    h.setConsent(false); // withdrawn outside Still, e.g. Firefox's add-on manager
    await h.client.track("signed_in", {});
    await h.client.flush();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.queue()).toHaveLength(0);
  });

  it("an unconfigured build does nothing at all", async () => {
    const h = harness({ config: { key: "" } });
    expect(h.client.enabled).toBe(false);
    await h.client.track("active", {});
    await h.client.identify(U1);
    await h.client.flush();
    expect(h.store.data).toEqual({});
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("keeps events for a later retry when the network or server fails", async () => {
    const failing = vi.fn(async () => {
      throw new TypeError("offline");
    });
    const h = harness({ fetch: failing as unknown as typeof fetch });
    await h.client.track("active", {});
    await h.client.flush();
    expect(h.queue()).toHaveLength(1);

    const h2 = harness({
      fetch: (async () => new Response("", { status: 503 })) as unknown as typeof fetch,
    });
    await h2.client.track("active", {});
    await h2.client.flush();
    expect(h2.queue()).toHaveLength(1);
  });

  it("drops a batch PostHog rejects as malformed instead of blocking the queue", async () => {
    const h = harness({
      fetch: (async () => new Response("", { status: 400 })) as unknown as typeof fetch,
    });
    await h.client.track("active", {});
    await h.client.flush();
    expect(h.queue()).toHaveLength(0);
  });

  // Reaching the cap takes MAX_QUEUE + 5 sequential tracks, and each one reads the whole stored queue
  // twice and writes it once through the deep-copying harness store: ~250k event copies, about 0.6s of
  // pure CPU alone and several seconds when the suite shares the CPU. There are no timers or polling
  // here (scheduled flushes are captured, not run), so this explicit budget is only a hang detector.
  it("sends in batches and caps the stored queue", async () => {
    const failing = (async () => {
      throw new TypeError("offline");
    }) as unknown as typeof fetch;
    const h = harness({ fetch: failing });
    for (let i = 0; i < MAX_QUEUE + 5; i++) await h.client.track("opened", { where: "popup" });
    expect(h.queue()).toHaveLength(MAX_QUEUE);

    const ok = harness();
    for (let i = 0; i < BATCH_SIZE + 3; i++) await ok.client.track("opened", { where: "popup" });
    await ok.client.flush();
    expect(ok.bodies.map((b) => b.batch.length)).toEqual([BATCH_SIZE, 3]);
  }, 60_000);

  it("trackDaily fires once per local day", async () => {
    const h = harness();
    await h.client.trackDaily("active", "active", {});
    await h.client.trackDaily("active", "active", {});
    await h.client.trackDaily("opened-today", "opened", { where: "popup" });
    expect(h.queue().map((e) => e.event)).toEqual(["active", "opened"]);
    h.advanceDays(1);
    await h.client.trackDaily("active", "active", {});
    expect(h.queue().map((e) => e.event)).toEqual([
      "active",
      "opened",
      "active",
    ]);
  });

  it("identify keeps earlier anonymous history separate and attributes only future events", async () => {
    const h = harness();
    await h.client.track("installed", { returning: false });
    await h.client.identify(U1);
    await h.client.identify(U1);
    await h.client.track("signed_in", {});
    const events = h.queue();
    expect(events.map((e) => e.event)).toEqual(["installed", "signed_in"]);
    expect(events[0]!.properties.distinct_id).toBe(IDENTITY.anchorId);
    expect(events[1]!.properties).toMatchObject({
      distinct_id: U1,
      signed_in: true,
    });
    expect(JSON.stringify(events)).not.toContain("$anon_distinct_id");
    await h.client.flush();
    expect(h.bodies.flatMap((b) => b.batch).map((e) => e.event)).toEqual([
      "signed_in",
    ]);
  });

  it("an account check while sharing is held does not create an alias event", async () => {
    const h = harness();
    h.setConsent(false);
    await h.client.identify(U1);
    expect(h.queue()).toHaveLength(0);
    h.setConsent(true);
    await h.client.track("active", {});
    expect(h.queue().map((e) => e.event)).toEqual(["active"]);
  });

  it("sign-out switches to a fresh anonymous id, and a different account identifies from it", async () => {
    const h = harness();
    await h.client.identify(U1);
    await h.client.track("signed_out", {});
    await h.client.reset();
    await h.client.track("active", {});
    await h.client.identify(U2);
    const events = h.queue();
    expect(events.map((e) => e.event)).toEqual(["signed_out", "active"]);
    expect(events[0]!.properties).toMatchObject({
      distinct_id: U1,
      signed_in: true,
    });
    const fresh = events[1]!.properties.distinct_id;
    // The install anchor was merged into user-1; reusing it would keep attributing this device there.
    expect(fresh).not.toBe(IDENTITY.anchorId);
    expect(fresh).not.toBe(U1);
    await h.client.track("active", {});
    expect(h.queue().at(-1)!.properties).toMatchObject({
      distinct_id: U2,
      signed_in: true,
    });
    expect(JSON.stringify(h.queue())).not.toContain("$anon_distinct_id");
  });

  it("a deleted account's waiting events are dropped so nothing recreates the person", async () => {
    const failing = (async () => {
      throw new TypeError("offline");
    }) as unknown as typeof fetch;
    const h = harness({ fetch: failing });
    await h.client.track("active", {});
    await h.client.identify(U1);
    await h.client.track("service_toggled", {
      service: "youtube",
      enabled: false,
      where: "popup",
    });
    await h.client.reset({ forgetAccount: true });
    await h.client.track("account_deleted", {});
    const events = h.queue();
    expect(events.map((e) => e.event)).toEqual(["active"]);
    expect(JSON.stringify(events)).not.toContain(U1);
  });

  it("stops instead of resending forever when the queue cannot be saved", async () => {
    const store = memory();
    let frozen = false;
    const queueStore: AnalyticsKeyValue = {
      get: (k) => store.get(k),
      set: async (k, v) => {
        if (frozen) throw new Error("quota");
        await store.set(k, v);
      },
    };
    const h = harness({ queueStore });
    await h.client.track("active", {});
    frozen = true;
    await h.client.flush();
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the queue out of the main store when given a queue store", async () => {
    const queueStore = memory();
    const h = harness({ queueStore });
    await h.client.track("active", {});
    expect(h.store.data[QUEUE_KEY]).toBeUndefined();
    expect((queueStore.data[QUEUE_KEY] as unknown[]).length).toBe(1);
  });

  it("never throws when storage fails", async () => {
    const broken: AnalyticsKeyValue = {
      get: async () => {
        throw new Error("quota");
      },
      set: async () => {
        throw new Error("quota");
      },
    };
    const h = harness({ store: broken });
    await expect(h.client.track("active", {})).resolves.toBeUndefined();
    await expect(h.client.flush()).resolves.toBeUndefined();
  });
});

describe("AnalyticsClient.trackOnce", () => {
  it("fires once for the life of the install, across days", async () => {
    const h = harness();
    await h.client.trackOnce("setup", "setup_completed", {});
    h.advanceDays(3);
    await h.client.trackOnce("setup", "setup_completed", {});
    expect(h.queue().map((e) => e.event)).toEqual(["setup_completed"]);
  });

  it("does not use up the marker while analytics is off", async () => {
    const h = harness();
    h.setConsent(false);
    await h.client.trackOnce("setup", "setup_completed", {});
    h.setConsent(true);
    await h.client.trackOnce("setup", "setup_completed", {});
    expect(h.queue().map((e) => e.event)).toEqual(["setup_completed"]);
  });
});

describe("AnalyticsClient.reset when nobody is signed in", () => {
  it("keeps one anonymous id across starts while signed out", async () => {
    const h = harness();
    await h.client.track("active", {});
    await h.client.reset();
    await h.client.track("active", {});
    const ids = h.queue().map((e) => e.properties.distinct_id);
    expect(ids[0]).toBe(ids[1]);
  });
});

describe("AnalyticsClient privacy failure modes", () => {
  it("a flush stops before its next request once sharing is switched off", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const fetch = (async () => {
      calls += 1;
      if (calls === 1) await gate;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const h = harness({ fetch });
    for (let i = 0; i < BATCH_SIZE + 1; i++) await h.client.track("opened", { where: "popup" });
    const flushing = h.client.flush();
    await new Promise((r) => setTimeout(r, 0));
    h.setConsent(false);
    const cleared = h.client.clearQueue();
    release();
    await flushing;
    await cleared;
    expect(calls).toBe(1); // the 51st event never went out
    expect(h.queue()).toHaveLength(0);
  });

  it("unreadable consent reads as off", async () => {
    const { createStoredConsent } = await import("../consent.js");
    const consent = createStoredConsent(
      {
        get: async () => {
          throw new Error("io");
        },
        set: async () => {},
      },
      true,
    );
    expect(await consent.get()).toBe(false);
  });

  it("stops reporting if an identity reset cannot be saved", async () => {
    const store = memory();
    let broken = false;
    const failing: AnalyticsKeyValue = {
      get: (k) => store.get(k),
      set: async (k, v) => {
        if (broken && k === "still:analytics:state") throw new Error("io");
        await store.set(k, v);
      },
    };
    const queueStore = memory();
    const h = harness({ store: failing, queueStore });
    await h.client.identify(U1);
    broken = true;
    await h.client.reset({ forgetAccount: true });
    await h.client.track("account_deleted", {});
    const events =
      (queueStore.data[QUEUE_KEY] as {
        properties: Record<string, unknown>;
      }[]) ?? [];
    expect(JSON.stringify(events)).not.toContain(U1);
    expect(
      events.some(
        (e) => (e as unknown as { event: string }).event === "account_deleted",
      ),
    ).toBe(false);
  });

  it("only real ids and versions reach the payload", async () => {
    const h = harness();
    await h.client.identify("https://evil.example/?q=1");
    await h.client.track("active", {});
    expect(h.queue()[0]!.properties.distinct_id).toBe(IDENTITY.anchorId);

    const badVersion = harness({ appVersion: "https://x" });
    expect(badVersion.client.enabled).toBe(false);

    const badIds = harness({
      identity: async () => ({ ...IDENTITY, installId: "https://x" }),
    });
    await badIds.client.track("active", {});
    expect(badIds.queue()).toHaveLength(0);
  });

  it("asks PostHog not to derive location from the connection", async () => {
    const h = harness();
    await h.client.identify(U1);
    await h.client.track("active", {});
    expect(h.queue().every((e) => e.properties.$geoip_disable === true)).toBe(
      true,
    );
  });

  it("old On cannot revive a stopped permission origin or its anonymous history", async () => {
    let permission: AnalyticsPermission = TEST_PERMISSION;
    const h = harness({ permission: async () => permission });
    await h.client.identify(U1);
    await h.client.track("opened", { where: "popup" }, { quiet: true });
    expect(h.queue()).toHaveLength(1);
    permission = {
      ...permission,
      state: "stopped",
      generation: permission.generation + 1,
    };
    h.setConsent(false);
    await h.client.flush();
    expect(h.queue()).toEqual([]);
    h.setConsent(true);
    // Even a stale grant reply cannot undo the positively observed stopped-origin authority.
    permission = TEST_PERMISSION;
    await h.client.track("active", {});
    expect(h.queue().map((e) => e.event)).toEqual([]);
  });
});

describe("quiet flush alarm", () => {
  it("sets one alarm between one and six hours out, and leaves an existing one alone", async () => {
    const { requestQuietFlush, QUIET_FLUSH_ALARM, quietFlushDelayMinutes } = await import("../quiet-flush.js");
    expect(quietFlushDelayMinutes(() => 0)).toBe(60);
    expect(quietFlushDelayMinutes(() => 0.9999)).toBeLessThan(360);
    const created: [string, number][] = [];
    let existing: unknown = null;
    const alarms = {
      get: async () => existing,
      create: (n: string, i: { delayInMinutes: number }) => void created.push([n, i.delayInMinutes]),
    };
    requestQuietFlush(alarms, () => 0.5);
    await new Promise((r) => setTimeout(r, 0));
    existing = { name: QUIET_FLUSH_ALARM };
    requestQuietFlush(alarms, () => 0.5);
    await new Promise((r) => setTimeout(r, 0));
    expect(created).toEqual([[QUIET_FLUSH_ALARM, 210]]);
  });
});

describe("Still Pro reporting", () => {
  const trial = {
    started: true,
    access: { schema: 2, status: "verified", environment: "production", offer: { trial: "running", subscription: null } },
  };
  const flags = (key: string, variant: string) => Response.json({
    errorsWhileComputingFlags: false, flags: { [key]: { enabled: true, variant } },
  });

  it("reports a newly committed account trial once, without the response or private identifiers", async () => {
    const h = harness({ envelope: {}, surface: "app-ios", plan: () => "trial" });
    await h.client.confirm(U1, { accountId: U2 });
    const observation = await h.client.captureObservation();
    await Promise.all([1, 2].map(() => h.client.trackTrialStarted(trial, "app", observation)));
    await h.client.flush();
    expect(h.bodies.flatMap(b => b.batch)).toMatchObject([
      { event: "trial_started", properties: { where: "app", plan: "trial", distinct_id: U1 } },
    ]);
    expect(JSON.stringify(h.bodies)).not.toContain(U2);
    expect(JSON.stringify(h.bodies)).not.toContain("environment");
  });

  it("ignores replays, sandbox, test channels, unsigned observations, and stale or missing consent", async () => {
    const h = harness({ envelope: {} });
    const unsigned = await h.client.captureObservation();
    await h.client.trackTrialStarted(trial, "options", unsigned);
    await h.client.confirm(U1, { accountId: U2 });
    const obs = await h.client.captureObservation();
    for (const reply of [
      null, {}, { ...trial, started: false }, { ...trial, started: 1 },
      { ...trial, access: { ...trial.access, environment: "sandbox" } },
      { ...trial, access: { ...trial.access, schema: 1 } },
      { ...trial, access: { ...trial.access, status: "conflict" } },
      { ...trial, access: { ...trial.access, offer: { trial: "used" } } },
    ]) await h.client.trackTrialStarted(reply, "options", obs);
    await h.client.trackTrialStarted(trial, "options", null);
    await h.client.trackUnchecked("trial_started", { where: "options" });
    await h.client.trackOnce("untrusted", "trial_started", { where: "options" });
    await h.client.confirm(U2, { accountId: U1 });
    await h.client.trackTrialStarted(trial, "options", obs);
    const next = await h.client.captureObservation();
    h.setConsent(false);
    await h.client.trackTrialStarted(trial, "options", next);
    expect(h.queue()).toEqual([]);
    expect(h.fetch).not.toHaveBeenCalled();
    const qa = harness();
    await qa.client.confirm(U1, { accountId: U2 });
    await qa.client.trackTrialStarted(trial, "app", await qa.client.captureObservation());
    expect(qa.queue()).toEqual([]);
  });

  it("keeps inline impressions separate from paywall views, and event terms separate from the envelope", async () => {
    const h = harness({ plan: () => "yearly" });
    await h.client.track("offer_shown", { placement: "settings", offer: "plans", where: "options" });
    await h.client.track("plan_selected", { term: "lifetime", where: "options" });
    await h.client.trackUnchecked("plan_selected", { plan: "monthly", where: "options" });
    await h.client.trackUnchecked("purchase_recorded", { product: "still-pro-v3", purchase_origin: "web", term: "yearly" });
    await h.client.flush();
    expect(h.bodies[0]?.batch).toMatchObject([
      { event: "offer_shown", properties: { placement: "settings", plan: "yearly" } },
      { event: "plan_selected", properties: { term: "lifetime", plan: "yearly" } },
    ]);
  });

  it("fetches only the named flag with the analytics subject, and records only a displayed assignment once per scope", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => flags("still-pro-setup-offer", "holdout"));
    const h = harness({ envelope: {}, fetch: fetch as unknown as typeof globalThis.fetch });
    await h.client.confirm(U1, { accountId: U2 });
    const first = await h.client.assignedVariant("E1");
    expect(first.variant).toBe("holdout");
    expect(h.queue()).toEqual([]);
    expect(fetch.mock.calls[0]![0]).toBe("https://us.i.posthog.com/flags?v=2");
    const init = fetch.mock.calls[0]![1];
    expect(init).toMatchObject({ credentials: "omit", referrerPolicy: "no-referrer", redirect: "error" });
    expect(JSON.parse(String(init.body))).toEqual({
      api_key: "phc_test", distinct_id: U1, geoip_disable: true, flag_keys_to_evaluate: ["still-pro-setup-offer"],
    });
    const rerender = await h.client.assignedVariant("E1");
    await Promise.all([first.exposed(), first.exposed(), rerender.exposed()]);
    expect(h.queue()).toMatchObject([{ event: "experiment_exposed", properties: { variant: "holdout", experiment: "E1" } }]);
    await h.client.confirm(U2, { accountId: U1, quiet: true });
    await first.exposed();
    await (await h.client.assignedVariant("E1")).exposed();
    expect(h.queue().filter(e => e.properties.distinct_id === U2)).toHaveLength(1);
  });

  it("reports a genuine control arm but never a fallback or producer-selected arm", async () => {
    const fetch = vi.fn(async () => flags("still-pro-paywall-emphasis", "control"));
    const h = harness({ envelope: {}, fetch: fetch as unknown as typeof globalThis.fetch });
    await h.client.trackUnchecked("experiment_exposed", { experiment: "E2", variant: "control" });
    await h.client.trackOnce("injected", "experiment_exposed", { experiment: "E2", variant: "control" });
    for (const response of [
      new Response("", { status: 500 }), new Response("invalid"), flags("still-pro-paywall-emphasis", "holdout"),
      Response.json({ flags: { "still-pro-paywall-emphasis": { enabled: false, variant: "lifetime_first" } } }),
      Response.json({ errorsWhileComputingFlags: true, flags: { "still-pro-paywall-emphasis": { enabled: true, variant: "control" } } }),
    ]) {
      fetch.mockResolvedValueOnce(response);
      const assignment = await h.client.assignedVariant("E2");
      expect(assignment.variant).toBe("control");
      await assignment.exposed();
    }
    expect(h.queue()).toEqual([]);
    const control = await h.client.assignedVariant("E2");
    expect(control.variant).toBe("control");
    await control.exposed();
    expect(h.queue()).toMatchObject([{ event: "experiment_exposed", properties: { experiment: "E2", variant: "control" } }]);
  });

  it("makes no request without fresh usage permission, including the Firefox technicalAndInteraction gate", async () => {
    for (const over of [
      { surface: "firefox" as const, consent: async () => false },
      { consent: async () => false },
      { permission: async () => null },
      { startsUnconfirmed: true },
      { config: {} },
      { envelope: { build_channel: "test" as const } },
    ]) {
      const h = harness({ envelope: {}, ...over });
      const assignment = await h.client.assignedVariant("E1");
      expect(assignment.variant).toBe("control");
      await assignment.exposed();
      expect(h.fetch).not.toHaveBeenCalled();
      expect(h.queue()).toEqual([]);
    }
  });

  it("abandons a stalled flag request as soon as the permission changes", async () => {
    let requested!: () => void;
    const pending = new Promise<void>(resolve => { requested = resolve; });
    const fetch = vi.fn(async () => {
      requested();
      return await new Promise<Response>(() => {});
    });
    const h = harness({ envelope: {}, fetch: fetch as unknown as typeof globalThis.fetch });
    const assignment = h.client.assignedVariant("E2");
    await pending;
    h.client.permissionChanged();
    const result = await assignment;
    expect(result.variant).toBe("control");
    await result.exposed();
    expect(h.queue()).toEqual([]);
  });

  it("discards a response after revocation and cannot expose an earlier assignment after an account switch", async () => {
    const fetch = vi.fn(async () => flags("still-pro-paywall-emphasis", "lifetime_first"));
    const h = harness({ envelope: {}, fetch: fetch as unknown as typeof globalThis.fetch });
    const first = await h.client.assignedVariant("E2");
    expect(first.variant).toBe("lifetime_first");
    await h.client.confirm(U1, { accountId: U2 });
    await first.exposed();
    fetch.mockImplementationOnce(async () => {
      h.setConsent(false);
      return flags("still-pro-paywall-emphasis", "lifetime_first");
    });
    const revoked = await h.client.assignedVariant("E2");
    expect(revoked.variant).toBe("control");
    await revoked.exposed();
    expect(h.queue()).toEqual([]);
  });
});

it.each([
  ["E1", "still-pro-setup-offer", "holdout"],
  ["E2", "still-pro-paywall-emphasis", "lifetime_first"],
] as const)("derives only the matching PostHog exposure property at transport for %s", async (experiment, key, variant) => {
  const batches: { event: string; properties: Record<string, unknown> }[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/flags?v=2")) {
      return Response.json({ flags: { [key]: { enabled: true, variant } }, errorsWhileComputingFlags: false });
    }
    batches.push(...JSON.parse(String(init.body)).batch);
    return new Response("{}");
  });
  const h = harness({ envelope: {}, fetch: fetch as unknown as typeof globalThis.fetch });
  const assignment = await h.client.assignedVariant(experiment);
  await assignment.exposed();
  await h.client.track("active", {});
  await h.client.trackUnchecked("active", { [`$feature/${key}`]: variant });
  expect(JSON.stringify(h.queue())).not.toContain("$feature/");
  await h.client.flush();
  expect(batches).toMatchObject([
    { event: "experiment_exposed", properties: { experiment, variant, [`$feature/${key}`]: variant } },
    { event: "active" },
  ]);
  expect(batches.flatMap(e => Object.keys(e.properties).filter(k => k.startsWith("$feature/")))).toEqual([`$feature/${key}`]);
});
