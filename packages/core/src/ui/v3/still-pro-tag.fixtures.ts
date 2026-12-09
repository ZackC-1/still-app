// Still Pro tag assertions shared by still-pro-tag.test.ts (Settings sync card, Apple app) and
// PopupSyncBox.test.ts (the popups' Settings sync box, #629). Moved unchanged from
// still-pro-tag.test.ts; see its header for the owner rulings they pin (ISS-0073, ISS-0105, #613 E
// and G, the 22 Oct canvas ruling).
import { expect } from "vitest";
import { screen, within } from "@testing-library/svelte";

export const ADDRESS = "person@still.test";
export const ACCOUNT_TAG = "Still Pro User";
export const DEVICE_TAG = "Still Pro on this device";

export function syncCard() {
  const card = screen
    .getByRole("heading", { name: "Settings sync" })
    .closest("section");
  expect(card).not.toBeNull();
  return card as HTMLElement;
}

/** Signed in (#613 E and G, owner 8 Dec): the tag closes the address row, after the address, and
 * the heading row carries no tag. Exactly one of the two wordings shows. */
export function expectTagBesideAddress(text = ACCOUNT_TAG) {
  const card = syncCard();
  const other = text === ACCOUNT_TAG ? DEVICE_TAG : ACCOUNT_TAG;
  expect(within(card).queryByText(other)).toBeNull();
  const tag = within(card).getByText(text);
  expectTagTone(tag, text);
  expect(tag).toBeVisible();
  const address = within(card).getByText(ADDRESS);
  expect(address).toBeVisible();
  const row = address.parentElement!;
  expect(row).toHaveClass("account-line");
  expect(tag.parentElement).toBe(row);
  expect(row.lastElementChild).toBe(tag);
  expect(address.nextElementSibling).toBe(tag);
  const heading = within(card).getByRole("heading", { name: "Settings sync" });
  expect(heading.parentElement).not.toContainElement(tag);
}

/** Popups, signed out holding Still Pro (owner, 21 Oct): "Settings sync" stays on one line; the tag
 * sits in the right column, level with the heading and directly above Sign in (and its "Opens the
 * Still app" line). */
export function expectTagBesideSignIn(safari: boolean) {
  // Signed out, Still Pro can only be this device's (ISS-0105).
  // Chrome and Firefox keep the tag on the heading row (owner, 19 Oct).
  if (!safari) {
    expectTagOnHeading(DEVICE_TAG);
    expect(within(syncCard()).getByRole("button", { name: /^Sign in/ })).toBeVisible();
    expect(syncCard().querySelector(".pro-signed-out")).toBeNull();
    return;
  }
  const card = syncCard();
  expect(within(card).queryByText(ACCOUNT_TAG)).toBeNull();
  const tag = within(card).getByText(DEVICE_TAG);
  expectTagTone(tag, DEVICE_TAG);
  expect(tag).toBeVisible();
  const heading = within(card).getByRole("heading", { name: "Settings sync" });
  expect(heading.parentElement).not.toContainElement(tag);
  const signIn = within(card).getByRole("button", { name: /^Sign in/ });
  expect(signIn).toBeVisible();
  expect(tag.parentElement).toBe(signIn.parentElement);
  expect(tag.parentElement).toHaveClass("popup-action");
  expect(tag.nextElementSibling).toBe(signIn);
  // The grid (owner-layout-pass.test.ts pins its CSS) levels the tag with the heading.
  expect(card.querySelector(".sync-row")).toHaveClass("pro-signed-out");
}

/** Owner canvas ruling (22 Oct): "Still Pro User" is the success-green boxed tag; "Still Pro on this
 * device" is the grey boxed tag, on every surface. */
export function expectTagTone(tag: HTMLElement, text: string) {
  expect(tag).toHaveClass("access-tag", "boxed", "still-pro-tag");
  if (text === ACCOUNT_TAG) expect(tag).toHaveClass("success");
  else expect(tag).not.toHaveClass("success");
}

/** Signed out, the shared sync card (browser Settings, Apple app) and the Chrome and Firefox popups
 * carry the tag on the heading row (owner, 19 Oct). Exactly one of the two wordings shows. */
export function expectTagOnHeading(text: string) {
  const card = syncCard();
  const other = text === ACCOUNT_TAG ? DEVICE_TAG : ACCOUNT_TAG;
  expect(within(card).queryByText(other)).toBeNull();
  const tag = within(card).getByText(text);
  expectTagTone(tag, text);
  expect(tag).toBeVisible();
  const heading = within(card).getByRole("heading", { name: "Settings sync" });
  expect(tag.parentElement).toContainElement(heading);
  expect(
    heading.compareDocumentPosition(tag) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
}

export function expectNoTag() {
  expect(within(syncCard()).queryByText(ACCOUNT_TAG)).toBeNull();
  expect(within(syncCard()).queryByText(DEVICE_TAG)).toBeNull();
}

/** #613 E and G (review follow-up): signed in with no address, the address row still carries the
 * tag alone at its right edge, and the heading row keeps only the heading and the sync status. */
export function expectTagAloneOnAddressRow(text: string) {
  const card = syncCard();
  const tag = within(card).getByText(text);
  expectTagTone(tag, text);
  const row = tag.parentElement!;
  expect(row).toHaveClass("account-line");
  expect([...row.children]).toEqual([tag]);
  const heading = within(card).getByRole("heading", { name: "Settings sync" });
  expect(heading.parentElement).not.toContainElement(tag);
  expect(heading.parentElement!.nextElementSibling).toBe(row);
  const status = within(heading.parentElement!).getByRole("status");
  expect(status).toHaveClass("sync-head-status");
}
