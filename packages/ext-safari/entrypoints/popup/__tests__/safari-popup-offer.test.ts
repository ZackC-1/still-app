import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/svelte";
import { ANALYTICS_MESSAGE_KIND, QUEUE_KEY } from "@still/core/analytics";
import { TEST_PERMISSION, TEST_PRIVACY_POLICY } from "../../../../core/src/analytics/__tests__/privacy-fixture.js";
import snapshots from "../../../../../tests/access-proof/benefit-snapshots.json";
import { createSafariBackgroundAnalytics } from "../../../lib/analytics.js";
import { parseNativeBenefitReply } from "../../../lib/native-benefits.js";
import { composeSafariV3 } from "../../../lib/safari-v3-runtime.js";
import { mountSafariV3Popup } from "../v3-mount.js";
import { ACCOUNT_ID, installSafari } from "./safari-native.fixture.js";

const DAY = 86_400_000;
const stop: (() => void)[] = [];
afterEach(() => {
  for (const dispose of stop.splice(0).reverse()) dispose();
  document.body.replaceChildren();
  localStorage.removeItem("still-popup-open");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Drive the real popup through the native snapshot parser, the background permission
 * check and an in-memory analytics queue. Never connect to a provider. */
async function popup(platform: "mac" | "ios", index: number, days?: number, consent = true, signedIn = index !== 3) {
  const host = await installSafari({ saved: "atomic", platform, signedIn });
  const wire = snapshots[index]!;
  const snapshot = parseNativeBenefitReply({ entitlement: JSON.stringify({ ok: true, snapshot: {
    ...wire, accountHoldsProFor: wire.accountHoldsPro ? ACCOUNT_ID : null,
    endsAt: days === undefined ? wire.endsAt : Date.now() + days * DAY,
  } }) });
  const store = new Map<string, unknown>();
  let counter = 0;
  const background = createSafariBackgroundAnalytics({
    config: { key: "phc_test", host: "https://us.i.posthog.com" }, appVersion: "3.2.0",
    privacyPolicy: TEST_PRIVACY_POLICY, envelope: { build_channel: "test" },
    permission: async () => consent ? TEST_PERMISSION : null,
    sendNative: async message => message.kind === "analyticsContext" ? { analytics: {
      installId: "11111111-1111-4111-8111-111111111111", anchorId: "22222222-2222-4222-8222-222222222222",
      consent, platform: platform === "mac" ? "macos" : "ios", device: platform === "mac" ? "desktop" : "phone",
    } } : { accountSyncStatus: null },
    platform: async () => platform,
    local: { get: async key => store.get(key), set: async (key, value) => { store.set(key, structuredClone(value)); } },
    isTrustedPage: () => true,
    fetch: async () => { throw new Error("offline"); },
    uuid: () => `00000000-0000-4000-8000-${String(++counter).padStart(12,"0")}`,
  });
  stop.push(() => background.stop());
  const runtime = chrome.runtime as unknown as { sendMessage: (m: Record<string, unknown>) => Promise<unknown> };
  const pageSend = runtime.sendMessage;
  const writes: Promise<unknown>[] = [];
  runtime.sendMessage = async message => {
    if (message.kind === "observeBenefits") return { ok: true, snapshot };
    if (message.kind !== ANALYTICS_MESSAGE_KIND) return pageSend(message);
    const pending = new Promise(resolve => {
      if (!background.listener(message, { id: "still", url: "safari-web-extension://still/popup.html" }, resolve)) resolve(undefined);
    });
    writes.push(pending);
    return pending;
  };
  let intersect: (visible: boolean) => void = () => { throw new Error("No visible card"); };
  vi.stubGlobal("IntersectionObserver", class {
    constructor(readonly callback: (entries: unknown[]) => void) {}
    observe(target: Element) { intersect = visible => this.callback([{ target, isIntersecting: visible }]); }
    disconnect() {}
  });
  vi.spyOn(window, "close").mockImplementation(() => {});
  const target = document.createElement("div");
  document.body.append(target);
  const composition = composeSafariV3("popup", platform === "mac" ? "desktop" : "ios");
  stop.push(mountSafariV3Popup(target, composition, platform === "mac" ? "desktop" : "mobile"));
  await waitFor(() => expect(composition.binding.current().access.term).toBe(snapshot.term));
  await screen.findByRole("switch", { name: "Still on YouTube" });
  return {
    host, snapshot, intersect: (visible: boolean) => intersect(visible),
    flush: () => Promise.all(writes),
    events: () => ((store.get(QUEUE_KEY) ?? []) as { event: string; properties: Record<string, unknown> }[])
      .filter(item => item.event.startsWith("offer_")),
  };
}

describe.each(["ios", "mac"] as const)("Safari %s", platform => {
  it("shows only a hand-off, records a real impression once and opens the app for a trial", async () => {
    const h = await popup(platform, 3);
    const trial = await screen.findByRole("button", { name: "Try Still Pro free" });
    const card = screen.getByRole("region", { name: "Still Pro" });
    expect(card.textContent).toContain("Opens the Still app");
    expect(card.textContent).not.toMatch(/\$|buy|checkout/i);
    h.intersect(false);
    await h.flush();
    expect(h.events()).toEqual([]);
    h.intersect(true);
    h.intersect(true);
    await waitFor(() => expect(h.events()).toHaveLength(1));
    await fireEvent.click(trial);
    await waitFor(() => expect(h.events()).toHaveLength(2));
    expect(h.events()).toMatchObject([
      { event: "offer_shown", properties: { placement: "popup", offer: "trial", where: "popup" } },
      { event: "offer_tapped", properties: { placement: "popup", action: "start_trial", where: "popup" } },
    ]);
    if (platform === "ios") expect(h.host.createTab).toHaveBeenCalledExactlyOnceWith({ url: "still://pro" });
    else expect(h.host.native).toContainEqual({ kind: "openAppRoute", route: "pro" });
  });

  it("does not advertise a trial to a signed-in account with no eligibility answer", async () => {
    await popup(platform, 3, undefined, true, true);
    await screen.findByRole("button", { name: "See plans" });
    expect(screen.queryByRole("button", { name: "Try Still Pro free" })).toBeNull();
  });

  it("keeps navigation working with sharing off and queues no offer event", async () => {
    const h = await popup(platform, 3, undefined, false);
    const plans = await screen.findByRole("button", { name: "See plans" });
    h.intersect(true);
    await fireEvent.click(plans);
    await waitFor(() => expect(window.close).toHaveBeenCalledOnce());
    await h.flush();
    expect(h.events()).toEqual([]);
  });

  it.each([18, 4])("shows one signed trial status with %i days left", async days => {
    await popup(platform, 1, days);
    const card = await screen.findByRole("region", { name: "Still Pro" });
    expect(within(card).getAllByRole("status")).toHaveLength(1);
    expect(card.textContent).toContain(`Trial: ${days} days left, ends`);
    expect(card.textContent?.includes("Your trial ends in")).toBe(days === 4);
    expect(card.textContent).not.toMatch(/\$|Subscribe|Try Still Pro free/);
  });

  it("replaces verification only for the expired trial and never mutates the authority or free blocking", async () => {
    const h = await popup(platform, 4, -1);
    await screen.findByText("Your free trial has ended.");
    await fireEvent.click(screen.getByRole("button", { name: "YouTube Blocker" }));
    expect(screen.getByRole("switch", { name: "Shorts" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByText(/Verify Still Pro to use this/)).toBeNull();
    const lock = screen.getAllByRole("button", { name: /Included in Still Pro.*Open the Still app/ })[0]!;
    expect(lock.textContent).toBe("Pro");
    expect(h.snapshot.states["youtube.comments"]).toBe("verification_required");
    expect(h.snapshot.states["youtube.shorts"]).toBe("free");
    h.intersect(true);
    await waitFor(() => expect(h.events()).toHaveLength(1));
    await fireEvent.click(lock);
    await waitFor(() => expect(h.events()).toHaveLength(2));
    expect(h.events()).toMatchObject([
      { event: "offer_shown", properties: { placement: "trial_ended", offer: "plans" } },
      { event: "offer_tapped", properties: { placement: "locked_control", action: "see_plans" } },
    ]);
  });

  it("does not call an expired subscription proof an expired trial", async () => {
    await popup(platform, 5, -1);
    await fireEvent.click(screen.getByRole("button", { name: "YouTube Blocker" }));
    expect(screen.getAllByText(/Verify Still Pro to use this/).length).toBeGreaterThan(0);
    expect(screen.queryByText("Your free trial has ended.")).toBeNull();
  });

  it("shows the verified subscription window without a price or renewal claim", async () => {
    await popup(platform, 2, 8);
    const card = await screen.findByRole("region", { name: "Still Pro" });
    expect(card.textContent).toContain("Verified through");
    expect(card.textContent).not.toMatch(/\$|Renews|Try Still Pro free/);
  });

  it("shows no offer to a lifetime owner", async () => {
    await popup(platform, 0);
    expect(screen.queryByRole("region", { name: "Still Pro" })).toBeNull();
    expect(screen.queryByRole("button", { name: "See plans" })).toBeNull();
  });
});
