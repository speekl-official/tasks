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

# Install hooks for Codex

## Description

`tasks hooks install` writes Claude Code's hooks only. Codex runs hooks too: installed by hand, `tasks hooks run <Event> --json` worked there (Stop kept a turn open until `state.md` was written, SessionEnd orphaned the claim at once), and the hooks' `session_id` equals `CODEX_THREAD_ID`. An installer would write the Codex configuration as the Claude Code one is written.

## Acceptance criteria

- [ ]

## Notes
