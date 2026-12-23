import { assertEquals } from "@std/assert";
import { parseCheckoutRequest } from "./managed-checkout-handler.ts";
const op = "11111111-1111-1111-1111-111111111111";
const req = (body: unknown) => new Request("https://fixture.example", { method: "POST", body: JSON.stringify(body) });
Deno.test("shipped schema 1 checkout requests retain lifetime defaults, schema 2 alone selects a term", async () => {
  for (const surface of ["chrome_desktop","firefox_desktop"]) {
    for (const complete of [true,false]) {
      const legacy = { surface, build: "3.1.2", access_schema: 1, ...(complete ? { operation_id: op } : {}) };
      const old = await parseCheckoutRequest(req(legacy), complete, "production");
      assertEquals(old?.schema, 1);
      assertEquals(old?.term ?? "lifetime", "lifetime");
      assertEquals(old?.operation, complete ? op : undefined);
      for (const term of ["lifetime","monthly","yearly"]) {
        assertEquals(await parseCheckoutRequest(req({ ...legacy, term }), complete, "production"), null);
        assertEquals((await parseCheckoutRequest(req({ ...legacy, access_schema: 2, term }), complete, "production"))?.term, term);
      }
      for (const term of ["annual", "trial", null, false]) {
        assertEquals(await parseCheckoutRequest(req({ ...legacy, access_schema: 2, term }),complete,"production"), null);
      }
      assertEquals(await parseCheckoutRequest(req({ ...legacy, access_schema: 2, price_id: "price_Forged" }),complete,"production"),null);
    }
  }
});

Deno.test("displayed cents are only meaningful with an explicit schema 2 term at creation", async () => {
  for (const environment of ["sandbox", "production"] as const) {
    const admission = environment === "production" ? { surface: "chrome_desktop", build: "3.2.0" } : {};
    const body = { ...admission, access_schema: 2, displayed_amount_minor: 1299 };
    assertEquals(await parseCheckoutRequest(req(body), false, environment), null);
    const valid = { ...body, term: "yearly" };
    assertEquals((await parseCheckoutRequest(req(valid), false, environment))?.displayedAmount, 1299);
    assertEquals(await parseCheckoutRequest(req({ ...valid, operation_id: op }), true, environment), null);
    for (const amount of [0, -1, null, "1299", 12.99, 100000001]) {
      assertEquals(await parseCheckoutRequest(req({ ...valid, displayed_amount_minor: amount }), false, environment), null);
    }
  }
});
