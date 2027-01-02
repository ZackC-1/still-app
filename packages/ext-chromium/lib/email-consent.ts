// The deep path (not the "@still/core/ui" barrel, which re-exports Svelte components) keeps this
// module loadable in this package's node-environment vitest.
import type { EmailConsent } from "@still/core/ui/email-consent";

// What this browser's add-on store requires the extension to show, in its own interface, before it
// collects an email address. It is a store rule rather than a preference, and the two stores ask
// for different things:
//
//   * Chrome's program policies want the disclosure at the point of collection, inside the
//     extension, not only behind a privacy-policy link.
//   * Firefox wants an explicit, affirmative opt-in before anything is collected at all.
//
// Neither applies to the Safari build, whose popup has no sign-in path to begin with.
//
// Where it is shown depends on what opened the sign-in (#613 C, owner, 8 Dec 2026): the
// settings-sync and Restore sign-ins keep a separate step before the email field (Chrome's
// disclosure, Firefox's opt-in tick box); the purchase sign-in from Get Still Pro shows its notice
// on the email step itself, between the field and Send code, and the click on Send code is the
// agreement. Nothing is sent before that click, and Firefox still asks for its own data permission
// inside it.

/** Pure branch so tests can cover both targets without WXT's build-time flag replacement. */
export function pickEmailConsent(isFirefox: boolean): EmailConsent {
  return isFirefox ? "opt-in" : "disclosure";
}

// WXT replaces the target flag at build time, so each build carries only its own rule.
export const emailConsent: EmailConsent = pickEmailConsent(Boolean(import.meta.env.FIREFOX));
