import { yamlScalar } from "./frontmatter.js";
import { AGENT_ACTOR, AGENT_DESCRIPTION } from "./types.js";

/**
 * The scaffolds the CLI writes: a new tree's `config.yml`, `README.md` and
 * `.gitignore`, a new task's body, and the frame of `index.md`. Functions,
 * not constants, so a caller always gets a fresh string.
 */

export interface ConfigTemplateOptions {
  /**
   * The roster under `actors:`, in order: what `init` proposes (the resolved
   * actor, then `agent`). The generic example when absent.
   */
  actors?: Record<string, string | null>;
  /** Write the roster live, not as a commented example. */
  live?: boolean;
}

/** The roster `init` proposes: the resolved actor, then `agent`. */
export function defaultRoster(actor: string): Record<string, string | null> {
  const roster = Object.create(null) as Record<string, string | null>;
  roster[actor] = null;
  roster[AGENT_ACTOR] = AGENT_DESCRIPTION;
  return roster;
}

function exampleRoster(): Record<string, string | null> {
  const roster = Object.create(null) as Record<string, string | null>;
  roster.alice = "maintainer; approves plans and does releases";
  roster[AGENT_ACTOR] = AGENT_DESCRIPTION;
  return roster;
}

/**
 * Every key commented out, so the defaults apply until someone opts in; the
 * `actors:` block alone can be written live, which switches the roster on
 * from the first command. A name is quoted when YAML would read it as
 * something else (`007`, `true`); the descriptions are the CLI's own words,
 * safe as they are.
 */
export function configTemplate(options: ConfigTemplateOptions = {}): string {
  const prefix = options.live === true ? "" : "# ";
  const actors = options.actors ?? exampleRoster();
  // The example owner is a person of the roster above it.
  const owner =
    Object.keys(actors).find((actor) => actor !== AGENT_ACTOR) ?? "alice";
  const roster = Object.entries(actors)
    .map(
      ([actor, description]) =>
        `${prefix}  ${yamlScalar(actor)}:${description === null ? "" : ` ${description}`}`,
    )
    .join("\n");
  return `# .tasks convention v2. See \`tasks --help\` or .tasks/README.md.
version: 2

# Default scope for \`list\`, \`ready\`, \`tree\` and \`claim --next\`: a group or task path; keeps them to this tree.
# scope: auth-rework

# Minutes without a heartbeat after which a claim counts as orphaned.
# session_timeout_minutes: 30

# Days after which a resolved task is expected to be archived: validate reports
# older ones, and tasks archive --resolved-before without a value uses it.
# archive_resolved_after_days: 30

# The actors tasks may be assigned to, each with a line on who they are. Once
# any is listed, assign, handoff, new --assign and --as refuse other names, and
# a write under a name the roster lacks is refused: name yourself once with
# git config --global tasks.actor <name>.
# A listed actor is a person unless it is \`agent\` or carries \`type: agent\`
# (codex: { type: agent, description: a second coding agent }): a person's
# pause keeps the task for them, an agent's leaves it free.
${prefix}actors:
${roster}

# The owners of this tree: people who may write to any task that no live claim
# protects, whoever it is assigned to. With an owner listed, a person replans
# what was given to the agent without --force. Listed actors, persons only.
# owners: [${yamlScalar(owner)}]

# Where the project's documentation lives, by name, as paths relative to this
# project's root (a path may leave the repository: ../api-docs); an agent
# brings the listed documentation up to date before done.
# docs:
#   engineering: docs/engineering

# The outside events a task may wait for without being handed to anyone: a
# commit, a merge, a deploy, an answer in chat, a third party's reply. Each
# event has its rule in one line, or a description with the file the rule is
# written in and a command of the project that checks it. Declaring the key
# lets a task wait (tasks pause <task> --until landing --by ${owner}); a CLI
# older than the key refuses the tree.
# events:
#   landing: ${owner} commits and opens the pull request; over when it is merged
#   answer:
#     description: ${owner} answers outside the tree; quoted in the message
#     rule: docs/tasks-rules.md

# The project's own frontmatter keys, beside the ten the convention defines.
# Once any is listed, validate reports a key outside the list as an error and
# the listed ones not at all; a task object carries them as custom_fields.
# custom_fields: [review_ticket, estimate_days]

# Sibling trees by alias, as paths relative to this project's root.
# projects:
#   backend: ../backend
`;
}

/** Locks and session heartbeats are private to one working copy. */
export function gitignoreTemplate(): string {
  return `# Transient lock and session files; never committed.
.locks/
`;
}

/** Agent-facing description: where a cold agent learns the tool exists. */
export function readmeTemplate(): string {
  return `# Tasks

This directory is a git-versioned task tree in the \`.tasks\` convention v2,
managed by the \`tasks\` CLI. Every file is plain markdown and safe to read;
make changes through the CLI, which enforces the rules below.

## Layout

\`\`\`txt
.tasks/
  config.yml        version: 2, plus optional scope, session timeout, archive threshold, actors, docs, projects
  README.md         this file
  .gitignore        keeps .locks/ out of version control
  index.md          optional generated overview; refresh with \`tasks reindex\`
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
\`\`\`

## For an agent starting work

Follow the agent protocol, https://agenttasks.dev/docs/guides/agent-protocol.
Claude Code gets it from the \`tasks\` skill in \`.claude/skills/tasks/\`, which
any agent may read too.

Every command runs under your name and one session token. See what your
environment carries: \`echo "$TASKS_ACTOR $TASKS_SESSION"\`. What it prints, a
command need not repeat. What it lacks, every command carries as below, since
a shell variable may not outlive one call:

\`\`\`sh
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
\`\`\`

\`<name>\` is \`agent\` by convention, or the name the project gives its agent:
without one you act under the person's name, and nothing tells your work from
theirs. \`<token>\` is one token for the whole session, made once (\`uuidgen\`):
a claim belongs to it, and a write to the task with another token, or with
none, is refused. Without harness hooks that do it for you, run \`tasks mine\`
when you start, run a \`tasks\` command at least every
\`session_timeout_minutes\` while you hold a claim, write \`state.md\` before
each turn ends, and leave through \`pause\`, \`handoff\` or \`done\`.

Use \`--force\` only on a person's explicit instruction, and \`--as\` only on
that actor's instruction or under their standing delegation; report every
write made with \`--as\`. Never use either to get past a refusal on your own.

## Rules the CLI enforces

- **A fixed lifecycle.** \`BACKLOG\`, \`TODO\`, \`IN_PROGRESS\`, \`PAUSED\`, \`DONE\`,
  \`CANCELLED\`, changed only by transition commands; overviews show a computed
  situation instead (\`ready\`, \`blocked by X\`, \`waiting for X\`, …).
- **Gates.** A task is claimed only when every \`depends_on\` task is \`DONE\`, and
  done only when its children and \`finishes_after\` tasks are resolved; anything
  missing, archived or unreadable blocks.
- **Containment.** \`defer\`, \`schedule\` and \`cancel\` reach the whole subtree,
  and a claimed, assigned or waiting task holds everything beneath it.
- **A resume point.** \`pause\` and \`handoff\` need a \`state.md\`; \`release\` is
  for a claim that produced none.
- **Claims.** A claim is protected while its session is live; an orphaned one
  can be taken over. \`--force\` overrides authorization, holds and the start
  gate, never the finish gate; the log records every forced transition (a
  forced \`state\` write is not logged).

Exit codes: 0 success, 1 internal, 2 usage, 3 not found, 4 conflict. Every
command accepts \`--json\`; errors then arrive as JSON on stderr. Branch on the
exit code, never on message text.

## Frontmatter

The YAML block at the top of \`task.md\` is machine-owned: the CLI rewrites it in
canonical form and does not keep comments there. The markdown body below it is
yours. \`tasks validate\` reports anything inconsistent.
`;
}

/**
 * Body scaffold for a new task: the definition (Description, Acceptance
 * criteria) apart from inputs received after the start (Notes).
 */
export function taskBodyTemplate(
  title: string,
  description: string | null = null,
): string {
  // The description, when one is given at creation, under its heading.
  const text = description === null ? "" : `${description}\n\n`;
  return `# ${title}

## Description

${text}## Acceptance criteria

- [ ]

## Notes
`;
}

/** The frame of `index.md` around the rendered tree. */
export function indexTemplate(sections: string): string {
  return `<!-- Generated by \`tasks reindex\` from the task directories. Do not edit by hand. -->

# Task index

${sections.replace(/\n*$/, "\n")}`;
}
