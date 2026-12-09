<script lang="ts">
  // The shared sign-in panel open over the screen it opens from, as the hosts mount it: the Apple
  // apps over the Still Pro screen (AppleSettingsHost), Chrome and Firefox over Settings
  // (InformationalProSettings). The screen behind is inert, as it is while the panel is open; the
  // panel and its stylesheet are the shipped ones, driven by a fixed stand-in for the controller as
  // in the panel's fidelity tests and layout harness (tests/playwright/sign-in-sheet-harness).
  import SignInSheet from "../../../packages/core/src/ui/components/SignInSheet.svelte";
  import type { AnyComponent } from "./types.js";

  let {
    background: Background,
    backgroundProps,
    controller,
    host,
    title,
    prompt,
    skip,
  }: {
    background: AnyComponent;
    backgroundProps: Record<string, unknown>;
    controller: unknown;
    host: "apple" | "browser";
    title?: string;
    prompt?: string;
    skip?: { label: string; onSkip: () => void };
  } = $props();
</script>

<div inert>
  <Background {...backgroundProps} />
</div>
<!-- The hosts load core's tokens.css, whose global `* { box-sizing: border-box }` the panel relies
     on (it sits outside any .still-ui root). The gallery loads no global stylesheet, so this applies
     that one rule to the panel alone. -->
<div class="host-box-sizing">
  <SignInSheet
    controller={controller as never}
    onDismiss={() => {}}
    {host}
    {title}
    {prompt}
    {skip}
  />
</div>

<style>
  .host-box-sizing :global(*),
  .host-box-sizing :global(*::before),
  .host-box-sizing :global(*::after) {
    box-sizing: border-box;
  }
</style>
