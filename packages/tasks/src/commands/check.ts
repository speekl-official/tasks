import path from "node:path";

import { Command } from "commander";

import {
  DEFAULT_CHECK_TIMEOUT_SECONDS,
  MAX_CHECK_TIMEOUT_SECONDS,
  checkTree,
} from "../core/check.js";
import { parseDuration } from "../core/time.js";
import type { Tree } from "../core/tree.js";
import { TaskError } from "../errors.js";
import {
  emitJson,
  renderCheck,
  renderCheckBrief,
  writeOut,
} from "../output.js";
import { openSpan, spanTasks } from "./overview.js";

interface CheckOptions {
  every?: string;
  timeout?: string;
  brief?: boolean;
  json?: boolean;
}

/**
 * The projects the tree lists, each as the directory to give `-C` from where
 * the caller stands: a listed project checks its own events, and the report
 * says where.
 */
function listedDirs(tree: Tree): Record<string, string> {
  return Object.fromEntries(
    Object.entries(tree.config.projects).map(([alias, relPath]) => [
      alias,
      path.relative(process.cwd(), path.resolve(tree.project.root, relPath)) ||
        ".",
    ]),
  );
}

/** `--timeout`: a whole number of seconds a check may run. */
function timeoutSeconds(arg: string | undefined): number {
  if (arg === undefined) return DEFAULT_CHECK_TIMEOUT_SECONDS;
  const seconds = /^\d+$/.test(arg) ? Number(arg) : Number.NaN;
  if (!(seconds >= 1 && seconds <= MAX_CHECK_TIMEOUT_SECONDS)) {
    throw TaskError.usage(
      `Invalid --timeout "${arg}": expected a whole number of seconds from 1 to ${MAX_CHECK_TIMEOUT_SECONDS}.`,
      { option: "--timeout", value: arg },
    );
  }
  return seconds;
}

/**
 * `tasks events check`, the subcommand of `events`. Which awaited events
 * have happened: every open wait of this tree by event, and for an event
 * with a check the project's own answer. The one command that runs anything
 * from the tree: an event's `check` is a command
 * of the repository, trusted as its hooks are, run once with the event's
 * waiting tasks on standard input. It reports and changes nothing: whoever
 * reads the report ends the wait, with the evidence in the message. A check
 * that fails is part of the report, and the exit code stays `0`.
 */
export function checkCommand(): Command {
  return new Command("check")
    .description(
      "the open waits of this tree by event, and whether each event has happened: runs the check of every event that has one and reports, changing nothing",
    )
    .argument(
      "[event...]",
      "only these events (default: every event a task waits for)",
    )
    .option(
      "--every <age>",
      "keep to the last run of a check when it is younger than this (12h, 30m, 2d) and covered every task waiting now, instead of running it again",
    )
    .option(
      "--timeout <seconds>",
      `how long each check may run before it is stopped and reported as failed (default: ${DEFAULT_CHECK_TIMEOUT_SECONDS})`,
    )
    .option(
      "--brief",
      "the short text form a session start prints: a line for each wait whose event has happened, one for each failed check, the number still open, and nothing without waits",
    )
    .option("--json", "emit machine-readable JSON")
    .action(
      async (names: string[], options: CheckOptions, command: Command) => {
        const every =
          options.every === undefined
            ? null
            : parseDuration(options.every, "--every");
        const timeout = timeoutSeconds(options.timeout);
        // A tree checks its own events: the local tree only, and not scoped,
        // since what the tree waits for is not a place in it. The report
        // writes nothing to the tree, so a working copy that cannot be
        // written still gets it: a session's heartbeat is skipped there.
        const span = await openSpan(command, { local: true }, false, {
          heartbeatOptional: true,
        });
        const { context } = span;
        const result = await checkTree(context.tree, spanTasks(span), {
          events: names,
          every,
          timeoutSeconds: timeout,
          now: span.now,
        });
        if (context.json) {
          // The document is the whole report whatever the text form.
          emitJson(result);
          return;
        }
        const text = options.brief
          ? renderCheckBrief(result)
          : renderCheck(result, span.now, listedDirs(context.tree));
        // The short form says nothing where nothing waits.
        if (text !== "") writeOut(text);
      },
    );
}
