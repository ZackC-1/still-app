// The shared sign-in panel rendered alone, for layout measurements a DOM without layout cannot make
// (sign-in-sheet-layout.spec.ts). Each step is drawn from a fixed stand-in for the controller, as
// the panel's own fidelity tests do; the panel itself and its stylesheet are the shipped ones.
import "../../../packages/core/src/ui/tokens.css";
import { mount, tick } from "svelte";
import SignInSheet from "../../../packages/core/src/ui/components/SignInSheet.svelte";

declare global {
  interface Window {
    __ready?: boolean;
  }
}

const params = new URL(location.href).searchParams;
const step = params.get("step") ?? "email";
const host = params.get("host") === "apple" ? "apple" : "browser";
const purchase = params.get("purpose") !== "sync";
const browserNotice = host === "browser" && purchase;
const theme = params.get("theme");
if (theme) document.documentElement.dataset.theme = theme;

const noop = () => {};
const controller = {
  signInOpen: step !== "price",
  popupState: step === "price" ? "signed-in" : "signed-out",
  signInPurpose: purchase ? "purchase" : "sync",
  emailConsent: browserNotice ? "disclosure" : "none",
  needsEmailConsent: false,
  emailNoticeOnEmailStep: browserNotice,
  priceStep:
    step === "price"
      ? { price: params.get("price") ?? "$9.99", status: params.get("status") ?? "ready", buy: noop }
      : null,
  canUseCode: true,
  authFlow: step === "code" ? "code-entry" : "idle",
  codeEmail: params.get("address") ?? "you@example.com",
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

mount(SignInSheet, {
  target: document.getElementById("root")!,
  props: {
    controller: controller as never,
    onDismiss: noop,
    host,
    ...(host === "apple" && purchase && step !== "price"
      ? {
          title: "Sign In to get Still Pro",
          prompt: "Enter your email to get a 6‑digit sign-in code.",
          skip: { label: "Buy without an account", onSkip: noop },
        }
      : {}),
  },
});
await tick();
await document.fonts.ready;
window.__ready = true;
