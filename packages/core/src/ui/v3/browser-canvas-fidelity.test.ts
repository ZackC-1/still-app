import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/svelte";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ExtensionSettings from "./ExtensionSettings.svelte";
import SiteAccessCard from "./SiteAccessCard.svelte";
import { fixture as settingsFixture } from "./ExtensionSettings.test-fixtures.js";

// The owner's screens canvas, Chrome and Firefox popup boards (fidelity check of 22 Oct 2026). jsdom
// does not lay out, so these pin the style rules that put the popup on the canvas's measurements.

const here = dirname(fileURLToPath(import.meta.url));
const source = (file: string) => readFileSync(join(here, file), "utf8");
const styleOf = (file: string) => {
  const match = /<style>([\s\S]*?)<\/style>/.exec(source(file));
  return match?.[1] ?? "";
};
const rule = (css: string, selector: string) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";
};

describe("Chrome and Firefox popup, canvas measurements", () => {
  it("draws the signed-in popup's plain Sign out at 14px (Chrome-Popup-SignedIn)", () => {
    const body = rule(styleOf("../App.svelte"), ".v3-popup-host .account .link.plain");
    expect(body).toMatch(/font-size:\s*calc\(14px \* var\(--text-scale, 1\)\)/);
    expect(body).toMatch(/line-height:\s*normal/);
  });

  it("spaces the sync and rating invitation card as drawn (Chrome-Popup-Invite, -Rating)", () => {
    const css = styleOf("PopupInvitation.svelte");
    expect(rule(css, "section.card-stack")).toMatch(/gap:\s*10px/);
    expect(rule(css, ".sync-row-sub")).toMatch(/line-height:\s*1\.4/);
    expect(rule(css, ".inline-actions")).toMatch(/column-gap:\s*var\(--space-4\)/);
    expect(rule(css, ".inline-actions > .primary.inline")).toMatch(/padding-inline:\s*14px/);
    const notNow = rule(css, ".inline-actions > .link");
    expect(notNow).toMatch(/font-size:\s*calc\(14px \* var\(--text-scale, 1\)\)/);
    expect(notNow).toMatch(/line-height:\s*normal/);
  });
});

describe("Help card and site expanders, canvas measurements (owner rulings B1 and B3, 22 Oct)", () => {
  const css = source("design/tokens/components.css");
  const line = (selector: string) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^${escaped} \\{([^}]*)\\}`, "m").exec(css)?.[1] ?? "";
  };

  it("draws the Help card at the canvas rhythm: 12px above and below, 10px between rows", () => {
    expect(line(".card-stack.help")).toContain("gap: 10px var(--space-4);");
    expect(line(".card-stack.help")).toContain("padding: var(--space-3) var(--space-4);");
  });

  it("keeps each Help link link-sized, with a hit area drawn by an invisible ::before", () => {
    expect(line(".card-stack.help .link")).not.toContain("min-block-size");
    expect(line(".card-stack.help .link")).toContain("position: relative;");
    const hit = line(":is(.card-stack.help .link, .option-row .lock-pro)::before");
    expect(hit).toContain('content: "";');
    expect(hit).toContain("position: absolute;");
    // Toward a 44px target, but never past half the 10px row gap: no link covers its neighbour.
    expect(hit).toContain("inset-block: max(calc(-1 * var(--hit-reach, 22px)), min(0px, calc((var(--tap-target) - 100%) / -2)));");
    expect(line(".card-stack.help")).toContain("--hit-reach: 5px;");
  });

  it("holds only links, 14px each, with no support address under Contact support (#613 F)", async () => {
    expect(line(".card-stack.help .link")).toContain("font-size: calc(14px * var(--text-scale, 1));");
    expect(css).not.toMatch(/\.help-contact/);
    const { props } = await settingsFixture("locked");
    props.sync = {
      account: { address: "person@still.test", confirmed: true, identity: "a", revision: 1, onSignOut: vi.fn(), onDeleteAccount: vi.fn() },
    };
    const view = render(ExtensionSettings, { props });
    const help = screen.getByRole("region", { name: "Help" });
    expect([...help.children].map((cell) => `${cell.tagName}.${cell.className}`)).toEqual(
      Array(5).fill("BUTTON.link"),
    );
    view.unmount();
  });

  it("draws every site expander's chevron at 14px", () => {
    const chevron = line(".service-row .chevron");
    expect(chevron).toContain("inline-size: 14px;");
    expect(chevron).toContain("block-size: 14px;");
  });
});

describe("#613 E and G (owner, 8 Dec): the signed-in Settings sync card and popup sync box", () => {
  const css = source("design/tokens/components.css");
  const line = (selector: string) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^${escaped} \\{([^}]*)\\}`, "m").exec(css)?.[1] ?? "";
  };

  it("heading row: flex, wrap, baseline, space-between, 4px 12px; the heading 15px semibold", () => {
    const head = line(".offer-head");
    for (const declaration of [
      "display: flex;",
      "flex-wrap: wrap;",
      "align-items: baseline;",
      "justify-content: space-between;",
      "gap: var(--space-1) var(--space-3);",
    ])
      expect(head).toContain(declaration);
    for (const title of [".card-title", ".sync-row-title"]) {
      expect(line(title)).toContain("font-size: calc(15px * var(--text-scale, 1));");
      expect(line(title)).toContain("font-weight: 600;");
    }
  });

  it("status on the heading row: 13px, inline-flex, centred, 6px; success ink with a success-green check", () => {
    const status = line(".sync-head-status");
    for (const declaration of [
      "display: inline-flex;",
      "align-items: center;",
      "gap: 6px;",
      "font-size: calc(13px * var(--text-scale, 1));",
      "color: var(--ink);",
    ])
      expect(status).toContain(declaration);
    expect(line(".sync-head-status > .glyph")).toContain("color: var(--status-success);");
    // The time after "Synced ·" is SyncSummary's muted span: the secondary ink.
    expect(line(".muted")).toContain("color: var(--ink-secondary);");
  });

  it("in progress: the spinner and the words are all the secondary ink, and the spinner turns", () => {
    expect(line('.sync-head-status[data-tone="pending"], .sync-head-status[data-tone="pending"] > .glyph')).toContain(
      "color: var(--ink-secondary);",
    );
    expect(line('.sync-head-status[data-tone="pending"] > .glyph')).toContain("animation: still-spin 900ms linear infinite;");
    expect(css).toMatch(/prefers-reduced-motion[\s\S]*\.sync-head-status\[data-tone="pending"\] > \.glyph \{ animation: none; \}/);
  });

  it("the card's address row: 16px, weight 500, the ink, wrapping anywhere, the tag pushed right", () => {
    expect(line(".card-stack.sync .account-line")).toContain("font-size: calc(16px * var(--text-scale, 1));");
    expect(line(".synced")).toContain("font-weight: 500;");
    expect(line(".synced")).toContain("color: var(--ink);");
    expect(line(".account-line")).toContain("gap: var(--space-1) var(--space-2);");
    expect(line(".account-line")).toContain("align-items: center;");
    expect(line(".account-line")).toContain("flex-wrap: wrap;");
    expect(line(".account-line > .account-address")).toContain("overflow-wrap: anywhere;");
    expect(line(".account-line > .still-pro-tag")).toContain("margin-inline-start: auto;");
  });

  it("the card keeps 12px 16px padding and a 12px gap", () => {
    expect(line(".card-stack")).toContain("gap: var(--sync-gap, var(--space-3));");
    expect(line(".card-stack")).toContain("padding: var(--sync-padding, var(--space-4));");
    expect(line(".card-stack.sync")).toContain("padding-block: var(--space-3);");
  });

  it("the popup's address row: 2px above, 14px, weight 500, the ink (was 13px secondary)", () => {
    const row = line(".sync-row-account");
    for (const declaration of [
      "margin: 2px 0 0;",
      "font-size: calc(14px * var(--text-scale, 1));",
      "font-weight: 500;",
      "color: var(--ink);",
    ])
      expect(row).toContain(declaration);
    // Both popups draw the row through the one shared sync box (#629).
    expect(source("PopupSyncBox.svelte")).toMatch(/<p class="sync-row-account account-line">/);
    for (const file of ["DesktopPopup.svelte", "MobilePopup.svelte"])
      expect(source(file)).toContain("<PopupSyncBox ");
  });

  it("every colour is a token defined for light and for dark", () => {
    const colors = source("design/tokens/colors.css");
    const light = colors.slice(0, colors.indexOf("@media (prefers-color-scheme: dark)"));
    const dark = colors.slice(colors.indexOf("@media (prefers-color-scheme: dark)"));
    for (const token of ["--ink", "--ink-secondary", "--success"]) {
      expect(light).toMatch(new RegExp(`${token}: #[0-9a-f]{6};`));
      expect(dark).toMatch(new RegExp(`${token}: #[0-9a-f]{6};`));
    }
    expect(colors).toContain("--status-success: var(--success);");
  });
});

/** A top-level rule's declarations from the shared stylesheet, components.css. */
const componentsRule = (selector: string) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return (
    new RegExp(`^${escaped} \\{([^}]*)\\}`, "m").exec(source("design/tokens/components.css"))?.[1] ?? ""
  );
};

describe("Chrome and Firefox Settings page, Still Pro and restore status lines (canvas P-AppPro, P-Restore; b12 RD-2)", () => {
  afterEach(cleanup);
  const OFFER = { price: "$9.99", priceNote: "One-time purchase. Lifetime access." };

  it("puts the Settings page's Still Pro card in the shared .pro-slot hook, as the Apple app does", async () => {
    const { props } = await settingsFixture("locked");
    const view = render(ExtensionSettings, {
      props: { ...props, pro: { ownership: "failed", channel: "ready", offer: OFFER, onRestore: vi.fn() } },
    });
    const lines = [...view.container.querySelectorAll(".status-line")];
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.some((node) => node.closest(".pro-slot"))).toBe(true);
  });

  it("puts the restore card's status line under section.restore-card", async () => {
    const { props } = await settingsFixture("locked");
    render(ExtensionSettings, { props: { ...props, onRestore: vi.fn(), restore: { state: "checking" } } });
    expect(
      screen.getByText("Checking for Still Pro purchases…").closest("section.restore-card .status-line"),
    ).not.toBeNull();
  });

  it("draws both cards' status lines at 14px with the glyph 2px down, in the shared stylesheet for every host", () => {
    const text = componentsRule(":is(.pro-slot, .restore-card) .status-line");
    expect(text).toContain("font-size: calc(14px * var(--text-scale, 1));");
    expect(componentsRule(":is(.pro-slot, .restore-card) .status-line .glyph")).toContain("margin-block-start: 2px;");
    // Every other status line stays 13px (the popups, sync card and site-access card).
    expect(componentsRule(".status-line")).toContain("font-size: calc(13px * var(--text-scale, 1));");
    // One rule for both hosts: the Apple app no longer carries its own copy.
    expect(source("AppleSettings.svelte")).not.toMatch(/restore-card \.status-line/);
  });
});

describe("Website-access card, heading to explanation (canvas P-SiteAccess; b12 RD-3)", () => {
  afterEach(cleanup);

  it("puts 4px between the heading and the explanation; other status lines keep 2px", () => {
    expect(componentsRule("[data-site-access] .status-line .status-body")).toContain("gap: 4px;");
    expect(componentsRule(".status-line .status-body")).toContain("gap: 2px;");
  });

  it("keeps the empty live region from adding a second gap, so Allow stays in its canvas place", async () => {
    expect(componentsRule('[data-site-access] .status-body > [role="status"][data-empty]')).toContain(
      "margin-block-start: -4px;",
    );
    const view = render(SiteAccessCard, {
      props: { state: "needed", browser: "Chrome", onAllow: vi.fn() },
    });
    // Still in the page, so a later change is announced, but marked empty while it has no words.
    const live = screen.getByRole("status");
    expect(live.textContent).toBe("");
    expect(live.matches('[data-site-access] .status-body > [role="status"][data-empty]')).toBe(true);
    // Once it has words it takes its normal gap again.
    await view.rerender({ state: "pending", browser: "Chrome", onAllow: vi.fn() });
    expect(screen.getByRole("status").textContent).not.toBe("");
    expect(screen.getByRole("status")).not.toHaveAttribute("data-empty");
  });
});
