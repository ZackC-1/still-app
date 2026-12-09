<script module lang="ts">
  import type { BrowserProDeps } from "../../lib/browser-pro.js";

  let bound: BrowserProDeps | undefined;

  /**
   * Called by the options page each time it loads this wrapper (paid-tier builds only), with its
   * controller and the background-backed checkout seam when the build has the sign-in spine, and
   * undefined otherwise. Unbound, the card stays informational: no Buy and no Restore.
   */
  export function bindBrowserPro(deps: BrowserProDeps | undefined): void {
    bound = deps;
  }
</script>

<script lang="ts">
  import { tick, untrack } from "svelte";
  import type { SignInPriceStep } from "@still/core/ui";
  import ExtensionSettings from "@still/core/ui/v3/ExtensionSettings.svelte";
  import type { ExtensionSettingsProps } from "@still/core/ui/v3/extension-settings-presentation";
  import {
    createBrowserPro,
    INITIAL_BROWSER_PRO_STATE,
    type BrowserProState,
  } from "../../lib/browser-pro.js";
  import { browserProOwnership, proAccessVerdict } from "@still/core/ui/v3/pro-access-verdict";
  import { useSiteAccessCard } from "../../lib/site-access-card.svelte.js";
  import { stillProPriceAmount, stillProPriceLine } from "../../lib/still-pro-price.js";

  const props: ExtensionSettingsProps = $props();
  const deps = bound;
  // ISS-0037: warn at the top when the browser withholds Still's four sites, with Allow.
  const siteAccess = useSiteAccessCard();
  let flowState = $state.raw<BrowserProState>(INITIAL_BROWSER_PRO_STATE);
  const flow = deps
    ? createBrowserPro(deps, (next) => {
        flowState = next;
      })
    : undefined;
  // The committed access observation is the only authority. Historical Boolean entitlements,
  // a reconcile's own answer and the existence of a navigation destination cannot verify Pro.
  let ownership = $derived(browserProOwnership(proAccessVerdict(props.access)));
  // The account the flow last observed: until it has seen the one that just signed in, its answers
  // (Buy offered or not) belong to the previous state, so the price step waits (#613 D).
  let observedUser = $state<string | null | undefined>(undefined);
  $effect(() => {
    const userId = deps?.controller.userId ?? null;
    flow?.observe({
      userId,
      signInOpen: deps?.controller.signInOpen ?? false,
      ownership,
    });
    observedUser = userId;
  });
  $effect(() => () => flow?.stop());
  let hostRoot = $state<HTMLDivElement>();
  let offerReported = false;
  // The inline settings card is itself the browser offer. Count it once per page only when a
  // sellable card actually enters the visible viewport; loading Settings is not an impression.
  $effect(() => {
    if (!hostRoot || !deps?.analytics || offerReported || ownership !== "none" || flowState.channel !== "ready"
        || typeof IntersectionObserver === "undefined") return;
    const card = hostRoot.querySelector('section[aria-label="Still Pro"]');
    if (!card) return;
    let live = true;
    let inView = false;
    const report = () => {
      if (!live || offerReported || !inView || document.visibilityState !== "visible") return;
      offerReported = true;
      try { deps.analytics?.track("paywall_viewed", { trigger: "settings_card", where: "options" }); } catch { /* Optional measurement. */ }
    };
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) if (entry.target === card) inView = entry.isIntersecting;
      report();
    });
    observer.observe(card);
    document.addEventListener("visibilitychange", report);
    return () => {
      live = false;
      observer.disconnect();
      document.removeEventListener("visibilitychange", report);
    };
  });

  // The price step (#613 D): signed out, Get Still Pro opens the purchase sign-in, and when that
  // sign-in completes the same panel asks once more, with the price, instead of closing. The panel
  // never offers a purchase this card would not offer: it reads the same answers Buy reads, and it
  // closes in every state where the card shows a message instead of Get Still Pro.
  const priceAmount = stillProPriceAmount();
  let priceStepState = $derived.by((): SignInPriceStep["status"] | "closed" => {
    const controller = deps?.controller;
    if (!flow || !controller || controller.userId === null) return "closed";
    // A sign-out or another account signing in closes it.
    if (controller.priceStepFor != null && controller.priceStepFor !== controller.userId) return "closed";
    // Already owned (or protected otherwise): Settings shows Still Pro as today.
    if (ownership === "owned" || ownership === "hidden") return "closed";
    if (observedUser !== controller.userId) return "checking";
    if (flowState.purchase === "opening" || flowState.purchase === "waiting") return "waiting";
    // Checkout failed, or Firefox's purchase permission was declined: the card says why.
    if (flowState.purchase === "failed" || flowState.restore?.state === "permission") return "closed";
    if (flowState.restore?.state === "checking" || flowState.restore?.state === "verify") return "checking";
    // "Verify again" is Still still checking while the new account's first re-check is running
    // (the background marks its evidence unknown until its reconcile lands), while a renewal runs,
    // or while a known answer is held for one (a page left hidden renews when shown again). It
    // closes only once a check ran and access still needs verifying, or Still can't check offline.
    if (ownership === "verify") {
      if (flowState.offlineNone) return "closed";
      return flowState.renewing || flowState.knownAnswer || !flowState.accountChecked ? "checking" : "closed";
    }
    if (ownership === "checking" || flowState.channel === "unknown" || flowState.channel === "checking")
      return "checking";
    // Sales unavailable, or offline.
    if (flowState.channel !== "ready") return "closed";
    return "ready";
  });
  const priceStep: SignInPriceStep = {
    ...(priceAmount ? { price: priceAmount } : {}),
    get status() {
      return priceStepState === "closed" ? "checking" : priceStepState;
    },
    // The card's own buy path, synchronously inside the panel's click (Firefox's purchase
    // permission prompt and the checkout tab need the user action); all its guards still apply.
    buy: () => flow?.buy(),
  };
  $effect(() => {
    const controller = deps?.controller;
    if (!flow || !controller?.offerPriceStep) return;
    // Once per mount: the offer reads the step on show, which must not make this effect re-run.
    untrack(() => {
      controller.offerPriceStep?.(priceStep);
      // This card was rebuilt while the step showed and has just taken it over: check the account
      // and resume a checkout it already has open.
      if (controller.priceStep === priceStep) flow.resume();
    });
    return () => untrack(() => controller.withdrawPriceStep?.(priceStep));
  });
  $effect(() => {
    if (deps?.controller.priceStep === priceStep && priceStepState === "closed")
      deps.controller.closePriceStep?.();
  });
  // On close, focus returns to this card's Get Still Pro; when the card does not offer it (waiting
  // for checkout, an error, or Still Pro owned), to the Still Pro card itself, else the page's
  // first heading, never the page's body.
  let priceStepShown = false;
  $effect(() => {
    const shown = deps?.controller.priceStep === priceStep;
    if (priceStepShown && !shown) void tick().then(focusAfterPriceStep);
    priceStepShown = shown;
  });
  function focusAfterPriceStep(): void {
    const card = hostRoot?.querySelector<HTMLElement>('section[aria-label="Still Pro"]');
    const buy = card?.querySelector<HTMLButtonElement>("button.primary");
    if (buy && !buy.disabled) {
      buy.focus();
      return;
    }
    const target = card ?? hostRoot?.querySelector<HTMLElement>("h1, h2");
    if (!target) return;
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.focus({ preventScroll: true });
  }

  // Signed in, Restore is the scoped re-check; signed out it needs the normal sign-in first.
  let onRestore = $derived(
    flow && deps && (deps.controller.userId || deps.controller.canSignIn)
      ? () => flow.restore()
      : undefined,
  );
  let pro = $derived.by((): ExtensionSettingsProps["pro"] => {
    if (ownership === "hidden") return undefined;
    // Purchased: the settings page shows its Still Pro card as "Purchased", beside the sync card.
    if (ownership === "owned") return { ownership: "owned", channel: "unverified" };
    // A known none going stale is renewed quietly (ISS-0072): "verify again" only if that fails.
    if (ownership === "verify" && flowState.renewing)
      return { ownership: "checking", channel: "unverified", onRestore };
    // Gone stale while offline, the known none is kept (ISS-0090): Still can't check right now.
    if (ownership === "verify" && flowState.offlineNone)
      return { ownership: "none", channel: "offline", onRestore };
    if (ownership === "verify") return { ownership: "verify", channel: "unverified", onRestore };
    if (ownership === "checking" || flowState.channel === "checking")
      return { ownership: "checking", channel: "unverified", onRestore };
    if (!flow || flowState.channel !== "ready")
      return {
        ownership: "none",
        channel: flowState.channel === "offline" ? "offline" : "unverified",
        onRestore,
      };
    // Known none, and the background says this build may sell here: Buy, with the configured price
    // line for the reviewed offer under it when one is configured (owner, 21 Oct), else nothing.
    const priceLine = stillProPriceLine();
    return {
      ownership: "none",
      channel: "ready",
      offer: { price: "", checkoutPriced: true, ...(priceLine ? { priceLine } : {}) },
      state:
        flowState.purchase === "opening" || flowState.purchase === "waiting"
          ? "pending"
          : flowState.purchase === "failed"
            ? "failed"
            : "idle",
      onBuy: () => flow.buy(),
      // Get Still Pro, signed out: the purchase sign-in (ISS-0123), not the settings-sync one.
      onSignIn: deps?.controller.canSignIn ? () => deps.controller.openSignIn("purchase") : undefined,
      onRestore,
      onRetry: () => flow.retry(),
    };
  });
</script>

<!-- Keep the approved compact card; the existing full purchase view owns the inventory. -->
<div bind:this={hostRoot} style="display: contents">
<ExtensionSettings
  {...props}
  {pro}
  proReturnGuidance={props.phone ? "To return to Still’s controls, open a website, then choose Firefox’s three-dot menu → Extensions → Still." : undefined}
  restore={flowState.restore}
  siteAccess={siteAccess.current}
/>
</div>
