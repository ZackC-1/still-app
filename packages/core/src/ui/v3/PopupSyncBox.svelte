<script lang="ts">
  // The popups' Settings sync box, shared by DesktopPopup (Chrome, Firefox desktop, Safari on Mac)
  // and MobilePopup (Safari on iPhone and iPad, Firefox for Android). Presentation only: the popup
  // decides whether it shows (the sync invitation replaces it) and supplies every value.
  // Styling is global (design/tokens/components.css); keep this file free of <style>.
  import type { DesktopPopupProps } from "./presentation.js";
  import type { StillProTagKind } from "./pro-access-verdict.js";
  import Glyph from "./Glyph.svelte";
  import SyncSummary from "./SyncSummary.svelte";
  import StillProTag from "./StillProTag.svelte";
  import SyncHeadStatus, { onHeadingRow } from "./SyncHeadStatus.svelte";

  interface Props {
    /** The signed-in account the popup shows; undefined while signed out. */
    account: DesktopPopupProps["account"];
    /** The popup's Still Pro tag, already derived by the popup (stillProTag(proAccessVerdict(access), account)). */
    stillPro: StillProTagKind | undefined;
    /** The host's Sign in; undefined means no Sign in button. Shown only while signed out. */
    onSignIn: DesktopPopupProps["onSignIn"];
    /** Resolved by the popup: Sign in hands off to the Still app (Safari). No default. */
    appHandoff: boolean;
    /** Host-owned account operations, rendered last in the box. */
    accountActions?: DesktopPopupProps["accountActions"];
  }
  let { account, stillPro, onSignIn, appHandoff, accountActions }: Props = $props();
  const statusGlyph = {
    pending: "spinner",
    success: "check",
    failed: "alert",
    caution: "clock",
  } as const;
  /** Signed in, a plain success or in-progress status sits on the heading row (#613 G). */
  let headStatus = $derived(
    account && onHeadingRow(account.status) ? account.status : undefined,
  );
  /** Safari, signed out holding Still Pro: the tag sits in the right column above Sign in. */
  let tagAboveSignIn = $derived(Boolean(stillPro) && !account && Boolean(onSignIn) && appHandoff);
</script>

  <section class="card card-stack">
    <div class="sync-row" class:pro-signed-out={tagAboveSignIn}>
      <div class="sync-row-text">
        <!-- Signed out, the Still Pro tag sits on the heading row, right-aligned (owner, 19 Oct).
          In Safari, signed out, it moves to the right column, directly above Sign in and level
          with the heading, so the heading stays on one line (owner, 21 Oct; the pro-signed-out
          grid). Signed in, the box matches the Settings sync card (#613 G, owner 8 Dec): the sync
          status on the heading row, and the tag at the right edge of the address row. -->
        <div class="offer-head">
          <h2 class="sync-row-title">Settings sync</h2>
          {#if stillPro && !tagAboveSignIn && !account}<StillProTag kind={stillPro} />{/if}
          {#if headStatus}<SyncHeadStatus
              tone={headStatus.tone}
              text={headStatus.text}
              lastSyncedAt={account?.lastSyncedAt}
            />{/if}
        </div>
        {#if account && (account.address || stillPro)}<p class="sync-row-account account-line">
            {#if account.address}<span class="account-address">{account.address}</span
              >{/if}{#if stillPro}<StillProTag kind={stillPro} />{/if}
          </p>{:else if !account}<p class="muted sync-row-sub">
            Sync settings across devices and browsers. Free.
          </p>{/if}
      </div>
      {#if !account && onSignIn}<div
          class:popup-action={appHandoff}
        >{#if tagAboveSignIn && stillPro}<StillProTag kind={stillPro} />{/if}<button
          type="button"
          class="primary inline"
          aria-describedby={appHandoff ? "popup-signin-handoff" : undefined}
          onclick={onSignIn}
          >Sign in</button
        >
        {#if appHandoff}<p class="handoff" id="popup-signin-handoff">
          Opens the Still app
        </p>{/if}
        </div>{/if}
    </div>
    <!-- The failed line, with Try again, stays under the address (#613 G). -->
    {#if account?.status && !headStatus}
      <div
        class="status-line"
        data-tone={account.status.tone}
        role={account.status.tone === "failed" ? "alert" : "status"}
      >
        {#if account.status.tone !== "info"}<span class="glyph"
            ><Glyph name={statusGlyph[account.status.tone]} /></span
          >{/if}
        <div class="status-body">
          <SyncSummary
            text={account.status.text}
            tone={account.status.tone}
            lastSyncedAt={account.lastSyncedAt}
          />{#if account.status.retry}<button
              type="button"
              class="link status-action"
              onclick={account.status.retry}>Try again</button
            >{/if}
        </div>
      </div>
    {/if}
    {#if accountActions}{@render accountActions()}{/if}
  </section>
