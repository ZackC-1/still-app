import { render, screen, fireEvent, cleanup } from "@testing-library/svelte";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import PurchaseView from "./PurchaseView.svelte";
import AppleProBuyButton from "./AppleProBuyButton.svelte";
import { serviceIconSrc } from "./service-icons.js";
import type { PurchaseViewProps } from "./purchase-presentation.js";

afterEach(cleanup);
const controls = [
  { site: "YouTube", label: "Comments" },
  { site: "Instagram", label: "Stories and Highlights" },
];
type BrowserProps = Extract<PurchaseViewProps, { host: "browser" }>;
type AppleProps = Extract<PurchaseViewProps, { host: "apple" }>;
function browser(overrides: Partial<BrowserProps> = {}): BrowserProps {
  return {
    host: "browser",
    controls,
    access: { state: "none", verified: true },
    channel: "ready",
    offer: { price: "verified fixture", verified: true },
    purchase: { state: "idle" },
    checkout: { verified: true, onRequest: vi.fn() },
    restorePort: { verified: true, onRequest: vi.fn() },
    onSignIn: vi.fn(),
    onBack: vi.fn(),
    ...overrides,
  } as BrowserProps;
}
function apple(overrides: Partial<AppleProps> = {}): AppleProps {
  return {
    host: "apple",
    controls,
    access: { state: "none", verified: true },
    channel: "ready",
    offer: { price: "verified fixture", verified: true },
    purchase: { state: "idle" },
    native: { verified: true, onBuy: vi.fn(), onRestore: vi.fn() },
    onBack: vi.fn(),
    ...overrides,
  } as AppleProps;
}
const buy = () => screen.queryByRole("button", { name: "Get Still Pro" });
describe("controlled D18 purchase view", () => {
  it("preserves the caller's capability-filtered grouping and empty inventory, listing sites Instagram first", async () => {
    const input = browser({
      controls: [
        { site: "YouTube", label: "Localized comments" },
        { site: "Instagram", label: "Localized stories" },
        { site: "YouTube", label: "Localized live chat" },
      ],
    });
    const view = render(PurchaseView, { props: input });
    expect(
      screen.getAllByRole("listitem").map((item) => item.textContent),
    ).toEqual([
      // Site order on every surface (owner, 12 Oct): Instagram, Facebook, YouTube, TikTok. Each
      // site keeps the caller's control order.
      "Localized stories",
      "Localized comments",
      "Localized live chat",
    ]);
    expect(screen.getByText("YouTube Blocking Options")).toBeTruthy();
    expect(screen.queryByText("Facebook Blocking Options")).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    await view.rerender({ ...input, controls: [] });
    expect(screen.queryByRole("listitem")).toBeNull();
    expect(screen.queryByText("YouTube Blocking Options")).toBeNull();
    expect(screen.getByRole("button", { name: "Get Still Pro" })).toBeTruthy();
    if (input.host === "browser")
      expect(input.checkout.onRequest).not.toHaveBeenCalled();
  });

  it("requests purchase sign-in without starting checkout or inventing success", async () => {
    const props = browser();
    render(PurchaseView, { props });
    await fireEvent.click(buy()!);
    if (props.host !== "browser") throw new Error("fixture");
    expect(props.onSignIn).toHaveBeenCalledWith("purchase");
    expect(props.checkout.onRequest).not.toHaveBeenCalled();
    expect(screen.queryByText("Still Pro is ready.")).toBeNull();
    expect(buy()).not.toBeNull();
  });
  it("uses current confirmed account and current checkout callback across rerenders", async () => {
    const old = vi.fn(),
      current = vi.fn(),
      props = browser({
        account: { id: "a", confirmed: true },
        checkout: { verified: true, onRequest: old },
      });
    const view = render(PurchaseView, { props });
    await view.rerender({
      ...props,
      account: { id: "b", confirmed: true },
      checkout: { verified: true, onRequest: current },
    });
    await fireEvent.click(buy()!);
    expect(current).toHaveBeenCalledOnce();
    expect(old).not.toHaveBeenCalled();
    await view.rerender({
      ...props,
      account: { id: "b", confirmed: false },
      checkout: { verified: true, onRequest: current },
    });
    await fireEvent.click(buy()!);
    expect(current).toHaveBeenCalledOnce();
    if (props.host === "browser")
      expect(props.onSignIn).toHaveBeenCalledWith("purchase");
  });
  it("does not treat an empty account identity as confirmation", async () => {
    const props = browser({ account: { id: " ", confirmed: true } });
    render(PurchaseView, { props });
    await fireEvent.click(buy()!);
    if (props.host === "browser") {
      expect(props.checkout.onRequest).not.toHaveBeenCalled();
      expect(props.onSignIn).toHaveBeenCalledWith("purchase");
    }
  });
  it("allows trusted Apple purchase and Restore without a Still account", async () => {
    const props = apple();
    render(PurchaseView, { props });
    await fireEvent.click(buy()!);
    await fireEvent.click(
      screen.getByRole("button", { name: "Restore purchase" }),
    );
    if (props.host === "apple") {
      expect(props.native.onBuy).toHaveBeenCalledOnce();
      expect(props.native.onRestore).toHaveBeenCalledOnce();
    }
    // ISS-0071: the line no longer claims no account is needed (sign-in is offered first).
    expect(screen.getByText("Payment is handled by Apple.")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/No account needed/i);
  });
  for (const state of [
    "owned",
    "purchased",
    "protected",
    "free",
    "checking",
    "verify",
    "failed",
    "unknown",
  ] as const) {
    it(`holds acquisition for actual ${state} access`, () => {
      render(PurchaseView, {
        props: browser({ access: { state, verified: true } }),
      });
      expect(buy()).toBeNull();
      if (state === "protected" || state === "free")
        expect(screen.queryByText("You have Still Pro.")).toBeNull();
    });
  }
  for (const overrides of [
    { access: { state: "none", verified: false } },
    { channel: "unverified" },
    { channel: "unavailable" },
    { offer: undefined },
    { offer: { price: " ", verified: true } },
    { offer: { price: "fixture", verified: false } },
    { checkout: { verified: false, onRequest: vi.fn() } },
  ] as Partial<BrowserProps>[]) {
    it("holds acquisition without current verified authority", () => {
      render(PurchaseView, { props: browser(overrides) });
      expect(buy()).toBeNull();
    });
  }
  it("holds untrusted native purchase and Restore ports", () => {
    const props = apple({
      native: { verified: false, onBuy: vi.fn(), onRestore: vi.fn() },
    });
    render(PurchaseView, { props });
    expect(buy()).toBeNull();
    expect(
      screen
        .getByRole("button", { name: "Restore purchase" })
        .hasAttribute("disabled"),
    ).toBe(true);
  });
  it("does not repeat a purchase when caller reports pending", async () => {
    const props = browser({ account: { id: "a", confirmed: true } });
    const view = render(PurchaseView, { props });
    await fireEvent.click(buy()!);
    await view.rerender({ ...props, purchase: { state: "pending" } });
    const waiting = screen.getByRole("button", {
      name: "Waiting for checkout…",
    });
    await fireEvent.click(waiting);
    if (props.host === "browser")
      expect(props.checkout.onRequest).toHaveBeenCalledOnce();
    expect(buy()).toBeNull();
    expect(screen.queryByText("Still Pro is ready.")).toBeNull();
  });
  it("does not infer ready from an unconfirmed success observation", () => {
    render(PurchaseView, {
      props: browser({ purchase: { state: "success", confirmed: false } }),
    });
    expect(buy()).toBeNull();
    expect(screen.queryByText("Still Pro is ready.")).toBeNull();
  });
  it("renders only caller-confirmed success and preserves navigation", async () => {
    const props = apple({ purchase: { state: "success", confirmed: true } });
    render(PurchaseView, { props });
    expect(screen.getByText("Still Pro is ready.")).toBeTruthy();
    expect(buy()).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Restore purchase" }),
    ).toBeNull();
    await fireEvent.click(
      screen.getByRole("button", { name: "Back to Settings" }),
    );
    expect(props.onBack).toHaveBeenCalledOnce();
  });
  for (const state of [
    "checking",
    "verify",
    "failed",
    "restored",
    "unknown",
  ] as const) {
    it(`holds selling during Restore ${state}`, async () => {
      const onAction = vi.fn();
      render(PurchaseView, {
        props: browser({
          restore: { state, verified: true, conclusive: true, onAction },
        }),
      });
      expect(buy()).toBeNull();
      if (state === "verify" || state === "failed") {
        await fireEvent.click(
          screen.getByRole("button", {
            name: state === "verify" ? "Verify purchase" : "Try again",
          }),
        );
        expect(onAction).toHaveBeenCalledOnce();
      }
      expect(
        screen.queryByRole("button", { name: "Restore purchase" }),
      ).toBeNull();
    });
  }
  for (const state of ["nothing", "restored"] as const) {
    it(`requires conclusive Restore ${state}`, () => {
      render(PurchaseView, {
        props: browser({
          restore: { state, verified: true, conclusive: false },
        }),
      });
      expect(buy()).toBeNull();
      expect(
        screen.queryByText(
          state === "nothing"
            ? "No Still Pro purchase was found for this account."
            : "Still Pro is restored on this device.",
        ),
      ).toBeNull();
    });
  }
  it("allows acquisition after conclusive nothing only while access is known none", async () => {
    const props = browser({
      account: { id: "a", confirmed: true },
      restore: { state: "nothing", verified: true, conclusive: true },
    });
    const view = render(PurchaseView, { props });
    expect(
      screen.getByText("No Still Pro purchase was found for this account."),
    ).toBeTruthy();
    await fireEvent.click(buy()!);
    if (props.host === "browser")
      expect(props.checkout.onRequest).toHaveBeenCalledOnce();
    await view.rerender({
      ...props,
      access: { state: "checking", verified: true },
    });
    expect(buy()).toBeNull();
  });
  it("requires verified Restore observations", () => {
    render(PurchaseView, {
      props: browser({
        restore: { state: "nothing", verified: false, conclusive: true },
      }),
    });
    expect(buy()).toBeNull();
    expect(
      screen.queryByText("No Still Pro purchase was found for this account."),
    ).toBeNull();
  });
  it("uses buying-account sign-in intent and then current verified Restore", async () => {
    const props = browser(),
      current = vi.fn();
    const view = render(PurchaseView, { props });
    await fireEvent.click(
      screen.getByRole("button", { name: "Restore purchase" }),
    );
    if (props.host === "browser") {
      expect(props.onSignIn).toHaveBeenCalledWith("restore");
      expect(props.restorePort.onRequest).not.toHaveBeenCalled();
    }
    await view.rerender({
      ...props,
      account: { id: "b", confirmed: true },
      restorePort: { verified: true, onRequest: current },
    });
    await fireEvent.click(
      screen.getByRole("button", { name: "Restore purchase" }),
    );
    expect(current).toHaveBeenCalledOnce();
  });
  it("uses current uncertain Restore action and withdraws it when no longer allowed", async () => {
    const old = vi.fn(),
      current = vi.fn(),
      props = browser({
        restore: { state: "failed", verified: true, onAction: old },
      });
    const view = render(PurchaseView, { props });
    await view.rerender({
      ...props,
      restore: { state: "verify", verified: true, onAction: current },
    });
    await fireEvent.click(screen.getByRole("button", { name: "Verify purchase" }));
    expect(current).toHaveBeenCalledOnce();
    expect(old).not.toHaveBeenCalled();
    await view.rerender({
      ...props,
      restore: { state: "checking", verified: true, onAction: current },
    });
    expect(screen.queryByRole("button", { name: "Verify purchase" })).toBeNull();
  });
  it("keeps missing actions held and contains no default price, identity or provider", () => {
    render(PurchaseView, {
      props: browser({ onSignIn: undefined, onBack: undefined }),
    });
    expect(buy()!.hasAttribute("disabled")).toBe(true);
    expect(
      screen
        .getByRole("button", { name: "Back to Still settings" })
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(document.body.textContent).not.toContain("verified fixture");
    expect(document.body.textContent).not.toContain("$9.99");
    expect(document.body.textContent).not.toContain("sam@");
    expect(document.body.textContent).not.toContain("Demonstration");
  });
  it("renders only supplied capability controls in their ordered groups", () => {
    render(PurchaseView, {
      props: browser({
        controls: [{ site: "Facebook", label: "Video tab" }],
      }),
    });
    expect(screen.getByText("Facebook Blocking Options")).toBeTruthy();
    expect(screen.queryByText("YouTube Blocking Options")).toBeNull();
    expect(screen.queryByText("Desktop sidebar ads")).toBeNull();
  });
});

describe("D18 screen layout", () => {
  // The purchase screen scopes its copy of the D12 layout. The service sentence and bold
  // phrases belong only to onboarding. Every other selector, wrapper and declaration must match.
  const clean = (text: string) => text.trim().replace(/\s+/g, " ");
  /** Last key segment is the selector; earlier segments are enclosing at-rule preludes. */
  const selectorOf = (key: string) => key.split(" { ").at(-1)!;
  /**
   * Keys each rule by its enclosing at-rule preludes plus its selector, and keeps every
   * occurrence of a repeated key in source order, so wrapping a rule in an at-rule or adding a
   * duplicate selector block is drift rather than a silent overwrite.
   */
  function rules(css: string) {
    const result = new Map<string, string[][]>();
    const wrappers: string[] = [];
    const add = (key: string, occurrence: string[]) =>
      result.set(key, [...(result.get(key) ?? []), occurrence]);
    let rest = css.replace(/\/\*[\s\S]*?\*\//g, "");
    for (
      let match = /^([^{};]*)([{};])/.exec(rest);
      match;
      match = /^([^{};]*)([{};])/.exec(rest)
    ) {
      const [whole, prelude, token] = match;
      rest = rest.slice(whole.length);
      if (token === "}") {
        expect(clean(prelude!), "stray text before }").toBe("");
        expect(wrappers.pop(), "unbalanced }").toBeDefined();
      } else if (token === ";") {
        // Statement at-rules (e.g. @import) are part of the sheet too.
        add([...wrappers, clean(prelude!)].join(" { "), []);
      } else {
        const close = rest.indexOf("}");
        const open = rest.indexOf("{");
        expect(close, "unclosed block").toBeGreaterThanOrEqual(0);
        if (open !== -1 && open < close) wrappers.push(clean(prelude!));
        else {
          add(
            [...wrappers, clean(prelude!)].join(" { "),
            rest.slice(0, close).split(";").map(clean).filter(Boolean),
          );
          rest = rest.slice(close + 1);
        }
      }
    }
    expect(clean(rest), "trailing text").toBe("");
    expect(wrappers, "unclosed at-rule").toEqual([]);
    return result;
  }
  const read = (file: string) =>
    readFileSync(new URL(file, import.meta.url), "utf8");
  const sharedLayout = (css: string) =>
    new Map(
      [...rules(css)].filter(([key]) => selectorOf(key).startsWith(".ob")),
    );

  it("matches the shared onboarding layout sheet value for value", () => {
    const view = read("./PurchaseView.svelte");
    const scoped = rules(
      view.slice(view.indexOf("<style>") + 7, view.indexOf("</style>")),
    );
    const shared = sharedLayout(read("./apple-onboarding-layout.css"));
    const markup = view.slice(0, view.indexOf("<style>"));
    expect(markup).not.toMatch(/\bob-service\b|<strong\b/);
    shared.delete(".ob-service");
    shared.delete(".ob-main strong");
    expect(shared.size).toBeGreaterThan(0);
    expect(scoped).toEqual(shared);
  });

  it("treats an at-rule wrapper or a duplicate selector block as layout drift", () => {
    const base = ".ob { gap: 16px; }\n.ob-top { display: flex; }";
    expect(rules(base)).toEqual(sharedLayout(base));
    const wrapped =
      ".ob { gap: 16px; }\n@media (min-width: 400px) { .ob-top { display: flex; } }";
    expect(rules(wrapped)).not.toEqual(rules(base));
    expect([...rules(wrapped).keys()]).toEqual([
      ".ob",
      "@media (min-width: 400px) { .ob-top",
    ]);
    const duplicated = `${base}\n.ob { gap: 12px; }`;
    expect(rules(duplicated)).not.toEqual(rules(base));
    expect(rules(duplicated).get(".ob")).toEqual([
      ["gap: 16px"],
      ["gap: 12px"],
    ]);
    expect(rules("@import url(x.css);\n" + base).size).toBe(3);
  });
});
describe("Apple Buy the App Store never started (ISS-0070)", () => {
  it("says nothing was charged instead of suggesting a charge", () => {
    render(PurchaseView, {
      props: apple({ purchase: { state: "failed", notCharged: true } }),
    });
    expect(screen.getByText("Still Pro couldn’t be bought right now.")).toBeVisible();
    expect(
      screen.getByText(
        "Nothing was charged. Make sure you’re signed in to the App Store, then try again.",
      ),
    ).toBeVisible();
    expect(screen.queryByText("The purchase wasn’t confirmed.")).toBeNull();
    expect(screen.queryByText(/If you were charged/)).toBeNull();
  });
  it("keeps the may-have-been-charged copy for an ambiguous failure", () => {
    render(PurchaseView, { props: apple({ purchase: { state: "failed" } }) });
    expect(screen.getByText("The purchase wasn’t confirmed.")).toBeVisible();
    expect(
      screen.getByText("If you were charged, Restore purchase will find it."),
    ).toBeVisible();
    expect(screen.queryByText("Still Pro couldn’t be bought right now.")).toBeNull();
  });
});

// ISS-0071 copy rule: no Apple purchase surface says "No account needed" any more.
describe("Apple purchase surfaces never say No account needed (ISS-0071)", () => {
  it.each([
    "PurchaseView.svelte",
    "NativeProOfferCard.svelte",
    "AppleSettings.svelte",
    "apple-pro-host.ts",
    "../../../../app-webview/src/AppleSettingsHost.svelte",
  ])("%s", async (file) => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const source = readFileSync(resolve(import.meta.dirname, file), "utf8");
    expect(source).not.toMatch(/No account needed/i);
  });
});

// ISS-0132: the purchase screen (also opened from Safari's Get Still Pro) asks a signed-out
// historical holder to sign in, with no Get Still Pro and no Restore purchase.
describe("Apple purchase screen sign-in to restore", () => {
  it("shows only the line and Sign in", async () => {
    const onSignInToRestore = vi.fn();
    const props = apple({ native: { verified: true, onBuy: vi.fn(), onRestore: vi.fn(), onSignInToRestore } });
    render(PurchaseView, { props });
    expect(screen.getByText("Bought Still Pro before? Sign in to restore it.")).toBeInTheDocument();
    expect(buy()).toBeNull();
    expect(screen.queryByRole("button", { name: "Restore purchase" })).toBeNull();
    expect(screen.queryByText("Payment is handled by Apple.")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(onSignInToRestore).toHaveBeenCalledOnce();
    expect(props.native.onBuy).not.toHaveBeenCalled();
  });
  it("is unchanged without the prompt", () => {
    render(PurchaseView, { props: apple() });
    expect(buy()).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
  });
});

// #613 A (owner, 8 Dec 2026, review board comments 1 to 4): the iPhone and Mac apps' Still Pro
// screen. No intro paragraph; Get Still Pro carries the price and the term on a second line; each
// list heading is the site's logo, then "{Site} Blocking". The browser variant (not mounted in
// production) keeps its wording.
describe("Apple Still Pro screen (#613 A)", () => {
  const INTRO =
    "More control over Instagram, Facebook and YouTube. One-time purchase. Lifetime access. No subscription.";
  const appleControls = [
    { site: "YouTube", label: "Comments" },
    { site: "Facebook", label: "Stories" },
    { site: "Instagram", label: "Stories and Highlights" },
  ];

  it("A1: the heading is followed directly by the list card, with no intro paragraph", () => {
    const view = render(PurchaseView, { props: apple() });
    expect(screen.queryByText(INTRO)).toBeNull();
    expect(view.container.querySelector(".lede")).toBeNull();
    const heading = screen.getByRole("heading", { name: "Still Pro" });
    expect(heading.nextElementSibling).toHaveClass("card", "card-stack");
    // The existing 16px gap between them.
    expect(heading.parentElement).toHaveStyle({ gap: "16px" });
  });

  it("A1: the browser variant keeps its intro paragraph", () => {
    render(PurchaseView, { props: browser() });
    expect(screen.getByText(INTRO)).toHaveClass("lede");
  });

  it("A2: Get Still Pro is two lines, the verified App Store price unchanged, a middle dot, then Lifetime access", async () => {
    const props = apple({ offer: { price: "€9,99", verified: true } });
    render(PurchaseView, { props });
    const button = buy()!;
    expect(button).toHaveClass("primary", "block", "pro-buy");
    const lines = [...button.children];
    expect(lines.map((line) => line.className)).toEqual(["pro-buy-title", "pro-buy-term"]);
    expect(lines.map((line) => line.textContent)).toEqual([
      "Get Still Pro",
      "€9,99 · Lifetime access",
    ]);
    // The name is the action; the price line describes it.
    expect(button).toHaveAccessibleName("Get Still Pro");
    expect(button).toHaveAccessibleDescription("€9,99 · Lifetime access");
    await fireEvent.click(button);
    expect(props.native.onBuy).toHaveBeenCalledOnce();
  });

  it("A2: the price is shown exactly as the host supplies it", () => {
    render(PurchaseView, { props: apple({ offer: { price: "US$ 9.99", verified: true } }) });
    expect(buy()!.querySelector(".pro-buy-term")!.textContent).toBe(
      "US$ 9.99 · Lifetime access",
    );
  });

  it("A2: a failed purchase offers the same two-line button again", () => {
    render(PurchaseView, { props: apple({ purchase: { state: "failed", notCharged: true } }) });
    expect(buy()!.querySelector(".pro-buy-term")!.textContent).toBe(
      "verified fixture · Lifetime access",
    );
  });

  it("A2: the waiting state stays one line", () => {
    render(PurchaseView, { props: apple({ purchase: { state: "pending" } }) });
    const waiting = screen.getByRole("button", { name: "Waiting for Apple…" });
    expect(waiting.textContent).toBe("Waiting for Apple…");
    expect(waiting.children).toHaveLength(0);
    expect(waiting).not.toHaveClass("pro-buy");
    expect(buy()).toBeNull();
    expect(document.body).not.toHaveTextContent("Lifetime access");
  });

  it("A2: every other state is as before", () => {
    render(PurchaseView, { props: apple() });
    expect(screen.getByRole("button", { name: "Restore purchase" })).toBeVisible();
    expect(screen.getByText("Payment is handled by Apple.")).toBeVisible();
    cleanup();
    render(PurchaseView, {
      props: apple({ access: { state: "purchased", verified: true } }),
    });
    expect(screen.getByText("You have Still Pro.")).toBeVisible();
    expect(buy()).toBeNull();
    expect(document.body).not.toHaveTextContent("Lifetime access");
  });

  it("A2: the browser variant keeps its one-line Get Still Pro", () => {
    render(PurchaseView, { props: browser() });
    const button = buy()!;
    expect(button.textContent).toBe("Get Still Pro");
    expect(button).not.toHaveClass("pro-buy");
    expect(button.children).toHaveLength(0);
  });

  it("A3: each heading is the site's 22px logo, decorative, then {Site} Blocking, in site order", () => {
    const view = render(PurchaseView, { props: apple({ controls: appleControls }) });
    const headings = [...view.container.querySelectorAll(".offer-site")];
    expect(headings.map((heading) => heading.textContent)).toEqual([
      "Instagram Blocking",
      "Facebook Blocking",
      "YouTube Blocking",
    ]);
    for (const [index, heading] of headings.entries()) {
      expect(heading).toHaveClass("offer-site", "with-logo");
      const logo = heading.firstElementChild!;
      expect(logo.tagName).toBe("IMG");
      expect(logo).toHaveAttribute("alt", "");
      expect(logo.getAttribute("src")).toBe(
        serviceIconSrc[(["instagram", "facebook", "youtube"] as const)[index]!],
      );
    }
    expect(view.container).not.toHaveTextContent("Options");
    // The list items, their grid and the 10px group gap are unchanged.
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Stories and Highlights",
      "Stories",
      "Comments",
    ]);
    expect(view.container.querySelector(".card-stack > div")).toHaveStyle({ gap: "10px" });
    expect(view.container.querySelectorAll("ul.offer-list")).toHaveLength(3);
  });

  it("A3: the browser variant keeps {Site} Blocking Options with no logo", () => {
    const view = render(PurchaseView, { props: browser({ controls: appleControls }) });
    expect([...view.container.querySelectorAll(".offer-site")].map((h) => h.textContent)).toEqual([
      "Instagram Blocking Options",
      "Facebook Blocking Options",
      "YouTube Blocking Options",
    ]);
    expect(view.container.querySelector(".offer-site img")).toBeNull();
    expect(view.container.querySelector(".with-logo")).toBeNull();
  });
});

describe("AppleProBuyButton without a price (#613 A2)", () => {
  it.each([undefined, "", "  "])("renders line 1 alone for %j", async (price) => {
    const onclick = vi.fn();
    render(AppleProBuyButton, { props: { price, onclick } });
    const button = screen.getByRole("button", { name: "Get Still Pro" });
    expect([...button.children].map((line) => line.className)).toEqual(["pro-buy-title"]);
    expect(button.textContent).toBe("Get Still Pro");
    expect(button).not.toHaveAttribute("aria-describedby");
    await fireEvent.click(button);
    expect(onclick).toHaveBeenCalledOnce();
  });

  it("is disabled when the screen says so", () => {
    render(AppleProBuyButton, { props: { price: "verified fixture", disabled: true, onclick: vi.fn() } });
    expect(screen.getByRole("button", { name: "Get Still Pro" })).toBeDisabled();
  });

  it("writes no price of its own", () => {
    const source = readFileSync(`${import.meta.dirname}/AppleProBuyButton.svelte`, "utf8");
    expect(source).not.toMatch(/[$€£¥]\s?\d|\d[.,]\d\d/);
  });
});

describe("Apple plan access on the purchase screen", () => {
  const endsAt = Date.UTC(2031, 3, 12);
  const trial = {
    state: "trial_active", daysLeft: 11, endsAt, statusLine: "11 days left, ends 12 Apr",
  } as const;
  const subscription = {
    state: "subscribed", endsAt,
    subscription: {
      store: "apple", term: "yearly", expires_at: endsAt, auto_renew: true, billing_retry: false,
    },
  } as const;
  const prices = { monthly: "0,99 €", yearly: "5,99 €", lifetime: "9,99 €" };

  it.each([trial, { ...trial, state: "trial_ending" as const, daysLeft: 2, statusLine: "2 days left, ends 12 Apr" }, subscription])(
    "allows Restore purchase while $state is verified without starting an upgrade",
    async offer => {
      const onRestore = vi.fn(), onBuy = vi.fn(), onBuyPlan = vi.fn();
      const props = apple({
        native: { verified: true, onBuy, onRestore },
        access: { state: "purchased", verified: true },
        plans: { offer, prices, onBuyPlan },
      });
      const view = render(PurchaseView, { props });
      expect(screen.getByText(offer.state === "subscribed" ? "Yearly plan" : offer.statusLine)).toBeTruthy();
      await fireEvent.click(screen.getByRole("button", { name: "Restore purchase" }));
      expect(onRestore).toHaveBeenCalledOnce();
      expect(onBuyPlan).not.toHaveBeenCalled();
      expect(onBuy).not.toHaveBeenCalled();
      await view.rerender({ ...props, restore: { state: "checking", verified: true } });
      expect(screen.queryByRole("button", { name: "Restore purchase" })).toBeNull();
      expect(screen.queryByRole("button", { name: /Get lifetime|Switch to lifetime/ })).toBeNull();
    },
  );

  it.each([
    ["trial_ended", "Your free trial has ended."],
    ["plan_ended", "Your plan has ended."],
  ] as const)("shows the plan picker for %s despite held access", async (state, message) => {
    const onBuyPlan = vi.fn(), onTrial = vi.fn();
    const props = apple({
      access: { state: "verify", verified: true },
      plans: { offer: { state, endsAt: 1 }, prices, onBuyPlan, onTrial },
    });
    render(PurchaseView, { props });
    expect(screen.getByText(message)).toBeTruthy();
    expect(screen.getAllByRole("radio")).toHaveLength(3);
    expect(screen.queryByRole("button", { name: "Try Still Pro free" })).toBeNull();
    await fireEvent.click(screen.getByRole("radio", { name: /Yearly/ }));
    expect(onBuyPlan).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole("button", { name: /Subscribe · 5,99 € a year/ }));
    expect(onBuyPlan).toHaveBeenCalledExactlyOnceWith("yearly");
    expect(props.native.onBuy).not.toHaveBeenCalled();
    expect(onTrial).not.toHaveBeenCalled();
  });

  it("only reports the rendered plan pane, without recounting a price or variant update", async () => {
    const onPlansVisibility = vi.fn();
    const props = apple({
      onPlansVisibility,
      plans: { offer: trial, prices },
      access: { state: "purchased", verified: true },
    });
    const view = render(PurchaseView, { props: { ...props, purchase: { state: "pending" } } });
    expect(onPlansVisibility).not.toHaveBeenCalled();
    await view.rerender(props);
    await view.rerender({ ...props, plans: { offer: trial, prices, variant: "lifetime_first" } });
    expect(onPlansVisibility.mock.calls).toEqual([[true]]);
    await view.rerender({ ...props, purchase: { state: "idle", verificationRequired: true } });
    expect(onPlansVisibility.mock.calls).toEqual([[true], [false]]);
    await view.rerender({ ...props, plans: {
      offer: { state: "owned_lifetime", renewalReminder: false, subscription: null },
    } });
    expect(onPlansVisibility).toHaveBeenCalledTimes(2);
  });

  it("retains the verified trial and its original end after a failed upgrade", async () => {
    const onBuyPlan = vi.fn();
    const props = apple({
      access: { state: "purchased", verified: true },
      plans: { offer: trial, prices, onBuyPlan },
    });
    const view = render(PurchaseView, { props });
    await fireEvent.click(screen.getByRole("button", { name: /Get lifetime · 9,99 €/ }));
    await view.rerender({ ...props, purchase: { state: "pending" } });
    expect(screen.queryByRole("button", { name: "Restore purchase" })).toBeNull();
    await view.rerender({ ...props, purchase: { state: "failed", notCharged: true } });
    expect(screen.getByText("Still Pro couldn’t be bought right now.")).toBeTruthy();
    expect(screen.getByText(trial.statusLine)).toBeTruthy();
    expect(screen.queryByText("You have Still Pro for life.")).toBeNull();
    expect(screen.getByRole("button", { name: "Restore purchase" })).toBeTruthy();
    expect(onBuyPlan).toHaveBeenCalledExactlyOnceWith("lifetime");
  });
});
