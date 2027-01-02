# 0007. claude-mem is the only agent memory tool

Date: 2026-12-08 · Status: accepted (owner decision). Developer tooling only; the shipped product
is unchanged.

## Context

From September 14, 2026 this repository used Mem0 as shared agent memory, under a protocol in
[MEMORY.md](../MEMORY.md): each Codex or Claude Code session searched Mem0 before substantive work
and saved a summary at checkpoints, using a credential held in private local configuration.

Three things made that a poor fit for agents working in parallel worktrees:

- The connection was registered per harness and per checkout. A session started in a fresh worktree
  had no connection until someone registered and authenticated it.
- Reading and saving were manual steps that every session had to remember and confirm.
- claude-mem was already installed at the user level on the owner's machine and was recording this
  repository as well, so two memory systems were active with no rule for which one to trust.

## Decision

claude-mem, installed at the user level for Claude Code and for Codex, is the only memory or
session-recall tool for this repository. It loads Still context at session start and records each
session through its own hooks. Agents do not read from or write to Mem0 here.

The protocol in [MEMORY.md](../MEMORY.md) is rewritten for claude-mem and keeps the privacy rules:
no credentials, tokens, private keys, customer or test-account identities, authentication codes,
email contents, personal contact details or private account exports.

Repository documents stay authoritative. Decisions go in strategy, ADRs or the release record,
lessons in `docs/solutions/`, and unfinished work in a handoff.

## Consequences

- Nothing in this repository configures memory. A new worktree needs no registration or credential.
- Recording is automatic, so the privacy rule now covers what appears in a session, not only what an
  agent chooses to save.
- The store is local to a developer's machine. It is not shared between machines or contributors
  unless that developer turns on sync, so anything another person needs must be in the repository.
- Mem0 memories written before this date were not migrated and are not deleted. They are no longer
  consulted.
- The Mem0 MCP entries for this repository are removed from private local configuration.

## Links

- [Shared agent memory protocol](../MEMORY.md)
- [Shared repository brain](../SHARED-BRAIN.md)
