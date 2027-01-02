<script lang="ts" module>
  /** The parts of a sync status that decide where it is drawn. */
  export interface HeadStatusCandidate {
    tone: "pending" | "success" | "failed" | "caution" | "info";
    detail?: string;
    actionLabel?: string;
    onAction?: () => void;
    retry?: () => void;
  }

  /**
   * Issue #613 (owner, 8 Dec 2026, sections E and G): a signed-in sync status that is plain success
   * or in progress sits on the "Settings sync" heading row. A failed status, and any status that
   * carries a detail line or an action, stays under the address row.
   */
  export function onHeadingRow(
    status: HeadStatusCandidate | undefined,
  ): status is HeadStatusCandidate & { tone: "pending" | "success" } {
    return Boolean(
      status &&
        (status.tone === "success" || status.tone === "pending") &&
        !status.detail &&
        !(status.actionLabel && status.onAction) &&
        !status.retry,
    );
  }
</script>

<script lang="ts">
  import Glyph from "./Glyph.svelte";
  import SyncSummary from "./SyncSummary.svelte";
  let {
    tone,
    text,
    lastSyncedAt,
  }: {
    tone: "pending" | "success";
    text: string;
    /** Last successful cloud exchange (ms); shown only beside a success. */
    lastSyncedAt?: number | null;
  } = $props();
</script>

<!-- The sync status on the heading row, shared by the Settings sync card and both popups (#613 E,
  G): success is the 16px check and "Synced · {time}" (the output of SyncSummary, with its
  screen-reader "Last synced" label and time element); in progress is the 14px spinner and the
  status text alone, all in the secondary ink. -->
<span class="sync-head-status" data-tone={tone} role="status">
  <span class="glyph"
    ><Glyph
      name={tone === "success" ? "check" : "spinner"}
      size={tone === "success" ? 16 : 14}
    /></span
  >{#if tone === "success" && lastSyncedAt != null}<SyncSummary
      {text}
      {tone}
      {lastSyncedAt}
    />{:else}<span>{text}</span>{/if}
</span>
