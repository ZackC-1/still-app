<script lang="ts">
  import { untrack } from "svelte";
  import { planTerms, trialAvailable, type PlanPresentation, type PlanTerm } from "./offer-presentation.js";

  let { model, host, disabled = false }: {
    model: PlanPresentation;
    host: "apple" | "browser";
    disabled?: boolean;
  } = $props();
  const group = $props.id();
  const names = { monthly: "Monthly", yearly: "Yearly", lifetime: "Lifetime" };
  const suffixes = { monthly: " a month", yearly: " a year", lifetime: "" };
  let selected = $state<PlanTerm>(untrack(() => model.initialTerm ?? "lifetime"));
  let subscriber = $derived(model.offer.state === "subscribed");
  let term = $derived(subscriber ? "lifetime" : selected);
  let ready = $derived(model.prices && planTerms.every(key => model.prices?.[key]?.trim()));
  let held = $derived(disabled || model.trial === "busy" || !model.onBuyPlan || !ready);
  let primary = $derived(!trialAvailable(model.offer) || model.variant === "lifetime_first" || !model.onTrial);
  function choose(next: PlanTerm) {
    if (held || subscriber || selected === next) return;
    selected = next;
    model.onSelect?.(next);
  }
</script>

{#if model.offer.state !== "unknown" && model.offer.state !== "owned_lifetime"}
  {#if ready && model.prices}
    {#if !subscriber}
      <fieldset disabled={held}>
        <legend>Choose a plan</legend>
        {#each planTerms as key (key)}
          <label class:selected={key === term}>
            <input type="radio" name={group} value={key} checked={key === term} onchange={() => choose(key)} />
            <span>{names[key]}{#if key === "lifetime"} <small>Best value</small>{/if}</span>
            <span class="price">{model.prices[key]}</span>
          </label>
        {/each}
      </fieldset>
    {:else if model.offer.state === "subscribed" && model.offer.subscription?.store === "apple" && model.offer.subscription.auto_renew}
      <p class="card-body">{host === "apple"
        ? `Lifetime starts right away. Next, we’ll open Apple’s settings so you can stop your ${model.offer.subscription.term} plan.`
        : "Your Apple plan keeps renewing. Stop it in your Apple settings."}</p>
    {/if}
    <button type="button" class={primary ? "primary block" : "secondary block"} disabled={held}
      onclick={() => { if (!held) model.onBuyPlan?.(term); }}
    >{subscriber ? "Switch to lifetime" : term === "lifetime" ? "Get lifetime" : "Subscribe"} · {model.prices[term]}{suffixes[term]}</button>
    <p class="caption">{host === "apple"
      ? "Lifetime is a one-time payment. Yearly and monthly renew automatically unless canceled via the App Store settings. Payment is handled by Apple."
      : "Lifetime is a one-time payment. Yearly and monthly renew automatically until canceled. Checkout opens in a new tab."}</p>
  {:else}
    <p class="caption" role="status">Still Pro prices are unavailable right now.</p>
  {/if}
{/if}

<style>
  fieldset { display: grid; gap: 8px; border: 0; margin: 0; padding: 0; min-inline-size: 0; }
  legend { padding: 0; margin-block-end: 10px; font-weight: 600; text-align: start; }
  label { display: flex; flex-wrap: wrap; gap: 10px; align-items: center;
    text-align: start; padding: 12px; min-height: var(--tap-target); border-radius: var(--radius-control);
    border: 1px solid var(--border-strong); cursor: pointer; overflow-wrap: anywhere; }
  label.selected { border-color: var(--link); box-shadow: inset 0 0 0 1px var(--link); }
  label:focus-within { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
  input { flex: none; margin: 0; accent-color: var(--still-blue); inline-size: 18px; block-size: 18px; }
  label > span:not(.price) { flex: 1; min-inline-size: min-content; overflow-wrap: normal; }
  small { margin-inline-start: 6px; color: var(--link); display: inline-block; font-weight: 600; }
  .price { flex: none; max-inline-size: 100%; margin-inline-start: auto; font-variant-numeric: tabular-nums; font-weight: 600; text-align: end; }
  .block { inline-size: 100%; justify-content: center; }
  .caption { text-align: start; }
</style>
