---
status: BACKLOG
priority: normal
depends_on: []
finishes_after: []
assignee: null
claimed_by: null
claimed_at: null
claimed_session: null
created: "2026-12-06T19:17:25Z"
updated: "2026-12-06T19:17:25Z"
---

# Refuse an agent's claim without a session token

## Description

A claim by an actor of `type: agent` without a session is not refused; it reads as of unknown liveness. Refusing such a write would surface the mistake at once, at the price of a breaking change.

## Acceptance criteria

- [ ]

## Notes
