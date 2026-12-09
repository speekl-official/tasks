import { Command } from "commander";

import { eventsOf } from "../core/events.js";
import { checkCommand } from "./check.js";
import { emitJson, renderEvents, writeOut } from "../output.js";
import { openSpan, spanTasks } from "./overview.js";

interface EventsOptions {
  json?: boolean;
}

/**
 * What the tree waits for: the outside events `config.yml` declares, each
 * with its rule in plain words, where that rule is written, whether the
 * project can check it, and the open tasks that wait for it, oldest first;
 * the counterpart of `actors`. It reads the local tree and runs nothing:
 * whether an event has happened is the question of its one subcommand,
 * `tasks events check`: with the session-start hook, which prints its report
 * (`hooks run SessionStart`), all that runs anything from the tree.
 */
export function eventsCommand(): Command {
  const events = new Command("events")
    .description(
      "the outside events config.yml declares, each with its rule and the open tasks that wait for it; reads this tree and runs nothing (events check asks whether they have happened)",
    )
    .option("--json", "emit machine-readable JSON")
    .action(async (_options: EventsOptions, command: Command) => {
      // Events are declared by each tree for itself: the local tree only,
      // and not scoped, since what the tree waits for is not a place in it.
      const span = await openSpan(command, { local: true }, false);
      const { context } = span;
      const result = await eventsOf(context.tree, spanTasks(span));
      if (context.json) {
        emitJson(result);
        return;
      }
      writeOut(renderEvents(result, span.now));
    });
  events.addCommand(checkCommand());
  return events;
}
