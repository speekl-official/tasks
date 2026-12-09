import fs from "node:fs/promises";
import path from "node:path";

import yaml from "js-yaml";

import { TaskError } from "../errors.js";
import { findProject } from "./discovery.js";
import { yamlScalar } from "./frontmatter.js";
import { errnoCode, isDirectory } from "./fs-utils.js";
import { isMachineBoundPath, isTaskPath } from "./ids.js";
import type { ActorEntry, ActorType, EventEntry } from "./types.js";
import {
  ACTOR_PATTERN,
  ACTOR_TYPES,
  AGENT_ACTOR,
  CONFIG_FILENAME,
  CONVENTION_VERSION,
  DEFAULT_SESSION_TIMEOUT_MINUTES,
  FRONTMATTER_KEYS,
  SEGMENT_PATTERN,
  WAITS_KEY,
} from "./types.js";

export interface Config {
  version: 2;
  /** Default query scope, a group or task path; never limits addressing. */
  scope: string | null;
  sessionTimeoutMinutes: number;
  /** Days after which a resolved task is expected to be archived; `null` unset. */
  archiveResolvedAfterDays: number | null;
  /**
   * Actor → its type and one-line description, in configured order: the
   * roster of who tasks may be assigned to. Has no prototype.
   */
  actors: Record<string, ActorEntry>;
  /**
   * The tree's owners, in configured order: people who may write to any task
   * that no live or unknown claim protects, whoever it is assigned to. Empty
   * when the tree names none, and then the rules are the ones without them.
   */
  owners: string[];
  /**
   * Name → path relative to the project root, a directory or a file, inside
   * the repository or beside it: where the project's documentation lives,
   * which an agent brings up to date before `done`. Has no prototype.
   */
  docs: Record<string, string>;
  /**
   * The outside events the tree's tasks may wait for, by name, in configured
   * order: each with its rule in plain words, where that rule is written
   * and, for a checked event, the project's command that tells whether it
   * has happened. `null` when the tree has no `events:` key, and then no
   * task of it waits; a key with no entry still declares, so that emptying
   * the list never releases a waiting task. Has no prototype.
   */
  events: Record<string, EventEntry> | null;
  /**
   * The frontmatter keys of the project's own that its manifests may carry
   * beside the ten the convention defines, in configured order. Empty when
   * none is declared: an undefined key is then a validation warning; once any
   * is declared, a key outside the list is an error and a listed one is not
   * reported.
   */
  customFields: string[];
  /** Alias → path relative to the project root. Has no prototype. */
  projects: Record<string, string>;
}

/** What `loadConfig` returns for a v1 tree when the caller allows one. */
export interface V1Config {
  version: 1;
}

export type TreeVersion =
  | { kind: "v2"; config: Config }
  | { kind: "v1" }
  | { kind: "unsupported"; version: number };

export interface LoadConfigOptions {
  /** Return `{ version: 1 }` for a v1 tree instead of refusing it. */
  allowV1?: boolean;
}

export const CONFIG_KEYS = [
  "version",
  "scope",
  "session_timeout_minutes",
  "archive_resolved_after_days",
  "actors",
  "owners",
  "docs",
  "events",
  "custom_fields",
  "projects",
] as const;

/** A project's own frontmatter key: a plain YAML key, as `task.md` holds it. */
export const CUSTOM_FIELD_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;

const V1_KEY_HINTS: Record<string, string> = {
  active_phase: "; v2 calls it `scope`",
  statuses: "; the v2 lifecycle is fixed",
  roles: "; the v2 lifecycle is fixed",
  transitions: "; the v2 lifecycle is fixed",
};

export function defaultConfig(): Config {
  return {
    version: CONVENTION_VERSION,
    scope: null,
    sessionTimeoutMinutes: DEFAULT_SESSION_TIMEOUT_MINUTES,
    archiveResolvedAfterDays: null,
    actors: Object.create(null) as Record<string, ActorEntry>,
    owners: [],
    docs: Object.create(null) as Record<string, string>,
    events: null,
    customFields: [],
    projects: Object.create(null) as Record<string, string>,
  };
}

/** The configured path of `alias`, without reaching into the prototype. */
export function projectPathOf(
  config: Config,
  alias: string,
): string | undefined {
  return Object.hasOwn(config.projects, alias)
    ? config.projects[alias]
    : undefined;
}

/* ------------------------------------------------------------------------ */
/* Parsing                                                                  */
/* ------------------------------------------------------------------------ */

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return "a list";
  if (typeof value === "object") return "a mapping";
  return String(value);
}

function invalid(file: string, message: string, key?: string): TaskError {
  return TaskError.usage(`${file}: ${message}`, {
    file,
    ...(key === undefined ? {} : { key }),
  });
}

/**
 * One `name: path` entry of `docs` or `projects`: the name a segment, the
 * path relative to the project root, so it resolves in every clone.
 */
function relativeEntry(
  file: string,
  key: "docs" | "projects",
  nameNoun: string,
  noun: string,
  name: string,
  target: unknown,
): string {
  if (!SEGMENT_PATTERN.test(name)) {
    throw invalid(
      file,
      `${nameNoun} "${name}" must match ${SEGMENT_PATTERN.source}.`,
      key,
    );
  }
  if (typeof target !== "string" || target.length === 0) {
    throw invalid(
      file,
      `${noun} "${name}" must map to a relative path, got ${describe(target)}.`,
      key,
    );
  }
  if (isMachineBoundPath(target)) {
    throw invalid(
      file,
      `${noun} "${name}" maps to the absolute path "${target}"; use a path relative to the project root, so it resolves in every clone.`,
      key,
    );
  }
  return target;
}

/** The scalar types the JSON schema gives a plain or a tagged scalar. */
const TYPING_TAGS = ["null", "bool", "int", "float"] as const;

/** Begins, and divides, the mark the as-written read leaves on a scalar. */
const WRITTEN_MARK = "\0";

/**
 * The failsafe schema, which gives no scalar a type, made to say how each
 * scalar is written: a plain one (`007`) and one under a tag of the JSON
 * schema (`!!int 007`) come back as their text behind a mark that names the
 * typing YAML would apply, and a quoted one (or one under `!!str`) comes
 * back as its text alone. The tags are known to it for that, so an
 * `!!int 30` anywhere in the file does not put the names out of reach.
 */
const AS_WRITTEN_SCHEMA = yaml.FAILSAFE_SCHEMA.extend({
  implicit: [
    new yaml.Type("tag:agenttasks.dev,2026:plain", {
      kind: "scalar",
      resolve: () => true,
      construct: (text: string) => `${WRITTEN_MARK}${WRITTEN_MARK}${text}`,
    }),
  ],
  explicit: TYPING_TAGS.map(
    (type) =>
      new yaml.Type(`tag:yaml.org,2002:${type}`, {
        kind: "scalar",
        construct: (text: string) =>
          `${WRITTEN_MARK}${type}${WRITTEN_MARK}${text ?? ""}`,
      }),
  ),
});

/** A key of a mapping as the file writes it. */
interface WrittenKey {
  /** The scalar's text. */
  text: string;
  /**
   * What YAML reads it by: `""` for a plain scalar, which it types by its
   * look; the tag for a tagged one (`int`); `null` for a string, quoted or
   * under `!!str`, which it leaves as it is.
   */
  typing: string | null;
}

function writtenKey(key: string): WrittenKey {
  if (!key.startsWith(WRITTEN_MARK)) return { text: key, typing: null };
  const cut = key.indexOf(WRITTEN_MARK, 1);
  return { text: key.slice(cut + 1), typing: key.slice(1, cut) };
}

/** The names of the two mappings whose keys are names, as written. */
interface WrittenNames {
  actors: WrittenKey[];
  events: WrittenKey[];
}

/**
 * The keys of `actors:` and `events:` as the file writes them, before YAML
 * typing: `007` or `True` reads as a number or a boolean under the JSON
 * schema and comes back as `7` or `true`, a name nobody typed. Each key is
 * read from its own place in its own mapping, so that nothing else decides
 * whether a name is checked: not a tag or two like-looking keys elsewhere
 * in the file, and not a quoted `"007"` beside the plain one. Keys that
 * read alike are not this read's to refuse (`json`): the typed read has
 * refused them already or told them apart. A file whose keys cannot be read
 * this way is refused: a name that cannot be checked is not taken on trust.
 */
function writtenNames(source: string, file: string): WrittenNames {
  let raw: unknown;
  try {
    raw = yaml.load(source, { schema: AS_WRITTEN_SCHEMA, json: true });
  } catch (err) {
    const reason = err instanceof yaml.YAMLException ? err.reason : String(err);
    throw invalid(
      file,
      `its keys cannot be read as they are written, so the names of actors and events cannot be checked: ${reason}.`,
    );
  }
  const names: WrittenNames = { actors: [], events: [] };
  if (!isMapping(raw)) return names;
  for (const [key, value] of Object.entries(raw)) {
    const name = writtenKey(key).text;
    if ((name === "actors" || name === "events") && isMapping(value)) {
      names[name] = Object.keys(value).map(writtenKey);
    }
  }
  return names;
}

/**
 * The name YAML makes of a key: the text itself, unless it is written plain
 * or under a typing tag and reads as a number, a boolean or null, which
 * then comes back in that value's own spelling (`007` as `7`).
 */
function readsAs(key: WrittenKey): string {
  if (key.typing === null) return key.text;
  let value: unknown;
  try {
    value = yaml.load(
      key.typing === "" ? key.text : `!!${key.typing} ${key.text}`,
      { schema: yaml.JSON_SCHEMA },
    );
  } catch {
    return key.text;
  }
  return typeof value === "number" ||
    typeof value === "boolean" ||
    value === null
    ? String(value)
    : key.text;
}

/** Whether YAML, by its default schema, reads `text` as a number. */
function readsAsNumber(text: string): boolean {
  try {
    return typeof yaml.load(text) === "number";
  } catch {
    return false;
  }
}

/**
 * Refuse what the convention does not take for the name of an event. A name
 * YAML reads as a number comes back spelt otherwise (`001` as `1`) and, as a
 * number-like key, moved ahead of the others; quoted it would keep its
 * spelling in this file and lose it in the next one written by hand, so it
 * is refused either way.
 */
function assertEventName(file: string, name: string): void {
  if (readsAsNumber(name)) {
    const example = SEGMENT_PATTERN.test(name) ? ` (pr-${name})` : "";
    throw invalid(
      file,
      `event "${name}" is read by YAML as a number, which would change its spelling and its place in the list: begin the name with a letter${example}.`,
      "events",
    );
  }
  if (!SEGMENT_PATTERN.test(name)) {
    throw invalid(
      file,
      `event "${name}" must match ${SEGMENT_PATTERN.source}.`,
      "events",
    );
  }
}

/** `person`, unless the name is the agent's by convention. */
export function defaultActorType(actor: string): ActorType {
  return actor === AGENT_ACTOR ? "agent" : "person";
}

function isActorType(value: unknown): value is ActorType {
  return typeof value === "string" && ACTOR_TYPES.includes(value as ActorType);
}

/** A one-line description, trimmed; `null` for nothing. */
function actorDescription(
  file: string,
  actor: string,
  value: unknown,
): string | null {
  if (value !== null && value !== undefined && typeof value !== "string") {
    throw invalid(
      file,
      `actor "${actor}" must carry a one-line description or nothing, got ${describe(value)}.`,
      "actors",
    );
  }
  const line = value?.trim() ?? "";
  if (/[\r\n]/.test(line)) {
    throw invalid(
      file,
      `actor "${actor}" must carry a one-line description, got several lines.`,
      "actors",
    );
  }
  return line === "" ? null : line;
}

/**
 * The value of an `actors:` entry: a description or nothing (the common
 * form, a person unless the name is `agent`), or a mapping with `type` and
 * `description` for an agent under another name.
 */
function actorEntry(file: string, actor: string, value: unknown): ActorEntry {
  if (!isMapping(value)) {
    return {
      type: defaultActorType(actor),
      description: actorDescription(file, actor, value),
    };
  }
  for (const key of Object.keys(value)) {
    if (key !== "type" && key !== "description") {
      throw invalid(
        file,
        `actor "${actor}" has an unknown key "${key}"; an actor carries type and description.`,
        "actors",
      );
    }
  }
  const type = value.type ?? defaultActorType(actor);
  if (!isActorType(type)) {
    throw invalid(
      file,
      `actor "${actor}" has type ${describe(value.type)}; expected ${ACTOR_TYPES.join(" or ")}.`,
      "actors",
    );
  }
  return {
    type,
    description: actorDescription(file, actor, value.description),
  };
}

/** One line of text under `key` of the event `name`, trimmed; `null` for nothing. */
function eventLine(
  file: string,
  name: string,
  key: "description" | "check",
  value: unknown,
): string | null {
  const what =
    key === "description"
      ? "a one-line description or nothing"
      : "a command on one line";
  if (value !== null && value !== undefined && typeof value !== "string") {
    throw invalid(
      file,
      `event "${name}" must carry ${what}${key === "check" ? " as its check" : ""}, got ${describe(value)}.`,
      "events",
    );
  }
  const line = value?.trim() ?? "";
  if (/[\r\n]/.test(line)) {
    throw invalid(
      file,
      `event "${name}" must carry ${what}${key === "check" ? " as its check" : ""}, got several lines.`,
      "events",
    );
  }
  return line === "" ? null : line;
}

/**
 * The value of an `events:` entry: a description or nothing (the common
 * form), or a mapping with `description`, `rule` (where the local rule is
 * written, relative to the project root) and `check` (the project's command
 * that tells whether the event has happened).
 */
function eventEntry(file: string, name: string, value: unknown): EventEntry {
  if (!isMapping(value)) {
    return {
      description: eventLine(file, name, "description", value),
      rule: null,
      check: null,
    };
  }
  for (const key of Object.keys(value)) {
    if (key !== "description" && key !== "rule" && key !== "check") {
      throw invalid(
        file,
        `event "${name}" has an unknown key "${key}"; an event carries description, rule and check.`,
        "events",
      );
    }
  }
  const rule = value.rule;
  if (rule !== undefined && rule !== null) {
    if (typeof rule !== "string" || rule.length === 0) {
      throw invalid(
        file,
        `event "${name}" must name its rule by a relative path, got ${describe(rule)}.`,
        "events",
      );
    }
    if (isMachineBoundPath(rule)) {
      throw invalid(
        file,
        `event "${name}" names its rule by the absolute path "${rule}"; use a path relative to the project root, so it resolves in every clone.`,
        "events",
      );
    }
  }
  return {
    description: eventLine(file, name, "description", value.description),
    rule: typeof rule === "string" ? rule : null,
    check: eventLine(file, name, "check", value.check),
  };
}

function parseV2(
  doc: Record<string, unknown>,
  file: string,
  written: WrittenNames,
): Config {
  for (const key of Object.keys(doc)) {
    if (!(CONFIG_KEYS as readonly string[]).includes(key)) {
      throw invalid(
        file,
        `unknown key "${key}"${V1_KEY_HINTS[key] ?? ""}. The keys of a v2 config.yml are ${CONFIG_KEYS.join(", ")}.`,
        key,
      );
    }
  }

  const config = defaultConfig();

  // An optional key set to null reads as absent: `projects:` with every alias
  // commented out is an ordinary editing state, not an error.
  const scope = doc.scope;
  if (scope !== undefined && scope !== null) {
    if (typeof scope !== "string" || !isTaskPath(scope)) {
      throw invalid(
        file,
        `scope must be a group or task path such as auth-rework, got ${describe(scope)}.`,
        "scope",
      );
    }
    config.scope = scope;
  }

  const timeout = doc.session_timeout_minutes;
  if (timeout !== undefined && timeout !== null) {
    if (
      typeof timeout !== "number" ||
      !Number.isInteger(timeout) ||
      timeout < 1
    ) {
      throw invalid(
        file,
        `session_timeout_minutes must be an integer of at least 1, got ${describe(timeout)}.`,
        "session_timeout_minutes",
      );
    }
    config.sessionTimeoutMinutes = timeout;
  }

  const archiveAfter = doc.archive_resolved_after_days;
  if (archiveAfter !== undefined && archiveAfter !== null) {
    if (
      typeof archiveAfter !== "number" ||
      !Number.isInteger(archiveAfter) ||
      archiveAfter < 1
    ) {
      throw invalid(
        file,
        `archive_resolved_after_days must be an integer of at least 1, got ${describe(archiveAfter)}.`,
        "archive_resolved_after_days",
      );
    }
    config.archiveResolvedAfterDays = archiveAfter;
  }

  const actors = doc.actors;
  if (actors !== undefined && actors !== null) {
    if (!isMapping(actors)) {
      throw invalid(
        file,
        `actors must be a mapping of actor to a one-line description (alice: maintainer), got ${describe(actors)}.`,
        "actors",
      );
    }
    for (const [actor, value] of Object.entries(actors)) {
      if (!ACTOR_PATTERN.test(actor)) {
        throw invalid(
          file,
          `actor "${actor}" must match ${ACTOR_PATTERN.source} (letters, digits and . _ @ + -, no spaces).`,
          "actors",
        );
      }
      config.actors[actor] = actorEntry(file, actor, value);
    }
    // A name is judged as it is written, key by key: one YAML reads in
    // another spelling is a name nobody typed.
    for (const key of written.actors) {
      if (readsAs(key) !== key.text) {
        throw invalid(
          file,
          `actor "${key.text}" is read by YAML as a number, a boolean or null, not as a name; quote it ("${key.text}").`,
          "actors",
        );
      }
    }
  }

  const owners = doc.owners;
  if (owners !== undefined && owners !== null) {
    if (!Array.isArray(owners)) {
      throw invalid(
        file,
        `owners must be a list of actors ([alice]): the people who may write to any task no live claim protects, got ${describe(owners)}.`,
        "owners",
      );
    }
    const roster = Object.keys(config.actors);
    for (const owner of owners) {
      if (typeof owner !== "string") {
        throw invalid(
          file,
          `owners entry ${describe(owner)} is read by YAML as a number, a boolean, null or a collection, not as a name; an owner is an actor, quoted when YAML would take it for something else.`,
          "owners",
        );
      }
      if (!ACTOR_PATTERN.test(owner)) {
        throw invalid(
          file,
          `owner "${owner}" must match ${ACTOR_PATTERN.source} (letters, digits and . _ @ + -, no spaces).`,
          "owners",
        );
      }
      if (config.owners.includes(owner)) {
        throw invalid(file, `owners lists "${owner}" twice.`, "owners");
      }
      if (roster.length > 0 && !Object.hasOwn(config.actors, owner)) {
        throw invalid(
          file,
          `owner "${owner}" is not listed under actors: (${roster.join(", ")}); an owner is one of the tree's actors.`,
          "owners",
        );
      }
      if (owner === AGENT_ACTOR) {
        // The name is the coding agent's by convention, so it is refused
        // whatever type the roster declares for it.
        throw invalid(
          file,
          `owner "${owner}" is an agent: the name is the coding agent's by convention, whatever type the roster gives it, and an owner is a person. Name the person who owns the tree instead.`,
          "owners",
        );
      }
      const type = Object.hasOwn(config.actors, owner)
        ? config.actors[owner]!.type
        : defaultActorType(owner);
      if (type === "agent") {
        // An agent owner would lift the lock a hand-off to a person puts on
        // the agent, which the convention keeps on purpose.
        throw invalid(
          file,
          `owner "${owner}" is an agent; an owner is a person. A task handed to a person stays out of an agent's reach, and an agent among the owners would undo that.`,
          "owners",
        );
      }
      config.owners.push(owner);
    }
  }

  const docs = doc.docs;
  if (docs !== undefined && docs !== null) {
    if (!isMapping(docs)) {
      throw invalid(
        file,
        `docs must be a mapping of name to relative path (engineering: docs/engineering), got ${describe(docs)}.`,
        "docs",
      );
    }
    for (const [name, target] of Object.entries(docs)) {
      config.docs[name] = relativeEntry(
        file,
        "docs",
        "docs name",
        "docs location",
        name,
        target,
      );
    }
  }

  // Unlike every other optional key, `events` declares by being there: with
  // every entry commented out it is null, and the tasks that wait must go
  // on waiting, so only the absence of the key switches waits off.
  if (Object.hasOwn(doc, "events")) {
    const events = doc.events;
    config.events = Object.create(null) as Record<string, EventEntry>;
    // A name is judged as it is written: YAML gives `True` or `~` another
    // spelling, one that would pass.
    for (const key of written.events) assertEventName(file, key.text);
    if (events !== null && events !== undefined) {
      if (!isMapping(events)) {
        throw invalid(
          file,
          `events must be a mapping of event to a one-line description (landing: the change is merged), got ${describe(events)}.`,
          "events",
        );
      }
      for (const [name, value] of Object.entries(events)) {
        // And as it is read: a number is one under either spelling.
        assertEventName(file, name);
        config.events[name] = eventEntry(file, name, value);
      }
    }
  }

  const customFields = doc.custom_fields;
  if (customFields !== undefined && customFields !== null) {
    if (!Array.isArray(customFields)) {
      throw invalid(
        file,
        `custom_fields must be a list of the project's own frontmatter key names ([review_ticket, estimate_days]), got ${describe(customFields)}.`,
        "custom_fields",
      );
    }
    for (const name of customFields) {
      if (typeof name !== "string" || !CUSTOM_FIELD_PATTERN.test(name)) {
        throw invalid(
          file,
          `custom_fields entry ${describe(name)} is not a key name: letters, digits, _ and -, starting with a letter or _.`,
          "custom_fields",
        );
      }
      if ((FRONTMATTER_KEYS as readonly string[]).includes(name)) {
        throw invalid(
          file,
          `custom_fields names "${name}", a field the convention defines; list only the project's own keys.`,
          "custom_fields",
        );
      }
      if (name === WAITS_KEY && config.events !== null) {
        throw invalid(
          file,
          `custom_fields names "${name}", which is a field of the convention in a tree that declares events; list only the project's own keys.`,
          "custom_fields",
        );
      }
      if (config.customFields.includes(name)) {
        throw invalid(
          file,
          `custom_fields lists "${name}" twice.`,
          "custom_fields",
        );
      }
      config.customFields.push(name);
    }
  }

  const projects = doc.projects;
  if (projects !== undefined && projects !== null) {
    if (!isMapping(projects)) {
      throw invalid(
        file,
        `projects must be a mapping of alias to relative path, got ${describe(projects)}.`,
        "projects",
      );
    }
    for (const [alias, target] of Object.entries(projects)) {
      config.projects[alias] = relativeEntry(
        file,
        "projects",
        "project alias",
        "project",
        alias,
        target,
      );
    }
  }

  return config;
}

/**
 * Classify and parse a `config.yml` source without touching the disk. A
 * missing `version` (or an empty document, which v1 allowed) is a v1 tree.
 */
export function parseConfigText(source: string, file: string): TreeVersion {
  let doc: unknown;
  try {
    doc = yaml.load(source, { schema: yaml.JSON_SCHEMA });
  } catch (err) {
    const reason = err instanceof yaml.YAMLException ? err.reason : String(err);
    throw invalid(file, `invalid YAML: ${reason}.`);
  }

  if (doc === undefined || doc === null) return { kind: "v1" };
  if (!isMapping(doc)) {
    throw invalid(file, `expected a mapping of keys, got ${describe(doc)}.`);
  }
  if (!Object.hasOwn(doc, "version")) return { kind: "v1" };

  const version = doc.version;
  if (typeof version !== "number" || !Number.isInteger(version)) {
    throw invalid(
      file,
      `version must be the integer ${CONVENTION_VERSION}, got ${describe(version)}.`,
      "version",
    );
  }
  if (version === 1) return { kind: "v1" };
  if (version !== CONVENTION_VERSION) return { kind: "unsupported", version };
  return {
    kind: "v2",
    config: parseV2(doc, file, writtenNames(source, file)),
  };
}

async function realOrResolved(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch {
    return path.resolve(target);
  }
}

/**
 * Reject an alias that leads back to this tree: through discovery, a path
 * inside this project without a `.tasks/` of its own resolves here too. A
 * path that is not checked out cannot be judged and is left to the projects
 * layer as not checked out.
 */
async function rejectSelfAliases(
  config: Config,
  root: string,
  file: string,
): Promise<void> {
  const aliases = Object.entries(config.projects);
  if (aliases.length === 0) return;

  const self = await realOrResolved(root);
  for (const [alias, target] of aliases) {
    const resolved = path.resolve(root, target);
    if (!(await isDirectory(resolved))) continue;
    const found = await findProject(resolved);
    if (found && (await realOrResolved(found.root)) === self) {
      throw TaskError.usage(
        `${file}: project "${alias}" (${target}) resolves to this tree itself; an alias must name another tree.`,
        { file, key: "projects", alias, path: target },
      );
    }
  }
}

/** Which convention version the tree at `tasksDir` declares. */
export async function detectTreeVersion(
  tasksDir: string,
): Promise<TreeVersion> {
  const file = path.join(tasksDir, CONFIG_FILENAME);
  let source: string;
  try {
    source = await fs.readFile(file, "utf8");
  } catch (err) {
    const code = errnoCode(err);
    if (code === "ENOENT") return { kind: "v1" };
    throw invalid(file, `cannot be read (${code ?? String(err)}).`);
  }

  const detected = parseConfigText(source, file);
  if (detected.kind === "v2") {
    await rejectSelfAliases(detected.config, path.dirname(tasksDir), file);
  }
  return detected;
}

/**
 * The tree's v2 configuration. A v1 tree is refused with the upgrade named,
 * unless the caller (`migrate`) allows it; an unsupported version is refused
 * outright.
 */
export async function loadConfig(tasksDir: string): Promise<Config>;
export async function loadConfig(
  tasksDir: string,
  options: { allowV1: true },
): Promise<Config | V1Config>;
export async function loadConfig(
  tasksDir: string,
  options?: LoadConfigOptions,
): Promise<Config | V1Config>;
export async function loadConfig(
  tasksDir: string,
  options: LoadConfigOptions = {},
): Promise<Config | V1Config> {
  const detected = await detectTreeVersion(tasksDir);
  switch (detected.kind) {
    case "v2":
      return detected.config;
    case "v1":
      if (options.allowV1) return { version: 1 };
      throw TaskError.usage(
        `${tasksDir} is a .tasks v1 tree (no \`version: ${CONVENTION_VERSION}\` in config.yml). Run \`tasks migrate\` to upgrade it.`,
        { tasksDir, version: 1, upgrade: "tasks migrate" },
      );
    case "unsupported":
      throw TaskError.usage(
        `${path.join(tasksDir, CONFIG_FILENAME)}: version ${detected.version} is not supported; this tasks implements .tasks convention version ${CONVENTION_VERSION}.`,
        {
          file: path.join(tasksDir, CONFIG_FILENAME),
          version: detected.version,
          supported: CONVENTION_VERSION,
        },
      );
  }
}

/* ------------------------------------------------------------------------ */
/* Serialization                                                            */
/* ------------------------------------------------------------------------ */

/**
 * Canonical `config.yml`: `version` first, then only the keys that differ
 * from their defaults, actors, owners, docs, events and aliases in their
 * configured order.
 */
export function renderConfig(config: Config): string {
  const lines = [`version: ${CONVENTION_VERSION}`];
  if (config.scope !== null) lines.push(`scope: ${yamlScalar(config.scope)}`);
  if (config.sessionTimeoutMinutes !== DEFAULT_SESSION_TIMEOUT_MINUTES) {
    lines.push(`session_timeout_minutes: ${config.sessionTimeoutMinutes}`);
  }
  if (config.archiveResolvedAfterDays !== null) {
    lines.push(
      `archive_resolved_after_days: ${config.archiveResolvedAfterDays}`,
    );
  }
  const actors = Object.entries(config.actors);
  if (actors.length > 0) {
    lines.push("actors:");
    for (const [actor, entry] of actors) {
      const description =
        entry.description === null ? null : yamlScalar(entry.description);
      if (entry.type === defaultActorType(actor)) {
        // The common form: the type goes without saying.
        lines.push(
          description === null
            ? `  ${yamlScalar(actor)}:`
            : `  ${yamlScalar(actor)}: ${description}`,
        );
      } else {
        lines.push(`  ${yamlScalar(actor)}:`, `    type: ${entry.type}`);
        if (description !== null) lines.push(`    description: ${description}`);
      }
    }
  }
  if (config.owners.length > 0) {
    lines.push(`owners: [${config.owners.map(yamlScalar).join(", ")}]`);
  }
  const docs = Object.entries(config.docs);
  if (docs.length > 0) {
    lines.push("docs:");
    for (const [name, target] of docs) {
      lines.push(`  ${yamlScalar(name)}: ${yamlScalar(target)}`);
    }
  }
  if (config.events !== null) {
    const events = Object.entries(config.events);
    // An empty mapping is written out: the key declares by being there.
    lines.push(events.length === 0 ? "events: {}" : "events:");
    for (const [name, entry] of events) {
      const description =
        entry.description === null ? null : yamlScalar(entry.description);
      if (entry.rule === null && entry.check === null) {
        lines.push(
          description === null
            ? `  ${yamlScalar(name)}:`
            : `  ${yamlScalar(name)}: ${description}`,
        );
        continue;
      }
      lines.push(`  ${yamlScalar(name)}:`);
      if (description !== null) lines.push(`    description: ${description}`);
      if (entry.rule !== null)
        lines.push(`    rule: ${yamlScalar(entry.rule)}`);
      if (entry.check !== null) {
        lines.push(`    check: ${yamlScalar(entry.check)}`);
      }
    }
  }
  if (config.customFields.length > 0) {
    lines.push(
      `custom_fields: [${config.customFields.map(yamlScalar).join(", ")}]`,
    );
  }
  const aliases = Object.entries(config.projects);
  if (aliases.length > 0) {
    lines.push("projects:");
    for (const [alias, target] of aliases) {
      lines.push(`  ${yamlScalar(alias)}: ${yamlScalar(target)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
