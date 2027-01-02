import type { FeatureId } from "./feature-registry.js";

export type BenefitId = FeatureId | "tiktok.all";
export type AccessState = "free" | "purchased" | "protected" | "checking" | "verification_required" | "locked" | "unsupported";
export type AccessEnvironment = "production" | "sandbox";
export type AccessKind = "paid_account" | "paid_apple_local" | "protected_local" | "protected_account";
export type AccessProvenance = "provider_verified" | "owner_attested_legacy_paid" | "legacy_free_verified" | "free_self_declaration";
export const PAID_ACCESS_WINDOW_MS = 2_592_000_000;

// Owner rule, 21 Dec 2026: everyone who has bought Still Pro (or the 1.x tier) gets every Pro
// feature, including Pro features added later. Every feature marked "pro" in the feature registry
// must be listed here; scripts/release/customer-protection.test.mjs fails otherwise.
// Compatibility trap when adding one: an app verifies that every benefit in a signed proof is in its
// own copy of this list (access-proof.ts), so an older app version rejects a proof naming a feature
// it has never heard of and its paying user loses Pro. Grant a new feature only to app versions that
// know it (or keep it out of the signed list until every supported version ships it), never by
// signing it into proofs that older versions still read.
export const STILL_PRO_V3_BENEFITS: readonly BenefitId[] = Object.freeze([
  "facebook.sponsored", "facebook.stories", "facebook.videos",
  "instagram.explore", "instagram.stories", "instagram.suggested", "instagram.threads",
  "youtube.autoplay", "youtube.comments", "youtube.endscreen", "youtube.livechat", "youtube.related",
]);

/** Supplied by packaged/verified functional policy, never by a proof/request being verified.
 * CP109's actual production snapshot is not configured by this source foundation. */
export interface ProtectedBenefitSnapshot {
  readonly product: string;
  readonly benefits: readonly BenefitId[];
}

export interface AccessClaims {
  readonly schema: 1;
  readonly issuer: "still-access";
  readonly environment: AccessEnvironment;
  readonly audience: "still-app";
  readonly kind: AccessKind;
  readonly provenance: AccessProvenance;
  readonly right: string;
  readonly holder: string;
  readonly product: string;
  readonly benefits: readonly BenefitId[];
  readonly ownership_revision: number;
  readonly verified_at: number;
  readonly expires_at?: number;
}

export interface AccessEnvelope {
  readonly payload: string;
  readonly kid: string;
  readonly alg: "ed25519";
  readonly signature: string;
}

export interface PaidAccessClock {
  readonly proofIdentity: string;
  readonly verifiedAt: number;
  readonly expiresAt: number;
  readonly issuerTimeAtReceipt: number;
  readonly wallAtReceipt: number;
  readonly highWater: number;
  readonly lastWall: number;
  readonly expired: boolean;
  readonly revoked: boolean;
  readonly paused: boolean;
}

/** Honest unsigned, nonexclusive local free protection. Never a paid/signed proof or account
 * association. A null grant preserves eligibility while CP109's actual cutoff is unavailable. */
export interface LocalProtectionRecord {
  readonly schema: 1;
  readonly provenance: "accepted_legacy_local" | "free_self_declaration";
  readonly original: { readonly firstRecordedAt: number; readonly firstRecordedAppVersion: string } | null;
  readonly grant: (ProtectedBenefitSnapshot & { readonly activatedAt: number }) | null;
}

/** A bounded resolved projection, never a transported cryptographic authority or proof. */
export interface BenefitAccessSnapshot {
  readonly schema: 1;
  readonly generation: number;
  readonly states: Readonly<Record<BenefitId, AccessState>>;
  readonly refreshAfterMs: number | null;
  /** Display only. Dated terms carry the signed end in epoch milliseconds. */
  readonly term?: AccessTerm | null;
  readonly endsAt?: number | null;
  /** A fresh, session-scoped offer from the authenticated host. Never grants access. */
  readonly offer?: AccountOfferFacts;
  /** Only independently verified permanent local protection, never account-scoped grants. */
  readonly independentProtection: readonly BenefitId[];
  /**
   * ISS-0105 (owner, 22 Oct), display only: it authorizes nothing. True only when native verified
   * the signed-in account's own Still Pro proof (StillKit `accountHoldsStillPro`, the twin of the
   * app's `readAccountHeldPro`), so a Safari surface may say "Still Pro User". A parsed snapshot
   * always carries it; snapshots resolved in TypeScript and older native records leave it out,
   * which means false.
   */
  readonly accountHoldsPro?: boolean;
  /**
   * The account `accountHoldsPro` is about, or null when it is false. A reader shows "Still Pro
   * User" only for the account it displays right now, so a snapshot kept across an account switch
   * can never put one account's tag beside another's address.
   */
  readonly accountHoldsProFor?: string | null;
}

/** Only an explicit schema-2 request opts into dated access. Legacy verifiers keep AccessClaims. */
export type AccessTerm = "lifetime" | "trial" | "subscription";
export interface AccessClaimsV2 extends Omit<AccessClaims, "schema" | "kind" | "provenance" | "expires_at"> {
  readonly schema: 2;
  readonly kind: "paid_account" | "paid_apple_local" | "trial_account" | "subscription_account" | "subscription_apple_local";
  readonly provenance: "provider_verified" | "server_trial";
  readonly term: AccessTerm;
  readonly expires_at: number;
}

export interface AccountOfferFacts {
  readonly apple_backup_trial_enabled: boolean;
  readonly trial: "never" | "running" | "used" | "unavailable";
  readonly subscription: {
    readonly store: "apple" | "web";
    readonly term: "monthly" | "yearly";
    readonly expires_at: number;
    readonly auto_renew: boolean;
    readonly billing_retry: boolean;
  } | null;
}
