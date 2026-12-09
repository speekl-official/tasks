import path from "node:path";

import { Command } from "commander";

import type { CommandContext } from "../context.js";
import { openContext } from "../context.js";
import { assertListedActor } from "../core/actors.js";
import {
  addressTree,
  checkPlacement,
  derivedTaskJson,
  displayPath,
} from "../core/archive.js";
import { PATH_RULE, compareIds, isTaskPath, slugOf } from "../core/ids.js";
import { withMutation } from "../core/mutate.js";
import { assertActor } from "../core/sessions.js";
import { normalizeBody } from "../core/frontmatter.js";
import { isOpenTask, makeTask } from "../core/task.js";
import { taskBodyTemplate } from "../core/templates.js";
import type { Tree } from "../core/tree.js";
import {
  descendantsOf,
  isGroup,
  malformedDescendantsOf,
  taskDir,
  writeTask,
} from "../core/tree.js";
import type { Frontmatter, Priority, Status } from "../core/types.js";
import {
  DEFAULT_PRIORITY,
  PRIORITIES,
  TASK_FILENAME,
  isPriority,
} from "../core/types.js";
import {
  appendLogEntry,
  creationLine,
  logEntryFor,
} from "../core/workspace.js";
import { TaskError, isTaskError } from "../errors.js";
import {
  emitTaskJson,
  renderTransitionResult,
  ui,
  writeOut,
} from "../output.js";
import type { EditedTask } from "./edit.js";
import {
  BODY_EDIT,
  dirIdentity,
  editedBody,
  editedTask,
  writeBody,
} from "./edit.js";
import {
  discardEdit,
  editInEditor,
  keptEdit,
  requireEditor,
} from "./editor.js";
import { FIELDS_FLAG, FIELDS_HELP } from "./options.js";

interface NewOptions {
  backlog?: boolean;
  assign?: string;
  priority?: string;
  description?: string;
  edit?: boolean;
  json?: boolean;
}

/** The path of an argument, without the alias of a listed project. */
function pathPart(arg: string): string {
  return arg.slice(arg.lastIndexOf(":") + 1);
}

/**
 * The title is the first heading of the body, so it is one line of text.
 * With one argument and no title the message says which of the two is
 * missing: an argument that is no path was meant as the title, and the path
 * is what the caller left out. No title at all was the parser's refusal
 * while the parser required one, so its `kind` is still `parser`; a blank
 * title was never the parser's to refuse.
 */
function parseTitle(arg: string, words: string[]): string {
  const title = words.join(" ").trim();
  if (title.length === 0) {
    const kind = words.length === 0 ? { kind: "parser" } : {};
    const rest = pathPart(arg);
    if (isTaskPath(rest)) {
      throw TaskError.usage(
        `A task needs a title after its path: tasks new ${arg} "<title>".`,
        { ...kind, path: arg, title },
      );
    }
    if (rest.endsWith("/") && isTaskPath(rest.slice(0, -1))) {
      throw TaskError.usage(
        `"${arg}" says where the task goes; it needs the task's own name and a title: tasks new ${arg}<name> "<title>".`,
        { ...kind, path: arg, title },
      );
    }
    const slug = slugOf(arg);
    throw TaskError.usage(
      `tasks new needs the task's path before its title, for example \`tasks new ${slug ?? "<path>"} ${JSON.stringify(arg)}\`. The path is where the task goes and how it is named from then on: ${PATH_RULE}.`,
      { ...kind, title: arg, suggestion: slug },
    );
  }
  if (/[\r\n]/.test(title)) {
    throw TaskError.usage(
      "A title is one line: it becomes the task's level-one heading.",
      { title },
    );
  }
  return title;
}

/**
 * A task created at a group's path adopts the tasks beneath it. Created in
 * BACKLOG, it would leave any of them that is open, and not BACKLOG itself,
 * scheduled inside an unscheduled subtree, which the containment invariant
 * forbids; an unreadable one may be such a task, so it refuses too. Created
 * in TODO, the task breaks nothing, and `defer` can then reach the subtree.
 */
function assertNothingScheduledBeneath(
  tree: Tree,
  id: string,
  qualify: (id: string) => string,
): void {
  const scheduled = [
    ...descendantsOf(tree, id)
      .filter(
        (task) => isOpenTask(task) && task.frontmatter.status !== "BACKLOG",
      )
      .map((task) => task.id),
    ...malformedDescendantsOf(tree, id).map((entry) => entry.id),
  ]
    .sort(compareIds)
    .map(qualify);
  if (scheduled.length === 0) return;
  throw TaskError.conflict(
    `${qualify(id)} cannot be created in BACKLOG over ${scheduled.join(", ")}: every open task beneath a BACKLOG task must be BACKLOG too. Create it in TODO and defer it, which reaches the whole subtree.`,
    {
      id: qualify(id),
      kind: "backlog-invariant",
      descendants: scheduled,
    },
  );
}

/**
 * How many tasks a task created at `id` takes as its children: the tasks
 * beneath a group at that path whose nearest task above was `parent`, the
 * new task's own parent. Zero when the path was no group, or held none.
 */
function adoptedChildren(
  tree: Tree,
  id: string,
  parent: string | null,
): number {
  if (!isGroup(tree, id)) return 0;
  return [
    ...descendantsOf(tree, id),
    ...malformedDescendantsOf(tree, id),
  ].filter((task) => task.parent === parent).length;
}

/**
 * A path that ends with "/" names where the task goes and stops short of the
 * task. It stays an error, with a full path to accept or change: the last
 * name comes from the title. Nothing is named for the caller, since an id is
 * read in every listing for as long as the task lives.
 */
function assertNamesTask(arg: string, title: string): void {
  const rest = pathPart(arg);
  if (!rest.endsWith("/") || !isTaskPath(rest.slice(0, -1))) return;
  const slug = slugOf(title);
  const proposed = `${arg}${slug ?? "<name>"}`;
  throw TaskError.usage(
    `"${arg}" ends with "/": it says where the task goes and not what it is called. Add the task's own name, for example \`tasks new ${proposed} ${JSON.stringify(title)}\`; the name is yours to choose, it is read in every listing for as long as the task lives.`,
    { path: arg, suggestion: slug === null ? null : proposed },
  );
}

/** `--description`: the text under `## Description`, as the caller wrote it. */
function parseDescription(value: string | undefined): string | null {
  if (value === undefined) return null;
  const text = normalizeBody(value);
  if (text === "") {
    throw TaskError.usage(
      "--description needs the text that goes under ## Description.",
      { description: value },
    );
  }
  return text;
}

function parsePriority(value: string | undefined): Priority {
  if (value === undefined) return DEFAULT_PRIORITY;
  if (!isPriority(value)) {
    throw TaskError.usage(
      `Invalid --priority "${value}": expected one of ${PRIORITIES.join(", ")}.`,
      { priority: value, allowed: [...PRIORITIES] },
    );
  }
  return value;
}

/**
 * The new task's body in the caller's editor. Returns whether the editor
 * changed it; an unchanged save writes nothing. The write is the creator's
 * own, part of creating the task, so it needs no authorization of its own:
 * a task created with `--assign agent` is still its creator's to word.
 */
async function editNewBody(
  context: CommandContext,
  target: EditedTask,
): Promise<boolean> {
  // The path is the new task's id, in full: looked up exactly, in the
  // directory the command created, here and after the editor closes.
  const task = await editedTask(
    context,
    context.projects.latest(target.load),
    target,
  );
  const basis = task.body;
  const edit = await editInEditor(`${basis}\n`, BODY_EDIT, {
    json: context.json,
  });
  let body: string;
  try {
    body = editedBody(edit.content);
  } catch (err) {
    await discardEdit(edit.dir);
    throw err;
  }
  try {
    if (body !== basis) {
      await writeBody(context, target, body, basis, { authorized: true });
    } else {
      // An unchanged save answers with the task as it is now, so it is read
      // again, and the task must still be the one created.
      await editedTask(
        context,
        await context.projects.reload(target.load),
        target,
      );
    }
  } catch (err) {
    throw keptEdit(err, edit.file);
  }
  await discardEdit(edit.dir);
  return body !== basis;
}

/**
 * A failure of `--edit` after the task was created: the same error, saying
 * that the task was created and, while it is still there, how to open its
 * body again. One that is gone (deleted, moved, replaced) is said to be.
 */
function createdAnyway(err: unknown, shown: string): unknown {
  if (!isTaskError(err)) return err;
  const after =
    err.code === "NOT_FOUND"
      ? `${shown} was created, then moved or deleted while the editor was open.`
      : `${shown} was created with the scaffolded body; \`tasks edit ${shown}\` opens it again.`;
  return new TaskError(err.code, `${err.message} ${after}`, {
    ...err.details,
    created: shown,
  });
}

export function newCommand(): Command {
  // The title is required, and the action checks it rather than the parser,
  // which would name a missing `title` when the path is what was left out.
  return new Command("new")
    .usage("[options] <path> <title...>")
    .summary(
      "create a task at <path>; an existing group at the path becomes the task",
    )
    .description(
      "create a task at <path>, in TODO (BACKLOG under a BACKLOG parent);\n" +
        "groups are created on demand, and an existing group at the path\n" +
        "becomes the task, its tasks now the task's children",
    )
    .argument(
      "<path>",
      "the new task's id, e.g. auth-rework/token-schema; alias:path creates it in a listed project",
    )
    .argument("[title...]", "the title: the first heading of task.md")
    .option("--backlog", "create it in BACKLOG, not yet scheduled")
    .option("--assign <actor>", "set the assignee, who must act on it next")
    .option("--priority <level>", `set the priority: ${PRIORITIES.join(", ")}`)
    .option(
      "--description <text>",
      "write this text under ## Description of the new task.md",
    )
    .option(
      "--edit",
      "open the new task's body in $VISUAL / $EDITOR once it is created",
    )
    .option("--json", "emit machine-readable JSON")
    .option(FIELDS_FLAG, FIELDS_HELP)
    .exitOverride()
    .action(
      async (
        arg: string,
        words: string[],
        options: NewOptions,
        command: Command,
      ) => {
        // Arguments first: a malformed invocation fails before any tree is read.
        const title = parseTitle(arg, words);
        assertNamesTask(arg, title);
        const description = parseDescription(options.description);
        const assignee =
          options.assign === undefined
            ? null
            : assertActor(options.assign, "--assign");
        const priority = parsePriority(options.priority);
        // `--edit` without an editor is refused here, with nothing created.
        if (options.edit === true) requireEditor(BODY_EDIT);

        const context = await openContext(command);
        // The destination is a new path, never resolved as a suffix.
        const { load, path: id } = await addressTree(context, arg, "path");

        const created = await withMutation(context, load, async (fresh) => {
          // The roster of the tree that will hold the task, as it is now.
          if (assignee !== null) {
            assertListedActor(
              fresh.tree.config,
              fresh.tree.project,
              assignee,
              "--assign",
            );
          }
          const placement = await checkPlacement(fresh.tree, id, {
            qualify: (value) => context.projects.qualify(fresh.load, value),
          });
          // A BACKLOG ancestor keeps its whole subtree unscheduled.
          const status: Status =
            placement.backlog !== null || options.backlog === true
              ? "BACKLOG"
              : "TODO";
          const adopted = adoptedChildren(fresh.tree, id, placement.parent);
          if (status === "BACKLOG") {
            assertNothingScheduledBeneath(fresh.tree, id, (value) =>
              context.projects.qualify(fresh.load, value),
            );
          }
          const frontmatter: Frontmatter = {
            status,
            priority,
            depends_on: [],
            finishes_after: [],
            assignee,
            claimed_by: null,
            claimed_at: null,
            claimed_session: null,
            created: fresh.now,
            updated: fresh.now,
          };
          const dir = taskDir(fresh.tree, id);
          await writeTask(
            makeTask({
              id,
              dir,
              archived: false,
              parent: placement.parent,
              frontmatter,
              body: taskBodyTemplate(title, description),
            }),
          );
          await appendLogEntry(
            dir,
            logEntryFor(context.identity, fresh.now, [creationLine(status)]),
          );
          // The directory just created, which the body is written back to.
          return { status, adopted, identity: await dirIdentity(dir) };
        });

        // `--edit`: the body in the caller's editor, written back as `tasks
        // edit` writes it. The task exists by now whatever the editor does,
        // so a refusal says so and names the command that tries again.
        let edited = false;
        if (options.edit === true) {
          const shown = context.projects.qualify(load, id);
          try {
            edited = await editNewBody(context, {
              load,
              id,
              identity: created.identity,
            });
          } catch (err) {
            throw createdAnyway(err, shown);
          }
        }

        const json = await derivedTaskJson(context, load, id);
        if (context.json) {
          emitTaskJson(context, json);
          return;
        }
        const { status, adopted } = created;
        const file = displayPath(path.join(json.path, TASK_FILENAME));
        writeOut(renderTransitionResult(json, { command: "new", to: status }));
        writeOut(`  ${ui.dim(`${status} · ${file}`)}`);
        if (options.edit === true) {
          writeOut(
            `  ${ui.dim(edited ? "the body is as you saved it" : "the body was left as scaffolded")}`,
          );
        }
        if (adopted > 0) {
          // A mistyped path lands here: say what happened, and the way back.
          const one = adopted === 1;
          writeOut(
            [
              `  ${ui.warn(`${json.id} was a group: the ${one ? "task" : `${adopted} tasks`} in it ${one ? "is now its child" : "are now its children"}`)}`,
              `    ${ui.dim(`\`tasks delete ${json.id} --keep-children\` takes the task back and leaves ${one ? "it" : "them"} in place`)}`,
            ].join("\n"),
          );
        }
      },
    );
}
