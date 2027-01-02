@AGENTS.md

# Claude Code note

Compound Engineering skills use slash-command syntax in Claude Code, such as `/ce-plan`, `/ce-work`,
and `/ce-compound`. The shared instructions and repository knowledge in `AGENTS.md` remain the source
of truth across Claude Code and both Codex profiles.

Read `docs/MEMORY.md` for the shared memory workflow. claude-mem is the only memory tool here: use
the Still context it loads at session start and search it before substantive work. Do not use Mem0
or fall back to another project's memory.

Per-release plans, build plans, screenshots, and release files live in `docs/release/history/`
(v1, v2, v3, …); the [V3 record](docs/release/history/v3/README.md) carries the approved Pro
direction that supersedes the free-only posture in older notes.
