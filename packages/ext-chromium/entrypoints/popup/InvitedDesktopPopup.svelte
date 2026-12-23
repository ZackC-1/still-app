<script lang="ts">
  import TrialStatusCard from "@still/core/ui/v3/TrialStatusCard.svelte";
  import type { FeatureId } from "@still/shared-types";
  import { onMount } from "svelte";
  import DesktopPopup from "@still/core/ui/v3/DesktopPopup.svelte";
  import type { DesktopPopupProps } from "@still/core/ui/v3/presentation";
  import {
    presentInvitation,
    syncInvitationPresentation,
  } from "@still/core/ui/v3/popup-invitation-flow";
  import { openBrowserPro } from "../../lib/pro-navigation.js";
  import { popupInvitationHost } from "../../lib/invitation-popup-host.js";
  import { useSiteAccessCard } from "../../lib/site-access-card.svelte.js";

  let props: DesktopPopupProps = $props();
  // ISS-0037: warn at the top when the browser withholds Still's four sites, with Allow.
  const siteAccess = useSiteAccessCard();
  const host = popupInvitationHost();
  let shown = $state.raw<{
    installation: string;
    kind: "sync";
  } | null>(null);
  let closed = $state(false);

  onMount(() => {
    if (!host || host.started) return;
    host.started = true;
    // The popup hides the card during its own setup state or a pending, failed or cautioned
    // account state. Say so up front, so nothing is reserved or consumed unseen.
    // The same conditions DesktopPopup uses to hide the card, read now and again right before
    // the commit (an account status can arrive while the background decides). The site access
    // card (ISS-0037) also holds it: no sync ask while Still cannot work, or just after
    // access came back. Nothing is asked until the browser has answered the access question, so
    // the one card is never committed and then left beside the warning.
    const holdNow = (): "setup" | "error" | undefined => {
      const tone = props.account?.status?.tone;
      return props.desktopSetup || siteAccess.current
        ? "setup"
        : tone === "pending" || tone === "failed" || tone === "caution"
          ? "error"
          : undefined;
    };
    void siteAccess.settled.then(() => presentInvitation(
      host.port,
      host.opening,
      (reserved) => {
        const kind = reserved.reservation.kind;
        if (kind === "sync")
          shown = {
            installation: reserved.installation,
            kind,
          };
      },
      holdNow(),
      () => holdNow() === undefined,
    ));
  });

  let offer = $derived(props.onSeePro && host?.trial?.present(props.access, () => void openBrowserPro("popup_card")));
  // Verified access and trial eligibility are independent of the sales availability check.
  let ready = $derived(offer && offer.plans.offer.state !== "plans_only" ? true : props.proOfferReady);
  function locked(feature?: FeatureId) {
    if (feature && host?.trial) {
      host.trial.locked();
      void openBrowserPro("locked_switch", feature);
    } else props.onSeePro?.();
  }
  const invitation = $derived(
    host && shown?.kind === "sync" && !host.controller.userId
      ? syncInvitationPresentation({
          installation: shown.installation,
          opening: host.opening,
          surface: host.surface,
          closed,
          onSignIn: () => {
            closed = true;
            host.controller.openSignIn();
          },
          onNotNow: () => {
            closed = true;
          },
        })
      : undefined,
  );
</script>

<DesktopPopup
  {...props}
  {invitation}
  proOfferReady={ready}
  plans={offer ? { ...offer.plans, card: TrialStatusCard } : props.plans}
  onOfferShown={offer?.onOfferShown ?? props.onOfferShown}
  onSeePro={props.onSeePro ? locked : undefined}
  invitationVariant="d28"
  siteAccess={siteAccess.current}
/>
