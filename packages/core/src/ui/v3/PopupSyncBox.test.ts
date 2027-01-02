// The popups' Settings sync box (#629), rendered alone. DesktopPopup (Chrome, Firefox desktop,
// Safari on Mac) and MobilePopup (Safari on iPhone and iPad, Firefox for Android) both render it, so
// every case runs once with the Safari app handoff on and once with it off. Each popup's own wiring
// (its handoff and its stillProTag(access, account)) is covered by the per-host smoke tests in
// DesktopPopup.test.ts and MobilePopup.test.ts.
import { describe, it, expect, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, within } from "@testing-library/svelte";
import { createRawSnippet, type ComponentProps } from "svelte";
import PopupSyncBox from "./PopupSyncBox.svelte";
import {
  ADDRESS,
  ACCOUNT_TAG,
  DEVICE_TAG,
  expectTagBesideAddress,
  expectTagBesideSignIn,
  expectTagOnHeading,
  expectTagAloneOnAddressRow,
  expectNoTag,
} from "./still-pro-tag.fixtures.js";

type Props = ComponentProps<typeof PopupSyncBox>;

const PRESETS = [
  ["handoff on (Safari on Mac, iPhone and iPad)", true],
  ["handoff off (Chrome, Firefox desktop, Firefox for Android)", false],
] as const;

describe.each(PRESETS)("%s", (_name, appHandoff) => {
  const base = (): Props => ({ account: undefined, stillPro: undefined, onSignIn: vi.fn(), appHandoff });
  const box = () => screen.getByRole("heading", { name: "Settings sync" }).closest("section")!;
  const headingRow = () => screen.getByRole("heading", { name: "Settings sync" }).parentElement!;

  it("signed in, success: the check and Synced · {time} on the heading row; the address row is 14px ink", () => {
    const time = Date.now();
    render(PopupSyncBox, {
      props: { ...base(), account: { address: ADDRESS, lastSyncedAt: time, status: { tone: "success", text: "Synced" } } },
    });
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

  it("signed in, in progress: the 14px spinner and Syncing alone on the heading row", () => {
    render(PopupSyncBox, {
      props: { ...base(), account: { address: ADDRESS, lastSyncedAt: Date.now(), status: { tone: "pending", text: "Syncing" } } },
    });
    const status = within(headingRow()).getByRole("status");
    expect(status.dataset.tone).toBe("pending");
    expect(status.textContent!.trim()).toBe("Syncing");
    expect(status.querySelector("svg")!.getAttribute("width")).toBe("14");
    expect(status.querySelector("time")).toBeNull();
    expect(box().querySelector(".status-line")).toBeNull();
  });

  it("signed in, failed: the line with Try again stays under the address", async () => {
    const retry = vi.fn();
    render(PopupSyncBox, {
      props: {
        ...base(),
        account: {
          address: ADDRESS,
          lastSyncedAt: Date.now(),
          status: { tone: "failed", text: "Sync didn’t finish. Settings are saved on this device.", retry },
        },
      },
    });
    expect(within(headingRow()).queryByRole("status")).toBeNull();
    const failed = within(box()).getByRole("alert");
    expect(failed).toHaveClass("status-line");
    const address = within(box()).getByText(ADDRESS);
    expect(address.compareDocumentPosition(failed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await fireEvent.click(within(failed).getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it("signed out: no heading-row status and the sync line unchanged", () => {
    render(PopupSyncBox, { props: base() });
    expect(within(headingRow()).queryByRole("status")).toBeNull();
    expect(within(box()).getByText("Sync settings across devices and browsers. Free.")).toHaveClass("muted", "sync-row-sub");
  });

  it("signed in: Still Pro User at the right edge of the address row", () => {
    render(PopupSyncBox, {
      props: {
        ...base(),
        stillPro: "account",
        account: { address: ADDRESS, holdsPro: true, status: { tone: "success", text: "Synced with your account." } },
      },
    });
    expectTagBesideAddress(ACCOUNT_TAG);
  });

  it("signed in: Still Pro on this device at the right edge of the address row", () => {
    // ISS-0105: only the device holds Still Pro.
    render(PopupSyncBox, {
      props: {
        ...base(),
        stillPro: "device",
        account: { address: ADDRESS, status: { tone: "success", text: "Synced with your account." } },
      },
    });
    expectTagBesideAddress(DEVICE_TAG);
  });

  it("signed out holding Still Pro: the tag beside Sign in on Safari, on the heading row elsewhere", () => {
    render(PopupSyncBox, { props: { ...base(), stillPro: "device" } });
    expectTagBesideSignIn(appHandoff);
  });

  it("signed out holding Still Pro without Sign in: the tag stays on the heading row", () => {
    render(PopupSyncBox, { props: { ...base(), stillPro: "device", onSignIn: undefined } });
    expectTagOnHeading(DEVICE_TAG);
    expect(box().querySelector(".pro-signed-out")).toBeNull();
    expect(within(box()).queryByRole("button", { name: /^Sign in/ })).toBeNull();
  });

  it("no tag without stillPro, signed in or signed out", async () => {
    const view = render(PopupSyncBox, { props: { ...base(), account: { address: ADDRESS } } });
    expectNoTag();
    await view.rerender({ ...base(), account: undefined });
    expectNoTag();
  });

  it.each([
    ["account", ACCOUNT_TAG],
    ["device", DEVICE_TAG],
  ] as const)("signed in with no address: the %s tag alone on the address row", (kind, text) => {
    render(PopupSyncBox, {
      props: { ...base(), stillPro: kind, account: { status: { tone: "success", text: "Synced" } } },
    });
    expectTagAloneOnAddressRow(text);
  });

  it("signed in with no address and no tag: no empty address row", () => {
    render(PopupSyncBox, { props: { ...base(), account: { status: { tone: "success", text: "Synced" } } } });
    expect(box().querySelector(".account-line")).toBeNull();
  });

  it("Sign in: only while signed out with onSignIn, and it says Opens the Still app only with the handoff", async () => {
    const onSignIn = vi.fn();
    const view = render(PopupSyncBox, { props: { ...base(), onSignIn } });
    const button = within(box()).getByRole("button", { name: /^Sign in/ });
    await fireEvent.click(button);
    expect(onSignIn).toHaveBeenCalledOnce();
    if (appHandoff) expect(button).toHaveAccessibleDescription("Opens the Still app");
    else expect(button).not.toHaveAccessibleDescription();
    await view.rerender({ ...base(), onSignIn, account: { address: ADDRESS } });
    expect(within(box()).queryByRole("button", { name: /^Sign in/ })).toBeNull();
  });

  it("accountActions render last inside the box", async () => {
    const action = vi.fn();
    const accountActions = createRawSnippet(() => ({
      render: () => '<button type="button">Sign out</button>',
      setup: (node) => {
        node.addEventListener("click", action);
        return () => node.removeEventListener("click", action);
      },
    }));
    render(PopupSyncBox, { props: { ...base(), account: { address: ADDRESS }, accountActions } });
    const button = within(box()).getByRole("button", { name: "Sign out" });
    expect(box().lastElementChild).toBe(button);
    await fireEvent.click(button);
    expect(action).toHaveBeenCalledOnce();
  });
});
