import type { PriceStepPort, SignInPriceStep } from "../../controller.svelte.js";

/** A test stand-in for the browser options page's price-step port (#625): a reactive holder whose
 * `current` the test sets, as the page-lived flow's verdict would. */
export function fakePriceStepPort(
  initial: SignInPriceStep | null = null,
): PriceStepPort & { set(next: SignInPriceStep | null): void } {
  let current = $state.raw<SignInPriceStep | null>(initial);
  return {
    get current() {
      return current;
    },
    set(next) {
      current = next;
    },
  };
}
