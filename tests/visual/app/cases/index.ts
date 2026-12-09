import type { BoardCases, ScreenCases } from "../types.js";
import { BOARD_613 } from "./board613.js";
import { D01 } from "./d01.js";
import { D02 } from "./d02.js";
import { D03 } from "./d03.js";
import { D04 } from "./d04.js";
import { D12 } from "./d12.js";
import { D14 } from "./d14.js";
import { D18 } from "./d18.js";
import { D28 } from "./d28.js";
import { GALLERY } from "./gallery.js";
import { board613For, copyAuditFor, OWNER_SUCCESS_GREEN } from "./shared.js";

/** Light frames all carry the darker success green (owner, 21 Oct); see OWNER_SUCCESS_GREEN.
 * Each screen's frames carry the 22 Oct copy audit's lines that screen can show; see
 * copyAuditFor. Frames that predate the #613 purchase flow board carry its regions; see
 * board613For. */
function withSuccessGreen(screen: ScreenCases): ScreenCases {
  const audit = copyAuditFor(screen.screen);
  const board = board613For(screen.screen);
  return {
    ...screen,
    cases: screen.cases.map((c) => ({
      ...c,
      deviations: [
        ...(c.deviations ?? []),
        ...audit,
        ...board,
        ...(c.theme === "light" ? [OWNER_SUCCESS_GREEN] : []),
      ],
    })),
  };
}

export const SCREENS: ScreenCases[] = [
  D01,
  D02,
  D03,
  D04,
  D12,
  D14,
  D18,
  D28,
  GALLERY,
].map(withSuccessGreen);

/** Reference pages this harness does not cover, with the reason (reported, never silently dropped). */
export const OUT_OF_SCOPE: Record<string, string> = {
  "d41-d43-d45-store-assets-and-icons":
    "store images and icons are static exports, not V1 Svelte screens",
};

/** Owner review boards with no reference PNG: captured beside the board frame, never compared. */
export const BOARDS: BoardCases[] = [BOARD_613];
