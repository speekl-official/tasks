---
status: BACKLOG
priority: normal
depends_on: []
finishes_after: []
assignee: null
claimed_by: null
claimed_at: null
claimed_session: null
created: "2026-12-06T19:17:23Z"
updated: "2026-12-06T19:17:23Z"
---

# Refuse to archive while a reachable manifest is malformed

## Description

`archive` reports on stderr a manifest in a reachable tree that it could not read, and goes on. A refusal while any reachable manifest is malformed would keep a reference held there from going stale unseen. How strict it should be is open; the diagnostic was judged enough for 1.0.

## Acceptance criteria

- [ ]

## Notes
