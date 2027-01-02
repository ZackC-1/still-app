import { describe, it, expect } from "vitest";
import {
  EVENT_SCHEMA,
  storeForSurface,
  validateEvent,
  ANALYTICS_SURFACES,
} from "../events.js";

describe("validateEvent", () => {
  it("accepts an event with exactly its schema properties", () => {
    expect(
      validateEvent("master_toggled", {
        site: "youtube",
        cause: "direct",
        enabled: false,
        where: "popup",
      }),
    ).toEqual({
      site: "youtube",
      cause: "direct",
      enabled: false,
      where: "popup",
    });
    expect(
      validateEvent("master_toggled", {
        site: "youtube",
        cause: "direct",
        enabled: false,
        where: "sidebar",
      }),
    ).toBeNull();
    expect(validateEvent("active", undefined)).toEqual({});
    expect(validateEvent("updated", { from: "2.0.0", to: "2.1.0" })).toEqual({
      from: "2.0.0",
      to: "2.1.0",
    });
  });

  it("rejects unknown events and inherited names", () => {
    expect(validateEvent("page_viewed", {})).toBeNull();
    expect(validateEvent("toString", {})).toBeNull();
    expect(validateEvent(42, {})).toBeNull();
  });

  it("rejects extra, missing or mistyped properties", () => {
    expect(
      validateEvent("active", { url: "https://youtube.com/shorts/abc" }),
    ).toBeNull();
    const valid = {
      site: "youtube",
      cause: "direct",
      enabled: true,
      where: "popup",
    };
    expect(validateEvent("master_toggled", valid)).toEqual(valid);
    expect(
      validateEvent("master_toggled", { ...valid, url: "https://youtube.com" }),
    ).toBeNull();
    const { enabled: _enabled, ...missing } = valid;
    expect(validateEvent("master_toggled", missing)).toBeNull();
    expect(
      validateEvent("master_toggled", { ...valid, enabled: "yes" }),
    ).toBeNull();
    expect(
      validateEvent("master_toggled", { ...valid, site: "vimeo" }),
    ).toBeNull();
    // Owner decision (ADR 0004): no event names a service someone visited.
    expect(validateEvent("blocking_worked", { service: "youtube" })).toBeNull();
    expect(validateEvent("installed", [true])).toBeNull();
  });

  it("never lets a web address or free text through a version field", () => {
    expect(
      validateEvent("updated", { from: "https://youtube.com", to: "2.1.0" }),
    ).toBeNull();
    expect(
      validateEvent("updated", { from: "youtube.com/shorts", to: "2.1.0" }),
    ).toBeNull();
    expect(
      validateEvent("updated", { from: "2.0.0 beta", to: "2.1.0" }),
    ).toBeNull();
  });

  it("has no free-text property anywhere in the schema", () => {
    for (const props of Object.values(EVENT_SCHEMA)) {
      for (const spec of Object.values(props as Record<string, unknown>)) {
        expect(
          spec === "boolean" || spec === "version" || Array.isArray(spec),
        ).toBe(true);
      }
    }
  });
});

describe("storeForSurface", () => {
  it("maps every surface to the store it was downloaded from", () => {
    expect(ANALYTICS_SURFACES.map(storeForSurface)).toEqual([
      "chrome",
      "firefox",
      "firefox",
      "ios",
      "macos",
      "ios",
      "macos",
    ]);
  });
});

it("accepts only fixed handoff stages without checkout details", () => {
  expect(validateEvent("checkout_handoff", { stage: "timeout" })).toEqual({ stage: "timeout" });
  expect(validateEvent("checkout_handoff", { stage: "https://example.invalid" })).toBeNull();
  expect(validateEvent("checkout_handoff", { stage: "tab_opened", operation: "synthetic" })).toBeNull();
});

describe("Still Pro event contracts", () => {
  it.each([
    ["offer_shown", { placement: "settings", offer: "trial", where: "options" }],
    ["offer_tapped", { placement: "trial_ending", action: "see_plans", where: "app" }],
    ["plan_selected", { term: "monthly", where: "app" }],
    ["trial_started", { where: "app" }],
    ["trial_start_failed", { reason: "already_used" }],
    ["manage_subscriptions_opened", { reason: "lifetime_purchase", where: "app" }],
    ["experiment_exposed", { experiment: "E1", variant: "holdout" }],
    ["experiment_exposed", { experiment: "E2", variant: "lifetime_first" }],
    ["sign_in_opened", { purpose: "trial" }],
  ] as const)("admits only the fixed %s fields", (event, props) => {
    expect(validateEvent(event, props)).toEqual(props);
    expect(validateEvent(event, { ...props, plan: "yearly" })).toBeNull();
    for (const key of Object.keys(props)) {
      expect(validateEvent(event, { ...props, [key]: "https://private.invalid" })).toBeNull();
    }
  });

  it("limits each experiment to its own arms", () => {
    expect(validateEvent("experiment_exposed", { experiment: "E1", variant: "lifetime_first" })).toBeNull();
    expect(validateEvent("experiment_exposed", { experiment: "E2", variant: "holdout" })).toBeNull();
  });

  it("keeps legacy queued sale descriptors and accepts a closed term only for a recorded purchase", () => {
    const legacy = { product: "still-pro-v3", purchase_origin: "app_store" };
    expect(validateEvent("purchase_recorded", legacy)).toEqual(legacy);
    for (const term of ["lifetime", "monthly", "yearly"]) {
      expect(validateEvent("purchase_recorded", { ...legacy, term })).toEqual({ ...legacy, term });
      expect(validateEvent("purchase_refunded", { ...legacy, term })).toBeNull();
      expect(validateEvent("purchase_started", { ...legacy, term })).toEqual({ ...legacy, term });
      expect(validateEvent("purchase_completed", { ...legacy, term })).toBeNull();
    }
    expect(validateEvent("purchase_recorded", { ...legacy, term: "trial" })).toBeNull();
  });

  it("accepts the old Settings trigger and each new plans entry point", () => {
    for (const trigger of ["settings_card", "setup_card", "popup_card", "trial_ending", "trial_ended"]) {
      const props = { trigger, where: "app" };
      expect(validateEvent("paywall_viewed", props)).toEqual(props);
      expect(validateEvent("paywall_dismissed", props)).toEqual(trigger === "settings_card" ? null : props);
      expect(validateEvent("paywall_dismissed", { ...props, source: "other" })).toBeNull();
    }
  });
});
