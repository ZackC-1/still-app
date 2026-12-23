import { assertEquals } from "@std/assert";
import { handleRetry } from "./handler.ts";

const token = "a".repeat(64);
const request = (value = token) => new Request("https://example.invalid", {
  method: "POST", headers: { authorization: "Bearer " + value }, body: "{}",
});

Deno.test("a cron request consumes its one-time authority before touching either queue", async () => {
  let active = true;
  let runs = 0;
  const run = (req: Request) => handleRetry(req, {
    consume: (value) => {
      assertEquals(value, token);
      const accepted = active;
      active = false;
      return Promise.resolve(accepted);
    },
    drain: () => {
      assertEquals(active, false);
      runs++;
      return Promise.resolve(true);
    },
  });
  assertEquals((await run(new Request("https://example.invalid", { method: "POST" }))).status, 401);
  assertEquals((await run(request("bad"))).status, 401);
  assertEquals((await run(request())).status, 204);
  assertEquals((await run(request())).status, 401);
  assertEquals(runs, 1);
});

Deno.test("a database outage or incomplete drain never reports success or exposes provider data", async () => {
  for (const consume of [() => Promise.resolve(true), () => Promise.reject(new Error("private"))]) {
    const response = await handleRetry(request(), { consume, drain: () => Promise.resolve(false) });
    assertEquals(response.status, 503);
    assertEquals(await response.text(), "");
  }
});
