// Chrome only (#612). When a signed-in Still Pro card asks whether it may offer Get Still Pro, the
// background also sends the checkout function one unsigned OPTIONS request, so the function is
// already running when the person clicks. The request carries no Authorization header, no cookies
// and no body: the function answers OPTIONS before reading any token, so it never counts toward the
// per-account checkout rate limit and never starts a checkout. Firefox gets no warm-up: its data
// guard refuses checkout routes before the purchase permission is granted (firefox-data-guard.ts),
// and going around that would change what the person agreed to. The click still runs its own fresh
// sales check; this only means it finds a warm server.

/** At most one warm-up per minute, however often the card asks. */
export const CHECKOUT_WARMUP_INTERVAL_MS = 60_000;

export function createCheckoutWarmup(
  url: string,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
  now: () => number = () => Date.now(),
): () => void {
  let last = Number.NEGATIVE_INFINITY;
  return () => {
    const time = now();
    if (time - last < CHECKOUT_WARMUP_INTERVAL_MS) return;
    last = time;
    // Fire and forget: any answer, failure or refusal is ignored.
    void Promise.resolve()
      .then(() => fetcher(url, { method: "OPTIONS", credentials: "omit", cache: "no-store", redirect: "error" }))
      .then((response) => response.body?.cancel())
      .catch(() => {});
  };
}
