import os from "node:os";
import path from "node:path";

import type { Command, Option } from "commander";

import { detectTreeVersion } from "./config.js";
import { findProject } from "./discovery.js";
import { HOOK_EVENTS } from "./hooks.js";
import { ID_FORMS, compareIds, splitTaskArgument } from "./ids.js";
import type { ProjectLoad } from "./projects.js";
import { Projects } from "./projects.js";
import type { Task } from "./task.js";
import { isOpenTask, isResolvedTask } from "./task.js";
import type { Tree } from "./tree.js";
import { loadTree } from "./tree.js";
import { PRIORITIES } from "./types.js";
import { isTaskError } from "../errors.js";

/**
 * What a shell offers when Tab is pressed: commands, options, task ids as
 * the command line takes them, group paths, actors and levels. One function
 * serves every shell; the scripts only pass it the words typed so far and
 * print what it returns.
 *
 * It reads the tree and nothing more: no identity is resolved (no `git` is
 * run), no lock is taken and nothing is written. The command that calls it
 * leaves the heartbeat of a known session, as every command does.
 */

export interface Candidate {
  /** The word to insert, whole: what replaces the word being typed. */
  value: string;
  /** A few words on it for the shells that show them, or `null`. */
  description: string | null;
}

/** The shells a script is written for. */
export const SHELLS = ["zsh", "bash", "fish"] as const;
export type Shell = (typeof SHELLS)[number];

/* ------------------------------------------------------------------------ */
/* What a position takes                                                    */
/* ------------------------------------------------------------------------ */

/**
 * What a positional argument names. `open`, `resolved`, `live` and
 * `archived` are tasks by status and place; `container` is where a new task
 * may go, a group or a task, ending in "/"; `movable` is a task or a group.
 * `scope` is a task or a group of the local tree alone, as `--scope` takes it.
 * `key` is a key of the project's own, and `pair` the same key followed by
 * "=", for its value to be typed on. `event` is an outside event the tree
 * declares.
 */
type Slot =
  | "open"
  | "resolved"
  | "live"
  | "archived"
  | "container"
  | "movable"
  | "scope"
  | "actor"
  | "level"
  | "alias"
  | "key"
  | "pair"
  | "event"
  | "hook";

/** One task, then the same for every word after it: `dep add <task> <ref…>`. */
interface Arguments {
  slots: readonly Slot[];
  /** What every argument past the listed ones names, when any does. */
  rest?: Slot;
}

const ONE_OPEN: Arguments = { slots: ["open"] };
const GATE_EDIT: Arguments = { slots: ["open"], rest: "live" };

/**
 * The arguments of each command that names something of the tree, by the
 * command as typed. A command absent here takes free text or nothing.
 */
export const COMMAND_ARGUMENTS: Readonly<Record<string, Arguments>> = {
  show: ONE_OPEN,
  resume: ONE_OPEN,
  edit: ONE_OPEN,
  claim: ONE_OPEN,
  pause: ONE_OPEN,
  release: ONE_OPEN,
  done: ONE_OPEN,
  cancel: ONE_OPEN,
  schedule: ONE_OPEN,
  defer: ONE_OPEN,
  unassign: ONE_OPEN,
  state: ONE_OPEN,
  note: ONE_OPEN,
  log: ONE_OPEN,
  delete: ONE_OPEN,
  reopen: { slots: ["resolved"] },
  archive: { slots: ["resolved"] },
  restore: { slots: ["archived"] },
  purge: { slots: ["archived"] },
  handoff: { slots: ["open", "actor"] },
  assign: { slots: ["open", "actor"] },
  priority: { slots: ["open", "level"] },
  new: { slots: ["container"] },
  move: { slots: ["movable", "container"] },
  "dep add": GATE_EDIT,
  "dep rm": GATE_EDIT,
  "dep list": ONE_OPEN,
  "after add": GATE_EDIT,
  "after rm": GATE_EDIT,
  "after list": ONE_OPEN,
  set: { slots: ["open"], rest: "pair" },
  unset: { slots: ["open"], rest: "key" },
  wait: { slots: ["open", "event"] },
  unwait: ONE_OPEN,
  "events check": { slots: [], rest: "event" },
  "hooks run": { slots: ["hook"] },
  migrate: { slots: ["alias"] },
};

/** What the value of an option names, by its long flag. */
const OPTION_VALUES: Readonly<Record<string, Slot | readonly string[]>> = {
  "--as": "actor",
  "--assign": "actor",
  "--actor": "actor",
  "--scope": "scope",
  "--priority": PRIORITIES,
  "--sort": ["created", "updated"],
  "--ids": ID_FORMS,
  "--where": "key",
  "--until": "event",
  "--event": "event",
  "--by": "actor",
};

/* ------------------------------------------------------------------------ */
/* Reading the words                                                        */
/* ------------------------------------------------------------------------ */

export interface Typed {
  /** The command the words reach, or the program itself. */
  command: Command;
  /** The command as typed: `dep add`; empty for the program. */
  name: string;
  /** The positional words before the current one. */
  positionals: string[];
  /** The long flags given before the current word. */
  flags: Set<string>;
  /** The option whose value the current word is, or `null`. */
  valueOf: Option | null;
  /** `-C <dir>`, or `null`. */
  dir: string | null;
  /** After a literal `--`: every word is an argument, none an option. */
  literal: boolean;
  /** The word being typed; empty right after a space. */
  current: string;
}

function findOption(command: Command, program: Command, flag: string) {
  for (const owner of [command, program]) {
    const option = owner.options.find(
      (candidate) => candidate.long === flag || candidate.short === flag,
    );
    if (option !== undefined) return option;
  }
  return null;
}

/** An option one word gives, and the value written into the word, if any. */
interface Given {
  option: Option;
  inline: string | null;
}

/**
 * The options a word that starts with "-" gives, as commander reads it: the
 * flag itself (`-C`, `--dir`); a short flag with its value attached when it
 * takes one (`-C../peer`), else a group of short flags (`-ab` is `-a -b`);
 * a long flag that takes a value with it after "=" (`--dir=../peer`; `-C=x`
 * is `-C` with the value `=x`). A word none of these reads gives nothing.
 */
function optionsIn(command: Command, program: Command, word: string): Given[] {
  const given: Given[] = [];
  let arg = word;
  for (;;) {
    const exact = findOption(command, program, arg);
    if (exact !== null) return [...given, { option: exact, inline: null }];
    if (arg.length > 2 && arg[0] === "-" && arg[1] !== "-") {
      const option = findOption(command, program, arg.slice(0, 2));
      if (option !== null) {
        if (option.required || option.optional) {
          return [...given, { option, inline: arg.slice(2) }];
        }
        given.push({ option, inline: null });
        arg = `-${arg.slice(2)}`;
        continue;
      }
    }
    if (/^--[^=]+=/.test(arg)) {
      const equals = arg.indexOf("=");
      const option = findOption(command, program, arg.slice(0, equals));
      if (option !== null && (option.required || option.optional)) {
        given.push({ option, inline: arg.slice(equals + 1) });
      }
    }
    return given;
  }
}

/** Whether a word is `~` or begins with `~/`: the caller's home directory. */
function namesHome(word: string): boolean {
  return word === "~" || word.startsWith("~/");
}

/**
 * A directory given as a word of its own, as the CLI is handed it: a
 * leading `~`, alone or before a `/`, is the home directory. The shell
 * expands that before the command runs and hands completion the word as it
 * was typed, so `-C ~/project` would otherwise name no directory. Nothing
 * else is expanded, no other user's `~name` and no variable, and nothing
 * that was typed is run.
 */
function homeIn(dir: string): string {
  return namesHome(dir) ? path.join(os.homedir(), dir.slice(1)) : dir;
}

/**
 * Walk the words typed before the current one, as the parser would.
 * `literalHome` holds the indexes of the words whose leading `~` the shell
 * would leave as it is, quoted or escaped on the line: known where the
 * line itself is at hand (bash), and empty where the shell hands over the
 * words with their quotes removed.
 */
export function readWords(
  program: Command,
  words: readonly string[],
  literalHome: ReadonlySet<number> = new Set(),
): Typed {
  const typed: Typed = {
    command: program,
    name: "",
    positionals: [],
    flags: new Set(),
    valueOf: null,
    dir: null,
    literal: false,
    current: words[words.length - 1] ?? "",
  };
  const before = words.slice(0, -1);
  for (let index = 0; index < before.length; index += 1) {
    const word = before[index]!;
    if (typed.literal) {
      typed.positionals.push(word);
    } else if (word === "--") {
      typed.literal = true;
    } else if (word.startsWith("-") && word !== "-") {
      for (const { option, inline } of optionsIn(
        typed.command,
        program,
        word,
      )) {
        if (option.long !== undefined) typed.flags.add(option.long);
        // A required value not in the word is the next word, whatever it
        // is; the CLI has no option whose value is optional.
        const value =
          inline ?? (option.required ? before[index + 1] : undefined);
        if (option.required && inline === null) {
          if (index + 1 >= before.length) typed.valueOf = option;
          index += 1;
        }
        if (option.long === "--dir" && value !== undefined) {
          // Written into its option (`--dir=~/x`, `-C~/x`) the shell leaves
          // a `~` alone, and so does this.
          typed.dir =
            inline === null && !literalHome.has(index) ? homeIn(value) : value;
        }
      }
    } else {
      const sub =
        typed.positionals.length === 0
          ? typed.command.commands.find(
              (candidate) =>
                candidate.name() === word || candidate.aliases().includes(word),
            )
          : undefined;
      if (sub === undefined) {
        typed.positionals.push(word);
      } else {
        typed.command = sub;
        typed.name = typed.name === "" ? sub.name() : `${typed.name} ${word}`;
      }
    }
  }
  return typed;
}

/** The control character `\cx` names in bash's `$'…'`. */
function control(char: string): string {
  return char === "?"
    ? "\x7f"
    : String.fromCharCode(char.toUpperCase().charCodeAt(0) & 0x1f);
}

const ANSI_C_SIMPLE: Readonly<Record<string, string>> = {
  "\\": "\\",
  "'": "'",
  '"': '"',
  "?": "?",
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};

/** The digits bash's `$'…'` takes for a number: base and how many at most. */
const ANSI_C_NUMBERS: Readonly<Record<string, [RegExp, number, number]>> = {
  x: [/[0-9A-Fa-f]/, 16, 2],
  u: [/[0-9A-Fa-f]/, 16, 4],
  U: [/[0-9A-Fa-f]/, 16, 8],
};

/**
 * The escape of bash's `$'…'` that starts at `line[at]` (just after its
 * backslash): what it stands for, and how many characters it takes. One
 * bash does not know stays as written, its backslash included.
 */
function ansiCEscape(line: string, at: number): [string, number] {
  const char = line[at];
  if (char === undefined) return ["\\", 0];
  const simple = ANSI_C_SIMPLE[char];
  if (simple !== undefined) return [simple, 1];
  if (char >= "0" && char <= "7") {
    let length = 1;
    while (length < 3 && /[0-7]/.test(line[at + length] ?? "")) length += 1;
    const value = parseInt(line.slice(at, at + length), 8);
    return [String.fromCharCode(value & 0xff), length];
  }
  if (char === "c" && at + 1 < line.length) {
    return [control(line[at + 1]!), 2];
  }
  const number = ANSI_C_NUMBERS[char];
  if (number !== undefined) {
    const [digit, base, most] = number;
    let length = 0;
    while (length < most && digit.test(line[at + 1 + length] ?? "")) {
      length += 1;
    }
    const value = parseInt(line.slice(at + 1, at + 1 + length), base);
    if (length > 0 && value <= 0x10ffff) {
      return [String.fromCodePoint(value), 1 + length];
    }
  }
  return [`\\${char}`, 1];
}

/**
 * A command line as a POSIX shell splits it into words, with the quotes and
 * escapes removed and nothing expanded: `-C "../a tree"` is two words, the
 * second `../a tree`, and `$(x)` stays the text it is. Bash's `$'…'` is read
 * with its backslash escapes and `$"…"` as `"…"`; a backslash before a
 * newline joins the lines and starts no word. The last word is the one being
 * typed, empty after a blank, and runs to the end of the line when a quote
 * is left open. What bash hands its completion function keeps the quotes
 * and splits at blanks inside them, so its script passes the line here
 * instead.
 */
export function shellWords(line: string): string[] {
  return splitLine(line).map((word) => word.text);
}

/**
 * The words of a command line after the program's name, as `shellWords`
 * reads them, and which of them begin with a `~` the shell would not take
 * for the home directory: quoted or escaped, itself or the `/` after it.
 */
export function lineWords(line: string): {
  words: string[];
  literalHome: ReadonlySet<number>;
} {
  const split = splitLine(line).slice(1);
  const literalHome = new Set<number>();
  split.forEach((word, index) => {
    if (namesHome(word.text) && word.plain < Math.min(word.text.length, 2)) {
      literalHome.add(index);
    }
  });
  return { words: split.map((word) => word.text), literalHome };
}

/** A word of a line: its value, and how many characters lead it plain. */
interface LineWord {
  text: string;
  /** The characters at its start written neither in quotes nor escaped. */
  plain: number;
}

function splitLine(line: string): LineWord[] {
  const words: LineWord[] = [];
  let word = "";
  let started = false;
  let quote: "'" | '"' | "$'" | null = null;
  // How many characters lead the word plain; it stops at the first one
  // that is quoted or escaped.
  let plain = 0;
  let allPlain = true;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quote !== null) allPlain = false;
    if (quote === "'") {
      if (char === "'") quote = null;
      else word += char;
    } else if (quote === "$'") {
      if (char === "'") quote = null;
      else if (char === "\\") {
        const [text, length] = ansiCEscape(line, index + 1);
        word += text;
        index += length;
      } else word += char;
    } else if (quote === '"') {
      const next = line[index + 1];
      if (char === '"') quote = null;
      else if (
        char === "\\" &&
        next !== undefined &&
        '$`"\\\n'.includes(next)
      ) {
        index += 1;
        if (next !== "\n") word += next;
      } else word += char;
    } else if (char === "\\") {
      const next = line[index + 1];
      // A continuation: both go, and no word is started by them.
      if (next === "\n") {
        index += 1;
        continue;
      }
      started = true;
      allPlain = false;
      if (next !== undefined) {
        index += 1;
        word += next;
      }
    } else if (
      char === "$" &&
      (line[index + 1] === "'" || line[index + 1] === '"')
    ) {
      started = true;
      index += 1;
      quote = line[index] === "'" ? "$'" : '"';
    } else if (char === "'" || char === '"') {
      started = true;
      quote = char;
    } else if (char === " " || char === "\t" || char === "\n") {
      if (started) words.push({ text: word, plain });
      word = "";
      started = false;
      plain = 0;
      allPlain = true;
    } else {
      started = true;
      word += char;
      if (allPlain) plain += 1;
    }
  }
  words.push({ text: word, plain });
  return words;
}

/* ------------------------------------------------------------------------ */
/* The tree                                                                 */
/* ------------------------------------------------------------------------ */

/** The tree the words address, read once and only when a position needs it. */
class Reader {
  private loaded: Promise<Projects | null> | null = null;

  constructor(
    private readonly start: string,
    private readonly worktree: boolean,
  ) {}

  projects(): Promise<Projects | null> {
    this.loaded ??= this.load();
    return this.loaded;
  }

  private async load(): Promise<Projects | null> {
    try {
      const project = await findProject(this.start, {
        worktree: this.worktree,
      });
      if (project === null) return null;
      const detected = await detectTreeVersion(project.tasksDir);
      if (detected.kind !== "v2") return null;
      return new Projects(await loadTree(project, { config: detected.config }));
    } catch (error) {
      // A tree it cannot read (an invalid config.yml) offers no task; the
      // commands and options still complete.
      if (isTaskError(error)) return null;
      throw error;
    }
  }

  /** The local tree, or the listed project `alias` names; `null` if unread. */
  async tree(alias: string | null): Promise<Tree | null> {
    const projects = await this.projects();
    if (projects === null) return null;
    if (alias === null) return projects.local.tree;
    if (!projects.aliases().includes(alias)) return null;
    const load: ProjectLoad = await projects.byAlias(alias);
    return load.kind === "ok" ? load.tree : null;
  }
}

/* ------------------------------------------------------------------------ */
/* Candidates                                                               */
/* ------------------------------------------------------------------------ */

function byValue(a: Candidate, b: Candidate): number {
  return compareIds(a.value.replace(/\/$/, ""), b.value.replace(/\/$/, ""));
}

/**
 * How the command line names `id` for someone who typed `typed`: the id in
 * full when it starts with that; otherwise the shortest run of its last
 * names that starts with it and that the command line resolves to this task
 * alone. `null` when neither does. A suffix is taken only when no other live
 * task ends with it and none is named exactly so.
 */
function nameFor(id: string, typed: string, live: readonly string[]) {
  if (id.startsWith(typed)) return id;
  const segments = id.split("/");
  for (let from = segments.length - 1; from > 0; from -= 1) {
    const suffix = segments.slice(from).join("/");
    if (!suffix.startsWith(typed)) continue;
    const ending = live.filter(
      (other) => other === suffix || other.endsWith(`/${suffix}`),
    );
    if (ending.length === 1 && ending[0] === id) return suffix;
  }
  return null;
}

/** A task's title, unless it is only its name again: that says nothing. */
function titleOf(task: Task): string | null {
  return task.title === task.name ? null : task.title;
}

function tasksOf(tree: Tree, slot: Slot): Task[] {
  switch (slot) {
    case "open":
      return tree.tasks.filter(isOpenTask);
    case "resolved":
      return tree.tasks.filter(isResolvedTask);
    case "archived":
      return tree.archived;
    default:
      return tree.tasks;
  }
}

/** The paths a slot offers in one tree, without their alias. */
function pathsOf(tree: Tree, slot: Slot, typed: string): Candidate[] {
  const live = [...tree.byId.keys(), ...tree.malformedById.keys()];
  const out: Candidate[] = [];
  const groups = [...tree.groups].map(
    (group): Candidate => ({ value: group, description: "group" }),
  );
  if (slot === "container") {
    // Where a new task may go: under a group or under a task.
    for (const candidate of [
      ...groups,
      ...tree.tasks.map(
        (task): Candidate => ({ value: task.id, description: titleOf(task) }),
      ),
    ]) {
      const value = `${candidate.value}/`;
      if (value.startsWith(typed)) out.push({ ...candidate, value });
    }
    return out.sort(byValue);
  }
  for (const task of tasksOf(tree, slot)) {
    // An archived task and a scope are named in full, never by a suffix.
    const value =
      slot === "archived" || slot === "movable"
        ? task.id.startsWith(typed)
          ? task.id
          : null
        : nameFor(task.id, typed, live);
    if (value !== null) out.push({ value, description: titleOf(task) });
  }
  if (slot === "movable") {
    out.push(...groups.filter((group) => group.value.startsWith(typed)));
  }
  return out.sort(byValue);
}

/** Tasks, groups and aliases for a slot: `alias:` first reaches a project. */
async function pathCandidates(
  reader: Reader,
  slot: Slot,
  current: string,
): Promise<Candidate[]> {
  const colon = current.lastIndexOf(":");
  if (colon !== -1) {
    const alias = current.slice(0, colon);
    const tree = await reader.tree(alias);
    if (tree === null) return [];
    return pathsOf(tree, slot, current.slice(colon + 1)).map((candidate) => ({
      ...candidate,
      value: `${alias}:${candidate.value}`,
    }));
  }
  const projects = await reader.projects();
  if (projects === null) return [];
  const aliases = projects
    .aliases()
    .filter((alias) => alias.startsWith(current))
    .map(
      (alias): Candidate => ({
        value: `${alias}:`,
        description: `project ${projectPath(projects, alias)}`,
      }),
    );
  return [...pathsOf(projects.local.tree, slot, current), ...aliases];
}

function projectPath(projects: Projects, alias: string): string {
  return projects.local.tree.config.projects[alias] ?? alias;
}

/**
 * The roster, then every other name an open task carries: of the local tree,
 * or of the listed project `alias` names.
 */
async function actorCandidates(
  reader: Reader,
  alias: string | null,
): Promise<Candidate[]> {
  const tree = await reader.tree(alias);
  if (tree === null) return [];
  const out = new Map<string, string | null>();
  for (const [actor, entry] of Object.entries(tree.config.actors)) {
    out.set(actor, entry.description ?? entry.type);
  }
  for (const task of tree.tasks.filter(isOpenTask)) {
    for (const actor of [
      task.frontmatter.assignee,
      task.frontmatter.claimed_by,
    ]) {
      if (actor !== null && !out.has(actor)) out.set(actor, null);
    }
  }
  return [...out].map(([value, description]) => ({ value, description }));
}

/**
 * The events a tree declares, each with its line: the local tree's, or those
 * of the listed project `alias` names.
 */
async function eventCandidates(
  reader: Reader,
  alias: string | null,
): Promise<Candidate[]> {
  const tree = await reader.tree(alias);
  if (tree === null || tree.config.events === null) return [];
  return Object.entries(tree.config.events).map(([value, entry]) => ({
    value,
    description: entry.description,
  }));
}

/**
 * The project's own keys: those `custom_fields` lists, or, when it lists
 * none, every key a task of the tree carries beside the defined ones; the
 * local tree, or the listed project `alias` names.
 */
async function keyCandidates(
  reader: Reader,
  alias: string | null,
): Promise<Candidate[]> {
  const tree = await reader.tree(alias);
  if (tree === null) return [];
  if (tree.config.customFields.length > 0) {
    return tree.config.customFields.map((value) => ({
      value,
      description: "custom_fields",
    }));
  }
  const keys = new Set<string>();
  for (const task of tree.tasks) {
    for (const [key, value] of task.extra) {
      if (value !== undefined) keys.add(key);
    }
  }
  return [...keys].sort().map((value) => ({ value, description: null }));
}

/**
 * The listed project whose events and keys the slot offers: the one the
 * command's task names (`wait backend:x <event>`, `set backend:x <key>=`),
 * or `null` for the local tree.
 */
function targetAlias(typed: Typed): string | null {
  const first = COMMAND_ARGUMENTS[typed.name]?.slots[0];
  const word = typed.positionals[0];
  if (word === undefined || !(first === "open" || first === "live")) {
    return null;
  }
  return splitTaskArgument(word).prefix;
}

/**
 * The listed project whose roster an actor is checked against: the task's
 * for `assign`, `handoff` and a wait's `--by`, the new task's for
 * `new --assign`. `--as` and `--actor` name actors of the local tree.
 */
function actorAlias(typed: Typed, option: string | null): string | null {
  if (option === "--as" || option === "--actor") return null;
  if (typed.name === "new") {
    const word = typed.positionals[0];
    return word === undefined ? null : splitTaskArgument(word).prefix;
  }
  return targetAlias(typed);
}

async function slotCandidates(
  reader: Reader,
  slot: Slot,
  current: string,
  alias: string | null = null,
): Promise<Candidate[]> {
  switch (slot) {
    case "actor":
      return actorCandidates(reader, alias);
    case "scope": {
      // A scope keeps a listing to the local tree: no alias, no project.
      const tree = await reader.tree(null);
      return tree === null ? [] : pathsOf(tree, "movable", current);
    }
    case "level":
      return PRIORITIES.map((value) => ({ value, description: null }));
    case "event":
      return eventCandidates(reader, alias);
    case "hook":
      return HOOK_EVENTS.map((value) => ({ value, description: null }));
    case "key":
      return keyCandidates(reader, alias);
    case "pair":
      return (await keyCandidates(reader, alias)).map((candidate) => ({
        ...candidate,
        value: `${candidate.value}=`,
      }));
    case "alias": {
      const projects = await reader.projects();
      return (projects?.aliases() ?? []).map((value) => ({
        value,
        description: projects === null ? null : projectPath(projects, value),
      }));
    }
    default:
      return pathCandidates(reader, slot, current);
  }
}

function optionCandidates(command: Command, program: Command): Candidate[] {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const owner of command === program ? [program] : [command, program]) {
    for (const option of owner.options) {
      if (option.hidden || option.long === undefined) continue;
      if (seen.has(option.long)) continue;
      seen.add(option.long);
      out.push({ value: option.long, description: option.description });
    }
  }
  out.push({ value: "--help", description: "display help for command" });
  return out;
}

/**
 * The commands beneath `command` that its help shows. The program's own come
 * in the order of the grouped help, each with its line there; a group's
 * subcommands in the order they were registered.
 */
function commandCandidates(command: Command, lines: Map<string, string>) {
  const visible = command
    .createHelp()
    .visibleCommands(command)
    .filter((sub) => command.commands.includes(sub));
  const top = command.parent === null;
  const order = [...lines.keys()];
  const rank = (name: string) =>
    order.includes(name) ? order.indexOf(name) : order.length;
  if (top) visible.sort((a, b) => rank(a.name()) - rank(b.name()));
  // A subcommand the help gives a line of its own is listed there with its
  // command: `events check`.
  const within = top ? "" : `${command.name()} `;
  return visible.map(
    (sub): Candidate => ({
      value: sub.name(),
      description:
        lines.get(`${within}${sub.name()}`) ??
        (sub.summary() || sub.description() || null),
    }),
  );
}

/** Where the tree the words address is looked for. */
export interface LineStart {
  /** `-C <dir>` among the words, against `cwd`; else `cwd` itself. */
  dir: string;
  /** Mirror a linked worktree into the main checkout: only without `-C`. */
  worktree: boolean;
}

/**
 * The directory the words address: the `-C` among them, resolved against
 * `cwd`, where discovery is literal; else `cwd`, mirrored out of a linked
 * worktree unless `cwdIsLiteral` (the call itself carried `-C`).
 */
export function lineStart(
  typed: Typed,
  cwd: string,
  cwdIsLiteral = false,
): LineStart {
  return typed.dir === null
    ? { dir: cwd, worktree: !cwdIsLiteral }
    : { dir: path.resolve(cwd, typed.dir), worktree: false };
}

/** What completes `current` as the value of `option`. */
async function valueCandidates(
  reader: Reader,
  typed: Typed,
  option: Option,
  current: string,
): Promise<Candidate[]> {
  const starting = (candidates: Candidate[]) =>
    candidates.filter((candidate) => candidate.value.startsWith(current));
  const values = OPTION_VALUES[option.long ?? ""];
  if (values === undefined) return [];
  if (typeof values !== "string") {
    return starting(values.map((value) => ({ value, description: null })));
  }
  const alias =
    values === "actor"
      ? actorAlias(typed, option.long ?? null)
      : targetAlias(typed);
  return starting(await slotCandidates(reader, values, current, alias));
}

export interface CompleteOptions {
  /** Where the tree is looked for: `lineStart` of the same words. */
  start: LineStart;
  /**
   * The short line of each top-level command, in the order the help lists
   * them: the order they are offered in, and what is said of each.
   */
  lines?: Map<string, string>;
}

/**
 * The candidates for the last word `typed` read (`readWords` of the command
 * line after `tasks` up to the cursor; the last word is the one being typed,
 * empty after a space). Each starts with what was typed; an empty list
 * leaves the shell silent.
 */
export async function complete(
  program: Command,
  typed: Typed,
  options: CompleteOptions,
): Promise<Candidate[]> {
  const { current } = typed;
  const reader = new Reader(options.start.dir, options.start.worktree);
  const starting = (candidates: Candidate[]) =>
    candidates.filter((candidate) => candidate.value.startsWith(current));

  if (typed.valueOf !== null) {
    return valueCandidates(reader, typed, typed.valueOf, current);
  }
  if (!typed.literal && current.startsWith("--") && current.includes("=")) {
    // `--ids=sh`: the value is completed on its own and offered with its
    // option, the whole word the shell replaces.
    const flag = current.slice(0, current.indexOf("="));
    const option = findOption(typed.command, program, flag);
    if (option === null || !(option.required || option.optional)) return [];
    const values = await valueCandidates(
      reader,
      typed,
      option,
      current.slice(flag.length + 1),
    );
    return values.map((candidate) => ({
      ...candidate,
      value: `${flag}=${candidate.value}`,
    }));
  }
  // After `--` every word is an argument: no option is offered.
  if (!typed.literal && current.startsWith("-")) {
    return starting(optionCandidates(typed.command, program));
  }
  if (typed.command.commands.length > 0 && typed.positionals.length === 0) {
    return starting(
      commandCandidates(typed.command, options.lines ?? new Map()),
    );
  }

  const declared = COMMAND_ARGUMENTS[typed.name];
  if (declared === undefined) return [];
  const index = typed.positionals.length;
  let slot = declared.slots[index] ?? declared.rest;
  if (slot === undefined) return [];
  // `show --archived` and `log --archived` read the archive by full path.
  if (slot === "open" && typed.flags.has("--archived")) slot = "archived";
  return starting(
    await slotCandidates(
      reader,
      slot,
      current,
      slot === "actor" ? actorAlias(typed, null) : targetAlias(typed),
    ),
  );
}
