import { readProductionCheckoutRuntime } from "../_shared/production-checkout-runtime.ts";
import { retryPendingSubscriptionCancellations } from "../_shared/web-subscriptions.ts";
import { handleLinkAppleAccess } from "../_shared/apple-fulfillment.ts";
import { createAppleFulfillmentRuntime } from "../_shared/apple-access-runtime.ts";
const deps = await createAppleFulfillmentRuntime();
const read = (name: string) => Deno.env.get(name);
let checkout: ReturnType<typeof readProductionCheckoutRuntime> | undefined;
async function retryPendingCancellations() {
  const runtime = await (checkout ??= readProductionCheckoutRuntime(read));
  if (runtime?.subscriptions) await retryPendingSubscriptionCancellations(runtime.subscriptions);
}
Deno.serve(req => handleLinkAppleAccess(req, { ...deps, retryPendingCancellations }));
