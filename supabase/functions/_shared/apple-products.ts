// The App Review verifier accepts the same signed products as the store. The backup
// trial has a separate authenticated redemption path and is never a device proof.
export const APPLE_REVIEW_PRODUCTS = [
  "still_pro_v3", "still_pro_monthly", "still_pro_yearly", "still_pro_trial_30d",
] as const;
export type AppleProductId = (typeof APPLE_REVIEW_PRODUCTS)[number];
export type AppleSubscriptionId = Extract<AppleProductId, "still_pro_monthly" | "still_pro_yearly">;
export const isAppleReviewProduct = (value: unknown): value is AppleProductId =>
  APPLE_REVIEW_PRODUCTS.some(id => id === value);
export const isAppleSubscription = (value: unknown): value is AppleSubscriptionId =>
  value === "still_pro_monthly" || value === "still_pro_yearly";

/** Product and proof compatibility only. The authenticated backup route separately
 * requires the server flag, account eligibility and a canonical zero-price purchase. */
export function acceptsAppleProduct(product: unknown, schema: 1 | 2, route: "device" | "backup"): boolean {
  if (!isAppleReviewProduct(product)) return false;
  if (route === "backup") return schema === 2 && product === "still_pro_trial_30d";
  return product === "still_pro_v3" || (schema === 2 && isAppleSubscription(product));
}
