import path from "node:path";

import { Command } from "commander";

import type { CommandContext } from "../context.js";
import { openContext } from "../context.js";
import {
  addressTree,
  authorize,
  displayPath,
  resolveIn,
} from "../core/archive.js";
import { withMutation } from "../core/mutate.js";
import { STATE_FILENAME } from "../core/types.js";
import { readState, writeState } from "../core/workspace.js";
import { TaskError } from "../errors.js";
import { emitJson, ui, uiErr, writeErr, writeOut } from "../output.js";
import type { EditedTask } from "./edit.js";
import { editedTask, pinTask } from "./edit.js";
import type { EditTarget } from "./editor.js";
import { discardEdit, editInEditor, keptEdit } from "./editor.js";

/** What `--edit` opens when the task has no resume point yet. */
export const STATE_SKELETON = "## Done\n\n## Verified\n\n## Open\n\n## Next\n";

interface StateOptions {
  edit?: boolean;
  force?: boolean;
  json?: boolean;
}

export interface StateResult {
  id: string;
  /** Absolute path of `state.md`. */
  path: string;
  /** Size of what was written, in UTF-8 bytes. */
  bytes: number;
}

/**
 * The whole of a stream as UTF-8: the new `state.md` when no `--edit` is
 * given. `process.stdin` is read at call time, so a test can substitute it.
 */
export async function readStdin(
  stream: NodeJS.ReadableStream = process.stdin,
): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** `state --edit`: the copy the editor opens, and what its messages say. */
const STATE_EDIT: EditTarget = {
  filename: STATE_FILENAME,
  what: STATE_FILENAME,
  noEditor:
    "--edit needs an editor: set VISUAL or EDITOR, or pipe the new state.md to `tasks state <task>` on standard input.",
};

function assertNotEmpty(content: string): void {
  if (content.trim().length === 0) {
    throw TaskError.usage(
      "Refusing to write an empty state.md: it is the task's resume point.",
      { bytes: Buffer.byteLength(content, "utf8") },
    );
  }
}

async function writeResumePoint(
  context: CommandContext,
  target: EditedTask,
  content: string,
  options: StateOptions,
  /** The `state.md` the editor started from, `undefined` without --edit. */
  basis: string | null | undefined,
): Promise<StateResult> {
  // No transition, no log entry, no manifest change. index.md is refreshed
  // as after any write: whether state.md exists decides `parked`. The task
  // is the one the argument resolved to before input was read or the editor
  // opened, looked up again by its id, in the directory it had then.
  return withMutation(context, target.load, async (fresh) => {
    const task = await editedTask(context, fresh.load, target);
    const shown = context.projects.qualify(fresh.load, task.id);
    // The fence: re-checked inside the lock, so a session whose claim was
    // taken over learns of it here instead of overwriting the new
    // claimant's resume point.
    await authorize(fresh.tree, task, context.identity, {
      force: options.force,
      label: shown,
      command: "state",
    });
    if (basis !== undefined && (await readState(task.dir)) !== basis) {
      throw TaskError.conflict(
        `${shown}: state.md changed while it was being edited; nothing was written.`,
        { id: shown, kind: "state-changed" },
      );
    }
    await writeState(task.dir, content);
    return {
      id: shown,
      path: path.join(task.dir, STATE_FILENAME),
      bytes: Buffer.byteLength(content, "utf8"),
    };
  });
}

export function stateCommand(): Command {
  return new Command("state")
    .summary(
      "replace a task's state.md from standard input, or edit it with --edit",
    )
    .description(
      "replace a task's state.md, its resume point, with standard input, or\n" +
        "edit it in $VISUAL / $EDITOR with --edit; no transition, no log entry,\n" +
        "and a claimed task is written only by its claimant's session",
    )
    .argument("<task>", "the task whose state.md to write")
    .option("--edit", "open the current state.md (or a skeleton) in the editor")
    .option(
      "--force",
      "override authorization (another session's live claim, an assignee)",
    )
    .option("--json", "emit machine-readable JSON")
    .exitOverride()
    .action(async (arg: string, options: StateOptions, command: Command) => {
      const context = await openContext(command);
      const addressed = await addressTree(context, arg);

      // Fail before reading input or opening an editor when the write would
      // be refused anyway; the lock re-checks all of it.
      const task = resolveIn(context, addressed.load, addressed.path);
      await authorize(addressed.load.tree, task, context.identity, {
        force: options.force,
        label: context.projects.qualify(addressed.load, task.id),
        command: "state",
      });

      let result: StateResult;
      if (options.edit === true) {
        const target = await pinTask(context, addressed.load, task);
        const basis = await readState(task.dir);
        const edited = await editInEditor(basis ?? STATE_SKELETON, STATE_EDIT, {
          json: context.json,
        });
        try {
          assertNotEmpty(edited.content);
        } catch (err) {
          await discardEdit(edited.dir);
          throw err;
        }
        try {
          result = await writeResumePoint(
            context,
            target,
            edited.content,
            options,
            basis,
          );
        } catch (err) {
          // The editor's copy stays, so the person's text is never lost.
          throw keptEdit(err, edited.file);
        }
        await discardEdit(edited.dir);
      } else {
        // A hint on stderr would break the one JSON document an error is.
        if (process.stdin.isTTY && !context.json) {
          writeErr(
            uiErr.dim(
              "Reading the new state.md from standard input; end it with Ctrl-D (or use --edit).",
            ),
          );
        }
        const target = await pinTask(context, addressed.load, task, "input");
        const content = await readStdin();
        assertNotEmpty(content);
        result = await writeResumePoint(
          context,
          target,
          content,
          options,
          undefined,
        );
      }

      if (context.json) {
        emitJson(result);
        return;
      }
      writeOut(
        ui.success(
          `state ${result.id}: wrote ${result.bytes} bytes to ${displayPath(result.path)}`,
        ),
      );
    });
}
