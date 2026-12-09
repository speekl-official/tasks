import { Command } from "commander";

import { openContext } from "../context.js";
import type { Authorization } from "../core/archive.js";
import {
  acceptedId,
  acceptedTask,
  addressTree,
  authorize,
  derivedTaskJson,
} from "../core/archive.js";
import { configFileOf } from "../core/actors.js";
import { customFieldText } from "../core/frontmatter.js";
import { withMutation } from "../core/mutate.js";
import {
  assertNotWaits,
  assertOwnKeyName,
  isCollection,
} from "../core/own-keys.js";
import type { Project } from "../core/discovery.js";
import type { Task } from "../core/task.js";
import { writeTask } from "../core/tree.js";
import type { ExtraKeys } from "../core/types.js";
import {
  appendLogEntry,
  forcedSuffix,
  logEntryFor,
  passedOverLine,
} from "../core/workspace.js";
import { TaskError } from "../errors.js";
import { emitTaskJson, ui, writeOut } from "../output.js";
import { FIELDS_FLAG, FIELDS_HELP } from "./options.js";
import { TASK_ARGUMENT_HELP } from "./show.js";

/**
 * `tasks set <task> <key>=<value>…` and `tasks unset <task> <key>…`: the
 * project's own frontmatter keys, written only because a caller names them.
 * A value is always a string, written in canonical form; a list or a mapping
 * stays a hand edit, which `set` will not overwrite and `unset` may remove.
 * Every pair or key of one call is one write and one log entry, authorized
 * like any other write to the task. A call that would change nothing writes
 * nothing, as `dep add` of a reference already there.
 */

interface WriteOptions {
  force?: boolean;
  json?: boolean;
}

type Action = "set" | "unset";

interface Pair {
  key: string;
  value: string;
}

/** `key=value` as a person reads it: whitespace makes it a JSON string. */
function pairText(pair: Pair): string {
  return /\s/.test(pair.value)
    ? `${pair.key}=${JSON.stringify(pair.value)}`
    : `${pair.key}=${pair.value}`;
}

/** The pairs of the command line, checked before anything is read. */
function parsePairs(args: readonly string[]): Pair[] {
  const pairs: Pair[] = [];
  for (const arg of args) {
    const at = arg.indexOf("=");
    if (at === -1) {
      throw TaskError.usage(
        `set takes key=value pairs, got ${JSON.stringify(arg)}; to remove a key, run tasks unset <task> ${arg}.`,
        { argument: arg },
      );
    }
    const key = arg.slice(0, at);
    const value = arg.slice(at + 1);
    assertOwnKeyName(key, "set");
    if (value === "") {
      throw TaskError.usage(
        `${key}= has no value; set writes a value, and tasks unset <task> ${key} removes the key.`,
        { key },
      );
    }
    if (/[\r\n]/.test(value)) {
      throw TaskError.usage(
        `The value of ${key} holds a line break; set writes a value of one line.`,
        { key },
      );
    }
    const earlier = pairs.find((pair) => pair.key === key);
    if (earlier !== undefined) {
      if (earlier.value === value) continue;
      throw TaskError.usage(
        `set names ${key} twice, with two values (${pairText(earlier)}, ${pairText({ key, value })}); give one.`,
        { key },
      );
    }
    pairs.push({ key, value });
  }
  return pairs;
}

/** The keys of the command line, once each, checked before anything is read. */
function parseKeys(args: readonly string[]): string[] {
  const keys: string[] = [];
  for (const key of args) {
    assertOwnKeyName(key, "unset");
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

/** The value `task` carries for `key`, or `undefined` when it has none. */
function currentValue(task: Task, key: string): unknown {
  return task.extra.find(([name]) => name === key)?.[1];
}

/**
 * Refuse a key the tree's `custom_fields` does not list, when it lists any:
 * the list is the project's declaration of what its tasks may carry.
 */
function assertListed(
  listed: readonly string[],
  project: Project,
  key: string,
): void {
  if (listed.length === 0 || listed.includes(key)) return;
  const file = configFileOf(project);
  throw TaskError.usage(
    `Unknown key "${key}": ${file} lists ${listed.join(", ")} under custom_fields:; use one of them or add "${key}" there.`,
    { key, custom_fields: [...listed], file },
  );
}

function passedOver(authorization: Authorization): string | null {
  const claim = authorization.superseded;
  return claim === null
    ? null
    : passedOverLine(
        claim.claimant,
        claim.session,
        claim.liveness,
        claim.last_seen,
      );
}

interface Outcome {
  /** The task's id inside its tree. */
  id: string;
  shown: string;
  /** What was written: pairs for `set`, keys for `unset`. */
  changed: string[];
  /** What was already so; nothing was written for it. */
  unchanged: string[];
}

/** The extra keys after the write: replaced in place, new ones appended. */
function withPairs(extra: ExtraKeys, pairs: readonly Pair[]): ExtraKeys {
  const out: Array<readonly [string, unknown]> = extra.map(([key, value]) => {
    const pair = pairs.find((candidate) => candidate.key === key);
    return pair === undefined ? [key, value] : [key, pair.value];
  });
  for (const pair of pairs) {
    if (!out.some(([key]) => key === pair.key))
      out.push([pair.key, pair.value]);
  }
  return out;
}

async function writeKeys(
  action: Action,
  taskArg: string,
  args: string[],
  options: WriteOptions,
  command: Command,
): Promise<void> {
  // The command line first: a typo never reaches the tree.
  const pairs = action === "set" ? parsePairs(args) : [];
  const keys = action === "unset" ? parseKeys(args) : [];
  const context = await openContext(command);
  const { load, path } = await addressTree(context, taskArg);
  const id = acceptedId(context, load, path);

  const outcome = await withMutation(
    context,
    load,
    async (fresh): Promise<Outcome> => {
      const task = acceptedTask(context, fresh.load, id);
      const shown = context.projects.qualify(fresh.load, task.id);
      const changed: string[] = [];
      const unchanged: string[] = [];
      let extra: ExtraKeys = task.extra;

      for (const key of [...pairs.map((pair) => pair.key), ...keys]) {
        assertNotWaits(fresh.tree.config, key, action);
      }

      if (action === "set") {
        const writing: Pair[] = [];
        for (const pair of pairs) {
          assertListed(
            fresh.tree.config.customFields,
            fresh.load.project,
            pair.key,
          );
          const current = currentValue(task, pair.key);
          if (isCollection(current)) {
            throw TaskError.conflict(
              `${shown}: ${pair.key} holds ${Array.isArray(current) ? "a list" : "a mapping"}, which set does not replace: set writes a single value. Edit it by hand, or remove it with tasks unset ${shown} ${pair.key}.`,
              { id: shown, key: pair.key, kind: "collection" },
            );
          }
          if (current === pair.value) {
            unchanged.push(pairText(pair));
            continue;
          }
          writing.push(pair);
          changed.push(pairText(pair));
        }
        extra = withPairs(task.extra, writing);
      } else {
        for (const key of keys) {
          if (currentValue(task, key) === undefined) unchanged.push(key);
          else changed.push(key);
        }
        extra = task.extra.filter(([key]) => !changed.includes(key));
      }

      if (changed.length === 0) {
        return { id: task.id, shown, changed, unchanged };
      }

      // Overridable last, so a forced retry cannot run into another refusal.
      const authorization = await authorize(
        fresh.tree,
        task,
        context.identity,
        { force: options.force, label: shown, command: action },
      );
      await writeTask({
        ...task,
        frontmatter: { ...task.frontmatter, updated: fresh.now },
        extra,
      });
      await appendLogEntry(
        task.dir,
        logEntryFor(context.identity, fresh.now, [
          `${action}: ${changed.join(" ")}${forcedSuffix(authorization.forced)}`,
          passedOver(authorization),
        ]),
      );
      return { id: task.id, shown, changed, unchanged };
    },
    // A call that changes nothing writes nothing, index.md included.
    { refreshIndex: (written) => written.changed.length > 0 },
  );

  const json = await derivedTaskJson(context, load, outcome.id);
  if (context.json) {
    emitTaskJson(context, json);
    return;
  }

  const lines: string[] = [];
  if (outcome.changed.length > 0) {
    lines.push(
      ui.success(`${action} ${outcome.shown}: ${outcome.changed.join(" ")}`),
    );
    if (outcome.unchanged.length > 0) {
      lines.push(
        `  ${action === "set" ? "already so" : "not carried"}: ${outcome.unchanged.join(" ")}`,
      );
    }
  } else {
    lines.push(
      ui.info(
        action === "set"
          ? `${outcome.shown} already has ${outcome.unchanged.join(" ")}; nothing changed`
          : `${outcome.shown} carries no ${outcome.unchanged.join(", ")}; nothing changed`,
      ),
    );
  }
  const own = Object.entries(json.custom_fields ?? {}).map(([key, value]) =>
    typeof value === "string"
      ? pairText({ key, value })
      : `${key}=${customFieldText(value)}`,
  );
  lines.push(
    `  ${ui.dim(`keys of its own: ${own.length === 0 ? "none" : own.join(" ")}`)}`,
  );
  writeOut(lines.join("\n"));
}

const FORCE_HELP =
  "override authorization (another session's live claim, an assignee); logged";

export function setCommand(): Command {
  return new Command("set")
    .summary("write keys of the project's own into a task")
    .description(
      "write keys of the project's own (custom_fields) into a task's frontmatter,\n" +
        "each as a string; one write and one log entry for all of them. A defined\n" +
        "field changes through its own command, and a list or a mapping stays a\n" +
        "hand edit",
    )
    .argument("<task>", TASK_ARGUMENT_HELP)
    .argument("<pairs...>", "key=value, one or more")
    .option("--force", FORCE_HELP)
    .option("--json", "emit machine-readable JSON")
    .option(FIELDS_FLAG, FIELDS_HELP)
    .exitOverride()
    .action(
      (task: string, pairs: string[], options: WriteOptions, cmd: Command) =>
        writeKeys("set", task, pairs, options, cmd),
    );
}

export function unsetCommand(): Command {
  return new Command("unset")
    .summary("remove keys of the project's own from a task")
    .description(
      "remove keys of the project's own from a task's frontmatter, listed in\n" +
        "custom_fields or not, whatever their value; one write and one log entry",
    )
    .argument("<task>", TASK_ARGUMENT_HELP)
    .argument("<keys...>", "the keys to remove")
    .option("--force", FORCE_HELP)
    .option("--json", "emit machine-readable JSON")
    .option(FIELDS_FLAG, FIELDS_HELP)
    .exitOverride()
    .action(
      (task: string, keys: string[], options: WriteOptions, cmd: Command) =>
        writeKeys("unset", task, keys, options, cmd),
    );
}
