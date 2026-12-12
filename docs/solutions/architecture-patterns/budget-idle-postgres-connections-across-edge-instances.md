---
title: Budget idle PostgreSQL connections across Edge instances
category: architecture-patterns
track: bug
problem_type: performance
module: supabase/functions
applies_when: Direct PostgreSQL clients accumulate idle connections across independent Edge instances
date: 2026-10-15
status: active
tags:
  - postgres
  - edge-functions
  - settings-sync
  - connection-lifetime
---

# Budget idle PostgreSQL connections across Edge instances

## Symptom and cause

Repeated two-peer QA settings edits caused SQLSTATE 53300 connection-limit errors even though each
writer client used `max: 1`. Categorized read-only samples showed idle settings-writer connections
growing from 6 to 29 while other role counts stayed stable. A repeated functional campaign passed
its edit scenarios but failed final settings restoration within its deadline.

A per-client connection maximum does not limit the number of independent Edge instances. Each can
retain its own idle connection. With a 20-second idle timeout, instances servicing frequent sync
requests can collectively occupy the database's available slots after requests finish.

## Verified change

`supabase/functions/_shared/pg-store.ts` accepts an idle timeout in `createWriterSql`, retaining the
ordinary 20-second default. `qa-sandbox-public-runtime.ts` selects one second specifically for the
QA settings writer. The per-client maximum remains one. No database-role limit, schema, credential,
ordinary-function setting, retry policy or client polling interval changes were needed.

Idle expiry releases unused connections between bursts, while subsequent work can reconnect.
This is an idle-client setting, not a deadline for active transactions. The narrower QA selection
avoids assuming that every workload should pay the same connection setup cost.

## Verification

`supabase/tests/qa_sync_connection_lifetime_test.ts` uses a real database to prove that eight
independent clients release idle connections, a later query reconnects, an ordinary client retains
its configured lifetime, and an active transaction survives the short idle interval. The test is
part of the QA function deployment rehearsal.

After the fix, 18 hosted functional scenarios passed, including bidirectional and concurrent edits,
offline recovery, notification loss with HTTP fallback, and WebSocket rejoin. Reload persistence,
12-second final stability and restoration also passed. Twenty bounded capacity samples observed an
idle settings-writer peak of four and no Still-role idle connection older than 60 seconds. Sanitized
15-minute error checks returned no database ERROR/FATAL/PANIC rows or authenticated-handler errors.
These observations demonstrate the tested workload, not arbitrary concurrency or sustained production
capacity. Implementation and real-database proof are in [PR441](https://github.com/ZackC-1/still-app/pull/441).

## Prevention and measurement

- Budget aggregate connections across instances; do not treat a per-client maximum as a global cap.
- Separate connection counts by fixed role/state categories. Total database processes also include
  background processes and must not be described as active-client slot usage.
- Verify idle release, reconnection and active-transaction safety against real PostgreSQL.
- Include final restoration and post-reload stability in the campaign result. Functional assertions
  alone can hide delayed writes or a failed cleanup.
- Use notification hints only to initiate canonical reads; preserve the HTTP fallback and measure
  both failure paths. Faster notification delivery can expose pre-existing backend capacity limits.
- Preserve failed evidence and correct instrumentation independently of product fixes. In this case,
  the observer also needed the installed Supabase client's binary broadcast format.

See the implementation plan `docs/plans/2026-10-15-0639-fix-qa-sync-connection-bursts.md` on main.
