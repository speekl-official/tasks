# Tasks

This directory is a git-versioned task tree in the `.tasks` convention v2,
managed by the `tasks` CLI. Every file is plain markdown and safe to read;
make changes through the CLI, which enforces the rules below.

## Layout

```txt
.tasks/
  config.yml        version: 2, plus optional scope, session timeout, archive threshold, actors, docs, projects
  README.md         this file
  .gitignore        keeps .locks/ out of version control
  index.md          optional generated overview; refresh with `tasks reindex`
  <group>/          a directory without task.md: organizational only
    <task>/         a directory with task.md is a task; its id is its path
      task.md       the definition: frontmatter and body
      state.md      where the work stands: the resume point
      design.md     decisions and why
      plan.md       steps, files, verification
      log.md        what happened; appended by the CLI
      <child>/      a child task: a part of the parent's deliverable
  .archive/         archived tasks, excluded from every query
  .locks/           transient lock and session files
```

## For an agent starting work

Follow the agent protocol, https://agenttasks.dev/docs/guides/agent-protocol.
Claude Code gets it from the `tasks` skill in `.claude/skills/tasks/`, which
any agent may read too.

Every command runs under your name and one session token. See what your
environment carries: `echo "$TASKS_ACTOR $TASKS_SESSION"`. What it prints, a
command need not repeat. What it lacks, every command carries as below, since
a shell variable may not outlive one call:

```sh
# Your claims and your inbox; then everything needed to continue one.
TASKS_ACTOR=<name> tasks mine --session <token>
TASKS_ACTOR=<name> tasks resume <task> --session <token>
# What is free to take, best first; then take the first ready task.
TASKS_ACTOR=<name> tasks ready --json --session <token>
TASKS_ACTOR=<name> tasks claim --next --session <token>
# Save the resume point. Then stop, and it stays; or finish.
TASKS_ACTOR=<name> tasks state <task> --session <token> < state.md
TASKS_ACTOR=<name> tasks pause <task> --session <token> -m "where it stands"
TASKS_ACTOR=<name> tasks done <task> --session <token> -m "what was delivered"
```

`<name>` is `agent` by convention, or the name the project gives its agent:
without one you act under the person's name, and nothing tells your work from
theirs. `<token>` is one token for the whole session, made once (`uuidgen`):
a claim belongs to it, and a write to the task with another token, or with
none, is refused. Without harness hooks that do it for you, run `tasks mine`
when you start, run a `tasks` command at least every
`session_timeout_minutes` while you hold a claim, write `state.md` before
each turn ends, and leave through `pause`, `handoff` or `done`.

Use `--force` only on a person's explicit instruction, and `--as` only on
that actor's instruction or under their standing delegation; report every
write made with `--as`. Never use either to get past a refusal on your own.

## Rules the CLI enforces

- **A fixed lifecycle.** `BACKLOG`, `TODO`, `IN_PROGRESS`, `PAUSED`, `DONE`,
  `CANCELLED`, changed only by transition commands; overviews show a computed
  situation instead (`ready`, `blocked by X`, `waiting for X`, …).
- **Gates.** A task is claimed only when every `depends_on` task is `DONE`, and
  done only when its children and `finishes_after` tasks are resolved; anything
  missing, archived or unreadable blocks.
- **Containment.** `defer`, `schedule` and `cancel` reach the whole subtree,
  and a claimed, assigned or waiting task holds everything beneath it.
- **A resume point.** `pause` and `handoff` need a `state.md`; `release` is
  for a claim that produced none.
- **Claims.** A claim is protected while its session is live; an orphaned one
  can be taken over. `--force` overrides authorization, holds and the start
  gate, never the finish gate; the log records every forced transition (a
  forced `state` write is not logged).

Exit codes: 0 success, 1 internal, 2 usage, 3 not found, 4 conflict. Every
command accepts `--json`; errors then arrive as JSON on stderr. Branch on the
exit code, never on message text.

## Frontmatter

The YAML block at the top of `task.md` is machine-owned: the CLI rewrites it in
canonical form and does not keep comments there. The markdown body below it is
yours. `tasks validate` reports anything inconsistent.
