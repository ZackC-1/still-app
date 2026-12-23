<script lang="ts">
  import { PAID_TIER_ENABLED } from "@still/shared-types";
  // The popup's compact Still Pro card (ISS-0032, owner-approved design, 12 Oct 2026): one line of
  // value and Get Still Pro, under the site list and above Settings sync. The popup renders it only
  // while access is conclusively locked and the host supplied a real destination. It never starts a
  // payment: Get Still Pro opens the full offer (the browser Settings page's Still Pro card, or the
  // Still app on Safari). No number of extras and no price (owner rules).
  import Glyph from "./Glyph.svelte";
  import { LIFETIME_POPUP_VALUE } from "./presentation.js";

  let {
    onOpen,
    plans,
    appHandoff = false,
    checking = false,
  }: {
    plans?: import("./offer-presentation.js").CardPresentation;
    onOpen?: () => void;
    /** Still is still finding out: a muted line in the card's place, no button. */
    checking?: boolean;
    /** Safari: Get Still Pro opens the Still app, and the card says so. */
    appHandoff?: boolean;
  } = $props();
</script>

{#if checking}
  <section class="card card-stack" aria-labelledby="popup-pro-checking">
    <div class="status-line" data-tone="pending" role="status">
      <span class="glyph"><Glyph name="spinner" size={16} /></span>
      <div class="status-body">
        <span id="popup-pro-checking">Checking your Still Pro access…</span>
        <span
          class="muted"
          style="font-size:calc(12.5px * var(--text-scale, 1));"
          >Your free controls keep working while this finishes.</span
        >
      </div>
    </div>
  </section>
<!-- @still-paid -->
{:else if PAID_TIER_ENABLED && plans}
  {#if plans.offer.state !== "owned_lifetime" && plans.offer.state !== "unknown"}
    <!-- Keep the full trial offer and footer inside the 600px desktop popup at 1×. -->
    <section class="card card-stack pro-entry" aria-label="Still Pro"
      style:--sync-gap={appHandoff ? undefined : "var(--space-1)"}
      style:padding-block={appHandoff ? undefined : "var(--space-2)"}>
      <plans.card model={plans} placement="popup" host={appHandoff ? "safari" : "browser"} />
    </section>
  {/if}
<!-- @still-fallback -->
{:else}
<section class="card card-stack pro-entry" aria-labelledby="popup-pro-h">
  <div class="sync-row">
    <div class="sync-row-text">
      <h2 class="sync-row-title" id="popup-pro-h">Still Pro</h2>
      <p class="muted sync-row-sub">{LIFETIME_POPUP_VALUE}</p>
    </div>
    <div class:popup-action={appHandoff}>
    <button
      type="button"
      class="primary inline"
      aria-describedby={appHandoff ? "popup-pro-handoff" : undefined}
      onclick={onOpen}
      >Get Still Pro</button
    >
  {#if appHandoff}<p class="handoff" id="popup-pro-handoff">
      Opens the Still app
    </p>{/if}
    </div>
  </div>
</section>
{/if}
