import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/svelte";
import { tick, mount, unmount, flushSync } from "svelte";
import { createSubscriber } from "svelte/reactivity";
import { DEFAULT_SETTINGS } from "@still/shared-types";
import { STRINGS } from "../strings.js";
import { formatSyncTime } from "../v3/sync-time.js";
import App from "../App.svelte";
import { SUPPORT_EMAIL } from "../config.js";
import {
  requireModernSettings,
  type StoredSettingsRecord,
} from "../../storage/index.js";
import {
  browser,
  capture,
  flush,
  gate,
  purchase,
} from "./committed-popup-host.fixtures.js";

const paidMode = vi.hoisted(() => ({ enabled: false }));
vi.mock("@still/shared-types", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@still/shared-types")>();
  return {
    ...actual,
    get PAID_TIER_ENABLED() {
      return paidMode.enabled;
    },
  };
});
afterEach(() => {
  paidMode.enabled = false;
});

// The settings page is loaded lazily. In a fresh worker that first import pays Vite's on-demand Svelte
// transform (0.3-0.6s, far more under CPU contention) inside the first test's 1s `waitFor` window.
// Resolve the same module once so every `waitFor` measures only the app; each test still loads it
// through its own `loadSettings` port, now from the module cache.
beforeAll(async () => {
  await import("../v3/ExtensionSettings.svelte");
});

const presentation = () => ({
  browser: "Chrome" as const,
  loadSettings: () => import("../v3/ExtensionSettings.svelte"),
  help: { onGuide: vi.fn(), onSupport: vi.fn(), onPrivacy: vi.fn() },
});

async function options(state: ReturnType<typeof capture>) {
  const telemetry = vi.fn();
  const view = render(App, {
    controller: state.controller,
    committedPopupBinding: state.binding,
    settingsPresentation: presentation(),
    onCommittedPopupToggle: telemetry,
  });
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "YouTube Blocker" }),
    ).toBeTruthy(),
  );
  return { ...view, telemetry };
}

describe("actual options presentation on the maintained authority", () => {
  it("opens the approved service section and commits its free feature through the real authority", async () => {
    const f = await browser();
    const state = capture();
    await flush();
    const view = await options(state);
    await fireEvent.click(
      screen.getByRole("button", { name: "YouTube Blocker" }),
    );
    await fireEvent.click(screen.getByRole("switch", { name: "Shorts" }));
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Shorts" })).toHaveAttribute(
        "aria-checked",
        "false",
      ),
    );
    expect(
      requireModernSettings(f.store["still:settings"] as StoredSettingsRecord)
        .sites["youtube.shorts"],
    ).toBe(false);
    expect(f.set).toHaveBeenCalledOnce();
    expect(view.telemetry).not.toHaveBeenCalled();
  });

  it("keeps the saved requested global choice until its real receipt and reports that committed toggle", async () => {
    const f = await browser();
    const state = capture();
    await flush();
    const view = await options(state);
    const entered = gate();
    const held = gate();
    f.port(async (intent) => {
      entered.open();
      await held.promise;
      return f.authority.commitIntent(intent);
    });
    await fireEvent.click(screen.getByRole("switch", { name: "Still" }));
    await entered.promise;
    try {
      expect(screen.getByRole("switch", { name: "Still" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      expect(view.telemetry).not.toHaveBeenCalled();
      held.open();
      await waitFor(() =>
        expect(screen.getByRole("switch", { name: "Still" })).toHaveAttribute(
          "aria-checked",
          "false",
        ),
      );
      await waitFor(() =>
        expect(view.telemetry).toHaveBeenCalledExactlyOnceWith({
          enabled: false,
        }),
      );
      expect(
        requireModernSettings(f.store["still:settings"] as StoredSettingsRecord)
          .globalOn,
      ).toBe(false);
    } finally {
      held.open();
    }
  });
});

describe("current options account, privacy and loader lifetime", () => {
  it.each(["revision", "batched A-B-A"] as const)(
    "rejects the old deletion confirmation after %s without backend work",
    async (replacement) => {
      await browser();
      const p = purchase();
      const state = capture({ purchase: p.deps });
      await flush();
      state.controller.userId = "synthetic-account";
      state.controller.accountEmail = null;
      await options(state);
      expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
      await fireEvent.click(
        screen.getByRole("button", { name: "Delete account" }),
      );
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      // accountRevision is an actual controller epoch, deliberately not an email-derived token.
      state.controller.accountRevision += 1;
      if (replacement === "batched A-B-A") {
        state.controller.userId = "synthetic-replacement";
        state.controller.userId = "synthetic-account";
        state.controller.accountRevision += 1;
      }
      await tick();
      const obsoleteDialog = screen.queryByRole("dialog");
      if (obsoleteDialog)
        await fireEvent.click(
          within(obsoleteDialog).getByRole("button", {
            name: "Delete account",
          }),
        );
      await flush();
      expect(p.auth.deleteAccount).not.toHaveBeenCalled();
      expect(state.controller.userId).toBe("synthetic-account");
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );

  it("uses one real confirmation, preserves pending/error and retries the deliberate current deletion", async () => {
    await browser();
    const p = purchase();
    const state = capture({ purchase: p.deps });
    await flush();
    state.controller.userId = "synthetic-account";
    state.controller.accountEmail = null;
    const held = gate();
    p.auth.deleteAccount.mockImplementationOnce(async () => {
      await held.promise;
      throw new Error("Synthetic deletion failure");
    });
    await options(state);
    const request = vi.spyOn(state.controller, "requestDeleteAccount");
    await fireEvent.click(
      screen.getByRole("button", { name: "Delete account" }),
    );
    await fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Delete account",
      }),
    );
    try {
      await waitFor(() => expect(p.auth.deleteAccount).toHaveBeenCalledOnce());
      expect(screen.getByText(STRINGS.account.deleting)).toBeTruthy();
      expect(
        screen.queryByRole("button", { name: "Delete account" }),
      ).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      held.open();
      // The person always sees the written line; the raw reason goes to the console only.
      await waitFor(() =>
        expect(screen.getByRole("alert")).toHaveTextContent(
          STRINGS.account.deleteError,
        ),
      );
      expect(screen.queryByText(/Synthetic deletion failure/)).toBeNull();
      expect(logged).toHaveBeenCalledWith(
        "Account deletion failed:",
        "Synthetic deletion failure",
      );
      logged.mockRestore();
    } finally {
      held.open();
    }
    expect(request).not.toHaveBeenCalled();
    await fireEvent.click(
      screen.getByRole("button", { name: "Delete account" }),
    );
    await fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Delete account",
      }),
    );
    await waitFor(() => expect(state.controller.userId).toBeNull());
    expect(p.auth.deleteAccount).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
  });

  it.each(["opt-out", "unmount", "controller replacement"] as const)(
    "does not mount an obsolete loaded screen after %s",
    async (close) => {
      await browser();
      const state = capture();
      await flush();
      const held = gate();
      const host = {
        ...presentation(),
        loadSettings: () =>
          held.promise.then(() => import("../v3/ExtensionSettings.svelte")),
      };
      const props = {
        controller: state.controller,
        committedPopupBinding: state.binding,
        settingsPresentation: host,
      };
      const view = render(App, props);
      await flush();
      if (close === "unmount") view.unmount();
      else if (close === "opt-out")
        await view.rerender({ ...props, settingsPresentation: undefined });
      else {
        const replacement = capture();
        await flush();
        await view.rerender({
          ...props,
          controller: replacement.controller,
          settingsPresentation: {
            ...presentation(),
            loadSettings: () =>
              Promise.reject(new Error("Synthetic held replacement")),
          },
        });
      }
      held.open();
      await flush();
      await flush();
      expect(
        screen.queryByRole("button", { name: "YouTube Blocker" }),
      ).toBeNull();
    },
  );

  it("keeps actual usage notice and per-device switch once without manufacturing combined consent", async () => {
    await browser();
    const setSharing = vi.fn(async (enabled: boolean) => enabled);
    const acknowledge = vi.fn();
    const state = capture({
      analytics: {
        track() {},
        identify() {},
        reset() {},
        sharing: async () => ({ enabled: true, noticeNeeded: true }),
        setSharing,
        acknowledgeNotice: acknowledge,
      },
    });
    await flush();
    await options(state);
    expect(
      screen.getAllByRole("switch", { name: STRINGS.usage.title }),
    ).toHaveLength(1);
    expect(
      screen.getAllByRole("button", { name: STRINGS.usage.noticeTurnOff }),
    ).toHaveLength(1);
    expect(
      screen.queryByText("Share your email and usage data with Still?"),
    ).toBeNull();
    expect(screen.queryByText("Deletion requested")).toBeNull();
    expect(screen.queryByRole("button", { name: "Get Still Pro" })).toBeNull();
    await fireEvent.click(
      screen.getByRole("button", { name: STRINGS.usage.noticeTurnOff }),
    );
    await waitFor(() => expect(state.controller.usageSharing).toBe(false));
    expect(setSharing).toHaveBeenCalledExactlyOnceWith(false);
    expect(acknowledge).toHaveBeenCalledOnce();
  });
});

describe("saved options authority holds and recovery", () => {
  it.each(["paused", "previous-account"] as const)(
    "keeps saved controls focusable and refuses changes under %s",
    async (kind) => {
      const f = await browser();
      const state = capture();
      await flush();
      const view = await options(state);
      await fireEvent.click(
        screen.getByRole("button", { name: "YouTube Blocker" }),
      );
      const before = (await f.authority.get())!;
      await f.external({
        ...before,
        atomic: {
          ...before.atomic!,
          sequence: before.atomic!.sequence + 1,
          paused: kind === "paused" ? "ordering-hold" : "ownership-unconfirmed",
          ownership:
            kind === "previous-account" ? "previous-account" : "never-linked",
        },
      });
      await flush();
      for (const name of ["Still", "Still on YouTube", "Shorts"]) {
        const control = screen.getByRole("switch", { name });
        expect(control).toHaveAttribute("aria-checked", "true");
        expect(control).toHaveAttribute("aria-disabled", "true");
        expect(control).not.toBeDisabled();
        await fireEvent.click(control);
      }
      await flush();
      expect(f.sendMessage).not.toHaveBeenCalled();
      expect(view.telemetry).not.toHaveBeenCalled();
      expect(await f.authority.get()).toEqual({
        ...before,
        atomic: {
          ...before.atomic!,
          sequence: before.atomic!.sequence + 1,
          paused: kind === "paused" ? "ordering-hold" : "ownership-unconfirmed",
          ownership:
            kind === "previous-account" ? "previous-account" : "never-linked",
        },
      });
    },
  );

  it("shows unavailable settings with one pure read retry while auth and privacy remain operational", async () => {
    const f = await browser();
    const p = purchase();
    await f.external({
      settings: { ...structuredClone(DEFAULT_SETTINGS), updatedAt: 999 },
      syncMetadata: null,
    });
    const state = capture({ purchase: p.deps });
    await flush();
    const reread = vi.spyOn(state.binding, "rereadAuthority");
    const held = gate();
    reread.mockImplementation(() =>
      held.promise.then(() => ({
        status: "unavailable" as const,
        reason: "modern-settings-unavailable",
      })),
    );
    render(App, {
      controller: state.controller,
      committedPopupBinding: state.binding,
      settingsPresentation: presentation(),
    });
    await flush();
    await flush();
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    expect(screen.queryByText(STRINGS.sync.loading)).toBeNull();
    expect(screen.getByText("Settings are unavailable.")).toBeTruthy();
    const action = screen.getByRole("button", { name: "Try again" });
    try {
      await fireEvent.click(action);
      await fireEvent.click(action);
      expect(reread).toHaveBeenCalledOnce();
      expect(f.sendMessage).not.toHaveBeenCalled();
      expect(action).toBeDisabled();
      held.open();
      await flush();
    } finally {
      held.open();
    }
    await fireEvent.click(
      screen.getByRole("button", { name: STRINGS.auth.signInCta }),
    );
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(
      screen.getAllByRole("button", { name: "Privacy policy" }),
    ).toHaveLength(1);
  });
});

describe("options loader failure recovery actions", () => {
  it("keeps real help and optional sign-in callable without invented settings when the screen loader rejects", async () => {
    await browser();
    const p = purchase();
    const state = capture({ purchase: p.deps });
    await flush();
    const host = {
      ...presentation(),
      loadSettings: () => Promise.reject(new Error("Synthetic loader failure")),
    };
    render(App, {
      controller: state.controller,
      committedPopupBinding: state.binding,
      settingsPresentation: host,
    });
    await flush();
    await flush();
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    await fireEvent.click(screen.getByRole("button", { name: "Setup guide" }));
    // ISS-0112: the address is plain selectable text under the button.
    expect(screen.getByText(SUPPORT_EMAIL).tagName).toBe("P");
    expect(screen.getByText(SUPPORT_EMAIL)).toHaveClass("support-address");
    expect(
      screen.getByRole("button", { name: "Contact support" })
        .nextElementSibling?.textContent,
    ).toBe(SUPPORT_EMAIL);
    await fireEvent.click(
      screen.getByRole("button", { name: "Contact support" }),
    );
    await fireEvent.click(
      screen.getByRole("button", { name: "Privacy policy" }),
    );
    expect(host.help.onGuide).toHaveBeenCalledOnce();
    expect(host.help.onSupport).toHaveBeenCalledOnce();
    expect(host.help.onPrivacy).toHaveBeenCalledOnce();
    await fireEvent.click(
      screen.getByRole("button", { name: STRINGS.auth.signInCta }),
    );
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });
});

describe("options deliberate-command recovery", () => {
  it.each(["global", "service", "feature"] as const)(
    "recovers a refused %s write once without replaying it",
    async (route) => {
      const f = await browser();
      const state = capture();
      await flush();
      const view = await options(state);
      if (route === "feature")
        await fireEvent.click(
          screen.getByRole("button", { name: "YouTube Blocker" }),
        );
      const name =
        route === "global"
          ? "Still"
          : route === "service"
            ? "Still on Instagram"
            : "Shorts";
      const saved = (await f.authority.get())!;
      const reread = vi.spyOn(state.binding, "rereadAuthority");
      f.set.mockRejectedValueOnce(new Error("Synthetic local.set refusal"));
      await fireEvent.click(screen.getByRole("switch", { name }));
      await waitFor(() => expect(reread).toHaveBeenCalledOnce());
      await waitFor(() =>
        expect(state.binding.current().commandAvailability).toBe("ready"),
      );
      expect(f.set).toHaveBeenCalledOnce();
      expect(f.sendMessage).toHaveBeenCalledOnce();
      expect(view.telemetry).not.toHaveBeenCalled();
      expect(await f.authority.get()).toEqual(saved);
      await fireEvent.click(screen.getByRole("switch", { name }));
      await waitFor(() =>
        expect(screen.getByRole("switch", { name })).toHaveAttribute(
          "aria-checked",
          "false",
        ),
      );
      expect(reread).toHaveBeenCalledOnce();
      expect(f.set).toHaveBeenCalledTimes(2);
      expect(f.sendMessage).toHaveBeenCalledTimes(2);
      if (route === "feature") await waitFor(() => expect(view.telemetry).toHaveBeenCalledExactlyOnceWith({ feature: "youtube.shorts", enabled: false }));
      else await waitFor(() => expect(view.telemetry).toHaveBeenCalledOnce());
    },
  );
});

describe("options returning presentation attachment", () => {
  it("waits for the new A attachment loader after A-B-A instead of reusing the obsolete mounted screen", async () => {
    await browser();
    const state = capture();
    await flush();
    const held = gate();
    let calls = 0;
    const a = {
      ...presentation(),
      loadSettings: () => {
        calls += 1;
        return calls === 1
          ? import("../v3/ExtensionSettings.svelte")
          : held.promise.then(() => import("../v3/ExtensionSettings.svelte"));
      },
    };
    const b = {
      ...presentation(),
      loadSettings: () =>
        held.promise.then(() => import("../v3/ExtensionSettings.svelte")),
    };
    // Testing Library's shallow props proxy invalidates every object prop on rerender.
    // Use the actual Svelte mount with independently reactive host presentation instead.
    let host = a;
    let notify = () => {};
    const subscribe = createSubscriber((update) => {
      notify = update;
      return () => {
        notify = () => {};
      };
    });
    const component = mount(App, {
      target: document.body,
      props: {
        controller: state.controller,
        committedPopupBinding: state.binding,
        get settingsPresentation() {
          subscribe();
          return host;
        },
      },
    });
    flushSync();
    try {
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "YouTube Blocker" }),
        ).toBeTruthy(),
      );
      host = b;
      notify();
      flushSync();
      await flush();
      expect(state.binding.current().reason).not.toBe("stopped");
      expect(
        screen.queryByRole("button", { name: "YouTube Blocker" }),
      ).toBeNull();
      host = a;
      notify();
      flushSync();
      await flush();
      expect(calls).toBe(2);
      expect(
        screen.queryByRole("button", { name: "YouTube Blocker" }),
      ).toBeNull();
      held.open();
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "YouTube Blocker" }),
        ).toBeTruthy(),
      );
    } finally {
      held.open();
      flushSync(() => {
        void unmount(component);
      });
    }
  });
});

describe("actual options sync and auth operations", () => {
  it("shows actual checking, pending and last-sync states, then signs out and opens the real email form", async () => {
    await browser();
    const p = purchase();
    const state = capture({ purchase: p.deps });
    await flush();
    state.controller.userId = "synthetic-account";
    state.controller.accountEmail = null;
    state.controller.cloudReachable = true;
    state.controller.lastSyncedAt = null;
    state.controller.pendingUpload = false;
    await options(state);
    expect(screen.getByText(STRINGS.sync.checking)).toBeTruthy();
    state.controller.pendingUpload = true;
    await tick();
    expect(screen.getByText(STRINGS.sync.syncing)).toBeTruthy();
    state.controller.pendingUpload = false;
    const syncedAt = Date.now();
    state.controller.lastSyncedAt = syncedAt;
    await tick();
    expect(screen.getByText(STRINGS.sync.synced)).toBeTruthy();
    // The time sits on the synced line under the address, as on the Apple app and the popup
    // ("Synced · Today at 2:10 PM", owner, 19 Oct). The "Last synced" label is for screen readers
    // only while the status says Synced.
    const card = document.querySelector('[data-still-card="sync"]')!;
    const status = within(card as HTMLElement).getByRole("status");
    expect(status.textContent!.replace(/\s+/g, " ").trim()).toBe(
      `${STRINGS.sync.synced} · ${STRINGS.sync.lastSynced} ${formatSyncTime(new Date(syncedAt))}`,
    );
    expect(formatSyncTime(new Date(syncedAt))).toMatch(/^Today at /);
    expect(
      within(status).getByText(STRINGS.sync.lastSynced, { exact: false })
        .classList.contains("sr-only"),
    ).toBe(true);
    // The old grey "Last synced Oct 19, 2:10 PM" line below Sign out is gone: one time, one place.
    expect(document.querySelectorAll("time")).toHaveLength(1);
    expect(status.querySelector("time")).toHaveAttribute(
      "datetime",
      new Date(syncedAt).toISOString(),
    );
    expect(document.querySelector(".sync-time")).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(p.auth.signOut).toHaveBeenCalledOnce());
    await waitFor(() => expect(state.controller.userId).toBeNull());
    await fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByRole("textbox")).toHaveAttribute("type", "email");
    expect(p.auth.requestCode).not.toHaveBeenCalled();
  });
  it("runs the deliberate sync retry and discards its rejection after the actual account revision changes", async () => {
    const f = await browser();
    const p = purchase();
    const held = gate();
    p.retrySync.mockImplementationOnce(async () => {
      await held.promise;
      throw new Error("Synthetic obsolete retry");
    });
    const state = capture({ purchase: p.deps });
    await flush();
    state.controller.userId = "synthetic-account";
    state.controller.accountEmail = null;
    state.controller.cloudReachable = false;
    await options(state);
    const before = await f.authority.get();
    // Owner decision 71: the exact approved wording, spelled out so a strings edit cannot drift it.
    expect(
      screen.getByText(
        "Sync didn’t finish. Settings are saved on this device.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    await fireEvent.click(
      screen.getByRole("button", { name: STRINGS.sync.tryAgain }),
    );
    expect(p.retrySync).toHaveBeenCalledOnce();
    try {
      state.controller.accountRevision += 1;
      state.controller.cloudReachable = true;
      state.controller.lastSyncedAt = 1000;
      await tick();
      held.open();
      await flush();
      expect(state.controller.cloudReachable).toBe(true);
      expect(screen.getByText(STRINGS.sync.synced)).toBeTruthy();
      expect(screen.queryByText(STRINGS.sync.failed)).toBeNull();
      expect(await f.authority.get()).toEqual(before);
      expect(f.sendMessage).not.toHaveBeenCalled();
    } finally {
      held.open();
    }
  });
});

describe("options current deletion through sync status refreshes", () => {
  it.each(["cloudReachable", "pendingUpload", "lastSyncedAt"] as const)(
    "keeps the real confirmation actionable through a %s refresh and deletes once",
    async (field) => {
      await browser();
      const p = purchase();
      const state = capture({ purchase: p.deps });
      await flush();
      state.controller.userId = "synthetic-account";
      state.controller.accountEmail = "synthetic@example.invalid";
      state.controller.cloudReachable = true;
      state.controller.pendingUpload = false;
      state.controller.lastSyncedAt = null;
      const held = gate();
      p.auth.deleteAccount.mockImplementationOnce(() => held.promise);
      await options(state);
      await fireEvent.click(
        screen.getByRole("button", { name: "Delete account" }),
      );
      const dialog = screen.getByRole("dialog");
      const confirm = within(dialog).getByRole("button", {
        name: "Delete account",
      });
      if (field === "cloudReachable") state.controller.cloudReachable = false;
      else if (field === "pendingUpload") state.controller.pendingUpload = true;
      else state.controller.lastSyncedAt = 1000;
      await tick();
      expect(screen.queryByRole("dialog")).toBe(dialog);
      expect(confirm).not.toBeDisabled();
      expect(p.auth.deleteAccount).not.toHaveBeenCalled();
      expect(
        screen.getByText(
          field === "cloudReachable"
            ? STRINGS.sync.failed
            : field === "pendingUpload"
              ? STRINGS.sync.syncing
              : STRINGS.sync.synced,
        ),
      ).toBeTruthy();
      try {
        await fireEvent.click(confirm);
        await fireEvent.click(confirm);
        await waitFor(() =>
          expect(p.auth.deleteAccount).toHaveBeenCalledOnce(),
        );
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(screen.getByText(STRINGS.account.deleting)).toBeTruthy();
        expect(
          screen.queryByRole("button", { name: "Delete account" }),
        ).toBeNull();
        held.open();
        await waitFor(() => expect(state.controller.userId).toBeNull());
        expect(p.auth.deleteAccount).toHaveBeenCalledOnce();
      } finally {
        held.open();
      }
    },
  );
});

describe("options deletion attachment replacement safeguards", () => {
  it.each([
    "address",
    "revision",
    "batched A-B-A",
    "controller",
    "host",
    "loader",
    "binding",
    "stopped binding",
    "unmount",
  ] as const)(
    "denies the obsolete confirmation after %s and requires a fresh current choice",
    async (replacement) => {
      await browser();
      const p = purchase();
      const state = capture({ purchase: p.deps });
      await flush();
      state.controller.userId = "synthetic-account";
      state.controller.accountEmail = null;
      let controller = state.controller;
      const host = presentation();
      const props = {
        controller,
        committedPopupBinding: state.binding,
        settingsPresentation: host,
      };
      let attachment = props;
      const signal = () => {
        let notify = () => {};
        const subscribe = createSubscriber((update) => {
          notify = update;
          return () => {
            notify = () => {};
          };
        });
        return { subscribe, update: () => notify() };
      };
      const signals = [signal(), signal(), signal()] as const;
      const component = mount(App, {
        target: document.body,
        props: {
          get controller() {
            signals[0].subscribe();
            return attachment.controller;
          },
          get committedPopupBinding() {
            signals[1].subscribe();
            return attachment.committedPopupBinding;
          },
          get settingsPresentation() {
            signals[2].subscribe();
            return attachment.settingsPresentation;
          },
        },
      });
      const close = () =>
        flushSync(() => {
          void unmount(component);
        });
      flushSync();
      try {
        await waitFor(() =>
          expect(
            screen.getByRole("button", { name: "YouTube Blocker" }),
          ).toBeTruthy(),
        );
        await fireEvent.click(
          screen.getByRole("button", { name: "Delete account" }),
        );
        const obsoleteConfirm = within(screen.getByRole("dialog")).getByRole(
          "button",
          { name: "Delete account" },
        );
        if (replacement === "address")
          controller.accountEmail = "synthetic@example.invalid";
        else if (replacement === "revision") {
          controller.accountRevision += 1;
          // The maintained controller publishes its non-reactive epoch with sync status.
          controller.cloudReachable = false;
        } else if (replacement === "batched A-B-A") {
          controller.userId = "synthetic-replacement";
          controller.accountRevision += 1;
          controller.userId = "synthetic-account";
          controller.accountRevision += 1;
        } else if (replacement === "controller") {
          const next = capture({ purchase: p.deps });
          await flush();
          controller = next.controller;
          controller.userId = "synthetic-account";
          controller.accountEmail = null;
          attachment = { ...props, controller };
          signals[0].update();
        } else if (replacement === "host" || replacement === "loader") {
          attachment = {
            ...props,
            settingsPresentation:
              replacement === "host"
                ? presentation()
                : {
                    ...host,
                    loadSettings: async () =>
                      import("../v3/ExtensionSettings.svelte"),
                  },
          };
          signals[2].update();
        } else if (replacement === "binding") {
          const next = capture();
          await flush();
          attachment = { ...props, committedPopupBinding: next.binding };
          signals[1].update();
        } else if (replacement === "stopped binding") state.binding.stop();
        else close();
        await tick();
        await fireEvent.click(obsoleteConfirm);
        await flush();
        expect(p.auth.deleteAccount).not.toHaveBeenCalled();
        expect(screen.queryByRole("dialog")).toBeNull();
        if (replacement === "unmount" || replacement === "stopped binding")
          return;
        await waitFor(() =>
          expect(
            screen.getByRole("button", { name: "YouTube Blocker" }),
          ).toBeTruthy(),
        );
        await fireEvent.click(
          screen.getByRole("button", { name: "Delete account" }),
        );
        // Even a reopened same-account dialog cannot revive the previous click target.
        await fireEvent.click(obsoleteConfirm);
        expect(p.auth.deleteAccount).not.toHaveBeenCalled();
        await fireEvent.click(
          within(screen.getByRole("dialog")).getByRole("button", {
            name: "Delete account",
          }),
        );
        await waitFor(() => expect(controller.userId).toBeNull());
        expect(p.auth.deleteAccount).toHaveBeenCalledOnce();
      } finally {
        close();
      }
    },
  );
});

describe("actual options account confirmation", () => {
  beforeEach(() => {
    paidMode.enabled = true;
  });

  it("retries confirmation on reconnect and foreground and releases listeners on unmount", async () => {
    await browser();
    const p = purchase();
    const verified = {
      id: "synthetic-account",
      email: "verified@example.test",
      emailConfirmed: true,
    };
    const currentVerifiedAccount = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(verified);
    const state = capture({
      purchase: { ...p.deps, auth: { ...p.auth, currentVerifiedAccount } },
    });
    await flush();
    state.controller.userId = verified.id;
    state.controller.accountEmail = verified.email;
    const view = await options(state);
    await waitFor(() => expect(currentVerifiedAccount).toHaveBeenCalledOnce());
    expect(state.controller.accountConfirmed).toBe(false);
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Still" })).toBeTruthy();
    window.dispatchEvent(new Event("online"));
    await waitFor(() => expect(state.controller.accountConfirmed).toBe(true));
    expect(currentVerifiedAccount).toHaveBeenCalledTimes(2);
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(currentVerifiedAccount).toHaveBeenCalledTimes(2);
    currentVerifiedAccount.mockResolvedValue({
      ...verified,
      emailConfirmed: false,
    });
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(state.controller.accountConfirmed).toBe(false));
    expect(currentVerifiedAccount).toHaveBeenCalledTimes(3);
    view.unmount();
    window.dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(currentVerifiedAccount).toHaveBeenCalledTimes(3);
  });

  it("keeps dormant settings usable without server confirmation reads", async () => {
    paidMode.enabled = false;
    await browser();
    const p = purchase();
    const currentVerifiedAccount = vi.fn(async () => ({
      id: "synthetic-account",
      email: "verified@example.test",
      emailConfirmed: true,
    }));
    const state = capture({
      purchase: { ...p.deps, auth: { ...p.auth, currentVerifiedAccount } },
    });
    await flush();
    state.controller.userId = "synthetic-account";
    state.controller.accountEmail = "verified@example.test";
    await options(state);
    state.controller.accountRevision++;
    state.controller.lastSyncedAt = 100;
    await flush();
    expect(currentVerifiedAccount).not.toHaveBeenCalled();
    expect(state.controller.accountConfirmed).toBe(false);
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Still" })).toBeTruthy();
  });

  it("loads server confirmation and refreshes it for a new account epoch", async () => {
    await browser();
    const p = purchase();
    const currentVerifiedAccount = vi
      .fn()
      .mockResolvedValueOnce({
        id: "synthetic-account",
        email: "verified@example.test",
        emailConfirmed: true,
      })
      .mockResolvedValueOnce({
        id: "synthetic-account",
        email: "verified@example.test",
        emailConfirmed: false,
      });
    const state = capture({
      purchase: { ...p.deps, auth: { ...p.auth, currentVerifiedAccount } },
    });
    await flush();
    state.controller.userId = "synthetic-account";
    state.controller.accountEmail = "verified@example.test";
    await options(state);
    await waitFor(() => expect(state.controller.accountConfirmed).toBe(true));
    expect(currentVerifiedAccount).toHaveBeenCalledOnce();
    state.controller.accountRevision++;
    state.controller.lastSyncedAt = 100;
    await waitFor(() =>
      expect(currentVerifiedAccount).toHaveBeenCalledTimes(2),
    );
    await waitFor(() => expect(state.controller.accountConfirmed).toBe(false));
    expect(state.controller.userId).toBe("synthetic-account");
  });
});
