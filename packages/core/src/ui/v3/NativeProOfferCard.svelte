<script lang="ts">
  import TrialStatusCard from "./TrialStatusCard.svelte";
  import type { NativeProOfferCardProps } from "./apple-settings-presentation.js";
  import Glyph from "./Glyph.svelte";
  let {
    ownership,
    plans,
    channel,
    offer,
    accessHeld = false,
    accessChecking = false,
    accessVerify = false,
    restoreHeld = false,
    state = "idle",
    verificationRequired = false,
    notCharged = false,
    onBuy,
    onRestore,
    onRetry,
    onSignInToRestore,
  }: NativeProOfferCardProps = $props();
  let held = $derived(accessHeld || accessChecking || accessVerify);
  // ISS-0132: signed out with a historical purchase and nothing owned. Only the sign-in prompt:
  // that purchase is restored through the account, so no Get Still Pro and no Restore purchase.
  let signInToRestore = $derived(
    ownership === "none" &&
      !held &&
      !restoreHeld &&
      !verificationRequired &&
      Boolean(onSignInToRestore) &&
      state !== "pending" &&
      state !== "success",
  );
  let ready = $derived(
    ownership === "none" &&
      !held &&
      !restoreHeld &&
      channel === "ready" &&
      Boolean(offer?.price.trim()) &&
      Boolean(onBuy) &&
      (state === "idle" || state === "pending"),
  );
  let retryReady = $derived(
    ownership === "none" &&
      !held &&
      !restoreHeld &&
      channel === "ready" &&
      Boolean(offer?.price.trim()) &&
      Boolean(onRetry) &&
      state === "failed",
  );
  let restoreReady = $derived(
    Boolean(onRestore) && !restoreHeld && state !== "pending",
  );
  // The card is showing Get Still Pro (its ready branch, idle or waiting): the branches above it
  // in the markup (verification, checking, sign in to restore) are not showing.
  let buyShown = $derived(ready && !verificationRequired && !signInToRestore);
</script>

<section class="card card-stack" aria-label="Still Pro">
  <!-- The app card is heading, Get Still Pro and "One-time purchase. Lifetime access." (owner,
    12 Oct 2026, ISS-0029 item 11; Restore purchase left it on 8 Dec, #613 H): no device line or
    refund note. No Still Pro
    surface states a number of extras (owner rule, 12 Oct 2026). -->
  <!-- Mirrors ProOfferCard: verify and failed ownership or a failed purchase show their own
    state, never the spinner. A residual held access counts as checking unless verify is held. -->
  {#if plans && plans.offer.state !== "unknown" && !restoreHeld && state !== "pending" &&
      !verificationRequired && !signInToRestore &&
      (((ownership === "owned" || ownership === "none") && !held) ||
        ((plans.offer.state === "trial_ended" || plans.offer.state === "plan_ended") && !accessChecking))}
    <TrialStatusCard model={plans} placement="settings" host="apple" />
  {:else if ownership === "owned" && (!plans || (plans.offer.state === "owned_lifetime" && !verificationRequired))}
    <div class="offer-head">
      <h2 class="card-title">Still Pro</h2>
      <span class="access-tag boxed success">Still Pro Purchased</span>
    </div>
    <p class="card-body">
      You have Still Pro. New controls start off, so turn on the ones you want.
    </p>
  {:else if verificationRequired}
    <h2 class="card-title">Still Pro</h2>
    <div class="status-line" data-tone="caution" role="status">
      <span class="glyph"><Glyph name="clock" size={16} /></span>
      <div class="status-body">
        <span>Your purchase needs to be verified.</span>
      </div>
    </div>
    {#if state === "failed"}
      <!-- The verification could not run (ISS-0138: nothing on this device yet, offline, or
        refused): the same answer the purchase screen gives, so a tap on Verify purchase is never
        silent, with Restore purchase still the way back below. -->
      <div class="status-line" data-tone="failed" role="alert">
        <span class="glyph"><Glyph name="alert" size={16} /></span>
        <div class="status-body">
          <span>The purchase wasn’t confirmed.</span><span
            class="muted"
            style="font-size:calc(12.5px * var(--text-scale, 1));"
            >If you were charged, Restore purchase will find it.</span
          >
        </div>
      </div>
    {/if}
  {:else if (ownership === "checking" || accessChecking || (accessHeld && !accessVerify)) && ownership !== "verify" && ownership !== "failed" && state !== "failed"}
    <h2 class="card-title">Still Pro</h2>
    <div class="status-line" data-tone="pending" role="status">
      <span class="glyph"><Glyph name="spinner" size={16} /></span>
      <div class="status-body">
        <span>Checking your Still Pro access…</span><span
          class="muted"
          style="font-size:calc(12.5px * var(--text-scale, 1));"
          >Your free controls keep working while this finishes.</span
        >
      </div>
    </div>
  {:else}
    <div class="offer-head"><h2 class="card-title">Still Pro</h2></div>
    {#if signInToRestore}
      <!-- ISS-0132 (owner, 6 Nov 2026): the line, then Sign in, and nothing else. -->
      <p class="card-body">Bought Still Pro before? Sign in to restore it.</p>
      <button
        type="button"
        class="primary block"
        onclick={() => {
          if (signInToRestore) onSignInToRestore?.();
        }}>Sign in</button
      >
    {:else if ready}
      <button
        type="button"
        class="primary block"
        aria-busy={state === "pending" || undefined}
        aria-disabled={state === "pending" || undefined}
        onclick={() => {
          if (ready && state === "idle") onBuy?.();
        }}
        >{state === "pending" ? "Waiting for Apple…" : "Get Still Pro"}</button
      >
      <!-- Owner (19 Oct screens review): the line sits under the button, as on the Settings
        sync card. -->
      {#if offer?.priceNote}<p class="card-body">{offer.priceNote}</p>{/if}
    {:else if ownership === "verify" || (accessVerify && ownership !== "failed")}
      <div class="status-line" data-tone="caution" role="status">
        <span class="glyph"><Glyph name="clock" size={16} /></span>
        <div class="status-body">
          <span>Still Pro needs to be verified again.</span>
        </div>
      </div>
    {:else if ownership === "failed"}
      <div class="status-line" data-tone="failed" role="alert">
        <span class="glyph"><Glyph name="alert" size={16} /></span>
        <div class="status-body">
          <span>We couldn’t finish checking. Nothing changed.</span><span
            class="muted"
            style="font-size:calc(12.5px * var(--text-scale, 1));"
            >Your free controls and saved choices are unaffected.</span
          >
        </div>
      </div>
    {:else if state === "idle" && !restoreHeld}
      <div class="status-line" data-tone="info">
        <div class="status-body">
          <span>Still Pro can’t be bought here yet.</span><span
            class="muted"
            style="font-size:calc(12.5px * var(--text-scale, 1));"
            >Already bought it somewhere else? Restore it below.</span
          >
        </div>
      </div>
    {/if}
    {#if state === "failed"}
      <div class="status-line" data-tone="failed" role="alert">
        <span class="glyph"><Glyph name="alert" size={16} /></span>
        <div class="status-body">
          <!-- Only a Buy the App Store never started may say nothing was charged (ISS-0070);
            any other failure may follow a charge, so it points to Restore purchase. -->
          {#if notCharged}<span>Still Pro couldn’t be bought right now.</span><span
              class="muted"
              style="font-size:calc(12.5px * var(--text-scale, 1));"
              >Nothing was charged. Make sure you’re signed in to the App Store, then try again.</span
            >{:else}<span>The purchase wasn’t confirmed.</span><span
              class="muted"
              style="font-size:calc(12.5px * var(--text-scale, 1));"
              >If you were charged, Restore purchase will find it.</span
            >{/if}{#if onRetry}<button
              type="button"
              class="link status-action"
              disabled={!retryReady}
              onclick={() => {
                if (retryReady) onRetry?.();
              }}>Try again</button
            >{/if}
        </div>
      </div>
    {:else if state === "success"}
      <div class="status-line" data-tone="success" role="status">
        <span class="glyph"><Glyph name="check" size={16} /></span>
        <div class="status-body">
          <span
            >Still Pro is ready. New controls start off, so turn on the ones you
            want.</span
          >
        </div>
      </div>
    {/if}
  {/if}
  <!-- #613 H (owner, 8 Dec 2026: "remove the restore purchase option. that can remain on the next
    screen"): no Restore purchase beside Get Still Pro. Every other state keeps it, as their
    wording points at it; the Still Pro screen keeps it in every state it has it. -->
  {#if ownership !== "owned" && !signInToRestore && !buyShown}<button
      type="button"
      class="link"
      disabled={!restoreReady}
      onclick={() => {
        if (restoreReady) onRestore?.();
      }}>Restore purchase</button
    >{/if}
</section>
