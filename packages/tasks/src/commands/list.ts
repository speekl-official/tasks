import { Command } from "commander";

import type { DerivedTask, ListFilterName } from "../core/derive.js";
import { hasOpenStatus, situationFilter } from "../core/derive.js";
import {
  assertNotWaits,
  assertOwnKeyName,
  ownValueText,
} from "../core/own-keys.js";
import { SEGMENT_PATTERN } from "../core/types.js";
import { TaskError } from "../errors.js";
import { FIELDS_FLAG, FIELDS_HELP } from "./options.js";
import type {
  DepthOptions,
  IdsOptions,
  PriorityOptions,
  SortOptions,
  SpanOptions,
  TimeFilterOptions,
} from "./overview.js";
import {
  atPriority,
  depthOptions,
  emitTable,
  idsOption,
  openSpan,
  priorityOption,
  scopeOptions,
  sortOptions,
  spanTasks,
  timeFilterOptions,
  timeOrder,
  withinTime,
} from "./overview.js";

/**
 * The filters of `list`: one flag per situation word, `--resolved` for done
 * and cancelled together, and `--active` for the label (work in progress
 * beneath the task). The word `open` is the situation of a parent with open
 * children, not "every open task", which is what `list` shows without a
 * filter. `--priority <level>`, `--updated-before`, `--created-since` and
 * `--where` are not among them: each narrows whatever the flags select.
 */
export const LIST_FILTERS: ReadonlyArray<readonly [ListFilterName, string]> = [
  [
    "ready",
    "only tasks in the ready situation; tasks ready also lists yours and the closable ones",
  ],
  ["blocked", "only tasks blocked by a dependency"],
  ["waiting", "only paused tasks waiting for their assignee"],
  ["pending", "only tasks that wait for an outside event"],
  ["assigned", "only tasks assigned to someone and not paused"],
  ["held", "only tasks held by a claimed, assigned or waiting ancestor"],
  ["working", "only claimed tasks"],
  ["active", "only tasks with a claimed task beneath them"],
  ["parked", "only backlog tasks with started work"],
  ["backlog", "only backlog tasks without started work"],
  ["closable", "only parents whose children are all resolved"],
  ["open", "only parents with open children"],
  ["done", "only done tasks"],
  ["cancelled", "only cancelled tasks"],
  ["resolved", "only done and cancelled tasks"],
];

type ListOptions = SpanOptions &
  DepthOptions &
  PriorityOptions &
  SortOptions &
  TimeFilterOptions &
  IdsOptions & {
    json?: boolean;
    where?: string[];
    event?: string;
  } & Partial<Record<ListFilterName, boolean>>;

/**
 * Without a flag, every task whose status is open; with flags, the tasks in
 * any of the situations named. Resolved tasks appear only when a flag that
 * selects them is given.
 */
function listSelection(options: ListOptions): (d: DerivedTask) => boolean {
  const filters = LIST_FILTERS.filter(([name]) => options[name] === true).map(
    ([name]) => situationFilter(name),
  );
  if (filters.length === 0) return hasOpenStatus;
  return (d) => filters.some((filter) => filter(d));
}

/** One `--where`: a key of the project's own, and the text it must hold. */
interface Where {
  key: string;
  /** `null` for the form without a value: the key is carried at all. */
  value: string | null;
}

function parseWhere(conditions: readonly string[]): Where[] {
  return conditions.map((condition) => {
    const at = condition.indexOf("=");
    const key = at === -1 ? condition : condition.slice(0, at);
    assertOwnKeyName(key, "--where");
    return { key, value: at === -1 ? null : condition.slice(at + 1) };
  });
}

/**
 * The rows that carry every key `--where` names, with its value where one is
 * given. A value compares as text with a scalar, so a hand-written `pr: 12`
 * and a set `pr: "12"` both hold `12`; a list or a mapping has no text and
 * matches only the form without a value.
 */
function carrying(rows: DerivedTask[], wheres: Where[]): DerivedTask[] {
  if (wheres.length === 0) return rows;
  return rows.filter((d) => {
    const own = d.json.custom_fields ?? {};
    return wheres.every(({ key, value }) => {
      if (!Object.hasOwn(own, key)) return false;
      return value === null || ownValueText(own[key]) === value;
    });
  });
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/**
 * `--event <name>`: the name of an outside event, as `config.yml` lists it.
 * A name the tree does not list is no error here: a task may still wait for
 * an event the list no longer has, and this is how to find it.
 */
function eventName(value: string): string {
  if (!SEGMENT_PATTERN.test(value)) {
    throw TaskError.usage(
      `Invalid event ${JSON.stringify(value)} for --event: an event is named as config.yml lists it under events:, matching ${SEGMENT_PATTERN.source}.`,
      { field: "event", value },
    );
  }
  return value;
}

/** The rows whose wait names `event`, whatever their situation. */
function waitingFor(rows: DerivedTask[], event: string | null): DerivedTask[] {
  if (event === null) return rows;
  return rows.filter((d) => d.snapshot.task.frontmatter.waits?.for === event);
}

export function listCommand(): Command {
  const command = depthOptions(
    scopeOptions(
      new Command("list").description(
        "open tasks by situation, in tree order or by a time (--sort); --<situation> flags filter and combine with OR, --priority, the time bounds, --event and --where narrow them; spans the listed projects",
      ),
    ),
  );
  for (const [name, description] of LIST_FILTERS) {
    command.option(`--${name}`, description);
  }
  return idsOption(sortOptions(timeFilterOptions(priorityOption(command))))
    .option(
      "--where <key[=value]>",
      "only tasks that carry this key of the project's own (custom_fields), or carry it with this value; repeatable, every one must hold",
      collect,
      [],
    )
    .option(
      "--event <name>",
      "only tasks that wait for this outside event, whatever their situation (a deferred one included); narrows what the other filters select",
    )
    .option("--json", "emit machine-readable JSON")
    .option(FIELDS_FLAG, FIELDS_HELP)
    .action(async (options: ListOptions, cmd: Command) => {
      const wheres = parseWhere(options.where ?? []);
      const event =
        options.event === undefined ? null : eventName(options.event);
      const span = await openSpan(cmd, options, true);
      for (const { key } of wheres) {
        assertNotWaits(span.context.tree.config, key, "--where");
      }
      const rows = waitingFor(
        carrying(
          atPriority(
            span,
            withinTime(span, spanTasks(span).filter(listSelection(options))),
          ),
          wheres,
        ),
        event,
      );
      const order = timeOrder(span);
      if (order !== null) rows.sort(order);
      emitTable(span, rows, "No tasks match.");
    });
}
