import { expect, it } from "vitest";
import { paidMarkup } from "../../paid-markup.js";

const popup = "/repo/packages/core/src/ui/v3/DesktopPopup.svelte";
const sender = "/repo/packages/ext-chromium/lib/pro-navigation.ts";
const paid = "<!-- @still-paid -->";
const end = "<!-- @still-fallback -->";
const params = "/* @still-paid:start */feature?: FeatureId/* @still-paid:end */";

it("keeps ordinary source and ignores unrelated modules", () => {
  expect(paidMarkup.transform("<div>Free</div>", popup)).toBeUndefined();
  expect(paidMarkup.transform(params, "/repo/packages/core/src/entitlement/access-proof.ts")).toBeUndefined();
});

it("projects explicit attributes and fallback text without removing their siblings", () => {
  const source = `<div
  bind:this={/* @still-paid */ root}
  style:color={/* @still-paid */ paid ? "red" : undefined}
  class="card"
>${paid}{dynamic}<!-- @still-fallback Still Pro -->${paid}{@render offer?.()}${end}</div>`;
  expect(paidMarkup.transform(source, popup)?.code).toBe('<div\n\n\n  class="card"\n>Still Pro</div>');
});

it("drops only annotated sender arguments", () => {
  expect(paidMarkup.transform(`function open(${params}) {}`, sender)?.code).toBe("function open() {}");
});

it.each([paid, end, paid + paid + end + end, paid + end + end, paid + "<!-- @still-fallbackWrong -->",
  paid + "/* @still-paid:start */" + end, paid + params + end,
  paid + "\n  offer={/* @still-paid */ offer}\n" + end,
  "/* @still-paid:start */", "/* @still-paid:end */", "a={/* @still-paid */ value} b={other}"])(
  "rejects ambiguous or incomplete declarations: %s", source => {
    expect(() => paidMarkup.transform(source, popup)).toThrow("Invalid Still paid markup");
  },
);
