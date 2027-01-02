import { assertEquals } from "@std/assert";
import { trialPolicy, unavailableTrial } from "./runtime.ts";
import { trialProductMappings } from "./products.ts";

Deno.test("only a complete production lifetime catalog can establish absence", () => {
  const lifetime = { store: "app_store", store_identifier: "still_sync", entitlement_lookup_key: "still_sync", app_id: "app", product_id: "old" };
  const rows = [lifetime,
    { ...lifetime, store: "rc_billing", store_identifier: "still_sync_web", product_id: "web" },
    { ...lifetime, store_identifier: "still_pro_v3", entitlement_lookup_key: "still_pro_v3", product_id: "pro" },
    { ...lifetime, store: "stripe", store_identifier: "price_123", entitlement_lookup_key: "still_pro_v3", benefit_product: "still_pro_v3", product_id: "stripe" },
  ];
  const read = (rows: unknown[]) => trialProductMappings(JSON.stringify(rows), "price_123", "");
  assertEquals(read(rows)?.length, rows.length);
  for (const omitted of rows) assertEquals(read(rows.filter(r => r !== omitted)), null);
});

Deno.test("neither route can use an absent or privileged policy credential, and missing configuration still verifies JWTs", async () => {
  for (const url of ["", "postgres://still_entitlement_writer:example@localhost/test", "https://still_policy_reader:example@localhost/test"]) {
    assertEquals(trialPolicy(() => url), null);
  }
  const response = await unavailableTrial(new Request("http://localhost/start-trial", { method: "POST" }), () => undefined);
  assertEquals(response.status, 401);
});
