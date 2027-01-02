import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { ExportRight, ExportStore } from "./user-store.ts";

// Service-role UserStore for the account functions (U15). delete-user needs admin to remove the
// auth.users row; the cascade FKs then drop the profile + entitlement. Reads are filtered by the
// caller's UUID (taken from the verified JWT in the handler), never trusting client input.

export class SupabaseUserStore implements ExportStore {
  private readonly admin: SupabaseClient;

  constructor(url: string, serviceRoleKey: string) {
    this.admin = createClient(url, serviceRoleKey, { auth: { persistSession: false } });
  }

  async deleteUser(userId: string): Promise<void> {
    // GoTrue admin methods resolve with an `error` object rather than throwing — an unchecked call
    // would report a *failed* deletion as success, signing the user out while their account still
    // exists (a real GDPR/5.1.1 hole). Surface failures; tolerate "already gone" (404) for idempotency.
    // Migration 0013 cascades account counters and cleans pre-account email counters inside the
    // auth deletion transaction. A cleanup failure must fail this call; never clean up afterward,
    // when the caller may already have lost the identity needed to retry.
    const { error } = await this.admin.auth.admin.deleteUser(userId, false);
    if (error && error.status !== 404) throw error;
  }

  async getProfile(userId: string): Promise<unknown | null> {
    const { data, error } = await this.admin.from("profiles").select("settings, updated_at").eq("id", userId).maybeSingle();
    if (error) throw error;
    return data ?? null;
  }

  async getEntitlement(userId: string): Promise<unknown | null> {
    const { data, error } = await this.admin
      .from("entitlements")
      .select("still_sync, source, updated_at")
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw error;
    return data ?? null;
  }

  async getRights(userId: string): Promise<readonly ExportRight[]> {
    const { data, error } = await this.admin.rpc("export_account_rights", { p_holder: userId });
    if (error) throw error;
    if (data?.holder !== userId || !Array.isArray(data.rights) || !data.rights.every(isExportRight)) {
      throw new Error("Invalid account rights export");
    }
    return data.rights;
  }
}

// Do not forward any new RPC fields (especially transaction keys) without a privacy review.
function isExportRight(value: unknown): value is ExportRight {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 8) return false;
  const row = value as Record<string, unknown>;
  if ((row.environment !== "sandbox" && row.environment !== "production") || typeof row.active !== "boolean") return false;
  const paid = row.provider_source === "apple" || row.provider_source === "revenuecat";
  const dated = typeof row.expires_at === "number" && Number.isSafeInteger(row.expires_at) && row.expires_at > 0;
  if (row.term === "subscription") return paid && dated && typeof row.auto_renew === "boolean" &&
    typeof row.billing_retry === "boolean" && (row.provider_product === "still_pro_monthly" || row.provider_product === "still_pro_yearly");
  if (row.auto_renew !== null || row.billing_retry !== null) return false;
  if (row.term === "trial") return dated && row.provider_source === "still" && row.provider_product === "still_pro_v3";
  return row.term === "lifetime" && paid && row.expires_at === null &&
    (row.provider_product === "still_pro_v3" || row.provider_product === "still_sync");
}
