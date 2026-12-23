import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { PAID_TIER_ENABLED } from "@still/shared-types";
import { cleanup, render, screen, within } from "@testing-library/svelte";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import DesktopPopup from "./DesktopPopup.svelte";
import MobilePopup from "./MobilePopup.svelte";
import ExtensionSettings from "./ExtensionSettings.svelte";
import SyncCard from "./SyncCard.svelte";
import ProOfferCard from "./ProOfferCard.svelte";
import { fixture as popupFixture } from "./DesktopPopup.fixtures.js";
import { fixture as settingsFixture } from "./ExtensionSettings.test-fixtures.js";

// ISS-0029 (owner copy and layout pass, 12 Oct 2026), the parts every shared web surface draws the
// same way: Chrome, Firefox and Firefox for Android (DesktopPopup / MobilePopup / ExtensionSettings)
// and the Safari popup on Mac and iPhone (MobilePopup, host "safari"). The Apple app's settings
// screen is pinned in AppleSettings.test.ts.

afterEach(cleanup);

const here = dirname(fileURLToPath(import.meta.url));
const source = (file: string) => readFileSync(join(here, file), "utf8");

const SITE_ORDER = ["Instagram Blocker", "Facebook Blocker", "YouTube Blocker", "TikTok Blocker"];
const sections = () =>
  [...document.querySelectorAll(".service-row .name")].map((name) => name.textContent?.trim());

describe("site order (item 7): Instagram, Facebook, YouTube, TikTok", () => {
  it("desktop popup (Chrome, Firefox)", async () => {
    const { props } = await popupFixture();
    render(DesktopPopup, { props });
    expect(sections()).toEqual(SITE_ORDER);
  });

  it.each(["safari", "firefox"] as const)("phone popup (%s)", async (host) => {
    const { props } = await popupFixture();
    const { browser: _browser, ...mobile } = props;
    render(MobilePopup, { props: { ...mobile, host, channelReady: true } });
    expect(sections()).toEqual(SITE_ORDER);
  });

  it("settings page", async () => {
    const { props } = await settingsFixture();
    render(ExtensionSettings, { props });
    expect(sections()).toEqual(SITE_ORDER);
  });
});

describe("headings (item 5): Settings sync matches Still Pro", () => {
  it("the settings card uses the shared card heading, like the Still Pro card", () => {
    render(SyncCard, { props: { onSignIn: vi.fn() } });
    const sync = screen.getByRole("heading", { name: "Settings sync" });
    render(ProOfferCard, {
      props: { ownership: "none", knownMissing: true, confirmedAccount: false, channel: "unavailable" },
    });
    const pro = screen.getByRole("heading", { name: "Still Pro" });
    expect(sync.className).toBe("card-title");
    expect(pro.className).toBe("card-title");
  });

  it("the popups draw it at the card heading's size, weight and colour", () => {
    const css = source("design/tokens/components.css");
    const rule = (selector: string) =>
      css.match(new RegExp(`^\\${selector} \\{([^}]*)\\}`, "m"))?.[1]?.replace(/margin:[^;]*;/, "").trim();
    expect(rule(".sync-row-title")).toBe(rule(".card-title"));
    // DesktopPopup no longer overrides the size or tracking.
    const desktop = source("DesktopPopup.svelte");
    const style = desktop.slice(desktop.indexOf("<style>"));
    expect(style).not.toMatch(/\.sync-row-title[^}]*font-size/);
    expect(style).not.toMatch(/\.sync-row-title[^}]*letter-spacing/);
  });
});

describe("Help card (item 8): three links, no heading, divider or note", () => {
  it("settings page", async () => {
    const { props } = await settingsFixture();
    render(ExtensionSettings, { props });
    expect(screen.queryByRole("heading", { name: "Help" })).toBeNull();
    expect(screen.queryByText(/Contact support opens your email app/)).toBeNull();
    const help = screen.getByRole("region", { name: "Help" });
    expect(within(help).getAllByRole("button").map((b) => b.textContent?.trim())).toEqual([
      "Setup guide",
      "Privacy policy",
      "Contact support",
    ]);
    expect(help.querySelector(".account, .section-label, .caption")).toBeNull();
  });
});

describe("popup footer (item 12): links clear of rounded sheet corners", () => {
  it("pads the footer 16px on each side, inside the popup's own padding", () => {
    const css = source("design/tokens/components.css");
    const footer = css.match(/^\.popup-footer \{([^}]*)\}/m)?.[1] ?? "";
    expect(footer).toContain("padding-inline: var(--space-4);");
  });
});

describe("verify states (item 6): one line plus its action", () => {
  it("the app card's purchase-needs-verifying state has no extra line", async () => {
    const { default: NativeProOfferCard } = await import("./NativeProOfferCard.svelte");
    const view = render(NativeProOfferCard, {
      props: { ownership: "none", channel: "ready", verificationRequired: true, onRestore: vi.fn() },
    });
    const body = view.container.querySelector(".status-line .status-body")!;
    expect(body.textContent?.trim()).toBe("Your purchase needs to be verified.");
    expect(view.container.textContent).not.toContain("Go online");
  });
});

import { fireEvent } from "@testing-library/svelte";
import PurchaseView from "./PurchaseView.svelte";
import TrialStatusCard from "./TrialStatusCard.svelte";
import type { PlanPresentation } from "./offer-presentation.js";
import { offerState } from "./offer-state.js";

const freeLine = "Free blocking of short video always works for free.";
function plans(overrides: Partial<PlanPresentation> = {}): PlanPresentation {
  return {
    offer: { state: "trial_available_signed_out" },
    prices: { monthly: "$0.99", yearly: "$5.99", lifetime: "$9.99" },
    onBuyPlan: vi.fn(), onTrial: vi.fn(), onSelect: vi.fn(), onPlans: vi.fn(),
    ...overrides,
  };
}
function restoreOnlyButton() {
  expect(screen.getByText("Still Pro can’t be bought here yet.")).toBeVisible();
  expect(screen.getByText("Already bought it somewhere else? Restore it below.")).toBeVisible();
  expect(screen.queryByText(/trial|see plans|get still pro/i)).toBeNull();
  const restore = screen.getByRole("button", { name: "Restore purchase" });
  expect(screen.getAllByRole("button")).toEqual([restore]);
  return restore;
}
function showPlans(model: PlanPresentation, host: "apple" | "browser" = "browser", verified = true) {
  const held = ["owned_lifetime", "trial_active", "trial_ending", "subscribed"].includes(model.offer.state);
  return render(PurchaseView, { props: {
    ...(host === "apple" ? { host, native: { verified } } : {
      host, checkout: { verified }, restorePort: { verified }, onSignIn: vi.fn(),
    }),
    access: { state: held ? "owned" : "none", verified: true },
    controls: [{ site: "Instagram", label: "Stories" }, { site: "YouTube", label: "Comments" }],
    channel: "ready", purchase: { state: "idle" }, plans: model,
  } });
}

describe("approved Still Pro offer and plan copy", () => {
  it.each(["apple", "browser"] as const)("shows ordered verified prices, service logos and a single free promise on %s", async host => {
    const model = plans();
    const view = showPlans(model, host);
    const choices = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(choices.map(choice => choice.value)).toEqual(["monthly", "yearly", "lifetime"]);
    expect(choices.map(choice => choice.checked)).toEqual([false, false, true]);
    expect(screen.getByText("Best value")).toBeVisible();
    expect(screen.getByText(freeLine)).toBeVisible();
    expect(screen.getByText("30 days · No payment required")).toBeVisible();
    expect(screen.getByRole("button", { name: "Try Still Pro free" })).toHaveClass("primary");
    expect(screen.getByRole("button", { name: "Get lifetime · $9.99" })).toHaveClass("secondary");
    expect(screen.getByText(host === "apple"
      ? "Lifetime is a one-time payment. Yearly and monthly renew automatically unless canceled via the App Store settings. Payment is handled by Apple."
      : "Free for 30 days. Then monthly, yearly or lifetime.")).toBeVisible();
    expect(view.container.textContent).not.toMatch(/One-time purchase|No subscription|Lifetime access/);
    const sites = [...view.container.querySelectorAll(".offer-site")];
    expect(sites.map(site => site.firstElementChild?.tagName)).toEqual(["IMG", "IMG"]);
    expect(model.onSelect).not.toHaveBeenCalled();
    await fireEvent.click(choices[1]!);
    expect(screen.getByRole("button", { name: "Subscribe · $5.99 a year" })).toBeVisible();
    await fireEvent.click(choices[0]!);
    await fireEvent.click(screen.getByRole("button", { name: "Subscribe · $0.99 a month" }));
    expect(model.onSelect).toHaveBeenCalledTimes(2);
    expect(model.onSelect).toHaveBeenLastCalledWith("monthly");
    expect(model.onBuyPlan).toHaveBeenCalledWith("monthly");
  });
  it("emphasizes lifetime only with E2 and keeps the supplied local prices and order", () => {
    showPlans(plans({ variant: "lifetime_first", prices: { monthly: "1 €", yearly: "6 €", lifetime: "10 €" } }));
    expect(screen.getByRole("button", { name: "Get lifetime · 10 €" })).toHaveClass("primary");
    expect(screen.getByRole("button", { name: "Try Still Pro free" })).toHaveClass("link");
    expect(screen.getAllByRole("radio")[2]).toBeChecked();
    expect(source("PlanPicker.svelte")).not.toMatch(/[$€£]\d/);
  });
  it("does not offer a charge with an incomplete price set or unverified route", () => {
    const view = showPlans(plans({ prices: { monthly: " ", yearly: "6 €", lifetime: "10 €" } }));
    expect(screen.queryByRole("radio")).toBeNull();
    view.unmount();
    showPlans(plans(), "browser", false);
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByRole("button", { name: /Get lifetime/ })).toBeNull();
  });
  it("shows the Settings action above the benefit and the link, and retries without opening sign-in again", async () => {
    const model = { ...plans(), card: TrialStatusCard };
    const props = { ownership: "none", channel: "ready", knownMissing: true, confirmedAccount: true, onSignIn: vi.fn(), plans: model } as const;
    const view = render(ProOfferCard, { props });
    if (!PAID_TIER_ENABLED) {
      expect(restoreOnlyButton()).toBeDisabled();
      expect(model.onTrial).not.toHaveBeenCalled();
      expect(props.onSignIn).not.toHaveBeenCalled();
      return;
    }
    const action = screen.getByText("Try Still Pro free");
    const description = screen.getByText("Block more on Instagram, Facebook and YouTube.");
    expect(action.compareDocumentPosition(description) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(description.compareDocumentPosition(screen.getByText("See plans")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await view.rerender({ ...props, plans: { ...model, trial: "busy" } });
    expect(screen.getByRole("button", { name: "Starting Still Pro…" })).toBeDisabled();
    await view.rerender({ ...props, plans: { ...model, trial: "failed" } });
    expect(screen.getByText("Still Pro can’t be started right now.")).toBeVisible();
    await fireEvent.click(screen.getByText("Try again"));
    expect(model.onTrial).toHaveBeenCalledOnce();
    expect(props.onSignIn).not.toHaveBeenCalled();
  });
  it.each([1, 2, 4])("counts %i days to expiry and dismisses only the warning", async days => {
    const now = Date.UTC(2027, 0, 2, 12);
    const offer = offerState({ term: "trial", endsAt: now + days * 86400000 }, null, undefined, now);
    const model = plans({ offer, onDismissEnding: vi.fn() });
    const view = render(TrialStatusCard, { props: { model, placement: "settings" } });
    const line = `Your trial ends in ${days} ${days === 1 ? "day" : "days"}`;
    expect(screen.getByText(line)).toBeVisible();
    expect(screen.getByText("Pro extras will turn off.")).toBeVisible();
    await fireEvent.click(screen.getByText("Not now"));
    expect(model.onDismissEnding).toHaveBeenCalledOnce();
    await view.rerender({ model: { ...model, endingDismissed: true }, placement: "settings" });
    expect(screen.queryByText(line)).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(/left, ends/);
    expect(screen.getByText("Works on every device where you’re signed in.")).toBeVisible();
  });
  it("shows browser recovery for an ended trial and no second trial", async () => {
    const onRestore = vi.fn();
    render(ProOfferCard, { props: { ownership: "none", channel: "ready", knownMissing: true, confirmedAccount: true,
      onRestore, plans: { ...plans({ offer: { state: "trial_ended", endsAt: 1 } }), card: TrialStatusCard } } });
    if (!PAID_TIER_ENABLED) {
      await fireEvent.click(restoreOnlyButton());
      expect(onRestore).toHaveBeenCalledOnce();
      return;
    }
    for (const copy of ["Your free trial has ended.", freeLine, "Get Still Pro", "See plans", "Restore purchase"]) {
      expect(screen.getByText(copy)).toBeVisible();
    }
    expect(screen.queryByText("Try Still Pro free")).toBeNull();
  });
  it.each(["apple", "browser"] as const)("shows the approved setup offer and payment note on %s", host => {
    render(TrialStatusCard, { props: { model: plans(), placement: "setup", host } });
    expect(screen.getByRole("heading", { name: "Want even fewer distractions?" })).toBeVisible();
    expect(screen.getByText("Still Pro blocks the rest of your attention traps. Try it free for 30 days.")).toBeVisible();
    expect(screen.getByText(host === "apple" ? "30 days · No payment required" : "No payment required")).toBeVisible();
    expect(screen.getByText(freeLine)).toBeVisible();
  });
  it("keeps the popup trial status on one line without the Settings explanation", () => {
    const endsAt = new Date(2027, 0, 9, 12).getTime();
    const offer = offerState({ term: "trial", endsAt }, null, undefined, endsAt - 18 * 86400000);
    render(TrialStatusCard, { props: { model: plans({ offer }), placement: "popup" } });
    expect(screen.getByRole("status")).toHaveTextContent(/^Trial: 18 days left, ends 9 Jan$/);
    expect(screen.queryByText("Works on every device where you’re signed in.")).toBeNull();
    expect(screen.getByText(freeLine)).toBeVisible();
  });
  it.each(["apple", "web"] as const)("routes both renewal controls when the primary plan is from %s", async store => {
    const subscription = { store, term: "monthly", auto_renew: true, billing_retry: false, expires_at: Date.now() + 86400000 } as const;
    const model = plans({
      offer: { state: "owned_lifetime", subscription, renewalReminder: true },
      twoRenewals: true, onManage: vi.fn(), onManageOther: vi.fn(),
    });
    showPlans(model);
    expect(screen.getByText("You have two plans that renew. Stop the one you don’t need in its store’s settings.")).toBeVisible();
    expect(screen.queryByText("Your Apple plan keeps renewing. Stop it in your Apple settings.")).toBeNull();
    expect(screen.getByText(freeLine)).toBeVisible();
    await fireEvent.click(screen.getByRole("button", { name: "Manage Apple subscription" }));
    expect(store === "apple" ? model.onManage : model.onManageOther).toHaveBeenCalledOnce();
    expect(store === "apple" ? model.onManageOther : model.onManage).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: "Manage web subscription" }));
    expect(model.onManage).toHaveBeenCalledOnce();
    expect(model.onManageOther).toHaveBeenCalledOnce();
  });
  it("never resells a recurring plan to a subscriber, and never resells lifetime", () => {
    const subscription = { store: "apple", term: "yearly", auto_renew: true, billing_retry: false, expires_at: Date.now() + 86400000 } as const;
    const view = showPlans(plans({ offer: { state: "subscribed", subscription, endsAt: subscription.expires_at } }), "apple");
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getByText("Lifetime starts right away. Next, we’ll open Apple’s settings so you can stop your yearly plan.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Switch to lifetime · $9.99" })).toBeVisible();
    view.unmount();
    showPlans(plans({ offer: { state: "owned_lifetime", subscription, renewalReminder: true }, onManage: vi.fn() }));
    expect(screen.getByText("Your Apple plan keeps renewing. Stop it in your Apple settings.")).toBeVisible();
    expect(screen.getByText("Manage subscription")).toBeVisible();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByRole("button", { name: /lifetime|Try Still Pro free/i })).toBeNull();
  });
});
