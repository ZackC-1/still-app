import { FEATURE_REGISTRY, type FeatureId, type ServiceId } from "@still/shared-types";
import type { AnalyticsEventProps, AnalyticsWhere } from "../analytics/events.js";
import type { UiAnalytics } from "./controller.svelte.js";

export function proInterestFeature(feature: FeatureId) {
  const service = FEATURE_REGISTRY.find((row) => row.id === feature)?.service;
  if (service) return { site: service, switch: feature };
}

/** Only a visible offer gets a close callback. Consume it once, even if Back and teardown race. */
export function observePaywall(
  analytics: Pick<UiAnalytics, "track" | "paywallViewed"> | undefined,
  props: AnalyticsEventProps<"paywall_dismissed">,
): (() => void) | undefined {
  if (!analytics) return;
  try {
    const close = analytics.paywallViewed?.(props);
    if (!analytics.paywallViewed) analytics.track("paywall_viewed", props);
    let consumed = false;
    return () => {
      if (consumed) return;
      consumed = true;
      try {
        if (close) close();
        else if (!analytics.paywallViewed) analytics.track("paywall_dismissed", props);
      } catch { /* Optional analytics. */ }
    };
  } catch { return; }
}

export type ProInterestReporter = ReturnType<typeof proInterestReporter>;

export function proInterestReporter(
  analytics: Pick<UiAnalytics, "track">,
  where: AnalyticsWhere,
) {
  const track: UiAnalytics["track"] = (name, props) => {
    try {
      analytics.track(name, props);
    } catch {
      // Usage reporting never interrupts a tap.
    }
  };

  return {
    lockTapped(feature: FeatureId, opensOffer = false): void {
      const props = proInterestFeature(feature);
      if (!props) return;
      track("locked_switch_tapped", { ...props, where });
      if (opensOffer) track("paywall_viewed", { trigger: "locked_switch", ...props, where });
    },
    upgradeTapped(): void {
      track("paywall_viewed", { trigger: "upgrade_button", where });
    },
    sectionOpened(site: ServiceId): void {
      if (site !== "tiktok") track("site_section_opened", { site, where });
    },
  };
}
