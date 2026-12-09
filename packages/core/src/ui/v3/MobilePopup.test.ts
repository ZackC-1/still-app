import { describe, it, expect, vi } from "vitest";
// Pinned to the dormant configuration (paid tier compiled off). The 3.x release ships the paid tier on;
// these cases keep the free-only fallback covered, and the *.paid-on suites cover the shipped value.
vi.mock("@still/shared-types", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@still/shared-types")>()),
  PAID_TIER_ENABLED: false,
}));
import "@testing-library/jest-dom/vitest";
import { render, screen, fireEvent, within } from "@testing-library/svelte";
import {
  DEFAULT_SETTINGS,
  FEATURE_REGISTRY,
  type AccessState,
  type FeatureId,
  type ServiceId,
} from "@still/shared-types";
import {
  AtomicSettingsWriter,
  requireModernSettings,
} from "../../storage/atomic-settings.js";
import { InMemoryStorageAdapter } from "../../storage/adapter.js";
import { SettingsCache } from "../../storage/cache.js";
import {
  ACCESS_BENEFITS,
  initialAccessSnapshot,
} from "../../entitlement/access-policy.js";
import MobilePopup from "./MobilePopup.svelte";
import DesktopPopup from "./DesktopPopup.svelte";
import type { MobilePopupProps } from "./mobile-presentation.js";

async function fixture(state: AccessState = "purchased") {
  const storage = new InMemoryStorageAdapter(DEFAULT_SETTINGS);
  const writer = new AtomicSettingsWriter(storage);
  await writer.initialize("never-linked");
  const cache = new SettingsCache({
    get: storage.get.bind(storage),
    set: storage.set.bind(storage),
    subscribe: storage.subscribe.bind(storage),
    commitIntent: writer.commit.bind(writer),
  });
  await cache.hydrate();
  const access = initialAccessSnapshot({
    paidMode: false,
    supported: new Set(ACCESS_BENEFITS),
  });
  const states = { ...access.states };
  for (const row of FEATURE_REGISTRY)
    if (row.tier === "pro") states[row.id] = state;
  let pending: Promise<unknown> = Promise.resolve();
  const props: MobilePopupProps = {
    settings: requireModernSettings(cache.currentRecord()),
    access: { ...access, states },
    host: "safari",
    privacyUrl: "https://still.test/privacy",
    onGlobalChange: vi.fn((next: boolean) => {
      pending = cache.setGlobalOn(next);
    }),
    onServiceChange: vi.fn((id: ServiceId, next: boolean) => {
      pending = cache.setService(id, next);
    }),
    onFeatureChange: vi.fn((id: FeatureId, next: boolean) => {
      pending = cache.setFeature(id, next);
    }),
    onSettings: vi.fn(),
    onSignIn: vi.fn(),
  };
  return { storage, cache, props, settled: () => pending };
}

describe("phone surfaces hide Still Pro switches that cannot act in a phone layout", () => {
  it("keeps the Safari offer mounted through settings sync and honors current access and offer readiness", async () => {
    const { props, storage } = await fixture("locked");
    props.onSeePro = vi.fn();
    props.account = { status: { tone: "success", text: "Synced with your account." } };
    const view = render(MobilePopup, { props });
    const card = screen.getByRole("region", { name: "Still Pro" });
    const saved = await storage.get();
    props.account = { status: { tone: "pending", text: "Syncing" } };
    await view.rerender(props);
    expect(screen.getByRole("region", { name: "Still Pro" })).toBe(card);
    expect(within(card).getByRole("button", { name: "Get Still Pro" })).toHaveAccessibleDescription("Opens the Still app");

    props.proOfferReady = false;
    await view.rerender(props);
    expect(screen.queryByRole("region", { name: "Still Pro" })).toBeNull();
    props.proOfferReady = true;
    props.access = (await fixture("purchased")).props.access;
    await view.rerender(props);
    expect(screen.queryByRole("region", { name: "Still Pro" })).toBeNull();
    expect(props.onSeePro).not.toHaveBeenCalled();
    expect(await storage.get()).toEqual(saved);
  });

  const SECTIONS = {
    "YouTube Blocker": { hidden: ["End-of-video suggestions", "Live chat"], shown: ["Related videos", "Autoplay prevention", "Comments"] },
    "Facebook Blocker": { hidden: ["Desktop sidebar ads"], shown: ["Stories", "Video tab"] },
  } as const;
  /** Opens each service section in turn (one is open at a time) and reports its drawn rows. */
  const rowsIn = async (section: keyof typeof SECTIONS) => {
    const button = screen.getByRole("button", { name: section });
    if (button.getAttribute("aria-expanded") !== "true") await fireEvent.click(button);
    return (name: string) => screen.queryByText(name) !== null;
  };

  it.each(["safari", "firefox"] as const)(
    "%s phone popup, paid on and purchased: no end screen, live chat or sidebar ads row; saved choices kept",
    async (host) => {
      const { props, storage } = await fixture("purchased");
      props.host = host;
      const saved = await storage.get();
      const view = render(MobilePopup, { props });
      for (const [section, { hidden, shown }] of Object.entries(SECTIONS)) {
        const drawn = await rowsIn(section as keyof typeof SECTIONS);
        for (const name of shown) expect(drawn(name), `${section}: ${name}`).toBe(true);
        for (const name of hidden) expect(drawn(name), `${section}: ${name}`).toBe(false);
      }
      // Free rows never disappear; hiding a row never writes or changes its saved choice.
      expect(screen.getAllByRole("switch", { name: "Reels" }).length).toBeGreaterThan(0);
      expect(await storage.get()).toEqual(saved);
      expect(props.onFeatureChange).not.toHaveBeenCalled();
      view.unmount();
    },
  );

  it("the desktop popup still renders every extra, including the desktop-layout ones", async () => {
    const { props } = await fixture("purchased");
    const { host: _host, ...rest } = props;
    const view = render(DesktopPopup, { props: { ...rest, browser: "Chrome" } });
    for (const [section, { hidden, shown }] of Object.entries(SECTIONS)) {
      const drawn = await rowsIn(section as keyof typeof SECTIONS);
      for (const name of [...hidden, ...shown]) expect(drawn(name), `${section}: ${name}`).toBe(true);
    }
    view.unmount();
  });
});

describe("controlled D02 mobile presentation", () => {
  it("holds already rendered controls while the committed authority is unavailable, keeping saved choices", async () => {
    const { props, storage } = await fixture();
    const saved = await storage.get();
    const view = render(MobilePopup, { props });
    await fireEvent.click(
      screen.getByRole("button", { name: "YouTube Blocker" }),
    );
    const global = screen.getByRole("switch", { name: "Still" });
    const service = screen.getByRole("switch", { name: "Still on YouTube" });
    const shorts = screen.getByRole("switch", { name: "Shorts" });
    const delivered = [global, service, shorts].map(
      (element) => () =>
        element.dispatchEvent(new MouseEvent("click", { bubbles: true })),
    );
    props.commandsDisabled = true;
    await view.rerender(props);
    for (const element of [global, service, shorts]) {
      expect(element).toHaveAttribute("aria-disabled", "true");
      expect(element).toHaveAttribute("aria-checked", "true");
    }
    for (const click of delivered) click();
    expect(props.onGlobalChange).not.toHaveBeenCalled();
    expect(props.onServiceChange).not.toHaveBeenCalled();
    expect(props.onFeatureChange).not.toHaveBeenCalled();
    expect(await storage.get()).toEqual(saved);
    // Expanders and Settings stay usable.
    await fireEvent.click(
      screen.getByRole("button", { name: "Instagram Blocker" }),
    );
    expect(
      screen.getByRole("button", { name: "Instagram Blocker" }),
    ).toHaveAttribute("aria-expanded", "true");
    await fireEvent.click(
      screen.getByRole("button", { name: "Still settings" }),
    );
    expect(props.onSettings).toHaveBeenCalledOnce();
    props.commandsDisabled = false;
    await view.rerender(props);
    await fireEvent.click(service);
    expect(props.onServiceChange).toHaveBeenCalledWith("youtube", false);
  });

  it("renders a host-supplied action slot inside the sync card", async () => {
    const { createRawSnippet } = await import("svelte");
    const retry = vi.fn();
    const accountActions = createRawSnippet(() => ({
      render: () => '<button type="button">Try again</button>',
      setup: (node) => {
        node.addEventListener("click", retry);
        return () => node.removeEventListener("click", retry);
      },
    }));
    const { props } = await fixture();
    render(MobilePopup, { props: { ...props, accountActions } });
    const button = screen.getByRole("button", { name: "Try again" });
    expect(button.closest("section")).toHaveTextContent("Settings sync");
    await fireEvent.click(button);
    expect(retry).toHaveBeenCalledOnce();
  });

  it("describes optional free sync on supported surfaces", async () => {
    const { props } = await fixture();
    const view = render(MobilePopup, { props });
    expect(
      screen.getByText(
        "Sync settings across devices and browsers. Free.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/every device and browser/)).toBeNull();
    view.unmount();
  });

  it("keeps the desktop's optional sync claim within the same supported surfaces", async () => {
    const { props } = await fixture();
    const view = render(DesktopPopup, {
      props: { ...props, browser: "Chrome" },
    });
    expect(
      screen.getByText(
        "Sync settings across devices and browsers. Free.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/every device and browser/)).toBeNull();
    view.unmount();
  });

  it("commits free and optional choices through the actual writer, retaining choices while site/global Off", async () => {
    const { props, storage, cache, settled } = await fixture();
    const view = render(MobilePopup, { props });
    const refresh = async () => {
      await settled();
      props.settings = requireModernSettings(cache.currentRecord());
      await view.rerender(props);
    };
    await fireEvent.click(
      screen.getByRole("button", { name: "YouTube Blocker" }),
    );
    const shorts = screen.getByRole("switch", { name: "Shorts" });
    await fireEvent.click(shorts);
    expect(shorts).toHaveAttribute("aria-checked", "true");
    await refresh();
    expect(shorts).toHaveAttribute("aria-checked", "false");
    const comments = screen.getByRole("switch", { name: "Comments" });
    await fireEvent.click(comments);
    expect(comments).toHaveAttribute("aria-checked", "false");
    await refresh();
    expect(comments).toHaveAttribute("aria-checked", "true");
    const saved = { ...requireModernSettings((await storage.get())!).sites };
    await fireEvent.click(
      screen.getByRole("switch", { name: "Still on YouTube" }),
    );
    await refresh();
    const siteOff = await storage.get();
    await fireEvent.click(comments);
    await settled();
    expect(await storage.get()).toEqual(siteOff);
    expect(comments).toHaveAttribute("aria-disabled", "true");
    expect(requireModernSettings((await storage.get())!).sites).toEqual(saved);
    await fireEvent.click(screen.getByRole("switch", { name: "Still" }));
    await refresh();
    expect(screen.getByText("Still is off")).toBeTruthy();
    expect(comments).toHaveAttribute("aria-checked", "true");
    const before = await storage.get();
    await fireEvent.click(comments);
    await fireEvent.click(
      screen.getByRole("switch", { name: "Still on Instagram" }),
    );
    await settled();
    expect(await storage.get()).toEqual(before);
    expect(props.onFeatureChange).toHaveBeenCalledTimes(2);
    expect(props.onServiceChange).toHaveBeenCalledExactlyOnceWith(
      "youtube",
      false,
    );
    expect(requireModernSettings(before!).sites).toEqual(saved);
    view.unmount();
  });

  it("preserves saved choices across access changes and permits free controls while optional access is held", async () => {
    const { props, storage, cache, settled } = await fixture();
    await cache.setFeature("youtube.comments", true);
    props.settings = requireModernSettings(cache.currentRecord());
    props.onSeePro = vi.fn();
    const saved = await storage.get();
    const view = render(MobilePopup, { props });
    await fireEvent.click(
      screen.getByRole("button", { name: "YouTube Blocker" }),
    );
    for (const state of [
      "checking",
      "verification_required",
      "unsupported",
      "locked",
      "protected",
      "purchased",
    ] as const) {
      props.access = {
        ...props.access,
        states: { ...props.access.states, "youtube.comments": state },
      };
      await view.rerender(props);
      const row = screen
        .getByText("Comments")
        .closest(".option-row") as HTMLElement;
      if (state === "checking" || state === "verification_required") {
        const input = within(row).getByRole("switch", { name: "Comments" });
        expect(input).toHaveAttribute("aria-checked", "true");
        expect(input).toHaveAttribute("aria-disabled", "true");
        input.focus();
        expect(input).toHaveFocus();
        await fireEvent.click(input);
        expect(
          screen.queryByRole("button", { name: "Get Still Pro" }),
        ).toBeNull();
      } else if (state === "unsupported") {
        expect(within(row).queryByRole("switch")).toBeNull();
        expect(
          within(row).getByText(
            "Not available in Safari. Your choice is saved.",
          ),
        ).toBeTruthy();
      } else if (state === "locked") {
        await fireEvent.click(
          within(row).getByRole("button", {
            name: /^.+\. Included in Still Pro\./,
            description: "Comments",
          }),
        );
      } else {
        expect(
          within(row).getByRole("switch", { name: "Comments" }),
        ).toHaveAttribute("aria-checked", "true");
      }
      await settled();
      expect(await storage.get()).toEqual(saved);
      expect(props.onFeatureChange).not.toHaveBeenCalled();
    }
    props.access = {
      ...props.access,
      states: {
        ...props.access.states,
        "youtube.comments": "verification_required",
      },
    };
    await view.rerender(props);
    await fireEvent.click(screen.getByRole("switch", { name: "Shorts" }));
    await settled();
    expect(
      requireModernSettings((await storage.get())!).sites["youtube.shorts"],
    ).toBe(false);
    expect(
      requireModernSettings((await storage.get())!).sites["youtube.comments"],
    ).toBe(true);
    expect(props.onSeePro).not.toHaveBeenCalled();
    view.unmount();
  });

  it("uses packaged real capability states without making optional rows usable, while free TikTok remains controlled", async () => {
    const { props, storage, settled } = await fixture();
    props.access = initialAccessSnapshot();
    // Every purchase and app hand-off port is supplied; decision 24 must still offer none of them.
    props.onSeePro = vi.fn();
    const view = render(MobilePopup, { props });
    await fireEvent.click(
      screen.getByRole("button", { name: "YouTube Blocker" }),
    );
    expect(screen.queryByRole("switch", { name: "Comments" })).toBeNull();
    // Owner decision 24: the 9 phone-layout Pro rows show the existing locked design, inert.
    expect(screen.queryByText(/Not available/)).toBeNull();
    // Decision 40: each lock is named exactly "Still Pro" (every mobile row stays mounted).
    const locks = screen.getAllByRole("button", {
      name: /^.+\. Included in Still Pro\./,
    });
    expect(locks).toHaveLength(9);
    for (const lock of locks) {
      expect(lock).toHaveAttribute("aria-disabled", "true");
      expect(lock.closest(".option-row")).toHaveAttribute(
        "data-access",
        "locked",
      );
      await fireEvent.click(lock);
    }
    expect(props.onSeePro).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /See Still Pro/ })).toBeNull();
    expect(screen.queryByText("Get Still Pro")).toBeNull();
    expect(screen.queryByText("Desktop sidebar ads")).toBeNull();
    await fireEvent.click(
      screen.getByRole("switch", { name: "TikTok website" }),
    );
    await settled();
    expect(requireModernSettings((await storage.get())!).services.tiktok).toBe(
      false,
    );
    expect(props.onServiceChange).toHaveBeenCalledExactlyOnceWith(
      "tiktok",
      false,
    );
    view.unmount();
  });

  it("restores only one locally remembered section without writing settings, and omits desktop-only ads", async () => {
    const { props, storage } = await fixture();
    let remembered: ServiceId | null = "youtube";
    const write = vi.fn((service: ServiceId | null) => {
      remembered = service;
    });
    props.sectionMemory = { read: () => remembered, write };
    const before = await storage.get();
    const view = render(MobilePopup, { props });
    expect(
      screen.getByRole("button", { name: "YouTube Blocker" }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(write).not.toHaveBeenCalled();
    await fireEvent.click(
      screen.getByRole("button", { name: "Facebook Blocker" }),
    );
    expect(
      screen.getByRole("button", { name: "YouTube Blocker" }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(document.querySelectorAll(".service-options.open")).toHaveLength(1);
    expect(screen.queryByText("Desktop sidebar ads")).toBeNull();
    view.unmount();
    const next = render(MobilePopup, { props });
    expect(
      screen.getByRole("button", { name: "Facebook Blocker" }),
    ).toHaveAttribute("aria-expanded", "true");
    await fireEvent.click(
      screen.getByRole("button", { name: "Facebook Blocker" }),
    );
    expect(write.mock.calls).toEqual([["facebook"], [null]]);
    expect(await storage.get()).toEqual(before);
    expect(props.onFeatureChange).not.toHaveBeenCalled();
    next.unmount();
  });

  it("routes Safari app actions only with eligible controlled ports and never offers price or Buy", async () => {
    const { props } = await fixture("locked");
    const seePro = vi.fn();
    props.onSeePro = seePro;
    props.appHandoff = true;
    const view = render(MobilePopup, { props });
    const get = screen.getByRole("button", { name: "Get Still Pro" });
    expect(get).toHaveAccessibleDescription("Opens the Still app");
    await fireEvent.click(get);
    await fireEvent.click(
      screen.getByRole("button", { name: "YouTube Blocker" }),
    );
    await fireEvent.click(
      screen.getByRole("button", {
        name: "Comments. Included in Still Pro. Open the Still app",
      }),
    );
    // Safari's lock keeps its reference action: the Still app is where Still Pro is offered.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(props.onSeePro).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).not.toMatch(/\$|\bBuy\b/);
    props.onSeePro = undefined;
    await view.rerender(props);
    // No destination: no card, and the lock offers nothing.
    expect(screen.queryByRole("button", { name: "Get Still Pro" })).toBeNull();
    const heldLock = screen.getByRole("button", {
      name: /^.+\. Included in Still Pro\./,
      description: "Comments",
    });
    expect(heldLock).toHaveAttribute("aria-disabled", "true");
    await fireEvent.click(heldLock);
    expect(seePro).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it("Firefox for Android: Get Still Pro and the locks open Settings, never a payment, only while access is known locked", async () => {
    const { props } = await fixture("locked");
    props.host = "firefox";
    props.onSeePro = vi.fn();
    const view = render(MobilePopup, { props });
    await fireEvent.click(
      screen.getByRole("button", { name: "YouTube Blocker" }),
    );
    const lock = screen.getByRole("button", {
      name: "Comments. Included in Still Pro. See Still Pro",
    });
    await fireEvent.click(lock);
    expect(props.onSeePro).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
    // Navigation, not payment: the card needs no verified purchase channel.
    const get = screen.getByRole("button", { name: "Get Still Pro" });
    expect(get).not.toHaveAccessibleDescription();
    expect(screen.queryByText("Opens the Still app")).toBeNull();
    await fireEvent.click(get);
    expect(props.onSeePro).toHaveBeenCalledTimes(2);
    const related = () =>
      screen.getByRole("button", {
        name: /^.+\. Included in Still Pro\./,
        description: "Related videos",
      });
    // A re-check after a conclusive "locked" keeps the offer (ISS-0032): still navigation only.
    let opened = 2;
    for (const state of ["checking", "verification_required"] as const) {
      props.access = {
        ...props.access,
        states: { ...props.access.states, "youtube.comments": state },
      };
      await view.rerender(props);
      expect(screen.getByRole("button", { name: "Get Still Pro" })).toBeTruthy();
      await fireEvent.click(related());
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(props.onSeePro).toHaveBeenCalledTimes(++opened);
    }
    // Verified ownership withdraws it.
    props.access = {
      ...props.access,
      states: { ...props.access.states, "youtube.comments": "purchased" },
    };
    await view.rerender(props);
    expect(screen.queryByText("Get Still Pro")).toBeNull();
    await fireEvent.click(related());
    expect(props.onSeePro).toHaveBeenCalledTimes(opened);
    view.unmount();
  });

  it.each(["safari", "firefox"] as const)(
    "uses supplied %s setup/account/action ports without pretending setup or sync succeeded",
    async (host) => {
      const { props, storage } = await fixture("locked");
      props.host = host;
      const onAction = vi.fn();
      const retry = vi.fn();
      props.setup = { onAction };
      props.account = {
        address: "test@still.test",
        status: {
          tone: "failed",
          text: "Sync didn’t finish. Settings are saved on this device.",
          retry,
        },
      };
      const before = await storage.get();
      const view = render(MobilePopup, { props });
      await fireEvent.click(
        screen.getByRole("button", {
          name: host === "safari" ? "Show me how" : "Allow",
        }),
      );
      expect(onAction).toHaveBeenCalledOnce();
      if (host === "safari") {
        // Owner's canvas review, 21 Oct 2026; the first step names the address-bar button the owner
        // found on his iPhone (iOS 27, Safari) on 21 Oct 2026.
        expect(screen.getByText("Still can’t block distractions yet")).toBeTruthy();
        expect(
          screen.getByText(
            "In Safari, tap the button at the left of the address bar, choose “Still”, then “Always Allow on Every Website”.",
          ),
        ).toBeTruthy();
      }
      expect(screen.queryByText(/setup complete/i)).toBeNull();
      await fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(retry).toHaveBeenCalledOnce();
      expect(
        screen.getByText(
          "Sync didn’t finish. Settings are saved on this device.",
        ),
      ).toBeTruthy();
      await fireEvent.click(
        screen.getByRole("button", {
          // P3-23: the same name on every host; the visible label says it all.
          name: "Still settings",
        }),
      );
      expect(props.onSettings).toHaveBeenCalledOnce();
      expect(
        screen.getByRole("link", { name: "Privacy policy" }),
      ).toHaveAttribute("href", props.privacyUrl);
      expect(await storage.get()).toEqual(before);
      view.unmount();
    },
  );
});

function invitationSpecimen(
  kind: "rating" | "sync" | "link" = "rating",
  surface = "chrome",
): import("./invitation-presentation.js").PopupInvitationPresentation {
  const identity = {
    installation: "specimen-install",
    opening: "specimen-opening",
    surface,
  };
  return {
    kind,
    identity,
    verified: true,
    fresh: true,
    status: "ready",
    ordinaryOpening: true,
    rating: {
      allowance: { verified: true, fresh: true, global: true, surface: true },
      eligibility: {
        verified: true,
        ageDays: 7,
        distinctUseDays: 3,
        laterOpening: true,
      },
      display: {
        verified: true,
        fresh: true,
        status: "admitted",
        receiptId: "specimen-admission",
        identity: { ...identity },
      },
    },
    accept: {
      verified: true,
      status: "ready",
      identity: { ...identity },
      request: vi.fn(),
    },
    dismiss: {
      verified: true,
      status: "ready",
      identity: { ...identity },
      request: vi.fn(),
    },
  };
}

describe("optional D28 mobile invitation", () => {
  it("never draws a browser rating in Safari and keeps optional free sync available", async () => {
    const { props, storage } = await fixture();
    const saved = await storage.get();
    props.invitation = invitationSpecimen("rating", "safari");
    props.channelReady = true;
    const view = render(MobilePopup, { props });
    expect(screen.queryByRole("region", { name: "Enjoying Still?" })).toBeNull();
    props.invitation = invitationSpecimen("sync", "safari");
    await view.rerender(props);
    const card = screen.getByRole("region", {
      name: "Settings sync",
    });
    await fireEvent.click(
      within(card).getByRole("button", { name: "Sign in" }),
    );
    expect(props.invitation.accept!.request).toHaveBeenCalledOnce();
    expect(screen.queryByText("Get Still Pro")).toBeNull();
    expect(await storage.get()).toEqual(saved);
  });

  it("requires the illustrative Firefox channel, current surface and setup/error-free opening", async () => {
    const { props } = await fixture();
    props.host = "firefox";
    props.invitation = invitationSpecimen("rating", "firefox-android");
    const view = render(MobilePopup, { props });
    expect(screen.queryByRole("region", { name: "Enjoying Still?" })).toBeNull();
    props.channelReady = true;
    await view.rerender(props);
    expect(screen.getByRole("region", { name: "Enjoying Still?" })).toBeTruthy();
    props.setup = {};
    await view.rerender(props);
    expect(screen.queryByRole("region", { name: "Enjoying Still?" })).toBeNull();
    props.setup = undefined;
    props.account = {
      address: "specimen@still.test",
      status: { tone: "failed", text: "Current sync failed" },
    };
    await view.rerender(props);
    expect(screen.queryByRole("region", { name: "Enjoying Still?" })).toBeNull();
    props.account = undefined;
    props.invitation = invitationSpecimen();
    await view.rerender(props);
    expect(screen.queryByRole("region", { name: "Enjoying Still?" })).toBeNull();
  });

  it("preserves saved settings and one open site while a higher-priority link invitation replaces rating", async () => {
    const { props, storage, settled } = await fixture();
    props.host = "firefox";
    props.channelReady = true;
    props.invitation = invitationSpecimen("rating", "firefox-android");
    const view = render(MobilePopup, { props });
    const saved = await storage.get();
    await fireEvent.click(
      screen.getByRole("button", { name: "YouTube Blocker" }),
    );
    await fireEvent.click(
      screen.getByRole("button", { name: "Instagram Blocker" }),
    );
    props.invitation = invitationSpecimen("link", "firefox-android");
    await view.rerender(props);
    expect(screen.queryByRole("region", { name: "Enjoying Still?" })).toBeNull();
    expect(document.querySelectorAll(".service-options.open")).toHaveLength(1);
    await fireEvent.click(screen.getByRole("button", { name: "Link" }));
    expect(props.invitation.accept!.request).toHaveBeenCalledOnce();
    await settled();
    expect(await storage.get()).toEqual(saved);
    expect(props.onFeatureChange).not.toHaveBeenCalled();
  });
});

describe("issued invitation across actual host sync suppression", () => {
  it.each(["accept", "dismiss"] as const)(
    "retains the %s claim through pending sync and identical restoration",
    async (first) => {
      const { props, storage } = await fixture();
      props.host = "firefox";
      props.channelReady = true;
      const p = invitationSpecimen("rating", "firefox-android");
      props.invitation = p;
      const saved = await storage.get();
      const view = render(MobilePopup, { props });
      const name = (choice: "accept" | "dismiss") =>
        choice === "accept" ? "Rate Still" : "Not now";
      const opposite = first === "accept" ? "dismiss" : "accept";
      await fireEvent.click(screen.getByRole("button", { name: name(first) }));
      expect(p[first]!.request).toHaveBeenCalledOnce();
      props.account = {
        address: "specimen@still.test",
        status: { tone: "pending", text: "Current sync pending" },
      };
      await view.rerender(props);
      expect(screen.queryByRole("region", { name: "Enjoying Still?" })).toBeNull();
      props.account = undefined;
      await view.rerender(props);
      expect(props.invitation).toBe(p);
      await fireEvent.click(screen.getByRole("button", { name: name(first) }));
      await fireEvent.click(
        screen.getByRole("button", { name: name(opposite) }),
      );
      expect(p[first]!.request).toHaveBeenCalledOnce();
      expect(p[opposite]!.request).not.toHaveBeenCalled();
      expect(screen.getByRole("region", { name: "Enjoying Still?" })).toBeTruthy();
      expect(await storage.get()).toEqual(saved);
      expect(props.onGlobalChange).not.toHaveBeenCalled();
      expect(props.onServiceChange).not.toHaveBeenCalled();
      expect(props.onFeatureChange).not.toHaveBeenCalled();
    },
  );
});

describe("per-issued invitation claims through MobilePopup", () => {
  const title = (kind: "rating" | "sync" | "link") =>
    ({
      rating: "Enjoying Still?",
      sync: "Settings sync",
      link: "Link Still Pro to your account",
    })[kind];
  const control = (
    kind: "rating" | "sync" | "link",
    choice: "accept" | "dismiss",
  ) =>
    within(screen.getByRole("region", { name: title(kind) })).getByRole(
      "button",
      {
        name:
          choice === "dismiss"
            ? "Not now"
            : { rating: "Rate Still", sync: "Sign in", link: "Link" }[kind],
      },
    );
  it.each(
    (["rating", "sync", "link"] as const).flatMap((kind) =>
      (["accept", "dismiss"] as const).flatMap((first) =>
        (["missing", "unready"] as const).map(
          (unavailable) => [kind, first, unavailable] as const,
        ),
      ),
    ),
  )(
    "holds %s %s when chosen host port is %s",
    async (kind, first, unavailable) => {
      const { props, storage } = await fixture();
      props.host = "firefox";
      props.channelReady = true;
      const a = invitationSpecimen(kind, "firefox-android");
      const opposite = first === "accept" ? "dismiss" : "accept";
      const saved = await storage.get();
      props.invitation = a;
      const view = render(MobilePopup, { props });
      await fireEvent.click(control(kind, first));
      expect(a[first]!.request).toHaveBeenCalledOnce();
      props.invitation = {
        ...a,
        [first]:
          unavailable === "missing"
            ? undefined
            : { ...a[first]!, verified: false, request: vi.fn() },
      };
      await view.rerender(props);
      await fireEvent.click(control(kind, opposite));
      expect(a[opposite]!.request).not.toHaveBeenCalled();
      props.invitation = a;
      await view.rerender(props);
      await fireEvent.click(control(kind, first));
      await fireEvent.click(control(kind, opposite));
      expect(a[first]!.request).toHaveBeenCalledOnce();
      expect(a[opposite]!.request).not.toHaveBeenCalled();
      expect(await storage.get()).toEqual(saved);
      expect(props.onGlobalChange).not.toHaveBeenCalled();
      expect(props.onServiceChange).not.toHaveBeenCalled();
      expect(props.onFeatureChange).not.toHaveBeenCalled();
    },
  );
  it.each(
    (["rating", "sync", "link"] as const).flatMap((kind) =>
      (["accept", "dismiss"] as const).map((first) => [kind, first] as const),
    ),
  )(
    "holds restored %s %s A after issuing B through the host",
    async (kind, first) => {
      const { props, storage } = await fixture();
      props.host = "firefox";
      props.channelReady = true;
      const a = invitationSpecimen(kind, "firefox-android");
      const b = invitationSpecimen(kind, "firefox-android");
      const opposite = first === "accept" ? "dismiss" : "accept";
      const saved = await storage.get();
      props.invitation = a;
      const view = render(MobilePopup, { props });
      await fireEvent.click(control(kind, first));
      expect(a[first]!.request).toHaveBeenCalledOnce();
      props.invitation = b;
      await view.rerender(props);
      await fireEvent.click(control(kind, first));
      expect(b[first]!.request).toHaveBeenCalledOnce();
      props.invitation = a;
      await view.rerender(props);
      await fireEvent.click(control(kind, first));
      expect(a[first]!.request).toHaveBeenCalledOnce();
      await fireEvent.click(control(kind, opposite));
      expect(a[opposite]!.request).not.toHaveBeenCalled();
      expect(await storage.get()).toEqual(saved);
      expect(props.onGlobalChange).not.toHaveBeenCalled();
      expect(props.onServiceChange).not.toHaveBeenCalled();
      expect(props.onFeatureChange).not.toHaveBeenCalled();
    },
  );
});


describe("informational Firefox destination without a payment channel", () => {
  it("navigates a current lock and Get Still Pro while the invitation remains unavailable", async () => {
    const { props, storage } = await fixture("locked");
    props.host = "firefox";
    props.channelReady = false;
    props.onSeePro = vi.fn();
    props.invitation = invitationSpecimen("rating", "firefox-android");
    const saved = await storage.get();
    const view = render(MobilePopup, { props });
    await fireEvent.click(screen.getByRole("button", { name: "YouTube Blocker" }));
    const lock = screen.getByRole("button", {
      name: /^.+\. Included in Still Pro\. See Still Pro$/,
      description: "Comments",
    });
    await fireEvent.click(lock);
    expect(props.onSeePro).toHaveBeenCalledOnce();
    // Get Still Pro is navigation to Settings too, so it needs no payment channel (ISS-0032).
    expect(screen.getByRole("button", { name: "Get Still Pro" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "Enjoying Still?" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await storage.get()).toEqual(saved);
    const delivered = () => lock.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    props.onSeePro = undefined;
    await view.rerender(props);
    delivered();
  });

  it.each(["unsupported", "purchased", "protected"] as const)(
    "holds an old lock action when current Firefox access becomes %s",
    async state => {
      const { props, storage } = await fixture("locked");
      props.host = "firefox";
      props.onSeePro = vi.fn();
      const saved = await storage.get();
      const view = render(MobilePopup, { props });
      await fireEvent.click(screen.getByRole("button", { name: "YouTube Blocker" }));
      const lock = screen.getByRole("button", { name: /^.+\. Included in Still Pro\. See Still Pro$/, description: "Comments" });
      const delivered = () => lock.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      props.access = { ...props.access, states: Object.fromEntries(Object.entries(props.access.states).map(([id, prior]) => [id, FEATURE_REGISTRY.some(row => row.id === id && row.tier === "pro") ? state : prior])) as MobilePopupProps["access"]["states"] };
      await view.rerender(props);
      delivered();
      expect(props.onSeePro).not.toHaveBeenCalled();
      expect(screen.queryByText("Get Still Pro")).toBeNull();
      expect(await storage.get()).toEqual(saved);
    },
  );

  it.each(["checking", "verification_required"] as const)(
    "a re-check to %s after a conclusive lock keeps the lock and the card; navigation only (ISS-0032)",
    async state => {
      const { props, storage } = await fixture("locked");
      props.host = "firefox";
      props.onSeePro = vi.fn();
      const saved = await storage.get();
      const view = render(MobilePopup, { props });
      await fireEvent.click(screen.getByRole("button", { name: "YouTube Blocker" }));
      props.access = { ...props.access, states: Object.fromEntries(Object.entries(props.access.states).map(([id, prior]) => [id, FEATURE_REGISTRY.some(row => row.id === id && row.tier === "pro") ? state : prior])) as MobilePopupProps["access"]["states"] };
      await view.rerender(props);
      expect(screen.getByRole("button", { name: "Get Still Pro" })).toBeTruthy();
      await fireEvent.click(screen.getByRole("button", { name: /^.+\. Included in Still Pro\. See Still Pro$/, description: "Comments" }));
      expect(props.onSeePro).toHaveBeenCalledOnce();
      // ISS-0122 (supersedes CH-96): the held locked row shows no switch; clicking its name
      // changes nothing.
      expect(screen.queryByRole("switch", { name: "Comments" })).toBeNull();
      await fireEvent.click(screen.getByText("Comments"));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(await storage.get()).toEqual(saved);
    },
  );
});


describe("current mixed Firefox access blocks informational acquisition", () => {
  it.each(["purchased", "protected"] as const)(
    "keeps the current Comments lock inert when another benefit becomes %s",
    async state => {
      const { props, storage } = await fixture("locked");
      props.host = "firefox";
      props.onSeePro = vi.fn();
      const saved = await storage.get();
      const view = render(MobilePopup, { props });
      await fireEvent.click(screen.getByRole("button", { name: "YouTube Blocker" }));
      const lock = screen.getByRole("button", { name: /^.+\. Included in Still Pro\. See Still Pro$/, description: "Comments" });
      props.access = { ...props.access, states: { ...props.access.states, "youtube.related": state } };
      await view.rerender(props);
      expect(lock.isConnected).toBe(true);
      expect(lock).toHaveAttribute("aria-disabled", "true");
      await fireEvent.click(lock);
      expect(props.onSeePro).not.toHaveBeenCalled();
      expect(screen.queryByText("Get Still Pro")).toBeNull();
      expect(await storage.get()).toEqual(saved);
    },
  );
});

const VARIANTS = [
  ["Safari on iPhone popup", "safari"],
  ["Firefox for Android popup", "firefox"],
] as const;
async function variantProps(host: MobilePopupProps["host"]) {
  const { props } = await fixture("locked");
  props.host = host;
  return props;
}
function renderVariant(_host: MobilePopupProps["host"], props: MobilePopupProps) {
  return render(MobilePopup, { props });
}

describe("#613 G (owner, 8 Dec): the signed-in sync box matches the Settings sync card", () => {
  const ADDRESS = "person@still.test";
  const box = () => screen.getByRole("heading", { name: "Settings sync" }).closest("section")!;
  const headingRow = () => screen.getByRole("heading", { name: "Settings sync" }).parentElement!;

  it.each(VARIANTS)("%s, success: the check and Synced · {time} on the heading row; the address row is 14px ink", async (_name, variant) => {
    const time = Date.now();
    const props = await variantProps(variant);
    props.account = { address: ADDRESS, lastSyncedAt: time, status: { tone: "success", text: "Synced" } };
    renderVariant(variant, props);
    const status = within(headingRow()).getByRole("status");
    expect(status).toHaveClass("sync-head-status");
    expect(headingRow().lastElementChild).toBe(status);
    expect(status.querySelector("svg")!.getAttribute("width")).toBe("16");
    expect(status.querySelector(".sr-only")!.textContent!.trim()).toBe("Last synced");
    expect(status.querySelector("time")!.dateTime).toBe(new Date(time).toISOString());
    const address = within(box()).getByText(ADDRESS).parentElement!;
    expect(address).toHaveClass("sync-row-account", "account-line");
    expect(address).not.toHaveClass("muted", "sync-row-sub");
    expect(headingRow().nextElementSibling).toBe(address);
    // The separate status line under the address is gone for success.
    expect(box().querySelector(".status-line")).toBeNull();
  });

  it.each(VARIANTS)("%s, in progress: the 14px spinner and Syncing alone on the heading row", async (_name, variant) => {
    const props = await variantProps(variant);
    props.account = { address: ADDRESS, lastSyncedAt: Date.now(), status: { tone: "pending", text: "Syncing" } };
    renderVariant(variant, props);
    const status = within(headingRow()).getByRole("status");
    expect(status.dataset.tone).toBe("pending");
    expect(status.textContent!.trim()).toBe("Syncing");
    expect(status.querySelector("svg")!.getAttribute("width")).toBe("14");
    expect(status.querySelector("time")).toBeNull();
    expect(box().querySelector(".status-line")).toBeNull();
  });

  it.each(VARIANTS)("%s, failed: the line with Try again stays under the address", async (_name, variant) => {
    const retry = vi.fn();
    const props = await variantProps(variant);
    props.account = {
      address: ADDRESS,
      lastSyncedAt: Date.now(),
      status: { tone: "failed", text: "Sync didn’t finish. Settings are saved on this device.", retry },
    };
    renderVariant(variant, props);
    expect(within(headingRow()).queryByRole("status")).toBeNull();
    const failed = within(box()).getByRole("alert");
    expect(failed).toHaveClass("status-line");
    const address = within(box()).getByText(ADDRESS);
    expect(address.compareDocumentPosition(failed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await fireEvent.click(within(failed).getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it.each(VARIANTS)("%s, signed out: no heading-row status and the sync line unchanged", async (_name, variant) => {
    const props = await variantProps(variant);
    props.account = undefined;
    renderVariant(variant, props);
    expect(within(headingRow()).queryByRole("status")).toBeNull();
    expect(within(box()).getByText("Sync settings across devices and browsers. Free.")).toHaveClass("muted", "sync-row-sub");
  });
});
