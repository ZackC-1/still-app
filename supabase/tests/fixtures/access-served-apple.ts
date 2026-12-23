// Disposable hosted rehearsal I/O port. Never deployed or imported by production config.
export * from "../../functions/_shared/apple-access.ts";
import type {
  AppleAccessVerifier,
  AppleEvidence,
  createAppleAccessVerifier as actualAppleVerifier,
  VerifiedAppleTransaction,
} from "../../functions/_shared/apple-access.ts";
export function createAppleAccessVerifier(
  config: Parameters<typeof actualAppleVerifier>[0],
): AppleAccessVerifier | null {
  const instance = Deno.env.get("STILL_ACCESS_REHEARSAL_INSTANCE");
  if (!instance || config.environment !== "production") return null;
  return {
    async authenticate(evidence: AppleEvidence) {
      if (
        evidence.bundleId !== "com.example.still.rehearsal" ||
        evidence.productId !== "still_pro_v3" ||
        evidence.signedTransaction !==
          `${btoa(instance).replaceAll("=", "")}.fixture.signature`
      )
        return null;
      const identity = [
        "apple",
        "production",
        evidence.bundleId,
        evidence.productId,
        "900719925474099312345",
      ];
      const digest = new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(JSON.stringify(identity)),
        ),
      );
      return {
        key: Array.from(digest, (n) => n.toString(16).padStart(2, "0")).join(
          "",
        ),
        environment: "production",
        bundleId: evidence.bundleId,
        productId: "still_pro_v3",
        originalTransactionId: "900719925474099312345",
        transactionId: "900719925474099312345",
        active: true,
      };
    },
    refresh(transaction: VerifiedAppleTransaction) {
      return Promise.resolve({ ...transaction });
    },
  };
}
