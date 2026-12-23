<script lang="ts">
  import { untrack } from "svelte";
  import TrialStatusCard from "./TrialStatusCard.svelte";
  import PlanPicker from "./PlanPicker.svelte";
  import { trialAvailable } from "./offer-presentation.js";
  import type { PurchaseViewProps } from "./purchase-presentation.js";
  import type { OperationStatus } from "./extension-settings-presentation.js";
  import Glyph from "./Glyph.svelte";
  import { DATA_PERMISSION_COPY } from "../data-permission.js";
  import StaticProControlList from "./StaticProControlList.svelte";
  import AppleProBuyButton from "./AppleProBuyButton.svelte";
  import "./design/styles.css";

  let props: PurchaseViewProps = $props();
  let owned = $derived(
    props.access.verified &&
      (props.access.state === "owned" || props.access.state === "purchased"),
  );
  let completed = $derived(
    props.access.verified &&
      ["owned", "purchased", "protected", "free"].includes(props.access.state),
  );
  let confirmedAccount = $derived(
    props.host === "browser" &&
      props.account?.confirmed &&
      Boolean(props.account.id.trim()),
  );
  let restoreState = $derived(
    props.restore?.verified &&
      props.restore.state !== "unknown" &&
      (!["nothing", "restored"].includes(props.restore.state) ||
        props.restore.conclusive)
      ? props.restore.state
      : undefined,
  );
  let restoreHeld = $derived(
    Boolean(props.restore) && restoreState !== "nothing",
  );
  let confirmedSuccess = $derived(
    props.purchase.state === "success" && props.purchase.confirmed,
  );
  let trustedRoute = $derived(
    props.host === "apple" ? props.native.verified : props.checkout.verified,
  );
  let acquisitionAuthority = $derived(
    props.access.verified &&
      props.access.state === "none" &&
      props.channel === "ready" &&
      props.offer?.verified &&
      Boolean(props.offer.price.trim()) &&
      trustedRoute &&
      !restoreHeld,
  );
  let canAcquire = $derived(
    acquisitionAuthority &&
      !props.purchase.verificationRequired &&
      (props.purchase.state === "idle" || props.purchase.state === "failed"),
  );
  let actionAvailable = $derived(
    props.host === "apple"
      ? Boolean(props.native.onBuy)
      : confirmedAccount
        ? Boolean(props.checkout.onRequest)
        : Boolean(props.onSignIn),
  );
  let restoreAvailable = $derived(
    props.host === "apple"
      ? props.native.verified && Boolean(props.native.onRestore)
      : props.restorePort.verified &&
          (confirmedAccount
            ? Boolean(props.restorePort.onRequest)
            : Boolean(props.onSignIn)),
  );
  // ISS-0132: signed out with a historical purchase and nothing owned. The screen offers only
  // the sign-in that restores it, never Get Still Pro or Restore purchase.
  let signInToRestore = $derived(
    props.host === "apple" &&
      Boolean(props.native.onSignInToRestore) &&
      props.access.verified &&
      props.access.state === "none" &&
      !restoreHeld &&
      !props.purchase.verificationRequired &&
      (props.purchase.state === "idle" || props.purchase.state === "failed"),
  );
  let showPlans = $derived(
    props.plans && props.plans.offer.state !== "unknown" && props.access.verified &&
      (props.access.state === "none" || owned ||
        (props.host === "apple" && props.access.state === "verify" &&
          (props.plans.offer.state === "trial_ended" || props.plans.offer.state === "plan_ended"))) &&
      !props.purchase.verificationRequired && !signInToRestore && !restoreHeld &&
      (props.host === "apple" || props.purchase.state !== "success"),
  );
  let visibleOffer = $derived(showPlans && props.purchase.state !== "pending" &&
    props.plans?.offer.state !== "owned_lifetime" ? props.onPlansVisibility : undefined);
  $effect(() => {
    const report = visibleOffer;
    if (!report) return;
    const visible = () => untrack(() => report(document.visibilityState === "visible"));
    visible();
    document.addEventListener("visibilitychange", visible);
    return () => {
      document.removeEventListener("visibilitychange", visible);
      untrack(() => report(false));
    };
  });
  let restoreAllowed = $derived(
    props.plans?.trial !== "busy" && props.purchase.state !== "pending" &&
    ((!completed && props.purchase.state !== "success") ||
      (props.host === "apple" && owned && !!props.plans &&
        ["trial_active", "trial_ending", "subscribed"].includes(props.plans.offer.state))) &&
      !restoreHeld &&
      !signInToRestore,
  );
  function signIn() {
    if (signInToRestore && props.host === "apple") props.native.onSignInToRestore?.();
  }
  // Owner (22 Oct 2026): the Apple app says "Apple Account" (Apple's name since 2023); the
  // browsers say "account".
  let restoreMessages = $derived({
    checking: {
      tone: "pending",
      text: "Checking for Still Pro purchases…",
      detail: "Your free controls keep working while this finishes.",
    },
    restored: {
      tone: "success",
      text: "Still Pro is restored on this device.",
    },
    nothing:
      props.host === "apple"
        ? {
            tone: "info",
            text: "No Still Pro purchase was found for this Apple Account.",
            detail:
              "Bought it with another Apple Account? Sign in with that one and try again.",
          }
        : {
            tone: "info",
            text: "No Still Pro purchase was found for this account.",
            detail:
              "Bought it with another account? Sign in with that one and try again.",
          },
    failed: {
      tone: "failed",
      text: "We couldn’t finish checking. Nothing changed.",
      detail: "Your free controls and saved choices are unaffected.",
      actionLabel: "Try again",
    },
    verify: {
      tone: "caution",
      text: "Still Pro needs to be verified again.",
      actionLabel: "Verify purchase",
    },
    // Firefox: the purchase-data permission was declined at Get Still Pro; no checkout started.
    permission: { tone: "info", text: DATA_PERMISSION_COPY.purchase },
  } satisfies Record<string, OperationStatus>);
  function acquire() {
    if (!canAcquire) return;
    if (props.host === "apple") props.native.onBuy?.();
    else if (confirmedAccount) props.checkout.onRequest?.();
    else props.onSignIn?.("purchase");
  }
  function restore() {
    if (!restoreAllowed || !restoreAvailable) return;
    if (props.host === "apple") props.native.onRestore?.();
    else if (confirmedAccount) props.restorePort.onRequest?.();
    else props.onSignIn?.("restore");
  }
  function restoreAction() {
    if (
      props.restore?.verified &&
      (props.restore.state === "failed" || props.restore.state === "verify")
    )
      props.restore.onAction?.();
  }
</script>

{#snippet status(operation: OperationStatus)}
  <div
    class="status-line"
    data-tone={operation.tone}
    role={operation.tone === "failed" ? "alert" : "status"}
  >
    {#if operation.tone !== "info"}<span class="glyph"
        ><Glyph
          name={operation.tone === "pending"
            ? "spinner"
            : operation.tone === "success"
              ? "check"
              : operation.tone === "failed"
                ? "alert"
                : "clock"}
          size={16}
        /></span
      >{/if}
    <div class="status-body">
      <span>{operation.text}</span>
      {#if operation.detail}<span
          class="muted"
          style="font-size:calc(12.5px * var(--text-scale, 1));"
          >{operation.detail}</span
        >{/if}
      {#if operation.actionLabel}<button
          type="button"
          class="link status-action"
          disabled={!operation.onAction}
          onclick={operation.onAction}>{operation.actionLabel}</button
        >{/if}
    </div>
  </div>
{/snippet}

<main class="still-ui ob" data-host={props.host}>
  <div class="ob-col">
    <div class="ob-top">
      <button
        type="button"
        class="link"
        disabled={!props.onBack}
        onclick={() => props.onBack?.()}
        >{props.host === "apple" ? "Close" : "Back to Still settings"}</button
      ><span></span>
    </div>
    <div class="ob-main" style="justify-content:flex-start;gap:16px;">
      <h1>Still Pro</h1>
      <!-- The Apple apps (#613 A1, A3; owner, 8 Dec 2026): no intro paragraph, so the list card
        follows the heading, and each list heading is the site's logo, then "{Site} Blocking". -->
      {#if props.host === "browser" && props.plans && trialAvailable(props.plans.offer)}
        <p class="lede">Free for 30 days. Then monthly, yearly or lifetime.</p>
      {:else if props.host !== "apple" && !props.plans}<p class="lede">
          More control over Instagram, Facebook and YouTube. One-time purchase.
          Lifetime access. No subscription.
        </p>{/if}
      <section class="card card-stack">
        <StaticProControlList
          controls={props.controls}
          gap={10}
          logos={props.host === "apple" || Boolean(props.plans)}
        />
      </section>
      {#if props.purchase.state === "failed"}{@render status(
          // Only a Buy the store never started may say nothing was charged (ISS-0070).
          props.host === "apple" && props.purchase.notCharged
            ? {
                tone: "failed",
                text: "Still Pro couldn’t be bought right now.",
                detail:
                  "Nothing was charged. Make sure you’re signed in to the App Store, then try again.",
              }
            : {
                tone: "failed",
                text: "The purchase wasn’t confirmed.",
                detail: "If you were charged, Restore purchase will find it.",
              },
        )}{/if}
      {#if restoreState}{@render status({
          ...restoreMessages[restoreState],
          onAction:
            props.restore?.onAction &&
            (restoreState === "failed" || restoreState === "verify")
              ? restoreAction
              : undefined,
        })}{/if}
    </div>
    <div class="ob-actions">
      {#if props.host === "apple" && props.purchase.verificationRequired}
        {@render status({
          tone: "caution",
          text: "Your purchase needs to be verified.",
          actionLabel: "Verify purchase",
          onAction: props.native.verified ? props.native.onVerify : undefined,
        })}
      {:else if showPlans && props.plans}
        {#if props.purchase.state === "pending"}
          <button type="button" class="primary block" disabled aria-busy="true">{props.host === "apple" ? "Waiting for Apple…" : "Waiting for checkout…"}</button>
        {:else}
          <TrialStatusCard model={props.plans} placement="plans" host={props.host}
            link={props.plans.variant === "lifetime_first"} />
          {#if trustedRoute && props.channel === "ready"}
            {#key props.plans.offer.state}
              <PlanPicker model={props.plans} host={props.host} />
            {/key}
          {:else if props.plans.offer.state !== "owned_lifetime"}
            <p class="caption">Still Pro can’t be bought here yet.</p>
          {/if}
        {/if}
      {:else if owned}
        {@render status({
          tone: "success",
          text: "You have Still Pro.",
          detail: "New controls start off, so turn on the ones you want.",
        })}
      {:else if !restoreHeld && !completed}
        {#if props.access.verified && props.access.state === "checking"}
          {@render status({
            tone: "pending",
            text: "Checking your Still Pro access…",
            detail: "Your free controls keep working while this finishes.",
          })}
        {:else if props.access.verified && (props.access.state === "verify" || props.access.state === "failed")}
          {@render status(restoreMessages[props.access.state])}
        {:else if confirmedSuccess}
          {@render status({
            tone: "success",
            text: "Still Pro is ready.",
            detail: "New controls start off, so turn on the ones you want.",
          })}
        {:else if signInToRestore}
          <!-- ISS-0132 (owner, 6 Nov 2026): the line, then Sign in, and nothing else. -->
          {@render status({
            tone: "info",
            text: "Bought Still Pro before? Sign in to restore it.",
          })}
          <button type="button" class="primary block" onclick={signIn}
            >Sign in</button
          >
        {:else if props.purchase.state !== "success" && props.access.verified && props.access.state !== "unknown"}
          {#if props.plans || !acquisitionAuthority}
            {@render status({
              tone: "info",
              text: "Still Pro can’t be bought here yet.",
              detail: "Already bought it somewhere else? Restore it below.",
            })}
          {:else if props.purchase.state === "pending"}
            <button
              type="button"
              class="primary block"
              disabled={true}
              aria-busy="true"
              aria-disabled="true"
              onclick={acquire}
              >{props.host === "apple"
                ? "Waiting for Apple…"
                : "Waiting for checkout…"}</button
            >
          {:else if props.host === "apple"}
            <AppleProBuyButton
              price={props.offer?.price}
              disabled={!canAcquire || !actionAvailable}
              onclick={acquire}
            />
          {:else}
            <button
              type="button"
              class="primary block"
              disabled={!canAcquire || !actionAvailable}
              onclick={acquire}>Get Still Pro</button
            >
          {/if}
        {/if}
      {/if}
      {#if confirmedSuccess}<button
          type="button"
          class="secondary block"
          disabled={!props.onBack}
          onclick={() => props.onBack?.()}
          >{props.host === "apple"
            ? "Back to Settings"
            : "Back to Still settings"}</button
        >{/if}
      {#if restoreAllowed}<button
          type="button"
          class="link"
          disabled={!restoreAvailable}
          onclick={restore}>Restore purchase</button
        >{/if}
      {#if !props.plans && acquisitionAuthority && !signInToRestore && (canAcquire || props.purchase.state === "pending")}<p
          class="caption"
          style="text-align:center;"
        >
          {props.host === "apple"
            ? "Payment is handled by Apple."
            : confirmedAccount
              ? "Checkout opens in a new tab."
              : "You’ll sign in first, so you can restore Still Pro in other browsers."}
        </p>{/if}
    </div>
  </div>
</main>

<style>
  /* D18 screen-only layout (`.ob*`), moved from the reference review.css with the same values. */
  .ob {
    min-height: 100%;
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding: 20px 24px 24px;
    box-sizing: border-box;
  }
  .ob-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: calc(13px * var(--text-scale, 1));
    color: var(--ink-secondary);
  }
  .ob-main {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 14px;
    justify-content: center;
  }
  .ob-main h1 {
    margin: 0;
    font-size: calc(28px * var(--text-scale, 1));
    line-height: 1.2;
    font-weight: 700;
    letter-spacing: -0.02em;
    text-wrap: balance;
  }
  .ob-main .lede {
    margin: 0;
    font-size: calc(16px * var(--text-scale, 1));
    line-height: 1.45;
    color: var(--ink-secondary);
    text-wrap: pretty;
  }
  .ob-actions {
    display: flex;
    flex-direction: column;
    gap: 12px;
    align-items: stretch;
  }
  .ob-actions .link {
    align-self: center;
  }
  .ob-col {
    width: 100%;
    max-width: 480px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    flex: 1;
    gap: 16px;
  }
</style>
