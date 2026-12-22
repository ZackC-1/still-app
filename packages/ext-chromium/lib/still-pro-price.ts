// The Chrome/Firefox Still Pro card's price line (owner, 21 Oct 2026): "$9.99 · one-time" under
// Get Still Pro. Browser builds only, never shared core: no web price may reach an Apple-target
// bundle (3.1.3 anti-steering; see LEGACY_WEB_DISPLAY_PRICE in purchase-wiring.ts). Only the paid
// Settings page's page-lived Pro flow (browser-pro-page.svelte.ts, loaded in paid-tier builds)
// reads it, for the card's line and for the price step it hands the sign-in panel (#613 D).

/** The one build setting for the web price label: lib/still-pro-web-price.json (minor units). */
import WEB_OFFER_PRICE_CONFIG from "./still-pro-web-price.json";

/** The reviewed sales offer ids (shared-types' SALES_OFFERS). Restated here, not imported: only the
 * remote policy's evaluator and runtime may import its grammar (a dormancy test in core pins that);
 * lib/__tests__/still-pro-price.test.ts pins the two lists equal. */
export type SalesOffer = "still-pro-v3";

/** A price in the currency's minor unit (cents for USD), so no float ever reaches the display. */
export interface OfferPrice {
  /** ISO 4217 code, upper case. */
  readonly currency: string;
  readonly amountMinor: number;
}

const SALES_OFFER_IDS: readonly SalesOffer[] = ["still-pro-v3"];

/** Reads the build setting. An entry that is not exactly { currency, amountMinor } with an upper-case
 * ISO code and a positive whole minor amount becomes null, so the card shows no price line rather than
 * a wrong one. Exported for its tests. */
export function readWebOfferPrices(config: unknown): Readonly<Record<SalesOffer, OfferPrice | null>> {
  const entries = SALES_OFFER_IDS.map((offer): [SalesOffer, OfferPrice | null] => {
    const value = config !== null && typeof config === "object" && !Array.isArray(config) &&
      Object.prototype.hasOwnProperty.call(config, offer) ? (config as Record<string, unknown>)[offer] : null;
    if (value === null || typeof value !== "object" || Array.isArray(value)) return [offer, null];
    const { currency, amountMinor, ...rest } = value as Record<string, unknown>;
    return typeof currency === "string" && /^[A-Z]{3}$/.test(currency) && typeof amountMinor === "number" &&
      Number.isSafeInteger(amountMinor) && amountMinor > 0 && Object.keys(rest).length === 0
      ? [offer, Object.freeze({ currency, amountMinor })] : [offer, null];
  });
  return Object.freeze(Object.fromEntries(entries) as Record<SalesOffer, OfferPrice | null>);
}

/**
 * The price of each reviewed sales offer (shared-types' SALES_OFFERS), keyed
 * by the offer id the remote sales policy may name. `null` shows no price line.
 *
 * The amount comes from one build setting, lib/still-pro-web-price.json, not from code. It must equal
 * the server's STRIPE_PRICE_AMOUNT_MINOR (the amount every new web checkout charges, which Stripe
 * Checkout itself shows before payment). For a price increase, release the new label before the server
 * switches; for a decrease, switch first (the deploy's purchase gate fails a server amount above this
 * label); see docs/release/purchase-routes-and-secrets.md. Why a build setting and not the server: the remote
 * sales policy grammar is closed and carries no prices, and shipped extensions refuse a policy with an
 * unknown field, so a price there would stop sales on every released version. Released extensions keep
 * showing the label they were built with until they update.
 */
export const STILL_PRO_WEB_OFFER_PRICES: Readonly<Record<SalesOffer, OfferPrice | null>> = readWebOfferPrices(WEB_OFFER_PRICE_CONFIG);

/**
 * The amount alone, "$9.99", for the Chrome and Firefox price step after a purchase sign-in (#613
 * D). Undefined for anything that is not a usable price, so the step shows its terms alone rather
 * than a placeholder or a wrong number. The card's line below is built on it.
 */
export function formatPriceAmount(price: OfferPrice | null | undefined): string | undefined {
  if (!price || !/^[A-Z]{3}$/.test(price.currency)) return undefined;
  const { amountMinor } = price;
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return undefined;
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: price.currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amountMinor / 100);
  } catch {
    return undefined;
  }
}

/**
 * The one formatting rule for the card's price line: "$9.99 · one-time" (a spaced U+00B7 middle
 * dot). Undefined for anything that is not a usable price, so the card shows nothing rather than a
 * placeholder or a wrong number.
 */
export function formatOneTimePrice(price: OfferPrice | null | undefined): string | undefined {
  const amount = formatPriceAmount(price);
  return amount === undefined ? undefined : `${amount} · one-time`;
}

function configuredPrice(
  offer: SalesOffer,
  prices: Readonly<Partial<Record<SalesOffer, OfferPrice | null>>>,
): OfferPrice | null | undefined {
  return Object.prototype.hasOwnProperty.call(prices, offer) ? prices[offer] : undefined;
}

/** The price line for a reviewed sales offer, or undefined when its price is not configured. */
export function stillProPriceLine(
  offer: SalesOffer = "still-pro-v3",
  prices: Readonly<Partial<Record<SalesOffer, OfferPrice | null>>> = STILL_PRO_WEB_OFFER_PRICES,
): string | undefined {
  return formatOneTimePrice(configuredPrice(offer, prices));
}

/** The price step's amount for a reviewed sales offer, from the same table, or undefined when its
 * price is not configured. */
export function stillProPriceAmount(
  offer: SalesOffer = "still-pro-v3",
  prices: Readonly<Partial<Record<SalesOffer, OfferPrice | null>>> = STILL_PRO_WEB_OFFER_PRICES,
): string | undefined {
  return formatPriceAmount(configuredPrice(offer, prices));
}
