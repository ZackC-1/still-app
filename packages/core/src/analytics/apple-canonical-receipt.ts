import { OFFER_ANALYTICS_ENABLED, validateEvent, type AnalyticsEventProps } from "./events.js";

/** Server-authored facts only. These are never accepted by ordinary track()/message producers. */
export interface AppleCanonicalReceipt {
  readonly uuid: string;
  readonly event: "purchase_recorded" | "purchase_refunded";
  readonly timestamp: string;
  readonly properties: {
    readonly product: "still-pro-v3";
    readonly purchase_origin: "app_store" | "mac_app_store";
    readonly term?: NonNullable<AnalyticsEventProps<"purchase_recorded">["term"]>;
  };
}
export function readAppleCanonicalPayload(value: unknown): AppleCanonicalReceipt | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (
    Object.keys(v).sort().join(",") !== "event,properties,timestamp,uuid" ||
    !["purchase_recorded", "purchase_refunded"].includes(v.event as string) ||
    typeof v.uuid !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      v.uuid,
    ) ||
    typeof v.timestamp !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v.timestamp) ||
    !Number.isFinite(Date.parse(v.timestamp)) ||
    !v.properties ||
    typeof v.properties !== "object" ||
    Array.isArray(v.properties)
  )
    return null;
  const p = v.properties as Record<string, unknown>;
  if (
    (OFFER_ANALYTICS_ENABLED
      ? !validateEvent(v.event, p)
      : Object.keys(p).sort().join(",") !== "product,purchase_origin" || p.product !== "still-pro-v3") ||
    !["app_store", "mac_app_store"].includes(p.purchase_origin as string)
  )
    return null;
  return value as AppleCanonicalReceipt;
}

/** A schema belongs to the enclosing response. Retries receive an already-unwrapped event. */
export function readAppleCanonicalReceipt(value: unknown, schema?: 1 | 2): AppleCanonicalReceipt | null {
  if (schema === 2 && !OFFER_ANALYTICS_ENABLED) return null;
  const receipt = readAppleCanonicalPayload(value);
  if (schema !== undefined && receipt?.event === "purchase_recorded" &&
      Object.hasOwn(receipt.properties, "term") !== (schema === 2)) return null;
  return receipt;
}
