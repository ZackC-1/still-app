import { readQaSandboxCheckoutRuntime } from "../_shared/qa-sandbox-checkout-runtime.ts";
import { retryPendingSubscriptionCancellations } from "../_shared/web-subscriptions.ts";
import { handleLinkAppleAccess } from "../_shared/apple-fulfillment.ts";
import { readQaSandboxRuntime, handleQaSandboxUnavailable } from "../_shared/qa-sandbox-runtime.ts";
const read = (name: string) => Deno.env.get(name);
const runtime = await readQaSandboxRuntime(read);
let checkout: ReturnType<typeof readQaSandboxCheckoutRuntime> | undefined;
async function retryPendingCancellations() {
  const runtime = await (checkout ??= readQaSandboxCheckoutRuntime(read));
  if (runtime?.subscriptions) await retryPendingSubscriptionCancellations(runtime.subscriptions);
}
Deno.serve(req => runtime ? handleLinkAppleAccess(req, { ...runtime.apple, retryPendingCancellations }) : handleQaSandboxUnavailable(req, read, "apple-account"));
