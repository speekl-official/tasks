import { Command } from "commander";

import type { DerivedTask } from "../core/derive.js";
import { readySet } from "../core/derive.js";
import { FIELDS_FLAG, FIELDS_HELP } from "./options.js";
import type {
  IdsOptions,
  PriorityOptions,
  Span,
  SpanOptions,
} from "./overview.js";
import {
  allTasks,
  atPriority,
  emitTable,
  idsOption,
  openSpan,
  priorityOption,
  scopeOptions,
} from "./overview.js";

interface ReadyOptions extends SpanOptions, PriorityOptions, IdsOptions {
  json?: boolean;
}

/** The rows of `ready`: the caller's ready set within the span, in order. */
export function readyRows(span: Span): DerivedTask[] {
  return atPriority(
    span,
    readySet(allTasks(span), {
      scope: span.scope,
      aliasOrder: span.context.projects.aliases(),
    }),
  );
}

export function readyCommand(): Command {
  return idsOption(
    priorityOption(
      scopeOptions(
        new Command("ready").description(
          "the tasks free for you to take, best first: effective priority, then paused before todo, then oldest; --priority keeps a level and above; spans the listed projects; --as <actor> lists that actor's instead, so `tasks ready --as agent` is what the agent takes next",
        ),
      ),
    ),
  )
    .option("--json", "emit machine-readable JSON")
    .option(FIELDS_FLAG, FIELDS_HELP)
    .action(async (options: ReadyOptions, command: Command) => {
      const span = await openSpan(command, options, true);
      const rows = readyRows(span);
      emitTable(span, rows, "Nothing is ready for you to take.");
    });
}
