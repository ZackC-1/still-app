---
title: Retry a consumed Safari analytics alarm after an unreadable account
category: logic-errors
track: bug
problem_type: logic_error
module: packages/ext-safari/lib/analytics.ts
date: 2026-12-17
status: active
tags: [analytics, safari, privacy]
---

## Symptom and cause

A one-shot alarm can fire with queued work while the native account read fails. The Safari
host then skips the send and never reaches the startup path that requests another alarm.
Work can wait for a later browser wake or Still screen. Delay statistics alone cannot
establish which users or versions encountered this failure.

## Recovery

Keep the queue unchanged. If permission still holds and the queue has work, request the
existing randomized alarm again. Every attempt repeats account confirmation and the normal
send checks. Never fall back to a cached account, interpret an unknown answer as signed out,
record activity from an alarm or transmit when a supported site opens.

## Verification

In the Safari analytics test, queue a real active day, make the native bridge unavailable,
then fire the alarm. The retry expectation failed before the change and passed after it.
The queue remains identical. Empty queues and disabled sharing request no retry. Run
`pnpm --filter @still/ext-safari test`. Confirm actual wake timing separately on Apple devices.
