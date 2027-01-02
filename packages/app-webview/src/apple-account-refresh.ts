import type { BenefitAccessSnapshot } from "@still/shared-types";

/** Native reconciliation accepts only the latest request. Share one read per auth generation.
 * A trial grant needs a read started after its POST, even when the old read is still running. */
export function createAppleAccountRefresh(read: () => Promise<BenefitAccessSnapshot>, epoch: () => number) {
  let pending: { epoch: number; result: Promise<BenefitAccessSnapshot> } | undefined;
  return (afterGrant = false): Promise<BenefitAccessSnapshot> => {
    const generation = epoch();
    const previous = pending?.epoch === generation ? pending.result : undefined;
    if (previous && !afterGrant) return previous;
    const result = (async () => {
      if (previous) await previous.catch(() => {});
      if (generation !== epoch()) throw new Error("Account changed before refresh");
      const snapshot = await read();
      if (generation !== epoch()) throw new Error("Account changed during refresh");
      return snapshot;
    })().finally(() => {
      if (pending?.result === result) pending = undefined;
    });
    pending = { epoch: generation, result };
    return result;
  };
}
