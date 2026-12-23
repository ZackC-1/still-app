import { mount } from "svelte";
import { browser } from "wxt/browser";
import "@still/core/ui/tokens.css";
import { PAID_TIER_ENABLED } from "@still/shared-types";
import {
  createExtensionUiController,
  PRIVACY_POLICY_URL,
  type CommittedPopupBinding,
  type LegacyPopupAuthority,
} from "@still/core/ui";
import { extensionPurchaseDeps } from "../../lib/purchase-wiring.js";
import { emailConsent } from "../../lib/email-consent.js";
import { extensionNoticePermissions, extensionNoticeStorage, watchEmailPermissionNotice } from "../../lib/data-permission.js";
import { createPageAnalytics } from "../../lib/analytics.js";
import { modernSettingsRuntime } from "../../lib/modern-settings-runtime.js";
import { firstRunAnalytics, firstRunPinApi, type PinApi } from "./first-run-ports.js";
import { declaredSiteOrigins } from "../../lib/site-access.js";
import FirstRunApp from "./FirstRunApp.svelte";
import { bindTextScale } from "@still/core/ui/v3/text-scale";
import { isFirefoxAndroid, runtimePlatformFor, type RuntimePlatform } from "../../lib/runtime-platform.js";

// The D14 first-run page. The background opens it once, on a brand-new install; Settings → Setup
// guide reopens it. It is a thin host over the same pieces the popup and settings page use: the
// shared UI controller (existing optional sign-in, existing usage-sharing switch) and the committed
// settings view. The optional setup offer uses the consent-aware page analytics port.

function init(isFirefox: boolean, platform: RuntimePlatform): void {
  const settingsRuntime = modernSettingsRuntime(
    import.meta.env.VITE_SUPABASE_URL as string | undefined,
    import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined,
    import.meta.env.VITE_MODERN_SETTINGS_SYNC_ENABLED as string | undefined,
  );
  let binding: CommittedPopupBinding | undefined;
  let legacy: LegacyPopupAuthority | undefined;
  const analytics = PAID_TIER_ENABLED ? createPageAnalytics(isFirefox) : undefined;
  const controller = createExtensionUiController(extensionPurchaseDeps(), {
    emailConsent,
    analytics: firstRunAnalytics(PAID_TIER_ENABLED ? analytics! : createPageAnalytics(isFirefox)),
    onCommittedPopupBinding: settingsRuntime.atomicLocal
      ? (committed) => {
          binding = committed;
        }
      : undefined,
    onLegacyPopupAuthority: !settingsRuntime.atomicLocal
      ? (authority) => {
          legacy = authority;
        }
      : undefined,
    // The build constant, not `isFirefox`: each build then names only its own host (the built
    // bundle is checked by tests/playwright/extras-host-build.spec.ts).
    accessHost: import.meta.env.FIREFOX ? "firefox" : "chromium",
    // Already answered before this page starts (see the bottom of this file).
    accessPlatform: platform,
  });
  // Firefox: a withdrawn email permission signed the account out of sync; say so (data-permission.ts).
  if (import.meta.env.FIREFOX)
    controller.addTeardown(watchEmailPermissionNotice(controller, extensionNoticeStorage(), extensionNoticePermissions()));
  // Text size follows the browser's font size on the V3 screens (owner decision 51). The condition
  // is modernSettingsRuntime's atomicLocal rule written inline, so Vite folds it: configured 2.x
  // builds contain none of this and stay byte-identical.
  if (
    !(import.meta.env.VITE_SUPABASE_URL && import.meta.env.VITE_SUPABASE_ANON_KEY) ||
    import.meta.env.VITE_MODERN_SETTINGS_SYNC_ENABLED === "true"
  )
    bindTextScale(document, "browser");
  mount(FirstRunApp, {
    target: document.getElementById("app")!,
    props: {
      controller,
      ...(PAID_TIER_ENABLED ? { analytics } : {}),
      browser: isFirefox ? "firefox" : "chrome",
      binding,
      legacy,
      permissions: chrome.permissions,
      origins: declaredSiteOrigins(chrome.runtime.getManifest()),
      // Both browsers report whether Still is pinned (action.getUserSettings().isOnToolbar: Chrome
      // 91+, desktop Firefox 116+; the Firefox build requires 140+), so step 2 shows "Still is
      // pinned." on either (ISS-0031). Firefox for Android has no toolbar to pin Still to, so that
      // step is left out there and nothing is asked.
      action: firstRunPinApi(isFirefox, platform, chrome.action as unknown as PinApi),
      toolbar: !isFirefoxAndroid(isFirefox, platform),
      onOpenSettings: () => void chrome.runtime.openOptionsPage(),
      onOpenPrivacy: () => {
        window.open(PRIVACY_POLICY_URL, "_blank", "noopener,noreferrer");
      },
    },
  });
}

// The platform comes from the browser's own answer, never the window size, and is known before the
// page renders so the steps never change under the reader. The Chromium build never asks.
{
  const isFirefox = Boolean(import.meta.env.FIREFOX);
  void runtimePlatformFor(isFirefox, browser.runtime).then((platform) => init(isFirefox, platform));
}
