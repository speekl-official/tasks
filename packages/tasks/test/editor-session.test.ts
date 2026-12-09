import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { normalizeBody, safeParseTaskFile } from "../src/core/frontmatter.js";
import { taskBodyTemplate } from "../src/core/templates.js";
import type { TaskWithDerivedJson } from "../src/core/types.js";
import { ACTOR_ENV, SESSION_ENV, TASKS_DIRNAME } from "../src/core/types.js";
import type { ChildResult } from "./built-bin.js";
import { buildBin, feed, runDetached } from "./built-bin.js";
import type { TreeSpec } from "./fixtures.js";
import { writeTree } from "./fixtures.js";
import { ISOLATED_CONFIG_ENV } from "./helpers.js";

/**
 * An editor that is open while other commands run: `tasks edit`, `new
 * --edit` and `state --edit` run as child processes, and the stand-in editor
 * runs the CLI itself before it saves, as a person's second terminal would.
 */

let bin: string;
let removeBin: () => Promise<void>;
let root: string | undefined;

beforeAll(async () => {
  ({ bin, remove: removeBin } = await buildBin());
}, 60_000);

afterAll(async () => {
  await removeBin();
});

afterEach(async () => {
  if (root !== undefined) await fs.rm(root, { recursive: true, force: true });
  root = undefined;
});

interface ErrorJson {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

/** A project holding `spec`, in a directory of its own. */
async function project(spec: TreeSpec): Promise<string> {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "agent-tasks-editor-")),
  );
  const dir = path.join(root, "repo");
  await writeTree(path.join(dir, TASKS_DIRNAME), spec);
  return dir;
}

/**
 * The editor as a command line: it runs `tasks <args>` in `dir`, then saves
 * `content` (nothing, when it is `undefined`) and exits 0.
 */
async function editorRunning(
  dir: string,
  args: string[],
  content?: string,
): Promise<Record<string, string | undefined>> {
  const script = path.join(root!, "editor.sh");
  const quoted = args.map((arg) => `'${arg}'`).join(" ");
  const save = content === undefined ? "" : `printf '%s' '${content}' > "$1"\n`;
  await fs.writeFile(
    script,
    `#!/bin/sh\n(cd '${dir}' && '${process.execPath}' '${bin}' ${quoted}) >/dev/null 2>&1\n${save}`,
  );
  return { VISUAL: `sh ${script}`, EDITOR: undefined };
}

/**
 * The editor as a command line that runs each of `commands` in `dir` in
 * turn, copies what `snapshot` names under `.tasks/` to `snap/` beside the
 * project, then saves `content` (nothing, when it is `undefined`).
 */
async function editorRunningAll(
  dir: string,
  commands: string[][],
  options: { content?: string; snapshot?: string[] } = {},
): Promise<Record<string, string | undefined>> {
  const script = path.join(root!, "editor.sh");
  const runs = commands
    .map(
      (args) =>
        `(cd '${dir}' && '${process.execPath}' '${bin}' ${args.map((arg) => `'${arg}'`).join(" ")}) >/dev/null 2>&1\n`,
    )
    .join("");
  const snap = path.join(root!, "snap");
  const copies = (options.snapshot ?? [])
    .map(
      (relative) =>
        `mkdir -p '${path.dirname(path.join(snap, relative))}' && cp -R '${path.join(dir, TASKS_DIRNAME, relative)}' '${path.join(snap, relative)}'\n`,
    )
    .join("");
  const save =
    options.content === undefined
      ? ""
      : `printf '%s' '${options.content}' > "$1"\n`;
  await fs.writeFile(script, `#!/bin/sh\n${runs}${copies}${save}`);
  return { VISUAL: `sh ${script}`, EDITOR: undefined };
}

/** Every file under `dir`, by relative path, with its bytes. */
async function filesOf(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await fs.readdir(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, file)] = await fs.readFile(file, "utf8");
  }
  return out;
}

function bodyOf(source: string): string {
  const parsed = safeParseTaskFile(source);
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.body;
}

function read(dir: string, relative: string): Promise<string> {
  return fs.readFile(path.join(dir, TASKS_DIRNAME, relative), "utf8");
}

function errorOf(result: ChildResult): ErrorJson["error"] {
  return (JSON.parse(result.stderr) as ErrorJson).error;
}

/** The body `tasks new <path> Same` scaffolds. */
const SAME = normalizeBody(taskBodyTemplate("Same", null));

describe("an editor open while other commands run", () => {
  it("edit writes to the task it opened, not to one that came to match the argument", async () => {
    const dir = await project({ tasks: { "p/x": { body: SAME } } });
    const env = await editorRunning(dir, ["new", "x", "Same"], "Changed body");
    const result = await runDetached(bin, dir, ["edit", "x", "--json"], env);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ id: "p/x" });
    expect(bodyOf(await read(dir, "p/x/task.md"))).toBe("Changed body");
    // The task that appeared meanwhile is as `new` made it.
    expect(bodyOf(await read(dir, "x/task.md"))).toBe(SAME);
  });

  it("edit refuses a task deleted meanwhile as not found, writes nothing and keeps the edit", async () => {
    const dir = await project({
      tasks: { "p/x": { body: SAME }, "q/x": { body: SAME } },
    });
    const env = await editorRunning(dir, ["delete", "p/x"], "Changed body");
    const result = await runDetached(bin, dir, ["edit", "p/x", "--json"], env);
    expect(result.code).toBe(3);
    expect(result.stdout).toBe("");
    const error = errorOf(result);
    expect(error.code).toBe("NOT_FOUND");
    expect(error.details).toMatchObject({ id: "p/x" });
    const kept = String(error.details?.kept);
    expect(error.message).toBe(`No task "p/x". Your edit is kept at ${kept}.`);
    expect(await fs.readFile(kept, "utf8")).toBe("Changed body");
    await fs.rm(path.dirname(kept), { recursive: true, force: true });
    expect(bodyOf(await read(dir, "q/x/task.md"))).toBe(SAME);
  });

  it("state --edit writes the resume point of the task it opened", async () => {
    const dir = await project({ tasks: { "p/x": {} } });
    const env = await editorRunning(dir, ["new", "x", "Other"], "## Next\n");
    const result = await runDetached(
      bin,
      dir,
      ["state", "x", "--edit", "--json"],
      env,
    );
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ id: "p/x" });
    expect(await read(dir, "p/x/state.md")).toBe("## Next\n");
    await expect(read(dir, "x/state.md")).rejects.toThrow();
  });

  it("an unchanged save answers with the task as it is once the editor has closed", async () => {
    const dir = await project({ tasks: { current: {} } });
    const before = await read(dir, "current/task.md");
    const env = await editorRunning(dir, ["priority", "current", "high"]);
    const edit = await runDetached(
      bin,
      dir,
      ["edit", "current", "--json"],
      env,
    );
    expect(edit.stderr).toBe("");
    expect(edit.code).toBe(0);
    expect(JSON.parse(edit.stdout)).toMatchObject({
      id: "current",
      priority: "high",
    });
    // The edit itself wrote nothing: the body is the one it opened.
    expect(bodyOf(await read(dir, "current/task.md"))).toBe(bodyOf(before));

    const created = await runDetached(
      bin,
      dir,
      ["new", "made", "Created", "--edit", "--json"],
      await editorRunning(dir, ["priority", "made", "high"]),
    );
    expect(created.stderr).toBe("");
    expect(created.code).toBe(0);
    expect(JSON.parse(created.stdout) as TaskWithDerivedJson).toMatchObject({
      id: "made",
      priority: "high",
    });
  });
});

describe("an editor whose task is replaced at its id while it is open", () => {
  /** `work/x` moved to `moved`, and a new `work/x` with the same title. */
  const REPLACE = [
    ["move", "work/x", "moved"],
    ["new", "work/x", "Same"],
  ];

  async function refusedAsReplaced(
    dir: string,
    result: ChildResult,
  ): Promise<void> {
    expect(result.code).toBe(3);
    expect(result.stdout).toBe("");
    const error = errorOf(result);
    expect(error.code).toBe("NOT_FOUND");
    expect(error.details).toMatchObject({
      id: "work/x",
      kind: "task-replaced",
    });
    expect(error.message).toContain(
      "the task the editor was opened for is no longer at this id, and another task is there now",
    );
    const kept = String(error.details?.kept);
    expect(await fs.readFile(kept, "utf8")).toBe("Changed body");
    await fs.rm(path.dirname(kept), { recursive: true, force: true });
    // The replacement and the moved task are as they were when the editor
    // saved, byte for byte.
    const snap = path.join(root!, "snap");
    expect(await filesOf(path.join(dir, TASKS_DIRNAME, "work/x"))).toEqual(
      await filesOf(path.join(snap, "work/x")),
    );
    expect(await filesOf(path.join(dir, TASKS_DIRNAME, "moved"))).toEqual(
      await filesOf(path.join(snap, "moved")),
    );
  }

  const options = { content: "Changed body", snapshot: ["work/x", "moved"] };

  it("edit refuses, writes neither task and keeps the edit", async () => {
    const dir = await project({ tasks: { "work/x": { body: SAME } } });
    const env = await editorRunningAll(dir, REPLACE, options);
    const result = await runDetached(
      bin,
      dir,
      ["edit", "work/x", "--json"],
      env,
    );
    await refusedAsReplaced(dir, result);
  });

  it("state --edit refuses, writes neither task and keeps the edit", async () => {
    const dir = await project({ tasks: { "work/x": { body: SAME } } });
    const env = await editorRunningAll(dir, REPLACE, options);
    const result = await runDetached(
      bin,
      dir,
      ["state", "work/x", "--edit", "--json"],
      env,
    );
    await refusedAsReplaced(dir, result);
    await expect(read(dir, "work/x/state.md")).rejects.toThrow();
    await expect(read(dir, "moved/state.md")).rejects.toThrow();
  });

  it("new --edit refuses, writes neither task and keeps the edit", async () => {
    const dir = await project({ tasks: { other: {} } });
    const env = await editorRunningAll(dir, REPLACE, options);
    const result = await runDetached(
      bin,
      dir,
      ["new", "work/x", "Same", "--edit", "--json"],
      env,
    );
    await refusedAsReplaced(dir, result);
    const error = errorOf(result);
    expect(error.details).toMatchObject({ created: "work/x" });
    expect(error.message).not.toContain("tasks edit");
  });

  it("writes to a task moved away and back, which is still itself", async () => {
    const dir = await project({ tasks: { "work/x": { body: SAME } } });
    const env = await editorRunningAll(
      dir,
      [
        ["move", "work/x", "away"],
        ["move", "away", "work/x"],
      ],
      { content: "Changed body" },
    );
    const result = await runDetached(
      bin,
      dir,
      ["edit", "work/x", "--json"],
      env,
    );
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(bodyOf(await read(dir, "work/x/task.md"))).toBe("Changed body");
  });

  it("state from standard input refuses a task replaced while the input was read", async () => {
    const dir = await project({ tasks: { "work/x": { body: SAME } } });
    const child = spawn(process.execPath, [bin, "state", "work/x", "--json"], {
      cwd: dir,
      env: {
        ...process.env,
        ...ISOLATED_CONFIG_ENV,
        [ACTOR_ENV]: "tester",
        [SESSION_ENV]: "s1",
        VISUAL: undefined,
        EDITOR: undefined,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const output = { stdout: "", stderr: "" };
    child.stdout.on("data", (chunk: Buffer) => (output.stdout += chunk));
    child.stderr.on("data", (chunk: Buffer) => (output.stderr += chunk));
    const closed = new Promise<number | null>((resolve) =>
      child.on("close", resolve),
    );
    // The session's heartbeat is written once the tree is open; the task
    // is resolved and pinned just after, before standard input is read.
    const heartbeat = path.join(dir, TASKS_DIRNAME, ".locks/sessions/s1");
    for (;;) {
      if (
        await fs.stat(heartbeat).then(
          () => true,
          () => false,
        )
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
    for (const args of REPLACE) {
      expect((await runDetached(bin, dir, args)).code).toBe(0);
    }
    const replacement = await filesOf(path.join(dir, TASKS_DIRNAME, "work/x"));
    feed(child, "## Next\n");
    const code = await closed;

    expect(code).toBe(3);
    const error = (JSON.parse(output.stderr) as ErrorJson).error;
    expect(error.details).toMatchObject({
      id: "work/x",
      kind: "task-replaced",
    });
    expect(error.message).toContain(
      "the task standard input was read for is no longer at this id",
    );
    expect(await filesOf(path.join(dir, TASKS_DIRNAME, "work/x"))).toEqual(
      replacement,
    );
    await expect(read(dir, "moved/state.md")).rejects.toThrow();
  }, 30_000);
});

describe("an unchanged save of a task deleted while the editor was open", () => {
  it("edit refuses as not found and keeps the copy", async () => {
    const dir = await project({ tasks: { x: { body: SAME } } });
    const env = await editorRunningAll(dir, [["delete", "x"]]);
    const result = await runDetached(bin, dir, ["edit", "x", "--json"], env);
    expect(result.code).toBe(3);
    expect(result.stdout).toBe("");
    const error = errorOf(result);
    expect(error.code).toBe("NOT_FOUND");
    const kept = String(error.details?.kept);
    expect(error.message).toBe(`No task "x". Your edit is kept at ${kept}.`);
    expect(await fs.readFile(kept, "utf8")).toBe(`${SAME}\n`);
    await fs.rm(path.dirname(kept), { recursive: true, force: true });
  });

  it("new --edit refuses as not found, keeps the copy and gives no advice that cannot work", async () => {
    const dir = await project({ tasks: { other: {} } });
    const env = await editorRunningAll(dir, [["delete", "y"]]);
    const result = await runDetached(
      bin,
      dir,
      ["new", "y", "Same", "--edit", "--json"],
      env,
    );
    expect(result.code).toBe(3);
    const error = errorOf(result);
    expect(error.code).toBe("NOT_FOUND");
    const kept = String(error.details?.kept);
    expect(error.details).toMatchObject({ id: "y", created: "y" });
    expect(error.message).toBe(
      `No task "y". Your edit is kept at ${kept}. y was created, then moved or deleted while the editor was open.`,
    );
    expect(await fs.readFile(kept, "utf8")).toBe(`${SAME}\n`);
    await fs.rm(path.dirname(kept), { recursive: true, force: true });
  });
});

/**
 * An editor that prints on both of its output streams, then saves `content`
 * and exits 0, or exits with `code`.
 */
async function printingEditor(options: {
  content?: string;
  code?: number;
}): Promise<Record<string, string | undefined>> {
  const script = path.join(root!, "printing.sh");
  const act =
    options.code !== undefined
      ? `exit ${options.code}`
      : `printf '%s' '${options.content ?? ""}' > "$1"`;
  await fs.writeFile(
    script,
    `#!/bin/sh\necho 'drawing on stdout'\necho 'drawing on stderr' >&2\n${act}\n`,
  );
  return { VISUAL: `sh ${script}`, EDITOR: undefined };
}

describe("an editor that prints, with no terminal to draw on", () => {
  it("leaves the error document on stderr alone when it fails, and carries what it printed", async () => {
    const dir = await project({ tasks: { z: {} } });
    const env = await printingEditor({ code: 1 });
    for (const args of [
      ["edit", "z", "--json"],
      ["state", "z", "--edit", "--json"],
    ]) {
      const result = await runDetached(bin, dir, args, env);
      expect(result.code).toBe(4);
      expect(result.stdout).toBe("");
      // Exactly one document: JSON.parse refuses anything around it.
      const error = errorOf(result);
      expect(error.details).toMatchObject({
        kind: "editor",
        code: 1,
        output: "drawing on stdout\ndrawing on stderr",
      });
      expect(error.message).toContain("It printed output");
    }
  });

  it("leaves the answer on stdout alone when it succeeds, and drops what it printed", async () => {
    const dir = await project({ tasks: { z: {} } });
    const env = await printingEditor({ content: "Changed body" });
    const edit = await runDetached(bin, dir, ["edit", "z", "--json"], env);
    expect(edit.code).toBe(0);
    expect(edit.stderr).toBe("");
    expect(JSON.parse(edit.stdout)).toMatchObject({ id: "z" });

    const state = await runDetached(
      bin,
      dir,
      ["state", "z", "--edit", "--json"],
      env,
    );
    expect(state.code).toBe(0);
    expect(state.stderr).toBe("");
    expect(JSON.parse(state.stdout)).toMatchObject({ id: "z" });
  });

  it("draws on stderr without --json, as before", async () => {
    const dir = await project({ tasks: { z: {} } });
    const result = await runDetached(
      bin,
      dir,
      ["edit", "z"],
      await printingEditor({ code: 1 }),
    );
    expect(result.code).toBe(4);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("drawing on stdout\ndrawing on stderr\n");
  });
});
