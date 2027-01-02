import { readAccessProductMappings } from "../_shared/revenuecat-access.ts";

// Reconcile can restore the configured subset. A *new* production trial must also
// establish that no past purchase has been omitted from the provider lookup.
export function trialProductMappings(json: string, price: string, retired: string) {
  const products = readAccessProductMappings(json, price, retired);
  const has = (store: string, sku: string) => products?.some(p => p.store === store && p.store_identifier === sku);
  return /^price_[A-Za-z0-9]{1,200}$/.test(price) && has("stripe", price) && has("app_store", "still_pro_v3") &&
    has("app_store", "still_sync") && has("rc_billing", "still_sync_web") ? products : null;
}
