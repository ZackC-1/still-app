import type { AppleOnboardingProps } from "./apple-onboarding-presentation.js";
import {
  boundedNativeRead,
  NATIVE_READ_DEADLINE_MS,
  type OnboardingStateReply,
  type SafariSetupObservation,
} from "../../native/bridge.js";

// Host logic for the D12 Apple onboarding (AppleOnboarding.svelte) inside the Apple app's web view.
// Framework-free: it turns native bridge results into the component's props and ports, and reports
// every change through `onChange`. The native OnboardingGate stays the one authority:
//
//   • Visible only when `onboardingState` says `shouldShow: true`. A timeout, a malformed reply or
//     no native host keeps it hidden (the native gate is untouched, so it shows on a later launch).
//   • Setup status comes from `observeSafariSetup` under a deadline. Only a macOS "enabled" is a
//     positive signal; onboarding never claims the extension is on for iOS.
//   • Completion calls `completeOnboarding` once per gesture and reports done only after the native
//     gate confirmed it; a refusal, failure or timeout keeps onboarding visible so the user can retry.
//   • Leaving the app goes only through caller-supplied ports: the setup button opens this
//     platform's enable location from the tap, and "Open Safari" opens Safari only after the gate
//     confirmed completion. A destination the caller cannot reach stays disabled.
//   • Setup never asks for usage sharing. A consented E1 assignment can hide the offer, but
//     missing flags or an unavailable consent check leave the default setup intact.

export type SetupOfferVariant = "control" | "holdout";

export interface AppleSetupOffer {
  readonly completeBeforeAction?: boolean;
  readonly onEnterSetup?: () => void;
  readonly onTryFree: () => void;
  readonly onSeePlans: () => void;
  /** An absent assignment is the default experience and never counts as an exposure. */
  readonly variant?: SetupOfferVariant;
  readonly usageAllowed?: () => boolean;
  readonly onExposed?: (variant: SetupOfferVariant) => void;
}

export interface AppleOnboardingHostBridge {
  onboardingState(): Promise<OnboardingStateReply | null>;
  completeOnboarding(): Promise<boolean>;
  observeSafariSetup(): Promise<SafariSetupObservation | null>;
}

export type AppleOnboardingDestination = "safari" | "settings";

export interface AppleOnboardingHostDeps {
  readonly bridge: AppleOnboardingHostBridge;
  /** Opens this platform's enable location (Safari's Extensions settings on macOS, Still's page
   * in the Settings app on iOS), called synchronously from the tap. Absent → the setup button
   * renders disabled. */
  readonly openSetup?: (location: SafariSetupObservation["enableLocation"]) => void;
  /** Opens Safari, called synchronously once the native gate confirmed an "Open Safari"
   * completion and before `onDone`. Only meaningful where "safari" is a reachable destination. */
  readonly openSafari?: () => void;
  readonly offer?: AppleSetupOffer;
  /** Called once, only after the native gate confirmed completion. */
  readonly onDone: (destination: AppleOnboardingDestination) => void;
  /** The final destinations this host can actually reach (default: both), fixed or per platform
   * (known once the native gate answered). A destination left out renders its button disabled and
   * can never complete, so no button promises a place that nothing opens. */
  readonly destinations?:
    | readonly AppleOnboardingDestination[]
    | ((platform: AppleOnboardingProps["platform"]) => readonly AppleOnboardingDestination[]);
  readonly onChange?: (view: AppleOnboardingHostView) => void;
  /** Native read/complete deadline. */
  readonly deadlineMs?: number;
}

export type AppleOnboardingCompletion = "idle" | "saving" | "failed";

export type AppleOnboardingHostView =
  | { readonly visible: false; readonly done: boolean }
  | {
      readonly visible: true;
      readonly props: AppleOnboardingProps;
      readonly completion: AppleOnboardingCompletion;
    };

export interface AppleOnboardingHost {
  readonly view: AppleOnboardingHostView;
  /** Ask the native gate once whether to show onboarding. */
  start(): Promise<void>;
  /** Re-read Safari setup (e.g. when the app returns to the foreground). Also rechecks consent for a holdout. */
  refreshSetup(): Promise<void>;
  /** Stop applying late results and ignore further gestures. */
  dispose(): void;
}

type Platform = AppleOnboardingProps["platform"];

/** iOS 18 moved Safari under Apps. The Settings card only appears on iOS 26.2+
 * or macOS. Onboarding passes the actual version for older iPhones and iPads. */
export function setupSteps(
  platform: Platform,
  osMajorVersion = 18,
): readonly string[] {
  if (platform === "mac")
    return [
      "Open Safari, then Settings, then Extensions.",
      "Turn on Still.",
      "Allow it on YouTube, Instagram, Facebook and TikTok.",
    ];
  return [
    "Open the Settings app.",
    osMajorVersion >= 18
      ? "Go to Apps, then Safari, then Extensions."
      : "Go to Safari, then Extensions.",
    "Turn on Still and allow it on YouTube, Instagram, Facebook and TikTok.",
  ];
}

/** The step-2 button, named for where each platform's enable location actually opens. */
export function setupActionLabel(platform: Platform): string {
  return platform === "mac" ? "Open Safari Settings" : "Open Settings";
}

/** Only a trusted macOS "enabled" shows Still as on. "Waiting" is shown only after the user opened
 * the setup location and macOS reported the extension off. iOS never gets a detection. */
export function setupDetection(
  platform: Platform,
  observation: SafariSetupObservation | null,
  setupOpened: boolean,
): AppleOnboardingProps["detection"] {
  if (platform !== "mac" || observation?.platform !== "macos") return undefined;
  if (observation.extensionStatus === "enabled")
    return { state: "on", verified: true };
  if (observation.extensionStatus === "disabled" && setupOpened)
    return { state: "waiting", verified: true };
  return undefined;
}

export const COMPLETION_FAILED_TEXT = "We couldn’t finish setup.";
export const RETRY_LABEL = "Try again";

export function createAppleOnboardingHost(
  deps: AppleOnboardingHostDeps,
): AppleOnboardingHost {
  const deadline = deps.deadlineMs ?? NATIVE_READ_DEADLINE_MS;
  let started = false;
  let disposed = false;
  let visible = false;
  let done = false;
  let platform: Platform = "ios";
  let osMajorVersion = 0;
  let step: AppleOnboardingProps["step"] = 1;
  let observation: SafariSetupObservation | null = null;
  let setupOpened = false;
  let setupGeneration = 0;
  let exposed = false;
  let completion: AppleOnboardingCompletion = "idle";
  let lastDestination: AppleOnboardingDestination = "safari";
  const destinations = deps.destinations ?? ["safari", "settings"];
  /** The one reachability rule: props expose a destination's port, and complete() accepts it,
   * only through this. */
  const reachable = (destination: AppleOnboardingDestination): boolean =>
    (typeof destinations === "function" ? destinations(platform) : destinations).includes(
      destination,
    );
  let view: AppleOnboardingHostView = { visible: false, done: false };

  const emit = (): void => {
    view = visible
      ? { visible: true, props: props(), completion }
      : { visible: false, done };
    deps.onChange?.(view);
  };

  const active = (): boolean => !disposed && visible;
  const busy = (): boolean => completion === "saving";
  const macOn = (): boolean =>
    setupDetection(platform, observation, setupOpened)?.state === "on";

  const goTo = (next: AppleOnboardingProps["step"]): void => {
    if (step === 2 && next !== 2) setupGeneration += 1; // a late read can't land on another step
    if (next !== step) completion = "idle"; // a failure belongs to the attempt it reported
    step = next;
    if (next === 2) {
      observation = null;
      void readSetup();
    }
    emit();
  };

  async function readSetup(): Promise<void> {
    if (!active()) return;
    if (step === 3 && assignment === "holdout") emit();
    if (step !== 2) return;
    const generation = ++setupGeneration;
    const result = await boundedNativeRead(
      () => deps.bridge.observeSafariSetup(),
      null,
      deadline,
    );
    if (!active() || step !== 2 || generation !== setupGeneration) return;
    observation = result;
    emit();
  }

  function back(): void {
    if (!active() || busy() || step === 1) return;
    goTo(step === 3 ? 2 : 1);
  }

  function continueStep(): void {
    if (!active() || busy()) return;
    if (step === 1) goTo(2);
    else if (step === 2 && macOn()) goTo(3);
  }

  function openSetup(): void {
    if (!active() || step !== 2 || macOn() || !deps.openSetup) return;
    setupOpened = true;
    deps.openSetup(platform === "mac" ? "safariExtensionSettings" : "settingsAppStillPage");
    emit();
  }

  function leaveSetup(): void {
    if (active() && step === 2) goTo(3);
  }

  let afterCompletion: (() => void) | undefined;
  function complete(destination: AppleOnboardingDestination, then?: () => void): void {
    if (!active() || step !== 3 || busy() || !reachable(destination)) return;
    afterCompletion = then;
    lastDestination = destination;
    completion = "saving";
    emit();
    void boundedNativeRead(
      () => deps.bridge.completeOnboarding(),
      false,
      deadline,
    ).then((ok) => {
      if (disposed) return;
      if (ok !== true) {
        completion = "failed";
        emit();
        return;
      }
      completion = "idle";
      visible = false;
      done = true;
      if (destination === "safari") deps.openSafari?.();
      const action = afterCompletion;
      afterCompletion = undefined;
      action?.();
      emit();
      deps.onDone(destination);
    });
  }

  // Keep the assignment stable across retries, foreground changes and Back. Read it only
  // once the final screen is reached. A revoked consent always restores the normal card.
  let assignment: SetupOfferVariant | null | undefined;
  function setupOffer(): Pick<AppleOnboardingProps, "offer" | "onSetupShown"> {
    const offer = deps.offer;
    if (!offer || step !== 3) return {};
    try {
      if (!offer.usageAllowed?.()) assignment = null;
      else if (assignment === undefined) {
        const variant = offer.variant;
        assignment = variant === "holdout" || variant === "control" ? variant : null;
      }
    } catch {
      assignment = null;
    }
    const variant = assignment;
    const onSetupShown = () => {
      if (!active() || step !== 3 || exposed || !variant) return;
      exposed = true;
      try {
        if (offer.usageAllowed?.()) offer.onExposed?.(variant);
      } catch { /* Measuring a placement must never interrupt setup. */ }
    };
    if (variant === "holdout") return { onSetupShown };
    const act = (action: () => void) => {
      if (!active() || step !== 3 || busy()) return;
      if (offer.completeBeforeAction) complete("settings", action);
      else action();
    };
    return {
      onSetupShown,
      offer: {
        disabled: busy(),
        onTryFree: () => act(offer.onTryFree),
        onSeePlans: () => act(offer.onSeePlans),
      },
    };
  }

  function props(): AppleOnboardingProps {
    const idle = !busy();
    return {
      step,
      ...setupOffer(),
      platform,
      onBack: step > 1 && idle ? back : undefined,
      onContinue: idle ? continueStep : undefined,
      setup: {
        steps: setupSteps(platform, osMajorVersion),
        actionLabel: setupActionLabel(platform),
        onOpen: deps.openSetup ? openSetup : undefined,
      },
      detection: setupDetection(platform, observation, setupOpened),
      onAssertEnabled: platform === "ios" ? leaveSetup : undefined,
      onDoLater: platform === "mac" ? leaveSetup : undefined,
      onOpenSafari:
        idle && reachable("safari") ? () => complete("safari") : undefined,
      onGoToSettings:
        idle && reachable("settings") ? () => complete("settings") : undefined,
      completion:
        completion === "failed"
          ? {
              tone: "failed",
              text: COMPLETION_FAILED_TEXT,
              actionLabel: RETRY_LABEL,
              onAction: () => complete(lastDestination, afterCompletion),
            }
          : undefined,
    };
  }

  return {
    get view() {
      return view;
    },
    async start() {
      if (started || disposed) return;
      started = true;
      const reply = await boundedNativeRead(
        () => deps.bridge.onboardingState(),
        null,
        deadline,
      );
      if (disposed) return;
      if (reply?.ok !== true || reply.shouldShow !== true) {
        emit();
        return;
      }
      platform = reply.platform === "macos" ? "mac" : "ios";
      osMajorVersion = reply.osMajorVersion;
      visible = true;
      try { deps.offer?.onEnterSetup?.(); } catch { /* Optional assignment cannot block setup. */ }
      step = 1;
      emit();
    },
    refreshSetup: readSetup,
    dispose() {
      disposed = true;
      setupGeneration += 1;
    },
  };
}

/** The two screens the Apple app's entry can put in its one mount point. */
export interface AppleOnboardingScreens {
  /** Mount the onboarding for a visible host. `watch` delivers every later view change and
   * returns its own unsubscribe. Returns an unmount. */
  showOnboarding(
    host: AppleOnboardingHost,
    watch: (listener: (view: AppleOnboardingHostView) => void) => () => void,
  ): () => void;
  /** Mount settings. Called at most once. */
  showSettings(): void;
}

/** The app entry's order: onboarding first, and only when the one native gate hands it to the web
 * view (`shouldShow === true`); settings otherwise, or after the gate confirmed completion. A
 * hidden reply, a timeout or no native host goes straight to settings and leaves the gate
 * untouched, so the presenter the native side chose stays the
 * only one. Settings mount in place, never through a reload, so finishing cannot loop. */
export async function runAppleOnboardingFirst(
  deps: Omit<AppleOnboardingHostDeps, "onDone" | "onChange">,
  screens: AppleOnboardingScreens,
): Promise<"onboarding" | "settings"> {
  const listeners = new Set<(view: AppleOnboardingHostView) => void>();
  let settingsShown = false;
  let unmountOnboarding: (() => void) | undefined;
  const showSettings = (): void => {
    if (settingsShown) return;
    settingsShown = true;
    listeners.clear();
    host.dispose();
    const unmount = unmountOnboarding;
    unmountOnboarding = undefined;
    unmount?.();
    screens.showSettings();
  };
  const host = createAppleOnboardingHost({
    ...deps,
    onChange: (view) => {
      for (const listener of [...listeners]) listener(view);
    },
    onDone: showSettings,
  });
  await host.start();
  if (!host.view.visible) {
    showSettings();
    return "settings";
  }
  try {
    unmountOnboarding = screens.showOnboarding(host, (listener) => {
      if (settingsShown) return () => {};
      listeners.add(listener);
      return () => void listeners.delete(listener);
    });
  } catch (error) {
    // A screen that cannot mount must not leave the app blank. The gate stays incomplete, so the
    // onboarding is offered again on the next launch.
    showSettings();
    throw error;
  }
  return "onboarding";
}
