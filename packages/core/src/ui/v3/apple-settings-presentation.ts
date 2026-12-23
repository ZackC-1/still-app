import type { Snippet } from "svelte";
import type { DesktopPopupProps } from "./presentation.js";
import type {
  SyncCardProps,
  ProOfferCardProps,
  RestoreStatusCardProps,
  AccountLinkCardProps,
  SharingCardProps,
} from "./extension-settings-presentation.js";

/** Supplied trusted native offer/ports; optional sync identity never authorizes purchase. */
export interface NativeProOfferCardProps extends Omit<
  ProOfferCardProps,
  "confirmedAccount" | "onSignIn" | "offer" | "plans"
> {
  plans?: import("./offer-presentation.js").OfferPresentation;
  offer?: { price: string; priceNote?: string };
  /** Signed local fulfillment is pending; recovery is separate from a new acquisition. */
  verificationRequired?: boolean;
  /** With a failed state: the App Store never started this purchase, so nothing was charged. */
  notCharged?: boolean;
  /** ISS-0132: signed out with a historical purchase. The card shows only "Bought Still Pro
   * before? Sign in to restore it." and a Sign in button that calls this; no Get Still Pro, no
   * Restore purchase. */
  onSignInToRestore?: () => void;
}

type AppleSettingsAccount = Omit<
  NonNullable<SyncCardProps["account"]>,
  // The shared card's later optional fields are restated here with the native contract.
  "onDeleteAccount" | "address" | "identity" | "revision"
> & { address: string } & (
    | {
        onDeleteAccount?: undefined;
        identity?: string;
        revision?: string | number;
      }
    | {
        onDeleteAccount?: () => void;
        /** Stable actual account identity, never inferred from its address. */
        identity: string;
        /** Nonreused session/destructive epoch; advance on reauthentication or replacement. */
        revision: string | number;
      }
  );

export interface AppleSettingsProps extends Pick<
  DesktopPopupProps,
  | "settings"
  | "access"
  | "onGlobalChange"
  | "onServiceChange"
  | "onFeatureChange"
  | "sectionMemory"
  | "proInterest"
  | "services"
  | "features"
  | "labels"
  | "commandsDisabled"
> {
  platform: "ios" | "mac";
  /**
   * True only after a setup read confirmed iPhone/iPad (`platform` starts as "ios" before any
   * read, so it cannot say this). Unread since 12 Oct 2026: no Still Pro copy states a number of
   * extras (owner rule).
   */
  phone?: boolean;
  sync: Omit<SyncCardProps, "account"> & {
    account?: AppleSettingsAccount;
  };
  /**
   * Absent while no trusted paid producer is supplied; never fabricate an offer. The held
   * flags are not caller inputs: AppleSettings takes `accessChecking` (any Pro row "checking")
   * and `accessVerify` (any Pro row "verification_required") from `proAccessHolds` of the
   * access verdict, plus `accessHeld`/`restoreHeld` from rights not known missing and Restore.
   */
  pro?: Omit<
    NativeProOfferCardProps,
    "accessHeld" | "accessChecking" | "accessVerify" | "restoreHeld"
  >;
  restore?: RestoreStatusCardProps;
  /**
   * Free-period Restore (owner decision 17): a plain "Restore purchase" link for past purchasers,
   * shown only while the compiled paid flag (PAID_TIER_ENABLED) is off and no paid producer
   * (`pro`) is supplied; the Still Pro card carries its own Restore otherwise. Never a Buy, a
   * price or an offer.
   */
  onRestore?: () => void;
  link?: AccountLinkCardProps;
  /** Eligibility is supplied only for a later ordinary visit, never inferred from buying. Signed
   * out it reads "Sign in to keep Still Pro with your account." (Sign in / Not now); with
   * `signedIn` it reads "Link Still Pro to your account" (Link / Not now), the offer a plain
   * sign-in leaves an accountless holder with (ISS-0076). Both run the explicit link, which ends in
   * the `link` confirmation; the offer yields to that card. */
  linkInvitation?: {
    eligibleLaterVisit: boolean;
    signedIn?: boolean;
    onLink?: () => void;
    onDismiss?: () => void;
  };
  sharing?: SharingCardProps;
  /** Existing real privacy actions when no genuine combined-consent producer is supplied. */
  privacyActions?: Snippet;
  /** TODO: exact iOS/macOS setup wording/action must come from the approved host. */
  setup?: {
    title: string;
    detail: string;
    steps: readonly string[];
    actionLabel: string;
    onAction?: () => void;
  };
  /** TODO: approved guide/support/privacy destinations belong to host integration. */
  help: {
    onGuide?: () => void;
    /** "Safari setup" (ISS-0075): the app's native "Turn on Still in Safari" sheet. */
    onSafariSetup?: () => void;
    onSupport?: () => void;
    onPrivacy?: () => void;
  };
}
