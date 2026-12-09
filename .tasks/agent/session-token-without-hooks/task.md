---
status: TODO
priority: normal
depends_on: []
finishes_after: []
assignee: null
claimed_by: null
claimed_at: null
claimed_session: null
created: "2026-12-06T19:06:59Z"
updated: "2026-12-06T19:06:59Z"
---

# Take the session token from the harness when no hook passes one

## Description

Without hooks an agent keeps its session token in its context, and a compaction can lose it. Claude Code documents `CLAUDE_CODE_SESSION_ID`, the id its hooks receive as `session_id`: the skill could pass `--session "$CLAUDE_CODE_SESSION_ID"`, or the CLI could read the variable when no token is given. The second is wider: it would also cover the `!` commands a person runs in such a session, so it needs a rule of its own.

## Acceptance criteria

- [ ]

## Notes
