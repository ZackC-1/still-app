// @still/core/analytics: first-party product analytics over PostHog's HTTP API. Import this from
// extension pages, extension backgrounds and the Apple app's web view only, never from a content
// script (enforced by analytics/__tests__/boundaries.test.ts).
export * from "./events.js";
export { analyticsPlanForAccess, backgroundAnalyticsPlan } from "./plan.js";
export * from "./identity.js";
export * from "./consent.js";
export * from "./default-on.js";
export * from "./derive.js";
export * from "./erasure.js";
export * from "./client.js";
export * from "./extension-host.js";
export * from "./apple-app.js";
export * from "./apple-consent.js";
export * from "./apple-consent-store.js";
export * from "./idb.js";
export * from "./quiet-flush.js";
export * from "./purchase-analytics.js";
