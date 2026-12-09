import { Command } from "commander";

import type { CommandContext } from "../context.js";
import { openContext } from "../context.js";
import type { Authorization } from "../core/archive.js";
import {
  acceptedId,
  acceptedTask,
  addressTree,
  authorize,
  derivedTaskJson,
  resolveIn,
} from "../core/archive.js";
import { projectPathOf } from "../core/config.js";
import { splitTaskArgument } from "../core/ids.js";
import { withMutation } from "../core/mutate.js";
import type { LoadedTree } from "../core/projects.js";
import { findTask, resolveTaskId, writeTask } from "../core/tree.js";
import type { GateField, ResolvedRef } from "../core/types.js";
import {
  appendLogEntry,
  forcedSuffix,
  logEntryFor,
  passedOverLine,
} from "../core/workspace.js";
import { TaskError, isTaskError } from "../errors.js";
import {
  emitJson,
  emitTaskJson,
  renderDepList,
  ui,
  writeOut,
} from "../output.js";
import { FIELDS_FLAG, FIELDS_HELP } from "./options.js";

/** What distinguishes `dep` from `after`: the field and how to speak of it. */
interface GateSpec {
  /** The one line the command list shows. */
  summary: string;
  name: "dep" | "after";
  field: GateField;
  /** `<task> depends on <ref>`. */
  verb: string;
  /** `<task> does not depend on <ref>`. */
  negated: string;
  description: string;
}

const DEP: GateSpec = {
  name: "dep",
  summary: "edit and inspect depends_on, the start gate",
  field: "depends_on",
  verb: "depends on",
  negated: "does not depend on",
  description:
    "edit and inspect depends_on, the start gate: the tasks that must be\n" +
    "DONE before a task may be claimed or done",
};

const AFTER: GateSpec = {
  name: "after",
  summary:
    "edit and inspect finishes_after, the finish gate beyond the children",
  field: "finishes_after",
  verb: "finishes after",
  negated: "does not finish after",
  description:
    "edit and inspect finishes_after: tasks beyond its own children that\n" +
    "must be resolved before a task may be done; cancel does not wait for them",
};

interface EditOptions {
  force?: boolean;
  json?: boolean;
}

interface ListOptions {
  json?: boolean;
}

type EditAction = "add" | "rm";

/** A reference argument as resolved when the command was accepted. */
interface AcceptedRef {
  /** The tree the argument names. */
  load: LoadedTree;
  /** The id it resolved to there. */
  id: string;
}

/**
 * A reference argument resolved like a task argument — an alias prefix names
 * a listed project, a bare path the local tree, and the path is an exact id
 * or an unambiguous suffix within that tree — once, when the command is
 * accepted, before it waits for the lock: the tree that changes meanwhile
 * never has the suffix rule applied to it again.
 */
async function acceptRef(
  context: CommandContext,
  holder: LoadedTree,
  arg: string,
): Promise<AcceptedRef> {
  const { load, path } = await addressTree(context, arg, "reference");
  const target = context.projects.latest(
    load.key === holder.key ? holder : load,
  );
  const id = resolveTaskId(target.tree, path, {
    qualify: (value) => context.projects.qualifyArgument(target, value),
  });
  return { load: target, id };
}

/**
 * An accepted reference as `holder` must store it, and as the command line
 * names it (what `list` prints). The holder's own tree is read as of the
 * lock the edit runs under; `live` asks for the task to be there still, at
 * exactly that id.
 */
function resolvedForm(
  context: CommandContext,
  holder: LoadedTree,
  accepted: AcceptedRef,
  options: { live?: boolean } = {},
): { stored: string; name: string } {
  const target =
    accepted.load.key === holder.key
      ? holder
      : context.projects.latest(accepted.load);
  const qualify = (value: string) => context.projects.qualify(target, value);
  if (options.live === true && !target.tree.malformedById.has(accepted.id)) {
    findTask(target.tree, accepted.id, (value) =>
      context.projects.qualifyArgument(target, value),
    );
  }
  return {
    stored: context.projects.storedReference(holder, target, accepted.id),
    name: qualify(accepted.id),
  };
}

/**
 * The stored form of an argument taken literally, as a full id in the tree
 * it names, for a reference whose target is gone and so cannot resolve.
 * `null` when no form can be told: a project neither loaded nor configured
 * by the holder.
 */
async function literalForm(
  context: CommandContext,
  holder: LoadedTree,
  arg: string,
  knownId: string | null,
): Promise<string | null> {
  const { prefix, path } = splitTaskArgument(arg);
  const id = knownId ?? path;
  if (prefix === null) {
    return context.projects.storedReference(holder, context.projects.local, id);
  }
  const target = await context.projects.byAlias(prefix);
  if (target.kind === "ok") {
    return context.projects.storedReference(
      holder,
      target.key === holder.key ? holder : target,
      id,
    );
  }
  // Not checked out here: the local tree stores the configured path.
  const configured = holder.local
    ? projectPathOf(holder.tree.config, prefix)
    : undefined;
  return configured === undefined ? null : `${configured}:${id}`;
}

/**
 * The entry of `stored` that `arg` names for removal, in this order: what it
 * resolves to like `add` (the form `list` prints), matched by the target it
 * names so a stored path spelt another way is found too; the argument
 * exactly as stored, for a reference that resolves to nothing; else — when
 * its target is gone — the argument taken as a full id. Resolution comes
 * first because `list` prints the caller's names: in a listed project's
 * task, a bare `x` stored there is that project's `x`, while the caller's
 * bare `x` is the local tree's.
 */
async function storedEntry(
  context: CommandContext,
  holder: LoadedTree,
  stored: readonly string[],
  arg: string,
  accepted: AcceptedRef | Error,
): Promise<string | null> {
  let knownId: string | null = null;
  try {
    if (accepted instanceof Error) throw accepted;
    const { stored: form, name } = resolvedForm(context, holder, accepted);
    if (stored.includes(form)) return form;
    for (const entry of stored) {
      if ((await context.gates.resolveRef(holder, entry)).task === name) {
        return entry;
      }
    }
  } catch (err) {
    if (!isTaskError(err)) throw err;
    // An ambiguous suffix that is also stored verbatim means the stored one.
    if (err.code === "USAGE" && stored.includes(arg)) return arg;
    if (err.code !== "NOT_FOUND") throw err;
    // An archived target is named in full by the error.
    const details = err.details ?? {};
    if (details.archived === true && typeof details.id === "string") {
      knownId = details.id;
    }
  }
  if (stored.includes(arg)) return arg;

  const literal = await literalForm(context, holder, arg, knownId);
  return literal !== null && stored.includes(literal) ? literal : null;
}

function editLine(
  spec: GateSpec,
  action: EditAction,
  refs: readonly string[],
  authorization: Authorization,
): string {
  return `${spec.name} ${action}: ${refs.join(", ")}${forcedSuffix(authorization.forced)}`;
}

function supersededLine(authorization: Authorization): string | null {
  const claim = authorization.superseded;
  return claim === null
    ? null
    : passedOverLine(
        claim.claimant,
        claim.session,
        claim.liveness,
        claim.last_seen,
      );
}

interface EditOutcome {
  /** The task's id inside its tree. */
  id: string;
  shown: string;
  /** Stored forms added or removed. */
  changed: string[];
  /** Stored forms already present (`add` only); nothing was written for them. */
  unchanged: string[];
  /** The field after the edit. */
  refs: string[];
}

async function editGate(
  spec: GateSpec,
  action: EditAction,
  taskArg: string,
  refArgs: string[],
  options: EditOptions,
  command: Command,
): Promise<void> {
  const context = await openContext(command);
  const { load, path } = await addressTree(context, taskArg);
  // The task and every reference, resolved once, here; the lock looks them
  // up by the ids they resolved to.
  const id = acceptedId(context, load, path);
  const holder = context.projects.latest(load);
  const accepted: (AcceptedRef | Error)[] = [];
  for (const arg of refArgs) {
    if (action === "add") {
      accepted.push(await acceptRef(context, holder, arg));
      continue;
    }
    // A reference that resolves to nothing may still be stored as typed:
    // the refusal is weighed against the field under the lock.
    try {
      accepted.push(await acceptRef(context, holder, arg));
    } catch (err) {
      if (!isTaskError(err)) throw err;
      accepted.push(err);
    }
  }

  const outcome = await withMutation(
    context,
    load,
    async (fresh): Promise<EditOutcome> => {
      const task = acceptedTask(context, fresh.load, id);
      const shown = context.projects.qualify(fresh.load, task.id);
      const current = task.frontmatter[spec.field];
      const changed: string[] = [];
      const unchanged: string[] = [];

      if (action === "add") {
        for (const ref of accepted) {
          if (ref instanceof Error) throw ref;
          const { stored } = resolvedForm(context, fresh.load, ref, {
            live: true,
          });
          // Adding what is there is no change: the edit is idempotent.
          if (current.includes(stored) || changed.includes(stored)) {
            if (!unchanged.includes(stored)) unchanged.push(stored);
            continue;
          }
          changed.push(stored);
        }
        // Each new edge starts at this task, so a cycle closed by one of
        // them cannot run through another: checking each alone suffices.
        for (const stored of changed) {
          await context.gates.checkDependencyEdit(
            fresh.load,
            task,
            spec.field,
            stored,
          );
        }
      } else {
        for (const [index, arg] of refArgs.entries()) {
          const stored = await storedEntry(
            context,
            fresh.load,
            current,
            arg,
            accepted[index]!,
          );
          if (stored === null) {
            throw TaskError.notFound(
              `${shown} ${spec.negated} ${arg}; it ${spec.verb} ${current.length === 0 ? "nothing" : current.join(", ")}.`,
              { id: shown, field: spec.field, ref: arg, refs: [...current] },
            );
          }
          if (!changed.includes(stored)) changed.push(stored);
        }
      }

      const refs =
        action === "add"
          ? [...current, ...changed]
          : current.filter((ref) => !changed.includes(ref));
      if (changed.length === 0) {
        return { id: task.id, shown, changed, unchanged, refs };
      }

      // Overridable last, so a forced retry cannot run into another refusal.
      const authorization = await authorize(
        fresh.tree,
        task,
        context.identity,
        { force: options.force, label: shown, command: spec.name },
      );
      const frontmatter = { ...task.frontmatter, updated: fresh.now };
      frontmatter[spec.field] = refs;
      await writeTask({ ...task, frontmatter });
      await appendLogEntry(
        task.dir,
        logEntryFor(context.identity, fresh.now, [
          editLine(spec, action, changed, authorization),
          supersededLine(authorization),
        ]),
      );
      return { id: task.id, shown, changed, unchanged, refs };
    },
  );

  const json = await derivedTaskJson(context, load, outcome.id);
  if (context.json) {
    emitTaskJson(context, json);
    return;
  }

  const lines: string[] = [];
  if (outcome.changed.length > 0) {
    lines.push(
      ui.success(
        `${spec.name} ${action} ${outcome.shown}: ${outcome.changed.join(", ")}`,
      ),
    );
  } else {
    lines.push(
      ui.info(
        `${outcome.shown} already ${spec.verb} ${outcome.unchanged.join(", ")}; nothing changed`,
      ),
    );
  }
  if (outcome.changed.length > 0 && outcome.unchanged.length > 0) {
    lines.push(`  already present: ${outcome.unchanged.join(", ")}`);
  }
  lines.push(
    `  ${ui.dim(`${spec.verb}: ${outcome.refs.length === 0 ? "nothing" : outcome.refs.join(", ")}`)}`,
  );
  // A dependency on cancelled work strands the task: a legal edit, never a
  // silent one. A finish gate is satisfied by a cancelled target.
  const stranded =
    action === "add" && spec.field === "depends_on"
      ? json.blocked_by
          .filter(
            (ref) =>
              ref.reason === "cancelled" && outcome.changed.includes(ref.ref),
          )
          .map((ref) => ref.ref)
      : [];
  if (stranded.length > 0) {
    lines.push(
      `  ${ui.warn(`stranded: ${stranded.join(", ")} ${stranded.length === 1 ? "is" : "are"} CANCELLED, and cancelled work never satisfies a dependency; remove the reference, point it elsewhere, or reopen the target`)}`,
    );
  }
  writeOut(lines.join("\n"));
}

async function listGate(
  spec: GateSpec,
  taskArg: string,
  command: Command,
): Promise<void> {
  const context = await openContext(command);
  const { load, path } = await addressTree(context, taskArg);
  const task = resolveIn(context, load, path);
  // Each list is judged by its own gate: a CANCELLED task satisfies
  // finishes_after, never depends_on.
  const refs: ResolvedRef[] =
    spec.field === "depends_on"
      ? (await context.gates.startGate(load, task)).refs
      : (await context.gates.finishGate(load, task)).refs;
  const id = context.projects.qualify(load, task.id);

  if (context.json) {
    emitJson({ id, field: spec.field, refs });
    return;
  }
  writeOut(`${ui.bold(id)} ${ui.dim(spec.field)}`);
  writeOut(renderDepList(refs));
}

function gateCommand(spec: GateSpec): Command {
  // Before the subcommands: they inherit the override when created.
  const group = new Command(spec.name)
    .summary(spec.summary)
    .description(spec.description)
    .exitOverride()
    // An option on the bare group (`--json`) must not stop it short of its
    // own usage error, whose details the envelope then carries.
    .allowUnknownOption()
    // Without a subcommand there is nothing to do: an error, not help.
    .action(() => {
      throw TaskError.usage(
        `${spec.name} needs a subcommand: ${spec.name} add, ${spec.name} rm or ${spec.name} list.`,
        { command: spec.name, subcommands: ["add", "rm", "list"] },
      );
    });

  group
    .command("add")
    .description(
      "add references to the task; each <ref> resolves like <task> (alias:path,\n" +
        "a full id or an unambiguous suffix) and is stored in full",
    )
    .argument("<task>", "the task to edit")
    .argument("<refs...>", "the tasks to reference")
    .option(
      "--force",
      "override authorization (another session's live claim, an assignee); logged",
    )
    .option("--json", "emit machine-readable JSON")
    .option(FIELDS_FLAG, FIELDS_HELP)
    .action(
      (task: string, refs: string[], options: EditOptions, command: Command) =>
        editGate(spec, "add", task, refs, options, command),
    );

  group
    .command("rm")
    .description(
      "remove references from the task, named as dep list prints them (as for add) or as stored",
    )
    .argument("<task>", "the task to edit")
    .argument("<refs...>", "the references to remove")
    .option(
      "--force",
      "override authorization (another session's live claim, an assignee); logged",
    )
    .option("--json", "emit machine-readable JSON")
    .option(FIELDS_FLAG, FIELDS_HELP)
    .action(
      (task: string, refs: string[], options: EditOptions, command: Command) =>
        editGate(spec, "rm", task, refs, options, command),
    );

  group
    .command("list")
    .description("show each reference and whether it is satisfied, and why not")
    .argument("<task>", "the task to inspect")
    .option("--json", "emit machine-readable JSON")
    .action((task: string, _options: ListOptions, command: Command) =>
      listGate(spec, task, command),
    );

  return group;
}

export function depCommand(): Command {
  return gateCommand(DEP);
}

export function afterCommand(): Command {
  return gateCommand(AFTER);
}
