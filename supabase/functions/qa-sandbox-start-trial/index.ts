import { verifyAppleBackupTrial } from "../_shared/apple-access.ts";
import { readQaSandboxRuntime } from "../_shared/qa-sandbox-runtime.ts";
import { handleStartTrial } from "../start-trial/handler.ts";
import { trialPolicy, unavailableTrial } from "../start-trial/runtime.ts";

const read = (name: string) => Deno.env.get(name);
const runtime = await readQaSandboxRuntime(read).catch(() => null);
const policy = trialPolicy(read);
const verifier = runtime?.apple.access?.verifier;
Deno.serve(req => runtime && policy && verifier
  ? handleStartTrial(req, { ...runtime.reconcile, policy, environment: "sandbox",
    verifyBackup: evidence => verifyAppleBackupTrial(evidence, verifier) })
  : unavailableTrial(req, read));
