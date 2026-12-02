import { FEATURE_REGISTRY, type FeatureId, type ServiceId } from "@still/shared-types";
import type { UiAnalytics } from "./controller.svelte.js";

export type CommittedPopupToggle =
  | { readonly enabled: boolean; readonly service?: ServiceId; readonly feature?: never }
  | { readonly enabled: boolean; readonly feature: FeatureId; readonly service?: never };

export function committedToggleReporter(
  analytics: Pick<UiAnalytics, "track">,
  where: "app" | "popup" | "options",
) {
  return ({ enabled, service, feature }: CommittedPopupToggle): void => {
    try {
      if (feature !== undefined) {
        const row = FEATURE_REGISTRY.find((entry) => entry.id === feature);
        if (row) analytics.track("switch_toggled", { site: row.service, switch: feature, enabled, where });
      } else if (service !== undefined) {
        analytics.track("service_toggled", { service, enabled, where });
      } else {
        analytics.track("global_toggled", { enabled, where });
      }
    } catch {
      // Usage reporting is best effort after the settings write has succeeded.
    }
  };
}
