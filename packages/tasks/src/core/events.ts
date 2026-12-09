import path from "node:path";

import type { DerivedTask } from "./derive.js";
import { hasOpenStatus } from "./derive.js";
import { pathExists } from "./fs-utils.js";
import { compareIds } from "./ids.js";
import type { Tree } from "./tree.js";
import { toMalformedJson } from "./tree.js";
import type {
  AwaitedEventJson,
  EventJson,
  EventWaitJson,
  EventsJson,
  MalformedJson,
  Wait,
} from "./types.js";

/**
 * The outside events of one tree and what waits for them: the events
 * `config.yml` declares, in configured order, each with the open tasks whose
 * wait names it, and after them any event a task still waits for although
 * the list no longer has it. Nothing here runs an event's check: this is
 * what the tree records.
 */

/** Where an event's rule is written, on this machine. */
export function ruleFile(tree: Tree, relPath: string): string {
  return path.resolve(tree.project.root, relPath);
}

/**
 * What the tree says of the event `wait` names: its line, where its rule is
 * written and whether that file is here, whether it has a check. An event
 * the list no longer has is reported as unlisted, with nothing more.
 */
export async function awaitedEvent(
  tree: Tree,
  wait: Wait,
): Promise<AwaitedEventJson> {
  const declared = tree.config.events;
  const entry =
    declared !== null && Object.hasOwn(declared, wait.for)
      ? declared[wait.for]!
      : null;
  if (entry === null) {
    return {
      event: wait.for,
      listed: false,
      description: null,
      rule: null,
      checked: false,
    };
  }
  return {
    event: wait.for,
    listed: true,
    description: entry.description,
    rule:
      entry.rule === null
        ? null
        : {
            path: entry.rule,
            present: await pathExists(ruleFile(tree, entry.rule)),
          },
    checked: entry.check !== null,
  };
}

/** The open tasks that wait, by event, each event's oldest wait first. */
export function waitsByEvent(
  tasks: readonly DerivedTask[],
): Map<string, EventWaitJson[]> {
  const out = new Map<string, EventWaitJson[]>();
  for (const d of tasks) {
    const wait = d.snapshot.task.frontmatter.waits;
    if (!wait || !hasOpenStatus(d)) continue;
    const rows = out.get(wait.for) ?? [];
    rows.push({
      id: d.json.id,
      title: d.json.title,
      situation: d.derived.situation,
      by: wait.by,
      since: wait.since,
    });
    out.set(wait.for, rows);
  }
  for (const rows of out.values()) {
    rows.sort((a, b) =>
      a.since === b.since ? compareIds(a.id, b.id) : a.since < b.since ? -1 : 1,
    );
  }
  return out;
}

/** The events object of `tree`, from its tasks as derived for the caller. */
export async function eventsOf(
  tree: Tree,
  tasks: readonly DerivedTask[],
): Promise<EventsJson> {
  const declared = tree.config.events;
  const waiting = waitsByEvent(tasks);
  const events: EventJson[] = [];
  for (const [event, entry] of Object.entries(declared ?? {})) {
    events.push({
      event,
      listed: true,
      description: entry.description,
      rule:
        entry.rule === null
          ? null
          : {
              path: entry.rule,
              present: await pathExists(ruleFile(tree, entry.rule)),
            },
      checked: entry.check !== null,
      waiting: waiting.get(event) ?? [],
    });
  }
  // A wait lasts until an actor ends it, whatever the list says later.
  const unlisted = [...waiting.keys()]
    .filter((event) => declared === null || !Object.hasOwn(declared, event))
    .sort();
  for (const event of unlisted) {
    events.push({
      event,
      listed: false,
      description: null,
      rule: null,
      checked: false,
      waiting: waiting.get(event) ?? [],
    });
  }
  return {
    declared: declared !== null,
    events,
    malformed: malformedOf(tree),
  };
}

/**
 * The local manifests that could not be read: a task among them may wait,
 * so a report of the waits names them rather than let "no waits" be read
 * from a tree it could not read whole. A tree that declares no events has
 * no waits to miss.
 */
export function malformedOf(tree: Tree): MalformedJson[] {
  return tree.config.events === null ? [] : tree.malformed.map(toMalformedJson);
}
