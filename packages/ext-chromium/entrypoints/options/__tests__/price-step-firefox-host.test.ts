import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { unmount } from "svelte";
import { FEATURE_REGISTRY, type AccessState, type BenefitAccessSnapshot } from "@still/shared-types";
import { initialAccessSnapshot, ACCESS_BENEFITS } from "@still/core/entitlement";
import { browser } from "../../../../core/src/ui/__tests__/committed-popup-host.fixtures.js";

// #613 C and D on the Firefox build of the real options page. The build flag is set before any
// module loads, so the page gets Firefox's opt-in consent rule and its data permissions, as the
// Firefox build does (both are fixed when their modules load).
vi.hoisted(() => {
  vi.stubEnv("FIREFOX", "true");
});
vi.mock("@still/shared-types", async original => ({
  ...(await original<typeof import("@still/shared-types")>()),
  PAID_TIER_ENABLED: true,
}));
vi.mock("wxt/browser", () => ({ get browser() { return globalThis.chrome; } }));
vi.mock("../../../lib/still-pro-price.js", async original => {
  const actual = await original<typeof import("../../../lib/still-pro-price.js")>();
  const prices = { monthly: "$0.99", yearly: "$5.99", lifetime: "$9.99" };
  return {
    ...actual,
    fetchWebPlanPrices: async () => prices,
    fetchWebPlanQuote: async () => ({ prices, amounts: { monthly: 99, yearly: 599, lifetime: 999 } }),
  };
});
const mounted = vi.hoisted(() => ({ instances: [] as Record<string, unknown>[] }));
vi.mock("svelte", async original => {
  const real = await original<typeof import("svelte")>();
  return { ...real, mount: (component: Parameters<typeof real.mount>[0], options: Parameters<typeof real.mount>[1]) => {
    const instance = real.mount(component, options);
    mounted.instances.push(instance);
    return instance;
  } };
});
import OptionsApp from "../OptionsApp.svelte";
import { emailConsent } from "../../../lib/email-consent.js";
import { dataPermission } from "../../../lib/data-permission.js";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const CHECKOUT_URL = "https://checkout.fixture.invalid/session";

beforeAll(async () => {
  await import("@still/core/ui/v3/ExtensionSettings.svelte");
  await import("../InformationalProSettings.svelte");
});
afterEach(async () => {
  for (const instance of mounted.instances.splice(0)) await unmount(instance);
  cleanup();
  document.body.innerHTML = "";
  vi.restoreAllMocks(); localStorage.clear();
});

function access(state: AccessState): BenefitAccessSnapshot {
  const value = initialAccessSnapshot({ paidMode: true, supported: new Set(ACCESS_BENEFITS) });
  return { ...value, offer: { trial: "never", subscription: null, apple_backup_trial_enabled: false }, states: Object.fromEntries(Object.entries(value.states).map(([id, prior]) => [id, FEATURE_REGISTRY.some(row => row.id === id && row.tier === "pro") ? state : prior])) as BenefitAccessSnapshot["states"] };
}

/** Firefox's answers to its two optional data permissions. */
async function host(answers: { email: boolean; purchase: boolean; signedIn?: boolean }) {
  await browser();
  let accountId: string | null = answers.signedIn ? ACCOUNT : null;
  let snapshot = access("locked");
  const messages: Record<string, unknown>[] = [];
  const original = chrome.runtime.sendMessage.bind(chrome.runtime);
  const sendMessage = vi.fn(async (message: Record<string, unknown>) => {
    messages.push(message);
    if (message.kind === "still:pro-offer") return message.action === "startTrial"
      ? { status: "failed", reason: "network" } : true;
    if (message.kind === "observeBenefits") return { ok: true, snapshot };
    if (message.kind === "still:analytics") return undefined;
    if (message.kind === "still:session") {
      switch (message.action) {
        case "getState": return { userId: accountId, entitled: false, pendingOtp: null, checkoutPending: null };
        case "setCheckoutPending": return "ok";
        case "getSyncStatus": return accountId ? { accountId, email: "fixture@still.test", lastSyncedAt: 1, pendingUpload: false, cloudReachable: true, updatedAt: 1 } : null;
        case "getVerifiedAccount": return accountId ? { id: accountId, email: "fixture@still.test", emailConfirmed: true } : null;
        case "reconcile": snapshot = access("locked"); return "not-entitled";
        case "checkoutAvailable": return true;
        case "createPlanCheckout": return { kind: "checkout-url", url: CHECKOUT_URL };
        case "requestCode": return { kind: "sent" };
        case "verifyCode": accountId = ACCOUNT; return { kind: "verified", userId: ACCOUNT, email: "fixture@still.test" };
        case "setPendingOtp": return "ok";
        default: return undefined;
      }
    }
    return original(message);
  });
  const granted = new Set<string>();
  const request = vi.fn(async ({ data_collection }: { data_collection: string[] }) => {
    const ok = data_collection.every(type => (type === "personallyIdentifyingInfo" ? answers.email : answers.purchase));
    if (ok) data_collection.forEach(type => granted.add(type));
    return ok;
  });
  const tabsCreate = vi.fn(async () => ({ id: 7 }));
  Object.assign(chrome.storage, { session: { set: vi.fn(async () => {}), get: async () => ({}) } });
  Object.assign(chrome.runtime, { sendMessage, openOptionsPage: vi.fn(async () => {}), getPlatformInfo: async () => ({ os: "mac" }) });
  Object.assign(chrome, {
    permissions: { ...(chrome as { permissions?: object }).permissions, request, getAll: async () => ({ data_collection: [...granted] }) },
    tabs: { create: tabsCreate, get: async () => ({ id: 7, windowId: 1 }), update: vi.fn(async () => ({})), remove: vi.fn(async () => {}) },
    windows: { update: vi.fn(async () => ({})) },
  });
  vi.stubEnv("FIREFOX", "true");
  vi.stubEnv("VITE_SUPABASE_URL", "https://fixture.invalid");
  vi.stubEnv("VITE_SUPABASE_ANON_KEY", "fixture-public-key");
  vi.stubEnv("VITE_MODERN_SETTINGS_SYNC_ENABLED", "true");
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  return { messages, request, tabsCreate, actions: () => messages.map(message => String(message.action ?? message.kind)) };
}

const region = () => screen.findByRole("region", { name: "Still Pro" });
const requested = (request: ReturnType<typeof vi.fn>, type: string) =>
  request.mock.calls.filter(([argument]) => (argument as { data_collection: string[] }).data_collection.includes(type)).length;

async function selectYearly() {
  await fireEvent.click(await within(await region()).findByRole("button", { name: "See plans" }));
  await fireEvent.click(await screen.findByRole("radio", { name: /Yearly/ }));
  await fireEvent.click(screen.getByRole("button", { name: /Subscribe.*5.99/ }));
}

describe("Firefox purchase sign-in and price step (#613 C and D)", () => {
  it("is the Firefox build: the opt-in rule and the data permissions", () => {
    expect(emailConsent).toBe("opt-in");
    expect(dataPermission).toBeDefined();
  });

  it("a signed-in trial needs no financial or email permission, and allows retry after network failure", async () => {
    const f = await host({ email: false, purchase: false, signedIn: true });
    render(OptionsApp);
    const start = await within(await region()).findByRole("button", { name: "Try Still Pro free" });
    await waitFor(() => expect(start).toHaveProperty("disabled", false));
    await fireEvent.click(start);
    await screen.findByText("Still Pro can’t be started right now.");
    expect(f.actions().filter(action => action === "startTrial")).toHaveLength(1);
    expect(requested(f.request, "financialAndPaymentInfo")).toBe(0);
    expect(requested(f.request, "personallyIdentifyingInfo")).toBe(0);
    await fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(f.actions().filter(action => action === "startTrial")).toHaveLength(2));
  });

  it("a signed-out trial asks for email in the Send code click and never asks for financial permission", async () => {
    const f = await host({ email: true, purchase: false });
    render(OptionsApp);
    await fireEvent.click(await within(await region()).findByRole("button", { name: "Try Still Pro free" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign In to try Still Pro for free" });
    await fireEvent.input(within(dialog).getByLabelText("Email address"), { target: { value: "fixture@still.test" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Send code" }));
    expect(requested(f.request, "personallyIdentifyingInfo")).toBe(1);
    await waitFor(() => expect(f.actions()).toContain("requestCode"));
    expect(requested(f.request, "financialAndPaymentInfo")).toBe(0);
  });

  it("Get Still Pro opens the email step with the notice, no opt-in step, and Send code asks for the email permission inside the click", async () => {
    const f = await host({ email: true, purchase: true });
    render(OptionsApp);
    await selectYearly();
    const dialog = await screen.findByRole("dialog", { name: "Sign In to get Still Pro" });
    expect(screen.queryByText("Share your email to get Still Pro?")).toBeNull();
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    expect(within(dialog).getByText(/^By sending the code, you agree/)).toBeTruthy();
    await fireEvent.input(within(dialog).getByLabelText("Email address"), { target: { value: "fixture@still.test" } });
    expect(f.actions()).not.toContain("requestCode");
    expect(requested(f.request, "personallyIdentifyingInfo")).toBe(0);
    // No await: Firefox prompts only from inside the click.
    fireEvent.click(within(dialog).getByRole("button", { name: "Send code" }));
    expect(requested(f.request, "personallyIdentifyingInfo")).toBe(1);
    await waitFor(() => expect(f.actions()).toContain("requestCode"));
  });

  it("a declined email permission sends nothing and shows its line on the email step", async () => {
    const f = await host({ email: false, purchase: true });
    render(OptionsApp);
    await selectYearly();
    const dialog = await screen.findByRole("dialog", { name: "Sign In to get Still Pro" });
    await fireEvent.input(within(dialog).getByLabelText("Email address"), { target: { value: "fixture@still.test" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Send code" }));
    await within(dialog).findByText("Sign in needs permission to send your email address. Your settings stay on this device.");
    expect(f.actions()).not.toContain("requestCode");
    expect(within(dialog).getByText(/^By sending the code, you agree/)).toBeTruthy();
  });

  it("Restore purchase keeps its separate opt-in step", async () => {
    await host({ email: true, purchase: true });
    render(OptionsApp);
    const card = await region();
    await within(card).findByRole("button", { name: "Try Still Pro free" });
    await fireEvent.click(within(card).getByRole("button", { name: "Restore purchase" }));
    const consent = await screen.findByRole("dialog", { name: "Share your email to restore Still Pro?" });
    expect(within(consent).getByRole("checkbox")).toBeTruthy();
    expect(within(consent).queryByLabelText("Email address")).toBeNull();
  });

  it.each([
    [true, "opens checkout"],
    [false, "declined: the panel closes and the card says why"],
  ] as const)("the price step's Get Still Pro asks for the purchase permission inside the click (granted %s: %s)", async (grant, _outcome) => {
    const f = await host({ email: true, purchase: grant });
    render(OptionsApp);
    await selectYearly();
    const dialog = await screen.findByRole("dialog", { name: "Sign In to get Still Pro" });
    await fireEvent.input(within(dialog).getByLabelText("Email address"), { target: { value: "fixture@still.test" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Send code" }));
    await fireEvent.input(await within(dialog).findByLabelText("6‑digit code"), { target: { value: "123456" } });
    await fireEvent.click(within(dialog).getByRole("button", { name: "Verify code" }));
    expect(await screen.findByRole("dialog", { name: "Get Still Pro" })).toBe(dialog);
    const buy = await within(dialog).findByRole("button", { name: /Subscribe.*5.99/ }) as HTMLButtonElement;
    expect((within(dialog).getByRole("radio", { name: /Yearly/ }) as HTMLInputElement).checked).toBe(true);
    await waitFor(() => expect(buy.disabled).toBe(false));
    expect(requested(f.request, "financialAndPaymentInfo")).toBe(0);
    fireEvent.click(buy);
    expect(requested(f.request, "financialAndPaymentInfo")).toBe(1);
    if (grant) {
      await waitFor(() => expect(f.tabsCreate).toHaveBeenCalledWith({ url: CHECKOUT_URL }));
    } else {
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      // The status card under the Still Pro card says why (as today).
      await screen.findByText("Still Pro needs permission to start your purchase.");
      expect(f.actions()).not.toContain("createPlanCheckout");
      expect(f.tabsCreate).not.toHaveBeenCalled();
    }
  });
});
