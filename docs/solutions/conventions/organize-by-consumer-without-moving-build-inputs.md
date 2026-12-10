---
title: Organize developer navigation without moving framework inputs
category: conventions
track: knowledge
problem_type: maintainability
module: repository
applies_when: Cleaning a multi-platform repository while preserving releases and project history
date: 2026-09-14
last_updated: 2026-12-02
status: active
tags: [documentation, repository, preservation]
---

## Problem

A repository can have appropriate runtime boundaries while still being difficult to navigate.
Renaming source folders for visual consistency creates work for Xcode references, framework
entrypoints and release reproduction without helping readers understand those boundaries.

## Approach

Use established repositories as evidence of patterns, then compare those patterns with actual
consumers. Still already separates its shared core, browser shells, Apple host, backend and tests.
Component README guides, a complete root map and one canonical glossary address the navigation gap.
Keep a small compatibility pointer where existing tools require an older document name.

Move research and historical operational records into their respective documentation folders.
Preserve their contents and repair both incoming and internal relative links. Keep unique testing
evidence and architectural reasoning even when the original release is complete. Dates alone do
not establish that a record is disposable.

## Verification

Compare every non-document byte with the baseline. For moved documents, normalize only the
expected relative-link changes and compare the remaining contents. Check that merged glossary
definitions survived, existing anchors still resolve and new guides name real package commands.
Run normal protected CI without replacing already-submitted store artifacts.

This method preserved all 403 non-Markdown files and three moved documents during the
[September 14 organization pass](../../plans/2026-09-14-repository-organization.md).
The [reference research](../../research/2026-09-14-extension-repository-layout.md) records which
patterns were adopted and why runtime-path changes were unnecessary.

## Keep current behavior separate from historical design

A short free-release banner is insufficient when the rest of a reference still directs a paid
activation flow. Create a current behavior specification, keep stable reference paths current,
and preserve superseded originals in a labeled archive. Pin archived links to the original commit
so old procedures do not silently acquire newer targets. Preserve dated test hashes and observations;
add a later-status pointer instead of rewriting them as tests of the newest build.

Treat source defaults, export-time settings and submitted artifacts as separate evidence. A
checked-in build number can differ from the submitted package; document the provenance instead of
rebuilding a pending release to make the numbers match. Validate archive text, links/anchors and
unchanged non-document bytes before claiming the refresh preserved information and functionality.

When a new purchase catalog coexists with historical products, keep one
[identifier table](../../monetization-design.md#purchase-identifiers) grounded in the catalog and
provider parser. Link other current references to it. Preserving an old identifier does not mean
it is the only current identifier. Likewise, mark superseded consent proposals as historical and
link to the later decision rather than leaving two competing current instructions.
The [October 22 review](../../plans/2026-10-22-002-refactor-main-simplification-review.md) records
the cleanup and verification. Source-comment edits can be checked separately by comparing
TypeScript tokens with comments excluded; this establishes unchanged code, not identical build hashes.

## Reclaim local QA storage without losing evidence

Build outputs, evidence and installed extensions have different lifetimes. Remove only explicit
generated targets after recording their paths and allocated sizes. Preserve build receipts,
unique delivery notes, Xcode logs, submitted packages and screenshot sources. A delivery ZIP can
contain a different README even when its packaged application matches another copy; verify every
entry and retain unique documents before deleting the ZIP.

Check installed extension registrations before removing any backing directory. An unpacked
Chrome extension still depends on its source folder. Safari may register an extension from an
installed app rather than DerivedData; verify the actual path instead of assuming either one.
Shared browsers, runtimes and tools are not disposable Still artifacts.

Cloud placeholders are not local backups. Request downloads, copy to the ignored QA workspace,
compare the complete directory inventories and file hashes, then remove the original only within
the owner's authorized cloud-move scope. Preserve a compatibility link when existing tools or
unpacked extensions reference the old path. Do not print private QA file contents during verification.

Retire only explicitly identified, shut-down project simulators. Preserve their unique media,
app data and logs, verify the archive, and use `simctl delete` with exact device IDs. Keep current
screenshot devices and shared runtimes. Verify compressed archives in one sequential pass;
repeated random member lookups can repeatedly decompress the same data.

The [December 2 cleanup plan](../../plans/2026-12-02-local-qa-cleanup.md) records the scope.
Private manifests and evidence live under `docs/build/qa/cleanup-2026-12-02/`. Protected-file
hashes, app signature checks and registration checks establish preservation during cleanup;
they do not replace fresh functional tests of blocking, sync or purchases.
