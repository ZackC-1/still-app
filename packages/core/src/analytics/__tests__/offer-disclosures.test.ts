import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { EVENT_SCHEMA } from "../events.js";

const read = (path: string) => readFileSync(resolve(__dirname, "../../../../..", path), "utf8");
const declarations = read("docs/release/store-listing-copy.md")
  .split("## Still Pro trial build privacy declarations")[1]!.split("\n## ")[0]!;

function applePurposes(target: "App" | "Extension") {
  const source = read(`apps/apple/Still/Shared (${target})/PrivacyInfo.xcprivacy`);
  const xml = new DOMParser().parseFromString(source, "application/xml");
  expect(xml.querySelector("parsererror")).toBeNull();
  const value = (element: Element, key: string) =>
    Array.from(element.children).find(child => child.tagName === "key" && child.textContent === key)!.nextElementSibling!;
  const plist = xml.querySelector("plist > dict")!;
  expect(value(plist, "NSPrivacyTracking").tagName).toBe("false");
  const result = new Map<string, string[]>();
  for (const item of value(plist, "NSPrivacyCollectedDataTypes").children) {
    expect(value(item, "NSPrivacyCollectedDataTypeLinked").tagName).toBe("true");
    expect(value(item, "NSPrivacyCollectedDataTypeTracking").tagName).toBe("false");
    const type = value(item, "NSPrivacyCollectedDataType").textContent!.replace("NSPrivacyCollectedDataType", "");
    const purposes = Array.from(value(item, "NSPrivacyCollectedDataTypePurposes").children,
      entry => entry.textContent!.replace("NSPrivacyCollectedDataTypePurpose", ""));
    expect(result.has(type)).toBe(false);
    result.set(type, purposes.sort());
  }
  return result;
}

describe("Still Pro offer disclosures", () => {
  it("documents each new event from the closed schema and separately discloses service totals", () => {
    const adr = read("docs/adr/0004-first-party-usage-analytics.md").split("## Still Pro trials, plans and experiments")[1]!;
    for (const name of ["offer_shown", "offer_tapped", "plan_selected", "trial_started", "trial_start_failed",
      "manage_subscriptions_opened", "experiment_exposed"] as const) {
      expect(EVENT_SCHEMA).toHaveProperty(name);
      expect(adr).toContain(`| \`${name}\` |`);
    }
    const policy = new DOMParser().parseFromString(read("docs/privacy.html"), "text/html");
    const totals = Array.from(policy.querySelectorAll("h3")).find(heading => heading.textContent === "Trial and payment totals");
    expect(totals?.nextElementSibling?.textContent).toMatch(/usage sharing off.*without account or device IDs/s);
    expect(policy.body.textContent).toContain("random identifier to assign a version");
    expect(policy.body.textContent).toContain("Deleting your Still account won’t stop Apple’s renewals");
  });

  it("matches the six linked Apple declarations and limits assignment to app identifiers", () => {
    const app = applePurposes("App");
    const rows = Array.from(declarations.matchAll(/^\| ([A-Za-z ]+) \| ((?:App Functionality|Analytics|Product Personalization).*?) \|$/gm));
    expect(rows).toHaveLength(6);
    expect(app.size).toBe(rows.length);
    for (const [, label, purposes] of rows) {
      expect(app.get(label!.replaceAll(" ", ""))).toEqual(purposes!.replaceAll(" ", "").split(",").sort());
    }
    expect([...app].filter(([, values]) => values.includes("ProductPersonalization")).map(([type]) => type).sort())
      .toEqual(["DeviceID", "UserID"]);
    const extension = applePurposes("Extension");
    expect(extension.get("PurchaseHistory")).toEqual(["Analytics"]);
    expect([...extension.values()].flat()).not.toContain("ProductPersonalization");
  });

  it("keeps the Firefox declaration rows aligned with required and optional data types", () => {
    const manifest = read("packages/ext-chromium/wxt.config.ts");
    for (const setting of ["Required", "Optional"]) {
      const names = Array.from(declarations.matchAll(new RegExp("^\\| `(\\w+)` \\| " + setting + " \\|", "gm")), row => row[1]);
      const group = manifest.match(new RegExp(setting.toLowerCase() + ": (\\[[^\\]]+\\])"))!;
      expect(names.sort()).toEqual(JSON.parse(group[1]!).sort());
    }
  });
});
