import { expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "@still/shared-types";
import { InMemoryStorageAdapter } from "../../storage/adapter.js";
import { SettingsCache } from "../../storage/cache.js";
import { UiController } from "../controller.svelte.js";
import { restoredCodeEntry } from "../pending-code-entry.js";

vi.mock("@still/shared-types", async importOriginal => ({
  ...await importOriginal<typeof import("@still/shared-types")>(),
  PAID_TIER_ENABLED: false,
}));

it("never reinterprets a newer trial code as a purchase or sync sign-in after downgrade", () => {
  const initial = { ...DEFAULT_SETTINGS, updatedAt: 1 };
  const cache = new SettingsCache(new InMemoryStorageAdapter(initial), { initial });
  const c = new UiController({
    cache, host: { canPurchase: false, emailConsent: "disclosure" },
    auth: {
      signOut: async () => {},
      requestCode: async () => ({ kind: "sent" }),
      verifyCode: async () => ({ kind: "verified", userId: "u" }),
    },
  });
  const pending = (purpose: string) => restoredCodeEntry(JSON.stringify({
    email: "fixture@still.test", requestedAt: Date.now(), purpose,
  }), true)!;
  c.openSignIn("trial");
  expect(c.signInOpen).toBe(false);
  c.rehydrateCodeEntry(pending("trial"));
  expect(c.signInOpen).toBe(false);
  expect(c.purchaseIntent).toBe(false);
  c.rehydrateCodeEntry(pending("purchase"));
  expect(c.signInOpen).toBe(true);
  expect(c.signInPurpose).toBe("purchase");
  expect(c.emailNoticeOnEmailStep).toBe(true);
  c.dismissSignIn();
  c.openSignIn("sync");
  expect(c.signInOpen).toBe(true);
  expect(c.signInPurpose).toBe("sync");
});
