import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { TaskError } from "../errors.js";
import { errnoCode, writeFileAtomic } from "./fs-utils.js";
import { ACTOR_PATTERN, AGENT_ACTOR } from "./types.js";

/** Claude Code's shared project settings, where its hooks are configured. */
export const SETTINGS_RELATIVE_PATH = path.join(".claude", "settings.json");

/**
 * The actor the hooks act as on a first install, unless `--actor` names
 * another; a refresh keeps the actor of the hooks it finds.
 */
export const DEFAULT_HOOKS_ACTOR = AGENT_ACTOR;

/** The events the hooks attach to, in the order the block lists them. */
export const HOOK_EVENTS = [
  "SessionStart",
  "PostToolUse",
  "Stop",
  "SessionEnd",
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];

/** The command an installed hook runs for its event: `tasks hooks run <Event>`. */
export const HOOK_RUN = "hooks run";

/**
 * The tasks subcommand an older hook of each event ran inline, in a shell
 * line that carried the hook's whole logic. Such a hook is still a tasks
 * hook, kept unless `--force`, and it is what a notice asks to replace.
 */
const LEGACY_SUBCOMMANDS: Record<HookEvent, string> = {
  SessionStart: "mine",
  PostToolUse: "heartbeat",
  Stop: "session-check",
  SessionEnd: "session-end",
};

/**
 * The shell command of each hook, for `actor`: the commands of the harness
 * guide (`apps/docs/content/docs/guides/harness.mdx`) character for
 * character; a test holds the two together.
 *
 * One command of this CLI does the event's work: it reads the harness's
 * JSON on standard input, and what a session start prints, what keeps a
 * claim live and what a turn's end checks are its code, not the line's. So
 * the line is the same in every release, and an upgrade of the CLI changes
 * what a hook does without anyone installing the hooks again.
 *
 * What the line itself guards is the exit code. A `tasks` on `PATH` older
 * than this command answers it with a usage error, exit 2, which the
 * harness reads as a refusal on some events: at the end of a turn it would
 * keep the agent from stopping. Every line therefore ends in `exit 0`, and
 * the one hook that may refuse turns the command's own signal, exit 4 for
 * a claimed task without a resume point, and nothing else, into the
 * harness's blocking code. The actor matches the actor pattern, which
 * admits nothing the shell would read as special.
 */
function hookCommands(actor: string): Record<HookEvent, string> {
  const run = (event: HookEvent): string =>
    `TASKS_ACTOR=${actor} tasks ${HOOK_RUN} ${event}`;
  return {
    SessionStart: `${run("SessionStart")}; exit 0`,
    PostToolUse: `${run("PostToolUse")}; exit 0`,
    Stop: `${run("Stop")}; [ $? -eq 4 ] && exit 2; exit 0`,
    SessionEnd: `${run("SessionEnd")}; exit 0`,
  };
}

/** One command a hook runs, as Claude Code's settings spell it. */
interface CommandHook {
  type: "command";
  command: string;
  timeout?: number;
}

/** An entry of an event: the hooks it runs. No matcher: on every occasion. */
interface HookEntry {
  hooks: CommandHook[];
}

/** The entry the block gives `event`, acting as `actor`. */
function hookEntry(event: HookEvent, actor: string): HookEntry {
  const hook: CommandHook = {
    type: "command",
    command: hookCommands(actor)[event],
  };
  // SessionEnd hooks get 1.5 seconds by default; the block raises this
  // one's budget to ten.
  if (event === "SessionEnd") hook.timeout = 10;
  return { hooks: [hook] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The hooks an entry runs; none for an entry of any other shape. */
function hooksOf(entry: unknown): unknown[] {
  return isRecord(entry) && Array.isArray(entry.hooks) ? entry.hooks : [];
}

/** How a tasks hook is written: for this CLI to run, or as an older one wrote it. */
export type HookForm = "run" | "legacy";

/** Stands for what a substitution yields: no word of a command is it. */
const SUBSTITUTED = "\0";

/** Words before the program that leave the next word in command position. */
const RESERVED_LEADERS = new Set(["then", "do"]);

/**
 * The simple commands of a shell line, each as its words with the quotes
 * removed, those inside a command substitution (`$(…)`, a backtick)
 * included, as `sh` would run them. What a substitution yields counts as
 * a word that matches nothing, and text inside quotes is a word, never a
 * command. It reads enough of the shell's grammar to find who a command
 * runs, no more: in doubt a command is somebody else's.
 *
 * `null` when the line holds text the shell does not run that this reader
 * would take for commands: a here-document (`<<`, `<<-`, outside quotes,
 * anywhere, a substitution included), whose body is the input of a command
 * and would read here as lines of commands. Such a line is nobody's hook
 * this reader can vouch for. A here-string (`<<<`) is one word and reads.
 */
function simpleCommands(line: string): string[][] | null {
  const commands: string[][] = [];
  let at = 0;
  let readable = true;

  /** Read up to `stop` (or the end), collecting the commands met; returns after it. */
  const sequence = (stop: ")" | "`" | null): void => {
    let words: string[] = [];
    let word: string | null = null;
    let redirected = false;
    const endWord = (): void => {
      if (word !== null) {
        if (redirected) redirected = false;
        else words.push(word);
      }
      word = null;
    };
    const endCommand = (): void => {
      endWord();
      while (words.length > 0 && RESERVED_LEADERS.has(words[0]!)) {
        words.shift();
      }
      if (words.length > 0) commands.push(words);
      words = [];
      redirected = false;
    };
    const substitution = (close: ")" | "`"): void => {
      sequence(close);
      word = (word ?? "") + SUBSTITUTED;
    };
    while (at < line.length) {
      const char = line[at]!;
      if (char === stop) {
        at += 1;
        endCommand();
        return;
      }
      if (char === "\\") {
        if (at + 1 < line.length && line[at + 1] !== "\n") {
          word = (word ?? "") + line[at + 1];
        }
        at += 2;
      } else if (char === "'") {
        const end = line.indexOf("'", at + 1);
        const close = end === -1 ? line.length : end;
        word = (word ?? "") + line.slice(at + 1, close);
        at = close + 1;
      } else if (char === '"') {
        word ??= "";
        at += 1;
        while (at < line.length && line[at] !== '"') {
          const inner = line[at]!;
          if (inner === "\\" && at + 1 < line.length) {
            word += line[at + 1];
            at += 2;
          } else if (inner === "$" && line[at + 1] === "(") {
            at += 2;
            substitution(")");
          } else if (inner === "`") {
            at += 1;
            substitution("`");
          } else {
            word += inner;
            at += 1;
          }
        }
        at += 1;
      } else if (char === "$" && line[at + 1] === "(") {
        at += 2;
        substitution(")");
      } else if (char === "$" && line[at + 1] === "{") {
        const end = line.indexOf("}", at);
        const close = end === -1 ? line.length : end + 1;
        word = (word ?? "") + line.slice(at, close);
        at = close;
      } else if (char === "`") {
        at += 1;
        substitution("`");
      } else if (char === "#" && word === null) {
        while (at < line.length && line[at] !== "\n") at += 1;
      } else if (";&|()\n".includes(char)) {
        endCommand();
        at += 1;
      } else if (char === "<" || char === ">") {
        if (line.startsWith("<<", at) && line[at + 2] !== "<") readable = false;
        // A redirection: its file descriptor and its target are no words.
        if (word !== null && /^\d+$/.test(word)) word = null;
        endWord();
        while (at < line.length && "<>&|".includes(line[at]!)) at += 1;
        redirected = true;
      } else if (char === " " || char === "\t") {
        endWord();
        at += 1;
      } else {
        word = (word ?? "") + char;
        at += 1;
      }
    }
    endCommand();
  };

  sequence(null);
  return readable ? commands : null;
}

/** The words after `tasks` when a simple command runs this CLI, else `null`. */
function tasksArguments(words: string[]): string[] | null {
  let at = 0;
  while (at < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[at]!)) {
    at += 1;
  }
  const skipOptions = (): void => {
    while (at < words.length && words[at]!.startsWith("-")) at += 1;
  };
  const program = words[at];
  if (program === undefined) return null;
  at += 1;
  if (program === "tasks" || program.endsWith("/tasks")) {
    return words.slice(at);
  }
  if (program === "pnpm") {
    skipOptions();
    if (words[at] !== "exec") return null;
    at += 1;
  } else if (!["npx", "yarn", "bunx"].includes(program)) {
    return null;
  }
  skipOptions();
  const name = words[at];
  if (name === "tasks" || /^@speekl\/tasks(?:@[^\s/]+)?$/.test(name ?? "")) {
    return words.slice(at + 1);
  }
  return null;
}

/**
 * The form of a hook of `event`, or `null` when it is no tasks hook: one
 * that runs `tasks hooks run <Event>`, or one of an older install that runs
 * the event's subcommand inline (`tasks mine`, `tasks heartbeat`). Only an
 * invocation counts: `tasks` in command position, after any assignments,
 * reached by name, through a path (`./node_modules/.bin/tasks`) or a
 * package runner (`npx @speekl/tasks`, `pnpm exec tasks`), as the guide's
 * adjustments write it. A hook that merely prints the words is somebody
 * else's.
 */
function hookForm(event: HookEvent, hook: unknown): HookForm | null {
  if (!isRecord(hook) || typeof hook.command !== "string") return null;
  let form: HookForm | null = null;
  // A line this reader cannot read whole is never taken for a tasks hook:
  // not as installed, so an install adds its own beside it, and not as
  // replaceable, so `--force` leaves it.
  for (const words of simpleCommands(hook.command) ?? []) {
    const args = tasksArguments(words);
    if (args === null) continue;
    if (args[0] === "hooks" && args[1] === "run" && args[2] === event) {
      return "run";
    }
    if (args[0] === LEGACY_SUBCOMMANDS[event]) form = "legacy";
  }
  return form;
}

function isTasksHook(event: HookEvent, hook: unknown): boolean {
  return hookForm(event, hook) !== null;
}

function holdsTasksHook(
  event: HookEvent,
  entry: unknown,
): entry is Record<string, unknown> {
  return hooksOf(entry).some((hook) => isTasksHook(event, hook));
}

/**
 * The entries of `event` with its tasks hook in place, or `null` when they
 * stay as they are. A missing tasks hook is appended after the entries
 * already there. One that is present is kept, whatever its text, unless
 * `force`; then the documented entry takes the place of the first entry
 * holding a tasks hook, and the event's other tasks hooks go. A hook that
 * shares an entry with a tasks hook stays in that entry; an entry left with
 * nothing to run goes.
 */
function mergeEvent(
  event: HookEvent,
  entries: unknown[] | undefined,
  documented: HookEntry,
  force: boolean,
): unknown[] | null {
  if (entries === undefined) return [documented];
  const owned = entries.filter((entry) => holdsTasksHook(event, entry));
  if (owned.length === 0) return [...entries, documented];
  if (!force) return null;
  if (owned.length === 1 && isDeepStrictEqual(owned[0], documented)) {
    return null;
  }

  const merged: unknown[] = [];
  let placed = false;
  for (const entry of entries) {
    if (!holdsTasksHook(event, entry)) {
      merged.push(entry);
      continue;
    }
    if (!placed) {
      merged.push(documented);
      placed = true;
    }
    const others = hooksOf(entry).filter((hook) => !isTasksHook(event, hook));
    if (others.length > 0) merged.push({ ...entry, hooks: others });
  }
  return merged;
}

/** A settings file this command will not edit; nothing is written. */
function refused(
  file: string,
  problem: string,
  details: Record<string, unknown> = {},
): TaskError {
  return TaskError.usage(
    `${file}: ${problem}. Nothing was changed; fix the file, then run \`tasks hooks install\` again.`,
    { file, ...details },
  );
}

/** The settings as a JSON object, `null` when the file does not exist. */
async function readSettings(
  file: string,
): Promise<Record<string, unknown> | null> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (err) {
    switch (errnoCode(err)) {
      case "ENOENT":
        return null;
      case "EISDIR":
        throw refused(file, "is a directory, not a settings file");
      case "ENOTDIR":
        throw refused(file, `${path.dirname(file)} is not a directory`);
      default:
        throw err;
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw refused(file, `is not valid JSON (${reason})`);
  }
  if (!isRecord(parsed)) throw refused(file, "does not hold a JSON object");
  return parsed;
}

export interface HooksInstallResult {
  /** False when every event already had its tasks hook: nothing was written. */
  installed: boolean;
  file: string;
  /** The actor the hooks this run writes act as. */
  actor: string;
  /** The events whose tasks hook this run added or replaced. */
  written: HookEvent[];
  /** The events whose tasks hook was already there and was left as it was. */
  kept: HookEvent[];
  skippedReason?: "exists";
}

/**
 * The events whose tasks hook is written in each form, in block order: for
 * a notice that asks to replace the hooks an older install left. A settings
 * file that is absent or does not read holds none: saying what is wrong
 * with it is `hooks install`'s to do, not a reading command's.
 */
export async function installedHookForms(
  projectRoot: string,
): Promise<Record<HookForm, HookEvent[]>> {
  const forms: Record<HookForm, HookEvent[]> = { run: [], legacy: [] };
  let hooks: unknown;
  try {
    hooks = (await readSettings(path.join(projectRoot, SETTINGS_RELATIVE_PATH)))
      ?.hooks;
  } catch {
    return forms;
  }
  if (!isRecord(hooks)) return forms;
  for (const event of HOOK_EVENTS) {
    const entries = hooks[event];
    const found = new Set(
      (Array.isArray(entries) ? entries : []).flatMap((entry) =>
        hooksOf(entry).flatMap((hook) => hookForm(event, hook) ?? []),
      ),
    );
    for (const form of found) forms[form].push(event);
  }
  return forms;
}

/** The tasks hooks a settings file already holds, and the actor they name. */
export interface InstalledHooks {
  /** A tasks hook of some event is in the file. */
  installed: boolean;
  /**
   * The `TASKS_ACTOR=` of the first tasks hook that names one as a complete
   * literal, quoted or not, events in block order; `null` when none does (a
   * computed name, `review${ROLE}`, is no literal).
   */
  actor: string | null;
  /** The events without a tasks hook, which an install would add. */
  missing: HookEvent[];
}

/** Every `TASKS_ACTOR=` assignment of a command: quoted, or up to a break. */
const ACTOR_ASSIGNMENT = /TASKS_ACTOR=(?:"([^"]*)"|'([^']*)'|([^\s;]*))/g;

/** The actor a command names as a complete literal, or `null`. */
function literalActor(command: string): string | null {
  for (const match of command.matchAll(ACTOR_ASSIGNMENT)) {
    const literal = match[1] ?? match[2] ?? match[3] ?? "";
    if (ACTOR_PATTERN.test(literal)) return literal;
  }
  return null;
}

/**
 * What `hooks install` acts as when `--actor` is not given: the actor the
 * hooks already in the file act as, so a refresh after an upgrade
 * (`--force`) does not turn hooks installed for one actor into hooks for the
 * default. A refresh of hooks that name no actor leaves the choice to
 * `--actor`.
 */
export async function installedHooksActor(
  projectRoot: string,
): Promise<InstalledHooks> {
  const settings = await readSettings(
    path.join(projectRoot, SETTINGS_RELATIVE_PATH),
  );
  const hooks = settings?.hooks;
  const missing: HookEvent[] = [];
  let actor: string | null = null;
  if (isRecord(hooks)) {
    for (const event of HOOK_EVENTS) {
      const entries = hooks[event];
      const own = Array.isArray(entries)
        ? entries.flatMap((entry) =>
            hooksOf(entry).filter((hook) => isTasksHook(event, hook)),
          )
        : [];
      if (own.length === 0) missing.push(event);
      for (const hook of own) {
        if (actor !== null || !isRecord(hook)) continue;
        actor = literalActor(String(hook.command));
      }
    }
  } else {
    missing.push(...HOOK_EVENTS);
  }
  return { installed: missing.length < HOOK_EVENTS.length, actor, missing };
}

/**
 * The actor the installed SessionStart hook gives a session: the one
 * complete literal that every tasks hook of that event names. `null` where
 * the event has no tasks hook, where one names no literal actor, or where
 * two name different ones: whom the session acts as cannot then be said.
 */
export async function sessionStartActor(
  projectRoot: string,
): Promise<string | null> {
  const settings = await readSettings(
    path.join(projectRoot, SETTINGS_RELATIVE_PATH),
  );
  const hooks = settings?.hooks;
  if (!isRecord(hooks)) return null;
  const entries = hooks.SessionStart;
  if (!Array.isArray(entries)) return null;
  const actors = new Set(
    entries
      .flatMap((entry) => hooksOf(entry))
      .filter((hook) => isTasksHook("SessionStart", hook))
      .map((hook) =>
        isRecord(hook) ? literalActor(String(hook.command)) : null,
      ),
  );
  if (actors.size !== 1) return null;
  return [...actors][0] ?? null;
}

/**
 * Install the harness hooks into `<projectRoot>/.claude/settings.json`, the
 * file and its directory created when absent. Everything else the file
 * holds — other settings, other events, other entries of the same events —
 * is kept where it is. An event that already has a tasks hook keeps it, so
 * a local edit survives; `force` replaces it with the documented entry.
 *
 * When nothing is to change the file is not touched, its formatting
 * included; otherwise it is rewritten with two-space indentation.
 */
export async function installHooks(
  projectRoot: string,
  options: { actor: string; force?: boolean },
): Promise<HooksInstallResult> {
  const { actor } = options;
  const file = path.join(projectRoot, SETTINGS_RELATIVE_PATH);
  const settings = (await readSettings(file)) ?? {};
  const hooks = settings.hooks === undefined ? {} : settings.hooks;
  if (!isRecord(hooks)) {
    throw refused(file, '"hooks" is not an object of events', {
      key: "hooks",
    });
  }

  const written: HookEvent[] = [];
  const kept: HookEvent[] = [];
  for (const event of HOOK_EVENTS) {
    const entries = hooks[event];
    if (entries !== undefined && !Array.isArray(entries)) {
      throw refused(file, `"hooks.${event}" is not a list of entries`, {
        key: `hooks.${event}`,
      });
    }
    const merged = mergeEvent(
      event,
      entries,
      hookEntry(event, actor),
      options.force === true,
    );
    if (merged === null) {
      kept.push(event);
    } else {
      hooks[event] = merged;
      written.push(event);
    }
  }

  if (written.length === 0) {
    return {
      installed: false,
      file,
      actor,
      written,
      kept,
      skippedReason: "exists",
    };
  }
  settings.hooks = hooks;
  await writeFileAtomic(file, `${JSON.stringify(settings, null, 2)}\n`);
  return { installed: true, file, actor, written, kept };
}
