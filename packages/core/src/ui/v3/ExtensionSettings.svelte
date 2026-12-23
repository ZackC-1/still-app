<script lang="ts">
  import SiteAccessCard from "./SiteAccessCard.svelte";
  import { PAID_TIER_ENABLED } from "@still/shared-types";
  import type { ExtensionSettingsProps } from "./extension-settings-presentation.js";
  import Toggle from "./Toggle.svelte";
  import Glyph from "./Glyph.svelte";
  import SettingsSiteList from "./SettingsSiteList.svelte";
  import {
    createProOfferLatch,
    proAccessChecking,
    proAccessHolds,
    proAccessVerdict,
    proOfferLatchKey,
    stillProTag,
  } from "./pro-access-verdict.js";
  import PopupProCard from "./PopupProCard.svelte";
  import SyncCard from "./SyncCard.svelte";
  import ProOfferCard from "./ProOfferCard.svelte";
  import RestoreStatusCard from "./RestoreStatusCard.svelte";
  import AccountLinkCard from "./AccountLinkCard.svelte";
  import SharingCard from "./SharingCard.svelte";
  import ConfirmationDialog from "./ConfirmationDialog.svelte";
  import { SHARED_DATA_COPY } from "./withdrawal-copy.js";
  import "./design/styles.css";
  let {
    settings,
    access,
    onGlobalChange,
    onServiceChange,
    onFeatureChange,
    commandsDisabled = false,
    sectionMemory,
    services,
    features,
    labels,
    phone = false,
    proReturnGuidance,
    onOpenLockedPro,
    platformKnown = true,
    sync,
    pro,
    proHandoff,
    proInterest,
    restore,
    onRestore,
    link,
    sharing,
    privacyActions,
    setup,
    siteAccess,
    help,
    unsupportedText,
  }: ExtensionSettingsProps = $props();
  let deleteTarget = $state<{
    address?: string;
    identity?: string;
    revision?: number;
    handler: () => void;
  } | null>(null);
  let deleteTargetCurrent = $derived(
    deleteTarget !== null &&
      deleteTarget.address === sync.account?.address &&
      deleteTarget.identity === sync.account?.identity &&
      deleteTarget.revision === sync.account?.revision &&
      deleteTarget.handler === sync.account?.onDeleteAccount,
  );
  $effect(() => {
    if (deleteTarget && !deleteTargetCurrent) deleteTarget = null;
  });
  // Purchase entries read the real snapshot: nothing here asks for money while Still is unsure.
  let verdict = $derived(proAccessVerdict(access));
  let knownMissing = $derived(verdict === "known_missing");
  let holds = $derived(proAccessHolds(verdict));
  let accessHeld = $derived(holds.checking || holds.verify);
  let accessChecking = $derived(holds.checking);
  let accessVerify = $derived(holds.verify);
  // The rows, and Safari's app hand-off (which takes no money here), draw from the latched access:
  // a sync or setting change re-confirms access and never takes the lock chips or the hand-off
  // card away (ISS-0032). The Still Pro card above keeps its own held "checking" state meanwhile.
  const offerAccess = createProOfferLatch();
  let shownAccess = $derived(offerAccess(access, proOfferLatchKey(sync.account)));
  let shownVerdict = $derived(proAccessVerdict(shownAccess));
  // Safari (no `pro` producer): the Still app owns Still Pro, so the settings page shows the same
  // compact card as the Safari popup, and it and the lock chips open the app (ISS-0032).
  let handoffReady = $derived(
    !pro && Boolean(proHandoff) && shownVerdict === "known_missing",
  );
  let handoffChecking = $derived(
    !pro && Boolean(proHandoff) && proAccessChecking(shownVerdict),
  );
  function openHandoff() {
    if (handoffReady) proHandoff?.();
  }
  let restoreHeld = $derived(
    restore?.state === "checking" ||
      restore?.state === "verify" ||
      restore?.state === "failed",
  );
  // The Still Pro card waits only while a Restore is checking or asks to verify. A failed Restore
  // changed nothing, so the card keeps what it showed, Get Still Pro included (ISS-0090).
  let proRestoreHeld = $derived(
    restore?.state === "checking" || restore?.state === "verify",
  );
  let proActionReady = $derived(
    pro !== undefined &&
      knownMissing &&
      pro.ownership === "none" &&
      !proRestoreHeld &&
      pro.state !== "pending" &&
      pro.state !== "failed" &&
      pro.state !== "success",
  );
  // Free period only (owner decisions 62 and 73): the compiled paid flag is off and no paid
  // producer is supplied. Inert while a Restore is held, as the Apple app's link is.
  let freeRestoreShown = $derived(
    !PAID_TIER_ENABLED && !pro && Boolean(onRestore),
  );
  let freeRestoreReady = $derived(freeRestoreShown && !restoreHeld);
  function requestFreeRestore() {
    if (freeRestoreReady) onRestore?.();
  }
  let proSection: HTMLDivElement | undefined = $state();
  function revealPro() {
    if (!proActionReady) return;
    const card = proSection?.querySelector<HTMLElement>(
      '[aria-label="Still Pro"]',
    );
    if (!card) return;
    card.setAttribute("tabindex", "-1");
    card.scrollIntoView?.({ block: "start" });
    card.focus({ preventScroll: true });
  }
  $effect(() => () => {
    deleteTarget = null;
  });
  let deleteConfirmation = $derived.by(() => {
    const target = deleteTarget;
    return target && deleteTargetCurrent
      ? () => confirmDelete(target)
      : undefined;
  });
  function confirmDelete(target: NonNullable<typeof deleteTarget>) {
    if (target !== deleteTarget) return;
    deleteTarget = null;
    if (
      target &&
      target.address === sync.account?.address &&
      target.identity === sync.account?.identity &&
      target.revision === sync.account?.revision &&
      target.handler === sync.account?.onDeleteAccount
    )
      target.handler();
  }
  // "Delete shared data on all devices": confirmed first, and only for the account it was asked for
  // (the same guard as Delete account: a sign-out or another account closes the confirmation).
  let sharedTarget = $state<{
    identity?: string;
    revision?: number;
    handler: () => void;
  } | null>(null);
  let sharedTargetCurrent = $derived(
    sharedTarget !== null &&
      sharedTarget.identity === sync.account?.identity &&
      sharedTarget.revision === sync.account?.revision &&
      sharedTarget.handler === sync.account?.sharedData?.onDelete,
  );
  $effect(() => {
    if (sharedTarget && !sharedTargetCurrent) sharedTarget = null;
  });
  $effect(() => () => {
    sharedTarget = null;
  });
  function openSharedDelete() {
    const account = sync.account;
    if (account?.sharedData?.onDelete) {
      deleteTarget = null;
      sharedTarget = {
        identity: account.identity,
        revision: account.revision,
        handler: account.sharedData.onDelete,
      };
    }
  }
  function confirmSharedDelete() {
    const target = sharedTarget;
    sharedTarget = null;
    if (
      target &&
      target.identity === sync.account?.identity &&
      target.revision === sync.account?.revision &&
      target.handler === sync.account?.sharedData?.onDelete
    )
      target.handler();
  }
  function openDelete() {
    const account = sync.account;
    if (account?.onDeleteAccount) {
      sharedTarget = null;
      deleteTarget = {
        address: account.address,
        identity: account.identity,
        revision: account.revision,
        handler: account.onDeleteAccount,
      };
    }
  }
</script>

<div class="still-ui app">
  <section class="hero compact" class:off={!settings.globalOn}>
    <div class="hero-text">
      <h1>{settings.globalOn ? "Still is active" : "Still is off"}</h1>
    </div>
    <Toggle
      checked={settings.globalOn}
      onChange={(next) => {
        if (!commandsDisabled) onGlobalChange(next);
      }}
      disabled={commandsDisabled}
      label="Still"
      onBlue={settings.globalOn}
    />
  </section>
  {#if siteAccess}<SiteAccessCard {...siteAccess} />{/if}
  {#if setup}
    <section class="card card-stack">
      <h2 class="section-label">Setup</h2>
      <div class="status-line" data-tone="caution" role="status">
        <span class="glyph"><Glyph name="clock" size={16} /></span>
        <div class="status-body">
          <span>Still can’t block distractions yet</span><span
            class="muted"
            style="font-size:calc(12.5px * var(--text-scale, 1));"
            >{setup.detail}</span
          >
        </div>
      </div>
      <button
        type="button"
        class="secondary block"
        disabled={!setup.onAction}
        onclick={setup.onAction}>Review permissions</button
      >
    </section>
  {/if}
  <SettingsSiteList
    {settings}
    access={shownAccess}
    {onServiceChange}
    {onFeatureChange}
    {commandsDisabled}
    {sectionMemory}
    {services}
    {features}
    {labels}
    {unsupportedText}
    {proInterest}
    onProAction={proActionReady
      ? (PAID_TIER_ENABLED ? onOpenLockedPro ?? revealPro : revealPro)
      : handoffReady
        ? openHandoff
        : undefined}
    host={proHandoff && !pro ? "safari" : "browser"}
  />
  <!-- Purchased (ISS-0032): the sync card keeps its own heading and the account's sync status,
    beside the Still Pro card's "Purchased" (no merged "Still Pro and sync" card). -->
  <SyncCard
    stillPro={stillProTag(verdict, sync.account)}
    onSignIn={sync.onSignIn}
    notice={sync.notice}
    appHandoff={sync.appHandoff}
    accountActions={sync.accountActions}
    account={sync.account
      ? {
          ...sync.account,
          // Sign out and Delete account live in the Help card (owner, 19 Oct and 8 Dec, #613 F);
          // the card never shows them.
          onSignOut: undefined,
          onDeleteAccount: undefined,
          sharedData: sync.account.sharedData
            ? {
                ...sync.account.sharedData,
                onDelete: sync.account.sharedData.onDelete
                  ? openSharedDelete
                  : undefined,
              }
            : undefined,
        }
      : undefined}
  />
  <!-- Owned cards carry plan status and subscription management when supplied by the host. -->
  {#if pro && ((PAID_TIER_ENABLED && pro.plans) || pro.ownership !== "owned") && (pro.ownership !== "none" || knownMissing || accessHeld || (pro.state && pro.state !== "idle"))}
    <div class="pro-slot" bind:this={proSection} style="display:contents;">
      <ProOfferCard
        {...pro}
        {phone}
        {features}
        {platformKnown}
        confirmedAccount={sync.account?.confirmed ?? false}
        {knownMissing}
        {accessHeld}
        {accessChecking}
        {accessVerify}
        restoreHeld={proRestoreHeld}
      />
      {#if proReturnGuidance}
        <p class="caption muted">{proReturnGuidance}</p>
      {/if}
    </div>
  {/if}
  {#if handoffReady}
    <PopupProCard
      onOpen={() => {
        proInterest?.upgradeTapped();
        openHandoff();
      }}
      appHandoff
    />
  {:else if handoffChecking}
    <PopupProCard checking />
  {/if}
  {#if freeRestoreShown}
    <!-- Free period: the Still Pro card's slot holds only its plain Restore link, so past
      purchasers can check their account; no offer, Buy or price. -->
    <section class="card card-stack">
      <button
        type="button"
        class="link"
        disabled={!freeRestoreReady}
        onclick={requestFreeRestore}>Restore purchase</button
      >
    </section>
  {/if}
  {#if restore}<RestoreStatusCard {...restore} />{/if}
  {#if link}<AccountLinkCard {...link} />{/if}
  <!-- Help (owner, 12 Oct): the links only, no heading, divider or note. Two columns, in reading
    and Tab order (#613 F, owner 8 Dec): Setup guide and Privacy policy; Contact support alone on
    the left; then, signed in, Sign out and Delete account. Sign out moved here from the sync card;
    Delete account keeps the right column even without Sign out, so the data attributes place each
    cell. Contact support opens the mail app with the support address filled in, so the address is
    no longer printed under it. -->
  <section class="card card-stack help" aria-label="Help">
    <button
      type="button"
      class="link"
      data-help-column="left"
      data-help-row="1"
      disabled={!help.onGuide}
      onclick={help.onGuide}>Setup guide</button
    >
    <button
      type="button"
      class="link"
      data-help-column="right"
      data-help-row="1"
      disabled={!help.onPrivacy}
      onclick={help.onPrivacy}>Privacy policy</button
    >
    <button
      type="button"
      class="link"
      data-help-column="left"
      data-help-row="2"
      disabled={!help.onSupport}
      onclick={help.onSupport}>Contact support</button
    >
    {#if sync.account?.onSignOut}<button
        type="button"
        class="link"
        data-help-column="left"
        data-help-row="3"
        onclick={sync.account.onSignOut}>Sign out</button
      >{/if}
    {#if sync.account?.onDeleteAccount}<button
        type="button"
        class="link"
        data-help-column="right"
        data-help-row="3"
        onclick={openDelete}>Delete account</button
      >{/if}
  </section>
  <!-- Share usage data sits below Help (owner, 21 Oct); the first-run page keeps its own order. -->
  {#if sharing}<SharingCard
      {...sharing}
    />{:else if privacyActions}{@render privacyActions()}{/if}
  <ConfirmationDialog
    open={deleteTargetCurrent}
    title="Delete your account?"
    body="This deletes your account and the settings synced to it. Settings on this device stay. A Still Pro purchase made in the Still app keeps working on that device."
    confirmLabel="Delete account"
    onConfirm={deleteConfirmation}
    onCancel={() => {
      deleteTarget = null;
    }}
  />
  <ConfirmationDialog
    open={sharedTargetCurrent}
    title={SHARED_DATA_COPY.confirmTitle}
    body={SHARED_DATA_COPY.confirmBody}
    confirmLabel={SHARED_DATA_COPY.confirm}
    cancelLabel={SHARED_DATA_COPY.cancel}
    onConfirm={sharedTargetCurrent ? confirmSharedDelete : undefined}
    onCancel={() => {
      sharedTarget = null;
    }}
  />
</div>
