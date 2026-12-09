---
status: TODO
priority: normal
depends_on: []
finishes_after: []
assignee: null
claimed_by: null
claimed_at: null
claimed_session: null
created: "2026-12-06T19:07:00Z"
updated: "2026-12-06T19:07:00Z"
---

# Print the delegation in force as JSON

## Description

Who may act as whom comes from `tasks.<person>.delegate` in git configuration. The skill reads it with `git config --get-all`, without `--null`, so a value that holds a line break reads as two there, while the CLI reads it whole. A command that prints the delegation in force for the caller as JSON would let the skill ask the CLI instead.

## Acceptance criteria

- [ ]

## Notes
