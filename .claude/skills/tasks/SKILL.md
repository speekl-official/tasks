---
name: tasks
description: >-
  Read and update persistent, git-versioned tasks in a repo's .tasks/ directory
  through the `tasks` CLI, and leave a resume point for the next session. Use
  when work spans multiple sessions, when tasks depend on each other, or when
  several agents or people coordinate through git. Not for within-session
  checklists — use ordinary session todos for those.
when_to_use: >-
  Use whenever the repo has a .tasks/ directory, or the user asks what to work
  on next, to claim, pause, hand off or finish a task, what is blocked, to add
  or re-scope a task, or to plan work that must outlive this session.
allowed-tools: Bash(tasks:*) Bash(TASKS_ACTOR=agent tasks:*) Bash(npx @speekl/tasks:*) Bash(TASKS_ACTOR=agent npx @speekl/tasks:*) Bash(uuidgen) Bash(echo $TASKS_SESSION) Bash(echo $TASKS_ACTOR) Bash(git config --get tasks.actor) Bash(git config --get-all tasks.*.delegate)
---

Tasks live in `.tasks/` (convention v2): every task is a directory whose
`task.md` holds the definition. Its id is its path, `auth-rework/token-schema`; a
task inside another task is a part of the parent's deliverable. The `tasks` CLI
writes the frontmatter in canonical form and enforces the rules below: the
convention's fields change through it, and a key of the project's own through
`tasks set`, on the project's instructions. The markdown body of `task.md`,
`design.md` and `plan.md` are yours to edit; `state.md` is written through
`tasks state`; `log.md` is appended by the CLI.

## Before anything else

With the harness hooks your tasks are already in your context, headed `Your
tasks`: the hook ran the entry's `mine` when the session started, and runs it
again after a resume, a clear or a compaction. **Do not run it again** for the
tree, actor and session that produced it; a tree a person points you at with
`-C <dir>` gets its own `mine`. A row without the `last_entry` key (`null` is
one) comes from a hook older than this skill: run the `mine` below once in its
place (the hooks set your name and token, so without the prefix and
`--session`). Without the hooks — nothing headed `Your tasks` in your context
— set your name and session token first (next section), then run it yourself,
the prefix only when `TASKS_ACTOR` is not set already (`echo $TASKS_ACTOR`):

```sh
TASKS_ACTOR=agent tasks mine --json --fields id,title,yours,situation,liveness,effective_priority,last_entry,waits --session <token>
```

- Exit `3`, no `.tasks/` found: the project is not set up. **Ask before running
  `tasks init`** — creating a tree is the person's decision — and ask whom to
  list as actors: `tasks init --actors <person>,agent` writes the roster at
  once; without the flag it stays off until someone uncomments `actors:` in
  `config.yml`. A person whose git name has spaces names themselves once with
  `git config --global tasks.actor <name>`; with a roster on, a write under a
  name it lacks is refused.
- Exit `2` with `details.version` `1`, a v1 tree: tell the person; the one-time
  `tasks migrate` is theirs to run (`tasks migrate --dry-run` previews it).
- Exit `2` that names an unknown option, command or field (`--fields`,
  `events check`, `waits`): the `tasks` on PATH is older than this skill. Tell
  the person to upgrade it (`npm install -g @speekl/tasks@latest`), and until
  then leave out what it refuses. With such a `tasks` the hooks print nothing.
- If `tasks` is not on PATH, use `npx @speekl/tasks` in its place everywhere.
- In a git worktree your commands reach the main checkout's tree by themselves;
  `-C <dir>` only when a person points you at a tree elsewhere.

The `mine` document may carry `notices`: what the project's setup of `tasks`
needs from a person, each with its command — hooks an older `tasks` wrote
(`tasks hooks install --force`), a skill an older one installed
(`tasks skill install --force`), or a `tasks` older than the skill here, to
upgrade. Tell the person, once, what each says; these are theirs to run, not
yours, unless they ask.

Below the `mine` document the hook prints the report of
`tasks events check --every 12h --brief` (or the age the hook is given): which
waits on outside events have happened, with the evidence. The line headed
`Your tasks` names that command; where it does, nothing below the document
means that nothing waits, and you do not run the check again. Where it says
instead that the hook's configuration leaves the checks of events out, that is
the project's choice, not an older hook: run `tasks events check` yourself
before you act on a row that is `pending` or whose `yours` is `expected`.
Where it names `mine` alone, or without the hooks, run
`tasks events check --every 12h --brief` yourself after your claims and your
inbox.

## Your name and session token

Your name is `TASKS_ACTOR` when the harness set it, else **`agent`**; a team
that named its agent otherwise (an actor of `type: agent` in `tasks actors`)
tells you so. `tasks actors` is for choosing a person, not for finding your own
name. You act with **one session token on every command** of this session: a
claim without one has unknown liveness, so nobody takes it over without force,
and your own next session can only `pause` it as the same actor and claim it
again. Subagents use the same name and token.

- **With the harness hooks**, `TASKS_SESSION` and `TASKS_ACTOR` are already set
  (`echo $TASKS_SESSION`), you pass nothing, and every tool call heartbeats.
- **Without them**, generate a token once (`uuidgen`; it must match
  `^[A-Za-z0-9][A-Za-z0-9._@+-]*$`, and is never a clock reading such as
  `date +%s`, which two sessions started in the same second would share),
  then prefix every command with
  `TASKS_ACTOR=agent` (unless it is already set: `echo $TASKS_ACTOR`) and
  pass `--session <token>` to it:
  `TASKS_ACTOR=agent tasks claim --next --session <token>`. Shell variables may
  not survive between tool calls, so prefer the prefix and the flag to an
  `export`. Never `--as agent`: `--as` records the person as the operator.
  Without the name you act under the person's git identity, and nothing tells
  your work from theirs. A long stretch without any `tasks` command — reading
  code, running tests — lets your claim go `orphaned` for everyone else after
  `session_timeout_minutes` (30 by default), and another agent may take it:
  run `tasks heartbeat` in such a stretch, or any command (a `state` write
  counts).

## Entry

1. **Your tasks** (`mine`, above), first. In this order: a task claimed by this session —
   continue it; then, among the tasks claimed by you in older sessions that are
   now `orphaned` and the tasks assigned to you (your inbox), the one with the
   highest effective priority — at equal priority finish your orphan before
   starting inbox work — unless a person's instruction names what comes first:
   in the conversation, under `## Notes`, or in a candidate's `last_entry` (an
   `assign -m`, a `note`), so read the candidates' last entries before choosing,
   and claim the task an instruction names by id (`--next` takes the first
   ready task instead); only then new work. An instruction that reached you
   only in a transition's message (`assign -m`, `handoff -m`) lives in the
   log alone, where the claim, or any later entry, displaces it: copy what the
   work needs under `## Notes` (`tasks note`) before the claim; a `note` is
   there already. Take over an
   orphan with an ordinary `tasks claim <task>`, one at a time, and only what
   you will work on now: the others stay orphaned, which is no breakage. A task
   held by another **live** session is not yours. A claim of **unknown**
   liveness is reported to the person, never forced. Another actor's orphaned
   claim is taken over only on the person's instruction. Each row's `yours`
   names its case: `this-session`, `orphaned`, `elsewhere` (another live
   session, or unknown liveness), `inbox`, `expected`; `ready --json` carries
   it too. An `expected` row is a task whose wait names you: the step it waits
   for is expected of you, as the event's description says, before new work.
   After your claims and your inbox, read the report of `tasks events check` (the
   hook printed it below your tasks; see above for when to run it yourself): it
   runs the project's own checks and says which waiting tasks' event has
   happened, with the evidence. For each, act as the event's description and
   rule say: when that finishes the task, finish it as any task (the
   documentation, then `tasks done <task> -m "<what landed where>"`); when work
   remains, `tasks claim <task> -m "<the reason>"`. A check that failed
   concludes nothing: tell the person. A line saying that task manifests could
   not be read means the report may miss their waits: tell the person
   (`tasks validate` names them). For an event without a check the
   evidence is a person's word or what you observed yourself. What
   was left for you is in a task's files: `## Notes` of `task.md`, `design.md`,
   `state.md`.
2. **Claim before working, read before changing.** Your own orphan: `claim` it
   first (that restores your hold), then `resume`. New work: `tasks claim --next`
   (the first task of your ready set, in one step) and then `resume`, or
   `resume` the candidates and `tasks claim <task>` by id when choosing. A
   conflict (exit `4`) means another agent was first: take the next ready task.
3. **`tasks resume <task>`** is the reading of `task.md` and `state.md`: it
   prints the definition, the gates and ownership, the ancestors with their
   workspace files, the children with their status and situation, the docs
   locations, `state.md` in full and the last log entry (`--json`: the same as
   `body`, `state` and the full objects). Do not read those two files again:
   the project's own frontmatter keys, when it has any, are printed as a
   `custom fields` block after the fields and come as `custom_fields` in the
   JSON. On a task that waits, `resume` prints the wait with the event's
   description and where its rule is written (`waits` and `event` in the
   JSON): read the rule before you act on the wait.
   Then read `design.md` and `plan.md` where the workspace lists them, and for
   each ancestor as far as needed its `task.md`, `design.md` and `plan.md` — an
   epic's design and plan live on the epic. On entry read `resume` whole:
   `--fields` trims the children to the same keys, and a projection made for
   the task hides their names, holders and gates (`id`, `title`, `situation`,
   `status`, `assignee`, `claimed_by`, `held_by`, `depends_on`, `blocked_by`,
   `finishes_after`). **Never read `log.md` on entry**;
   the last entry, the last activity, is in the `resume` output. A person's
   text that reached you only there goes under `## Notes` (`tasks note`).
4. **Listed projects you cannot see** — `not shown` in an overview's footer,
   `unavailable` in the JSON: a v1 tree, a repository not checked out here — are
   a person's to migrate or check out. Say so once in your report and go on.

## During work

- **The convention's frontmatter fields change only through the CLI**; every
  field has a command. **Never `mv`** a task directory; use `tasks move`.
- **Record the project's own facts with `tasks set`.** Where the project's
  instructions ask for keys of its own (`custom_fields`), such as the branch or
  the pull request, write them as soon as they are known:
  `tasks set <task> branch=<branch> pr=12`; `tasks unset <task> pr` removes
  one. A hand edit of the frontmatter is only for a value `set` cannot express
  (a list, a mapping, a number). `tasks list --all --where branch=<branch>`
  finds the task of a branch.
- Write `state.md` through **`tasks state <task> < file`** (or a heredoc), so
  the write is fenced like a transition. Recommended sections: **Done** (with
  the commits that carry it), **Verified**, **Open**, **Next**. Keep it a short
  resume point — a screen, about twenty lines: results and the commits that
  carry them, not the steps that produced them; the history is `log.md`. Each
  write replaces it whole; never let it grow turn by turn.
- A clarification of the statement changes `Description` / `Acceptance
criteria` in place; an input received after the start goes to `## Notes`; a
  decision goes to `design.md`; a change of plan goes to `plan.md`.
- **Children are parts of the deliverable, never phases.** Never create a child
  for planning, review or verification: the plan is `plan.md`, the review is a
  `handoff` or a wait.
- A follow-up that is not part of the deliverable becomes a separate task
  **outside** the parent: `tasks new <path> "<title>" --backlog`, linking to the
  context in its body.
- **A step taken outside the tree is a wait, where the tree declares an event
  for it.** When what comes next is a person's commit, merge or deploy, an
  answer given in chat, or a third party's reply, and the tree declares an
  event that fits (`tasks events` lists them, each with its rule and what
  already waits for it), pause into a wait:
  `tasks pause <task> --until <event> --by <who> -m <text>` (or
  `tasks wait <task> <event>` on a task you are not working). The task reads
  `pending <event> (<who>)`, leaves `ready`, and stays yours to write. When the
  person comes back with more work, `tasks claim <task> -m "<why work resumes>"`:
  a waiting task is claimed only with a message. A `tasks wait` for another
  event or actor replaces the wait and ends it, so it needs `-m` with why the
  wait in place is over. When the event has happened,
  act by the event's description: finish the task, or
  `tasks unwait <task> -m "<the evidence>"`. A wait ends only on evidence, and
  the evidence goes into the message; never end a wait because it is in the
  way, and the actor a wait names gets no permission and no prohibition from it.
- With no fitting event declared, a step a person must take — review, approval,
  deploy — is a `handoff` to them when it concerns this task, and a separate
  task with `--assign <them>` only when other tasks must depend on it.
  `tasks actors` says who they are and how they are named; a refused name is
  corrected, never added to `config.yml` on your own.
- A task with open children is **never cancelled, deferred or archived on your
  own initiative**: only on a person's instruction, quoted in the message.
- **`--as <actor>` only on an explicit instruction** from that actor in this
  session, quoted in `-m` or in the log entry below, **or under the standing
  delegation of the person you work for**: `git config --get tasks.actor`
  names them, and `git config --get-all tasks.<person>.delegate`, the key
  with that name, lists yours. A delegation covers that one person and the
  work they asked of you; it never makes their tasks yours to take, and never
  stands in for `--force`. Beyond these, never use `--as` to satisfy an
  assignee rule on your own. Put `--as` right after `tasks`
  (`tasks --as <person> state …`) and run each such command alone in its tool
  call — nothing joined with `;`, `&&` or `|`, not even an `echo`; a `state`
  body in a heredoc; the check in a separate call — so that the person's
  permission rule, where one is in effect, admits it before any judgment
  call.
- **A delegated write the harness blocks is not yours to get through**: never
  try another way. Tell the person. In Claude Code, what admits such a write
  is two allow rules only they may add to their settings
  (`~/.claude/settings.json`, or `settings.json` under `CLAUDE_CONFIG_DIR`):
  `Bash(tasks --as <person> *)` and
  `Bash(TASKS_ACTOR=<you> tasks --as <person> *)`, with your name. They match
  `tasks` on `PATH`, not `npx @speekl/tasks`; `tasks hooks install` names
  those the file lacks, and `/permissions` there lists the rules in effect.
- **Report every write made with `--as`.** The reply that ends your turn lists
  each one — the task, the command, what changed — so the person sees it and
  can undo it. The log heads such an entry `<person> via <you>`. A write that
  leaves no entry of its own — `state`, an `edit` of a body — you follow with
  one, `tasks --as <person> log <task> "<text>"`: what it replaced, in
  substance, enough to restore it in meaning if not word for word, and the
  instruction you acted on, quoted, where there was one.
- **Freshness rule:** every turn in which the work progressed ends with
  `state.md` updated — rewritten as the short resume point above, not extended
  by the turn's steps. The status stays `IN_PROGRESS` between turns.

## Exit

- **A turn is not a session.** A turn ends with the claim kept and `state.md`
  fresh whenever you expect to continue in this conversation — waiting for the
  person's answer included. The session ends with `pause`, `handoff` or `done`:
  the conversation closes, the harness stops you, or the task passes to someone.
  A task that cannot move without a person's decision is a `handoff` to them,
  or a wait where the tree declares the event (`pause --until`), the question
  in the message and under `## Notes`. Not sure you will be back?
  `pause`: your pause frees the task; an orphan is what to avoid.
- End work on a task deliberately with **`pause`**, **`handoff`** or **`done`**,
  each with `-m`, the history line; the resume point is `state.md`. Never end a
  session deliberately with a task `IN_PROGRESS`. Your `pause` releases the task
  to whoever is free, first in `ready`; a person's `pause` keeps the task for
  them (`waiting for tom`), so such a task is not yours to take.
- An input for whoever works next — a decision, a fact, a link — goes under
  `## Notes` of `task.md`: `tasks note <task> "<text>"`, dated and attributed,
  logged. A message alone is history; the next entry displaces it.
- `pause` and `handoff` are refused without a `state.md`; write it first.
  `release` is only for a claim that produced nothing.
- `state.md` names, under _Open_, every uncommitted file and branch you leave.
- **Commits in the log.** Name every commit you made for the task in its log
  before you stop: in the `pause`, `handoff` or `done` message, or earlier with
  `tasks log <task> "commit <hash> on <branch>: <what>"` when a turn produced
  one; add the repository when it is not this one. Put the task's id in the
  commit message where the project's commit convention allows it (a
  `Task: <id>` trailer, or in the subject), so the link holds both ways.
- **Documentation before `done`.** `tasks resume --json` lists where the
  project's documentation lives under `docs` (name, path, `present`). Bring
  the listed documents that describe what you changed up to date, and promote
  knowledge that must outlive the task there; the task directory is working
  memory. Only within the task's scope: never a general revision, never
  task-level detail. The `done` message says what changed in the docs, or that
  nothing needed to. A location with `present: false` is named in the message
  instead of updated; a change in another repository that has not landed is
  named in the message too, and stays under _Open_ in `state.md` with its branch
  while the task is open.
- Project state lives only in the tree, never in your private memory.

The examples below assume the hooks; without them, prefix `TASKS_ACTOR=agent`
and add `--session <token>` as above.

```sh
tasks state <task> <<'MD'
## Done
- Parser implemented; unit tests green (41/0); commit 4f1c2e on parser.
## Verified
- Ran against the fixtures in test/data.
## Open
- src/parse.ts uncommitted on branch parser.
## Next
- Wire the parser into the import command.
MD
tasks pause <task> -m "Parser done and tested, commit 4f1c2e on parser; the import command is next."
tasks handoff <task> alice -m "Ready for review: design.md has both options."
tasks pause <task> --until landing --by alice -m "Ready for commit: 3 files on branch parser."
tasks done <task> -m "Merged: commit abc123 on main; docs: engineering/auth.md updated."
```

## Creating tasks

```sh
tasks new <path> <title…> [--backlog] [--assign <actor>] [--priority <level>] [--description <text>]
tasks dep add <task> <ref>…        # start gate: must be DONE before claim or done
tasks after add <task> <ref>…      # finish gate joins beyond the task's children
```

Groups on the path are created on demand. Then write the body in `task.md`
under the `path` `--json` returns (the task's directory): `## Description`,
`## Acceptance criteria`, `## Notes`; `--description <text>` fills the first at
creation. A task
whose body is empty is a reminder, not a task — write enough that a different
agent arriving cold can do the work without asking. Prefer several small
dependent tasks over one task with a long checklist.

## Commands

Global options: `-C <dir>` (the tree of another checkout), `--as <actor>`,
`--session <token>`. Every command that prints takes `--json`. `<task>` is a
full path, an unambiguous suffix, or `alias:path` in a listed project. What a
command does and its main flags: the command table in
`${CLAUDE_SKILL_DIR}/reference/commands.md`, a file in `reference/` beside
this one; the complete option list, each with its syntax:
`tasks <command> --help`.

- **Read:** `mine [--local]`;
  `ready [--scope <path>] [--all] [--local] [--priority <level>]`;
  `list [--<situation>…] [--active] [--priority <level>] [--updated-before <when>] [--created-since <when>] [--where <key>[=<value>]] [--sort created|updated] [--reverse] [--all] [--top] [--depth <n>]`
  (the situations: `--blocked`, `--waiting`, `--parked`, …; `--priority high`
  is urgent and high; `--updated-before 2w` is untouched for two weeks;
  `--where branch=feature-x` carries that key of the project's own;
  `--event landing` waits for that outside event, whatever its situation);
  `tree [--sort created|updated] [--reverse] [--top] [--depth <n>]`;
  (`--ids short` on `mine`, `ready` and `list` prints each task's shortest
  name for a person; the tasks a line or a card mentions, as in
  `blocked by token-schema`, are always named so, each a name the command
  line takes; the JSON keeps every id whole);
  `show <task> [--archived]`; `resume <task>`; `actors`; `events`;
  `events check [<event>…] [--every <age>] [--brief]` (asks the project which
  awaited events have happened: the one command that runs anything from the
  tree, and it changes nothing);
  `log <task> [--since <when>] [--actor <actor>] [--oneline]`;
  `log --since <when> [--actor <actor>] [--scope <path>] [--archived] [--oneline]`
  (`--oneline`: one line per entry, to scan);
  `dep list <task>`; `after list <task>`; `validate [--fix]`.
- **Work a task:** `claim <task>` / `claim --next`; `state <task> [--edit]`;
  `log <task> "<text>"`; `note <task> "<text>"`; `pause <task> -m <text>`
  (`--until <event> [--by <actor>]` pauses into a wait);
  `handoff <task> <actor> -m <text>`; `done <task> -m <text>`; `release <task>`;
  `wait <task> <event> [--by <actor>] [-m <text>]` (`-m` required when it
  replaces a wait); `unwait <task> -m <evidence>`.
- **Shape the tree:**
  `new <path> <title…> [--backlog] [--assign <actor>] [--priority <level>] [--description <text>]`;
  `edit <task>` (opens a person's editor on the body: not yours, you edit the
  body of `task.md` in the file);
  `move <source> <destination>` (rewrites the references in the trees it can
  reach and write; `unrewritten` names the ones it saw and left; a listed
  tree absent at the time was not seen, so check it when it returns);
  `dep add|rm <task> <ref>…`;
  `after add|rm <task> <ref>…`; `set <task> <key>=<value>…` /
  `unset <task> <key>…` (the project's own keys);
  `priority <task> urgent|high|normal|low`;
  `assign <task> <actor>` / `unassign <task>` (an assigned task holds its
  subtree); `schedule <task>` / `defer <task>` (onto / off the plan, with the
  subtree); `cancel <task> -m <text>` (with the subtree) /
  `reopen <task> -m <text>`. `--dry-run` on `schedule`, `defer` and `cancel`
  runs every check under the tree's lock, writes nothing into the tree and
  lists as `cascaded` the tasks the cascade would reach, with the exit code of
  the real run.
- **Housekeeping:** `archive <task>`, or for a batch
  `archive --resolved-before [<when>]` / `archive --all-resolved`;
  `restore <path>`, `purge <path>`, `delete <task> [--keep-children]` (a
  never-worked task only; the flag removes it alone and keeps what is beneath);
  `reindex`; `migrate [--dry-run]`; `init [--actors [<names>]]` and
  `hooks install [--actor <name>]` (ask first); `skill install --force`;
  `completion zsh|bash|fish` (a script for a person's shell).
- **Run by the harness:** `hooks run <Event>`, which the installed hooks call
  and which does what `heartbeat`, `session-check` and `session-end` do.

`--force` overrides authorization and, per command, the start gate, a live
claim or a hold — never the finish gate or the `state.md` rules — and the log
records every forced transition (a forced `state` write is not logged). **Use it
only on a person's explicit instruction.**

## Machine-readable contract

Use `--json` whenever you parse; the human output is not stable.

- Success goes to **stdout**. Under `--json`, errors go to **stderr** as
  `{"error": {"code", "message", "details"}}` and nothing else does;
  `details.kind` names the refusal (`parser` for an option the parser refused).
- Exit codes: `0` success, `1` internal, `2` usage, `3` not found, `4`
  conflict. **Branch on the code and `details`, never on message text.**
- **An empty result is success:** `tasks ready` with nothing to do exits `0`
  with `"count": 0`. Only `claim --next` turns it into exit `3`.
- **A task is named exactly:** its id in full, or its last names whole. An
  argument that matches nothing is exit `3`, with `details.candidates` when
  ids contain what you typed: use one of those ids.
- **One task per command.** `tasks done a b -m …` closes `a` alone and exits
  `0`; the document then carries `"ignored": ["b"]`. Run a command once for
  each task, and treat an `ignored` key as work not done.
- In a terminal an overview fits its width: a list of tasks names fewer
  (`blocked by A and 2 more`, then `blocked by 3 tasks`), never leaving out a
  reason such as `(cancelled)` (`blocked by 2 tasks, 1 cancelled`), long situations,
  titles and labels end in `…`, and a row too wide for the window is cut at
  its edge;
  piped output and `--json` are never cut. Read `--json` when the text
  matters.
- In the text for people a `!` stands before a label that reports a claim in
  trouble (`! orphaned 3d`): a mark for a person's eye, never part of the
  label. In the JSON the claim's state is `liveness`.
- Task objects carry the frontmatter (`status`, `priority`, `depends_on`,
  `finishes_after`, `assignee`, `claimed_by`, `claimed_at`, `claimed_session`,
  `created`, `updated`), `id`, `name`, `parent`, `project`, `title`, `path`, and
  the derived `situation`, `blocked_by`, `ready`, `effective_priority`,
  `held_by`, `started`, `children`, `active`, `waiting_for`, `closable`,
  `liveness`, `last_seen`, `yours`, `last_entry`; `custom_fields`, the
  project's own frontmatter keys as read, only when the file has any. Overviews
  return `{scope, projects, count, tasks, malformed, unavailable}`. `show` adds
  `body`, `workspace`, `referenced_by`; `resume` adds those and `ancestors`,
  `child_tasks`, `state`, `docs`.
- Ask for the keys you need: `--fields id,situation,yours,title,last_entry`
  on any command that returns task objects (`mine`, `ready`, `list`, `tree`,
  `show`, `resume`, `new`, `edit`, `note`, `restore`, `claim` and the other
  transitions, `dep`/`after add` and `rm`, `set`, `unset`). The names are the task object's
  keys; a name no document has is exit `2`.
- `session-check` exits `4` with `{"ok": false, "violations": [...]}` on stdout
  when a task of this session has no `state.md`.

## When something looks wrong

Run `tasks validate --json` before hand-repairing anything. A conflict means
someone else was first, or a person decided — re-read with `tasks resume`.

| `details.kind`                     | What to do                                                                       |
| ---------------------------------- | -------------------------------------------------------------------------------- |
| `missing-state`                    | `tasks state <task>`, then `pause` or `handoff` again.                           |
| `present-state`                    | The claim produced work: `pause` it, do not `release`.                           |
| `authorization`, `already-claimed` | Not yours, or already yours: check `tasks mine`; take another task.              |
| `start-gate`                       | `tasks dep list <task>`; the dependency is not `DONE`.                           |
| `finish-gate`                      | Resolve the open children or `finishes_after` tasks first.                       |
| `held`                             | An ancestor is being planned, awaits approval or waits for an event: wait.       |
| `not-waiting`                      | The task waits for nothing: there is no wait to end.                             |
| `backlog-ancestor`                 | The epic is unscheduled; ask the person before `tasks schedule` on it.           |
| `illegal-transition`               | `details.allowed` lists the statuses the command applies to.                     |
| `cycle`, `ancestor`                | The reference would deadlock; model it differently.                              |
| `collection`                       | The key holds a list or a mapping: edit it by hand, or `tasks unset` it first.   |
| `cascade-claim`                    | A live claim beneath that is not yours: wait, or ask the person.                 |
| `resolved-ancestor`                | The parent is resolved: `tasks reopen <parent> -m` first, or model it elsewhere. |
| `project-changed`                  | `config.yml` changed its `projects:` while you waited: read it, run again.       |

Never `--force` on your own initiative, never change the convention's
frontmatter fields except through the CLI (a project's own key through
`tasks set`, on its instructions), never `mv` a task directory. A task shown
`blocked by X (cancelled)` is stranded: a person
decides whether to cancel it, drop the reference, or point it elsewhere.

## Deeper reference

The command table — every command, what it does and its main flags — is
`${CLAUDE_SKILL_DIR}/reference/commands.md`; `tasks <command> --help` gives
the complete option list of one command, each with its syntax. For the file
layout, the
`task.md` fields and their canonical form, the workspace files, `config.yml`,
the reference grammar, gate reasons, situations, validation kinds and the error
shape, read `${CLAUDE_SKILL_DIR}/reference/convention.md`. Both files are in
the `reference/` directory beside this one. Load either only when you need it:
a flag you do not know, a file to hand-author, the configuration, a finding to
interpret.
