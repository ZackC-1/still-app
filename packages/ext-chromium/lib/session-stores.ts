import { browser } from "wxt/browser";
import type {
  CheckoutMeasurementRecord,
  ExtensionIdentityStore,
  ExtensionSessionStores,
  PersistedSlot,
} from "@still/core/sync";

// chrome.storage.local backings for the extension session's persisted slots (plan U5/U6), in the
// ChromeStorageAdapter style: thin get/set over one distinct key each, no parsing — `get` returns
// the RAW stored value because the session parses every record defensively (garbage reads as
// absent, never a boot throw). Distinct keys keep each record independently clearable and keep the
// settings/entitlement keys the content scripts read untouched.

const PENDING_OTP_KEY = "still:pending-otp";
const CHECKOUT_PENDING_KEY = "still:checkout-pending";
const CHECKOUT_OPERATION_KEY = "still:qa-checkout-operation";
const CHECKOUT_MEASUREMENT_KEY = "still:checkout-measurement";
const NUDGE_STAMP_KEY = "still:nudge-stamp";
const LAST_IDENTITY_KEY = "still:last-identity";

function slot<T>(key: string): PersistedSlot<T> {
  return {
    async get(): Promise<unknown> {
      return (await browser.storage.local.get(key))[key] ?? null;
    },
    async set(value: T | null): Promise<void> {
      if (value === null) await browser.storage.local.remove(key);
      else await browser.storage.local.set({ [key]: value });
    },
  };
}

export function createSessionStores(): ExtensionSessionStores {
  return {
    pendingOtp: slot(PENDING_OTP_KEY),
    checkoutPending: slot(CHECKOUT_PENDING_KEY),
    checkoutOperation: slot(CHECKOUT_OPERATION_KEY),
    checkoutMeasurement: {
      pending: {
        async get() {
          return (await browser.storage.session.get(CHECKOUT_MEASUREMENT_KEY))[CHECKOUT_MEASUREMENT_KEY] ?? null;
        },
        async set(record: CheckoutMeasurementRecord | null) {
          await browser.storage.session.set({ [CHECKOUT_MEASUREMENT_KEY]: record });
        },
      },
      async wasReported(operationId) {
        const key = `still:checkout-measured:${operationId}`;
        return (await browser.storage.session.get(key))[key] !== undefined;
      },
      async consume(operationId, startedAt) {
        await browser.storage.session.set({
          [CHECKOUT_MEASUREMENT_KEY]: null,
          [`still:checkout-measured:${operationId}`]: startedAt,
        });
      },
    },
    nudgeStamp: slot(NUDGE_STAMP_KEY),
  };
}

/** The last-synced-identity seam (U1/R8/AE5): the sync reconcile's shared-machine rule and the
 * session's identity-switch purge both read it. A non-string read is "no identity ever recorded".
 * There is no remove: the record is meant to outlive sign-out, which is when a shared browser
 * needs it most. */
export function createIdentityStore(): ExtensionIdentityStore {
  return {
    async get(): Promise<string | null> {
      const value = (await browser.storage.local.get(LAST_IDENTITY_KEY))[LAST_IDENTITY_KEY];
      return typeof value === "string" && value.length > 0 ? value : null;
    },
    async set(userId: string): Promise<void> {
      await browser.storage.local.set({ [LAST_IDENTITY_KEY]: userId });
    },
  };
}
