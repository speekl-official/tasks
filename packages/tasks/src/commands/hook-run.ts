import fs from "node:fs/promises";

import type { Command } from "commander";

import { globalOptions, openContext } from "../context.js";
import { checkTree, cutPoints } from "../core/check.js";
import type { DerivedTask } from "../core/derive.js";
import { pickFields } from "../core/fields.js";
import type { HookEvent } from "../core/hooks.js";
import { compareIds } from "../core/ids.js";
import { setupNotices } from "../core/notices.js";
import { sessionCheck, sessionEnd } from "../core/sessions.js";
import { durationText, parseDuration } from "../core/time.js";
import { ACTOR_ENV, ACTOR_PATTERN, SESSION_ENV } from "../core/types.js";
import { ExitCode } from "../errors.js";
import { emitJson, renderCheckBrief, writeErr, writeOut } from "../output.js";
import { mineRows } from "./mine.js";
import type { Span } from "./overview.js";
import { collectionOf, openSpan } from "./overview.js";
import { readStdin } from "./state.js";

/**
 * What an installed hook runs for its event: `tasks hooks run <Event>`.
 * The harness hands a hook its input as JSON on standard input, and what
 * the hook does with it is here, in the CLI, so that the line in
 * `.claude/settings.json` is the same in every release. A hook never fails
 * a session: whatever goes wrong, it prints nothing and exits 0, except the
 * one refusal the protocol has, a turn ending with a claimed task that has
 * no resume point.
 *
 * It answers the harness in one of its two forms. Without `--json`: text
 * for the agent at a session start, and at the end of a turn standard error
 * with exit 4 for the refusal, which the hook's line turns into the
 * harness's blocking code, so that nothing a shell profile prints can undo
 * it. With `--json`: the harness's JSON output and exit 0, the document
 * carrying the context, the refusal or the message for the person.
 */

/**
 * The keys of each task a session start prints: what the entry decision
 * reads; the last entry, where a person's instruction to the agent (an
 * `assign -m`, a `note`) stands until the claim displaces it; and the wait,
 * so that a row whose `yours` is `expected` names the event it waits for.
 * The rest of a task comes with `resume`, so the hook, which runs on every
 * start, resume, clear and compaction, stays small.
 */
export const SESSION_START_FIELDS = [
  "id",
  "title",
  "yours",
  "situation",
  "liveness",
  "effective_priority",
  "last_entry",
  "waits",
];

/**
 * How old a check's last run may be for a session start to keep to it: a
 * start, a resume, a clear and a compaction all run the hook, and none of
 * them should run a project's commands again, or pay again for a check that
 * failed or hung.
 */
export const SESSION_START_CHECK_EVERY = "12h";

/**
 * The most a session start prints. The harness passes ten thousand
 * characters of a hook's output on to the agent, and of anything longer
 * only the beginning, with a file it is not asked to read: what the entry
 * step needs has to fit.
 */
export const SESSION_START_BUDGET = 9500;

/** How much of a last entry's text stays when the rows have to shrink. */
const SHORT_ENTRY = 160;

const STOP_NOTE =
  "A claimed task has no state.md. Write its resume point (tasks state <task>), or pause, hand off or finish it, before ending the turn:";

export interface HookRunOptions {
  /** `--no-check`: a session start leaves the checks of events out. */
  check?: boolean;
  /** `--check-every <age>`: how old a kept check may be. */
  checkEvery?: string;
}

/**
 * How long a hook waits for its input. The harness writes it at once and
 * closes the pipe; a standard input that is neither a terminal nor ever
 * closed (a script that runs the command by hand) must not hang a hook.
 */
const INPUT_WAIT_MS = 2000;

/** The hook's input: what the harness wrote on standard input, if anything. */
async function readInput(): Promise<string> {
  const stream = process.stdin;
  // Run by hand in a terminal there is no input, and nothing to wait for.
  if (stream.isTTY) return "";
  let timer: NodeJS.Timeout | undefined;
  let waited = false;
  const gaveUp = new Promise<string>((resolve) => {
    timer = setTimeout(() => {
      waited = true;
      resolve("");
    }, INPUT_WAIT_MS);
  });
  try {
    return await Promise.race([readStdin(stream), gaveUp]);
  } finally {
    clearTimeout(timer);
    // A read that never ended would keep the process alive after its work.
    if (waited) stream.destroy();
  }
}

/** The session the harness names in the hook's input, when it is a token. */
function sessionOf(input: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    return null;
  }
  const id =
    typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>).session_id
      : undefined;
  // The token names a file and is written into a file the shell reads: one
  // that is not a session token is no session.
  return typeof id === "string" && ACTOR_PATTERN.test(id) ? id : null;
}

/**
 * The line a session start prints above its output: what follows, as
 * facts. `every` is the age of a kept check in effect, as the hook's line
 * gives it; `null` when the line leaves the checks out (`--no-check`).
 */
function sessionStartNote(every: string | null): string {
  const fields = SESSION_START_FIELDS.join(",");
  const mine = `Your tasks in this tree (tasks mine --json --fields ${fields}): the entry step, already run by the SessionStart hook for this tree, actor and session, so mine is not run again here. A claimed task is resumed with tasks resume <id> before new work; a task whose yours is inbox is assigned to you, and one whose yours is expected waits for a step of yours.`;
  return every === null
    ? `${mine} The hook's configuration leaves the checks of events out of this session start (--no-check), so nothing here says which awaited events have happened: tasks events check runs the checks.`
    : `${mine} After the document comes the report of tasks events check --every ${every} --brief, also already run: it is empty when nothing waits for an outside event, and a wait whose event has happened is ended on that evidence, as the rule of the event says.`;
}

/** A document whose rows stand one on a line: the same JSON, far fewer characters. */
function compact(document: Record<string, unknown>): string {
  const { tasks, ...rest } = document;
  const rows = (tasks as unknown[]).map(
    (task) => `    ${JSON.stringify(task)}`,
  );
  const keys = Object.entries(rest).map(
    ([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`,
  );
  const body = rows.length === 0 ? "[]" : `[\n${rows.join(",\n")}\n  ]`;
  // `tasks` keeps its place among the keys of the collection.
  const at = Object.keys(document).indexOf("tasks");
  keys.splice(at, 0, `  "tasks": ${body}`);
  return `{\n${keys.join(",\n")}\n}`;
}

/** A row with the text of its last entry cut to its beginning. */
function withShortEntry(
  task: Record<string, unknown>,
): Record<string, unknown> {
  const entry = task.last_entry;
  if (typeof entry !== "object" || entry === null) return task;
  const text = (entry as Record<string, unknown>).text;
  if (typeof text !== "string") return task;
  // Cut by code points: a cut inside a surrogate pair would leave half a
  // character, which no JSON reader takes back as text.
  const short = cutPoints(text, SHORT_ENTRY + 1);
  return short === text
    ? task
    : { ...task, last_entry: { ...entry, text: short } };
}

/**
 * The lists of a collection beside its rows, which a session start shortens
 * from their end when they do not fit, in the order its lines name them.
 */
export const SIDE_LISTS = ["malformed", "unavailable", "projects"] as const;

export type SideList = (typeof SIDE_LISTS)[number];

/** A session start's document, fitted: how many of each list are left out. */
export interface FittedDocument {
  text: string;
  /** The rows not printed. */
  left: number;
  /** The entries of each side list not printed. */
  omitted: Record<SideList, number>;
}

/** The largest `n` in `[0, high]` for which `fits(n)`, or 0. `fits` is monotonic. */
function largest(high: number, fits: (n: number) => boolean): number {
  let low = 0;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}

/**
 * The document of a session start within `budget` characters: as `mine
 * --json` prints it when that fits; else its rows one on a line; else with
 * the last entries cut short; else with the side lists (`malformed`,
 * `unavailable`, `projects`) cut to their first entries, the longest
 * first; else the first rows that fit, in the order of the entry step,
 * which puts this session's claims first. The count is of the rows
 * printed; `left` and `omitted` say how many are not.
 */
export function fitDocument(
  document: Record<string, unknown>,
  budget: number,
): FittedDocument {
  const none = { malformed: 0, unavailable: 0, projects: 0 };
  const pretty = JSON.stringify(document, null, 2);
  if (pretty.length <= budget) return { text: pretty, left: 0, omitted: none };
  const dense = compact(document);
  if (dense.length <= budget) return { text: dense, left: 0, omitted: none };

  const rows = (document.tasks as Array<Record<string, unknown>>).map(
    withShortEntry,
  );
  const lists = Object.fromEntries(
    SIDE_LISTS.map((key) => {
      const list = document[key];
      return [key, Array.isArray(list) ? (list as unknown[]) : null];
    }),
  ) as Record<SideList, unknown[] | null>;
  const render = (cap: number, shown: number): string =>
    compact({
      ...document,
      ...Object.fromEntries(
        SIDE_LISTS.flatMap((key) => {
          const list = lists[key];
          return list === null ? [] : [[key, list.slice(0, cap)]];
        }),
      ),
      count: shown,
      tasks: rows.slice(0, shown),
    });
  const fits = (cap: number, shown: number): boolean =>
    render(cap, shown).length <= budget;

  // Every row while the side lists can make room, then as many rows as fit.
  const longest = Math.max(0, ...SIDE_LISTS.map((k) => lists[k]?.length ?? 0));
  const allRows = fits(0, rows.length);
  const cap = allRows ? largest(longest, (n) => fits(n, rows.length)) : 0;
  const shown = allRows ? rows.length : largest(rows.length, (n) => fits(0, n));
  const omitted = Object.fromEntries(
    SIDE_LISTS.map((key) => [
      key,
      Math.max(0, (lists[key]?.length ?? 0) - cap),
    ]),
  ) as Record<SideList, number>;
  return { text: render(cap, shown), left: rows.length - shown, omitted };
}

/** What the line that says entries of a side list were left out calls them: one, many. */
const SIDE_LIST_NAMES: Record<SideList, readonly [string, string]> = {
  malformed: ["malformed manifest", "malformed manifests"],
  unavailable: [
    "listed project that could not be read",
    "listed projects that could not be read",
  ],
  projects: ["listed project", "listed projects"],
};

/**
 * The start of a line that says how many were left out, in number with its
 * count: `1 more line … is`, `2 more lines … are`.
 */
export function moreNotPrinted(
  count: number,
  one: string,
  many: string,
): string {
  return count === 1
    ? `1 more ${one} is not printed here`
    : `${count} more ${many} are not printed here`;
}

/** How old a kept check may be: as the hook's line gives it, and in milliseconds. */
interface Age {
  text: string;
  ms: number;
}

/** The tasks of the local tree in a span, in id order. */
function localTasks(span: Span): DerivedTask[] {
  const local = span.trees.find(({ load }) => load.local);
  return local === undefined
    ? []
    : [...local.derived.values()].sort((a, b) =>
        compareIds(a.snapshot.task.id, b.snapshot.task.id),
      );
}

/** The most the report of the checks takes of a session start. */
const REPORT_ROOM = 1500;

/**
 * The short report of `events check` for a session start, as lines: what
 * needs action, within its room. Where the report could not be made the one
 * line says so, since the note promises that nothing after the document
 * means nothing waits.
 */
async function checkReport(span: Span, every: Age): Promise<string[]> {
  let lines: string[];
  let closing: number;
  try {
    const report = await checkTree(span.context.tree, localTasks(span), {
      every: every.ms,
      now: span.now,
    });
    const brief = renderCheckBrief(report);
    lines = brief === "" ? [] : brief.split("\n");
    // The closing lines, the count of the waits still open and the one on
    // manifests that could not be read, are always printed.
    closing = (report.open > 0 ? 1 : 0) + (report.malformed.length > 0 ? 1 : 0);
  } catch {
    return [
      "The report of tasks events check could not be made here: tasks events check shows why.",
    ];
  }
  const rows = lines.slice(0, lines.length - closing);
  const tail = lines.slice(lines.length - closing);
  const kept: string[] = [];
  let room = tail.reduce((left, line) => left - line.length - 1, REPORT_ROOM);
  for (const [at, line] of rows.entries()) {
    const rest = rows.length - at;
    const more = `${moreNotPrinted(rest, "line of the report", "lines of the report")}: tasks events check --every ${every.text} --brief prints them all.`;
    const needs =
      rest > 1 ? line.length + 1 + more.length + 1 : line.length + 1;
    if (needs > room) {
      kept.push(more);
      break;
    }
    kept.push(line);
    room -= line.length + 1;
  }
  return [...kept, ...tail];
}

/**
 * A session starts, resumes, is cleared or compacted. The session and the
 * actor are exported for every later command of the harness; then the entry
 * step is printed: what is on the actor, and which awaited events have
 * happened.
 */
async function sessionStart(
  command: Command,
  session: string,
  every: Age | null,
  json: boolean,
): Promise<void> {
  const envFile = process.env.CLAUDE_ENV_FILE;
  if (envFile) {
    const actor = process.env[ACTOR_ENV];
    const lines = [
      `export ${SESSION_ENV}=${session}`,
      // Only a name the shell reads as one word, which the actor pattern is.
      ...(actor !== undefined && ACTOR_PATTERN.test(actor)
        ? [`export ${ACTOR_ENV}=${actor}`]
        : []),
    ];
    await fs.appendFile(envFile, `${lines.join("\n")}\n`);
  }

  const span = await openSpan(command, {}, false);
  const fields = SESSION_START_FIELDS.join(",");
  const note = sessionStartNote(every?.text ?? null);

  // The report first: it is what needs action, and it is short. What it
  // takes is set aside before the document is fitted into the rest.
  const report = every === null ? [] : await checkReport(span, every);
  const moreTasks = (left: number): string =>
    `${moreNotPrinted(left, "task of yours", "of your tasks")}, since a session start has room for the first ones only: tasks mine --json --fields ${fields} lists them all.`;
  const moreOf = (key: SideList, left: number): string =>
    `${moreNotPrinted(left, ...SIDE_LIST_NAMES[key])}, since a session start has room for the first ones only: tasks mine --json lists them all.`;
  const room =
    SESSION_START_BUDGET -
    note.length -
    report.reduce((sum, line) => sum + line.length + 1, 0) -
    // The lines that say what was left out, should they be needed.
    [moreTasks(99999), ...SIDE_LISTS.map((key) => moreOf(key, 99999))].reduce(
      (sum, line) => sum + line.length + 1,
      1,
    );

  const rows = mineRows(span);
  const notices = await setupNotices(span.context.project.root);
  const collection = collectionOf(span, rows);
  const document: Record<string, unknown> = {
    ...collection,
    tasks: collection.tasks.map((task) =>
      pickFields(task, SESSION_START_FIELDS),
    ),
    ...(notices.length > 0 ? { notices } : {}),
  };
  const render = (room: number): string => {
    const fitted = fitDocument(document, room);
    return [
      note,
      fitted.text,
      ...(fitted.left > 0 ? [moreTasks(fitted.left)] : []),
      ...SIDE_LISTS.flatMap((key) =>
        fitted.omitted[key] > 0 ? [moreOf(key, fitted.omitted[key])] : [],
      ),
      ...report,
    ].join("\n");
  };
  // The budget holds for the text as printed, every line counted: what the
  // estimate above missed is taken from the document's room until it fits.
  let context = render(room);
  for (let left = room; context.length > SESSION_START_BUDGET && left > 0; ) {
    left = Math.max(0, left - (context.length - SESSION_START_BUDGET));
    context = render(left);
  }
  if (json) {
    emitJson({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: context,
      },
    });
    return;
  }
  writeOut(context);
}

/**
 * A turn ends. A task this session claims without a `state.md` keeps it
 * from ending: the command says so on standard error and exits 4, which the
 * hook's line turns into the harness's refusal. A warning (a resume point
 * older than the claim) is shown to the person and stops nothing.
 */
async function stop(command: Command, json: boolean): Promise<void> {
  const context = await openContext(command);
  const trees = (await context.trees()).map((load) => ({
    tree: load.tree,
    alias: context.projects.qualifier(load),
  }));
  const result = await sessionCheck(trees, context.identity);
  const reason = `${STOP_NOTE}\n${JSON.stringify(result, null, 2)}`;
  const message =
    result.warnings.length === 0
      ? {}
      : {
          systemMessage: result.warnings
            .map((warning) => warning.message)
            .join("\n"),
        };
  if (json) {
    emitJson({
      ...(result.ok ? {} : { decision: "block", reason }),
      ...message,
    });
    return;
  }
  if (!result.ok) {
    writeErr(reason);
    process.exitCode = ExitCode.Conflict;
    return;
  }
  if (result.warnings.length > 0) writeOut(JSON.stringify(message));
}

/** The session ends: its claims are orphaned at once, for the next one. */
async function end(command: Command, session: string): Promise<void> {
  const context = await openContext(command);
  const trees = (await context.trees()).map((load) => ({
    tree: load.tree,
    alias: context.projects.qualifier(load),
  }));
  await sessionEnd(trees, session);
}

/**
 * Run the hook of `event`. The session of the harness's input becomes the
 * session of this command, so opening the tree leaves its heartbeat, which
 * is all a tool call's hook has to do.
 */
export async function runHook(
  event: HookEvent,
  command: Command,
  options: HookRunOptions = {},
): Promise<void> {
  const json = globalOptions(command).json === true;
  // A line that gives a bad age is a usage error before anything is done:
  // the installed line ends in `exit 0`, so no harness is troubled by it.
  // The age is named as it was read, not as it was typed: canonical, and
  // as short as the value allows.
  const ms = parseDuration(
    options.checkEvery ?? SESSION_START_CHECK_EVERY,
    "--check-every",
  );
  const age: Age = { text: durationText(ms), ms };
  const session = sessionOf(await readInput());
  // A hook whose input names no session acts for no session: it does
  // nothing, so that it neither speaks for nor refuses a session it cannot
  // tell from any other.
  if (session === null) {
    if (json) emitJson({});
    return;
  }
  process.env[SESSION_ENV] = session;
  try {
    switch (event) {
      case "SessionStart":
        await sessionStart(
          command,
          session,
          options.check === false ? null : age,
          json,
        );
        return;
      case "Stop":
        await stop(command, json);
        return;
      case "PostToolUse":
        await openContext(command);
        break;
      case "SessionEnd":
        await end(command, session);
        break;
    }
  } catch (error) {
    // No tree here, a tree of another version, a settings file that does
    // not read: none of it is a reason to trouble a session.
    if (process.env.TASKS_DEBUG && error instanceof Error) {
      writeErr(error.stack ?? error.message);
    }
  }
  // Nothing to say: under --json that is still one document.
  if (json) emitJson({});
}
