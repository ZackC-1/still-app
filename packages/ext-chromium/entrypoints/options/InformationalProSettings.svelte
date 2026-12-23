<script module lang="ts">
  import type { BrowserProPage } from "../../lib/browser-pro-page.svelte.js";

  let bound: BrowserProPage | undefined;

  /**
   * Called by the options page each time it loads this wrapper (paid-tier builds only), with the
   * page's one browser Pro flow (#625), or undefined when it has none. The page outlives every
   * card mount; unbound, the card stays informational: no Buy and no Restore.
   */
  export function bindBrowserProPage(page: BrowserProPage | undefined): void {
    bound = page;
  }
</script>

<script lang="ts">
  import { tick } from "svelte";
  import PurchaseView from "@still/core/ui/v3/PurchaseView.svelte";
  import { proValueBySite, rowsFor } from "@still/core/ui/v3/presentation";
  import { DATA_PERMISSION_COPY } from "@still/core/ui/data-permission";
  import ExtensionSettings from "@still/core/ui/v3/ExtensionSettings.svelte";
  import type { ExtensionSettingsProps } from "@still/core/ui/v3/extension-settings-presentation";
  import { browserProOwnership, proAccessVerdict } from "@still/core/ui/v3/pro-access-verdict";
  import { browserOfferVerdict, NO_BROWSER_OFFER_ACTIONS } from "../../lib/browser-offer-verdict.js";
  import { useSiteAccessCard } from "../../lib/site-access-card.svelte.js";

  const props: ExtensionSettingsProps = $props();
  const page = bound;
  // The page's flow starts at the card's first mount and lives until the page is destroyed; a
  // rebuilt card attaches to the same flow (attach() does nothing after the first call).
  page?.attach();
  // ISS-0037: warn at the top when the browser withholds Still's four sites, with Allow.
  const siteAccess = useSiteAccessCard();
  // The committed access observation is the only authority (ADR 0003). Unbound (isolated component
  // tests only; production always binds a page), the card is informational.
  let pro = $derived(
    page
      ? page.verdict.card
      : browserOfferVerdict(
          {
            ownership: browserProOwnership(proAccessVerdict(props.access)),
            flow: undefined,
            userId: null,
            canSignIn: false,
            observedUserId: undefined,
            priceLine: undefined,
          },
          NO_BROWSER_OFFER_ACTIONS,
        ).card,
  );
  let hostRoot = $state<HTMLDivElement>();
  let purchase = $derived(page?.purchase);
  let controls = $derived(props.platformKnown === false ? [] : proValueBySite(props.features)
    .flatMap(({ service, site }) => rowsFor(service)
      .filter(row => row.tier === "pro" && (!props.features || props.features.includes(row.id)))
      .map(row => ({ site, label: row.label }))));
  let showing = $derived(Boolean(purchase));
  let previouslyShown = false;
  $effect(() => {
    if (!showing || !page) {
      if (previouslyShown) void tick().then(focusAfterPriceStep);
      previouslyShown = false;
      return;
    }
    previouslyShown = true;
    const report = () => page.reportPlans(document.visibilityState === "visible");
    const heading = hostRoot?.querySelector("h1");
    heading?.setAttribute("tabindex", "-1");
    heading?.focus();
    heading?.scrollIntoView?.({ block: "start" });
    report();
    document.addEventListener("visibilitychange", report);
    return () => {
      document.removeEventListener("visibilitychange", report);
      page.reportPlans(false);
    };
  });
  // Count the inline settings card once per page only when a
  // sellable card actually enters the visible viewport; loading Settings is not an impression.
  $effect(() => {
    if (showing || !hostRoot || !page?.measuresOffer || !page.verdict.sellable || typeof IntersectionObserver === "undefined")
      return;
    const card = hostRoot.querySelector('section[aria-label="Still Pro"]');
    if (!card) return;
    let live = true;
    let inView = false;
    const report = () => {
      if (!live || !inView || document.visibilityState !== "visible") return;
      page.reportOfferViewed();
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

  // On close of the price step (#613 D), focus returns to this card's Get Still Pro; when the card
  // does not offer it (waiting for checkout, an error, or Still Pro owned), to the Still Pro card
  // itself, else the page's first heading, never the page's body.
  let priceStepShown = false;
  $effect(() => {
    const shown = page?.priceStepShown ?? false;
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
</script>

<div bind:this={hostRoot} style="display: contents">
  {#if page?.managementFailed}
    <p role="alert">We couldn’t open your subscription settings. Try again.</p>
  {/if}
  {#if purchase}
    <PurchaseView {...purchase} {controls} />
    {#if page?.restore?.state === "permission"}
      <p role="status">{DATA_PERMISSION_COPY.purchase}</p>
    {/if}
  {:else}
    <ExtensionSettings
      {...props}
      onOpenLockedPro={page?.modern ? (_opener, feature) => page?.openPlans("locked_switch", feature) : undefined}
      {pro}
      proReturnGuidance={props.phone ? "To return to Still’s controls, open a website, then choose Firefox’s three-dot menu → Extensions → Still." : undefined}
      restore={page?.restore}
      siteAccess={siteAccess.current}
    />
  {/if}
</div>
