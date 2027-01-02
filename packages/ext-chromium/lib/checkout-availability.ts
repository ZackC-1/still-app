import { isWebAmount, isWebPlanTerm } from "./checkout-plan.js";
import { createExtensionSession, type ExtensionSession, type ExtensionSessionDeps } from "@still/core/sync";
import {
  SESSION_MESSAGE_KIND,
  isExtensionPageSender,
  type SessionMessageListener,
} from "./session-messages.js";

// "May the settings page offer Buy?" for the Chrome and Firefox Still Pro card (owner decision,
// 10 October 2026). Background half only; the page half is lib/browser-pro.ts. Paid-tier builds
// only: background.ts picks createSessionWithCheckoutAvailability over createExtensionSession in a
// PAID_TIER_ENABLED branch and only the paid settings card asks, so builds compiled with the paid
// tier off contain neither half.
//
// It rides the existing session message kind and the same privileged sender rule as the session
// router (an extension page of this extension, never a content script). It is kept out of that
// router's registry because adding a registry entry would change the shipped 2.x bundles.
//
// The answer is display only. The background's createCheckout runs its own fresh sales check
// before any checkout opens, and free blocking, free sync and Restore never ask this.

export const CHECKOUT_AVAILABLE_ACTION = "checkoutAvailable";

export interface CheckoutAvailableRequest {
  readonly kind: typeof SESSION_MESSAGE_KIND;
  readonly action: typeof CHECKOUT_AVAILABLE_ACTION;
}

export function isCheckoutAvailableRequest(message: unknown): message is CheckoutAvailableRequest {
  if (typeof message !== "object" || message === null) return false;
  const m = message as Record<string, unknown>;
  return m.kind === SESSION_MESSAGE_KIND && m.action === CHECKOUT_AVAILABLE_ACTION;
}

/**
 * Background listener. `check` answers from the session's signed-in state: conclusively signed
 * out, yes (the card's Get Still Pro opens sign-in first); signed in, the same fresh sales
 * allowance createCheckout consults; unknown, no. Any failure, and every non-page sender, is "no".
 */
export function createCheckoutAvailabilityRouter(
  check: () => Promise<boolean>,
  runtimeId: string,
  extensionOrigin: string,
  checkout?: ExtensionSession["createCheckout"],
): SessionMessageListener {
  return (message, sender, sendResponse) => {
    if (!isExtensionPageSender(sender, runtimeId, extensionOrigin)) return false;
    if (checkout && message && typeof message === "object") {
      const m = message as Record<string, unknown>;
      if (m.kind === SESSION_MESSAGE_KIND && m.action === "createPlanCheckout") {
        if (sender.incognito || (sender.tab as { incognito?: boolean } | undefined)?.incognito ||
            Object.keys(m).length !== 4 || !isWebPlanTerm(m.term) || !isWebAmount(m.amountMinor)) return false;
        void checkout({ term: m.term, amountMinor: m.amountMinor })
          .catch(() => ({ kind: "unavailable" })).then(sendResponse).catch(() => {});
        return true;
      }
    }
    if (!isCheckoutAvailableRequest(message)) return false;
    void check()
      .then((allowed) => allowed === true, () => false)
      .then(sendResponse)
      .catch(() => {});
    return true;
  };
}

export interface CheckoutAvailabilityChrome {
  readonly runtime: {
    readonly id: string;
    getURL(path: string): string;
    readonly onMessage: { addListener(listener: SessionMessageListener): void };
  };
}

/**
 * The background's session factory in paid-tier builds: the ordinary session, plus the Buy
 * question answered from the very same `canCreateCheckout` the session's createCheckout consults,
 * so the card never offers a checkout that createCheckout would refuse for policy. Without a sales
 * allowance (every non-QA route) nothing is registered and the card's question reads "no".
 *
 * It also ends the checkout-pending record when a managed checkout finished without a purchase.
 * The settings card records its checkout tab there, so sign-out or an account switch closes the tab
 * and supported-site visits reconcile until the purchase lands. A confirmed purchase already clears
 * the record (after the entitlement write). A finished checkout is seen as the session clearing its
 * stored operation (any terminal completion: unpaid, refunded or access observed). The record is
 * ended only when the reconcile that follows writes a definitive "not entitled" answer. If that
 * read fails after a payment, the record stays and visits keep reconciling until it lands.
 *
 * Call it in the worker's first synchronous pass, where createExtensionSession is called today.
 */
export function createSessionWithCheckoutAvailability(
  deps: ExtensionSessionDeps,
  host: CheckoutAvailabilityChrome = chrome as unknown as CheckoutAvailabilityChrome,
  create: (deps: ExtensionSessionDeps) => ExtensionSession = createExtensionSession,
  /**
   * True only for a conclusive sign-out (the background's readAccessSession answering null).
   * getState's `userId: null` alone is not proof: a failed read or an expired-token refresh
   * error reads the same. Absent, a signed-out page is never offered Buy.
   */
  conclusivelySignedOut: () => Promise<boolean> = async () => false,
  /** Chrome only (lib/checkout-warmup.ts): wakes the checkout function while a signed-in card asks. */
  warmCheckout?: () => void,
): ExtensionSession {
  const operation = deps.stores.checkoutOperation;
  const pending = deps.stores.checkoutPending;
  const records = deps.records;
  // The session cleared its stored checkout operation and no new checkout has started since.
  let finished = false;
  const session = create(operation ? {
    ...deps,
    records: {
      getRecord: (sessionUserId?: string) => records.getRecord(sessionUserId),
      setRecord: async (record) => {
        await records.setRecord(record);
        if (finished && record.entitled === false) {
          finished = false;
          // Best effort: a failed clear only means one more reconcile on a later visit.
          await pending.set(null).catch(() => {});
        }
      },
    },
    stores: {
      ...deps.stores,
      checkoutOperation: {
        get: () => operation.get(),
        set: async (value) => {
          await operation.set(value);
          finished = value === null;
        },
      },
    },
  } : deps);
  const salesAllowed = deps.canCreateCheckout;
  if (salesAllowed) {
    host.runtime.onMessage.addListener(createCheckoutAvailabilityRouter(
      // Conclusively signed out (ISS-0030), Get Still Pro is offered as sign-in first wherever
      // this route has a sales allowance at all; no policy request is made for that page, so a
      // remote sales-off switch is only seen after sign-in, when the signed-in answer (and
      // createCheckout itself) asks the fresh allowance. An unknown account state is "no".
      async () => {
        if ((await session.getState()).userId === null) return (await conclusivelySignedOut()) === true;
        warmCheckout?.();
        return (await salesAllowed()) === true;
      },
      host.runtime.id,
      host.runtime.getURL(""),
      (selection) => session.createCheckout(selection),
    ));
  }
  return session;
}
