<script lang="ts">
  import { trialAvailable, type OfferPresentation } from "./offer-presentation.js";
  import { POPUP_PRO_VALUE } from "./presentation.js";

  let { model, placement, host = "browser", link = false, disabled = false }: {
    model: OfferPresentation;
    placement: "setup" | "settings" | "popup" | "plans";
    host?: "apple" | "browser" | "safari";
    link?: boolean;
    disabled?: boolean;
  } = $props();
  let offer = $derived(model.offer);
  let busy = $derived(model.trial === "busy");
  let popup = $derived(placement === "popup");
  let plans = $derived(placement === "plans");
  let ended = $derived(offer.state === "trial_ended" || offer.state === "plan_ended");
  let reminder = $derived(offer.state === "owned_lifetime" && offer.renewalReminder);
  let showEnding = $derived(offer.state === "trial_ending" && !model.endingDismissed && !plans);
  const date = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });
</script>

{#if offer.state !== "unknown" && !(popup && offer.state === "owned_lifetime")}
  {#if !plans}
    <h2 class="card-title">{placement === "setup" ? "Want even fewer distractions?" : "Still Pro"}</h2>
  {/if}
  {#if trialAvailable(offer)}
    {#if model.trial === "failed"}
      <p class="card-body" role="alert">Still Pro can’t be started right now.</p>
    {/if}
    <button type="button" class={link ? "link" : "primary block"}
      aria-busy={busy || undefined} disabled={disabled || busy || !model.onTrial}
      onclick={model.onTrial}>{busy ? "Starting Still Pro…" : model.trial === "failed" ? "Try again" : "Try Still Pro free"}</button>
    {#if popup}
      <p class="card-body">{POPUP_PRO_VALUE}</p>
    {:else}
      <p class="caption">{placement === "setup" && host === "browser" ? "No payment required" : "30 days · No payment required"}</p>
      {#if placement === "setup"}
        <p class="card-body">Still Pro blocks the rest of your attention traps. Try it free for 30 days.</p>
      {:else if placement === "settings"}
        <p class="card-body">Block more on Instagram, Facebook and YouTube.</p>
      {/if}
    {/if}
  {:else if offer.state === "trial_active" || offer.state === "trial_ending"}
    <p class="card-body" role="status">{popup ? "Trial: " : ""}{offer.statusLine}</p>
    {#if !popup}<p class="caption">Works on every device where you’re signed in.</p>{/if}
    {#if showEnding}
      <p class="card-body">Your trial ends in {offer.daysLeft} {offer.daysLeft === 1 ? "day" : "days"}</p>
      <p class="card-body">Pro extras will turn off.</p>
    {/if}
  {:else if offer.state === "trial_ended"}
    <p class="card-body">Your free trial has ended.</p>
  {:else if offer.state === "plan_ended"}
    <p class="card-body">Your plan has ended.</p>
  {:else if offer.state === "plans_only" && offer.reason === "used"}
    <p class="card-body">You’ve used your free trial.</p>
  {:else if offer.state === "owned_lifetime"}
    <p class="card-body">You have Still Pro for life.</p>
  {:else if offer.state === "subscribed"}
    <p class="card-body">{offer.subscription?.term === "monthly" ? "Monthly plan" : offer.subscription?.term === "yearly" ? "Yearly plan" : "Still Pro subscription"}</p>
    <p class="caption">{offer.subscription?.billing_retry ? "Check your payment method" : offer.subscription?.auto_renew ? "Renews" : offer.subscription ? "Ends" : "Verified through"} {offer.subscription?.billing_retry ? "" : date.format(offer.endsAt)}</p>
  {/if}
  {#if model.twoRenewals}
    <p class="card-body">You have two plans that renew. Stop the one you don’t need in its store’s settings.</p>
  {:else if offer.state === "owned_lifetime" && offer.renewalReminder}
    {#if offer.subscription?.store === "apple"}
      <p class="card-body">Your Apple plan keeps renewing. Stop it in your Apple settings.</p>
    {:else}
      <p class="card-body">Your web plan is still renewing.</p>
    {/if}
  {/if}
  {#if (offer.state === "subscribed" || reminder || model.twoRenewals) && model.onManage}
    {#if model.managementFailed}<p role="alert" class="caption">Subscription settings couldn’t be opened. Try again.</p>{/if}
    {#if model.twoRenewals && model.onManageOther && "subscription" in offer && offer.subscription}
      <button type="button" class="link" disabled={disabled} onclick={model.onManage}>{offer.subscription.store === "apple" ? "Manage Apple subscription" : "Manage web subscription"}</button>
      <button type="button" class="link" disabled={disabled} onclick={model.onManageOther}>{offer.subscription.store === "apple" ? "Manage web subscription" : "Manage Apple subscription"}</button>
    {:else}
      <button type="button" class="link" disabled={disabled} onclick={model.onManage}>Manage subscription</button>
    {/if}
  {/if}
  {#if !plans && model.onPlans && offer.state !== "owned_lifetime"}
    {#if ended && host === "browser" && !popup}
      <button type="button" class="primary block" disabled={disabled} onclick={model.onPlans}>Get Still Pro</button>
    {/if}
    <button type="button" class="link" disabled={disabled || busy} onclick={model.onPlans}>{offer.state === "subscribed" && host !== "safari" ? "Switch to lifetime" : "See plans"}</button>
  {/if}
  {#if showEnding && model.onDismissEnding}
    <button type="button" class="link" onclick={model.onDismissEnding}>Not now</button>
  {/if}
  {#if host === "safari"}<p class="caption">Opens the Still app</p>{/if}
  <p class="caption">Free blocking of short video always works for free.</p>
{/if}
