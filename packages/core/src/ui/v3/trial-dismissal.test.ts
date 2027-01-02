import { describe, expect, it, vi } from "vitest";
import { createTrialDismissal } from "./trial-dismissal.js";

describe("trial ending reminder", () => {
  it("remembers only the exact trial end across openings on one device", () => {
    let value: string | null = null;
    const storage = { read: () => value, write: (next: string) => { value = next; } };
    const screen = createTrialDismissal(storage);
    expect(screen.dismissed(1800000000000)).toBe(false);
    screen.dismiss(1800000000000);
    expect(value).toBe("1800000000000");
    expect(createTrialDismissal(storage).dismissed(1800000000000)).toBe(true);
    expect(screen.dismissed(1800000000001)).toBe(false);
  });
  it("ignores bad dates and still hides the current reminder when storage throws", () => {
    const denied = vi.fn(() => { throw new Error("unavailable"); });
    const screen = createTrialDismissal({ read: denied, write: denied });
    for (const invalid of [0, -1, NaN, Infinity, 1.5]) {
      screen.dismiss(invalid);
      expect(screen.dismissed(invalid)).toBe(false);
    }
    expect(denied).not.toHaveBeenCalled();
    expect(screen.dismissed(2000)).toBe(false);
    screen.dismiss(2000);
    expect(screen.dismissed(2000)).toBe(true);
  });
});
