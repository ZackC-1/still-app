import { readQaSandboxCheckoutRuntime, handleQaSandboxCheckoutUnavailable } from "../_shared/qa-sandbox-checkout-runtime.ts";
import { handleManageSubscription } from "../manage-web-subscription/handler.ts";

const read = (name: string) => Deno.env.get(name);
const runtime = await readQaSandboxCheckoutRuntime(read);
Deno.serve(req => runtime ? handleManageSubscription(req, { ...runtime, environment: "sandbox",
  canGrant: holder => runtime.membership.enabled(holder) }) : handleQaSandboxCheckoutUnavailable(req, read));
