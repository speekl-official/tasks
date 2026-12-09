import { TaskError } from "../errors.js";
import type { Config } from "./config.js";
import { CUSTOM_FIELD_PATTERN } from "./config.js";
import { FRONTMATTER_KEYS, WAITS_KEY } from "./types.js";

/**
 * A project's own frontmatter keys, as `set`, `unset` and `list --where`
 * name them: a key the convention does not define, spelt as `custom_fields`
 * entries are. The CLI writes one only when a caller asks for it by name,
 * and never reads meaning into it.
 */

/** Who writes each defined field: what a refusal to `set` it names. */
const WRITTEN_BY: Readonly<Record<string, string>> = {
  status: "the transitions (claim, pause, done, …)",
  priority: "tasks priority",
  depends_on: "tasks dep",
  finishes_after: "tasks after",
  assignee: "tasks assign and tasks unassign",
};

/** Who writes `waits`, in a tree that declares events. */
const WAITS_WRITTEN_BY =
  "tasks wait and tasks pause --until, and ended by tasks unwait";

/** The command line's name for what is checking a key. */
export type OwnKeyUse = "set" | "unset" | "--where";

function isDefinedField(key: string): boolean {
  return (FRONTMATTER_KEYS as readonly string[]).includes(key);
}

/** Why a defined field is not a key `use` takes. */
function definedFieldText(key: string, use: OwnKeyUse): string {
  if (use === "--where") {
    return `${key} is a field the convention defines; --where asks for the project's own keys (custom_fields). The situation flags, --priority and the time bounds filter by the defined fields.`;
  }
  const writer = WRITTEN_BY[key];
  const how =
    writer === undefined
      ? "the CLI maintains it"
      : `it is written by ${writer}`;
  return `${key} is a field the convention defines, not a key of the project's own: ${how}. ${use} writes only the project's own keys.`;
}

/**
 * Refuse a name that cannot be a key of the project's own: one that does not
 * match the pattern of `custom_fields` entries, or a defined field.
 */
export function assertOwnKeyName(key: string, use: OwnKeyUse): void {
  if (isDefinedField(key)) {
    throw TaskError.usage(definedFieldText(key, use), {
      key,
      field: key,
      writer: WRITTEN_BY[key] ?? null,
    });
  }
  if (!CUSTOM_FIELD_PATTERN.test(key)) {
    throw TaskError.usage(
      `${JSON.stringify(key)} is not a key name for ${use}: letters, digits, _ and -, starting with a letter or _.`,
      { key, pattern: CUSTOM_FIELD_PATTERN.source },
    );
  }
}

/**
 * Refuse `waits` as a key of the project's own in a tree that declares
 * `events:`. There the name is the convention's field: what a task waits
 * for, read and checked as one, so a value written as a project's key would
 * leave the manifest malformed. In a tree without the key the name stays
 * the project's own.
 */
export function assertNotWaits(
  config: Config,
  key: string,
  use: OwnKeyUse,
): void {
  if (key !== WAITS_KEY || config.events === null) return;
  const text =
    use === "--where"
      ? `${key} is a field of the convention in a tree that declares events; --where asks for the project's own keys (custom_fields). --pending lists the tasks that wait, and --event <name> the ones that wait for one event.`
      : `${key} is a field of the convention in a tree that declares events, not a key of the project's own: it is written by ${WAITS_WRITTEN_BY}. ${use} writes only the project's own keys.`;
  throw TaskError.usage(text, {
    key,
    field: key,
    writer: use === "--where" ? null : WAITS_WRITTEN_BY,
  });
}

/**
 * A scalar as text, for `--where`: a string as it is, a number or a boolean
 * as YAML writes it, `null` as `null`; `null` for a list or a mapping, which
 * has no single text and matches only the form without a value.
 */
export function ownValueText(value: unknown): string | null {
  if (value === null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return null;
}

/** A value `set` will not replace: a list or a mapping, a hand edit. */
export function isCollection(value: unknown): boolean {
  return typeof value === "object" && value !== null;
}
