/** Controlled observations only. The host owns durable admission and real effects. */
export interface InvitationIdentity {
  installation: string;
  opening: string;
  surface: string;
}
export interface InvitationIntentPort {
  identity: InvitationIdentity;
  verified: boolean;
  status: "ready" | "pending" | "unknown";
  request: () => void;
}
export interface PopupInvitationPresentation {
  identity: InvitationIdentity;
  kind: "sync" | "link";
  verified: boolean;
  fresh: boolean;
  status: "ready" | "pending" | "consumed" | "unknown";
  ordinaryOpening: boolean;
  suppressed?:
    "setup" | "consent" | "error" | "purchase" | "restore" | "another-prompt";
  accept?: InvitationIntentPort;
  dismiss?: InvitationIntentPort;
}

export function sameInvitationIdentity(
  a: InvitationIdentity,
  b: InvitationIdentity,
): boolean {
  return (
    a.installation === b.installation &&
    a.opening === b.opening &&
    a.surface === b.surface
  );
}

export function invitationVisible(
  p: PopupInvitationPresentation | undefined,
): p is PopupInvitationPresentation {
  if (
    !p ||
    !p.verified ||
    !p.fresh ||
    p.status !== "ready" ||
    !p.ordinaryOpening ||
    p.suppressed ||
    !p.identity.installation.trim() ||
    !p.identity.opening.trim() ||
    !p.identity.surface.trim()
  )
    return false;
  return p.kind === "sync" || p.kind === "link";
}

export function invitationPortReady(
  p: PopupInvitationPresentation,
  port: InvitationIntentPort | undefined,
): port is InvitationIntentPort {
  return Boolean(
    port &&
    port.verified &&
    port.status === "ready" &&
    typeof port.request === "function" &&
    sameInvitationIdentity(p.identity, port.identity),
  );
}
