// ISS-0073: after a Still Pro purchase the popups drop the Still Pro card, so the sync card's
// account row carries one small boxed "Still Pro" tag instead. Signed out it sits on the heading row
// (owner, 19 Oct); signed in it sits at the right edge of the address row on every surface (#613 E
// and G, owner 8 Dec: the heading row carries the sync status instead). Only verified purchased ownership
// shows it, on every popup and on the shared sync card (browser Settings and the Apple app).
// ISS-0105 (owner, 21 Oct, option B): the tag reads "Still Pro User" only when the signed-in
// account itself holds Still Pro; a device that holds Still Pro while signed out, or while signed
// in to an account that does not hold it (including one linked to another account), reads
// "Still Pro on this device".
// Owner canvas ruling (22 Oct; P-AppSync and P-PopupSync): grey for device provenance on every
// surface, green only for "Still Pro User". "Still Pro on this device" is the grey boxed tag
// (secondary ink, strong border). This replaces the 19 Oct "green tag" wording.
import { describe, it, expect, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, within } from "@testing-library/svelte";
import {
  FEATURE_REGISTRY,
  type AccessState,
  type BenefitAccessSnapshot,
} from "@still/shared-types";
import DesktopPopup from "./DesktopPopup.svelte";
import MobilePopup from "./MobilePopup.svelte";
import ExtensionSettings from "./ExtensionSettings.svelte";
import AppleSettings from "./AppleSettings.svelte";
import { fixture as popupFixture } from "./DesktopPopup.fixtures.js";
import { fixture as settingsFixture } from "./ExtensionSettings.test-fixtures.js";
import type { MobilePopupProps } from "./mobile-presentation.js";
import type { AppleSettingsProps } from "./apple-settings-presentation.js";
import {
  ADDRESS,
  ACCOUNT_TAG,
  DEVICE_TAG,
  syncCard,
  expectTagBesideAddress,
  expectTagOnHeading,
  expectTagBesideSignIn,
  expectTagAloneOnAddressRow,
  expectNoTag,
} from "./still-pro-tag.fixtures.js";
import { proPurchased } from "./presentation.js";
import { stillProTag } from "./presentation.js";

function withPro(
  access: BenefitAccessSnapshot,
  state: AccessState,
  first?: AccessState,
): BenefitAccessSnapshot {
  const states = { ...access.states };
  const pro = FEATURE_REGISTRY.filter((row) => row.tier === "pro");
  for (const row of pro) states[row.id] = state;
  if (first) states[pro[0]!.id] = first;
  return { ...access, states };
}

const NOT_PURCHASED: [string, AccessState, AccessState?][] = [
  ["protected (released-free protection)", "protected"],
  ["checking", "checking"],
  ["verification_required", "verification_required"],
  ["locked", "locked"],
  ["unsupported (paid tier off)", "unsupported"],
  ["purchased while another row is still checking", "purchased", "checking"],
  ["purchased while another row needs verifying", "purchased", "verification_required"],
];

describe("proPurchased", () => {
  it("is true only for verified purchased ownership", async () => {
    const { props } = await popupFixture("purchased");
    expect(proPurchased(props.access)).toBe(true);
    expect(proPurchased(withPro(props.access, "protected", "purchased"))).toBe(
      true,
    );
    for (const [, state, first] of NOT_PURCHASED)
      expect(proPurchased(withPro(props.access, state, first))).toBe(false);
  });
});

describe("stillProTag", () => {
  it("gives no tag for any access short of verified purchased ownership, signed in or out", async () => {
    const { props } = await popupFixture("locked");
    for (const [, state, first] of NOT_PURCHASED)
      for (const account of [undefined, {}, { holdsPro: true }])
        expect(stillProTag(withPro(props.access, state, first), account)).toBeUndefined();
  });

  it("gives the device tag when purchased, and the account tag only when the account holds Still Pro", async () => {
    const { props } = await popupFixture("purchased");
    expect(stillProTag(props.access, undefined)).toBe("device");
    expect(stillProTag(props.access, {})).toBe("device");
    expect(stillProTag(props.access, { holdsPro: false })).toBe("device");
    expect(stillProTag(props.access, { holdsPro: true })).toBe("account");
  });
});

describe.each([
  ["Chrome or Firefox desktop popup", false],
  ["Safari popup on the Mac", true],
] as const)("%s", (_name, appHandoff) => {
  it("shows Still Pro User beside the account address when the account holds Still Pro", async () => {
    const { props } = await popupFixture("purchased");
    props.appHandoff = appHandoff;
    props.account = {
      address: ADDRESS,
      holdsPro: true,
      status: { tone: "success", text: "Synced with your account." },
    };
    render(DesktopPopup, { props });
    expectTagBesideAddress(ACCOUNT_TAG);
  });

  it("shows Still Pro on this device when only the device holds Still Pro (ISS-0105)", async () => {
    const { props } = await popupFixture("purchased");
    props.appHandoff = appHandoff;
    props.account = {
      address: ADDRESS,
      status: { tone: "success", text: "Synced with your account." },
    };
    const view = render(DesktopPopup, { props });
    expectTagBesideAddress(DEVICE_TAG);
    props.account = { ...props.account, holdsPro: false };
    await view.rerender(props);
    expectTagBesideAddress(DEVICE_TAG);
  });

  it("shows Still Pro beside Sign in when signed out and purchased", async () => {
    const { props } = await popupFixture("purchased");
    props.appHandoff = appHandoff;
    render(DesktopPopup, { props });
    expectTagBesideSignIn(appHandoff);
  });

  it.each(NOT_PURCHASED)("shows no tag while %s", async (_s, state, first) => {
    const { props } = await popupFixture("locked");
    props.appHandoff = appHandoff;
    props.access = withPro(props.access, state, first);
    props.account = { address: ADDRESS };
    const view = render(DesktopPopup, { props });
    expectNoTag();
    props.account = undefined;
    await view.rerender(props);
    expectNoTag();
  });
});

async function mobileProps(
  host: MobilePopupProps["host"],
  state: AccessState,
): Promise<MobilePopupProps> {
  const { props } = await popupFixture(state);
  return {
    settings: props.settings,
    access: props.access,
    host,
    privacyUrl: props.privacyUrl,
    onGlobalChange: vi.fn(),
    onServiceChange: vi.fn(),
    onFeatureChange: vi.fn(),
    onSettings: vi.fn(),
    onSignIn: vi.fn(),
  };
}

describe.each([
  ["Safari on iPhone popup", "safari"],
  ["Firefox for Android popup", "firefox"],
] as const)("%s", (_name, host) => {
  it("shows Still Pro User beside the account address when the account holds Still Pro", async () => {
    const props = await mobileProps(host, "purchased");
    props.account = {
      address: ADDRESS,
      holdsPro: true,
      status: { tone: "success", text: "Synced with your account." },
    };
    render(MobilePopup, { props });
    expectTagBesideAddress(ACCOUNT_TAG);
  });

  it("shows Still Pro on this device when only the device holds Still Pro (ISS-0105)", async () => {
    const props = await mobileProps(host, "purchased");
    props.account = {
      address: ADDRESS,
      status: { tone: "success", text: "Synced with your account." },
    };
    render(MobilePopup, { props });
    expectTagBesideAddress(DEVICE_TAG);
  });

  it("shows Still Pro beside Sign in when signed out and purchased", async () => {
    render(MobilePopup, { props: await mobileProps(host, "purchased") });
    expectTagBesideSignIn(host === "safari");
  });

  it.each(NOT_PURCHASED)("shows no tag while %s", async (_s, state, first) => {
    const props = await mobileProps(host, "locked");
    props.access = withPro(props.access, state, first);
    props.account = { address: ADDRESS };
    const view = render(MobilePopup, { props });
    expectNoTag();
    props.account = undefined;
    await view.rerender(props);
    expectNoTag();
  });
});

describe("browser Settings sync card", () => {
  it("shows Still Pro User beside the account address when the account holds Still Pro", async () => {
    const { props } = await settingsFixture("purchased");
    props.pro = { ownership: "owned", channel: "ready" };
    props.sync = { account: { address: ADDRESS, confirmed: true, holdsPro: true } };
    render(ExtensionSettings, { props });
    expectTagBesideAddress(ACCOUNT_TAG);
  });

  it("shows Still Pro on this device when the signed-in account does not hold it (ISS-0105)", async () => {
    const { props } = await settingsFixture("purchased");
    props.pro = { ownership: "owned", channel: "ready" };
    props.sync = { account: { address: ADDRESS, confirmed: true } };
    render(ExtensionSettings, { props });
    expectTagBesideAddress(DEVICE_TAG);
  });

  it("shows Still Pro on this device beside Sign in when signed out and purchased", async () => {
    const { props } = await settingsFixture("purchased");
    render(ExtensionSettings, { props });
    expectTagOnHeading(DEVICE_TAG);
    expect(within(syncCard()).getByRole("button", { name: /^Sign in/ })).toBeVisible();
  });

  it.each(NOT_PURCHASED)("shows no tag while %s", async (_s, state, first) => {
    const { props } = await settingsFixture("locked");
    props.access = withPro(props.access, state, first);
    props.sync = { account: { address: ADDRESS, confirmed: true } };
    const view = render(ExtensionSettings, { props });
    expectNoTag();
    props.sync = { onSignIn: vi.fn() };
    await view.rerender(props);
    expectNoTag();
  });
});

async function appleProps(state: AccessState): Promise<AppleSettingsProps> {
  const { props } = await settingsFixture(state);
  return {
    platform: "ios",
    settings: props.settings,
    access: props.access,
    onGlobalChange: vi.fn(),
    onServiceChange: vi.fn(),
    onFeatureChange: vi.fn(),
    sync: { onSignIn: vi.fn() },
    help: { onGuide: vi.fn(), onSupport: vi.fn(), onPrivacy: vi.fn() },
  };
}

describe.each(["ios", "mac"] as const)("Apple app sync card (%s)", (platform) => {
  it("shows Still Pro User beside the account address when the account holds Still Pro", async () => {
    const props = await appleProps("purchased");
    props.platform = platform;
    props.sync = { account: { address: ADDRESS, confirmed: true, holdsPro: true } };
    render(AppleSettings, { props });
    expectTagBesideAddress(ACCOUNT_TAG);
  });

  it("shows Still Pro on this device when the device's purchase is not this account's (ISS-0105)", async () => {
    const props = await appleProps("purchased");
    props.platform = platform;
    props.sync = { account: { address: ADDRESS, confirmed: true, holdsPro: false } };
    render(AppleSettings, { props });
    expectTagBesideAddress(DEVICE_TAG);
  });

  it("shows Still Pro on this device beside Sign in when signed out and purchased (Apple local proof)", async () => {
    const props = await appleProps("purchased");
    props.platform = platform;
    render(AppleSettings, { props });
    expectTagOnHeading(DEVICE_TAG);
    expect(within(syncCard()).getByRole("button", { name: /^Sign in/ })).toBeVisible();
  });

  it.each(NOT_PURCHASED)("shows no tag while %s", async (_s, state, first) => {
    const props = await appleProps("locked");
    props.platform = platform;
    props.access = withPro(props.access, state, first);
    props.sync = { account: { address: ADDRESS, confirmed: true } };
    const view = render(AppleSettings, { props });
    expectNoTag();
    props.sync = { onSignIn: vi.fn() };
    await view.rerender(props);
    expectNoTag();
  });
});

describe("signed in with no address: the tag still sits on the address row (#613 E and G)", () => {
  const SYNCED = { tone: "success" as const, text: "Synced" };

  it.each([
    ["account", ACCOUNT_TAG, true],
    ["device", DEVICE_TAG, false],
  ] as const)("browser Settings sync card, %s", async (_k, text, holdsPro) => {
    const { props } = await settingsFixture("purchased");
    props.pro = { ownership: "owned", channel: "ready" };
    props.sync = { account: { confirmed: false, holdsPro, status: SYNCED } };
    render(ExtensionSettings, { props });
    expectTagAloneOnAddressRow(text);
  });

  it.each(["ios", "mac"] as const)("Apple app sync card (%s), an empty address", async (platform) => {
    const props = await appleProps("purchased");
    props.platform = platform;
    // The native contract always sends a string; an empty one is the no-address case here.
    props.sync = { account: { address: "", confirmed: true, holdsPro: true, status: SYNCED } };
    render(AppleSettings, { props });
    expectTagAloneOnAddressRow(ACCOUNT_TAG);
  });

  it.each([false, true])("desktop popup (Safari Mac = %s)", async (appHandoff) => {
    const { props } = await popupFixture("purchased");
    props.appHandoff = appHandoff;
    props.account = { holdsPro: true, status: SYNCED };
    render(DesktopPopup, { props });
    expectTagAloneOnAddressRow(ACCOUNT_TAG);
  });

  it.each(["safari", "firefox"] as const)("mobile popup (%s)", async (host) => {
    const props = await mobileProps(host, "purchased");
    props.account = { status: SYNCED };
    render(MobilePopup, { props });
    expectTagAloneOnAddressRow(DEVICE_TAG);
  });

  it("no tag and no address: no empty address row", async () => {
    const { props } = await popupFixture("locked");
    props.account = { status: SYNCED };
    render(DesktopPopup, { props });
    expect(syncCard().querySelector(".account-line")).toBeNull();
  });
});
