# Architecture decisions

Accepted decisions explain a lasting boundary and the tradeoff behind it. Current runtime context
lives in [ARCHITECTURE.md](../ARCHITECTURE.md); implementation plans live in `docs/plans/`.

| Decision | Boundary |
|---|---|
| [0001: Hand-routed bridge messages](0001-bridge-message-kinds-stay-hand-routed.md) | Keep explicit dispatch across the native/web bridge. |
| [0002: Packaged CSS and bundled hides](0002-packaged-css-owns-bundled-hides-only.md) | One build formatter; fetched rules retain JS application. |
| [0003: Receipt and server entitlement](0003-entitlement-authority-receipt-and-server.md) | Preserve distinct device/account authorities and stamp policy. |
| [0004: First-party usage analytics](0004-first-party-usage-analytics.md) | A closed event schema, no browsing data, no fingerprinting, consent per device. |
| [0005: Apple purchase starts with sign-in](0005-apple-still-pro-purchase-starts-with-sign-in.md) | Sign-in offered before an Apple Still Pro purchase, always skippable; Restore never needs it. |
| [0008. Account trials and subscriptions](0008-account-trial-and-subscriptions.md) | One trial per account, independent paid rights and lifetime protection. |

Add a numbered, descriptive Markdown file for a new accepted decision. Include date, status,
context, decision, consequences and links to relevant evidence. When superseding a decision,
link both records and preserve the earlier rationale. Entitlement decisions describe retained
infrastructure; [current strategy](../../STRATEGY.md) keeps this release free.

[0006. Safari popup settings sync](0006-safari-popup-settings-sync.md) records the native account boundary for popup-driven sync.

[0007. claude-mem is the agent memory tool](0007-claude-mem-is-the-agent-memory-tool.md) records the developer-tooling memory boundary; it does not touch the shipped product.
