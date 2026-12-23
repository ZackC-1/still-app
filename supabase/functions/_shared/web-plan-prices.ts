/** Shared with checkout. Only the fixed price settings are used on the public path. */
export const MAX_PRICE_AMOUNT_MINOR = 100_000_000;

/** STRIPE_PRICE_AMOUNT_MINOR: the active Price's unit amount in minor units (cents), digits only. */
export function parsePriceAmountMinor(text: string): number | null {
  if (typeof text !== "string" || !/^[1-9][0-9]{0,8}$/.test(text)) return null;
  const amount = Number(text);
  return Number.isSafeInteger(amount) && amount <= MAX_PRICE_AMOUNT_MINOR ? amount : null;
}

type Environment = "production" | "sandbox";
export interface WebPriceReader {
  readonly environment: Environment;
  readonly read: (name: string) => string | undefined;
}

/** Server-selected namespace. Never accept an ID, currency or amount from the page.
 * The authenticated checkout separately verifies the configured Price with Stripe. */
export function publicWebPlanPrices(reader: WebPriceReader): string | null {
  const prefix = reader.environment === "sandbox" ? "STILL_QA_SANDBOX_STRIPE_" : "STRIPE_";
  const ids = new Set<string>();
  const prices: Record<string, number> = {};
  for (const term of ["monthly", "yearly", "lifetime"]) {
    const key = prefix + (term === "lifetime" ? "" : term.toUpperCase() + "_") + "PRICE_";
    const id = reader.read(key + "ID");
    const amount = parsePriceAmountMinor(reader.read(key + "AMOUNT_MINOR") ?? "");
    if (!id || !/^price_[A-Za-z0-9]{1,200}$/.test(id) || ids.has(id) || amount === null) return null;
    ids.add(id);
    prices[term] = amount;
  }
  return JSON.stringify({ schema: 1, environment: reader.environment, currency: "usd", prices });
}
