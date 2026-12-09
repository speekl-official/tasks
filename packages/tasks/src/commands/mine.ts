import { Command } from "commander";

import type { DerivedTask } from "../core/derive.js";
import { readyComparator } from "../core/derive.js";
import { setupNotices } from "../core/notices.js";
import { FIELDS_FLAG, FIELDS_HELP } from "./options.js";
import type { IdsOptions, Span } from "./overview.js";
import { emitTable, idsOption, openSpan, spanTasks } from "./overview.js";

interface MineOptions extends IdsOptions {
  local?: boolean;
  json?: boolean;
}

/**
 * The entry protocol's order: claims of this very session first (continue
 * them), then the actor's other claims (orphaned ones are taken over before
 * new work), then the inbox of tasks merely assigned, then the tasks whose
 * wait names the actor: a step expected of them on a task that is someone
 * else's to write, or nobody's. `yours` already holds the case, computed
 * with the same session rule as `session-check`.
 */
function claimRank(d: DerivedTask): number {
  switch (d.derived.yours) {
    case "this-session":
      return 0;
    case "inbox":
      return 2;
    case "expected":
      return 3;
    default:
      return 1;
  }
}

/** The rows of `mine`: every task that is the caller's, in entry order. */
export function mineRows(span: Span): DerivedTask[] {
  const aliasOrder = span.context.projects.aliases();
  return spanTasks(span)
    .filter((d) => d.derived.yours !== null)
    .sort(
      (a, b) =>
        claimRank(a) - claimRank(b) || readyComparator(a, b, aliasOrder),
    );
}

export function mineCommand(): Command {
  return idsOption(
    new Command("mine")
      .description(
        "what is on you: the open tasks you have claimed or are assigned, and the ones whose wait names you, each with its situation; the JSON carries each task's last log entry; spans the listed projects; --as <actor> lists what is on that actor (`tasks mine --as agent`)",
      )
      .option("--local", "the local tree only, not the projects it lists"),
  )
    .option("--json", "emit machine-readable JSON")
    .option(FIELDS_FLAG, FIELDS_HELP)
    .action(async (options: MineOptions, command: Command) => {
      // The configured scope narrows what to take next, not what is yours.
      const span = await openSpan(command, options, false);
      const rows = mineRows(span);
      // The entry step is where a project's setup is looked at: hooks or a
      // skill an older version wrote are named here, since this command is
      // what such hooks print and what such a skill tells an agent to run.
      const notices = await setupNotices(span.context.project.root);
      // A plain table for a person, like `list`: the last entry of each
      // task is the JSON's, where an agent's entry step reads it.
      // Where the tree declares events a wait may name the caller too.
      emitTable(
        span,
        rows,
        span.context.tree.config.events === null
          ? "Nothing claimed by or assigned to you."
          : "Nothing claimed by or assigned to you, and no step expected of you.",
        notices.length > 0 ? { notices } : {},
      );
      // For a person the same, after the table; under --json the document
      // carries them and stderr stays the error envelope's.
      for (const notice of notices) span.context.diagnose(notice.message);
    });
}
