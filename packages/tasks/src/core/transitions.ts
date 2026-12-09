import type { CommandContext } from "../context.js";
import { resolveScope } from "../context.js";
import { TaskError, isTaskError } from "../errors.js";
import { actorTypeOf, assertListedActor, configFileOf } from "./actors.js";
import type { SupersededClaim } from "./authorization.js";
import {
  authorizationDetailsOf,
  isClaimant,
  judgeAuthorization,
  supersededClaimOf,
} from "./authorization.js";
import type { DerivedTask } from "./derive.js";
import { pendingText, holdsSubtree, isWaiting, readySet } from "./derive.js";
import { requireAvailable, toBlockedBy } from "./gates.js";
import { compareIds } from "./ids.js";
import type { Fresh } from "./mutate.js";
import { withMutation, withPreview } from "./mutate.js";
import type { LoadedTree } from "./projects.js";
import { assertActor, claimLiveness } from "./sessions.js";
import { snapshotAll, snapshotFromContext, snapshotTree } from "./snapshot.js";
import type { Task } from "./task.js";
import type { Tree } from "./tree.js";
import {
  ancestorsOf,
  descendantsOf,
  isReservedPath,
  malformedAncestorOf,
  malformedDescendantsOf,
  resolveTaskId,
  writeTask,
} from "./tree.js";
import type {
  AncestorDetails,
  CascadeClaimDetails,
  ClaimLiveness,
  FinishGate,
  FinishGateDetails,
  Frontmatter,
  Identity,
  IllegalTransitionDetails,
  StartGate,
  StartGateDetails,
  StateDetails,
  Status,
  TaskWithDerivedJson,
  TransitionCommand,
  Wait,
} from "./types.js";
import {
  CASCADING_COMMANDS,
  OPEN_STATUSES,
  PRIORITIES,
  RESOLVED_STATUSES,
  SEGMENT_PATTERN,
  TRANSITION_COMMANDS,
  isOpen,
  isPriority,
  isResolved,
} from "./types.js";
import type { LineOptions } from "./workspace.js";
import {
  appendLogEntry,
  assertLogText,
  cascadeLine,
  fieldLine,
  handoffLine,
  logEntryFor,
  pauseLine,
  reachedLine,
  takeoverLine,
  transitionLine,
  unassignLine,
  unwaitLine,
  waitLine,
  waitedLine,
} from "./workspace.js";

/**
 * The transition engine: the commands of the spec's transition table, the
 * authorization rules and `--force`, the containment cascades of `defer`,
 * `schedule` and `cancel`, takeovers of orphaned claims, and `claim --next`.
 *
 * Every command runs the same way. Arguments are checked before anything is
 * locked; then the target tree's lock is taken and the tree re-read, every
 * rule is decided from that fresh snapshot, and only once every refusal had
 * its chance is anything written — so a refused command leaves the tree as
 * it found it. A cascade writes the descendants first, deepest first, and
 * the named task last: interrupted, it is completed by repeating the
 * command, which skips what is already in place.
 *
 * A dry run of a cascading command decides the same way and stops before
 * the write: it reports what the cascade would reach, on the refusal the
 * real run would give as on the success.
 */

/* ------------------------------------------------------------------------ */
/* Requests and results                                                     */
/* ------------------------------------------------------------------------ */

export interface TransitionOptions {
  /** `-m`; required by `pause`, `done`, `cancel`, `reopen` and `handoff`. */
  message?: string | null;
  /** `--force`: overrides exactly what the spec's Force section lists. */
  force?: boolean;
  /**
   * `--dry-run` of `defer`, `schedule` and `cancel`: every check runs,
   * nothing is written, and the result (or the refusal) names the tasks
   * the cascade would reach.
   */
  dryRun?: boolean;
}

export interface TransitionRequest extends TransitionOptions {
  command: TransitionCommand;
  /** The task as typed: an id, an unambiguous suffix, or `alias:path`. */
  task: string;
  /**
   * The actor of `handoff` and `assign`, the level of `priority`, the event
   * of `wait`.
   */
  value?: string;
  /** `pause --until <event>`: the outside event the paused task waits for. */
  until?: string;
  /**
   * `--by <actor>` of `wait` and of `pause --until`: who is expected to make
   * the event happen. It names them and gives them nothing.
   */
  by?: string;
}

export interface ClaimNextOptions extends TransitionOptions {
  /** A path of the local tree; defaults to the configured `scope`. */
  scope?: string | null;
  /** Ignore the configured `scope` (an explicit `scope` still applies). */
  all?: boolean;
  /** Only the local tree, even when `projects:` lists others. */
  local?: boolean;
}

export interface TransitionResult {
  command: TransitionCommand;
  /** The task object after the command, with the derived conditions. */
  task: TaskWithDerivedJson;
  from: Status;
  /** Equal to `from` for `assign`, `unassign` and `priority`. */
  to: Status;
  /** True when `--force` overrode at least one refusal. */
  forced: boolean;
  /**
   * The tasks the cascade reached, qualified when foreign, in tree order;
   * an array for `defer`, `schedule` and `cancel`, `null` otherwise.
   */
  cascaded: string[] | null;
  /** `cancel` only: the live tasks whose `depends_on` it stranded. */
  dependents: string[] | null;
  /**
   * `claim`, `assign`, `handoff`, `wait` and a `pause` that set a wait: the
   * open descendants now held.
   */
  holds: number | null;
  /** Claims passed over: the named task's and those of reached tasks. */
  superseded: SupersededClaim[];
  /** `assign` or `priority` to the value already set: only logged. */
  unchanged: boolean;
  /**
   * A dry run: nothing was written, `task` is the task as it stands, `to` is
   * the status the command would write, and `cascaded` and `dependents` are
   * what it would reach and strand.
   */
  dryRun: boolean;
}

/**
 * The JSON a transition prints: the task object with its derived
 * conditions, plus `cascaded` for the cascading commands, `dependents` for
 * `cancel`, and `holds` when the task now holds open descendants. A dry run
 * marks itself with `dry_run`; its task object is the task as it stands.
 */
export type TransitionJson = TaskWithDerivedJson & {
  dry_run?: true;
  cascaded?: string[];
  dependents?: string[];
  holds?: number;
};

export function transitionJson(result: TransitionResult): TransitionJson {
  return {
    ...result.task,
    ...(result.dryRun ? { dry_run: true as const } : {}),
    ...(result.cascaded === null ? {} : { cascaded: result.cascaded }),
    ...(result.dependents === null ? {} : { dependents: result.dependents }),
    ...(result.holds === null ? {} : { holds: result.holds }),
  };
}

/* ------------------------------------------------------------------------ */
/* The table                                                                */
/* ------------------------------------------------------------------------ */

/**
 * The From column of the transition table. A status transition into its own
 * status is never legal, and none of these rows allows one; a takeover
 * `claim` on an `IN_PROGRESS` task is the single exception and is handled
 * apart, because it moves the claim, not the status.
 */
const UNCLAIMED_OPEN: readonly Status[] = ["BACKLOG", "TODO", "PAUSED"];

const FROM: Record<TransitionCommand, readonly Status[]> = {
  schedule: ["BACKLOG"],
  defer: ["TODO", "PAUSED"],
  claim: ["BACKLOG", "TODO", "PAUSED"],
  pause: ["IN_PROGRESS"],
  release: ["IN_PROGRESS"],
  done: OPEN_STATUSES,
  cancel: OPEN_STATUSES,
  reopen: RESOLVED_STATUSES,
  handoff: ["IN_PROGRESS"],
  assign: OPEN_STATUSES,
  unassign: OPEN_STATUSES,
  priority: OPEN_STATUSES,
  // A wait exists only on an open task that nobody claims.
  wait: UNCLAIMED_OPEN,
  unwait: UNCLAIMED_OPEN,
};

/** A message is the closing note: required where work stops or changes fate. */
const MESSAGE_REQUIRED: ReadonlySet<TransitionCommand> = new Set([
  "pause",
  "done",
  "cancel",
  "reopen",
  "handoff",
  // The evidence that the event happened, or why the wait no longer applies.
  "unwait",
]);

/** They change one field each and leave the status as it is. */
const FIELD_COMMANDS: ReadonlySet<TransitionCommand> = new Set([
  "assign",
  "unassign",
  "priority",
  "wait",
  "unwait",
]);

/** Commands after which the task may hold its subtree (see Hold). */
const HOLDING_COMMANDS: ReadonlySet<TransitionCommand> = new Set([
  "claim",
  "assign",
  "handoff",
  "wait",
]);

/**
 * The commands that end the wait of the task they are given: work resumes,
 * the event happened or no longer matters, or the task is closed.
 */
const ENDS_WAIT: ReadonlySet<TransitionCommand> = new Set([
  "claim",
  "unwait",
  "done",
  "cancel",
]);

/**
 * How many times `claim --next` re-reads the ready set after every candidate
 * of a round was taken by someone faster. A crowd of agents reading one list
 * mostly settles in the first round; the rest catch tasks that became ready
 * while the round ran.
 */
const NEXT_ROUNDS = 3;

/**
 * What a `claim --next` candidate's lock answers when the configured scope
 * in force there is not the one the round chose its candidates under.
 */
const RESCOPED = Symbol("rescoped");

/**
 * The claim fields of an unclaimed task. Exported for `move`, whose defer
 * under a `BACKLOG` parent clears claims as the cascade does.
 */
export const NO_CLAIM = {
  claimed_by: null,
  claimed_at: null,
  claimed_session: null,
} as const;

/* ------------------------------------------------------------------------ */
/* Entry points                                                             */
/* ------------------------------------------------------------------------ */

/**
 * Run one transition command against the task `request.task` names: in the
 * local tree, or in a listed project addressed as `alias:path`, under that
 * tree's own lock.
 */
export async function applyTransition(
  context: CommandContext,
  request: TransitionRequest,
): Promise<TransitionResult> {
  const prepared = prepare(request.command, request, request.value, {
    until: request.until,
    by: request.by,
  });
  const { load, id } = await locate(context, request.task);
  const within = prepared.dryRun ? withPreview : withMutation;
  const outcome = await within(context, load, (fresh) =>
    decide(new Run(context, fresh, prepared), id),
  );
  return finish(context, load, outcome);
}

/** `schedule`: `BACKLOG` → `PAUSED` with a `state.md`, else `TODO`. */
export function schedule(
  context: CommandContext,
  task: string,
  options: TransitionOptions = {},
): Promise<TransitionResult> {
  return applyTransition(context, { ...options, command: "schedule", task });
}

/** `defer`: `TODO` or `PAUSED` → `BACKLOG`, with every open descendant. */
export function defer(
  context: CommandContext,
  task: string,
  options: TransitionOptions = {},
): Promise<TransitionResult> {
  return applyTransition(context, { ...options, command: "defer", task });
}

/** `claim <task>`: take the task, or take over an orphaned claim on it. */
export function claim(
  context: CommandContext,
  task: string,
  options: TransitionOptions = {},
): Promise<TransitionResult> {
  return applyTransition(context, { ...options, command: "claim", task });
}

/** `pause`: `IN_PROGRESS` → `PAUSED`; needs a `state.md` and a message. */
export function pause(
  context: CommandContext,
  task: string,
  options: TransitionOptions = {},
): Promise<TransitionResult> {
  return applyTransition(context, { ...options, command: "pause", task });
}

/** `release`: `IN_PROGRESS` → `TODO`, for a claim that produced nothing. */
export function release(
  context: CommandContext,
  task: string,
  options: TransitionOptions = {},
): Promise<TransitionResult> {
  return applyTransition(context, { ...options, command: "release", task });
}

/** `done`: any open status → `DONE`, through both gates. */
export function done(
  context: CommandContext,
  task: string,
  options: TransitionOptions = {},
): Promise<TransitionResult> {
  return applyTransition(context, { ...options, command: "done", task });
}

/** `cancel`: any open status → `CANCELLED`, with every open descendant. */
export function cancel(
  context: CommandContext,
  task: string,
  options: TransitionOptions = {},
): Promise<TransitionResult> {
  return applyTransition(context, { ...options, command: "cancel", task });
}

/** `reopen`: `DONE` or `CANCELLED` back to an open status. */
export function reopen(
  context: CommandContext,
  task: string,
  options: TransitionOptions = {},
): Promise<TransitionResult> {
  return applyTransition(context, { ...options, command: "reopen", task });
}

/** `handoff <actor>`: `pause`, then `assign <actor>`, in one log entry. */
export function handoff(
  context: CommandContext,
  task: string,
  actor: string,
  options: TransitionOptions = {},
): Promise<TransitionResult> {
  return applyTransition(context, {
    ...options,
    command: "handoff",
    task,
    value: actor,
  });
}

/** `assign <actor>`: set who the task waits on; no status change. */
export function assign(
  context: CommandContext,
  task: string,
  actor: string,
  options: TransitionOptions = {},
): Promise<TransitionResult> {
  return applyTransition(context, {
    ...options,
    command: "assign",
    task,
    value: actor,
  });
}

/** `unassign`: clear the assignee, which releases its hold. */
export function unassign(
  context: CommandContext,
  task: string,
  options: TransitionOptions = {},
): Promise<TransitionResult> {
  return applyTransition(context, { ...options, command: "unassign", task });
}

/** `priority <level>`: one of `urgent`, `high`, `normal`, `low`. */
export function priority(
  context: CommandContext,
  task: string,
  level: string,
  options: TransitionOptions = {},
): Promise<TransitionResult> {
  return applyTransition(context, {
    ...options,
    command: "priority",
    task,
    value: level,
  });
}

/**
 * `claim --next`: claim the first task of the caller's ready set. The set
 * spans the local tree and every listed tree that is available, or the
 * local tree alone with `local` or while a scope is in force; a scope is a
 * path of the local tree, and is checked as `ready` checks it before any
 * candidate is read: a mistyped one is not found, where unchecked it emptied
 * the local set and the first ready task of a listed project was claimed in
 * its place.
 *
 * There is no lock over several trees, so the candidates come from an
 * unlocked read in ready order, and each is re-checked under its own tree's
 * lock before it is claimed: a candidate another agent took meanwhile is no
 * longer ready there, and the next one is tried. That is what hands every
 * agent of a crowd a different task. Nothing to take is *not found*.
 *
 * A configured scope is the local `config.yml`'s, which may change while a
 * candidate waits for its lock: inside that lock it is read as it is then
 * (the local tree re-read there, or the local configuration a write into a
 * listed project is decided by), and when it is no longer the scope the
 * candidates were chosen under, the round is abandoned and the next one
 * chooses under the scope in force. `--scope` and `--all` are not
 * configuration and stand.
 */
export async function claimNext(
  context: CommandContext,
  options: ClaimNextOptions = {},
): Promise<TransitionResult> {
  const prepared = prepare("claim", options, undefined);
  const configured =
    (options.scope === undefined || options.scope === null) &&
    options.all !== true;
  let scope = resolveScope(context, {
    scope: options.scope ?? undefined,
    all: options.all,
  });
  const source = snapshotFromContext(context);
  const { actor, session } = context.identity;
  let local = options.local === true || scope !== null;

  for (let round = 0; round < NEXT_ROUNDS; round += 1) {
    if (round > 0) {
      // The local tree first: its config.yml decides the scope, and the
      // scope whether the listed trees are read at all.
      await context.projects.reload(context.projects.local);
      if (configured) {
        scope = resolveScope(context, {});
        local = options.local === true || scope !== null;
      }
      if (!local) await reloadListed(context);
      context.gates.invalidate();
    }
    const owners = new Map<DerivedTask, LoadedTree>();
    const now = new Date();
    for (const view of await snapshotAll(source, actor, {
      local,
      session,
      now,
    })) {
      for (const derived of view.derived.values()) {
        owners.set(derived, view.load);
      }
    }
    const candidates = readySet(owners.keys(), {
      scope,
      aliasOrder: context.projects.aliases(),
    });
    if (candidates.length === 0) break;

    for (const candidate of candidates) {
      const load = owners.get(candidate)!;
      const id = candidate.snapshot.task.id;
      const chosenUnder = scope;
      const outcome = await withMutation(context, load, async (fresh) => {
        if (configured && fresh.localConfig.scope !== chosenUnder) {
          return RESCOPED;
        }
        const { derived } = await snapshotTree(
          source,
          fresh.load,
          actor,
          session,
        );
        if (derived.get(id)?.derived.ready !== true) return null;
        return decide(new Run(context, fresh, prepared), id);
      });
      if (outcome === RESCOPED) break;
      if (outcome !== null) return finish(context, load, outcome);
    }
  }

  const where = scope === null ? "" : ` within ${scope}`;
  throw TaskError.notFound(`Nothing is ready for ${actor} to claim${where}.`, {
    scope,
  });
}

/* ------------------------------------------------------------------------ */
/* Before the lock                                                          */
/* ------------------------------------------------------------------------ */

interface Prepared {
  command: TransitionCommand;
  /** `null` when none was given (an empty one counts as none). */
  message: string | null;
  force: boolean;
  /**
   * The checked actor of `handoff` and `assign`, level of `priority`, event
   * of `wait`.
   */
  value: string | null;
  /**
   * The wait `wait` or `pause --until` sets, checked against the patterns;
   * whether the tree lists the event and the actor is decided in the lock.
   */
  wait: { for: string; by: string | null } | null;
  /** Decide and report, write nothing. */
  dryRun: boolean;
}

/** Everything that can be refused without reading the tree. */
function prepare(
  command: TransitionCommand,
  options: TransitionOptions,
  value: string | undefined,
  waiting: { until?: string; by?: string } = {},
): Prepared {
  if (!(TRANSITION_COMMANDS as readonly string[]).includes(command)) {
    throw TaskError.internal(`Unknown transition command "${command}".`, {
      command,
    });
  }
  const message =
    typeof options.message === "string" && options.message.trim() !== ""
      ? options.message
      : null;
  if (message === null && MESSAGE_REQUIRED.has(command)) {
    throw TaskError.usage(
      `${command} needs a message: pass -m <text>. It is the note the next reader of the task finds in its log.`,
      { command, option: "--message" },
    );
  }
  // Refused here, before the lock: a message that would corrupt the log
  // must not leave half a cascade behind.
  if (message !== null) assertLogText(message);
  const dryRun = options.dryRun === true;
  if (dryRun && !(CASCADING_COMMANDS as readonly string[]).includes(command)) {
    throw TaskError.usage(
      `--dry-run previews a cascade: it goes with ${CASCADING_COMMANDS.join(", ")}, not with ${command}.`,
      { command, option: "--dry-run" },
    );
  }
  const checked = checkValue(command, value);
  return {
    command,
    message,
    force: options.force === true,
    value: checked,
    wait: checkWait(command, checked, waiting),
    dryRun,
  };
}

/** An event as the command line names it: the pattern of `events:` keys. */
function assertEvent(value: string): string {
  if (!SEGMENT_PATTERN.test(value)) {
    throw TaskError.usage(
      `Invalid event ${JSON.stringify(value)}: an event is named as config.yml lists it under events:, matching ${SEGMENT_PATTERN.source}.`,
      { field: "event", value },
    );
  }
  return value;
}

/**
 * The wait a command sets: the event of `wait`, or of `pause --until`, with
 * the actor `--by` names. `--until` belongs to `pause`, and `--by` to a
 * command that sets a wait; anywhere else each is a usage error.
 */
function checkWait(
  command: TransitionCommand,
  event: string | null,
  waiting: { until?: string; by?: string },
): Prepared["wait"] {
  const { until, by } = waiting;
  if (until !== undefined && command !== "pause") {
    throw TaskError.usage(
      `--until sets what a paused task waits for: it goes with pause, not with ${command}.`,
      { command, option: "--until" },
    );
  }
  const target =
    command === "wait"
      ? event
      : until === undefined
        ? null
        : assertEvent(until);
  if (target === null) {
    if (by !== undefined) {
      throw TaskError.usage(
        "--by names who is expected to make an event happen: it goes with wait <task> <event>, or with pause --until <event>.",
        { command, option: "--by" },
      );
    }
    return null;
  }
  return { for: target, by: by === undefined ? null : assertActor(by, "--by") };
}

function checkValue(
  command: TransitionCommand,
  value: string | undefined,
): string | null {
  switch (command) {
    case "handoff":
    case "assign":
      return assertActor(value ?? "", "actor");
    case "priority":
      if (!isPriority(value)) {
        throw TaskError.usage(
          `Invalid priority ${JSON.stringify(value ?? "")}: expected one of ${PRIORITIES.join(", ")}.`,
          { priority: value ?? null, allowed: [...PRIORITIES] },
        );
      }
      return value;
    case "wait":
      return assertEvent(value ?? "");
    default:
      return null;
  }
}

/**
 * The tree and id a command-line argument names. The suffix is resolved
 * against the latest snapshot; the lock then re-reads the task by that id.
 */
async function locate(
  context: CommandContext,
  argument: string,
): Promise<{ load: LoadedTree; id: string }> {
  const { target, path } = await context.projects.resolveArgument(argument);
  const available = requireAvailable(target, argument);
  if (!available.writable) {
    // Unreachable through an alias, which always names a listed tree; kept
    // so that no path into a read-only tree can ever reach a write.
    throw TaskError.usage(
      `${argument} lies in a tree this one does not list under projects:, which is read-only from here.`,
      { argument },
    );
  }
  const load = context.projects.latest(available);
  return {
    load,
    id: resolveTaskId(load.tree, path, {
      qualify: (value) => context.projects.qualifyArgument(load, value),
    }),
  };
}

/** Re-read the listed trees a `claim --next` round spans. */
async function reloadListed(context: CommandContext): Promise<void> {
  const [, ...listed] = await context.projects.writableTrees();
  for (const load of listed) await context.projects.reload(load);
}

/* ------------------------------------------------------------------------ */
/* Inside the lock                                                          */
/* ------------------------------------------------------------------------ */

/** One command deciding inside one tree's lock. */
class Run {
  readonly context: CommandContext;
  readonly fresh: Fresh;
  readonly prepared: Prepared;
  /** Set as soon as `--force` lifts a refusal; every entry then says so. */
  forced = false;

  constructor(context: CommandContext, fresh: Fresh, prepared: Prepared) {
    this.context = context;
    this.fresh = fresh;
    this.prepared = prepared;
  }

  get tree(): Tree {
    return this.fresh.tree;
  }

  get identity(): Identity {
    return this.context.identity;
  }

  get command(): TransitionCommand {
    return this.prepared.command;
  }

  /** How output and error details name a task of this tree. */
  shown(id: string): string {
    return this.context.projects.qualify(this.fresh.load, id);
  }

  /** A refusal `--force` may lift: thrown without it, recorded with it. */
  overridable(refusal: () => TaskError): void {
    if (!this.prepared.force) throw refusal();
    this.forced = true;
  }
}

/** A descendant a cascade writes. */
interface Reach {
  task: Task;
  from: Status;
  to: Status;
  superseded: SupersededClaim | null;
}

/** What a run decided and wrote, for the result. */
interface Outcome {
  id: string;
  command: TransitionCommand;
  from: Status;
  to: Status;
  forced: boolean;
  /** Ids the cascade wrote, unqualified, in tree order. */
  reached: string[];
  superseded: SupersededClaim[];
  unchanged: boolean;
  /** Nothing was written: the run was a dry one. */
  dryRun: boolean;
}

/**
 * Decide everything from the fresh tree, then write. The order of the checks
 * follows the precondition column of the spec's table, so the first refusal
 * a caller sees is the one the table names first. A dry run stops before
 * the write. Refused once the status allows the command, it carries what the
 * cascade would have reached; a task that is not there, or whose status the
 * command does not apply to, starts no cascade and is refused as it is.
 */
async function decide(run: Run, id: string): Promise<Outcome> {
  checkListedValue(run);
  const task = lookup(run, id);
  const from = task.frontmatter.status;
  const claimed =
    from === "IN_PROGRESS" ? await claimLiveness(run.tree, task) : null;

  const takeover = run.command === "claim" && claimed !== null;
  const to = targetOf(run, task);
  if (!takeover && !FROM[run.command].includes(from)) {
    throw illegalTransition(run, task, to);
  }
  if (takeover && isSameSession(task.frontmatter, run.identity)) {
    throw alreadyClaimed(run, task, claimed);
  }
  // A wait is for a task nobody claims: a claimant that a hand edit left in
  // task.md is a claim all the same, and the wait would sit beside it.
  if (run.command === "wait" && task.frontmatter.claimed_by !== null) {
    throw claimantRecorded(run, task, to);
  }
  // A claim ends the wait of the task it takes, and the log keeps why work
  // resumes: a message is required there, and no force stands in for it.
  const waited = task.frontmatter.waits;
  if (run.command === "claim" && waited && run.prepared.message === null) {
    throw TaskError.usage(
      `${run.shown(task.id)} is ${pendingText(waited)}; claim ends that wait and needs a message: pass -m <text> with the reason work resumes ("review comments to address", "merged; finishing").`,
      {
        command: run.command,
        option: "--message",
        id: run.shown(task.id),
        waits: { ...waited },
      },
    );
  }

  // Another event or another actor replaces the wait, which ends the one
  // in place: like every end of a wait it keeps its reason in the log.
  const asked = run.prepared.wait;
  if (
    run.command === "wait" &&
    waited &&
    asked !== null &&
    (asked.for !== waited.for || asked.by !== waited.by) &&
    run.prepared.message === null
  ) {
    throw TaskError.usage(
      `${run.shown(task.id)} is ${pendingText(waited)}; replacing it ends that wait and needs a message: pass -m <text> with why it is over ("landed; the release note is still owed").`,
      {
        command: run.command,
        option: "--message",
        id: run.shown(task.id),
        waits: { ...waited },
      },
    );
  }

  let superseded: SupersededClaim | null;
  let reached: Reach[];
  try {
    superseded = authorize(run, task, claimed);
    await preconditions(run, task, takeover);
    reached = (CASCADING_COMMANDS as readonly string[]).includes(run.command)
      ? await planCascade(run, task)
      : [];
  } catch (err) {
    if (!run.prepared.dryRun || !isTaskError(err)) throw err;
    throw withReach(err, reachOf(run, task));
  }

  const { dryRun } = run.prepared;
  const unchanged = dryRun
    ? false
    : await write(run, task, from, to, superseded, reached);
  const ids = reached.map((reach) => reach.task.id).sort(compareIds);
  return {
    id: task.id,
    command: run.command,
    from,
    to,
    forced: run.forced,
    reached: ids,
    superseded: [
      ...(superseded === null ? [] : [superseded]),
      ...reached.flatMap((reach) =>
        reach.superseded === null ? [] : [reach.superseded],
      ),
    ],
    unchanged,
    dryRun,
  };
}

/**
 * The tasks a cascade of this command would reach from `task`, as output
 * names them, in tree order: what a dry run reports beside a refusal. A
 * manifest that does not parse is not among them; its refusal names it.
 */
function reachOf(run: Run, task: Task): string[] {
  return descendantsOf(run.tree, task.id)
    .filter((descendant) => cascadeTarget(run.command, descendant) !== null)
    .map((descendant) => run.shown(descendant.id));
}

/**
 * The refusal a dry run met, with the reach beside the facts it carries:
 * the real run's refusal, exit code and kind, plus `cascaded`.
 */
function withReach(refusal: TaskError, cascaded: string[]): TaskError {
  const reach =
    cascaded.length === 0
      ? "the cascade would reach no other task"
      : `the cascade would reach ${cascaded.join(", ")}`;
  return new TaskError(
    refusal.code,
    `${refusal.message} Dry run: ${reach}; nothing was written.`,
    { ...refusal.details, cascaded },
  );
}

/**
 * The actor `assign` and `handoff` name must be on this tree's roster when
 * it has one; judged inside the lock, by the configuration as it is now.
 */
function checkListedValue(run: Run): void {
  checkListedWait(run);
  const { value } = run.prepared;
  if (value === null) return;
  if (run.command !== "assign" && run.command !== "handoff") return;
  assertListedActor(run.tree.config, run.tree.project, value, "actor");
}

/**
 * The commands of a wait against the tree that holds the task: it declares
 * events, lists the one named, and lists the actor `--by` names when it has
 * a roster. Each failure is a usage error naming the file and what it lists,
 * which no force lifts, as for an unlisted actor.
 */
function checkListedWait(run: Run): void {
  const { wait } = run.prepared;
  if (wait === null && run.command !== "unwait") return;
  const { config, project } = run.tree;
  const file = configFileOf(project);
  if (config.events === null) {
    throw TaskError.usage(
      `${file} declares no events, so no task of this tree waits for one. List the outside events its tasks may wait for under events: (landing: the change is merged), then ${run.command} applies.`,
      { command: run.command, file, key: "events" },
    );
  }
  if (wait === null) return;
  const events = Object.keys(config.events);
  if (!Object.hasOwn(config.events, wait.for)) {
    const listed =
      events.length === 0
        ? `${file} lists none under events:; add "${wait.for}" there`
        : `${file} lists ${events.join(", ")} under events:; use one of them or add "${wait.for}" there`;
    throw TaskError.usage(`Unknown event "${wait.for}": ${listed}.`, {
      field: "event",
      value: wait.for,
      events,
      file,
    });
  }
  if (wait.by !== null) assertListedActor(config, project, wait.by, "--by");
}

/** The task by its exact id in the fresh tree: it may have changed. */
function lookup(run: Run, id: string): Task {
  const task = run.tree.byId.get(id);
  if (task !== undefined) return task;
  const shown = run.shown(id);
  const broken = run.tree.malformedById.get(id);
  if (broken !== undefined) {
    throw TaskError.conflict(
      `${shown} has a malformed task.md: ${broken.message}. Fix ${broken.path} by hand first.`,
      {
        id: shown,
        kind: "malformed",
        path: broken.path,
        message: broken.message,
      },
    );
  }
  if (isReservedPath(run.tree, id)) {
    throw TaskError.notFound(`${shown} was archived meanwhile.`, {
      id: shown,
      archived: true,
    });
  }
  throw TaskError.notFound(
    `No task "${shown}": it was moved or removed meanwhile.`,
    {
      id: shown,
    },
  );
}

/** The status the command writes; the current one for the field commands. */
function targetOf(run: Run, task: Task): Status {
  const own = task.frontmatter.status;
  const resume: Status = task.workspace.state ? "PAUSED" : "TODO";
  switch (run.command) {
    case "schedule":
      return resume;
    case "defer":
      return "BACKLOG";
    case "claim":
      return "IN_PROGRESS";
    case "pause":
    case "handoff":
      return "PAUSED";
    case "release":
      return "TODO";
    case "done":
      return "DONE";
    case "cancel":
      return "CANCELLED";
    case "reopen":
      // The BACKLOG invariant: nothing reopens past an unscheduled ancestor.
      return ancestorsOf(run.tree, task.id).some(
        (ancestor) => ancestor.frontmatter.status === "BACKLOG",
      )
        ? "BACKLOG"
        : resume;
    case "assign":
    case "unassign":
    case "priority":
    case "wait":
    case "unwait":
      return own;
  }
}

/* ------------------------------------------------------------------------ */
/* Authorization                                                            */
/* ------------------------------------------------------------------------ */

/** The claim's own actor from its own session: the task is already theirs. */
function isSameSession(fm: Frontmatter, identity: Identity): boolean {
  return (
    fm.claimed_by === identity.actor && fm.claimed_session === identity.session
  );
}

/**
 * The authorization rules on the task the command names; a cascade's
 * descendants are never checked here (their live work is the cascade
 * liveness rule's). Returns the claim the command passes over: an orphaned
 * one, which protects nothing, or a live or unknown one `--force` overrode.
 */
function authorize(
  run: Run,
  task: Task,
  claimed: ClaimLiveness | null,
): SupersededClaim | null {
  const verdict = judgeAuthorization({
    task,
    ancestors: ancestorsOf(run.tree, task.id),
    owners: run.tree.config.owners,
    identity: run.identity,
    claimed,
    shown: run.shown(task.id),
    command: run.command,
  });
  if (!verdict.admitted) {
    const { refusal } = verdict;
    run.overridable(() => refusal);
  }
  return verdict.superseded;
}

/* ------------------------------------------------------------------------ */
/* Preconditions                                                            */
/* ------------------------------------------------------------------------ */

async function preconditions(
  run: Run,
  task: Task,
  takeover: boolean,
): Promise<void> {
  switch (run.command) {
    case "schedule":
      refuseUnderBacklog(run, task);
      return;
    case "claim":
      // A takeover moves a claim that already passed these when the work
      // started; it must succeed whenever the claim is orphaned and the
      // actor authorized, whatever happened around the task since.
      if (!takeover) await claimPreconditions(run, task);
      return;
    case "pause":
    case "handoff":
      if (!task.workspace.state) throw stateRefusal(run, task, "missing-state");
      return;
    case "release":
      if (task.workspace.state) throw stateRefusal(run, task, "present-state");
      return;
    case "done":
      await donePreconditions(run, task);
      return;
    case "reopen":
      refuseUnderResolved(run, task);
      return;
    case "unassign":
      if (task.frontmatter.assignee === null) throw notAssigned(run, task);
      return;
    case "unwait":
      if (!isWaiting(task)) throw notWaiting(run, task);
      return;
    default:
      return;
  }
}

/** Start gate, open parent, no `BACKLOG` ancestor, no hold. */
async function claimPreconditions(run: Run, task: Task): Promise<void> {
  await checkStartGate(run, task);
  refuseUnderResolved(run, task);
  const ancestors = ancestorsOf(run.tree, task.id);
  refuseUnderBacklogAncestor(run, task, ancestors);
  const holder = ancestors.find(holdsSubtree);
  if (holder !== undefined) {
    run.overridable(() => holdRefusal(run, task, holder));
  }
}

async function donePreconditions(run: Run, task: Task): Promise<void> {
  await checkStartGate(run, task);
  const finish = await run.context.gates.finishGate(run.fresh.load, task);
  if (!finish.satisfied) throw finishGateRefusal(run, task, finish);
}

async function checkStartGate(run: Run, task: Task): Promise<void> {
  const start = await run.context.gates.startGate(run.fresh.load, task);
  if (!start.satisfied) {
    run.overridable(() => startGateRefusal(run, task, start));
  }
}

/**
 * Rules that read the ancestors cannot be confirmed through a manifest that
 * does not parse: fail safe, and name it.
 */
function refuseUnderMalformed(run: Run, task: Task): void {
  const broken = malformedAncestorOf(run.tree, task.id);
  if (broken === null) return;
  const shown = run.shown(task.id);
  const ancestor = run.shown(broken.id);
  throw TaskError.conflict(
    `${run.command} ${shown} depends on its ancestor ${ancestor}, whose task.md is malformed: ${broken.message}. Fix ${broken.path} by hand first.`,
    {
      ...ancestorDetails(run, task, broken.id),
      kind: "malformed-ancestor",
      path: broken.path,
    },
  );
}

/** `schedule` under a `BACKLOG` ancestor: the remedy is one command. */
function refuseUnderBacklog(run: Run, task: Task): void {
  refuseUnderMalformed(run, task);
  refuseUnderBacklogAncestor(run, task, ancestorsOf(run.tree, task.id));
}

/**
 * Names the topmost `BACKLOG` ancestor: scheduling it is the one command
 * that succeeds, and its cascade reaches this task too. Nothing overrides
 * this; the `BACKLOG` subtree is an invariant.
 */
function refuseUnderBacklogAncestor(
  run: Run,
  task: Task,
  ancestors: Task[],
): void {
  const backlog = [...ancestors]
    .reverse()
    .find((ancestor) => ancestor.frontmatter.status === "BACKLOG");
  if (backlog === undefined) return;
  const shown = run.shown(task.id);
  const ancestor = run.shown(backlog.id);
  const what = run.command === "schedule" ? "be scheduled" : "be claimed";
  throw TaskError.conflict(
    `${shown} cannot ${what} under ${ancestor}, which is BACKLOG. Run \`tasks schedule ${ancestor}\` first; it schedules the subtree with it.`,
    { ...ancestorDetails(run, task, backlog.id), kind: "backlog-ancestor" },
  );
}

/** A resolved parent is protected: nothing beneath it reopens or starts. */
function refuseUnderResolved(run: Run, task: Task): void {
  refuseUnderMalformed(run, task);
  // The nearest resolved ancestor; in a valid tree only the parent can be.
  const resolved = ancestorsOf(run.tree, task.id).find((ancestor) =>
    isResolved(ancestor.frontmatter.status),
  );
  if (resolved === undefined) return;
  const shown = run.shown(task.id);
  const ancestor = run.shown(resolved.id);
  const status = resolved.frontmatter.status;
  const what = run.command === "reopen" ? "be reopened" : "be claimed";
  throw TaskError.conflict(
    `${shown} cannot ${what} while ${ancestor} is ${status}. Reopen ${ancestor} first.`,
    {
      ...ancestorDetails(run, task, resolved.id),
      kind: "resolved-ancestor",
      status,
    },
  );
}

/* ------------------------------------------------------------------------ */
/* Cascades                                                                 */
/* ------------------------------------------------------------------------ */

/**
 * The status a cascade gives a descendant, or `null` when it is not reached.
 * Exported for `move`, which defers a subtree it places under a `BACKLOG`
 * parent exactly as `defer` would.
 */
export function cascadeTarget(
  command: TransitionCommand,
  task: Task,
): Status | null {
  const status = task.frontmatter.status;
  switch (command) {
    case "defer":
      return isOpen(status) && status !== "BACKLOG" ? "BACKLOG" : null;
    case "schedule":
      if (status !== "BACKLOG") return null;
      return task.workspace.state ? "PAUSED" : "TODO";
    case "cancel":
      return isOpen(status) ? "CANCELLED" : null;
    default:
      return null;
  }
}

/**
 * The descendants a cascade writes, deepest first. A descendant already in
 * its target status is not reached, which is what makes a repeat complete
 * an interrupted cascade. The cascade liveness rule applies the claimant
 * rule to the whole command: a live or unknown claim that is not the
 * actor's own refuses it, an orphaned one is superseded.
 */
async function planCascade(run: Run, task: Task): Promise<Reach[]> {
  const shown = run.shown(task.id);
  const broken = malformedDescendantsOf(run.tree, task.id);
  if (broken.length > 0) {
    // Whatever such a manifest says, the cascade cannot write it; force does
    // not make it parse.
    const descendants = broken.map((entry) => run.shown(entry.id));
    throw TaskError.conflict(
      `${run.command} ${shown} cannot reach ${descendants.join(", ")}: the task.md cannot be parsed. Fix it by hand first.`,
      { id: shown, kind: "malformed-descendants", descendants },
    );
  }

  const reach: Reach[] = [];
  const live: CascadeClaimDetails["claims"] = [];
  for (const descendant of descendantsOf(run.tree, task.id, {
    deepestFirst: true,
  })) {
    const to = cascadeTarget(run.command, descendant);
    if (to === null) continue;
    const from = descendant.frontmatter.status;
    let superseded: SupersededClaim | null = null;
    if (
      from === "IN_PROGRESS" &&
      !isClaimant(descendant.frontmatter, run.identity)
    ) {
      const claimed = await claimLiveness(run.tree, descendant);
      superseded = supersededClaimOf(
        run.shown(descendant.id),
        descendant.frontmatter,
        claimed,
      );
      if (claimed.liveness !== "orphaned") {
        live.push({
          id: run.shown(descendant.id),
          claimant: descendant.frontmatter.claimed_by ?? "",
          session: descendant.frontmatter.claimed_session,
          liveness: claimed.liveness,
        });
      }
    }
    reach.push({ task: descendant, from, to, superseded });
  }

  if (live.length > 0) {
    run.overridable(() => cascadeClaimRefusal(run, task, live));
  }
  return reach;
}

/* ------------------------------------------------------------------------ */
/* Writing                                                                  */
/* ------------------------------------------------------------------------ */

/**
 * Descendants first, deepest first, each manifest then its log entry; the
 * named task last. Returns whether the named task's manifest was left
 * untouched because the command changed nothing in it.
 */
async function write(
  run: Run,
  task: Task,
  from: Status,
  to: Status,
  superseded: SupersededClaim | null,
  reached: Reach[],
): Promise<boolean> {
  const { now } = run.fresh;
  const message = run.prepared.message;
  const options: LineOptions = { forced: run.forced };

  // `cancel` ends the waits of what it cancels; `defer` and `schedule`
  // leave a wait where it is.
  const ending = ENDS_WAIT.has(run.command);
  for (const reach of reached) {
    const fm = reach.task.frontmatter;
    await writeTask({
      ...reach.task,
      frontmatter: {
        ...fm,
        status: reach.to,
        ...NO_CLAIM,
        ...(ending ? withoutWait(fm) : {}),
        updated: now,
      },
    });
    // Ids in a log are the tree's own: an alias means nothing inside it.
    await appendLogEntry(
      reach.task.dir,
      logEntryFor(run.identity, now, [
        cascadeLine(run.command, task.id, reach.from, reach.to, options),
        supersededLine(reach.superseded),
        ending && fm.waits ? waitedLine(fm.waits) : null,
        message,
      ]),
    );
  }

  const next = nextFrontmatter(run, task, to);
  if (next !== null) await writeTask({ ...task, frontmatter: next });
  // The wait the command ended, or replaced by another: the entry names it.
  const before = task.frontmatter.waits ?? null;
  const after = next === null ? before : (next.waits ?? null);
  const ended =
    before !== null && (after === null || !sameWait(before, after))
      ? before
      : null;
  // A pause that set the assignee kept the task for the caller.
  const kept =
    run.command === "pause" &&
    task.frontmatter.assignee === null &&
    next?.assignee != null
      ? next.assignee
      : null;
  const ids = reached.map((reach) => reach.task.id).sort(compareIds);
  await appendLogEntry(
    task.dir,
    logEntryFor(run.identity, now, [
      firstLine(run, from, to, options, kept),
      supersededLine(superseded),
      ended === null ? null : waitedLine(ended),
      ids.length > 0 ? reachedLine(ids) : null,
      message,
    ]),
  );
  return next === null;
}

/**
 * The manifest after the command, or `null` when it would not change: an
 * `assign` of the current assignee or a `priority` of the current level is
 * a reiteration that the log records and the manifest does not.
 */
function nextFrontmatter(run: Run, task: Task, to: Status): Frontmatter | null {
  const fm = task.frontmatter;
  const { now } = run.fresh;
  const { value, wait } = run.prepared;
  switch (run.command) {
    case "assign":
      return fm.assignee === value
        ? null
        : { ...fm, assignee: value, updated: now };
    case "unassign":
      return { ...fm, assignee: null, updated: now };
    case "priority":
      return fm.priority === value || !isPriority(value)
        ? null
        : { ...fm, priority: value, updated: now };
    case "claim":
      return {
        ...fm,
        status: "IN_PROGRESS",
        claimed_by: run.identity.actor,
        claimed_at: now,
        claimed_session: run.identity.session,
        // Work resumes: whatever the task waited for is no longer awaited.
        ...withoutWait(fm),
        updated: now,
      };
    case "handoff":
      return { ...fm, status: to, ...NO_CLAIM, assignee: value, updated: now };
    case "pause":
      // A person comes back to their own work: the task waits for them. An
      // agent is any run under its name, so its pause leaves the task free.
      return {
        ...fm,
        status: to,
        ...NO_CLAIM,
        assignee: fm.assignee ?? keptFor(run),
        ...(wait === null ? {} : { waits: { ...wait, since: now } }),
        updated: now,
      };
    case "wait": {
      // The same event and actor again: the wait stands as it was set.
      const current = fm.waits ?? null;
      return wait === null ||
        (current !== null && current.for === wait.for && current.by === wait.by)
        ? null
        : { ...fm, waits: { ...wait, since: now }, updated: now };
    }
    case "unwait":
      return { ...fm, waits: null, updated: now };
    default:
      // Every other status is unclaimed: the claim fields go with the claim.
      // Closing a task ends its wait; `defer`, `schedule` and the rest leave
      // a wait where it is.
      return {
        ...fm,
        status: to,
        ...NO_CLAIM,
        ...(ENDS_WAIT.has(run.command) ? withoutWait(fm) : {}),
        updated: now,
      };
  }
}

/**
 * The wait cleared, where the tree defines the field; nothing elsewhere, so
 * a tree without `events:` is written as it always was.
 */
function withoutWait(fm: Frontmatter): Pick<Frontmatter, "waits"> {
  return fm.waits === undefined ? {} : { waits: null };
}

function sameWait(a: Wait, b: Wait): boolean {
  return a.for === b.for && a.by === b.by && a.since === b.since;
}

/** The caller, when their pause would keep the task; `null` for an agent. */
function keptFor(run: Run): string | null {
  return actorTypeOf(run.tree.config, run.identity.actor) === "person"
    ? run.identity.actor
    : null;
}

function firstLine(
  run: Run,
  from: Status,
  to: Status,
  options: LineOptions,
  kept: string | null,
): string {
  const value = run.prepared.value ?? "";
  const { wait } = run.prepared;
  switch (run.command) {
    case "pause":
      return pauseLine(
        kept,
        options,
        wait === null ? null : { ...wait, since: run.fresh.now },
      );
    case "wait":
      return wait === null
        ? transitionLine(run.command, from, to, options)
        : waitLine({ ...wait, since: run.fresh.now }, options);
    case "unwait":
      return unwaitLine(options);
    case "handoff":
      return handoffLine(value, options);
    case "assign":
      return fieldLine("assign", value, options);
    case "unassign":
      return unassignLine(options);
    case "priority":
      return fieldLine("priority", value, options);
    default:
      return transitionLine(run.command, from, to, options);
  }
}

function supersededLine(claim: SupersededClaim | null): string | null {
  return claim === null
    ? null
    : takeoverLine(claim.claimant, claim.session, claim.last_seen);
}

/* ------------------------------------------------------------------------ */
/* After the lock                                                           */
/* ------------------------------------------------------------------------ */

/** The result as the tree reads now, derived for the calling actor. */
async function finish(
  context: CommandContext,
  load: LoadedTree,
  outcome: Outcome,
): Promise<TransitionResult> {
  const latest = context.projects.latest(load);
  const { derived } = await snapshotTree(
    snapshotFromContext(context),
    latest,
    context.identity.actor,
    context.identity.session,
  );
  const entry = derived.get(outcome.id);
  if (entry === undefined) {
    throw TaskError.internal(
      `${context.projects.qualify(latest, outcome.id)} is gone after its own transition.`,
      { id: outcome.id },
    );
  }

  const { command } = outcome;
  const cascading = (CASCADING_COMMANDS as readonly string[]).includes(command);
  // Read before the write as after it: the tasks the command cancels are
  // left out of their own dependents either way.
  const dependents =
    command === "cancel"
      ? await context.gates.dependentsOf(
          [outcome.id, ...outcome.reached].map((id) => ({ tree: latest, id })),
        )
      : null;
  // A pause that set a wait holds the subtree as `wait` does.
  const holding =
    HOLDING_COMMANDS.has(command) ||
    (command === "pause" && entry.json.waits !== undefined);
  const held = holding
    ? descendantsOf(latest.tree, outcome.id).filter((task) =>
        isOpen(task.frontmatter.status),
      ).length
    : 0;

  return {
    command,
    task: entry.json,
    from: outcome.from,
    to: outcome.to,
    forced: outcome.forced,
    cascaded: cascading
      ? outcome.reached.map((id) => context.projects.qualify(latest, id))
      : null,
    dependents,
    holds: held > 0 ? held : null,
    superseded: outcome.superseded,
    unchanged: outcome.unchanged,
    dryRun: outcome.dryRun,
  };
}

/* ------------------------------------------------------------------------ */
/* Refusals                                                                 */
/* ------------------------------------------------------------------------ */

function statusList(statuses: readonly Status[]): string {
  if (statuses.length === OPEN_STATUSES.length) {
    if (OPEN_STATUSES.every((status) => statuses.includes(status))) {
      return "open";
    }
  }
  if (statuses.length <= 1) return statuses.join("");
  return `${statuses.slice(0, -1).join(", ")} or ${statuses[statuses.length - 1]}`;
}

function illegalTransition(run: Run, task: Task, to: Status): TaskError {
  const shown = run.shown(task.id);
  const from = task.frontmatter.status;
  const allowed = [...FROM[run.command]];
  const details: IllegalTransitionDetails = { id: shown, from, to, allowed };
  const applies = `${run.command} applies to ${statusList(allowed)} tasks`;
  // A task being worked takes its wait with the pause that stops the work.
  const instead =
    run.command === "wait" && from === "IN_PROGRESS"
      ? ` Pause it with its wait: tasks pause ${shown} --until <event> -m <text>.`
      : "";
  const message =
    from === to && !FIELD_COMMANDS.has(run.command)
      ? `${shown} is already ${from}; ${applies}.`
      : `Cannot ${run.command} ${shown}: it is ${from}, and ${applies}.${instead}`;
  return TaskError.conflict(message, {
    ...details,
    kind: "illegal-transition",
  });
}

function claimantRecorded(run: Run, task: Task, to: Status): TaskError {
  const shown = run.shown(task.id);
  const fm = task.frontmatter;
  return TaskError.conflict(
    `Cannot wait ${shown}: it is ${fm.status}, but its task.md records ${fm.claimed_by} as its claimant, and a wait is for a task nobody claims. Clear the claim fields of its task.md (tasks validate reports them as claim-fields), then set the wait.`,
    {
      id: shown,
      from: fm.status,
      to,
      allowed: [...FROM[run.command]],
      claimed_by: fm.claimed_by,
      kind: "illegal-transition",
    },
  );
}

function alreadyClaimed(
  run: Run,
  task: Task,
  claimed: ClaimLiveness | null,
): TaskError {
  const shown = run.shown(task.id);
  const fm = task.frontmatter;
  const holder =
    fm.claimed_session === null
      ? `${fm.claimed_by} without a session`
      : `${fm.claimed_by} in session ${fm.claimed_session}`;
  return TaskError.conflict(
    `${shown} is already claimed by ${holder}, the claim this command would take.`,
    {
      ...authorizationDetailsOf(run.shown(task.id), task.frontmatter, claimed),
      kind: "already-claimed",
    },
  );
}

function blockedText(refs: StartGate["refs"]): string {
  return toBlockedBy(refs)
    .map((blocked) => `${blocked.ref} (${blocked.reason})`)
    .join(", ");
}

function startGateRefusal(run: Run, task: Task, start: StartGate): TaskError {
  const shown = run.shown(task.id);
  const details: StartGateDetails = {
    id: shown,
    blocked_by: toBlockedBy(start.refs),
  };
  const what = run.command === "done" ? "be done" : "be claimed";
  return TaskError.conflict(
    `${shown} cannot ${what}: its start gate is not satisfied, blocked by ${blockedText(start.refs)}. Pass --force to override.`,
    { ...details, kind: "start-gate" },
  );
}

function finishGateRefusal(
  run: Run,
  task: Task,
  finish: FinishGate,
): TaskError {
  const shown = run.shown(task.id);
  const details: FinishGateDetails = {
    id: shown,
    open_children: finish.open_children.map((id) => run.shown(id)),
    finishes_after: toBlockedBy(finish.refs),
  };
  const parts: string[] = [];
  if (details.open_children.length > 0) {
    parts.push(`open children ${details.open_children.join(", ")}`);
  }
  if (details.finishes_after.length > 0) {
    parts.push(`it finishes after ${blockedText(finish.refs)}`);
  }
  return TaskError.conflict(
    `${shown} cannot be done: ${parts.join("; ")}. Resolve them first; the finish gate cannot be forced.`,
    { ...details, kind: "finish-gate" },
  );
}

function ancestorDetails(
  run: Run,
  task: Task,
  ancestor: string,
): AncestorDetails {
  return { id: run.shown(task.id), ancestor: run.shown(ancestor) };
}

function holdRefusal(run: Run, task: Task, holder: Task): TaskError {
  const shown = run.shown(task.id);
  const ancestor = run.shown(holder.id);
  const fm = holder.frontmatter;
  // A claim or an assignee first: a waiting holder is one that has neither.
  const why =
    fm.claimed_by !== null || fm.status === "IN_PROGRESS"
      ? `is claimed by ${fm.claimed_by ?? "nobody"}: its work or decision comes first`
      : fm.assignee !== null
        ? `is assigned to ${fm.assignee}: its work or decision comes first`
        : `waits for ${fm.waits?.for ?? "an outside event"}: what it waits for comes first`;
  return TaskError.conflict(
    `${shown} is held by ${ancestor}, which ${why}. Pass --force to claim it anyway.`,
    { ...ancestorDetails(run, task, holder.id), kind: "held" },
  );
}

function stateRefusal(
  run: Run,
  task: Task,
  kind: StateDetails["kind"],
): TaskError {
  const shown = run.shown(task.id);
  const details: StateDetails = { id: shown, kind };
  if (kind === "missing-state") {
    const verb = run.command === "handoff" ? "handing it off" : "pausing";
    return TaskError.conflict(
      `${shown} is IN_PROGRESS and has no state.md; write it before ${verb}: \`tasks state ${shown} --edit\` opens it in your editor, \`tasks state ${shown}\` reads it from stdin.`,
      { ...details },
    );
  }
  return TaskError.conflict(
    `${shown} has a state.md, so the claim produced work; pause it instead of releasing it.`,
    { ...details },
  );
}

/**
 * The claims a cascade would reach, as its refusal names them; shared with
 * `move`, whose refusal over work in progress carries the same `claims`.
 */
export function claimsText(claims: CascadeClaimDetails["claims"]): string {
  return claims
    .map((claim) => {
      const session = claim.session === null ? "" : ` s:${claim.session}`;
      return `${claim.id} (claimed by ${claim.claimant}${session}, ${claim.liveness})`;
    })
    .join(", ");
}

function cascadeClaimRefusal(
  run: Run,
  task: Task,
  claims: CascadeClaimDetails["claims"],
): TaskError {
  const shown = run.shown(task.id);
  const details: CascadeClaimDetails = { id: shown, claims };
  return TaskError.conflict(
    `${run.command} ${shown} would reach work in progress: ${claimsText(claims)}. Wait for the claimant to pause, or pass --force.`,
    { ...details, kind: "cascade-claim" },
  );
}

function notWaiting(run: Run, task: Task): TaskError {
  const shown = run.shown(task.id);
  return TaskError.conflict(
    `${shown} waits for nothing; there is no wait to end.`,
    { id: shown, kind: "not-waiting", waits: null },
  );
}

function notAssigned(run: Run, task: Task): TaskError {
  const shown = run.shown(task.id);
  return TaskError.conflict(
    `${shown} is not assigned; there is nothing to unassign.`,
    { id: shown, kind: "not-assigned", assignee: null },
  );
}
