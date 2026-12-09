import { stripVTControlCharacters } from "node:util";

import pc from "picocolors";
import stringWidth from "string-width";

import type {
  BlockedPart,
  DerivedTask,
  LabelItem,
  Namer,
} from "./core/derive.js";
import { pickFields } from "./core/fields.js";
import {
  FULL_IDS,
  blockedParts,
  blockedText,
  labelItems,
  pendingText,
  labels,
  priorityLabel,
  referenceText,
  situationText,
  troubleLabel,
} from "./core/derive.js";
import { customFieldText, normalizeBody } from "./core/frontmatter.js";
import type { IdForm } from "./core/ids.js";
import { ancestorPaths, compareIds, qualifyId } from "./core/ids.js";
import type { UnavailableTree } from "./core/projects.js";
import { agoText, compactAge } from "./core/time.js";
import type {
  ActorsJson,
  BlockedByJson,
  CollectionJson,
  AwaitedEventJson,
  CheckEventJson,
  CheckFailureJson,
  CheckJson,
  DocsLocationJson,
  EventsJson,
  ExtraKeys,
  FindingJson,
  LastEntryJson,
  LogEntryJson,
  MalformedJson,
  ResolvedRef,
  SessionCheckJson,
  SessionEndJson,
  Status,
  TaskWithDerivedJson,
  ValidationJson,
} from "./core/types.js";

export interface OutputOptions {
  json: boolean;
}

/** Successful output goes to stdout; diagnostics and errors go to stderr. */
export function writeOut(text: string): void {
  process.stdout.write(`${text}\n`);
}

export function writeErr(text: string): void {
  process.stderr.write(`${text}\n`);
}

/**
 * The arguments the command line carried beyond what the command takes. A
 * person gets a warning; a JSON document carries them as `ignored`, since
 * under `--json` stderr is the error envelope's alone.
 */
let ignored: readonly string[] = [];

/** Record the arguments this invocation ignores; `run` resets them first. */
export function setIgnoredArguments(args: readonly string[]): void {
  ignored = [...args];
}

function withIgnored(document: unknown): unknown {
  if (
    ignored.length === 0 ||
    typeof document !== "object" ||
    document === null ||
    Array.isArray(document)
  ) {
    return document;
  }
  return { ...document, ignored: [...ignored] };
}

export function emitJson(value: unknown): void {
  writeOut(JSON.stringify(withIgnored(value), null, 2));
}

/** An error document under `--json`: one envelope on stderr, nothing else. */
export function emitErrorJson(envelope: object): void {
  writeErr(JSON.stringify(withIgnored(envelope), null, 2));
}

/** Whose `--fields` the emitters honour. */
interface Fielded {
  fields: readonly string[] | null;
}

/** A task object under `--json`, trimmed to `--fields` when given. */
export function emitTaskJson(context: Fielded, document: object): void {
  emitJson(
    context.fields === null ? document : pickFields(document, context.fields),
  );
}

/** A collection under `--json`: rows trimmed to `--fields`, its own keys kept. */
export function emitCollectionJson(
  context: Fielded,
  collection: CollectionJson,
): void {
  const { fields } = context;
  if (fields === null) {
    emitJson(collection);
    return;
  }
  emitJson({
    ...collection,
    tasks: collection.tasks.map((task) => pickFields(task, fields)),
  });
}

/** The width of the terminal on stdout, or `null` when stdout is not one. */
export function terminalWidth(): number | null {
  return process.stdout.isTTY ? (process.stdout.columns ?? null) : null;
}

/* ------------------------------------------------------------------------ */
/* Colour                                                                   */
/* ------------------------------------------------------------------------ */

type Colors = ReturnType<typeof pc.createColors>;

/**
 * Whether what is written to `stream` is coloured. The rule is the one
 * picocolors applies to the process (`NO_COLOR` and `--no-color` turn colour
 * off; `FORCE_COLOR`, `--color`, Windows and `CI` turn it on; otherwise a
 * terminal that is not `TERM=dumb`), asked of the stream itself: with stdout
 * on a terminal and stderr in a file, the file gets no codes.
 */
export function colorEnabled(
  stream: { isTTY?: boolean },
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
  platform: string = process.platform,
): boolean {
  if (env.NO_COLOR || argv.includes("--no-color")) return false;
  return (
    Boolean(env.FORCE_COLOR) ||
    argv.includes("--color") ||
    platform === "win32" ||
    (stream.isTTY === true && env.TERM !== "dumb") ||
    Boolean(env.CI)
  );
}

/** The colours of stdout, where every rendering goes. */
let out: Colors = pc.createColors(colorEnabled(process.stdout));
/** The colours of stderr, where warnings and errors go. */
let err: Colors = pc.createColors(colorEnabled(process.stderr));

/**
 * Decide the colours of both streams anew. `run` calls it first, so one
 * process (a test, an embedding) may run commands against different streams.
 */
export function configureColors(): void {
  out = pc.createColors(colorEnabled(process.stdout));
  err = pc.createColors(colorEnabled(process.stderr));
}

/** The marks and emphases of a line, coloured as `colors` is now. */
function marks(colors: () => Colors) {
  return {
    success: (msg: string): string => `${colors().green("✓")} ${msg}`,
    info: (msg: string): string => `${colors().cyan("•")} ${msg}`,
    warn: (msg: string): string => `${colors().yellow("!")} ${msg}`,
    error: (msg: string): string => `${colors().red("✗")} ${msg}`,
    dim: (msg: string): string => colors().dim(msg),
    bold: (msg: string): string => colors().bold(msg),
  };
}

/** For a line that `writeOut` prints. */
export const ui = marks(() => out);
/** For a line that `writeErr` prints: coloured only when stderr is. */
export const uiErr = marks(() => err);

/* ------------------------------------------------------------------------ */
/* Renderers                                                                */
/*                                                                          */
/* Human output is not contract: these return text for a command to print, */
/* and nothing parses it. Overviews speak situation and never print the    */
/* stored status; show and resume carry both.                               */
/* ------------------------------------------------------------------------ */

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

const ESC = String.fromCharCode(27);
/** Every SGR sequence, the colon-separated forms (`38:2::r:g:b`) included. */
const SGR_ALL = new RegExp(`${ESC}\\[[0-9;:]*m`, "g");

/**
 * Display width of a cell in terminal columns, colour codes excluded: a
 * wide character counts two, a combining mark none, so a title in CJK or
 * emoji is measured as the terminal lays it out.
 */
function visibleWidth(text: string): number {
  return stringWidth(stripVTControlCharacters(text.replace(SGR_ALL, "")));
}

/** Cuts fall between graphemes, never inside a surrogate pair or a sequence. */
const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** How a grid is fitted into a width: which columns give way, down to what. */
interface Fit {
  width: number;
  /**
   * The steps in which columns give way, in order, each taking what is still
   * over the width from its columns and never cutting one below its floor;
   * within a step the widest column gives way first, and of two as wide the
   * one listed later. A column may come in two steps: down to what its cells
   * say in their shortest forms, later down to a floor below which they are
   * cut.
   */
  shrink: ReadonlyArray<ReadonlyArray<{ column: number; floor: number }>>;
  /**
   * The last column is left out, its cell and the gap before it, when the
   * rows still do not fit with every column at its floor: a line is then
   * no wider than the columns before it, which run over only when they
   * alone are wider.
   */
  dropLast?: boolean;
  /**
   * A line still wider than `width` with every column at its floor is cut
   * at the edge of the window, so that no line wraps: what is at its end
   * goes first. Free lines are cut there too.
   */
  edge?: boolean;
}

/**
 * A cell that can say less before it is cut, as a list of tasks names fewer
 * of them and counts the rest. Its forms are numbered from the full one,
 * measured without being built, and built only when printed: a list of
 * thousands of tasks costs its names, not every shorter form of them.
 */
interface Forms {
  count: number;
  /** The width of form `form` in columns. */
  width(form: number): number;
  /** Form `form` as printed. */
  text(form: number): string;
  /**
   * Its shortest form says what may not be lost (a reason that waiting
   * cannot help): a column that holds it is not cut below its width, and
   * only the edge of the window can take it.
   */
  firm: boolean;
}

/** A cell of a grid: its text, or the forms it may take. */
type Cell = string | Forms;

/** The width of a cell printed whole. */
function fullWidth(cell: Cell): number {
  return typeof cell === "string" ? visibleWidth(cell) : cell.width(0);
}

/** The narrowest form of a cell: what it takes before any of it is cut. */
function shortestForm(cell: Forms): number {
  let shortest = 0;
  for (let form = 1; form < cell.count; form += 1) {
    if (cell.width(form) < cell.width(shortest)) shortest = form;
  }
  return shortest;
}

/** The least width a cell takes before any of it is cut. */
function leastWidth(cell: Cell): number {
  return typeof cell === "string"
    ? visibleWidth(cell)
    : cell.width(shortestForm(cell));
}

/**
 * A cell in `width` columns: its first form that fits, and when none does,
 * its shortest form cut with an ellipsis.
 */
function fitCell(cell: Cell, width: number): string {
  if (typeof cell === "string") return cutVisible(cell, width);
  for (let form = 0; form < cell.count; form += 1) {
    if (cell.width(form) <= width) return cell.text(form);
  }
  return cutVisible(cell.text(shortestForm(cell)), width);
}

/**
 * A cell that holds a `blocked by` of `parts` between `before` and `after`,
 * in its forms: every task named, in stored order; then fewer, the rest
 * counted, with the tasks that waiting cannot help named first and never
 * left out (`blocked by A (cancelled), B and 1 more`); then the count
 * alone, with those counted by their reason (`blocked by 3 tasks,
 * 1 cancelled`). `show` names them all.
 */
function blockedCell(
  parts: readonly BlockedPart[],
  paint: (text: string) => string = (text) => text,
  before = "",
  after = "",
): Forms {
  const untab = (text: string) => text.replace(/\t/g, " ");
  const all = parts.length;
  const full = parts.map((part) => untab(part.text));
  const reasoned = parts.flatMap((part) =>
    part.reason === null ? [] : [{ ...part, reason: part.reason }],
  );
  const short = [
    ...reasoned,
    ...parts.filter((part) => part.reason === null),
  ].map((part) => untab(part.text));
  // The width of the first k names of `short` with their separators.
  const named = [0];
  short.forEach((text, index) => {
    named.push(named[index]! + visibleWidth(text) + (index === 0 ? 0 : 2));
  });
  const byReason = new Map<string, number>();
  for (const { reason } of reasoned) {
    byReason.set(reason, (byReason.get(reason) ?? 0) + 1);
  }
  const head = "blocked by ";
  const counted = [
    `${head}${all} ${all === 1 ? "task" : "tasks"}`,
    ...[...byReason].map(([reason, count]) => `${count} ${reason}`),
  ].join(", ");
  const frame = visibleWidth(before) + visibleWidth(after);
  // Forms 1 to `shortened` name one task fewer each, down to the tasks
  // with a reason, and at least one; the form after them counts.
  const shortened = Math.max(0, all - Math.max(1, reasoned.length));
  const kept = (form: number) => all - form;
  const rest = (form: number) => ` and ${form} more`;
  const listed = (form: number) =>
    form === 0
      ? `${head}${full.join(", ")}`
      : form <= shortened
        ? `${head}${short.slice(0, kept(form)).join(", ")}${rest(form)}`
        : counted;
  return {
    count: shortened + 2,
    firm: reasoned.length > 0,
    width: (form) =>
      frame +
      (form === 0
        ? head.length + named[all]!
        : form <= shortened
          ? head.length + named[kept(form)]! + rest(form).length
          : visibleWidth(counted)),
    text: (form) => `${before}${paint(listed(form))}${after}`,
  };
}

/** The widest cell of each column, free lines left out. */
function naturalWidths(rows: ReadonlyArray<readonly Cell[] | string>) {
  const widths: number[] = [];
  for (const row of rows) {
    if (typeof row === "string") continue;
    row.forEach((cell, index) => {
      widths[index] = Math.max(widths[index] ?? 0, fullWidth(cell));
    });
  }
  return widths;
}

/** The width of a line of columns this wide, two spaces apart. */
function lineWidth(widths: readonly number[]): number {
  const gaps = 2 * Math.max(0, widths.length - 1);
  return widths.reduce((sum, width) => sum + width, 0) + gaps;
}

/**
 * Narrow the columns that may give way until the rows fit, or stop at the
 * floors; what the rows are still over the width.
 */
function fitWidths(widths: number[], fit: Fit): number {
  let excess = lineWidth(widths) - fit.width;
  for (const step of fit.shrink) {
    while (excess > 0) {
      // A column at a time, the widest one above its floor.
      let giving: number | undefined;
      for (const { column, floor } of step) {
        const width = widths[column] ?? 0;
        if (
          width > floor &&
          (giving === undefined || width >= widths[giving]!)
        ) {
          giving = column;
        }
      }
      if (giving === undefined) break;
      widths[giving] = widths[giving]! - 1;
      excess -= 1;
    }
  }
  return excess;
}

/**
 * Give back the width a column does not use. A cell that says less to fit
 * (`blocked by A and 2 more`) can come out narrower than its column; each
 * column is narrowed to its widest printed cell, and what that frees goes
 * back to the columns that gave way, the last to give way first.
 */
function settle(
  rows: ReadonlyArray<readonly Cell[] | string>,
  widths: number[],
  natural: readonly number[],
  fit: Fit,
): void {
  const used = (column: number) =>
    Math.max(
      0,
      ...rows.flatMap((row) => {
        const cell = typeof row === "string" ? undefined : row[column];
        return cell === undefined
          ? []
          : [visibleWidth(fitCell(cell, widths[column]!))];
      }),
    );
  widths.forEach((_, column) => {
    widths[column] = used(column);
  });
  let slack = fit.width - lineWidth(widths);
  for (const { column } of [...fit.shrink].reverse().flat()) {
    if (slack <= 0) return;
    const before = widths[column] ?? 0;
    const room = (natural[column] ?? 0) - before;
    if (room <= 0) continue;
    widths[column] = before + Math.min(slack, room);
    const taken = used(column);
    slack -= taken - before;
    widths[column] = taken;
  }
}

/** Splits text into visible runs and the colour codes between them. */
const ANSI_SPLIT = new RegExp(`(${ESC}\\[[0-9;:]*m)`);

/**
 * `text` cut to `width` visible characters with an ellipsis, colour codes
 * kept: the ones before the cut stay in place and the ones after it (the
 * closers) follow the ellipsis, so a coloured cell closes as it did.
 */
function cutVisible(text: string, width: number): string {
  if (visibleWidth(text) <= width) return text;
  const keep = Math.max(0, width - 1);
  let kept = "";
  let closers = "";
  let seen = 0;
  for (const token of text.split(ANSI_SPLIT)) {
    if (token.startsWith(`${ESC}[`)) {
      if (seen < keep) kept += token;
      else closers += token;
    } else if (seen < keep) {
      for (const { segment } of GRAPHEMES.segment(token)) {
        const width = stringWidth(segment);
        // A wide character that does not fit the last cell stays out; the
        // cell ends a column early rather than a column late.
        if (seen + width > keep) {
          seen = keep;
          break;
        }
        kept += segment;
        seen += width;
      }
    }
  }
  return `${kept}…${closers}`;
}

/**
 * Rows aligned into columns two spaces apart. A plain string is a free line,
 * printed as it is without widening any column, so a long note under one
 * row cannot push every other row apart the way a table cell would. With a
 * `fit`, the columns it names give way until the rows fit its width, their
 * cells cut with an ellipsis; without one nothing is cut.
 */
function aligned(
  input: ReadonlyArray<readonly Cell[] | string>,
  fit?: Fit,
): string {
  // A tab in a cell would reach the next tab stop of the terminal, past any
  // width this arithmetic knows; it shows as one space.
  const untab = (text: string) => text.replace(/\t/g, " ");
  // A free line is printed as it is, unless lines are cut at the edge of
  // the window: then it is measured as the cells are.
  const free = (line: string) => (fit?.edge === true ? untab(line) : line);
  const rows = input.map((row) =>
    typeof row === "string"
      ? free(row)
      : // The forms of a cell are built without tabs.
        row.map(
          (cell): Cell => (typeof cell === "string" ? untab(cell) : cell),
        ),
  );
  const natural = naturalWidths(rows);
  const widths = [...natural];
  let excess = 0;
  if (fit !== undefined) {
    excess = fitWidths(widths, fit);
    settle(rows, widths, natural, fit);
  }
  // Not even its floor fits: the last column is left out of every row.
  const kept =
    fit?.dropLast === true && excess > 0 ? widths.length - 1 : widths.length;
  const lines = rows.map((row) => {
    if (typeof row === "string") return row.trimEnd();
    return row
      .slice(0, kept)
      .map((cell, index, cells) => {
        const shown = fitCell(cell, widths[index]!);
        return index === cells.length - 1
          ? shown
          : shown + " ".repeat(widths[index]! - visibleWidth(shown) + 2);
      })
      .join("")
      .trimEnd();
  });
  return (
    fit?.edge === true
      ? lines.map((line) => cutVisible(line, fit.width))
      : lines
  ).join("\n");
}

function indentLines(text: string, indent: string): string[] {
  return text.split("\n").map((line) => `${indent}${line}`.trimEnd());
}

/**
 * What a row asks of its reader. `mine` waits on the caller, who is the one
 * to move it; `act` is what someone can do next; `busy` is in someone's
 * hands; `stuck` cannot move; `over` is finished; `faint` is off the plan
 * or was given up; `plain` is someone else's to move.
 */
type Tone = "mine" | "act" | "busy" | "stuck" | "over" | "faint" | "plain";

function toneOf(d: DerivedTask, actor: string | null | undefined): Tone {
  const { derived } = d;
  switch (derived.situation) {
    case "pending":
      // A step expected of the caller is on them, whoever may write.
      return actor != null && d.snapshot.task.frontmatter.waits?.by === actor
        ? "mine"
        : "plain";
    case "waiting":
      return actor != null && derived.waiting_for === actor ? "mine" : "plain";
    case "assigned":
      return actor != null && d.snapshot.task.frontmatter.assignee === actor
        ? "mine"
        : "plain";
    case "ready":
    case "closable":
      return "act";
    case "working":
      return "busy";
    case "blocked":
      return "stuck";
    case "done":
      return "over";
    case "cancelled":
    case "backlog":
    case "parked":
      return "faint";
    default:
      return "plain";
  }
}

/**
 * A situation as an overview prints it: its words, in the colour of what
 * the row asks of its reader. What waits on the caller is bold and keeps
 * the colour of the text, since weight reads the same in every palette.
 * `blocked` is bright red, not red, which a dark background leaves too dim
 * to read. What is someone else's to move stays plain.
 */
function situationCell(
  d: DerivedTask,
  actor: string | null | undefined,
  name: Namer = FULL_IDS,
): string {
  return paintSituation(d, actor)(situationText(d, name));
}

/** The colour of a row's situation, as `situationCell` gives it. */
function paintSituation(
  d: DerivedTask,
  actor: string | null | undefined,
): (text: string) => string {
  switch (toneOf(d, actor)) {
    case "mine":
      return out.bold;
    case "act":
      return out.cyan;
    case "busy":
      return out.yellow;
    case "stuck":
      return out.redBright;
    case "over":
      return out.green;
    case "faint":
      return out.dim;
    default:
      return (text) => text;
  }
}

/**
 * The situation of an overview's row fitted to a terminal: a blocked task's
 * may name fewer of the tasks that block it.
 */
function situationFormsCell(
  d: DerivedTask,
  actor: string | null | undefined,
  name: Namer,
): Cell {
  return d.derived.situation === "blocked"
    ? blockedCell(blockedParts(d, name), paintSituation(d, actor))
    : situationCell(d, actor, name);
}

/** The labels of a row, the one that reports trouble marked as a warning is. */
function labelCells(
  d: DerivedTask,
  now: Date = new Date(),
  name: Namer = FULL_IDS,
): string[] {
  const trouble = troubleLabel(d, now);
  return labels(d, now, name).map((label) =>
    label === trouble ? `${out.yellow("!")} ${label}` : label,
  );
}

/**
 * The labels of an overview's row fitted to a terminal: a `blocked by`
 * among them may name fewer of the tasks, the other labels kept whole.
 */
function labelsCell(d: DerivedTask, now: Date, name: Namer): Cell {
  const trouble = troubleLabel(d, now);
  const mark = (label: string) =>
    label === trouble ? `${out.yellow("!")} ${label}` : label;
  const items = labelItems(d, now, name);
  const words = (from: readonly LabelItem[]) =>
    from.map((item) =>
      typeof item === "string" ? mark(item) : blockedText(item.blocked),
    );
  const at = items.findIndex((item) => typeof item !== "string");
  const list = items[at];
  if (list === undefined || typeof list === "string") {
    return words(items).join(" · ");
  }
  const before = words(items.slice(0, at));
  const after = words(items.slice(at + 1));
  return blockedCell(
    list.blocked,
    undefined,
    before.length === 0 ? "" : `${before.join(" · ")} · `,
    after.length === 0 ? "" : ` · ${after.join(" · ")}`,
  );
}

/** The situation followed by its secondary labels, as one line reads. */
function situationLine(
  d: DerivedTask,
  actor: string | null | undefined,
  name: Namer = FULL_IDS,
): string {
  return [
    situationCell(d, actor, name),
    ...labelCells(d, new Date(), name),
  ].join(" · ");
}

/**
 * Other tasks by the shortest names the command line accepts for them, as
 * `names` holds them; a task it does not know keeps its id in full.
 */
function namerFrom(names: ReadonlyMap<string, string> | undefined): Namer {
  return names === undefined ? FULL_IDS : (id) => names.get(id) ?? id;
}

/** Qualified in aggregated output, so ids of two trees cannot collide. */
function shownId(d: DerivedTask, qualified: boolean | undefined): string {
  return qualified ? d.json.id : d.snapshot.task.id;
}

/** The heading of a log entry, in the grammar `log.md` uses. */
/**
 * The heading of a listed entry: when and who. The session token stays in
 * the file and in the JSON; a person reading a listing never needs it.
 */
function entryHeading(entry: LastEntryJson): string {
  const via = entry.via === null ? "" : ` via ${entry.via}`;
  return `${entry.time} ${entry.actor}${via}`;
}

function blockedDetail(blocked: BlockedByJson): string {
  return blocked.status === null
    ? blocked.reason
    : `${blocked.reason} (${blocked.status})`;
}

export interface OverviewOptions {
  /** Aggregated output: ids of listed projects carry their alias. */
  project?: boolean;
  /** Printed instead of an empty table. */
  empty?: string;
  /** The instant the ages count from (default: the clock). */
  now?: Date;
  /** Add the CREATED column before UPDATED. */
  created?: boolean;
  /** `tree`: the order of siblings (default: by id). */
  order?: (a: DerivedTask, b: DerivedTask) => number;
  /** The width to fit, a terminal's; `null` or absent cuts nothing. */
  width?: number | null;
  /** Who is looking: the rows that wait on this actor are emphasised. */
  actor?: string | null;
  /** `--ids`: how a flat overview names a task (default: the id in full). */
  ids?: IdForm;
  /**
   * For each live task of the trees an overview reads, the shortest name the
   * command line accepts for it. The tasks a row mentions (a holder, the
   * blocking tasks, a join) are named so; under `--ids short` the rows' own
   * tasks too; and it names that option under a table of full ids that the
   * terminal cannot hold.
   */
  shortNames?: () => ReadonlyMap<string, string>;
}

/**
 * The most an overview compresses a row. The situation is words that lose
 * their meaning when cut, so only a long free text there (the event of a
 * wait) is, and not below 40; a title still says what the task is at 24;
 * the labels keep a `blocked by 2 tasks` at 20. A narrower window cuts the
 * row at its edge.
 */
const SITUATION_FLOOR = 40;
const TITLE_FLOOR = 24;
const LABELS_FLOOR = 20;

/**
 * How an overview fits a terminal, or nothing outside one. What says least
 * gives way first. The tasks a situation or a label lists are named fewer
 * and counted (`blocked by A and 2 more`, then `blocked by 3 tasks`; `show`
 * names them all). Then the situation, the title and the labels give way
 * together, the widest first, down to their floors, so that no one long
 * cell costs every row its title. Ids, ages and priorities never give way.
 * A row still wider than the window is cut at its edge, so no line of an
 * overview wraps.
 */
function fitFor(
  head: readonly string[],
  body: ReadonlyArray<readonly Cell[] | string>,
  options: OverviewOptions,
): Fit | undefined {
  if (options.width === undefined || options.width === null) return undefined;
  /** The step of `name` down to `floor`, none where the column is absent. */
  const step = (name: string, floor: (column: number) => number) => {
    const column = head.indexOf(name);
    return column === -1 ? [] : [{ column, floor: floor(column) }];
  };
  /** The widest cell of a column in its shortest form, among `cells`. */
  const shortest = (column: number, cells: (cell: Cell) => boolean) =>
    Math.max(
      0,
      ...body.flatMap((row) => {
        const cell = typeof row === "string" ? undefined : row[column];
        return cell === undefined || !cells(cell) ? [] : [leastWidth(cell)];
      }),
    );
  /** The width of a column with every cell in its shortest form. */
  const least = (column: number) =>
    Math.max(
      visibleWidth(head[column] ?? ""),
      shortest(column, () => true),
    );
  /** A floor, raised to keep whole what a firm cell may not lose. */
  const kept = (floor: number) => (column: number) =>
    Math.max(
      floor,
      shortest(column, (cell) => typeof cell !== "string" && cell.firm),
    );
  return {
    width: options.width,
    shrink: [
      [...step("SITUATION", least), ...step("LABELS", least)],
      // Of two as wide the labels give way first and the title last, and a
      // width that shorter forms free goes back to the title first.
      [
        ...step("TITLE", () => TITLE_FLOOR),
        ...step("SITUATION", kept(SITUATION_FLOOR)),
        ...step("LABELS", kept(LABELS_FLOOR)),
      ],
    ],
    edge: true,
  };
}

/** The heading row of an overview, in bold. */
function headingRow(head: readonly string[]): string[] {
  return head.map((name) => out.bold(name));
}

/** The time columns: UPDATED always, CREATED before it on request. */
function timeHeads(options: OverviewOptions): string[] {
  return options.created ? ["CREATED", "UPDATED"] : ["UPDATED"];
}

/** The ages of a row's time columns, as `timeHeads` orders them. */
function timeCells(d: DerivedTask, options: OverviewOptions): string[] {
  const { created, updated } = d.snapshot.task.frontmatter;
  const now = options.now ?? new Date();
  const age = (timestamp: string) => out.dim(compactAge(timestamp, now));
  return options.created ? [age(created), age(updated)] : [age(updated)];
}

/**
 * The PRIORITY column: the effective level when it is not `normal`, the
 * same whether the task's own or an ancestor's, since that is the level the
 * task is worked at (`show` gives both). `urgent` and `high` are bold: they
 * are what the column is read for.
 */
function priorityCell(d: DerivedTask): string {
  const level = d.derived.effective_priority;
  if (level === "normal") return "";
  return level === "urgent" || level === "high" ? out.bold(level) : level;
}

/** The columns of one overview: its headings, and a task's cells beneath them. */
interface Columns {
  head: string[];
  /** The cells after the task's name: from SITUATION to TITLE. */
  cells(d: DerivedTask): Cell[];
}

/**
 * The columns an overview of `rows` prints, `first` naming the task. PRIORITY
 * and LABELS are there only when some row has something to say in them: a
 * column that is empty in every row tells nothing, and its width is the
 * title's to use. A level other than `normal` and every label are still
 * always shown, since the row that has one brings its column back.
 */
function overviewColumns(
  rows: readonly DerivedTask[],
  options: OverviewOptions,
  first: string,
): Columns {
  const now = options.now ?? new Date();
  const name = namerFrom(options.shortNames?.());
  const fitting = options.width !== undefined && options.width !== null;
  const priority = rows.some((d) => priorityLabel(d) !== null);
  const labelled = rows.some((d) => labels(d, now).length > 0);
  return {
    head: [
      first,
      "SITUATION",
      ...timeHeads(options),
      ...(priority ? ["PRIORITY"] : []),
      ...(labelled ? ["LABELS"] : []),
      "TITLE",
    ],
    // Piped, nothing is cut, and the cells are their whole text.
    cells: (d) => [
      fitting
        ? situationFormsCell(d, options.actor, name)
        : situationCell(d, options.actor, name),
      ...timeCells(d, options),
      ...(priority ? [priorityCell(d)] : []),
      ...(labelled
        ? [
            fitting
              ? labelsCell(d, now, name)
              : labelCells(d, now, name).join(" · "),
          ]
        : []),
      d.snapshot.task.title,
    ],
  };
}

/**
 * The rows of a flat overview, each task named as `--ids` asks: by its id in
 * full under ID, or by the shortest name the command line accepts for it
 * under TASK, so the heading ID always stands over whole ids.
 */
function overviewTable(
  rows: readonly DerivedTask[],
  options: OverviewOptions,
  form: IdForm,
): { head: string[]; body: Cell[][] } {
  const short = form === "short" ? options.shortNames?.() : undefined;
  const columns = overviewColumns(
    rows,
    options,
    short === undefined ? "ID" : "TASK",
  );
  return {
    head: columns.head,
    body: rows.map((d) => {
      const id = shownId(d, options.project);
      return [short?.get(id) ?? id, ...columns.cells(d)];
    }),
  };
}

/** The overview of `ready`, `list` and `mine`: one row per task, by situation. */
export function renderOverview(
  rows: DerivedTask[],
  options: OverviewOptions = {},
): string {
  if (rows.length === 0) return ui.dim(options.empty ?? "No tasks.");
  const { head, body } = overviewTable(rows, options, options.ids ?? "full");
  return aligned([headingRow(head), ...body], fitFor(head, body, options));
}

/**
 * The least width a table takes in a terminal before its rows are cut at
 * the edge: every column at its widest, the ones that give way at their
 * floors.
 */
function fittedWidth(
  head: readonly string[],
  body: ReadonlyArray<readonly Cell[]>,
  options: OverviewOptions,
): number {
  const rows = [headingRow(head), ...body];
  const fit = fitFor(head, body, options);
  const widths = naturalWidths(rows);
  if (fit !== undefined) fitWidths(widths, { ...fit, width: 0 });
  return lineWidth(widths);
}

/**
 * What to say under an overview of full ids that the terminal cannot hold
 * without cutting its rows at the edge: the option that names each task by
 * its shortest name, when that would make the table narrower. The table
 * itself never changes with the width of the terminal; `null` when there is
 * nothing to say, and always outside a terminal.
 */
export function idsHint(
  rows: readonly DerivedTask[],
  options: OverviewOptions,
): string | null {
  const { width } = options;
  if (width === undefined || width === null || rows.length === 0) return null;
  if (options.shortNames === undefined) return null;
  const full = overviewTable(rows, options, "full");
  const needed = fittedWidth(full.head, full.body, options);
  if (needed <= width) return null;
  const short = overviewTable(rows, options, "short");
  if (fittedWidth(short.head, short.body, options) >= needed) return null;
  return ui.dim(
    "wider than this terminal; --ids short prints the shortest name of each task",
  );
}

interface TreeNode {
  d: DerivedTask;
  /** The path below the nearest shown ancestor, or the id at the top. */
  name: string;
  children: TreeNode[];
}

/** The `↳ after` lines of a task: its finish-gate joins, tagged when foreign. */
function finishesAfterLines(
  d: DerivedTask,
  indent: string,
  name: Namer,
): string[] {
  const resolved = new Map(d.snapshot.finish.refs.map((ref) => [ref.ref, ref]));
  return d.snapshot.task.frontmatter.finishes_after.map((raw) => {
    const ref = resolved.get(raw) ?? null;
    const shown = referenceText(ref, raw, d.snapshot.project, name);
    const state =
      ref === null
        ? ""
        : ref.satisfied
          ? ` (${ref.status?.toLowerCase() ?? "resolved"})`
          : ` (${ref.reason ?? "missing"})`;
    return `${indent}${out.dim("↳")} after ${shown}${state}`;
  });
}

/**
 * `tree`: the rows nested by containment, in display order. A task nests
 * under its nearest ancestor that is itself among the rows and is named by
 * the path below it, so a filtered or scoped tree still reads correctly;
 * the local tree comes first, then projects as the rows first name them,
 * siblings by `order` (ids by default) at every level.
 */
function nestRows(rows: DerivedTask[], options: OverviewOptions): TreeNode[] {
  const shown = new Map(rows.map((d) => [d.json.id, d]));
  const nodes = new Map<string, TreeNode>();
  const roots: TreeNode[] = [];
  const firstSeen = new Map<string | null, number>();
  for (const d of rows) {
    if (!firstSeen.has(d.snapshot.project)) {
      firstSeen.set(d.snapshot.project, firstSeen.size);
    }
    nodes.set(d.json.id, {
      d,
      name: shownId(d, options.project),
      children: [],
    });
  }
  for (const d of rows) {
    const node = nodes.get(d.json.id)!;
    const { project, task } = d.snapshot;
    const above = ancestorPaths(task.id).find((path) =>
      shown.has(qualifyId(project, path)),
    );
    if (above === undefined) {
      roots.push(node);
    } else {
      node.name = task.id.slice(above.length + 1);
      nodes.get(qualifyId(project, above))!.children.push(node);
    }
  }

  // The local tree first, then projects as the rows first name them.
  const projectRank = (node: TreeNode) =>
    node.d.snapshot.project === null
      ? -1
      : firstSeen.get(node.d.snapshot.project)!;
  const order =
    options.order ??
    ((a: DerivedTask, b: DerivedTask) =>
      compareIds(a.snapshot.task.id, b.snapshot.task.id));
  const bySiblings = (a: TreeNode, b: TreeNode) => order(a.d, b.d);
  roots.sort((a, b) => projectRank(a) - projectRank(b) || bySiblings(a, b));
  const sortBeneath = (node: TreeNode) => {
    node.children.sort(bySiblings);
    node.children.forEach(sortBeneath);
  };
  roots.forEach(sortBeneath);
  return roots;
}

/**
 * The rows in the order `renderTree` lists them: depth first, siblings as
 * `order` has them. `tree --json` emits this sequence, so the flat list and
 * the nesting agree under `--sort`.
 */
export function treeSequence(
  rows: DerivedTask[],
  options: OverviewOptions = {},
): DerivedTask[] {
  const out: DerivedTask[] = [];
  const walk = (list: TreeNode[]) => {
    for (const node of list) {
      out.push(node.d);
      walk(node.children);
    }
  };
  walk(nestRows(rows, options));
  return out;
}

/**
 * A line of the human tree: a task, named below the line above it, or the
 * group directory or project alias that two or more siblings share, named
 * once above them. The JSON knows no such line; `treeSequence` walks the
 * nesting itself.
 */
interface TreeLine {
  name: string;
  task: TreeNode | null;
  children: TreeLine[];
}

interface Folding {
  node: TreeNode;
  /** The segments of the name still to show: the alias with its colon first. */
  segments: string[];
}

/** The project alias with its colon, then the path, segment by segment. */
function nameSegments(name: string): string[] {
  const colon = name.indexOf(":");
  if (colon === -1) return name.split("/");
  return [name.slice(0, colon + 1), ...name.slice(colon + 1).split("/")];
}

function joinSegments(segments: string[]): string {
  const [first = "", ...rest] = segments;
  return first.endsWith(":") ? `${first}${rest.join("/")}` : segments.join("/");
}

function foldingOf(node: TreeNode): Folding {
  return { node, segments: nameSegments(node.name) };
}

type Slot =
  | { kind: "one"; entry: Folding }
  | { kind: "shared"; key: string; members: Folding[] };

/**
 * Siblings that share a leading group directory or project alias gather
 * under one line naming it, as `index.md` lists a group, when two or more
 * of them are shown; the line takes the place of the first of them, so a
 * sort still reads top-down, and it swallows the next segment while every
 * member shares that too (`ops/db/`, `api:webhooks/`). A prefix one sibling
 * shows alone stays on its line, as a file browser compacts a folder with
 * a single entry.
 */
function foldSiblings(entries: Folding[]): TreeLine[] {
  const slots: Slot[] = [];
  const shared = new Map<string, Folding[]>();
  for (const entry of entries) {
    const key = entry.segments.length > 1 ? entry.segments[0]! : null;
    const members = key === null ? undefined : shared.get(key);
    if (key === null) {
      slots.push({ kind: "one", entry });
    } else if (members === undefined) {
      const list = [entry];
      shared.set(key, list);
      slots.push({ kind: "shared", key, members: list });
    } else {
      members.push(entry);
    }
  }
  return slots.map((slot) =>
    slot.kind === "one"
      ? taskLine(slot.entry)
      : slot.members.length === 1
        ? taskLine(slot.members[0]!)
        : headingLine(slot.key, slot.members),
  );
}

function taskLine(entry: Folding): TreeLine {
  return {
    name: joinSegments(entry.segments),
    task: entry.node,
    children: foldSiblings(entry.node.children.map(foldingOf)),
  };
}

function headingLine(key: string, members: Folding[]): TreeLine {
  const heading = [key];
  let rest = members.map((m) => ({ ...m, segments: m.segments.slice(1) }));
  while (
    rest.every((m) => m.segments.length > 1) &&
    new Set(rest.map((m) => m.segments[0])).size === 1
  ) {
    heading.push(rest[0]!.segments[0]!);
    rest = rest.map((m) => ({ ...m, segments: m.segments.slice(1) }));
  }
  return {
    name: heading.map((s) => (s.endsWith(":") ? s : `${s}/`)).join(""),
    task: null,
    children: foldSiblings(rest),
  };
}

export function renderTree(
  rows: DerivedTask[],
  options: OverviewOptions = {},
): string {
  if (rows.length === 0) return ui.dim(options.empty ?? "No tasks.");
  const roots = nestRows(rows, options);
  const columns = overviewColumns(rows, options, "TASK");
  const name = namerFrom(options.shortNames?.());
  const lines: Array<Cell[] | string> = [headingRow(columns.head)];
  const walk = (list: TreeLine[], depth: number) => {
    const indent = "  ".repeat(depth);
    for (const line of list) {
      if (line.task === null) {
        // A group or project line: the name alone, dimmed, nothing beside it.
        lines.push([`${indent}${out.dim(line.name)}`]);
      } else {
        const { d } = line.task;
        lines.push([`${indent}${line.name}`, ...columns.cells(d)]);
        lines.push(...finishesAfterLines(d, `${indent}  `, name));
      }
      walk(line.children, depth + 1);
    }
  };
  walk(foldSiblings(roots.map(foldingOf)), 0);
  return aligned(lines, fitFor(columns.head, lines.slice(1), options));
}

/**
 * A task's last log entry as `resume` prints it: what happened, then who and
 * how long ago, dimmed; the entry's further lines follow as written. The
 * heading's timestamp and session token stay in the JSON and in `log`.
 */
function entryLines(
  entry: LastEntryJson,
  now: Date,
  indent = "    ",
): string[] {
  const [first = "", ...rest] = entry.text.split("\n");
  const who =
    entry.via === null ? entry.actor : `${entry.actor} via ${entry.via}`;
  const stamp = out.dim(`(${who}, ${compactAge(entry.time, now)})`);
  return [
    `${indent}${first === "" ? stamp : `${first}  ${stamp}`}`,
    ...(rest.length === 0 ? [] : indentLines(rest.join("\n"), indent)),
  ];
}

/**
 * An entry in one line for a card: who made it (and on whose behalf), how
 * long ago, then its first line, which names what happened. The text comes
 * last, so a long one is what a narrow terminal cuts.
 */
function lastEntryField(entry: LastEntryJson, now: Date): string {
  const who =
    entry.via === null ? entry.actor : `${entry.actor} via ${entry.via}`;
  const first = entry.text.split("\n")[0] ?? "";
  return [who, agoText(entry.time, now), ...(first === "" ? [] : [first])].join(
    " · ",
  );
}

/** What the screen of a bare `tasks` says. */
export interface StatusView {
  /** The name of the directory that holds `.tasks/`. */
  project: string;
  actor: string;
  /** The operator behind an `--as`, or `null`. */
  via: string | null;
  /** The scope `ready` and `list` keep to, or `null`. */
  scope: string | null;
  /** The rows each command would show the caller. */
  counts: { mine: number; working: number; ready: number; backlog: number };
  /** What the project's setup of this CLI needs from a person; often none. */
  notices?: readonly string[];
  /**
   * The manifests the counts could not read, as `mine` names them: a task
   * among them may count, so the numbers are not the whole answer.
   */
  malformed?: readonly MalformedJson[];
}

/**
 * One warning for each manifest that could not be read, as every overview
 * names them under its rows.
 */
export function renderMalformed(malformed: readonly MalformedJson[]): string[] {
  return malformed.map((entry) =>
    ui.warn(`malformed ${entry.path}: ${entry.message}`),
  );
}

/**
 * `tasks` alone, inside a tree: where the caller stands in four numbers,
 * then the four commands to go on with.
 */
export function renderStatus(view: StatusView): string {
  const who = view.via === null ? view.actor : `${view.actor} via ${view.via}`;
  const head = [
    ".tasks",
    view.project,
    `you are ${who}`,
    ...(view.scope === null ? [] : [`scope ${view.scope}`]),
  ];
  const counts: Array<[string, number]> = [
    ["on you", view.counts.mine],
    ["in work", view.counts.working],
    ["ready to take", view.counts.ready],
    ["backlog", view.counts.backlog],
  ];
  const hint = (command: string, what: string, last = false) => [
    out.bold(command),
    // Room between the two pairs of a line.
    last ? out.dim(what) : `${out.dim(what)}  `,
  ];
  return [
    head.join(" · "),
    counts
      .map(([label, count]) => `${label} ${out.bold(String(count))}`)
      .join(" · "),
    // Under the counts they qualify: a manifest that could not be read.
    ...renderMalformed(view.malformed ?? []),
    "",
    aligned([
      [
        ...hint("tasks mine", "what is on you"),
        ...hint("tasks tree", "the whole tree", true),
      ],
      [
        ...hint("tasks ready", "what is free to take"),
        ...hint("tasks --help", "every command", true),
      ],
    ]),
    // Last, and only when there is one: hooks or a skill behind this CLI.
    ...(view.notices === undefined || view.notices.length === 0
      ? []
      : ["", ...view.notices.map((notice) => `${out.yellow("!")} ${notice}`)]),
  ].join("\n");
}

/**
 * The roster with its counts: listed actors first, in their order, then
 * the names open tasks carry that the roster lacks, which read as something
 * to fix. The caller is marked, and the footer says whether any name is
 * constrained at all.
 */
export function renderActors(result: ActorsJson): string {
  const lines: Array<string[] | string> = [
    ["ACTOR", "TYPE", "DESCRIPTION", "OPEN"].map((head) => out.bold(head)),
  ];
  for (const row of result.actors) {
    const name =
      row.actor === result.actor
        ? `${row.actor} ${out.dim("(you)")}`
        : row.actor;
    const description = row.listed
      ? (row.description ?? "")
      : `${out.yellow("!")} not listed in this tree's config.yml`;
    const open = [
      ...(row.claimed > 0 ? [`${row.claimed} claimed`] : []),
      ...(row.assigned > 0 ? [`${row.assigned} assigned`] : []),
    ];
    lines.push([
      name,
      row.owner === true ? `${row.type} · owner` : row.type,
      description,
      open.length === 0 ? out.dim("—") : open.join(" · "),
    ]);
  }
  const listed = result.actors.filter((row) => row.listed).length;
  const parts = [
    listed === 0
      ? "config.yml lists no actors: any name may be assigned"
      : plural(listed, "listed actor"),
  ];
  const owners = result.actors.filter((row) => row.owner === true);
  if (owners.length > 0) {
    parts.push(
      `${owners.length === 1 ? "owner" : "owners"} ${owners.map((row) => row.actor).join(", ")}: may write to any task no live claim protects`,
    );
  }
  if (result.projects.length > 0) {
    parts.push(`projects ${result.projects.join(", ")}`);
  }
  lines.push("", out.dim(parts.join(" · ")));
  // A task whose manifest could not be read may count for any of them.
  return [aligned(lines), ...renderMalformed(result.malformed ?? [])].join(
    "\n",
  );
}

/**
 * The one line a report of the waits adds when task manifests could not be
 * read: a task among them may wait, so the report is not the whole answer.
 */
function unreadWaits(malformed: readonly MalformedJson[]): string[] {
  if (malformed.length === 0) return [];
  return [
    ui.warn(
      `${plural(malformed.length, "task manifest")} could not be read, so whether ${malformed.length === 1 ? "it waits" : "they wait"} is unknown: tasks validate names ${malformed.length === 1 ? "it" : "them"}`,
    ),
  ];
}

/**
 * The events of a tree with what waits for each: the event and what the
 * tree says of it, its rule in plain words, then the open tasks whose wait
 * names it, oldest first, with the actor the wait names and its age. An
 * event a task still waits for although the list no longer has it is
 * flagged as an unlisted actor is.
 */
export function renderEvents(
  result: EventsJson,
  now: Date = new Date(),
): string {
  if (result.events.length === 0) {
    return [
      ui.dim(
        result.declared
          ? "config.yml lists no events under events:, and no task waits for one."
          : "This tree declares no events, so no task of it waits for one. List the outside events under events: in config.yml to let a task wait.",
      ),
      ...unreadWaits(result.malformed),
    ].join("\n");
  }
  const lines: Array<string[] | string> = [];
  result.events.forEach((row, index) => {
    if (index > 0) lines.push("");
    const notes = [
      ...(row.checked ? ["checked by the project"] : []),
      ...(row.rule === null
        ? []
        : [
            `rule: ${row.rule.path}${row.rule.present ? "" : " (absent here)"}`,
          ]),
    ];
    lines.push(
      row.listed
        ? `${out.bold(row.event)}${notes.length > 0 ? `  ${out.dim(notes.join(" · "))}` : ""}`
        : `${out.bold(row.event)}  ${out.yellow("!")} not listed in this tree's config.yml`,
    );
    if (row.description !== null) lines.push(`  ${row.description}`);
    if (row.waiting.length === 0) {
      lines.push(`  ${out.dim("no task waits for it")}`);
    }
    for (const wait of row.waiting) {
      lines.push([
        `  ${wait.id}`,
        wait.by ?? out.dim("—"),
        out.dim(compactAge(wait.since, now)),
        // The wait is a label where another situation comes first.
        wait.situation === "pending" ? "" : out.dim(wait.situation),
        wait.title,
      ]);
    }
  });
  const waiting = result.events.reduce(
    (sum, row) => sum + row.waiting.length,
    0,
  );
  lines.push(
    "",
    out.dim(
      `${plural(result.events.length, "event")} · ${waiting === 0 ? "no task waits" : `${plural(waiting, "task")} waiting`}`,
    ),
    ...unreadWaits(result.malformed),
  );
  return aligned(lines);
}

/**
 * A line a project's command wrote, as a terminal may print it: colour
 * codes and control characters left out, so that what a check prints cannot
 * move the cursor or repaint the screen.
 */
function printable(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\p{Cc}/gu, " ")
    .trimEnd();
}

/** The lines of a failed check's standard error, without the empty ones. */
function stderrLines(failure: CheckFailureJson): string[] {
  return failure.stderr
    .split("\n")
    .map(printable)
    .filter((line) => line.trim() !== "");
}

/** What the report of `events check` says of an event beside its name. */
function checkNotes(row: CheckEventJson, now: Date): string {
  if (!row.listed) {
    return `${out.yellow("!")} not listed in this tree's config.yml, so nothing checks it`;
  }
  const rule =
    row.rule === null
      ? []
      : [`rule: ${row.rule.path}${row.rule.present ? "" : " (absent here)"}`];
  if (!row.checked) {
    return out.dim(["no check: the waits as recorded", ...rule].join(" · "));
  }
  if (row.check === null) return out.dim(["not run", ...rule].join(" · "));
  const when = agoText(row.check.ran, now);
  // A kept run is said to be one: `--every` spared the command.
  const kept = row.check.fresh ? "" : ", not run again";
  if (row.check.failure !== null) {
    return `${out.yellow("!")} check failed ${when}${kept}: ${printable(row.check.failure.message)}`;
  }
  return out.dim([`checked ${when}${kept}`, ...rule].join(" · "));
}

/**
 * The report of `events check`: every open wait by event, as `events` lists them,
 * with what the project's check said. Each row begins with the verdict, what
 * the command is run for: a task whose event has happened says so, with the
 * evidence on a line of its own, where it is never cut; the others are
 * waiting, which for an event without a check, or with one that failed, is
 * all that is known.
 */
export function renderCheck(
  result: CheckJson,
  now: Date = new Date(),
  projects: Readonly<Record<string, string>> = {},
): string {
  // The report is this tree's alone, while the overviews beside it span the
  // projects it lists: a person who saw a waiting task of one there is told
  // where its events are checked, since nothing here ran that tree's commands.
  const paths = Object.values(projects);
  const elsewhere =
    paths.length === 0
      ? null
      : ui.dim(
          `This tree alone: a project it lists checks its own events (${paths.map((dir) => `tasks -C ${dir} events check`).join(", ")}).`,
        );
  if (result.events.length === 0) {
    const nothing = ui.dim(
      result.declared
        ? "No task waits for an outside event: nothing to check."
        : "This tree declares no events, so no task of it waits for one: nothing to check.",
    );
    return [
      nothing,
      ...unreadWaits(result.malformed),
      ...(elsewhere === null ? [] : [elsewhere]),
    ].join("\n");
  }
  const lines: Array<string[] | string> = [];
  result.events.forEach((row, index) => {
    if (index > 0) lines.push("");
    lines.push(`${out.bold(row.event)}  ${checkNotes(row, now)}`);
    if (row.description !== null) lines.push(`  ${row.description}`);
    const failure = row.check?.failure ?? null;
    if (failure !== null) {
      for (const line of stderrLines(failure)) {
        lines.push(`    ${out.dim(line)}`);
      }
    }
    if (row.waiting.length === 0) {
      lines.push(`  ${out.dim("no task waits for it")}`);
    }
    for (const wait of row.waiting) {
      lines.push([
        `  ${wait.happened === true ? out.green("happened") : "waiting"}`,
        wait.id,
        wait.by ?? out.dim("—"),
        out.dim(compactAge(wait.since, now)),
        // The wait is a label where another situation comes first.
        wait.situation === "pending" ? "" : out.dim(wait.situation),
        wait.title,
      ]);
      if (wait.happened === true && wait.evidence !== null) {
        lines.push(`    ${printable(wait.evidence)}`);
      }
    }
  });
  const parts = [
    ...(result.happened > 0 ? [`${result.happened} happened`] : []),
    result.open === 0 ? "none still waiting" : `${result.open} still waiting`,
    ...(result.failed > 0 ? [plural(result.failed, "check") + " failed"] : []),
  ];
  lines.push("", out.dim(parts.join(" · ")), ...unreadWaits(result.malformed));
  if (result.happened > 0) {
    lines.push(
      out.dim(
        'A wait ends on its evidence, by the event\'s rule: tasks done <task> -m "…" when the task is finished, tasks claim <task> -m "…" when work remains.',
      ),
    );
  }
  if (elsewhere !== null) lines.push(elsewhere);
  return aligned(lines);
}

/**
 * The short form of `events check`, which a session start prints: what needs
 * action and nothing else. A line for each wait whose event has happened,
 * with the evidence; one for each check that failed; the number of waits
 * still open; one line when task manifests could not be read, whose waits
 * are unknown; and nothing at all where no task waits and every manifest
 * reads.
 */
export function renderCheckBrief(result: CheckJson): string {
  const lines: string[] = [];
  for (const row of result.events) {
    for (const wait of row.waiting) {
      if (wait.happened !== true) continue;
      lines.push(
        `${wait.id}: ${row.event} happened: ${printable(wait.evidence ?? "")}`,
      );
    }
  }
  for (const row of result.events) {
    const failure = row.check?.failure ?? null;
    if (failure === null) continue;
    const said = stderrLines(failure).at(-1);
    lines.push(
      `check of ${row.event} failed: ${printable(failure.message)}${said === undefined ? "" : `: ${said}`}`,
    );
  }
  if (result.open > 0) lines.push(`${plural(result.open, "wait")} still open`);
  lines.push(...unreadWaits(result.malformed));
  return lines.join("\n");
}

/** A field of a card: its label, its value (`null` leaves it out). */
type Field = readonly [label: string, value: string | null, fit?: "fit"];

/**
 * The fields of a card, labels aligned. A field marked `fit` is free text
 * that may run long (a log entry's first line): in a terminal `fit` wide it
 * is cut with an ellipsis so the card keeps its shape; nothing else is cut.
 */
function fieldLines(fields: ReadonlyArray<Field>, fit: number | null = null) {
  const present = fields.filter(
    (field): field is readonly [string, string, "fit"?] => field[1] !== null,
  );
  const width = Math.max(...present.map(([label]) => label.length));
  return present.map(([label, value, mark]) => {
    const line = `  ${out.dim(label.padEnd(width))}  ${value}`;
    return mark === "fit" && fit !== null ? cutVisible(line, fit) : line;
  });
}

/**
 * The project's own keys as a block of their own after the fields, headed
 * `custom fields` and indented beneath it, so a key named like a field or a
 * condition (`situation`, `path`) is never taken for one.
 */
function customFieldLines(fields: ExtraKeys | undefined): string[] {
  const entries = (fields ?? []).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return [];
  const rows = fieldLines(
    entries.map(([key, value]) => [key, customFieldText(value)] as const),
  );
  return [`  ${out.dim("custom fields")}`, ...rows.map((row) => `  ${row}`)];
}

function listOrNull(values: readonly string[]): string | null {
  return values.length === 0 ? null : values.join(", ");
}

/** A gate's stored references, each as the command line takes it. */
function referenceList(
  d: DerivedTask,
  raws: readonly string[],
  refs: readonly ResolvedRef[],
  name: Namer,
): string | null {
  const byRef = new Map(refs.map((ref) => [ref.ref, ref]));
  return listOrNull(
    raws.map((raw) =>
      referenceText(byRef.get(raw) ?? null, raw, d.snapshot.project, name),
    ),
  );
}

function headerLine(d: DerivedTask): string {
  return `${out.bold(d.snapshot.task.title)}  ${out.dim(d.json.id)}`;
}

function priorityField(d: DerivedTask): string {
  const own = d.json.priority;
  const effective = d.derived.effective_priority;
  return own === effective ? own : `${own} (effective ${effective})`;
}

/**
 * A timestamp as a card prints it: the record, and beside it the age a
 * person reads (`2026-11-26T16:44:51Z (3h ago)`).
 */
function stamp(timestamp: string, now: Date): string {
  return `${timestamp} ${out.dim(`(${agoText(timestamp, now)})`)}`;
}

function claimField(d: DerivedTask, now: Date): string | null {
  const { json } = d;
  if (json.claimed_by === null) return null;
  const since = json.claimed_at === null ? "?" : stamp(json.claimed_at, now);
  const parts = [`${json.claimed_by} since ${since}`];
  if (json.claimed_session !== null) {
    parts.push(`session ${json.claimed_session}`);
  }
  if (d.derived.liveness === "orphaned" && d.derived.last_seen !== null) {
    parts.push(`orphaned since ${stamp(d.derived.last_seen, now)}`);
  } else if (d.derived.liveness !== null) {
    parts.push(d.derived.liveness);
  }
  return parts.join(" · ");
}

function childrenField(d: DerivedTask): string | null {
  const { open, resolved } = d.derived.children;
  return open + resolved === 0 ? null : `${open} open, ${resolved} resolved`;
}

function blockedSection(d: DerivedTask, name: Namer): string[] {
  if (d.derived.blocked_by.length === 0) return [];
  const byRef = new Map(d.snapshot.start.refs.map((ref) => [ref.ref, ref]));
  return [
    "",
    out.bold("Blocked by"),
    aligned(
      d.derived.blocked_by.map((blocked) => [
        `  ${referenceText(byRef.get(blocked.ref) ?? null, blocked.ref, d.snapshot.project, name)}`,
        blockedDetail(blocked),
      ]),
    ),
  ];
}

export interface ShowExtras {
  /**
   * The project's own keys as read, printed as the file spells them; the
   * JSON form spells a non-finite number as a string.
   */
  custom_fields?: ExtraKeys;
  body: string;
  workspace: string[];
  referenced_by: string[];
  /** Read from `.archive/` with `--archived`. */
  archived?: boolean;
  /** When `state.md` was last written; `null` or absent without one. */
  stateWritten?: string | null;
  /** The instant ages count from (default: the clock). */
  now?: Date;
  /** The terminal's width, which the last entry's line is cut to. */
  width?: number | null;
  /** Who is looking: a situation that waits on this actor is emphasised. */
  actor?: string | null;
  /** The event a waiting task waits for, as the tree declares it. */
  event?: AwaitedEventJson;
  /**
   * The shortest name the command line accepts for each live task of the
   * trees read, which names the other tasks the card mentions; without it
   * they keep their ids in full.
   */
  shortNames?: ReadonlyMap<string, string>;
}

/**
 * The wait of a card and the event behind it, as fields: what is awaited, on
 * whom and since when; the event's rule in plain words; where that rule is
 * written, and whether the file is here.
 */
function waitFields(
  d: DerivedTask,
  event: AwaitedEventJson | undefined,
  now: Date,
): Field[] {
  const wait = d.snapshot.task.frontmatter.waits;
  if (!wait) return [];
  const by = wait.by === null ? "" : `, by ${wait.by}`;
  return [
    ["waits", `for ${wait.for}${by}, since ${stamp(wait.since, now)}`],
    [
      "event",
      event === undefined
        ? null
        : event.listed
          ? event.description
          : `${out.yellow("!")} not listed in this tree's config.yml`,
    ],
    [
      "rule",
      event?.rule == null
        ? null
        : `${event.rule.path}${event.rule.present ? "" : out.dim(" (absent here)")}`,
    ],
  ];
}

/**
 * Where the resume point is: how fresh `state.md` is, and the command that
 * prints it. `show` says what a task is, `resume` what it takes to continue
 * it; a person reading the first is pointed to the second.
 */
function stateField(
  d: DerivedTask,
  extras: ShowExtras,
  now: Date,
): string | null {
  if (extras.stateWritten === null || extras.stateWritten === undefined) {
    return null;
  }
  const written = `written ${agoText(extras.stateWritten, now)}`;
  // An archived task is read where it lies; `resume` reads live ones.
  return extras.archived === true
    ? written
    : `${written} · \`tasks resume ${d.json.id}\` prints it`;
}

/** `show`: the stored fields and the situation, then the body. */
export function renderShow(d: DerivedTask, extras: ShowExtras): string {
  const { json } = d;
  const now = extras.now ?? new Date();
  const entry = d.derived.last_entry;
  const name = namerFrom(extras.shortNames);
  const lines = [
    headerLine(d),
    ...fieldLines(
      [
        ["status", json.status],
        ["situation", situationLine(d, extras.actor, name)],
        ...waitFields(d, extras.event, now),
        ["priority", priorityField(d)],
        ["assignee", json.assignee],
        ["claimed by", claimField(d, now)],
        [
          "depends on",
          referenceList(d, json.depends_on, d.snapshot.start.refs, name),
        ],
        [
          "finishes after",
          referenceList(d, json.finishes_after, d.snapshot.finish.refs, name),
        ],
        ["children", childrenField(d)],
        ["referenced by", listOrNull(extras.referenced_by.map(name))],
        ["workspace", listOrNull(extras.workspace)],
        ["created", stamp(json.created, now)],
        ["updated", stamp(json.updated, now)],
        // Where the task stands: who touched it last and how, and the resume
        // point by name; `log` and `resume` print the rest.
        [
          "last entry",
          entry === null ? null : lastEntryField(entry, now),
          "fit",
        ],
        ["state.md", stateField(d, extras, now)],
        ["path", json.path],
        [
          "archived",
          extras.archived === true
            ? `yes; tasks restore ${json.id} brings it back`
            : null,
        ],
      ],
      extras.width ?? null,
    ),
    ...customFieldLines(extras.custom_fields),
    ...blockedSection(d, name),
  ];
  // The body as the file holds it: a first line that is indented, a code
  // block for instance, keeps its indentation.
  const body = normalizeBody(extras.body);
  if (body.length > 0) lines.push("", body);
  return lines.join("\n");
}

export interface ResumeAncestor {
  id: string;
  title: string;
  status: Status;
  workspace: string[];
}

export interface ResumeExtras {
  /** The project's own keys as read, printed as the file spells them. */
  custom_fields?: ExtraKeys;
  /** The task's markdown body: its definition. */
  body: string;
  ancestors: ResumeAncestor[];
  children: DerivedTask[];
  workspace: string[];
  state: string | null;
  referenced_by: string[];
  /** The configured documentation locations; nothing is shown for none. */
  docs: DocsLocationJson[];
  /** The event a waiting task waits for, as the tree declares it. */
  event?: AwaitedEventJson;
  /** Who is looking: a situation that waits on this actor is emphasised. */
  actor?: string | null;
  /** As for `show`: names the other tasks the card mentions. */
  shortNames?: ReadonlyMap<string, string>;
}

/**
 * `resume`: everything the next session reads to continue, in reading
 * order: the task, its definition, its ancestors (in the order given), its
 * children, the workspace, where the project's documentation lives,
 * `state.md` in full, and the last log entry.
 */
export function renderResume(d: DerivedTask, extras: ResumeExtras): string {
  const { json } = d;
  const now = new Date();
  const name = namerFrom(extras.shortNames);
  const sections: string[] = [
    [
      headerLine(d),
      ...fieldLines([
        ["status", json.status],
        ["situation", situationLine(d, extras.actor, name)],
        ...waitFields(d, extras.event, now),
        ["priority", priorityField(d)],
        ["assignee", json.assignee],
        ["claimed by", claimField(d, now)],
        [
          "depends on",
          referenceList(d, json.depends_on, d.snapshot.start.refs, name),
        ],
        [
          "finishes after",
          referenceList(d, json.finishes_after, d.snapshot.finish.refs, name),
        ],
        ["referenced by", listOrNull(extras.referenced_by.map(name))],
        ["path", json.path],
      ]),
      ...customFieldLines(extras.custom_fields),
      ...blockedSection(d, name),
    ].join("\n"),
  ];

  const body = normalizeBody(extras.body);
  if (body.length > 0) sections.push(body);

  if (extras.ancestors.length > 0) {
    sections.push(
      [
        out.bold("Ancestors"),
        aligned(
          extras.ancestors.map((ancestor) => [
            `  ${ancestor.id}`,
            ancestor.status,
            ancestor.title,
            // Colour codes around nothing would survive the trailing trim.
            ancestor.workspace.length === 0
              ? ""
              : out.dim(ancestor.workspace.join(", ")),
          ]),
        ),
      ].join("\n"),
    );
  }

  if (extras.children.length > 0) {
    sections.push(
      [
        out.bold("Children"),
        aligned(
          extras.children.map((child) => [
            `  ${child.json.id}`,
            child.json.status,
            situationLine(child, extras.actor, name),
            child.snapshot.task.title,
          ]),
        ),
      ].join("\n"),
    );
  }

  sections.push(
    [
      out.bold("Workspace"),
      `  ${listOrNull(extras.workspace) ?? out.dim("task.md only")}`,
    ].join("\n"),
  );

  if (extras.docs.length > 0) {
    sections.push(
      [
        out.bold("Docs"),
        aligned(
          extras.docs.map((location) => [
            `  ${location.name}`,
            location.path,
            location.present ? "" : out.dim("absent here"),
          ]),
        ),
      ].join("\n"),
    );
  }

  sections.push(
    [
      out.bold("state.md"),
      extras.state === null
        ? out.dim("  No state.md yet: nothing to resume from.")
        : extras.state.trimEnd(),
    ].join("\n"),
  );

  const entry = d.derived.last_entry;
  if (entry !== null) {
    sections.push(
      [out.bold("Last entry"), ...entryLines(entry, now, "  ")].join("\n"),
    );
  }
  return sections.join("\n\n");
}

/** Log entries, oldest first as given, each under its heading. */
/**
 * Log entries for a person, oldest first; a task read from the archive is
 * marked, since its id looks like a live one.
 */
export function renderLogEntries(
  entries: LogEntryJson[],
  archived: ReadonlySet<string> = new Set(),
): string {
  if (entries.length === 0) return ui.dim("No log entries.");
  return entries
    .map((entry) =>
      [
        `${out.dim(entryHeading(entry))}  ${out.bold(entry.task)}${archived.has(entry.task) ? out.dim(" (archived)") : ""}`,
        ...indentLines(entry.text, "  "),
      ].join("\n"),
    )
    .join("\n\n");
}

/**
 * One task's log for a person: the task named once, above its entries, and
 * each entry headed by when and who. The line that says what happened — the
 * first of the entry — carries the emphasis; the id, the same on every
 * entry, would only outshine it.
 */
export function renderTaskLog(
  id: string,
  entries: LogEntryJson[],
  archived = false,
): string {
  if (entries.length === 0) return ui.dim("No log entries.");
  return [
    out.dim(archived ? `${id} (archived)` : id),
    ...entries.map((entry) => {
      const [first = "", ...rest] = entry.text.split("\n");
      return [
        out.dim(entryHeading(entry)),
        ...(first === "" ? [] : [`  ${out.bold(first)}`]),
        ...(rest.length === 0 ? [] : indentLines(rest.join("\n"), "  ")),
      ].join("\n");
    }),
  ].join("\n\n");
}

export interface OnelineOptions {
  /** Ids of the entries read from the archive, marked as such. */
  archived?: ReadonlySet<string>;
  /** Leave the task out: every entry is one task's. */
  single?: boolean;
  /** The instant ages count from (default: the clock). */
  now?: Date;
  /** The terminal's width, which the text gives way to; absent cuts nothing. */
  width?: number | null;
}

/**
 * `log --oneline`: an entry per line, oldest first — its age, who made it,
 * its task, and the first line of its text, which names what happened. In a
 * terminal the text is cut to the window, so a day of entries is a screen.
 */
export function renderLogOneline(
  entries: LogEntryJson[],
  options: OnelineOptions = {},
): string {
  if (entries.length === 0) return ui.dim("No log entries.");
  const now = options.now ?? new Date();
  const archived = options.archived ?? new Set<string>();
  const rows = entries.map((entry) => [
    out.dim(compactAge(entry.time, now)),
    entry.via === null ? entry.actor : `${entry.actor} via ${entry.via}`,
    ...(options.single === true
      ? []
      : [
          archived.has(entry.task)
            ? `${entry.task} ${out.dim("(archived)")}`
            : entry.task,
        ]),
    entry.text.split("\n")[0] ?? "",
  ]);
  // The text gives way down to a lone ellipsis, and where not even its gap
  // and the ellipsis fit it is left out; the id is never cut, so a line
  // runs over only when the columns before the text are wider alone.
  const text = rows[0]!.length - 1;
  return aligned(
    rows,
    options.width === undefined || options.width === null
      ? undefined
      : {
          width: options.width,
          shrink: [[{ column: text, floor: 1 }]],
          dropLast: true,
        },
  );
}

function findingText(finding: FindingJson): string {
  const subject = finding.task === null ? "" : `${finding.task}: `;
  return `${subject}${finding.message} ${out.dim(`[${finding.kind}]`)}`;
}

/** `validate`: what was fixed, then errors, then warnings, then a count. */
export function renderValidation(result: ValidationJson): string {
  const errors = result.findings.filter((f) => f.severity === "error");
  const warnings = result.findings.filter((f) => f.severity === "warning");
  const checked = `${plural(result.checked, "task")} checked`;

  const lines = result.fixed.map((file) => ui.success(`fixed ${file}`));
  lines.push(...errors.map((finding) => ui.error(findingText(finding))));
  lines.push(...warnings.map((finding) => ui.warn(findingText(finding))));
  if (errors.length + warnings.length === 0) {
    lines.push(ui.success(`no findings · ${checked}`));
  } else {
    lines.push(
      "",
      ui.dim(
        `${plural(errors.length, "error")}, ${plural(warnings.length, "warning")} · ${checked}`,
      ),
    );
  }
  return lines.join("\n");
}

/** `session-check`: the exit invariant, violations first. */
export function renderSessionCheck(result: SessionCheckJson): string {
  const who =
    result.session === null
      ? "claims without a session"
      : `session ${result.session}`;
  const lines = result.violations.map((violation) =>
    ui.error(
      `${violation.id}: claimed without a state.md; write one with \`tasks state ${violation.id}\``,
    ),
  );
  lines.push(
    ...result.warnings.map((warning) =>
      ui.warn(
        warning.message.startsWith(`${warning.id}:`)
          ? warning.message
          : `${warning.id}: ${warning.message}`,
      ),
    ),
  );
  lines.push(
    result.ok
      ? ui.success(`${who}: every claimed task has a state.md`)
      : ui.error(
          `${who}: ${plural(result.violations.length, "claimed task")} without a state.md`,
        ),
  );
  return lines.join("\n");
}

/** `session-end`: the session and the claims it orphaned. */
export function renderSessionEnd(result: SessionEndJson): string {
  const head = ui.success(`session ${result.session} ended at ${result.ended}`);
  return result.claims.length === 0
    ? `${head}\n  ${ui.dim("it held no claims")}`
    : `${head}\n  orphaned claims: ${result.claims.join(", ")}`;
}

/**
 * `dep list` and `after list`: each reference, named as the command line
 * takes it, and whether it is satisfied.
 */
export function renderDepList(refs: ResolvedRef[]): string {
  if (refs.length === 0) return ui.dim("No references.");
  const lines: Array<string[] | string> = [
    headingRow(["REFERENCE", "SATISFIED", "DETAIL"]),
  ];
  for (const ref of refs) {
    lines.push([
      qualifyId(ref.project, ref.id),
      ref.satisfied ? out.green("yes") : out.redBright("no"),
      ref.satisfied
        ? out.dim(ref.status ?? "")
        : blockedDetail({
            ref: ref.ref,
            task: ref.task,
            reason: ref.reason ?? "missing",
            status: ref.status,
          }),
    ]);
  }
  return aligned(lines);
}

/** The rows that came from listed projects: those whose `project` is an alias. */
function foreignRows(tasks: readonly unknown[]): number {
  return tasks.filter(
    (task) =>
      typeof task === "object" &&
      task !== null &&
      typeof (task as { project?: unknown }).project === "string",
  ).length;
}

/** Why a listed project is left out, in a word or two; `validate` says the rest. */
function unavailableWord(load: UnavailableTree): string {
  switch (load.kind) {
    case "not-checked-out":
      return "not checked out";
    case "unsupported-version":
      return load.version === 1 ? "v1" : `v${load.version} unsupported`;
    case "unresolved":
      return load.cause === null ? "no tree" : "unreadable";
  }
}

/**
 * The line under an overview: the count, the scope, the depth and, when
 * projects were spanned, how many rows came from them and which listed
 * projects could not be shown, each with the reason in a word (the full
 * sentence, with the remedy, is `validate`'s `project-unavailable`); then
 * malformed.
 */
export function renderCollectionFooter(
  collection: CollectionJson<unknown>,
  depth: number | null = null,
  unavailable: readonly UnavailableTree[] = [],
): string {
  const parts = [plural(collection.count, "task")];
  if (collection.scope !== null) parts.push(`scope ${collection.scope}`);
  if (depth !== null) parts.push(`depth ${depth}`);
  if (collection.projects.length > 0) {
    parts.push(
      `${foreignRows(collection.tasks)} from projects ${collection.projects.join(", ")}`,
    );
  }
  if (unavailable.length > 0) {
    parts.push(
      `not shown: ${unavailable
        .map(
          (load) => `${load.alias ?? load.relPath} (${unavailableWord(load)})`,
        )
        .join(", ")}`,
    );
  }
  return [
    ui.dim(parts.join(" · ")),
    ...renderMalformed(collection.malformed),
  ].join("\n");
}

export interface TransitionInfo {
  /** The command as typed: `claim`, `handoff`, `assign`, … */
  command: string;
  from?: Status;
  to?: Status;
  /** Ids the cascade reached. */
  cascaded?: string[];
  /** Live tasks whose `depends_on` names a task the command cancelled. */
  dependents?: string[];
  /** How many tasks beneath the task it now holds. */
  holds?: number;
  /** The status stayed and the claimant changed: an orphaned claim taken. */
  takeover?: boolean;
}

function transitionHead(json: TaskWithDerivedJson, info: TransitionInfo) {
  const subject = `${info.command} ${json.id}`;
  if (info.from !== undefined && info.to !== undefined) {
    if (info.takeover === true) {
      return `${subject}: took over the claim (${info.to})`;
    }
    const target =
      info.command === "handoff" && json.assignee !== null
        ? ` to ${json.assignee}`
        : "";
    // A pause that set a wait says what the task now waits for.
    const wait =
      info.command === "pause" && json.waits !== undefined
        ? `, ${pendingText(json.waits)}`
        : "";
    return `${subject}${target}: ${info.from} → ${info.to}${wait}`;
  }
  switch (info.command) {
    case "assign":
      return `${subject}: ${json.assignee ?? "nobody"}`;
    case "priority":
      return `${subject}: ${json.priority}`;
    case "wait":
      return json.waits === undefined
        ? subject
        : `${subject}: ${pendingText(json.waits)}`;
    default:
      return subject;
  }
}

/** One `✓` line for a transition, then what else it did. */
export function renderTransitionResult(
  json: TaskWithDerivedJson,
  info: TransitionInfo,
): string {
  const lines = [ui.success(transitionHead(json, info))];
  if (info.cascaded !== undefined && info.cascaded.length > 0) {
    lines.push(`  cascaded to ${info.cascaded.join(", ")}`);
  }
  if (info.dependents !== undefined && info.dependents.length > 0) {
    lines.push(
      `  ${ui.warn(`stranded dependents: ${info.dependents.join(", ")}`)}`,
    );
  }
  if (info.holds !== undefined && info.holds > 0) {
    lines.push(`  now holds ${plural(info.holds, "task")}`);
  }
  return lines.join("\n");
}
