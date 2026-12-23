<script lang="ts">
  import { onDestroy } from "svelte";
  import type { AppleOnboardingProps } from "./apple-onboarding-presentation.js";
  import type { OperationStatus } from "./extension-settings-presentation.js";
  import TrialStatusCard from "./TrialStatusCard.svelte";
  import ServiceIcon from "../components/ServiceIcon.svelte";
  import Glyph from "./Glyph.svelte";
  import "./design/styles.css";
  import "./apple-onboarding-layout.css";
  let {
    step,
    platform,
    onBack,
    onContinue,
    setup,
    detection,
    onAssertEnabled,
    onDoLater,
    offer,
    onSetupShown,
    onOpenSafari,
    onGoToSettings,
    completion,
  }: AppleOnboardingProps = $props();
  let macOn = $derived(
    platform === "mac" &&
      detection?.verified === true &&
      detection.state === "on",
  );
  let macWaiting = $derived(
    platform === "mac" &&
      detection?.verified === true &&
      detection.state === "waiting",
  );
  $effect(() => {
    if (step === 3) onSetupShown?.();
  });

  const services = { YouTube: "youtube", Instagram: "instagram", Facebook: "facebook", TikTok: "tiktok" } as const;
  function serviceFor(word: string) {
    return Object.hasOwn(services, word) ? services[word as keyof typeof services] : undefined;
  }
  let mounted = true;
  onDestroy(() => {
    mounted = false;
  });
  function back() {
    if (mounted && step > 1) onBack?.();
  }
  function continueStep() {
    if (mounted && (step === 1 || (step === 2 && macOn))) onContinue?.();
  }
  function openSetup() {
    if (mounted && step === 2 && !macOn) setup?.onOpen?.();
  }
  function assertEnabled() {
    if (mounted && step === 2 && platform === "ios") onAssertEnabled?.();
  }
  function doLater() {
    if (mounted && step === 2 && platform === "mac" && !macOn) onDoLater?.();
  }
  function openSafari() {
    if (mounted && step === 3) onOpenSafari?.();
  }
  function goToSettings() {
    if (mounted && step === 3) onGoToSettings?.();
  }
  function completionAction() {
    if (mounted && step === 3) completion?.onAction?.();
  }
</script>

{#snippet instruction(line: string)}
  {#each line.split(/\b(YouTube|Instagram|Facebook|TikTok|Settings|Safari|Apps|Extensions|Still)\b/) as word, index (index)}
    {@const service = serviceFor(word)}
    {#if service}<strong class="ob-service"><ServiceIcon {service} size={15} />{word}</strong>{:else if index % 2}<strong>{word}</strong>{:else}{word}{/if}
  {/each}
{/snippet}

{#snippet mark()}
  <div
    class="still-logo"
    role="img"
    aria-label="Still"
    translate="no"
    style="--logo-mark-size:64px;"
  >
    <svg class="mark" viewBox="0 0 48 48" aria-hidden="true">
      <rect width="48" height="48" rx="13" fill="var(--still-blue)" />
      <line
        x1="9"
        y1="30"
        x2="39"
        y2="30"
        stroke="#fff"
        stroke-width="2.4"
        stroke-linecap="round"
      />
      <circle cx="24" cy="26.4" r="3.6" fill="#fff" />
    </svg>
  </div>
{/snippet}

{#snippet operationLine(operation: OperationStatus, action: () => void)}
  <div
    class="status-line"
    data-tone={operation.tone}
    role={operation.tone === "failed" ? "alert" : "status"}
  >
    <div class="status-body">
      <span>{operation.text}</span
      >{#if operation.detail}<span
          class="muted"
          style="font-size:calc(12.5px * var(--text-scale, 1));"
          >{operation.detail}</span
        >{/if}{#if operation.actionLabel}<button
          type="button"
          class="link status-action"
          disabled={!operation.onAction}
          onclick={action}>{operation.actionLabel}</button
        >{/if}
    </div>
  </div>
{/snippet}

<main class="still-ui ob">
  <div class="ob-col">
    <div class="ob-top">
      {#if step > 1}<button
          type="button"
          class="link"
          disabled={!onBack}
          onclick={back}>Back</button
        >{:else}<span></span>{/if}
      <span>Step {step} of 3</span>
    </div>
    <div class="ob-main">
      {#if step === 1}
        {@render mark()}
        <h1>Welcome to Still</h1>
        <p class="lede">{@render instruction("Still removes distractions like YouTube Shorts, Instagram + Facebook Reels and TikTok from Safari.")}</p>
        <p class="lede">{@render instruction("Still does not function inside your YouTube, Instagram, Facebook or TikTok apps.")}</p>
        <p class="caption">Free. No account needed.</p>
      {:else if step === 2}
        <h1>Turn on Still in Safari</h1>
        <p class="lede">To use Still in <strong>Safari</strong>:</p>
        {#if setup}<section class="card card-stack">
            <ol class="onboarding-steps">
              {#each setup.steps as line, index (index)}<li>
                  {@render instruction(line)}
                </li>{/each}
            </ol>
          </section>{/if}
        {#if macWaiting || macOn}
          <div
            class="status-line"
            data-tone={macOn ? "success" : "pending"}
            role="status"
          >
            <span class="glyph"
              ><Glyph name={macOn ? "check" : "spinner"} size={16} /></span
            >
            <div class="status-body">
              <span
                >{macOn
                  ? "Still is on in Safari."
                  : "Waiting for Still in Safari…"}</span
              >
            </div>
          </div>
        {/if}
      {:else}
        {@render mark()}
        <h1>Distractions are now cleared away</h1>
        {#if offer}
          <section class="card card-stack">
            <TrialStatusCard placement="setup" host="apple" disabled={offer.disabled}
              model={{ offer: { state: "trial_available_signed_out" }, onTrial: offer.onTryFree, onPlans: offer.onSeePlans }} />
          </section>
        {/if}
        {#if completion}{@render operationLine(
            completion,
            completionAction,
          )}{/if}
      {/if}
    </div>
    <div class="ob-actions">
      {#if step === 1 || (step === 2 && macOn)}
        <button
          type="button"
          class="primary block"
          disabled={!onContinue}
          onclick={continueStep}>Continue</button
        >
      {:else if step === 2}
        {#if setup}<button
            type="button"
            class="primary block"
            disabled={!setup.onOpen}
            onclick={openSetup}>{setup.actionLabel}</button
          >{/if}
        {#if platform === "mac"}<button
            type="button"
            class="link"
            disabled={!onDoLater}
            onclick={doLater}>Do this later</button
          >{:else}<button
            type="button"
            class="link"
            disabled={!onAssertEnabled}
            onclick={assertEnabled}>I’ve turned it on</button
          >{/if}
      {:else}
        <button
          type="button"
          class="primary block"
          disabled={!onOpenSafari}
          onclick={openSafari}>Open Safari</button
        >
        <button
          type="button"
          class="link"
          disabled={!onGoToSettings}
          onclick={goToSettings}>Go to Settings</button
        >
      {/if}
    </div>
  </div>
</main>

<style>
  /* Keep the visible link spacing while giving touch users the full tap target. */
  @media (any-pointer: coarse) {
    :is(.ob-top, .ob-actions) > .link {
      position: relative;
    }
    :is(.ob-top, .ob-actions) > .link::before {
      content: "";
      position: absolute;
      inset: min(0px, calc((100% - var(--tap-target)) / 2));
      min-inline-size: var(--tap-target);
      min-block-size: var(--tap-target);
    }
  }
</style>
