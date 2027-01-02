import { assertEquals, assertRejects } from "@std/assert";
import { PAID_ACCESS_WINDOW_MS } from "@still/shared-types";
import { createAccessSigner } from "./access-issuer.ts";

const right = "11111111-1111-1111-1111-111111111111";
const holder = "22222222-2222-2222-2222-222222222222";
const fromBase64 = (value: string) => atob(value.replaceAll("-", "+").replaceAll("_", "/"));

Deno.test("the signed Apple device proof and binding stop at expiry even for an auto-renewing account", async () => {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const signer = (await createAccessSigner({
    environment: "sandbox", kid: "synthetic",
    publicKeyHex: Array.from(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
      b => b.toString(16).padStart(2, "0")).join(""),
    privateKeyPkcs8Base64: btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)))),
  }))!;
  async function claims(proof: string, prefix: string) {
    const envelope = JSON.parse(proof);
    const payload = fromBase64(envelope.payload);
    assertEquals(await crypto.subtle.verify("Ed25519", pair.publicKey,
      Uint8Array.from(fromBase64(envelope.signature), b => b.charCodeAt(0)),
      new TextEncoder().encode(prefix + "\n" + payload)), true);
    return JSON.parse(payload);
  }
  const period = { right, holder, revision: 1, verified_at: 1000, provider_source: "apple", provider_product: "still_pro_yearly",
    term: "subscription", expires_at: 5000, auto_renew: true, billing_retry: false } as const;
  const local = await claims(await signer.signV2!({ ...period, holder: right }, "apple_local"), "still-access-proof-v2");
  const account = await claims(await signer.signV2!(period), "still-access-proof-v2");
  assertEquals([local.kind, local.expires_at], ["subscription_apple_local", period.expires_at]);
  assertEquals([account.kind, account.expires_at], ["subscription_account", period.verified_at + PAID_ACCESS_WINDOW_MS]);
  const binding = { schema: 1, environment: "sandbox", appBundleId: "example.still", productId: period.provider_product,
    originalTransactionId: "1001", right, ownershipRevision: period.revision, verifiedAt: period.verified_at,
    expiresAt: period.expires_at } as const;
  const signed = await claims(await signer.signAppleBinding!(binding), "still-apple-right-binding-v1");
  assertEquals(signed.expiresAt, local.expires_at);
  await assertRejects(() => signer.signAppleBinding!({ ...binding, productId: "still_pro_v3" }));
  await assertRejects(() => signer.signV2!(period, "apple_local"));
});
