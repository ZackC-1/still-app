<script module lang="ts">
  import {
    settingsRestoreHost,
    type SettingsRestoreHost,
  } from "../../lib/settings-restore.js";

  let bound: SettingsRestoreHost | undefined;

  /**
   * Called by the options page each time it loads this wrapper (free V3 builds), with its
   * controller when the build has the sign-in spine and undefined otherwise. Unbound, the wrapper
   * renders the settings page with no Restore link.
   */
  export function bindSettingsRestore(
    controller: SettingsRestoreHost["controller"] | undefined,
  ): void {
    bound = controller ? settingsRestoreHost(controller) : undefined;
  }
</script>

<script lang="ts">
  import ExtensionSettings from "@still/core/ui/v3/ExtensionSettings.svelte";
  import type {
    ExtensionSettingsProps,
    RestoreStatusCardProps,
  } from "@still/core/ui/v3/extension-settings-presentation";
  import { createBrowserSettingsRestore } from "@still/core/ui/v3/browser-settings-restore";
  import { useSiteAccessCard } from "../../lib/site-access-card.svelte.js";

  // The free V3 settings page: its free-period "Restore purchase" link (owner decisions 62 and 73,
  // new-sync builds with the sign-in spine) and the site access warning (ISS-0037). Loaded in place
  // of ExtensionSettings by every free V3 build, including the unconfigured one, which has no
  // sign-in and so binds no Restore; every other prop passes through unchanged. The props are named
  // one by one rather than spread: a rest/spread would add a Svelte runtime helper to the chunk
  // every build shares, changing configured 2.x bundles. The wrapper test fails if
  // ExtensionSettingsProps gains a prop this list does not forward.
  let {
    settings,
    access,
    onGlobalChange,
    onServiceChange,
    onFeatureChange,
    sectionMemory,
    proInterest,
    services,
    features,
    labels,
    phone,
    proReturnGuidance,
    onOpenLockedPro,
    platformKnown,
    commandsDisabled,
    sync,
    pro,
    proHandoff,
    restore,
    link,
    sharing,
    privacyActions,
    setup,
    help,
    unsupportedText,
  }: Omit<ExtensionSettingsProps, "onRestore" | "siteAccess"> = $props();
  const siteAccess = useSiteAccessCard();
  const host = bound;
  let card = $state.raw<RestoreStatusCardProps | undefined>(undefined);
  const flow = host
    ? createBrowserSettingsRestore({
        check: host.check,
        // Signed out, Restore purchase opens the restore sign-in (owner ruling C, 22 Oct 2026).
        openSignIn: () => host.controller.openSignIn("restore"),
        publish: (next) => {
          card = next;
        },
      })
    : undefined;
  $effect(() => {
    const userId = host?.controller.userId ?? null;
    const signInOpen = host?.controller.signInOpen ?? false;
    flow?.observe({ userId, signInOpen });
  });
  $effect(() => () => flow?.stop());
  // Signed out, the link needs the normal sign-in; without one there is nothing to check.
  let onRestore = $derived(
    flow && host && (host.controller.userId || host.controller.canSignIn)
      ? () => flow.request()
      : undefined,
  );
</script>

<ExtensionSettings
  {settings}
  {access}
  {onGlobalChange}
  {onServiceChange}
  {onFeatureChange}
  {sectionMemory}
  {proInterest}
  {services}
  {features}
  {labels}
  {phone}
  {proReturnGuidance}
  onOpenLockedPro={/* @still-paid */ onOpenLockedPro}
  {platformKnown}
  {commandsDisabled}
  {sync}
  {pro}
  {proHandoff}
  restore={card ?? restore}
  {onRestore}
  {link}
  {sharing}
  {privacyActions}
  {setup}
  siteAccess={siteAccess.current}
  {help}
  {unsupportedText}
/>
