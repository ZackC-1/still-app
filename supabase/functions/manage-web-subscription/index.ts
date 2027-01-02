import { handleProductionCheckoutUnavailable, readProductionCheckoutRuntime } from "../_shared/production-checkout-runtime.ts";
import { handleManageSubscription } from "./handler.ts";

const read = (name: string) => Deno.env.get(name);
const runtime = await readProductionCheckoutRuntime(read);
Deno.serve(req => runtime?.environment === "production"
  ? handleManageSubscription(req, runtime)
  : handleProductionCheckoutUnavailable(req, read));
