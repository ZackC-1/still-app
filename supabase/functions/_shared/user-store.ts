// User-data access for the account functions (U15). delete-user legitimately needs admin power
// (deleting the auth.users row, which cascades to profile + entitlement); export reads the caller's
// own rows. The interface is what handlers depend on so tests can inject a mock.

export interface UserStore {
  /** Delete the auth user (cascades to profile + entitlement). Idempotent. */
  deleteUser(userId: string): Promise<void>;
  getProfile(userId: string): Promise<unknown | null>;
  getEntitlement(userId: string): Promise<unknown | null>;
}

/** Export includes past and present terms. No proof, transaction key or detached row belongs here. */
export interface ExportRight {
  readonly environment: "sandbox" | "production";
  readonly provider_source: "apple" | "revenuecat" | "still";
  readonly provider_product: "still_sync" | "still_pro_v3" | "still_pro_monthly" | "still_pro_yearly";
  readonly term: "trial" | "lifetime" | "subscription";
  readonly expires_at: number | null;
  readonly auto_renew: boolean | null;
  readonly billing_retry: boolean | null;
  readonly active: boolean;
}

export interface ExportStore extends UserStore {
  getRights(userId: string): Promise<readonly ExportRight[]>;
}
