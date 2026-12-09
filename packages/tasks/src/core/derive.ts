import { ancestorPaths, compareIds, isWithin, qualifyId } from "./ids.js";
import type { Task } from "./task.js";
import { toTaskJson } from "./task.js";
import type { Tree } from "./tree.js";
import { compactAge } from "./time.js";
import { ancestorIdsOf } from "./tree.js";
import type {
  BlockedByJson,
  ChildrenProgress,
  ClaimLiveness,
  Derived,
  FinishGate,
  Frontmatter,
  LastEntryJson,
  Liveness,
  Priority,
  ResolvedRef,
  Situation,
  StartGate,
  Status,
  TaskWithDerivedJson,
  Wait,
  Yours,
} from "./types.js";
import { PRIORITY_RANK, higherPriority, isOpen, isResolved } from "./types.js";

/**
 * Derived conditions are computed on every query and never stored. This
 * module is the one place that computes them: pure functions over a snapshot
 * of one tree whose gates and liveness the caller has already resolved, so
 * nothing here touches the disk and every command derives alike.
 */

/* ------------------------------------------------------------------------ */
/* Snapshot                                                                 */
/* ------------------------------------------------------------------------ */

export interface SnapshotTask {
  task: Task;
  /** The alias of the task's tree, or null for the local tree. */
  project: string | null;
  start: StartGate;
  finish: FinishGate;
  /** IN_PROGRESS tasks only; null otherwise. */
  liveness: ClaimLiveness | null;
  lastEntry: LastEntryJson | null;
}

export interface TreeSnapshot {
  tree: Tree;
  project: string | null;
  /** Every live parsed task of the tree. */
  tasks: SnapshotTask[];
}

/** Open descendants a depth-limited overview would hide, by situation. */
export interface BelowCounts {
  waiting: number;
  blocked: number;
  /** Only in a tree that declares events: no task is `pending` elsewhere. */
  pending: number;
}

export interface DerivedTask {
  snapshot: SnapshotTask;
  derived: Derived;
  /** toTaskJson(task, project) merged with derived. */
  json: TaskWithDerivedJson;
  /**
   * How many open descendants are `waiting`, how many `blocked` and how many
   * `pending`, for the `N waiting`, `N blocked` and `N pending` labels of
   * a parent; zeros for a leaf. Not part of the JSON, whose rows carry each
   * task's own situation.
   */
  below: BelowCounts;
}

/* ------------------------------------------------------------------------ */
/* Structure                                                                */
/* ------------------------------------------------------------------------ */

/** What the containment rules need about the whole tree, computed once. */
interface Structure {
  /** Parsed live tasks; the snapshot's copies win over the tree's. */
  byId: Map<string, Task>;
  /** Parsed live children by parent id. */
  children: Map<string, Task[]>;
  /** Malformed live children by parent id: children of unknown status. */
  malformedChildren: Map<string, number>;
  /** Ids with an IN_PROGRESS task strictly beneath them. */
  activeBelow: Set<string>;
  /** Ids with a state.md strictly beneath them. */
  startedBelow: Set<string>;
}

function buildStructure(snapshot: TreeSnapshot): Structure {
  const byId = new Map(snapshot.tree.byId);
  for (const entry of snapshot.tasks) byId.set(entry.task.id, entry.task);

  const structure: Structure = {
    byId,
    children: new Map(),
    malformedChildren: new Map(),
    activeBelow: new Set(),
    startedBelow: new Set(),
  };

  for (const task of byId.values()) {
    if (task.parent !== null) {
      const siblings = structure.children.get(task.parent);
      if (siblings) siblings.push(task);
      else structure.children.set(task.parent, [task]);
    }
    // Every prefix path is marked, groups included: lookups are by task id,
    // so a marked group is never read, and skipping them would cost a check.
    if (task.frontmatter.status === "IN_PROGRESS") {
      for (const above of ancestorPaths(task.id)) {
        structure.activeBelow.add(above);
      }
    }
    if (task.workspace.state) {
      for (const above of ancestorPaths(task.id)) {
        structure.startedBelow.add(above);
      }
    }
  }

  for (const entry of snapshot.tree.malformed) {
    if (entry.id === "" || entry.parent === null) continue;
    const count = structure.malformedChildren.get(entry.parent) ?? 0;
    structure.malformedChildren.set(entry.parent, count + 1);
  }

  return structure;
}

/** What a task's ancestors decide for it. */
interface Lineage {
  /** Parsed ancestors, nearest first. */
  ancestors: Task[];
  /** The nearest ancestor that holds the subtree, unqualified. */
  holder: string | null;
  backlog: boolean;
  resolved: boolean;
  malformed: boolean;
}

/** True when the task waits for an outside event. */
export function isWaiting(task: Task): boolean {
  return task.frontmatter.waits != null;
}

/**
 * A claimed, assigned or waiting task holds its subtree (see Hold in the
 * spec): whoever works on it, must decide on it, or whatever it waits for
 * comes first.
 */
export function holdsSubtree(task: Task): boolean {
  const fm = task.frontmatter;
  // Either claim signal counts, so inconsistent claim fields still hold.
  return (
    fm.status === "IN_PROGRESS" ||
    fm.claimed_by !== null ||
    fm.assignee !== null ||
    isWaiting(task)
  );
}

function lineageOf(tree: Tree, structure: Structure, id: string): Lineage {
  const lineage: Lineage = {
    ancestors: [],
    holder: null,
    backlog: false,
    resolved: false,
    malformed: false,
  };
  for (const ancestorId of ancestorIdsOf(tree, id)) {
    const ancestor = structure.byId.get(ancestorId);
    if (ancestor === undefined) {
      // A malformed ancestor may be claimed or assigned for all anyone can
      // tell; fail safe and let it hold the subtree.
      lineage.malformed = true;
      lineage.holder ??= ancestorId;
      continue;
    }
    lineage.ancestors.push(ancestor);
    const status = ancestor.frontmatter.status;
    if (status === "BACKLOG") lineage.backlog = true;
    if (isResolved(status)) lineage.resolved = true;
    if (lineage.holder === null && holdsSubtree(ancestor)) {
      lineage.holder = ancestorId;
    }
  }
  return lineage;
}

/* ------------------------------------------------------------------------ */
/* Situation                                                                */
/* ------------------------------------------------------------------------ */

/** The facts the situation table reads. */
export interface SituationFacts {
  status: Status;
  started: boolean;
  heldBy: string | null;
  /** The task waits for an outside event. */
  pending: boolean;
  assignee: string | null;
  blocked: boolean;
  closable: boolean;
  openChildren: number;
}

/**
 * The situation table of the spec as an ordered list of predicates: the
 * first row that holds is the situation, so the precedence reads top to
 * bottom here and nowhere else. The last row holds unconditionally. In a
 * valid tree an open task reaches it exactly when it is free and unblocked;
 * only a tree that breaks the BACKLOG or resolved-parent invariant can bring
 * an open task under such an ancestor here while its `ready` stays false.
 */
export const SITUATION_TABLE: ReadonlyArray<
  readonly [Situation, (facts: SituationFacts) => boolean]
> = [
  ["done", (f) => f.status === "DONE"],
  ["cancelled", (f) => f.status === "CANCELLED"],
  // Status alone decides, even when the claim fields disagree with it.
  ["working", (f) => f.status === "IN_PROGRESS"],
  ["parked", (f) => f.status === "BACKLOG" && f.started],
  ["backlog", (f) => f.status === "BACKLOG"],
  ["held", (f) => f.heldBy !== null],
  ["pending", (f) => f.pending],
  ["waiting", (f) => f.status === "PAUSED" && f.assignee !== null],
  ["assigned", (f) => f.assignee !== null],
  ["blocked", (f) => f.blocked],
  ["closable", (f) => f.closable],
  ["open", (f) => f.openChildren > 0],
  ["ready", () => true],
];

export function situationOf(facts: SituationFacts): Situation {
  for (const [situation, holds] of SITUATION_TABLE) {
    if (holds(facts)) return situation;
  }
  return "ready";
}

/* ------------------------------------------------------------------------ */
/* Deriving                                                                 */
/* ------------------------------------------------------------------------ */

/** A claim whose liveness nobody resolved protects itself, as unknown does. */
const UNKNOWN_CLAIM: ClaimLiveness = { liveness: "unknown", last_seen: null };

export function effectivePriority(task: Task, ancestors: Task[]): Priority {
  return ancestors.reduce(
    (level, ancestor) => higherPriority(level, ancestor.frontmatter.priority),
    task.frontmatter.priority,
  );
}

function blockedByOf(start: StartGate): BlockedByJson[] {
  return start.refs
    .filter((ref) => !ref.satisfied)
    .map((ref) => ({
      ref: ref.ref,
      task: ref.task,
      // An unsatisfied reference always has a reason; `missing` is the
      // spec's recommendation for one that cannot be read at all.
      reason: ref.reason ?? "missing",
      status: ref.status,
    }));
}

function deriveTask(
  entry: SnapshotTask,
  tree: Tree,
  structure: Structure,
  actor: string | null,
  session: string | null,
): Derived {
  const { task } = entry;
  const fm = task.frontmatter;
  const open = isOpen(fm.status);
  const lineage = lineageOf(tree, structure, task.id);

  const parsedChildren = structure.children.get(task.id) ?? [];
  const resolvedChildren = parsedChildren.filter((child) =>
    isResolved(child.frontmatter.status),
  ).length;
  const children: ChildrenProgress = {
    // A malformed child is a live child of unknown status: counted open, so
    // progress never claims more than is known and the parent stays open.
    open:
      parsedChildren.length -
      resolvedChildren +
      (structure.malformedChildren.get(task.id) ?? 0),
    resolved: resolvedChildren,
  };

  // Blocked, held and closable are conditions of open tasks only.
  const blocked_by = open ? blockedByOf(entry.start) : [];
  const held_by =
    open && lineage.holder !== null
      ? qualifyId(entry.project, lineage.holder)
      : null;
  const noOpenChild =
    children.open === 0 && entry.finish.open_children.length === 0;
  const closable =
    open &&
    (children.open + children.resolved > 0 || fm.finishes_after.length > 0) &&
    entry.finish.satisfied &&
    noOpenChild;

  const ready =
    (fm.status === "TODO" || fm.status === "PAUSED") &&
    entry.start.satisfied &&
    blocked_by.length === 0 &&
    (fm.assignee === null || fm.assignee === actor) &&
    // What a task waits for outside the tree comes before any work on it.
    !isWaiting(task) &&
    noOpenChild &&
    held_by === null &&
    // A BACKLOG or resolved ancestor means a broken invariant, under which
    // claim refuses; a malformed one is unknown. None is offered as work.
    !lineage.backlog &&
    !lineage.resolved &&
    !lineage.malformed;

  const started = task.workspace.state || structure.startedBelow.has(task.id);
  const claim =
    fm.status === "IN_PROGRESS" ? (entry.liveness ?? UNKNOWN_CLAIM) : null;

  return {
    situation: situationOf({
      status: fm.status,
      started,
      heldBy: held_by,
      pending: isWaiting(task),
      assignee: fm.assignee,
      blocked: blocked_by.length > 0,
      closable,
      openChildren: children.open,
    }),
    blocked_by,
    ready,
    effective_priority: effectivePriority(task, lineage.ancestors),
    held_by,
    started,
    children,
    active: structure.activeBelow.has(task.id),
    waiting_for: fm.status === "PAUSED" ? fm.assignee : null,
    closable,
    liveness: claim?.liveness ?? null,
    last_seen:
      claim !== null && fm.claimed_session !== null ? claim.last_seen : null,
    yours: yoursOf(fm, claim?.liveness ?? null, actor, session),
    last_entry: entry.lastEntry,
  };
}

/**
 * How the task is the viewer's. A claim is this session's when the tokens
 * match, a claim without a token counting as this session's for a viewer
 * without one, as `session-check` counts them; the viewer's other claims
 * are `orphaned` or held `elsewhere` (another live session, or a liveness
 * nobody here can judge); an open task assigned to the viewer and not
 * claimed by them is `inbox`. Null otherwise, for a resolved task, and for
 * the actor-independent view. A claim recorded on an open task that is not
 * `IN_PROGRESS` is a manifest validation reports; it stays the viewer's, as
 * `elsewhere`, so `mine` keeps showing it and nothing invites resuming it.
 * An open task the viewer neither claims nor is assigned, whose wait names
 * them, is `expected`.
 */
function yoursOf(
  fm: Frontmatter,
  liveness: Liveness | null,
  actor: string | null,
  session: string | null,
): Yours | null {
  if (actor === null) return null;
  if (fm.claimed_by === actor && isOpen(fm.status)) {
    if (fm.status !== "IN_PROGRESS") return "elsewhere";
    if (fm.claimed_session === session) return "this-session";
    return liveness === "orphaned" ? "orphaned" : "elsewhere";
  }
  if (!isOpen(fm.status)) return null;
  if (fm.assignee === actor) return "inbox";
  // A step expected of the viewer is on them, whoever may write to the
  // task; a wait that names nobody is on nobody.
  return fm.waits?.by === actor ? "expected" : null;
}

/**
 * Derive every task of one tree for the calling actor and session. A null
 * actor (as for `index.md`) requires no assignee: only unassigned tasks can
 * be ready. The map is keyed by the task's id within its tree, unqualified.
 */
export function deriveTree(
  snapshot: TreeSnapshot,
  actor: string | null,
  session: string | null = null,
): Map<string, DerivedTask> {
  const structure = buildStructure(snapshot);
  const out = new Map<string, DerivedTask>();
  for (const entry of snapshot.tasks) {
    const derived = deriveTask(entry, snapshot.tree, structure, actor, session);
    out.set(entry.task.id, {
      snapshot: entry,
      derived,
      json: { ...toTaskJson(entry.task, entry.project), ...derived },
      below: { waiting: 0, blocked: 0, pending: 0 },
    });
  }
  // A second pass, once every situation is known: each waiting, blocked or
  // pending task counts on every task above it, so an epic shown alone
  // still tells that a leaf beneath it waits on a person, on a dependency
  // or on an outside event. A task counts by its situation, as the filters
  // of `list` select: a deferred task that waits reads `backlog` and is in
  // no count, as one assigned to a person is in none.
  for (const d of out.values()) {
    const { situation } = d.derived;
    if (
      situation !== "waiting" &&
      situation !== "blocked" &&
      situation !== "pending"
    ) {
      continue;
    }
    for (const above of ancestorPaths(d.snapshot.task.id)) {
      const parent = out.get(above);
      if (parent !== undefined) parent.below[situation] += 1;
    }
  }
  return out;
}

/* ------------------------------------------------------------------------ */
/* Ready order and scope                                                    */
/* ------------------------------------------------------------------------ */

function compareText(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

/** Local first, then aliases in the given order, then any other by name. */
function compareProjects(
  a: string | null,
  b: string | null,
  aliasOrder: readonly string[],
): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  const left = aliasOrder.indexOf(a);
  const right = aliasOrder.indexOf(b);
  if (left === -1 && right === -1) return compareText(a, b);
  if (left === -1) return 1;
  if (right === -1) return -1;
  return left - right;
}

/**
 * The ready order: effective priority (urgent first), then PAUSED before
 * TODO (finishing beats starting), then created ascending, then project
 * (local first, then aliases in the order given), then id. Canonical
 * timestamps compare correctly as text.
 */
export function readyComparator(
  a: DerivedTask,
  b: DerivedTask,
  aliasOrder: string[] = [],
): number {
  const left = a.snapshot.task;
  const right = b.snapshot.task;
  const paused = (task: Task) => (task.frontmatter.status === "PAUSED" ? 0 : 1);
  return (
    PRIORITY_RANK[a.derived.effective_priority] -
      PRIORITY_RANK[b.derived.effective_priority] ||
    paused(left) - paused(right) ||
    compareText(left.frontmatter.created, right.frontmatter.created) ||
    compareProjects(a.snapshot.project, b.snapshot.project, aliasOrder) ||
    compareIds(left.id, right.id)
  );
}

export function inScope(id: string, scope: string | null): boolean {
  return scope === null || isWithin(id, scope);
}

/**
 * Tasks with `derived.ready`, within scope (the scope itself or beneath it;
 * null = all), in ready order. A scope is a path of the local tree and
 * applies to the local tree only, so tasks of listed projects pass it; a
 * caller that wants the local tree alone filters them out first.
 */
export function readySet(
  derived: Iterable<DerivedTask>,
  options: { scope: string | null; aliasOrder?: string[] },
): DerivedTask[] {
  return [...derived]
    .filter(
      (d) =>
        d.derived.ready &&
        (d.snapshot.project !== null ||
          inScope(d.snapshot.task.id, options.scope)),
    )
    .sort((a, b) => readyComparator(a, b, options.aliasOrder));
}

/* ------------------------------------------------------------------------ */
/* Filters                                                                  */
/* ------------------------------------------------------------------------ */

export type ListFilterName = Situation | "resolved" | "active";

/**
 * The `list --<filter>` filters: each situation word selects its own
 * situation (`open` is the word for a parent with open children, not "every
 * open task"), `resolved` selects done and cancelled tasks together, and
 * `active` selects the tasks the label marks: an `IN_PROGRESS` task beneath.
 */
export function situationFilter(
  name: ListFilterName,
): (d: DerivedTask) => boolean {
  if (name === "resolved") {
    return (d) => isResolved(d.snapshot.task.frontmatter.status);
  }
  if (name === "active") return (d) => d.derived.active;
  return (d) => d.derived.situation === name;
}

/** The default of `list` and `tree`: every task whose status is open. */
export function hasOpenStatus(d: DerivedTask): boolean {
  return isOpen(d.snapshot.task.frontmatter.status);
}

/** The two timestamps an overview can order or filter by. */
export type TimeKey = "created" | "updated";

export const TIME_KEYS: readonly TimeKey[] = ["created", "updated"];

export function isTimeKey(value: unknown): value is TimeKey {
  return value === "created" || value === "updated";
}

/**
 * The order of `--sort <key>`: the newest first (the latest `created`, or the
 * most recently `updated`), `reverse` the oldest first; ties fall back to the
 * tree order, local tree first. Canonical timestamps compare as text.
 */
export function timeComparator(
  key: TimeKey,
  reverse: boolean,
  aliasOrder: string[] = [],
): (a: DerivedTask, b: DerivedTask) => number {
  return (a, b) => {
    const left = a.snapshot.task.frontmatter[key];
    const right = b.snapshot.task.frontmatter[key];
    const byTime = reverse
      ? compareText(left, right)
      : compareText(right, left);
    return (
      byTime ||
      compareProjects(a.snapshot.project, b.snapshot.project, aliasOrder) ||
      compareIds(a.snapshot.task.id, b.snapshot.task.id)
    );
  };
}

/** The filter of `--updated-before <when>`: last written before `bound`. */
export function updatedBefore(bound: string): (d: DerivedTask) => boolean {
  return (d) => d.snapshot.task.frontmatter.updated < bound;
}

/** The filter of `--created-since <when>`: created at `bound` or after. */
export function createdSince(bound: string): (d: DerivedTask) => boolean {
  return (d) => d.snapshot.task.frontmatter.created >= bound;
}

/** The filter of `--priority <level>`: effective priority at `level` or above. */
export function priorityAtLeast(level: Priority): (d: DerivedTask) => boolean {
  return (d) =>
    PRIORITY_RANK[d.derived.effective_priority] <= PRIORITY_RANK[level];
}

/* ------------------------------------------------------------------------ */
/* Words                                                                    */
/* ------------------------------------------------------------------------ */

/** Resolved children out of live children, as `open N/M` shows them. */
export function progressText(children: ChildrenProgress): string {
  return `${children.resolved}/${children.open + children.resolved}`;
}

/**
 * How a line names a task other than its own, given the id the caller
 * sees (qualified for a listed project): by default the id itself.
 */
export type Namer = (id: string) => string;

/** Every task by its id in full, as the JSON and `index.md` name them. */
export const FULL_IDS: Namer = (id) => id;

/**
 * A reference as a person reads it: the form the command line takes. A
 * resolved reference is named by its target from the caller's point of view,
 * whatever tree stores it — the alias of a listed project, the bare id of a
 * task in the local tree, the stored path of a tree that is not listed —
 * and `name` may give a task the command line can address (`ref.task`) a
 * shorter name it accepts. One that
 * did not resolve is shown as stored, qualified with the task's own alias
 * when the task is foreign and the reference local.
 */
export function referenceText(
  ref: ResolvedRef | null,
  raw: string,
  taskProject: string | null,
  name: Namer = FULL_IDS,
): string {
  if (ref !== null) {
    const full = qualifyId(ref.project, ref.id);
    // A tree that no alias names is reached by its stored path, which may
    // read like an alias: a short name would then name another tree's task.
    return ref.task === null ? full : name(full);
  }
  return taskProject !== null && !raw.includes(":")
    ? qualifyId(taskProject, raw)
    : raw;
}

/**
 * A task a `blocked by` names, as a person reads it, and the reason when
 * waiting cannot help, which the text then carries: `B (cancelled)`.
 */
export interface BlockedPart {
  text: string;
  /** `null` for a task not done yet, which waiting can help. */
  reason: string | null;
}

/**
 * The tasks a `blocked by` names, in stored order. An overview in a
 * terminal may name fewer of them, never dropping a reason.
 */
export function blockedParts(
  d: DerivedTask,
  name: Namer = FULL_IDS,
): BlockedPart[] {
  const byRef = new Map(d.snapshot.start.refs.map((ref) => [ref.ref, ref]));
  return d.derived.blocked_by.map((blocked) => {
    const shown = referenceText(
      byRef.get(blocked.ref) ?? null,
      blocked.ref,
      d.snapshot.project,
      name,
    );
    return blocked.reason === "not-done"
      ? { text: shown, reason: null }
      : { text: `${shown} (${blocked.reason})`, reason: blocked.reason };
  });
}

/** `blocked by A, B (cancelled)`: every part of `blockedParts`, in order. */
export function blockedText(parts: readonly BlockedPart[]): string {
  return `blocked by ${parts.map((part) => part.text).join(", ")}`;
}

/**
 * A wait as an overview words it: the event, then in brackets the actor
 * expected to make it happen, when the wait names one.
 */
export function pendingText(wait: Wait): string {
  return wait.by === null
    ? `pending ${wait.for}`
    : `pending ${wait.for} (${wait.by})`;
}

/**
 * The situation as an overview prints it, with its object; `name` names the
 * tasks it mentions (a holder, the blocking tasks).
 */
export function situationText(d: DerivedTask, name: Namer = FULL_IDS): string {
  const { derived } = d;
  switch (derived.situation) {
    case "working": {
      const by = d.snapshot.task.frontmatter.claimed_by;
      return by === null ? "working" : `working by ${by}`;
    }
    case "held":
      return derived.held_by === null
        ? derived.situation
        : `held by ${name(derived.held_by)}`;
    case "pending": {
      const wait = d.snapshot.task.frontmatter.waits;
      return wait ? pendingText(wait) : derived.situation;
    }
    case "waiting":
      return `waiting for ${derived.waiting_for}`;
    case "assigned":
      return `assigned ${d.snapshot.task.frontmatter.assignee}`;
    case "blocked":
      return blockedText(blockedParts(d, name));
    case "open":
      return `open ${progressText(derived.children)}`;
    default:
      return derived.situation;
  }
}

/**
 * Whether the effective priority, a level other than `normal`, is an
 * ancestor's rather than the task's own.
 */
function priorityInherited(d: DerivedTask): boolean {
  const effective = d.derived.effective_priority;
  return (
    effective !== "normal" && d.snapshot.task.frontmatter.priority !== effective
  );
}

/**
 * The effective priority when not normal, as `index.md` writes it:
 * `high (inherited)` from above. An overview shows the level alone.
 */
export function priorityLabel(d: DerivedTask): string | null {
  const effective = d.derived.effective_priority;
  if (effective === "normal") return null;
  return priorityInherited(d) ? `${effective} (inherited)` : effective;
}

/**
 * Overviews label every IN_PROGRESS task that has a session with its
 * liveness; a claim without a session carries none. Unknown with a session
 * means a heartbeat that never reached this machine, which is worth seeing.
 */
function livenessLabel(d: DerivedTask, now: Date): string | null {
  const fm = d.snapshot.task.frontmatter;
  if (fm.status !== "IN_PROGRESS" || fm.claimed_session === null) return null;
  switch (d.derived.liveness) {
    case "live":
      return "live";
    case "orphaned":
      // How long ago the session was last seen; `show` has the timestamp.
      return d.derived.last_seen === null
        ? "orphaned"
        : `orphaned ${compactAge(d.derived.last_seen, now)}`;
    default:
      return "liveness unknown";
  }
}

/**
 * The label that reports trouble with a claim, or `null`: an orphaned claim,
 * or one whose liveness nobody here can judge. An overview marks it.
 */
export function troubleLabel(d: DerivedTask, now: Date): string | null {
  const label = livenessLabel(d, now);
  return label === null || label === "live" ? null : label;
}

function assigneeLabel(d: DerivedTask): string | null {
  const fm = d.snapshot.task.frontmatter;
  if (fm.assignee === null) return null;
  if (fm.status === "PAUSED") {
    return d.derived.situation === "waiting"
      ? null
      : `waiting for ${fm.assignee}`;
  }
  return d.derived.situation === "assigned" ? null : `assigned ${fm.assignee}`;
}

/** Situations whose word already says that the task's own work began. */
const IMPLIES_STARTED: ReadonlySet<Situation> = new Set([
  "working",
  "parked",
  "waiting",
]);

/**
 * The secondary labels, in a fixed order: started, blocked by (when not the
 * situation), active, the waiting, blocked and pending counts beneath (each
 * the word of the `list` filter that shows them), liveness, the
 * wait (when another situation comes first), the assignee, held by,
 * closable. The priority is not one: overviews give it a column
 * (`priorityLabel`).
 * `started` marks the task's own resume point, where the word does not
 * already imply one: below a parent, progress and `active` say more. A
 * resolved task carries only `active`, which there flags a broken invariant;
 * everything else concerns work still to schedule.
 */
export function labels(
  d: DerivedTask,
  now: Date = new Date(),
  name: Namer = FULL_IDS,
): string[] {
  return labelItems(d, now, name).map((item) =>
    typeof item === "string" ? item : blockedText(item.blocked),
  );
}

/** A label as an overview holds it: words, or the parts of a `blocked by`. */
export type LabelItem = string | { blocked: BlockedPart[] };

/**
 * The secondary labels of `labels`, with `blocked by` as its parts, so that
 * an overview in a terminal can name fewer of them.
 */
export function labelItems(
  d: DerivedTask,
  now: Date = new Date(),
  name: Namer = FULL_IDS,
): LabelItem[] {
  const { derived } = d;
  const task = d.snapshot.task;
  if (isResolved(task.frontmatter.status)) {
    return derived.active ? ["active"] : [];
  }

  const out: LabelItem[] = [];
  const push = (label: string) => out.push(label);
  if (task.workspace.state && !IMPLIES_STARTED.has(derived.situation)) {
    push("started");
  }
  if (derived.blocked_by.length > 0 && derived.situation !== "blocked") {
    out.push({ blocked: blockedParts(d, name) });
  }
  if (derived.active) push("active");
  if (d.below.waiting > 0) push(`${d.below.waiting} waiting`);
  if (d.below.blocked > 0) push(`${d.below.blocked} blocked`);
  // After the two counts that were there before it.
  if (d.below.pending > 0) push(`${d.below.pending} pending`);
  const liveness = livenessLabel(d, now);
  if (liveness !== null) push(liveness);
  const wait = task.frontmatter.waits;
  if (wait && derived.situation !== "pending") push(pendingText(wait));
  const assignee = assigneeLabel(d);
  if (assignee !== null) push(assignee);
  if (derived.held_by !== null && derived.situation !== "held") {
    push(`held by ${name(derived.held_by)}`);
  }
  if (derived.closable && derived.situation !== "closable") {
    push("closable");
  }
  return out;
}
