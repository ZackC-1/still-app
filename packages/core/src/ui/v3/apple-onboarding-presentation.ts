import type {
  OperationStatus,
  SharingCardProps,
} from "./extension-settings-presentation.js";

/** Actual caller acknowledgement; a requested choice alone is never saved. */
export type OnboardingConsent = Pick<
  SharingCardProps,
  "purposes" | "purposesVerified" | "onShare" | "onDecline"
> &
  (
    | { status: "saved"; choice: "on" | "off"; operation?: OperationStatus }
    | {
        status: "unasked" | "saving" | "failed";
        choice?: "on" | "off";
        operation?: OperationStatus;
      }
  );

export interface AppleOnboardingProps {
  step: 1 | 2 | 3;
  platform: "ios" | "mac";
  onBack?: () => void;
  onContinue?: () => void;
  setup?: {
    steps: readonly string[];
    actionLabel: string;
    onOpen?: () => void;
  };
  /** Only trusted macOS host observations can display confirmed enablement. */
  detection?: { state: "waiting" | "on"; verified: boolean };
  /** iOS user assertion, separate from actual native extension confirmation. */
  onAssertEnabled?: () => void;
  onDoLater?: () => void;
  offer?: {
    onTryFree: () => void;
    onSeePlans: () => void;
    disabled: boolean;
  };
  /** Both placements, including an assigned holdout, report after the last step mounts. */
  onSetupShown?: () => void;
  onOpenSafari?: () => void;
  onGoToSettings?: () => void;
  /** Step 3 only: the actual outcome of finishing setup, e.g. a failure with a retry action. */
  completion?: OperationStatus;
}
