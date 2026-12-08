<script lang="ts">
  // The Apple apps' Still Pro screen button (#613 A2, owner: "put in the button the current price
  // and lifetime access"): Get Still Pro over "{price} · Lifetime access". The price is the verified
  // App Store string the host passes, shown unchanged; no price is ever written here. Without one,
  // the button is line 1 alone. The name stays "Get Still Pro" (the action); the price line is its
  // description, so assistive technology reads both.
  let {
    price,
    disabled = false,
    onclick,
  }: {
    price?: string;
    disabled?: boolean;
    onclick: () => void;
  } = $props();
  const termId = $props.id();
  let term = $derived(price?.trim() ? `${price} · Lifetime access` : "");
</script>

<button
  type="button"
  class="primary block pro-buy"
  aria-label="Get Still Pro"
  aria-describedby={term ? termId : undefined}
  {disabled}
  {onclick}
  ><span class="pro-buy-title">Get Still Pro</span
  >{#if term}<span class="pro-buy-term" id={termId}>{term}</span>{/if}</button
>
