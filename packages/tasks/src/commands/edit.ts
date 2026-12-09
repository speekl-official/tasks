import fs from "node:fs/promises";
import path from "node:path";

import { Command } from "commander";

import type { CommandContext } from "../context.js";
import { openContext } from "../context.js";
import type { Authorization } from "../core/archive.js";
import {
  addressTree,
  authorize,
  derivedTaskJson,
  displayPath,
  resolveIn,
} from "../core/archive.js";
import { normalizeBody } from "../core/frontmatter.js";
import { withMutation } from "../core/mutate.js";
import type { LoadedTree } from "../core/projects.js";
import type { Task } from "../core/task.js";
import { findTask, writeTask } from "../core/tree.js";
import { TASK_FILENAME } from "../core/types.js";
import {
  appendLogEntry,
  forcedSuffix,
  logEntryFor,
  passedOverLine,
} from "../core/workspace.js";
import { TaskError } from "../errors.js";
import { emitTaskJson, ui, writeOut } from "../output.js";
import type { EditTarget } from "./editor.js";
import { discardEdit, editInEditor, keptEdit } from "./editor.js";
import { FIELDS_FLAG, FIELDS_HELP } from "./options.js";
import { TASK_ARGUMENT_HELP } from "./show.js";

/**
 * `tasks edit <task>`: the body of `task.md` in the caller's editor. The
 * body is the author's, and this is the one way the CLI writes a body a
 * person composed: the frontmatter is not what is edited (its fields change
 * through their commands), and comes back in canonical form with `updated`
 * stamped, as after any write of the file.
 */

/** The copy of a body the editor opens, and what its messages say. */
export const BODY_EDIT: EditTarget = {
  filename: TASK_FILENAME,
  what: "the body of task.md",
  noEditor:
    "An editor is needed to edit a task's body: set VISUAL or EDITOR to the command that opens yours (EDITOR=nano, VISUAL='code --wait').",
};

interface EditOptions {
  force?: boolean;
  json?: boolean;
}

export interface BodyWrite {
  /** The task's id inside its tree. */
  id: string;
  /** The id as output names it. */
  shown: string;
  /** Absolute path of `task.md`. */
  file: string;
}

/**
 * Refuse an edit that leaves nothing: the body is the task's definition, and
 * an empty file is how an editor reports a person who gave up.
 */
export function editedBody(content: string): string {
  const body = normalizeBody(content);
  if (body === "") {
    throw TaskError.usage(
      "Refusing to write an empty body: it is the task's definition. Nothing was written.",
      { bytes: Buffer.byteLength(content, "utf8") },
    );
  }
  return body;
}

/** What a write that went past a claim, or needed force, records of it. */
function passedOver(authorization: Authorization): string | null {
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

/**
 * Which directory on the file system a task's is: its device and inode.
 * `null` where the file system reports no usable identity (an inode of 0),
 * and the comparison is then skipped.
 */
export interface DirIdentity {
  dev: bigint;
  ino: bigint;
}

/** The identity of the directory `dir` as it is now. */
export async function dirIdentity(dir: string): Promise<DirIdentity | null> {
  const stat = await fs.stat(dir, { bigint: true });
  return stat.ino === 0n ? null : { dev: stat.dev, ino: stat.ino };
}

/** The task an editor was opened for: its tree, its id there, its directory. */
export interface EditedTask {
  load: LoadedTree;
  /** The id the argument resolved to before the editor opened. */
  id: string;
  /**
   * The task's directory as it was then. A path names whatever lies at it:
   * a task moved away and another created at its id has the same id, and
   * only its directory tells them apart. `tasks move` renames the
   * directory, so a task moved away and back is still itself.
   */
  identity: DirIdentity | null;
  /** What the text was written for, as a refusal names it. */
  source?: "editor" | "input";
}

/**
 * Pin `task`, just resolved in `load`, before the editor opens or input is
 * read: its id and its directory's identity.
 */
export async function pinTask(
  context: CommandContext,
  load: LoadedTree,
  task: Task,
  source: EditedTask["source"] = "editor",
): Promise<EditedTask> {
  let identity: DirIdentity | null;
  try {
    identity = await dirIdentity(task.dir);
  } catch {
    const shown = context.projects.qualifyArgument(load, task.id);
    throw TaskError.notFound(`No task "${shown}".`, { id: shown });
  }
  return { load, id: task.id, identity, source };
}

/**
 * The task an editor was opened for, as `load` holds it now: looked up by
 * the id the argument resolved to, exactly, never by the argument again (a
 * task that came to match it meanwhile is another task), and only when its
 * directory is the one the editor was opened for. One that is gone
 * (deleted, moved, archived) is not found; one replaced by another task at
 * the same id is not found either.
 */
export async function editedTask(
  context: CommandContext,
  load: LoadedTree,
  target: EditedTask,
): Promise<Task> {
  const task = findTask(load.tree, target.id, (value) =>
    context.projects.qualifyArgument(load, value),
  );
  // Skipped where the file system gives no identity to compare.
  if (target.identity === null) return task;
  const shown = context.projects.qualifyArgument(load, task.id);
  let now: DirIdentity | null;
  try {
    now = await dirIdentity(task.dir);
  } catch {
    // Removed since the tree was read: gone, as a lookup would find it.
    throw TaskError.notFound(`No task "${shown}".`, { id: shown });
  }
  if (
    now === null ||
    (now.dev === target.identity.dev && now.ino === target.identity.ino)
  ) {
    return task;
  }
  const opened =
    target.source === "input"
      ? "standard input was read for"
      : "the editor was opened for";
  throw TaskError.notFound(
    `${shown}: the task ${opened} is no longer at this id, and another task is there now; nothing was written.`,
    { id: shown, kind: "task-replaced" },
  );
}

/**
 * Replace the task's body with `body`, under the lock, when the body is
 * still the `basis` the editor started from: a writer that changed it
 * meanwhile (a `note`, another edit, a hand edit) is never overwritten.
 *
 * `authorized` is the write of a task's own creator in `new --edit`, part
 * of creating it. Any other edit passes the rules of every write to a task;
 * one that only `--force` let through, or that went past a claim, is logged,
 * since a force is always recorded. An ordinary edit leaves no entry: the
 * log is what happened to the task, and its definition is read from the
 * file.
 */
export async function writeBody(
  context: CommandContext,
  target: EditedTask,
  body: string,
  basis: string,
  options: { force?: boolean; authorized?: boolean } = {},
): Promise<BodyWrite> {
  return withMutation(context, target.load, async (fresh) => {
    const task = await editedTask(context, fresh.load, target);
    const shown = context.projects.qualify(fresh.load, task.id);
    const authorization =
      options.authorized === true
        ? null
        : await authorize(fresh.tree, task, context.identity, {
            force: options.force,
            label: shown,
            command: "edit",
          });
    if (task.body !== basis) {
      throw TaskError.conflict(
        `${shown}: the body of task.md changed while it was being edited; nothing was written.`,
        { id: shown, kind: "body-changed" },
      );
    }
    await writeTask({
      ...task,
      frontmatter: { ...task.frontmatter, updated: fresh.now },
      body,
    });
    if (
      authorization !== null &&
      (authorization.forced || authorization.superseded !== null)
    ) {
      await appendLogEntry(
        task.dir,
        logEntryFor(context.identity, fresh.now, [
          `edit${forcedSuffix(authorization.forced)}`,
          passedOver(authorization),
        ]),
      );
    }
    return { id: task.id, shown, file: path.join(task.dir, TASK_FILENAME) };
  });
}

export function editCommand(): Command {
  return new Command("edit")
    .summary("edit a task's body in your editor")
    .description(
      "open the body of a task's task.md, its definition, in $VISUAL / $EDITOR\n" +
        "and write back what the editor saved; the frontmatter is not edited (its\n" +
        "fields change through their commands) and no transition is made",
    )
    .argument("<task>", TASK_ARGUMENT_HELP)
    .option(
      "--force",
      "override authorization (another session's live claim, an assignee); logged as forced",
    )
    .option("--json", "emit machine-readable JSON")
    .option(FIELDS_FLAG, FIELDS_HELP)
    .exitOverride()
    .action(async (arg: string, options: EditOptions, command: Command) => {
      const context = await openContext(command);
      const addressed = await addressTree(context, arg);

      // Fail before opening an editor when the write would be refused
      // anyway; the lock re-checks all of it.
      const task = resolveIn(context, addressed.load, addressed.path);
      const shown = context.projects.qualify(addressed.load, task.id);
      await authorize(addressed.load.tree, task, context.identity, {
        force: options.force,
        label: shown,
        command: "edit",
      });

      const target = await pinTask(context, addressed.load, task);
      const basis = task.body;
      const edited = await editInEditor(`${basis}\n`, BODY_EDIT, {
        json: context.json,
      });
      let body: string;
      try {
        body = editedBody(edited.content);
      } catch (err) {
        await discardEdit(edited.dir);
        throw err;
      }

      const changed = body !== basis;
      try {
        if (changed) {
          await writeBody(context, target, body, basis, {
            force: options.force,
          });
        } else {
          // An unchanged save answers with the task as it is now, so it is
          // read again, and the task must still be the one opened.
          await editedTask(
            context,
            await context.projects.reload(addressed.load),
            target,
          );
        }
      } catch (err) {
        // The editor's copy stays, so the person's text is never lost.
        throw keptEdit(err, edited.file);
      }
      await discardEdit(edited.dir);

      const json = await derivedTaskJson(context, addressed.load, task.id);
      if (context.json) {
        emitTaskJson(context, json);
        return;
      }
      writeOut(
        changed
          ? ui.success(
              `edit ${shown}: wrote the body of ${displayPath(path.join(json.path, TASK_FILENAME))}`,
            )
          : ui.info(`edit ${shown}: no change, nothing was written`),
      );
    });
}
