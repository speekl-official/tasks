import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ACTOR_GIT_KEY, gitConfig, gitConfigValues } from "./sessions.js";
import { ACTOR_ENV, ACTOR_PATTERN } from "./types.js";

/**
 * A standing delegation, and what Claude Code needs to honour it. A person
 * grants it in their own git config: `tasks.actor` names them, and
 * `tasks.<person>.delegate`, the key that carries that name, lists the agents
 * that may act as them with `--as` in the work they ask for. The name in the
 * key binds the grant to its person: where another scope's `tasks.actor`
 * names someone else, their own key decides, and the first person's grant
 * never passes to them. The CLI does not act on the grant — the agent
 * protocol does — and never writes a permission: a command the agent itself
 * may run must not be a way for the agent to widen its own rights. It reads
 * the grant only to tell the person which Claude Code allow rules let those
 * writes through without a prompt or auto mode's judgment.
 */

/** The git config key that lists who may act as `person`. */
export function delegateKey(person: string): string {
  return `tasks.${person}.delegate`;
}

/** The command word every delegated command starts with, after any assignment. */
const COMMAND_WORD = "tasks";

export interface Delegation {
  /** `git config tasks.actor`. */
  person: string;
  /** `git config --get-all tasks.<person>.delegate`: the names that are actors, the person aside. */
  delegates: string[];
}

/** What `hooks install` says about a delegation to the actor of its hooks. */
export interface DelegationAdvice {
  /** The person who delegates: `git config tasks.actor`. */
  person: string;
  /** The agent the advice is for: the actor the installed SessionStart hook gives a session. */
  delegate: string;
  /** The person's own Claude Code settings file, where the rules belong. */
  settings: string;
  /** The allow rules that let the delegate's commands as the person through. */
  allow: string[];
  /** Those of them that file lacks: no other file is read. */
  missing: string[];
}

/**
 * The standing delegation git config records where `cwd` is: the person
 * `tasks.actor` names there, and the delegates their own key lists, from
 * every scope and include git reads; `null` when `tasks.actor` names no
 * valid actor or their key lists nobody else.
 */
export async function readDelegation(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Delegation | null> {
  const person = await gitConfig(ACTOR_GIT_KEY, cwd, env);
  if (person === null || !ACTOR_PATTERN.test(person)) return null;
  const delegates = (
    await gitConfigValues(delegateKey(person), cwd, env)
  ).filter((name) => ACTOR_PATTERN.test(name) && name !== person);
  return delegates.length === 0 ? null : { person, delegates };
}

/**
 * Where Claude Code keeps a person's own settings: `settings.json` under
 * `CLAUDE_CONFIG_DIR`, else under `~/.claude`.
 */
export function userSettingsFile(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.CLAUDE_CONFIG_DIR;
  const base =
    dir !== undefined && dir !== "" ? dir : path.join(os.homedir(), ".claude");
  return path.join(base, "settings.json");
}

/**
 * How the delegate's commands as `person` begin: as the skill writes them
 * where the hooks set its name, and with the name it puts before the command
 * where they do not. An allow rule does not match past that assignment.
 */
function delegatedPrefixes(person: string, delegate: string): string[] {
  return [
    `${COMMAND_WORD} --as ${person} `,
    `${ACTOR_ENV}=${delegate} ${COMMAND_WORD} --as ${person} `,
  ];
}

/** The allow rule for every command that begins with `prefix`. */
function allowRuleFor(prefix: string): string {
  return `Bash(${prefix}*)`;
}

/**
 * Whether the allow rule `rule` lets through every command that begins with
 * `prefix`, judged narrowly: a `Bash(…)` rule whose one wildcard ends it,
 * written `*` or `:*`, and whose text before the wildcard begins `prefix` and
 * reaches past its command word. A rule that stops short of the command —
 * `Bash`, `Bash(*)`, an assignment followed by a wildcard — does not count:
 * auto mode sets aside rules that wide. Neither does a narrower one, such as
 * a rule for one subcommand.
 */
export function ruleCovers(rule: string, prefix: string): boolean {
  const pattern = /^Bash\((.*)\)$/s.exec(rule.trim())?.at(1);
  if (pattern === undefined) return false;
  // `:*` is Claude Code's other spelling of ` *`: the blank is part of the
  // rule, so `tasks --as ali:*` reaches `tasks --as ali …`, never `alice`.
  const head = pattern.endsWith(":*")
    ? `${pattern.slice(0, -2)} `
    : pattern.endsWith("*")
      ? pattern.slice(0, -1)
      : null;
  if (head === null || head.includes("*")) return false;
  // The command word follows a leading `NAME=value ` assignment, which ends
  // at its first blank (an actor has none), whatever the value spells.
  const assignment = /^[A-Za-z_][A-Za-z0-9_]*=\S*\s/.exec(prefix)?.[0] ?? "";
  const command = assignment.length + COMMAND_WORD.length;
  return head.length >= command && prefix.startsWith(head);
}

/** The allow rules of a Claude Code settings file; none when it is missing, unreadable or not JSON. */
async function allowRulesIn(file: string): Promise<string[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const permissions = (parsed as { permissions?: unknown }).permissions;
  if (typeof permissions !== "object" || permissions === null) return [];
  const allow = (permissions as { allow?: unknown }).allow;
  return Array.isArray(allow)
    ? allow.filter((rule): rule is string => typeof rule === "string")
    : [];
}

/**
 * The advice for a delegation to `delegate` where the project at
 * `projectRoot` is: the two allow rules, and those that the person's own
 * settings file lacks. That file alone, as written: which of a repository's
 * local settings files Claude Code reads is its own to say (the root of the
 * repository, of the main checkout of a worktree, or the directory it
 * started in, by platform and version), and so is whether it accepts a
 * file, so neither is assumed.
 * `null` when git config records no delegation to `delegate`. Reads, never
 * writes.
 */
export async function delegationAdvice(
  projectRoot: string,
  delegate: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DelegationAdvice | null> {
  const delegation = await readDelegation(projectRoot, env);
  if (delegation === null || !delegation.delegates.includes(delegate)) {
    return null;
  }
  const settings = userSettingsFile(env);
  const held = await allowRulesIn(settings);
  const prefixes = delegatedPrefixes(delegation.person, delegate);
  return {
    person: delegation.person,
    delegate,
    settings,
    allow: prefixes.map(allowRuleFor),
    missing: prefixes
      .filter((prefix) => !held.some((rule) => ruleCovers(rule, prefix)))
      .map(allowRuleFor),
  };
}
