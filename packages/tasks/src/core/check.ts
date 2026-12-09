import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import { TaskError } from "../errors.js";
import { configFileOf } from "./actors.js";
import type { DerivedTask } from "./derive.js";
import { hasOpenStatus } from "./derive.js";
import { malformedOf, ruleFile } from "./events.js";
import { pathExists, readFileIfExists, writeFileAtomic } from "./fs-utils.js";
import { compareIds } from "./ids.js";
import { formatIso } from "./time.js";
import type { Tree } from "./tree.js";
import type {
  CheckEventJson,
  CheckFailureJson,
  CheckJson,
  CheckRunJson,
  CheckWaitJson,
  EventEntry,
  TaskWithDerivedJson,
} from "./types.js";
import { LOCKS_DIRNAME, LOG_FILENAME, TASK_FILENAME } from "./types.js";

/**
 * `tasks events check`: every open wait of one tree, grouped by event, and for the
 * events that have a check the project's own answer. A check is a command of
 * the repository, run through the shell from the project root with the
 * event's waiting tasks on standard input as a JSON array of task objects;
 * it prints one line for each task whose event has happened: the task id, a
 * tab, the evidence. Exit `0` means it ran; anything else, running past its
 * time, or a line that is no such result means it failed, and then nothing
 * is concluded about its tasks.
 *
 * Nothing here writes into the tree. The one file written is the memo of
 * the last runs under `.locks/`, transient and private to a working copy:
 * it spares a run and holds no truth, since a task waits until an actor
 * ends the wait, whatever a check once said.
 */

/** How long a check may run when the caller sets no other limit. */
export const DEFAULT_CHECK_TIMEOUT_SECONDS = 20;

/** The longest time a caller may give a check: an hour. */
export const MAX_CHECK_TIMEOUT_SECONDS = 3600;

/** What a check may write: its output is one line a task. */
const OUTPUT_LIMIT = 1024 * 1024;

/** How much of a failed check's standard error the report keeps: its end. */
const STDERR_KEPT = 2000;

/**
 * How long the streams of a stopped command may stay open before the run is
 * given up: whatever left the command's process group may still hold them.
 */
const STOP_GRACE_MS = 2000;

/**
 * How long the streams of a command that has ended may stay open before
 * the run goes on without them: what it wrote is in the pipe by then, and
 * what it left running may hold the pipe for as long as it likes.
 */
const EXIT_GRACE_MS = 1000;

/** The longest evidence the report carries; a longer one is cut. */
const EVIDENCE_KEPT = 400;

/** How much of a line that is no result the failure quotes. */
const QUOTED_KEPT = 80;

/**
 * What a command wrote, as one line of text a report may carry: without
 * colour codes and control characters, so that nothing a check prints can
 * move a cursor or repaint a screen, and no longer than `limit` characters
 * (code points, so that a cut never splits one), the ellipsis of a cut
 * counted among them.
 */
function oneLine(raw: string, limit: number): string {
  return cutPoints(
    stripVTControlCharacters(raw)
      .replace(/\p{Cc}/gu, " ")
      .trim(),
    limit,
  );
}

/**
 * `text` in at most `limit` code points, the ellipsis of a cut counted among
 * them: a cut never splits a character in two halves of a surrogate pair.
 */
export function cutPoints(text: string, limit: number): string {
  const points = Array.from(text);
  return points.length <= limit
    ? text
    : `${points.slice(0, limit - 1).join("")}…`;
}

/** The signals that end this process, which must then stop the command too. */
const ENDING_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** The memo of the last runs, beside the locks: `.tasks/.locks/checks.json`. */
export const CHECK_MEMO_FILENAME = "checks.json";

/** A kept result: what the last run said of one wait. */
interface MemoResult {
  id: string;
  /** When the wait was set: a wait ended and set again is another wait. */
  since: string;
  /**
   * The writing of the task's files the run read (`writingOf`): the `since`
   * alone does not tell two waits apart. `null` in a memo that did not
   * record it, whose results then stand for nothing.
   */
  written: string | null;
  happened: boolean;
  evidence: string | null;
}

/** The last run of one event's check in this working copy. */
interface MemoEntry {
  /** The command that ran: another command is another check. */
  command: string;
  ran: string;
  failure: CheckFailureJson | null;
  results: MemoResult[];
}

interface Memo {
  version: 1;
  events: Record<string, MemoEntry>;
}

export interface CheckOptions {
  /** Only these events; every event with an open wait when empty. */
  events?: readonly string[];
  /**
   * `--every`: milliseconds within which a kept run stands in for a new one,
   * when it covered every wait the event has now; `null` runs every check.
   */
  every?: number | null;
  /** `--timeout`: seconds each command may run. */
  timeoutSeconds?: number;
  /** The instant the report is made at (default: the clock). */
  now?: Date;
}

function memoFile(tree: Tree): string {
  return path.join(tree.project.tasksDir, LOCKS_DIRNAME, CHECK_MEMO_FILENAME);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const FAILURE_REASONS: readonly string[] = [
  "exit",
  "signal",
  "timeout",
  "output",
  "spawn",
];

function memoFailure(value: unknown): CheckFailureJson | null | undefined {
  if (value === null) return null;
  if (
    !isRecord(value) ||
    !FAILURE_REASONS.includes(value.reason as string) ||
    !(value.exit === null || typeof value.exit === "number") ||
    typeof value.message !== "string" ||
    typeof value.stderr !== "string"
  ) {
    return undefined;
  }
  return {
    reason: value.reason as CheckFailureJson["reason"],
    exit: value.exit,
    message: value.message,
    stderr: value.stderr,
  };
}

function memoResult(value: unknown): MemoResult | undefined {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.since !== "string" ||
    typeof value.happened !== "boolean" ||
    !(value.evidence === null || typeof value.evidence === "string")
  ) {
    return undefined;
  }
  return {
    id: value.id,
    since: value.since,
    written: typeof value.written === "string" ? value.written : null,
    happened: value.happened,
    evidence: value.evidence,
  };
}

function memoEntry(value: unknown): MemoEntry | undefined {
  if (
    !isRecord(value) ||
    typeof value.command !== "string" ||
    typeof value.ran !== "string" ||
    !Array.isArray(value.results)
  ) {
    return undefined;
  }
  const failure = memoFailure(value.failure);
  const results = value.results.map(memoResult);
  if (failure === undefined || results.includes(undefined)) return undefined;
  return {
    command: value.command,
    ran: value.ran,
    failure,
    results: results as MemoResult[],
  };
}

/**
 * The memo as it reads. A file that is absent, is not one, or holds an
 * entry that is not one keeps nothing of what does not read: the check then
 * runs, which is all a lost memo costs.
 */
async function readMemo(tree: Tree): Promise<Memo> {
  const memo: Memo = { version: 1, events: {} };
  let parsed: unknown;
  try {
    const text = await readFileIfExists(memoFile(tree));
    if (text === null) return memo;
    parsed = JSON.parse(text);
  } catch {
    return memo;
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.events)) {
    return memo;
  }
  for (const [event, value] of Object.entries(parsed.events)) {
    const entry = memoEntry(value);
    if (entry !== undefined) memo.events[event] = entry;
  }
  return memo;
}

/** The open tasks that wait, by event, each event's oldest wait first. */
function openWaits(tasks: readonly DerivedTask[]): Map<string, DerivedTask[]> {
  const out = new Map<string, DerivedTask[]>();
  for (const d of tasks) {
    const wait = d.snapshot.task.frontmatter.waits;
    if (!wait || !hasOpenStatus(d)) continue;
    const rows = out.get(wait.for) ?? [];
    rows.push(d);
    out.set(wait.for, rows);
  }
  const since = (d: DerivedTask) => d.snapshot.task.frontmatter.waits!.since;
  for (const rows of out.values()) {
    rows.sort((a, b) =>
      since(a) === since(b)
        ? compareIds(a.json.id, b.json.id)
        : since(a) < since(b)
          ? -1
          : 1,
    );
  }
  return out;
}

interface Ran {
  failure: CheckFailureJson | null;
  /** By task id: the evidence the command printed. */
  happened: Map<string, string>;
}

/**
 * The end of what a failed command wrote to standard error: at most
 * `STDERR_KEPT` code points, so that a cut never splits one, the ellipsis of
 * a cut counted among them.
 */
export function keptStderr(stderr: string): string {
  const text = stderr.trim();
  const points = Array.from(text);
  return points.length <= STDERR_KEPT
    ? text
    : `…${points.slice(-(STDERR_KEPT - 1)).join("")}`;
}

function failed(
  reason: CheckFailureJson["reason"],
  message: string,
  stderr: string,
  exit: number | null = null,
): Ran {
  return {
    failure: { reason, exit, message, stderr: keptStderr(stderr) },
    happened: new Map(),
  };
}

interface Finished {
  code: number | null;
  /** The signal that ended it, when one did. */
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** The command ran past its time and was stopped. */
  timedOut: boolean;
  /** It wrote more than a check may. */
  overflowed: boolean;
  /** It could not be started. */
  error: Error | null;
}

/**
 * Run one check: the command through the shell, from the project root, the
 * waiting tasks on its standard input. It gets a process group of its own
 * where the platform has them, so that a command past its time is stopped
 * with whatever it started, and it has no terminal to ask anything on. An
 * interrupt of this process does not reach that group by itself, so the
 * signals that end this process stop the command first.
 */
function runCommand(
  command: string,
  cwd: string,
  input: string,
  timeoutSeconds: number,
): Promise<Finished> {
  return new Promise((resolve) => {
    const grouped = process.platform !== "win32";
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let overflowed = false;
    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    let lingering: NodeJS.Timeout | undefined;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, {
        cwd,
        shell: true,
        detached: grouped,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      resolve({
        code: null,
        signal: null,
        stdout,
        stderr,
        timedOut,
        overflowed,
        error: err instanceof Error ? err : new Error(String(err)),
      });
      return;
    }

    const stop = (): void => {
      try {
        if (grouped && child.pid !== undefined) {
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        // Already gone.
      }
    };
    const onSignal = (signal: NodeJS.Signals): void => {
      stop();
      release();
      process.kill(process.pid, signal);
    };
    const release = (): void => {
      for (const signal of ENDING_SIGNALS) {
        process.removeListener(signal, onSignal);
      }
    };
    const finish = (
      code: number | null,
      error: Error | null,
      signal: NodeJS.Signals | null = null,
    ): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      clearTimeout(lingering);
      release();
      resolve({ code, signal, stdout, stderr, timedOut, overflowed, error });
    };
    const giveUp = (): void => {
      stop();
      grace ??= setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        finish(null, null);
      }, STOP_GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      giveUp();
    }, timeoutSeconds * 1000);
    for (const signal of ENDING_SIGNALS) process.on(signal, onSignal);

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length + chunk.length > OUTPUT_LIMIT) {
        if (!overflowed) {
          overflowed = true;
          giveUp();
        }
        return;
      }
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      // The report keeps the end of it.
      stderr = (stderr + chunk).slice(-OUTPUT_LIMIT);
    });
    child.on("error", (error) => finish(null, error));
    child.on("close", (code, signal) => finish(code, null, signal));
    // The command is over although its streams are not closed: a process it
    // left running holds them. Its answer is its own, and it is here. The
    // time limit is the command's, so it ends with the command: the wait for
    // the streams is no part of it.
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      lingering = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(code, null, signal);
      }, EXIT_GRACE_MS);
    });
    // A command that reads nothing closes its end early: not an error.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });
}

/** One check, run and read: which waiting tasks' event has happened. */
async function runCheck(
  tree: Tree,
  event: string,
  command: string,
  tasks: readonly TaskWithDerivedJson[],
  timeoutSeconds: number,
): Promise<Ran> {
  const ran = await runCommand(
    command,
    tree.project.root,
    `${JSON.stringify(tasks, null, 2)}\n`,
    timeoutSeconds,
  );
  if (ran.error !== null) {
    return failed(
      "spawn",
      `could not be started: ${ran.error.message}`,
      ran.stderr,
    );
  }
  if (ran.timedOut) {
    return failed(
      "timeout",
      `ran past its ${timeoutSeconds} second${timeoutSeconds === 1 ? "" : "s"} and was stopped`,
      ran.stderr,
    );
  }
  if (ran.overflowed) {
    return failed(
      "output",
      "wrote more than a megabyte and was stopped: a check prints one line for each task whose event has happened",
      ran.stderr,
    );
  }
  if (ran.code === null) {
    return failed("signal", `ended by ${ran.signal ?? "a signal"}`, ran.stderr);
  }
  if (ran.code !== 0) {
    return failed("exit", `exit code ${ran.code}`, ran.stderr, ran.code);
  }

  const waiting = new Set(tasks.map((task) => task.id));
  const happened = new Map<string, string>();
  for (const [index, raw] of ran.stdout.split("\n").entries()) {
    const line = raw.replace(/\r$/, "");
    if (line.trim() === "") continue;
    const tab = line.indexOf("\t");
    const id = (tab === -1 ? line : line.slice(0, tab)).trim();
    const evidence =
      tab === -1 ? "" : oneLine(line.slice(tab + 1), EVIDENCE_KEPT);
    if (!waiting.has(id)) {
      // Whatever the line holds, an error page or a stack trace, the report
      // quotes its beginning as text and no more.
      return failed(
        "output",
        `line ${index + 1} of its output names "${oneLine(id, QUOTED_KEPT)}", which is not a task that waits for ${event}`,
        ran.stderr,
      );
    }
    if (evidence === "") {
      return failed(
        "output",
        `line ${index + 1} of its output names ${id} without evidence: a result is the task id, a tab and the evidence`,
        ran.stderr,
      );
    }
    if (!happened.has(id)) happened.set(id, evidence);
  }
  return { failure: null, happened };
}

/** The events the caller named, each one the tree lists or tasks wait for. */
function namedEvents(
  tree: Tree,
  names: readonly string[],
  waited: ReadonlySet<string>,
): string[] {
  const declared = tree.config.events;
  const file = configFileOf(tree.project);
  const out: string[] = [];
  for (const name of names) {
    if (declared === null) {
      throw TaskError.usage(
        `This tree declares no events, so there is none named "${name}" to check: list the outside events under events: in ${file}.`,
        { command: "events check", file, key: "events" },
      );
    }
    if (!Object.hasOwn(declared, name) && !waited.has(name)) {
      const listed = Object.keys(declared);
      throw TaskError.usage(
        `Unknown event "${name}": ${file} lists ${listed.length === 0 ? "none" : listed.join(", ")} under events:, and no task waits for one of that name.`,
        { field: "event", value: name, events: listed, file },
      );
    }
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

function waitRow(
  d: DerivedTask,
  happened: boolean | null,
  evidence: string | null,
): CheckWaitJson {
  const wait = d.snapshot.task.frontmatter.waits!;
  return {
    id: d.json.id,
    title: d.json.title,
    situation: d.derived.situation,
    by: wait.by,
    since: wait.since,
    happened,
    evidence,
  };
}

const sinceOf = (d: DerivedTask): string =>
  d.snapshot.task.frontmatter.waits!.since;

/**
 * What tells one writing of a task's files from the next: the manifest as
 * the file is now (its size and its times: every write replaces the file,
 * and the time of its last change is the system's to set, not a writer's)
 * and the length of the log, which only grows. A wait that ended and was
 * set again has rewritten the one and added to the other, whatever its
 * `since` says: a clock set back gives a later wait the `since` of an
 * earlier one. No inode: a file system that numbers a file anew at every
 * look would keep no result at all. `null` where the files do not read.
 */
export async function writingOf(dir: string): Promise<string | null> {
  try {
    const manifest = await fs.stat(path.join(dir, TASK_FILENAME), {
      bigint: true,
    });
    const log = await fs
      .stat(path.join(dir, LOG_FILENAME), { bigint: true })
      .catch(() => null);
    return [
      manifest.size,
      manifest.mtimeNs,
      manifest.ctimeNs,
      log?.size ?? 0n,
    ].join(":");
  } catch {
    return null;
  }
}

/**
 * Keep the run of one event's check, at once: a report that is cut short
 * while a later check hangs (a harness stops a hook that runs too long)
 * has then kept what the earlier checks said, the hanging ones among them,
 * and the next one does not pay for them again. The memo is read anew, so
 * that what another run kept meanwhile stays, and what no check of this
 * tree answers for any more is dropped. Only the memo is written: no
 * transition, no log entry, no field of any task. A working copy that
 * cannot be written to keeps none, and the report stands all the same: the
 * next run costs a check, nothing else.
 */
async function keepRun(
  tree: Tree,
  event: string,
  entry: MemoEntry,
  checked: (event: string) => boolean,
): Promise<void> {
  try {
    const memo = await readMemo(tree);
    memo.events[event] = entry;
    for (const name of Object.keys(memo.events)) {
      if (!checked(name)) delete memo.events[name];
    }
    await writeFileAtomic(memoFile(tree), `${JSON.stringify(memo, null, 2)}\n`);
  } catch {
    // Nothing kept.
  }
}

/**
 * What the check of `event` says of `rows` now: the kept run when `every`
 * allows it, a new run otherwise, which the memo then keeps.
 */
async function resultsOf(
  tree: Tree,
  memo: Memo,
  event: string,
  command: string,
  rows: readonly DerivedTask[],
  options: {
    every: number | null;
    timeoutSeconds: number;
    now: Date;
    checked: (event: string) => boolean;
  },
): Promise<{
  check: CheckRunJson;
  results: Map<string, MemoResult>;
}> {
  const kept = memo.events[event];
  const written = new Map<string, string | null>();
  for (const d of rows) {
    written.set(d.json.id, await writingOf(d.snapshot.task.dir));
  }
  if (
    kept !== undefined &&
    options.every !== null &&
    kept.command === command &&
    options.now.getTime() - Date.parse(kept.ran) < options.every
  ) {
    const results = new Map(kept.results.map((result) => [result.id, result]));
    // A run that concluded stands for the waits it covered and no others:
    // one set since, or ended and set again, calls for a new run. Times
    // carry seconds, so a wait whose `since` is not earlier than the run's
    // second counts as set after it: it may be another wait of the same
    // `since`. And a clock can be set back, so the result stands only while
    // the task's files are as the run read them: a wait set again has
    // written them, at whatever time. A failed run concluded nothing and is
    // not repeated within the interval: a check that hangs or cannot reach
    // its source costs its time once.
    const ranSecond = Math.floor(Date.parse(kept.ran) / 1000);
    const covers = rows.every((d) => {
      const result = results.get(d.json.id);
      const now = written.get(d.json.id) ?? null;
      return (
        result !== undefined &&
        result.since === sinceOf(d) &&
        Math.floor(Date.parse(sinceOf(d)) / 1000) < ranSecond &&
        now !== null &&
        result.written === now
      );
    });
    if (kept.failure !== null || covers) {
      return {
        check: { ran: kept.ran, fresh: false, failure: kept.failure },
        results,
      };
    }
  }

  const ran = await runCheck(
    tree,
    event,
    command,
    rows.map((d) => d.json),
    options.timeoutSeconds,
  );
  const stamp = formatIso(options.now);
  const fresh: MemoResult[] =
    ran.failure !== null
      ? []
      : rows.map((d) => ({
          id: d.json.id,
          since: sinceOf(d),
          // As read before the command ran: a write during the run is one
          // the result does not answer for.
          written: written.get(d.json.id) ?? null,
          happened: ran.happened.has(d.json.id),
          evidence: ran.happened.get(d.json.id) ?? null,
        }));
  const entry: MemoEntry = {
    command,
    ran: stamp,
    failure: ran.failure,
    results: fresh,
  };
  memo.events[event] = entry;
  await keepRun(tree, event, entry, options.checked);
  return {
    check: { ran: stamp, fresh: true, failure: ran.failure },
    results: new Map(fresh.map((result) => [result.id, result])),
  };
}

/**
 * The report of one tree: every open wait by event, the checked events
 * asked first. Declared events come in their configured order, then, by
 * name, the events tasks still wait for although the list no longer has
 * them, which nothing can check. With events named, the report is theirs
 * alone, in the order given.
 */
export async function checkTree(
  tree: Tree,
  tasks: readonly DerivedTask[],
  options: CheckOptions = {},
): Promise<CheckJson> {
  const declared = tree.config.events;
  // A tree without the key has no waits: `waits` there is the project's own.
  const waits =
    declared === null ? new Map<string, DerivedTask[]>() : openWaits(tasks);
  const entryOf = (event: string): EventEntry | null =>
    declared !== null && Object.hasOwn(declared, event)
      ? declared[event]!
      : null;
  const run = {
    every: options.every ?? null,
    timeoutSeconds: options.timeoutSeconds ?? DEFAULT_CHECK_TIMEOUT_SECONDS,
    now: options.now ?? new Date(),
    checked: (event: string): boolean => entryOf(event)?.check != null,
  };

  const named = namedEvents(tree, options.events ?? [], new Set(waits.keys()));
  const chosen =
    named.length > 0
      ? named
      : [
          ...Object.keys(declared ?? {}),
          ...[...waits.keys()]
            .filter((event) => entryOf(event) === null)
            .sort(),
        ].filter((event) => waits.has(event));

  const memo = await readMemo(tree);
  const events: CheckEventJson[] = [];
  for (const event of chosen) {
    const entry = entryOf(event);
    const rows = waits.get(event) ?? [];
    const command = entry?.check ?? null;
    const asked =
      command === null || rows.length === 0
        ? null
        : await resultsOf(tree, memo, event, command, rows, run);
    const concluded = asked !== null && asked.check.failure === null;

    events.push({
      event,
      listed: entry !== null,
      description: entry?.description ?? null,
      rule:
        entry == null || entry.rule === null
          ? null
          : {
              path: entry.rule,
              present: await pathExists(ruleFile(tree, entry.rule)),
            },
      checked: command !== null,
      check: asked?.check ?? null,
      waiting: rows.map((d) => {
        const result = concluded ? asked.results.get(d.json.id) : undefined;
        return waitRow(d, result?.happened ?? null, result?.evidence ?? null);
      }),
    });
  }

  const all = events.flatMap((event) => event.waiting);
  const happened = all.filter((wait) => wait.happened === true).length;
  return {
    declared: declared !== null,
    events,
    happened,
    open: all.length - happened,
    failed: events.filter((event) => event.check?.failure != null).length,
    malformed: malformedOf(tree),
  };
}
