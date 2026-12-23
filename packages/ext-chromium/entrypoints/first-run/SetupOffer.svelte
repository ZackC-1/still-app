<script lang="ts">
  import { untrack } from "svelte";
  import type { BenefitAccessSnapshot } from "@still/shared-types";
  import type { UiAnalytics, UiController } from "@still/core/ui";
  import TrialStatusCard from "@still/core/ui/v3/TrialStatusCard.svelte";
  import { observePopupOffer } from "@still/core/ui/v3/popup-offer";
  import { browserTrialOffer } from "../../lib/browser-trial-offer.svelte.js";
  import { browserOfferExperiment } from "../../lib/trial-start.js";
  import { openBrowserPro } from "../../lib/pro-navigation.js";

  let { controller: c, analytics, accessSnapshot }: {
    controller: UiController;
    analytics: UiAnalytics;
    accessSnapshot?: BenefitAccessSnapshot;
  } = $props();

  const trial = untrack(() => browserTrialOffer(c, analytics, "setup"));
  let variant = $state.raw<Awaited<ReturnType<typeof browserOfferExperiment>>>();
  let exposed = false;
  let offer = $derived(accessSnapshot ? trial.present(accessSnapshot, () => void openBrowserPro("setup_card")) : undefined);
  let eligible = $derived(offer && offer.plans.offer.state !== "unknown" && offer.plans.offer.state !== "owned_lifetime");
  $effect(() => {
    if (!eligible || variant) return;
    let current = true;
    void browserOfferExperiment("E1").then(value => { if (current) variant = value; });
    return () => { current = false; };
  });
  function expose() {
    if (variant && !exposed) {
      exposed = true;
      void variant.exposed();
    }
  }
  // Withdrawing consent restores the standard screen immediately. The worker validates the
  // observation again before sending either exposure or usage data.
  let heldOut = $derived(variant?.variant === "holdout" && c.usageSharing !== false);
  $effect(() => {
    if (!eligible || !heldOut) return;
    const report = () => { if (document.visibilityState === "visible") expose(); };
    report();
    document.addEventListener("visibilitychange", report);
    return () => document.removeEventListener("visibilitychange", report);
  });
  let visible = $derived(eligible && variant && !heldOut ? offer : undefined);

  let card = $state<HTMLElement>();
  $effect(() => {
    if (!visible || !card) return;
    return observePopupOffer(card.parentElement ?? undefined, () => {
      expose();
      visible?.onOfferShown();
    });
  });
</script>

{#if visible}
  <section class="card card-stack pro-entry" bind:this={card}>
    <TrialStatusCard placement="setup" host="browser" model={visible.plans} />
  </section>
{/if}
