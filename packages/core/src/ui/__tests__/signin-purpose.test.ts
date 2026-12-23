// ISS-0123: the sign-in sheet carries why it was opened. Get Still Pro opens the purchase sign-in
// (owner copy ruling P2-19); every other way in opens the settings-sync sign-in. The browsers have
// no "Buy without an account", so the purchase sheet never says sign-in is optional.
import { describe, it, expect } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/svelte";
import { tick } from "svelte";
import { DEFAULT_SETTINGS, PAID_TIER_ENABLED } from "@still/shared-types";
import App from "../App.svelte";
import { UiController, type UiAuth } from "../controller.svelte.js";
import type { EmailConsent } from "../email-consent.js";
import { STRINGS } from "../strings.js";
import { SettingsCache } from "../../storage/cache.js";
import { InMemoryStorageAdapter } from "../../storage/adapter.js";

const NBH = "‑"; // non-breaking hyphen (ISS-0124)
const OPTIONAL = /Sign-in is optional/;

function auth(): UiAuth {
  return {
    signOut: () => Promise.resolve(),
    requestCode: () => Promise.resolve({ kind: "sent" } as const),
    verifyCode: () => Promise.resolve({ kind: "verified", userId: "u" } as const),
  };
}

function controller(emailConsent: EmailConsent) {
  const initial = { ...DEFAULT_SETTINGS, updatedAt: 1 };
  const cache = new SettingsCache(new InMemoryStorageAdapter(initial), {
    initial,
    now: () => Date.now(),
  });
  return new UiController({ cache, host: { canPurchase: false, emailConsent }, auth: auth() });
}

async function open(c: UiController, purpose?: "purchase" | "restore" | "sync" | "trial") {
  render(App, { props: { controller: c } });
  if (purpose) c.openSignIn(purpose);
  else c.openSignIn();
  await tick();
  return screen.getByRole("dialog");
}

describe("purchase sign-in copy (owner ruling P2-19)", () => {
  it("states the exact owner wording (#613 B1 and B2: capital I, no added note)", () => {
    expect(STRINGS.purchaseAuth).toEqual({
      title: "Sign In to get Still Pro",
      prompt: `Enter your email to get a 6${NBH}digit sign-in code.`,
    });
  });

  // #613 C (owner comment 13, 8 Dec 2026): no separate notice step for a purchase on either
  // browser. The panel opens on the email step with the notice between the field and Send code.
  it.each(["disclosure", "opt-in"] as const)("%s: the panel opens on the purchase email step, with the notice above Send code", async (consent) => {
    const c = controller(consent);
    const sheet = await open(c, "purchase");
    expect(c.needsEmailConsent).toBe(false);
    expect(within(sheet).queryByRole("heading", { name: STRINGS.emailConsent.disclosureTitle })).toBeNull();
    expect(within(sheet).queryByText("Share your email to get Still Pro?")).toBeNull();
    expect(within(sheet).queryByRole("checkbox")).toBeNull();
    expect(within(sheet).queryByRole("button", { name: STRINGS.emailConsent.proceed })).toBeNull();
    expect(within(sheet).getByRole("heading", { name: "Sign In to get Still Pro" })).toBeTruthy();
    expect(within(sheet).getByText(STRINGS.purchaseAuth.prompt)).toBeTruthy();
    expect(within(sheet).queryByText("Sign in first to keep Still Pro with your account.")).toBeNull();
    expect(within(sheet).queryByText(OPTIONAL)).toBeNull();
    expect(within(sheet).queryByText(STRINGS.auth.title)).toBeNull();
    // No way to buy without an account on a browser.
    expect(within(sheet).queryByRole("button", { name: "Buy without an account" })).toBeNull();
    const notice = within(sheet).getByText(
      "By sending the code, you agree that Still uses your email for sign-in, Still Pro and sync.",
    );
    // Order: grip, heading, prompt, label, field, the notice, Send code, Cancel.
    const order = [...sheet.querySelectorAll("h2, p, label, input, button")].map(
      (el) => el.textContent?.trim() || el.getAttribute("id"),
    );
    expect(order).toEqual([
      "Sign In to get Still Pro",
      STRINGS.purchaseAuth.prompt,
      "Email address",
      "still-email",
      notice.textContent?.trim(),
      "Send code",
      "Cancel",
    ]);
    expect(within(sheet).getByLabelText("Email address").getAttribute("aria-describedby")).toBe("still-email-notice");
  });

  it("the Apple apps (no consent rule) never show the notice", async () => {
    const c = controller("none");
    const sheet = await open(c, "purchase");
    expect(within(sheet).queryByText(STRINGS.emailConsent.purchaseNotice)).toBeNull();
    expect(within(sheet).getByLabelText("Email address")).toBeTruthy();
  });

  it("the code step keeps the purchase heading and shows the code field only (D5)", async () => {
    const c = controller("none");
    const sheet = await open(c, "purchase");
    await fireEvent.input(within(sheet).getByLabelText(STRINGS.auth.emailLabel), {
      target: { value: "fixture@still.test" },
    });
    await fireEvent.click(within(sheet).getByRole("button", { name: STRINGS.codeAuth.send }));
    expect(await within(sheet).findByLabelText(STRINGS.codeAuth.codeLabel)).toBeTruthy();
    expect(within(sheet).getByRole("heading", { name: "Sign In to get Still Pro" })).toBeTruthy();
    expect(within(sheet).queryByText("Sign in first to keep Still Pro with your account.")).toBeNull();
    expect(within(sheet).queryByText(OPTIONAL)).toBeNull();
  });
});

describe("restore sign-in copy (owner ruling C, 22 Oct 2026)", () => {
  it("states the exact owner wording", () => {
    expect(STRINGS.restoreAuth).toEqual({
      title: "Sign in to restore Still Pro",
      prompt: `Enter your email to get a 6${NBH}digit sign-in code.`,
      note: "Sign in with the account you bought Still Pro with.",
    });
  });

  it.each(["disclosure", "opt-in"] as const)("%s: the consent fits Still Pro, then the restore sign-in", async (consent) => {
    const c = controller(consent);
    const sheet = await open(c, "restore");
    expect(within(sheet).getByText(STRINGS.emailConsent.purchaseBody)).toBeTruthy();
    if (consent === "opt-in") {
      expect(within(sheet).getByRole("heading", { name: STRINGS.emailConsent.restoreOptInTitle })).toBeTruthy();
      expect(within(sheet).getByText(STRINGS.emailConsent.purchaseAgree)).toBeTruthy();
      await fireEvent.click(within(sheet).getByRole("checkbox"));
    }
    await fireEvent.click(within(sheet).getByRole("button", { name: STRINGS.emailConsent.proceed }));
    await tick();
    expect(within(sheet).getByRole("heading", { name: "Sign in to restore Still Pro" })).toBeTruthy();
    expect(within(sheet).getByText("Sign in with the account you bought Still Pro with.")).toBeTruthy();
    expect(within(sheet).getByText(STRINGS.restoreAuth.prompt)).toBeTruthy();
    // The restore sign-in keeps its separate step, so its email step carries no notice (#613 C).
    expect(within(sheet).queryByText(STRINGS.emailConsent.purchaseNotice)).toBeNull();
    expect(within(sheet).queryByText(OPTIONAL)).toBeNull();
    expect(within(sheet).queryByText(STRINGS.purchaseAuth.title)).toBeNull();
  });

  it("a restored code entry keeps a restore purpose", async () => {
    const c = controller("none");
    render(App, { props: { controller: c } });
    c.rehydrateCodeEntry({ email: "fixture@still.test", requestedAt: Date.now(), purpose: "restore" });
    await tick();
    expect(screen.getByRole("heading", { name: STRINGS.restoreAuth.title })).toBeTruthy();
  });
});

describe("settings-sync sign-in keeps its own copy", () => {
  it.each(["disclosure", "opt-in", "none"] as const)("%s: the sync sheet is unchanged", async (consent) => {
    const c = controller(consent);
    const sheet = await open(c);
    if (consent !== "none") {
      expect(within(sheet).getByText(STRINGS.emailConsent.body)).toBeTruthy();
      if (consent === "opt-in") {
        expect(within(sheet).getByRole("heading", { name: STRINGS.emailConsent.optInTitle })).toBeTruthy();
        expect(within(sheet).getByText(STRINGS.emailConsent.agree)).toBeTruthy();
        await fireEvent.click(within(sheet).getByRole("checkbox"));
      }
      await fireEvent.click(within(sheet).getByRole("button", { name: STRINGS.emailConsent.proceed }));
      await tick();
    }
    expect(within(sheet).getByRole("heading", { name: "Sign in for settings sync" })).toBeTruthy();
    expect(within(sheet).getByText(STRINGS.auth.prompt)).toBeTruthy();
    expect(within(sheet).queryByText(STRINGS.emailConsent.purchaseNotice)).toBeNull();
  });

  it("a purchase sheet that was closed does not colour the next sync sign-in", async () => {
    const c = controller("none");
    await open(c, "purchase");
    c.dismissSignIn();
    await tick();
    c.openSignIn();
    await tick();
    const sheet = screen.getByRole("dialog");
    expect(within(sheet).getByRole("heading", { name: STRINGS.auth.title })).toBeTruthy();
    expect(within(sheet).queryByText(STRINGS.emailConsent.purchaseNotice)).toBeNull();
  });

  it("a code entry restored after the page closed keeps a purchase purpose", async () => {
    const c = controller("none");
    render(App, { props: { controller: c } });
    c.rehydrateCodeEntry({ email: "fixture@still.test", requestedAt: Date.now(), purchaseIntent: true });
    await tick();
    expect(screen.getByRole("heading", { name: STRINGS.purchaseAuth.title })).toBeTruthy();
    c.dismissSignIn();
    c.rehydrateCodeEntry({ email: "fixture@still.test", requestedAt: Date.now() });
    await tick();
    expect(screen.getByRole("heading", { name: STRINGS.auth.title })).toBeTruthy();
  });
});

describe("trial sign-in", () => {
  it.each(["disclosure", "opt-in", "none"] as const)("opens the trial terms only when enabled on %s", async (consent) => {
    const c = controller(consent);
    if (!PAID_TIER_ENABLED) {
      c.openSignIn("trial");
      expect(c.signInOpen).toBe(false);
      return;
    }
    const sheet = within(await open(c, "trial"));
    expect(sheet.getByRole("heading", { name: "Sign In to try Still Pro for free" })).toBeTruthy();
    expect(sheet.getByText(`Enter your email to get a 6${NBH}digit code. No account yet? This creates one.`)).toBeTruthy();
    expect(sheet.getByText("Your free trial works on every device where you sign in.")).toBeTruthy();
    expect(sheet.getByText("30 days · No payment required")).toBeTruthy();
    expect(sheet.getByText("Free blocking of short video always works for free.")).toBeTruthy();
    expect(sheet.queryByRole("button", { name: "Buy without an account" })).toBeNull();
    expect(sheet.getByLabelText(STRINGS.auth.emailLabel)).toBeTruthy();
    expect(Boolean(sheet.queryByText(STRINGS.emailConsent.purchaseNotice))).toBe(consent !== "none");
  });

  it("a restored code starts only the requested trial once for the verified account", async () => {
    const c = controller("disclosure");
    const grants: string[] = [];
    c.onTrialVerified = holder => { grants.push(holder); };
    c.rehydrateCodeEntry({ email: "fixture@still.test", requestedAt: Date.now(), purpose: "trial", purchaseIntent: true });
    expect(c.signInOpen).toBe(PAID_TIER_ENABLED);
    if (PAID_TIER_ENABLED) expect(c.signInPurpose).toBe("trial");
    await Promise.all([c.verifyCode("123456"), c.verifyCode("123456")]);
    expect(grants).toEqual(PAID_TIER_ENABLED ? ["u"] : []);
    expect(c.userId).toBe(PAID_TIER_ENABLED ? "u" : null);
    expect(c.signInOpen).toBe(false);
    expect(c.purchaseIntent).toBe(false);
    expect(c.priceStep).toBeNull();
  });

  it("abandoning a trial never starts it during a later sync sign-in", async () => {
    const c = controller("none");
    const grants: string[] = [];
    c.onTrialVerified = holder => { grants.push(holder); };
    c.rehydrateCodeEntry({ email: "fixture@still.test", requestedAt: Date.now(), purpose: "trial" });
    c.dismissSignIn();
    c.openSignIn();
    await c.signIn("fixture@still.test");
    await c.verifyCode("123456");
    expect(c.userId).toBe("u");
    expect(grants).toEqual([]);
  });
});
