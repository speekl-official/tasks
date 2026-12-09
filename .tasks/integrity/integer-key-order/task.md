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

# Keep the read order of integer-like unknown keys

## Description

js-yaml puts keys that look like integers (`10:`, `2:`) before the others when it reads a mapping, so the project's own frontmatter keys of that shape come back in another order. Keeping their order means reading YAML into a structure of our own, for a rare case.

## Acceptance criteria

- [ ]

## Notes
