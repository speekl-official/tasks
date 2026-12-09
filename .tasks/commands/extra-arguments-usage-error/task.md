---
status: BACKLOG
priority: normal
depends_on: []
finishes_after: []
assignee: null
claimed_by: null
claimed_at: null
claimed_session: null
created: "2026-12-06T19:17:24Z"
updated: "2026-12-06T19:17:24Z"
---

# Refuse extra arguments as a usage error

## Description

A command given more arguments than it takes acts on what it takes and names the rest (`ignored` in the JSON, a warning for a person). Refusing them with exit 2 would be safer, and is a major change.

## Acceptance criteria

- [ ]

## Notes
