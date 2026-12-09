import { TaskError } from "../errors.js";
import type { Task } from "./task.js";
import type {
  AuthorizationDetails,
  ClaimLiveness,
  Frontmatter,
  Identity,
  Liveness,
} from "./types.js";

/**
 * The authorization rules every write obeys, transitions and the writes
 * that are not (`state`, dependency edits, `delete`, `move`) alike, in one
 * place so the two cannot drift. A claim that is live or unknown admits only
 * its claimant — the same actor and, when the claim has a session, the same
 * session — which is the fence that stops a session superseded by a takeover
 * from writing over the new claimant's work. An orphaned claim protects
 * nothing: the assignee rule decides, and the write records the claim it
 * went past. An assigned task admits its assignee, the assignees of its
 * ancestors and the owners the tree names; anything else admits anyone.
 * `claim` is the exception: another claim is someone else's work to take
 * over, whoever the actor is.
 *
 * An owner is authorized and nothing more: readiness, holds and the
 * preconditions of a command are decided elsewhere and do not read the
 * owners, so naming one changes who may write, never what is ready.
 */

/**
 * What each command does to a task, as the words after "may": a command's
 * name is a word of the command line and not always a verb (`may priority
 * it`, `may done it`). A command not listed here reads as its own verb.
 */
const ACTS: Readonly<Record<string, string>> = {
  done: "close it",
  handoff: "hand it off",
  priority: "change its priority",
  state: "write its state.md",
  dep: "change what it depends on",
  after: "change what it finishes after",
  set: "set its keys",
  unset: "set its keys",
  wait: "put it on a wait",
  unwait: "end its wait",
};

/** `close it`, `change its priority`, `defer it`: what `command` does. */
export function actOf(command: string): string {
  return Object.hasOwn(ACTS, command) ? ACTS[command]! : `${command} it`;
}

/** A claim a write went past: an orphaned one, or one `--force` overrode. */
export interface SupersededClaim {
  /** The task that carried it, as output names it. */
  id: string;
  claimant: string;
  session: string | null;
  liveness: Liveness;
  /** The claimant session's last heartbeat, or `null` when none is known. */
  last_seen: string | null;
}

export interface AuthorizationFacts {
  /** The task as re-read inside the lock. */
  task: Task;
  /** Its ancestors, for the assignee rule. */
  ancestors: readonly Task[];
  /** The owners of the tree that holds the task; empty when it names none. */
  owners: readonly string[];
  identity: Identity;
  /** The liveness of its claim, or `null` when the caller sees no claim. */
  claimed: ClaimLiveness | null;
  /** The id as output and error details name it. */
  shown: string;
  /**
   * The command, for messages: `claim`, `pause`, `state`, `dep`, `delete`,
   * `move`; its refusal says what the command does (`actOf`).
   */
  command: string;
}

/**
 * Admitted, with the claim the write goes past; or refused, with the
 * refusal `--force` lifts and the claim a forced write then records.
 */
export type Verdict =
  | { admitted: true; superseded: SupersededClaim | null }
  | { admitted: false; refusal: TaskError; superseded: SupersededClaim | null };

/** The claim's own actor, from its own session when it has one. */
export function isClaimant(fm: Frontmatter, identity: Identity): boolean {
  return (
    fm.claimed_by === identity.actor &&
    (fm.claimed_session === null || fm.claimed_session === identity.session)
  );
}

export function judgeAuthorization(facts: AuthorizationFacts): Verdict {
  const { task, identity, claimed, command } = facts;
  if (claimed === null) return assigneeVerdict(facts, null);
  // A claim by the same session was refused before this (`already-claimed`);
  // any other claim is someone else's work to `claim`, whoever the actor is.
  if (command !== "claim" && isClaimant(task.frontmatter, identity)) {
    return { admitted: true, superseded: null };
  }
  const superseded = supersededClaimOf(facts.shown, task.frontmatter, claimed);
  if (claimed.liveness !== "orphaned") {
    return {
      admitted: false,
      refusal: claimantRefusal(facts, claimed),
      superseded,
    };
  }
  // Liveness protects live work; authority governs the rest.
  return assigneeVerdict(facts, superseded);
}

/**
 * Authority flows down: the assignee, or the assignee of an ancestor; and an
 * owner of the tree stands above every task of it.
 */
function assigneeVerdict(
  facts: AuthorizationFacts,
  superseded: SupersededClaim | null,
): Verdict {
  const { task, ancestors, owners, identity } = facts;
  const assignee = task.frontmatter.assignee;
  const actor = identity.actor;
  if (
    assignee === null ||
    assignee === actor ||
    ancestors.some((ancestor) => ancestor.frontmatter.assignee === actor) ||
    owners.includes(actor)
  ) {
    return { admitted: true, superseded };
  }
  return { admitted: false, refusal: assigneeRefusal(facts), superseded };
}

/**
 * The claim a write goes past, for its log entry and its result; `null`
 * when the claim fields name nobody (validation reports them, and a
 * transition clears them like any claim).
 */
export function supersededClaimOf(
  shown: string,
  fm: Frontmatter,
  claimed: ClaimLiveness,
): SupersededClaim | null {
  if (fm.claimed_by === null) return null;
  return {
    id: shown,
    claimant: fm.claimed_by,
    session: fm.claimed_session,
    liveness: claimed.liveness,
    last_seen: claimed.last_seen,
  };
}

/** The `authorization` details: who holds the task, and how alive the claim is. */
export function authorizationDetailsOf(
  shown: string,
  fm: Frontmatter,
  claimed: ClaimLiveness | null,
): AuthorizationDetails {
  return {
    id: shown,
    claimed_by: fm.claimed_by,
    claimed_session: fm.claimed_session,
    assignee: fm.assignee,
    liveness: claimed?.liveness ?? null,
  };
}

/** `alice in session 7f3a (live, last seen <time>)`, for a refusal. */
export function claimText(fm: Frontmatter, claimed: ClaimLiveness): string {
  const who = fm.claimed_by ?? "nobody";
  const session =
    fm.claimed_session === null
      ? "without a session"
      : `in session ${fm.claimed_session}`;
  let state: string;
  switch (claimed.liveness) {
    case "live":
      state = `live, last seen ${claimed.last_seen ?? "just now"}`;
      break;
    case "orphaned":
      state = `orphaned, last seen ${claimed.last_seen ?? "unknown"}`;
      break;
    case "unknown":
      state =
        fm.claimed_session === null
          ? "liveness unknown"
          : "liveness unknown: no heartbeat from that session here";
      break;
  }
  return `${who} ${session} (${state})`;
}

function claimantRefusal(
  facts: AuthorizationFacts,
  claimed: ClaimLiveness,
): TaskError {
  const { task, shown, command } = facts;
  const rule =
    command === "claim"
      ? claimed.liveness === "live"
        ? "a claim on live work is refused"
        : "a claim whose liveness cannot be judged is refused"
      : `only its claimant may ${actOf(command)}`;
  return TaskError.conflict(
    `${shown} is claimed by ${claimText(task.frontmatter, claimed)}; ${rule}. Pass --force to override.`,
    {
      ...authorizationDetailsOf(shown, task.frontmatter, claimed),
      kind: "authorization",
    },
  );
}

/**
 * Whom the assignee rule admits, for its refusal: `agent or the assignee of
 * an ancestor`, and the owners by name where the tree names any.
 */
function admittedText(assignee: string | null, owners: readonly string[]) {
  if (owners.length === 0) return `${assignee} or the assignee of an ancestor`;
  const named = owners.length === 1 ? "the owner" : "an owner";
  return `${assignee}, the assignee of an ancestor or ${named} of this tree (${owners.join(", ")})`;
}

function assigneeRefusal(facts: AuthorizationFacts): TaskError {
  const { task, shown, command, claimed, owners } = facts;
  const assignee = task.frontmatter.assignee;
  return TaskError.conflict(
    `${shown} is assigned to ${assignee}: while no live session claims it, only ${admittedText(assignee, owners)} may ${actOf(command)}. Pass --force to override.`,
    {
      ...authorizationDetailsOf(shown, task.frontmatter, claimed),
      kind: "authorization",
    },
  );
}
