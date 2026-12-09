// The Still Pro purchase flow review board (issue #613, owner review of 8 Dec 2026). The board is a
// private design artifact with no reference PNG in the design package, so these cases are captured,
// never compared: each names the board frame it reproduces, for a side-by-side review. They cover
// every screen the issue asks to show beside its board frame, in light and dark: the Still Pro screen
// (iPhone, Mac), the sign-in email and code steps (apps, browsers), the browser price step and its
// waiting state, Settings signed out, signed in and signed in with Still Pro (apps, browsers) and the
// popups signed in. Sample values only (you@example.com, the configured web price).
import PurchaseView from "../../../../packages/core/src/ui/v3/PurchaseView.svelte";
import AppleSettings from "../../../../packages/core/src/ui/v3/AppleSettings.svelte";
import ExtensionSettings from "../../../../packages/core/src/ui/v3/ExtensionSettings.svelte";
import DesktopPopup from "../../../../packages/core/src/ui/v3/DesktopPopup.svelte";
import MobilePopup from "../../../../packages/core/src/ui/v3/MobilePopup.svelte";
import type { PurchaseViewProps } from "../../../../packages/core/src/ui/v3/purchase-presentation.js";
import type { AppleSettingsProps } from "../../../../packages/core/src/ui/v3/apple-settings-presentation.js";
import type { ExtensionSettingsProps } from "../../../../packages/core/src/ui/v3/extension-settings-presentation.js";
import type { DesktopPopupProps } from "../../../../packages/core/src/ui/v3/presentation.js";
import type { MobilePopupProps } from "../../../../packages/core/src/ui/v3/mobile-presentation.js";
import type { SignInPriceStep } from "../../../../packages/core/src/ui/controller.svelte.js";
import { APPLE_PURCHASE_SIGN_IN_COPY } from "../../../../packages/core/src/ui/v3/apple-pro-host.js";
import { STRINGS } from "../../../../packages/core/src/ui/strings.js";
// The browser build's configured web price (it never reaches packages/core or an Apple bundle).
import {
  stillProPriceAmount,
  stillProPriceLine,
} from "../../../../packages/ext-chromium/lib/still-pro-price.js";
import SheetSpecimen from "../SheetSpecimen.svelte";
import { accessAll, noop, settingsFor } from "../fixtures.js";
import type { BoardCase, BoardCases, FrameSpec, Rendered } from "../types.js";

const ADDRESS = "you@example.com";
// The App Store's localized price stands in as the board's sample; the Apple screens show only
// the string the host passes (props.offer.price), unchanged.
const APP_STORE_PRICE = "$9.99";
// "Synced · Today at …": a sync a few minutes ago, so the line reads as it does after a sync today.
const lastSyncedAt = () => Date.now() - 5 * 60_000;

// The Apple apps' Still Pro list: the real capability-filtered controls a host passes (no desktop
// sidebar ads on iPhone).
const PRO_CONTROLS = [
  { site: "YouTube", label: "Related videos" },
  { site: "YouTube", label: "End-of-video suggestions" },
  { site: "YouTube", label: "Autoplay prevention" },
  { site: "YouTube", label: "Comments" },
  { site: "YouTube", label: "Live chat" },
  { site: "Instagram", label: "Stories and Highlights" },
  { site: "Instagram", label: "Explore recommendations" },
  { site: "Instagram", label: "Suggested accounts" },
  { site: "Instagram", label: "Threads links" },
  { site: "Facebook", label: "Stories" },
  { site: "Facebook", label: "Video tab" },
  { site: "Facebook", label: "Desktop sidebar ads" },
];
const PHONE_CONTROLS = PRO_CONTROLS.filter(
  (c) => c.label !== "Desktop sidebar ads",
);

type Platform = "ios" | "mac";

function proScreen(platform: Platform): Rendered {
  const props: Extract<PurchaseViewProps, { host: "apple" }> = {
    host: "apple",
    controls: platform === "ios" ? PHONE_CONTROLS : PRO_CONTROLS,
    access: { state: "none", verified: true },
    channel: "ready",
    offer: { price: APP_STORE_PRICE, verified: true },
    purchase: { state: "idle" },
    onBack: noop,
    native: { verified: true, onBuy: noop, onRestore: noop },
  };
  return { component: PurchaseView, props: { ...props } };
}

type Account = "out" | "in" | "pro";

function appSettings(platform: Platform, account: Account): Rendered {
  const props: AppleSettingsProps = {
    platform,
    settings: settingsFor(),
    access: accessAll(account === "pro" ? "purchased" : "locked"),
    onGlobalChange: noop,
    onServiceChange: noop,
    onFeatureChange: noop,
    sectionMemory: { read: () => null, write: noop },
    sync:
      account === "out"
        ? { onSignIn: noop }
        : {
            account: {
              address: ADDRESS,
              confirmed: true,
              holdsPro: account === "pro",
              lastSyncedAt: lastSyncedAt(),
              status: { tone: "success", text: STRINGS.sync.synced },
              onSignOut: noop,
              onDeleteAccount: noop,
              identity: "board-613-account",
              revision: 1,
            },
          },
    pro: {
      ownership: account === "pro" ? "owned" : "none",
      channel: "ready",
      // As the Apple host passes it (apple-pro-host.ts): the card's terms line under the button.
      offer: {
        price: APP_STORE_PRICE,
        priceNote: "One-time purchase. Lifetime access.",
      },
      state: "idle",
      onBuy: noop,
      onRestore: noop,
    },
    // No `sharing`: the hosts draw their own usage switch below Help (privacyActions), which the
    // board did not change; these cases leave it out rather than draw a different card there.
    help: {
      onGuide: noop,
      onSafariSetup: noop,
      onSupport: noop,
      onPrivacy: noop,
    },
  };
  return { component: AppleSettings, props: { ...props } };
}

function browserSettings(account: Account): Rendered {
  const priceLine = stillProPriceLine();
  // The board's Settings with Still Pro shows YouTube open, with two of its extras on.
  const pro = account === "pro";
  const props: ExtensionSettingsProps = {
    settings: settingsFor(
      pro ? { values: { yt_related: true, yt_autoplay: true } } : undefined,
    ),
    access: accessAll(pro ? "purchased" : "locked"),
    onGlobalChange: noop,
    onServiceChange: noop,
    onFeatureChange: noop,
    sectionMemory: { read: () => (pro ? "youtube" : null), write: noop },
    sync:
      account === "out"
        ? { onSignIn: noop }
        : {
            account: {
              address: ADDRESS,
              identity: "board-613-account",
              revision: 1,
              confirmed: true,
              holdsPro: account === "pro",
              lastSyncedAt: lastSyncedAt(),
              status: { tone: "success", text: STRINGS.sync.synced },
              onSignOut: noop,
              onDeleteAccount: noop,
            },
          },
    // As InformationalProSettings passes it: a checkout-priced offer with the configured line.
    pro:
      account === "pro"
        ? { ownership: "owned", channel: "ready" }
        : {
            ownership: "none",
            channel: "ready",
            offer: {
              price: "",
              checkoutPriced: true,
              ...(priceLine ? { priceLine } : {}),
            },
            state: "idle",
            onSignIn: noop,
            onBuy: noop,
            onRestore: noop,
          },
    // No `sharing`: as for the Apple settings above, the host's own usage switch is left out.
    help: { onGuide: noop, onSupport: noop, onPrivacy: noop },
  };
  return { component: ExtensionSettings, props: { ...props } };
}

type Step = "email" | "code" | "price" | "waiting";

/** The panel's view of the controller for one step, as the layout harness draws it. */
function controllerFor(step: Step, host: "apple" | "browser") {
  const price = step === "price" || step === "waiting";
  const browserNotice = host === "browser" && !price;
  const priceStep: SignInPriceStep | null = price
    ? {
        ...(stillProPriceAmount() ? { price: stillProPriceAmount() } : {}),
        status: step === "waiting" ? "waiting" : "ready",
        buy: noop,
      }
    : null;
  return {
    signInOpen: !price,
    popupState: price ? "signed-in" : "signed-out",
    signInPurpose: "purchase",
    emailConsent: browserNotice ? "disclosure" : "none",
    needsEmailConsent: false,
    emailNoticeOnEmailStep: browserNotice,
    priceStep,
    canUseCode: true,
    authFlow: step === "code" ? "code-entry" : "idle",
    codeEmail: ADDRESS,
    verifyBlockRemaining: 0,
    codeErrorKind: null,
    suggestNewCode: false,
    resendCooldown: 0,
    sendBlockRemaining: 0,
    dataPermissionNotice: null,
    authError: null,
    acceptEmailConsent: noop,
    verifyCode: noop,
    resendCode: noop,
    signIn: noop,
    dismissSignIn: noop,
  };
}

function appSheet(platform: Platform, step: "email" | "code"): Rendered {
  const behind = proScreen(platform);
  return {
    component: SheetSpecimen,
    props: {
      background: behind.component,
      backgroundProps: behind.props,
      controller: controllerFor(step, "apple"),
      host: "apple",
      // AppleSettingsHost passes the purchase words and Buy without an account for a purchase.
      title: APPLE_PURCHASE_SIGN_IN_COPY.title,
      prompt: APPLE_PURCHASE_SIGN_IN_COPY.prompt,
      skip: { label: APPLE_PURCHASE_SIGN_IN_COPY.skip, onSkip: noop },
    },
  };
}

function browserSheet(step: Step): Rendered {
  // The email and code steps open from the signed-out Settings page; the price step is the same
  // panel after the sign-in completed, so Settings behind it is signed in.
  const behind = browserSettings(
    step === "email" || step === "code" ? "out" : "in",
  );
  return {
    component: SheetSpecimen,
    props: {
      background: behind.component,
      backgroundProps: behind.props,
      controller: controllerFor(step, "browser"),
      host: "browser",
    },
  };
}

function popup(kind: "chrome" | "safari-mac" | "safari-iphone"): Rendered {
  const account = {
    address: ADDRESS,
    lastSyncedAt: lastSyncedAt(),
    status: { tone: "success" as const, text: STRINGS.sync.synced },
  };
  if (kind === "safari-iphone") {
    const props: MobilePopupProps = {
      settings: settingsFor(),
      access: accessAll("locked"),
      host: "safari",
      onSeePro: noop,
      appHandoff: true,
      privacyUrl: "#",
      onGlobalChange: noop,
      onServiceChange: noop,
      onFeatureChange: noop,
      onSettings: noop,
      sectionMemory: { read: () => null, write: noop },
      account,
    };
    return { component: MobilePopup, props: { ...props } };
  }
  const props: DesktopPopupProps = {
    settings: settingsFor(),
    access: accessAll("locked"),
    // SafariV3Popup mounts the desktop popup with SAFARI_DESKTOP_POPUP_BROWSER ("Chrome"), the
    // label SAFARI_SETTINGS_LABEL and the app handoff (packages/ext-safari/lib/safari-v3.ts, not
    // imported here: it pulls the extension storage types into this harness).
    browser: "Chrome",
    privacyUrl: "#",
    onGlobalChange: noop,
    onServiceChange: noop,
    onFeatureChange: noop,
    onSettings: noop,
    onSeePro: noop,
    ...(kind === "safari-mac"
      ? { appHandoff: true, settingsLabel: "Still settings" }
      : {}),
    sectionMemory: { read: () => null, write: noop },
    account,
  };
  return { component: DesktopPopup, props: { ...props } };
}

// Review frames at the board's widths. The board draws no device chrome; these add only the
// review harness's own (a tab bar on Chrome Settings, a title bar on the Mac app).
const iphone = (h: number): FrameSpec => ({
  kind: "device",
  device: "iphoneapp",
  w: 390,
  h,
});
const mac = (h: number): FrameSpec => ({
  kind: "device",
  device: "mac",
  w: 480,
  h,
});
const tab = (h: number): FrameSpec => ({
  kind: "device",
  device: "tab",
  w: 900,
  h,
  url: "Still · Settings",
});
const POPUP_PAGE = "ui_kits/still-app/desktop-popup.html";
const safariSheet: FrameSpec = {
  kind: "device",
  device: "iphone",
  w: 390,
  h: 640,
};

const STAND_IN =
  "The shipped panel and stylesheet over the shipped screen, driven by a fixed stand-in for the controller (as the panel's layout harness and fidelity tests are).";

/** One screen in light and dark, numbered in that order. */
const screens: Omit<BoardCase, "id" | "theme">[] = [
  {
    board: "iPhone-ProOffer.dc.html",
    caption: "iPhone · Still Pro screen",
    component: "PurchaseView (apple)",
    width: 390,
    frame: iphone(844),
    render: () => proScreen("ios"),
  },
  {
    board: "Mac-ProOffer.dc.html",
    caption: "Mac · Still Pro screen",
    component: "PurchaseView (apple)",
    width: 480,
    frame: mac(820),
    render: () => proScreen("mac"),
  },
  {
    board: "Sheet-ApplePurchase.dc.html",
    caption: "iPhone · sign-in email step",
    component: "SignInSheet (apple) over PurchaseView",
    width: 390,
    frame: iphone(844),
    render: () => appSheet("ios", "email"),
    notes: STAND_IN,
  },
  {
    board: "Sheet-AppleCode.dc.html",
    caption: "iPhone · sign-in code step",
    component: "SignInSheet (apple) over PurchaseView",
    width: 390,
    frame: iphone(844),
    render: () => appSheet("ios", "code"),
    notes: STAND_IN,
  },
  {
    board: "Mac-SheetPurchase.dc.html",
    caption: "Mac · sign-in email step",
    component: "SignInSheet (apple) over PurchaseView",
    width: 480,
    frame: mac(820),
    render: () => appSheet("mac", "email"),
    notes: STAND_IN,
  },
  {
    board: "Mac-SheetCode.dc.html",
    caption: "Mac · sign-in code step",
    component: "SignInSheet (apple) over PurchaseView",
    width: 480,
    frame: mac(820),
    render: () => appSheet("mac", "code"),
    notes: STAND_IN,
  },
  {
    board: "Sheet-BrowserEmail.dc.html",
    caption: "Chrome · sign-in email step with the notice",
    component: "SignInSheet (browser) over ExtensionSettings",
    width: 900,
    frame: tab(900),
    render: () => browserSheet("email"),
    notes: STAND_IN,
  },
  {
    board: "Sheet-BrowserCode.dc.html",
    caption: "Chrome · sign-in code step",
    component: "SignInSheet (browser) over ExtensionSettings",
    width: 900,
    frame: tab(900),
    render: () => browserSheet("code"),
    notes: STAND_IN,
  },
  {
    board: "Sheet-BrowserBuy.dc.html",
    caption: "Chrome · price step",
    component: "SignInSheet (browser price step) over ExtensionSettings",
    width: 900,
    frame: tab(900),
    render: () => browserSheet("price"),
    notes: STAND_IN,
  },
  {
    board: "Sheet-BrowserWaiting.dc.html",
    caption: "Chrome · price step, waiting for checkout",
    component: "SignInSheet (browser price step) over ExtensionSettings",
    width: 900,
    frame: tab(900),
    render: () => browserSheet("waiting"),
    notes: STAND_IN,
  },
  {
    board: "Main.dc.html",
    caption: "iPhone · Settings, signed out",
    component: "AppleSettings",
    width: 390,
    frame: iphone(1120),
    render: () => appSettings("ios", "out"),
  },
  {
    board: "iPhone-SignedIn.dc.html",
    caption: "iPhone · Settings, signed in",
    component: "AppleSettings",
    width: 390,
    frame: iphone(1200),
    render: () => appSettings("ios", "in"),
  },
  {
    board: "iPhone-SignedInPro.dc.html",
    caption: "iPhone · Settings, signed in with Still Pro",
    component: "AppleSettings",
    width: 390,
    frame: iphone(1120),
    render: () => appSettings("ios", "pro"),
  },
  {
    board: "Mac-SignedOut.dc.html",
    caption: "Mac · Settings, signed out",
    component: "AppleSettings",
    width: 480,
    frame: mac(1100),
    render: () => appSettings("mac", "out"),
  },
  {
    board: "Mac-SignedIn.dc.html",
    caption: "Mac · Settings, signed in",
    component: "AppleSettings",
    width: 480,
    frame: mac(1180),
    render: () => appSettings("mac", "in"),
  },
  {
    board: "Mac-SignedInPro.dc.html",
    caption: "Mac · Settings, signed in with Still Pro",
    component: "AppleSettings",
    width: 480,
    frame: mac(1100),
    render: () => appSettings("mac", "pro"),
  },
  {
    board: "Chrome-Settings-SignedOut.dc.html",
    caption: "Chrome · Settings, signed out",
    component: "ExtensionSettings",
    width: 900,
    frame: tab(1420),
    render: () => browserSettings("out"),
  },
  {
    board: "In-Chrome-Settings.dc.html",
    caption: "Chrome · Settings, signed in",
    component: "ExtensionSettings",
    width: 900,
    frame: tab(1440),
    render: () => browserSettings("in"),
  },
  {
    board: "Chrome-Settings-SignedInPro.dc.html",
    caption: "Chrome · Settings, signed in with Still Pro",
    component: "ExtensionSettings",
    width: 900,
    frame: tab(1260),
    render: () => browserSettings("pro"),
  },
  {
    board: "Chrome-Popup-SignedIn.dc.html",
    caption: "Chrome · popup, signed in",
    component: "DesktopPopup",
    width: 380,
    frame: { kind: "popup" },
    page: POPUP_PAGE,
    render: () => popup("chrome"),
  },
  {
    board: "MacPopup-SignedIn.dc.html",
    caption: "Safari on Mac · popup, signed in",
    component: "DesktopPopup (Safari)",
    width: 380,
    frame: { kind: "popup" },
    page: POPUP_PAGE,
    render: () => popup("safari-mac"),
  },
  {
    board: "Safari-Popup-SignedIn.dc.html",
    caption: "Safari on iPhone · Still menu, signed in",
    component: "MobilePopup (Safari)",
    width: 390,
    frame: safariSheet,
    page: "ui_kits/still-app/d02-mobile-popup.html",
    render: () => popup("safari-iphone"),
  },
];

const cases: BoardCase[] = screens.flatMap((s, i) =>
  (["light", "dark"] as const).map((theme, k) => ({
    ...s,
    id: `b613-${String(i * 2 + k + 1).padStart(2, "0")}`,
    theme,
  })),
);

export const BOARD_613: BoardCases = {
  board: "Still Pro purchase flow review board (#613, 8 Dec 2026)",
  // Its review chrome styles the iPhone, Mac and tab device frames, as for the D18 cases.
  page: "ui_kits/still-app/d18-purchase.html",
  cases,
};
