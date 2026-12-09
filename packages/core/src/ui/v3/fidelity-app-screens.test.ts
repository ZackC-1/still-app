import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/svelte";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import AppleSettings from "./AppleSettings.svelte";
import { fixture as settingsFixture } from "./ExtensionSettings.test-fixtures.js";
import type { AppleSettingsProps } from "./apple-settings-presentation.js";

// The iPhone and Mac app screens measured against the owner's screens canvas (22 Oct 2026, the
// canvas-fidelity check): the parts P-AppSync, P-Invite, P-AppPro, P-Restore and P-Sites. The canvas
// is the owner-approved truth; each case pins the build to the canvas number it now matches.

afterEach(cleanup);

const here = dirname(fileURLToPath(import.meta.url));
const source = (file: string) => readFileSync(join(here, file), "utf8");
const components = () => source("design/tokens/components.css");
const rule = (css: string, selector: string) =>
  css.match(
    new RegExp(`^${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`, "m"),
  )?.[1] ?? "";
/** A rule from AppleSettings.svelte's own <style> block (two-space indented, one declaration a line). */
const appleRule = (selector: string) => {
  const style = source("AppleSettings.svelte").split("<style>")[1] ?? "";
  const at = style.indexOf(`${selector} {`);
  return at < 0 ? "" : style.slice(at, style.indexOf("}", at));
};

const ACCOUNT = {
  address: "person@still.test",
  identity: "account-a",
  revision: 1,
  confirmed: true,
  onSignOut: vi.fn(),
  onDeleteAccount: vi.fn(),
};
const OFFER = { price: "$9.99", priceNote: "One-time purchase. Lifetime access." };

async function props(
  access: "locked" | "purchased",
  extra: Partial<AppleSettingsProps>,
): Promise<AppleSettingsProps> {
  const { props: base } = await settingsFixture(access);
  return {
    platform: "ios",
    phone: true,
    settings: base.settings,
    access: base.access,
    onGlobalChange: vi.fn(),
    onServiceChange: vi.fn(),
    onFeatureChange: vi.fn(),
    sync: { onSignIn: vi.fn() },
    help: { onGuide: vi.fn(), onSafariSetup: vi.fn(), onSupport: vi.fn(), onPrivacy: vi.fn() },
    ...extra,
  };
}
const holder = { ownership: "owned", channel: "ready", offer: OFFER } as const;
const invitation = (signedIn: boolean) => ({
  eligibleLaterVisit: true,
  signedIn,
  onLink: vi.fn(),
  onDismiss: vi.fn(),
});

describe("P-AppSync: Sign in and Not now are one 54px row", () => {
  it("the holder's Sign in and Not now sit in the sync card's split row", async () => {
    render(AppleSettings, {
      props: await props("purchased", { pro: holder, linkInvitation: invitation(false) }),
    });
    const notNow = screen.getByRole("button", { name: "Not now" });
    expect(notNow).toHaveClass("secondary", "block");
    expect(notNow.parentElement).toHaveClass("split-actions");
    expect(screen.getByRole("button", { name: "Sign in" }).parentElement).toBe(
      notNow.parentElement,
    );
  });

  it("Not now's 1px border comes out of its padding, in the strong border colour", () => {
    // Without this the outlined button is 56.4px and stretches Sign in with it (canvas 54).
    expect(appleRule(".app :global(.split-actions > .secondary.block)")).toContain(
      "border-color: var(--border-strong);",
    );
    // Every Apple outlined block button's border comes out of its padding (review F2).
    expect(rule(components(), '[data-host="apple"] .secondary.block')).toContain(
      "padding-block: calc(var(--space-4) - 1px);",
    );
  });
});

describe("P-Invite: the signed-in link offer's Link button", () => {
  it("Link and Not now share the offer's own action row", async () => {
    render(AppleSettings, {
      props: await props("purchased", {
        pro: holder,
        sync: { account: { ...ACCOUNT } },
        linkInvitation: invitation(true),
      }),
    });
    const link = screen.getByRole("button", { name: "Link" });
    expect(link).toHaveClass("primary", "inline");
    expect(link.parentElement).toHaveClass("inline-actions", "link-invite-actions");
    expect(screen.getByRole("button", { name: "Not now" }).parentElement).toBe(
      link.parentElement,
    );
  });

  it("is 44px tall at 15px with 16px before Not now (canvas: 70 × 44, card 109px)", () => {
    expect(appleRule(".link-invite-actions")).toContain("gap: var(--space-2) var(--space-4);");
    const button = appleRule(".link-invite-actions > .primary.inline");
    expect(button).toContain("min-block-size: var(--tap-target);");
    expect(button).toContain("padding: 10px 20px;");
    expect(button).toContain("font-size: calc(15px * var(--text-scale, 1));");
  });
});

describe("P-AppPro and P-Restore: the cards' status lines are 14px", () => {
  it("the Still Pro card's status line sits in the Pro slot", async () => {
    render(AppleSettings, {
      props: await props("locked", {
        pro: { ownership: "failed", channel: "ready", offer: OFFER, onRestore: vi.fn() },
      }),
    });
    expect(
      screen.getByText("We couldn’t finish checking. Nothing changed.").closest(".pro-slot"),
    ).not.toBeNull();
  });

  it("the restore card carries its own hook class", async () => {
    render(AppleSettings, {
      props: await props("locked", {
        pro: { ownership: "none", channel: "ready", offer: OFFER, onBuy: vi.fn(), onRestore: vi.fn() },
        restore: { state: "checking" },
      }),
    });
    expect(
      screen.getByText("Checking for Still Pro purchases…").closest("section.restore-card"),
    ).not.toBeNull();
  });

  it("both cards draw 14px status text with the glyph centred on the first line", () => {
    // One shared rule since b12 RD-2, so the Chrome and Firefox Settings page draws the same cards.
    expect(rule(components(), ":is(.pro-slot, .restore-card) .status-line")).toContain(
      "font-size: calc(14px * var(--text-scale, 1));",
    );
    expect(rule(components(), ":is(.pro-slot, .restore-card) .status-line .glyph")).toContain(
      "margin-block-start: 2px;",
    );
  });
});

/** The declarations of the last top-level rule for a selector: the one that wins at equal specificity. */
const lastRule = (css: string, selector: string) => {
  const all = [
    ...css.matchAll(
      new RegExp(`^${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`, "gm"),
    ),
  ];
  return all.at(-1)?.[1] ?? "";
};

describe("P-Sites: an open site's option rows", () => {
  it("each row is 46px on the app and Settings page, 40px in the popups", () => {
    expect(lastRule(components(), ".option-row")).toContain("min-block-size: 46px;");
    // The popups' rule is more specific, so it keeps 40px over the base 46px rule.
    expect(rule(components(), '.app[data-density="compact"] .option-row')).toContain(
      "min-block-size: 40px;",
    );
  });

  it("6px under the last row", () => {
    // One rule, folded with the Safari lane's edit: top 0, inline, bottom 6px.
    expect(lastRule(components(), ".service-options .list")).toMatch(
      /padding: 0 var\(--service-card-padding-inline, var\(--space-4\)\) 6px /,
    );
  });
});

describe("P-Sites: a locked row is a free row's height, 46px on the app and Settings page, 40px in the popups (ISS-0122)", () => {
  it("keeps 6px around the Still Pro chip outside the popups and 3px in them, and the name's own padding", () => {
    const css = components();
    // 32px chip + 6px above and below + the 1px divider fits inside the 46px free-row height.
    expect(lastRule(css, '.option-row[data-access="locked"] .lock-pro')).toContain("margin-block: 6px;");
    expect(
      rule(css, '.app[data-density="compact"] .option-row[data-access="locked"] .lock-pro'),
    ).toContain("margin-block: 3px;");
    // No rule left for the removed switch-plus-pill group.
    expect(css).not.toMatch(/locked-controls/);
    // The name keeps its 8px (the base row-main rule), so a wrapped chip never covers it.
    expect(rule(css, '.option-row[data-access="locked"] .row-main')).not.toContain("padding-block");
  });
});

describe("status actions: Try again is a plain 13px link", () => {
  it("no semibold weight", () => {
    const css = rule(components(), ".status-line .status-action");
    expect(css).toContain("font-size: calc(13px * var(--text-scale, 1));");
    expect(css).not.toMatch(/font-weight/);
  });
});

// #613 A (review board, 8 Dec 2026): the iPhone and Mac apps' Still Pro screen. The button and the
// headings draw only tokens, so light and dark both follow the token blocks pinned last below.
// Computed values in WebKit, light and dark, are measured in app-webview-v3-bundle.spec.ts.
describe("P-ProScreen: Get Still Pro carries the price and the term (#613 A2)", () => {
  it("the button box: full width, 54px, 9px 16px padding, a centred column 1px apart, Still Blue, the control radius", () => {
    const css = components();
    const box = rule(css, ".primary.block.pro-buy");
    for (const declaration of [
      "display: flex;",
      "flex-direction: column;",
      "align-items: center;",
      "justify-content: center;",
      "gap: 1px;",
      "min-block-size: 54px;",
      "padding: 9px var(--space-4);",
    ])
      expect(box).toContain(declaration);
    // Full width, Still Blue and the 16px control radius come from the shared primary block rules.
    expect(rule(css, ".primary.block, .secondary.block")).toContain("inline-size: 100%;");
    expect(rule(css, ".primary")).toContain("background: var(--still-blue);");
    expect(source("design/tokens/components.css")).toMatch(
      /^\.primary, \.secondary, \.danger-solid \{\n {2}border-radius: var\(--radius-control\);/m,
    );
    expect(source("design/tokens/spacing.css")).toContain("--radius-control: 16px;");
  });

  it("line 1 is 16px semibold on-blue; line 2 is 13px medium in the secondary on-blue", () => {
    const css = components();
    const title = rule(css, ".pro-buy .pro-buy-title");
    expect(title).toContain("font-size: calc(16px * var(--text-scale, 1));");
    expect(title).toContain("font-weight: 600;");
    expect(title).toContain("color: var(--on-blue);");
    const term = rule(css, ".pro-buy .pro-buy-term");
    expect(term).toContain("font-size: calc(13px * var(--text-scale, 1));");
    expect(term).toContain("font-weight: 500;");
    expect(term).toContain("color: var(--on-blue-secondary);");
  });

  it("the Still Pro screen draws the Apple button with those classes", () => {
    expect(source("PurchaseView.svelte")).toMatch(/\{:else if props\.host === "apple"\}\s*<AppleProBuyButton/);
    const button = source("AppleProBuyButton.svelte");
    expect(button).toContain('class="primary block pro-buy"');
    expect(button).toContain('<span class="pro-buy-title">Get Still Pro</span');
    expect(button).toContain('<span class="pro-buy-term" id={termId}>{term}</span>');
    expect(button).toContain("`${price} · Lifetime access`");
  });
});

describe("P-ProScreen: list headings are the site's logo, then {Site} Blocking (#613 A3)", () => {
  it("a flex row centred, 8px apart, 4px above and 6px below, 14px semibold ink", () => {
    const heading = rule(components(), ".offer-site.with-logo");
    for (const declaration of [
      "display: flex;",
      "align-items: center;",
      "gap: var(--space-2);",
      "margin: var(--space-1) 0 6px;",
      "font-size: calc(14px * var(--text-scale, 1));",
      "font-weight: 600;",
      "color: var(--ink);",
    ])
      expect(heading).toContain(declaration);
    expect(source("design/tokens/spacing.css")).toMatch(/--space-1: 4px;[\s\S]*--space-2: 8px;/);
  });

  it("the logo is 22px square and never shrinks", () => {
    const logo = rule(components(), ".offer-site.with-logo img");
    expect(logo).toContain("display: block;");
    expect(logo).toContain("flex: none;");
    expect(logo).toContain("inline-size: 22px;");
    expect(logo).toContain("block-size: 22px;");
  });

  it("the Chrome and Firefox Settings card's plain heading keeps its 12px secondary ink", () => {
    const plain = rule(components(), ".offer-site");
    expect(plain).toContain("font-size: calc(12px * var(--text-scale, 1));");
    expect(plain).toContain("color: var(--ink-secondary);");
    expect(source("ProOfferCard.svelte")).toContain("<StaticProControlList {controls} />");
  });
});

describe("P-ProScreen: the tokens it draws are defined in light and dark", () => {
  const css = source("design/tokens/colors.css");
  // Light :root, dark media block, [data-theme="light"], [data-theme="dark"], in file order.
  const blocks = css
    .split(/\n(?=:root \{|@media|\[data-theme)/)
    .filter((block) => /--on-blue-secondary:/.test(block));
  const value = (block: string, token: string) =>
    block.match(new RegExp(`\\n\\s*${token}: ([^;]+);`))?.[1];

  it.each(["--still-blue", "--on-blue", "--on-blue-secondary", "--ink"])("%s", (token) => {
    expect(blocks).toHaveLength(4);
    const [light, dark, forcedLight, forcedDark] = blocks.map((block) => value(block, token));
    expect(light).toBeTruthy();
    expect(dark).toBeTruthy();
    expect(forcedLight).toBe(light);
    expect(forcedDark).toBe(dark);
  });
});

// Issue #613 E and F (owner, 8 Dec 2026): the sync card's heading row carries the sync status, the
// Still Pro tag closes the address row, and Sign out joins the links box.
describe("P-AppSync, signed in (#613 E)", () => {
  it.each(["ios", "mac"] as const)("%s: status on the heading row, address then tag on the next row", async (platform) => {
    render(AppleSettings, {
      props: await props("purchased", {
        platform,
        pro: holder,
        sync: {
          account: { ...ACCOUNT, holdsPro: true, lastSyncedAt: Date.now(), status: { tone: "success", text: "Synced" } },
        },
      }),
    });
    const heading = screen.getByRole("heading", { name: "Settings sync" });
    expect(heading).toHaveClass("card-title");
    const headRow = heading.parentElement!;
    expect(headRow).toHaveClass("offer-head");
    expect(headRow.querySelector(".sync-head-status[role=status]")).not.toBeNull();
    expect(headRow.querySelector(".still-pro-tag")).toBeNull();
    const addressRow = headRow.nextElementSibling!;
    expect(addressRow).toHaveClass("synced", "account-line");
    expect([...addressRow.children].map((child) => child.className)).toEqual([
      "account-address",
      "access-tag boxed still-pro-tag success",
    ]);
    expect(rule(components(), ".card-stack.sync .account-line")).toContain(
      "font-size: calc(16px * var(--text-scale, 1));",
    );
  });
});

describe("Links box, signed in (#613 F)", () => {
  it.each(["ios", "mac"] as const)("%s: three rows, Sign out under Safari setup, Delete account on the right", async (platform) => {
    render(AppleSettings, {
      props: await props("locked", { platform, sync: { account: { ...ACCOUNT } } }),
    });
    const help = screen.getByRole("region", { name: "Help" });
    expect(
      [...help.children].map(
        (cell) => `${cell.getAttribute("data-help-row")}${cell.getAttribute("data-help-column")}:${cell.textContent!.trim()}`,
      ),
    ).toEqual([
      "1left:Setup guide",
      "1right:Privacy policy",
      "2left:Safari setup",
      "2right:Contact support",
      "3left:Sign out",
      "3right:Delete account",
    ]);
    // Two columns, 10px between rows, 16px between columns, 14px links, as before.
    expect(rule(components(), ".card-stack.help")).toContain("gap: 10px var(--space-4);");
    expect(rule(components(), ".card-stack.help .link")).toContain("font-size: calc(14px * var(--text-scale, 1));");
  });
});
