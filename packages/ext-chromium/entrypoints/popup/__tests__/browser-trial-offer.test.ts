import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { fixture } from "../../../../core/src/ui/v3/DesktopPopup.fixtures.js";
import type { UiAnalytics } from "@still/core/ui";
import { browserTrialOffer } from "../../../lib/browser-trial-offer.svelte.js";
import { configurePopupInvitationHost } from "../../../lib/invitation-popup-host.js";
import { PRO_NAVIGATION_KEY } from "../../../lib/pro-navigation.js";
import InvitedDesktopPopup from "../InvitedDesktopPopup.svelte";

const ask = vi.hoisted(() => vi.fn(async (_kind: string) => true));
vi.mock("../../../lib/data-permission.js", () => ({ dataPermission: { ask } }));

afterEach(() => {
  cleanup();
  configurePopupInvitationHost(null);
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function page(userId: string | null) {
  const send = vi.fn(async (message: { action: string }) =>
    message.action === "startTrial" ? { status: "active" } : true);
  const set = vi.fn(async () => {});
  vi.stubGlobal("chrome", {
    runtime: { sendMessage: send, openOptionsPage: vi.fn() },
    storage: { session: { set } },
  });
  const controller = { userId, openSignIn: vi.fn() };
  const analytics = { track: vi.fn(), identify: vi.fn(), reset: vi.fn() } satisfies UiAnalytics;
  const trial = browserTrialOffer(controller, analytics, "popup");
  configurePopupInvitationHost({
    opening: "opening", started: false, surface: "firefox", controller, trial,
    port: { present: async () => null, commit: async () => false },
  });
  return { controller, analytics, trial, send, set };
}

describe("browser popup trial actions", () => {
  it("opens the email grant inside a signed-out click and never charges or starts on denial", async () => {
    const { props } = await fixture("locked");
    const { controller, analytics, send } = page(null);
    props.onSeePro = vi.fn();
    render(InvitedDesktopPopup, { props });
    const button = screen.getByRole("button", { name: "Try Still Pro free" });
    ask.mockResolvedValueOnce(false);
    button.click();
    expect(ask).toHaveBeenCalledWith("email");
    await Promise.resolve();
    expect(controller.openSignIn).not.toHaveBeenCalled();
    await fireEvent.click(button);
    expect(controller.openSignIn).toHaveBeenCalledWith("trial");
    expect(send.mock.calls.map(([message]) => message.action)).toEqual(["prepareTrial", "prepareTrial"]);
    expect(analytics.track).toHaveBeenCalledWith("offer_tapped", { placement: "popup", where: "popup", action: "start_trial" });
  });

  it("starts directly on explicit signed-in consent, with no Firefox data request", async () => {
    const { props } = await fixture("locked");
    const { controller, send } = page("account");
    props.access = { ...props.access, offer: { trial: "never", apple_backup_trial_enabled: false, subscription: null } };
    props.onSeePro = vi.fn();
    render(InvitedDesktopPopup, { props });
    await fireEvent.click(screen.getByRole("button", { name: "Try Still Pro free" }));
    expect(ask).not.toHaveBeenCalled();
    expect(controller.openSignIn).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith({ kind: "still:pro-offer", action: "startTrial", accountId: "account" });
  });

  it("routes plans and a locked feature to their distinct sources without a premature paywall event", async () => {
    const { props } = await fixture("locked");
    const { set, analytics } = page(null);
    props.onSeePro = vi.fn();
    render(InvitedDesktopPopup, { props });
    await fireEvent.click(screen.getByRole("button", { name: "See plans" }));
    expect(set).toHaveBeenCalledWith({ [PRO_NAVIGATION_KEY]: expect.objectContaining({ trigger: "popup_card" }) });
    await fireEvent.click(screen.getByRole("button", { name: "YouTube Blocker" }));
    await fireEvent.click(screen.getByRole("button", { name: "Comments. Included in Still Pro. See Still Pro" }));
    await waitFor(() => expect(set).toHaveBeenCalledWith({
      [PRO_NAVIGATION_KEY]: expect.objectContaining({ trigger: "locked_switch", feature: "youtube.comments" }),
    }));
    expect(analytics.track).toHaveBeenCalledWith("offer_tapped", { placement: "locked_control", where: "popup", action: "see_plans" });
    expect(analytics.track.mock.calls.some(([event]) => event === "paywall_viewed")).toBe(false);
  });

  it("deduplicates visible offers, remembers Not now for only this trial, and never promotes to lifetime owners", async () => {
    const { props } = await fixture("purchased");
    const { trial, analytics } = page("account");
    const endsAt = Date.now() + 86_400_000;
    const snapshot = { ...props.access, term: "trial" as const, endsAt };
    const card = trial.present(snapshot, vi.fn());
    card.onOfferShown();
    card.onOfferShown();
    expect(analytics.track).toHaveBeenCalledOnce();
    expect(analytics.track).toHaveBeenCalledWith("offer_shown", { where: "popup", placement: "trial_ending", offer: "plans" });
    card.plans.onDismissEnding?.();
    expect(trial.present(snapshot, vi.fn()).plans.endingDismissed).toBe(true);
    expect(trial.present({ ...snapshot, endsAt: endsAt + 1 }, vi.fn()).plans.endingDismissed).toBe(false);
    props.onSeePro = vi.fn();
    props.access = { ...props.access, term: "lifetime", endsAt: null };
    render(InvitedDesktopPopup, { props });
    expect(screen.queryByText("Try Still Pro free")).toBeNull();
    expect(screen.queryByText("See plans")).toBeNull();
  });
});
