// #613 D (purchase review board, 8 Dec 2026): on the Chrome and Firefox Settings page, a purchase
// sign-in that completes in the panel turns the same panel into the price step, so one click opens
// checkout. Only a host that offers a price step gets one (the browser Settings card); every other
// sign-in closes on success as before. The browser-side state table (which status the button has,
// and when the panel closes) is pinned against the real options page in ext-chromium's
// browser-pro-host.test.ts; this suite pins the shared panel and the controller.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { DEFAULT_SETTINGS } from "@still/shared-types";
import App from "../App.svelte";
import {
  PRICE_STEP_REOFFER_MS,
  UiController,
  type SignInPriceStep,
  type SignInPurpose,
  type UiAnalytics,
} from "../controller.svelte.js";
import type { EmailConsent } from "../email-consent.js";
import { STRINGS } from "../strings.js";
import { SettingsCache } from "../../storage/cache.js";
import { InMemoryStorageAdapter } from "../../storage/adapter.js";
import { codeAuth } from "./support/controller-fixtures.js";

afterEach(cleanup);

function setup(emailConsent: EmailConsent = "disclosure") {
  const initial = { ...DEFAULT_SETTINGS, updatedAt: 1 };
  const cache = new SettingsCache(new InMemoryStorageAdapter(initial), { initial, now: () => Date.now() });
  const events: string[] = [];
  const analytics: UiAnalytics = {
    track: (name) => { events.push(name); },
    identify: () => {},
    reset: () => {},
  };
  const auth = codeAuth();
  const c = new UiController({ cache, host: { canPurchase: false, emailConsent }, auth, analytics });
  render(App, { props: { controller: c } });
  return { c, events, auth };
}

function step(over: Partial<SignInPriceStep> = {}): SignInPriceStep & { buy: ReturnType<typeof vi.fn> } {
  return { price: "$9.99", status: "ready", buy: vi.fn(), ...over } as SignInPriceStep & { buy: ReturnType<typeof vi.fn> };
}

async function signInThroughPanel(c: UiController, purpose: SignInPurpose) {
  c.openSignIn(purpose);
  await tick();
  if (c.needsEmailConsent) {
    // Settings sync and Restore keep their separate notice step (#613 C).
    await fireEvent.click(screen.getByRole("button", { name: STRINGS.emailConsent.proceed }));
  }
  const dialog = screen.getByRole("dialog");
  await fireEvent.input(within(dialog).getByLabelText(STRINGS.auth.emailLabel), { target: { value: "buyer@still.test" } });
  await fireEvent.click(within(dialog).getByRole("button", { name: STRINGS.codeAuth.send }));
  const code = await within(dialog).findByLabelText(STRINGS.codeAuth.codeLabel);
  await fireEvent.input(code, { target: { value: "123456" } });
  await fireEvent.click(within(dialog).getByRole("button", { name: STRINGS.codeAuth.verify }));
  await tick();
  await tick();
  return dialog;
}

describe("the price step in the sign-in panel (#613 D)", () => {
  it("a purchase sign-in turns the same panel into the price step: heading, price row, button, note, Cancel", async () => {
    const { c } = setup();
    const offered = step();
    c.offerPriceStep(offered);
    const dialog = await signInThroughPanel(c, "purchase");
    expect(c.userId).toBe("user-1");
    // The same panel element: the content swapped, the panel never closed and reopened.
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(screen.getByRole("dialog", { name: "Get Still Pro" })).toBe(dialog);
    expect(c.priceStep).toBe(offered);
    expect(c.priceStepFor).toBe("user-1");
    expect(dialog.querySelector(".price-row")?.textContent?.replace(/\s+/g, " ").trim())
      .toBe("$9.99 One-time payment · Lifetime access");
    expect(dialog.querySelector(".price-amount")?.textContent).toBe("$9.99");
    expect(dialog.querySelector(".price-terms")?.textContent).toBe("One-time payment · Lifetime access");
    expect(within(dialog).getByText("Checkout opens in a new tab.")).toBeTruthy();
    // Rows in order: grip, heading, price row, Get Still Pro, the note, Cancel.
    expect([...dialog.children].map((el) => el.className.split(" ").find((name) => !name.startsWith("svelte-")) ?? el.tagName))
      .toEqual(["grip", "H2", "price-row", "primary", "price-note", "dismiss"]);
    const buy = within(dialog).getByRole("button", { name: "Get Still Pro" }) as HTMLButtonElement;
    expect(buy.disabled).toBe(false);
    expect(buy.getAttribute("aria-busy")).toBeNull();
    // Focus moves into the step: the button, since it is enabled.
    expect(document.activeElement).toBe(buy);
    expect(within(dialog).queryByLabelText(STRINGS.auth.emailLabel)).toBeNull();
  });

  it("Get Still Pro calls the buy path synchronously inside the click", async () => {
    const { c } = setup();
    const offered = step();
    c.offerPriceStep(offered);
    const dialog = await signInThroughPanel(c, "purchase");
    const buy = within(dialog).getByRole("button", { name: "Get Still Pro" });
    // fireEvent.click dispatches synchronously: the call has happened before anything is awaited,
    // which is what lets Firefox prompt and the checkout tab open from the user action.
    fireEvent.click(buy);
    expect(offered.buy).toHaveBeenCalledTimes(1);
  });

  it("while Still is checking: same words, disabled and busy, focus on the heading; waiting: Waiting for checkout…", async () => {
    const { c } = setup();
    const checking = step({ status: "checking" });
    c.offerPriceStep(checking);
    const dialog = await signInThroughPanel(c, "purchase");
    const button = () => dialog.querySelector<HTMLButtonElement>("button.price-buy")!;
    expect(button().textContent?.trim()).toBe("Get Still Pro");
    expect(button().disabled).toBe(true);
    expect(button().getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(within(dialog).getByRole("heading", { name: "Get Still Pro" }));
    fireEvent.click(button());
    expect(checking.buy).not.toHaveBeenCalled();
    c.priceStep = { ...checking, status: "waiting" };
    await tick();
    expect(button().textContent?.trim()).toBe("Waiting for checkout…");
    expect(button().disabled).toBe(true);
    expect(button().getAttribute("aria-busy")).toBe("true");
    // Rows 2, 3, 5 and 6 stay.
    expect(dialog.querySelector(".price-row")).toBeTruthy();
    expect(within(dialog).getByText("Checkout opens in a new tab.")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeTruthy();
    fireEvent.click(button());
    expect(checking.buy).not.toHaveBeenCalled();
    // Back without paying: the button is enabled again.
    c.priceStep = { ...checking, status: "ready" };
    await tick();
    expect(button().textContent?.trim()).toBe("Get Still Pro");
    expect(button().disabled).toBe(false);
  });

  it("with no configured price the row shows the terms alone", async () => {
    const { c } = setup();
    c.offerPriceStep(step({ price: undefined }));
    const dialog = await signInThroughPanel(c, "purchase");
    expect(dialog.querySelector(".price-amount")).toBeNull();
    expect(dialog.querySelector(".price-row")?.textContent?.trim()).toBe("One-time payment · Lifetime access");
  });

  it.each([
    ["Cancel", (dialog: HTMLElement) => fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }))],
    ["Escape", () => fireEvent.keyDown(window, { key: "Escape" })],
    ["the dimmed area", () => fireEvent.click(screen.getByRole("button", { name: STRINGS.auth.dismissLabel }))],
  ] as const)("%s closes the price step, keeps the account signed in and reports no abandoned sign-in", async (_name, close) => {
    const { c, events } = setup();
    c.offerPriceStep(step());
    const dialog = await signInThroughPanel(c, "purchase");
    expect(events).toContain("signed_in");
    await close(dialog);
    await tick();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(c.priceStep).toBeNull();
    expect(c.userId).toBe("user-1");
    expect(events).not.toContain("sign_in_abandoned");
  });

  it.each(["sync", "restore"] as const)("a %s sign-in closes on success as before, even where a price step is offered", async (purpose) => {
    const { c } = setup();
    c.offerPriceStep(step());
    await signInThroughPanel(c, purpose);
    expect(c.userId).toBe("user-1");
    expect(c.priceStep).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a purchase sign-in on a host that offers no price step closes on success as before", async () => {
    const { c } = setup("none");
    await signInThroughPanel(c, "purchase");
    expect(c.priceStep).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a sign-out closes it", async () => {
    const { c } = setup();
    c.offerPriceStep(step());
    await signInThroughPanel(c, "purchase");
    expect(screen.getByRole("dialog", { name: "Get Still Pro" })).toBeTruthy();
    await c.signOut();
    await tick();
    expect(c.priceStep).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  // The race review's residual risk: the Settings card can be rebuilt while it shows (its settings
  // read again, as when a sign-in pulls synced settings). The step belongs to the panel's one slot,
  // not to one copy of the card.
  it("a card rebuilt while the step shows takes it over, in the same panel, without moving focus", async () => {
    const { c } = setup();
    const first = step();
    c.offerPriceStep(first);
    const dialog = await signInThroughPanel(c, "purchase");
    const focused = document.activeElement;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // The old copy goes away first: the step holds, busy and inert.
      c.withdrawPriceStep(first);
      await tick();
      const held = dialog.querySelector<HTMLButtonElement>("button.price-buy")!;
      expect(screen.getByRole("dialog", { name: "Get Still Pro" })).toBe(dialog);
      expect(held.disabled).toBe(true);
      expect(held.getAttribute("aria-busy")).toBe("true");
      expect(dialog.querySelector(".price-amount")?.textContent).toBe("$9.99");
      fireEvent.click(held);
      expect(first.buy).not.toHaveBeenCalled();
      // The rebuilt copy offers its own step and takes the panel over.
      vi.advanceTimersByTime(PRICE_STEP_REOFFER_MS - 1);
      const second = step();
      c.offerPriceStep(second);
      await tick();
      expect(c.priceStep).toBe(second);
      expect(screen.getByRole("dialog", { name: "Get Still Pro" })).toBe(dialog);
      vi.advanceTimersByTime(PRICE_STEP_REOFFER_MS);
      await tick();
      expect(c.priceStep).toBe(second);
      expect(document.activeElement).toBe(focused);
      fireEvent.click(dialog.querySelector<HTMLButtonElement>("button.price-buy")!);
      expect(second.buy).toHaveBeenCalledTimes(1);
      // A copy that already lost the slot cannot withdraw the new one.
      c.withdrawPriceStep(first);
      expect(c.priceStep).toBe(second);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a withdrawn step that no card offers again closes after the re-offer wait", async () => {
    const { c, events } = setup();
    const offered = step();
    c.offerPriceStep(offered);
    await signInThroughPanel(c, "purchase");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      c.withdrawPriceStep(offered);
      await tick();
      expect(screen.getByRole("dialog", { name: "Get Still Pro" })).toBeTruthy();
      vi.advanceTimersByTime(PRICE_STEP_REOFFER_MS);
      await tick();
      expect(c.priceStep).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(events).not.toContain("sign_in_abandoned");
    } finally {
      vi.useRealTimers();
    }
  });

  // Re-review P3a: an account change from any path (another tab included) closes the step at
  // once, even while it is held for a card being rebuilt.
  it.each([
    ["another account", "user-2"],
    ["a sign-out seen from another tab", null],
  ] as const)("while held for a rebuilt card, %s closes it at once", async (_name, next) => {
    const { c } = setup();
    const offered = step();
    c.offerPriceStep(offered);
    await signInThroughPanel(c, "purchase");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      c.withdrawPriceStep(offered);
      await tick();
      expect(screen.getByRole("dialog", { name: "Get Still Pro" })).toBeTruthy();
      c.userId = next;
      await tick();
      expect(c.priceStep).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the same account seen again leaves the step alone", async () => {
    const { c } = setup();
    c.offerPriceStep(step());
    await signInThroughPanel(c, "purchase");
    c.userId = "user-1";
    await tick();
    expect(screen.getByRole("dialog", { name: "Get Still Pro" })).toBeTruthy();
  });

  // The race review's P3b: focus went to the heading while the button was disabled; when it is
  // enabled, focus moves to it, unless the person moved focus elsewhere meanwhile.
  it("checking → ready moves focus from the heading to Get Still Pro, once", async () => {
    const { c } = setup();
    const checking = step({ status: "checking" });
    c.offerPriceStep(checking);
    const dialog = await signInThroughPanel(c, "purchase");
    const heading = within(dialog).getByRole("heading", { name: "Get Still Pro" });
    expect(document.activeElement).toBe(heading);
    c.priceStep = { ...checking, status: "ready" };
    await tick();
    const buy = dialog.querySelector<HTMLButtonElement>("button.price-buy")!;
    expect(document.activeElement).toBe(buy);
  });

  it("checking → ready leaves focus where the person put it", async () => {
    const { c } = setup();
    const checking = step({ status: "checking" });
    c.offerPriceStep(checking);
    const dialog = await signInThroughPanel(c, "purchase");
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    cancel.focus();
    c.priceStep = { ...checking, status: "ready" };
    await tick();
    expect(document.activeElement).toBe(cancel);
  });

  // The race review's P3c: after a reload at the code step, the Settings card (a lazily loaded
  // chunk) offers its step only once it has loaded. A code verified before that closes the panel
  // as before (the buyer is signed in and uses the card's own Get Still Pro); once offered, it works.
  it("a restored purchase code entry verified before the card offers a step closes as before", async () => {
    const { c, events } = setup();
    c.rehydrateCodeEntry({ email: "buyer@still.test", requestedAt: Date.now(), purpose: "purchase" });
    await tick();
    const dialog = screen.getByRole("dialog", { name: "Sign In to get Still Pro" });
    await fireEvent.input(within(dialog).getByLabelText(STRINGS.codeAuth.codeLabel), { target: { value: "123456" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: STRINGS.codeAuth.verify }));
    await tick(); await tick();
    expect(c.userId).toBe("user-1");
    expect(c.priceStep).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    // The card arriving later shows nothing unasked.
    c.offerPriceStep(step());
    await tick();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(events).not.toContain("sign_in_abandoned");
  });

  it("a restored purchase code entry verified after the card offers a step continues to it", async () => {
    const { c } = setup();
    c.rehydrateCodeEntry({ email: "buyer@still.test", requestedAt: Date.now(), purpose: "purchase" });
    c.offerPriceStep(step());
    await tick();
    const dialog = screen.getByRole("dialog", { name: "Sign In to get Still Pro" });
    await fireEvent.input(within(dialog).getByLabelText(STRINGS.codeAuth.codeLabel), { target: { value: "123456" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: STRINGS.codeAuth.verify }));
    await tick(); await tick();
    expect(screen.getByRole("dialog", { name: "Get Still Pro" })).toBe(dialog);
  });

  it("a cancelled purchase sign-in leaves no price step behind for a later one", async () => {
    const { c, events } = setup();
    c.offerPriceStep(step());
    c.openSignIn("purchase");
    await tick();
    c.dismissSignIn();
    await tick();
    expect(events).toContain("sign_in_abandoned");
    expect(c.priceStep).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
