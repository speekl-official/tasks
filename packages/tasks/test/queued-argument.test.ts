import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { CliResult, Sandbox } from "./helpers.js";
import { treeSandbox } from "./helpers.js";

/**
 * A write resolves the task its argument names once, when the command is
 * accepted, and looks it up by that id exactly once it holds the lock: a
 * task that came to match the argument while the command waited is another
 * task, and the suffix rule is never applied a second time.
 */

let sandbox: Sandbox | undefined;

afterEach(async () => {
  await sandbox?.cleanup();
  sandbox = undefined;
});

interface ErrorJson {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

const LOCK = JSON.stringify({
  pid: 999999,
  hostname: "elsewhere",
  timestamp: "t",
});

/**
 * Run `argv` queued behind a lock held on `tasks` (a tree's `.tasks/`,
 * relative to the project), and run `meanwhile` while it waits. The
 * command's session heartbeat is written once it has opened the tree; it
 * resolves its argument just after, so it is given a moment more, then the
 * lock is released well inside the two seconds a command waits for it.
 */
async function queued(
  s: Sandbox,
  tasks: string,
  argv: string[],
  meanwhile: () => Promise<void>,
): Promise<CliResult> {
  const lock = `${tasks}/.locks/tree.lock`;
  await s.write(lock, LOCK);
  const running = s.session("s1")(...argv);
  while (!(await s.exists(".tasks/.locks/sessions/s1"))) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await new Promise((resolve) => setTimeout(resolve, 600));
  await meanwhile();
  await fs.rm(path.resolve(s.dir, lock));
  return running;
}

/** A hand-written top-level `x`: a copy of `nested/x`'s manifest. */
async function writeTopLevelX(s: Sandbox, tasks: string): Promise<string> {
  const text = await s.read(`${tasks}/nested/x/task.md`);
  await s.write(`${tasks}/x/task.md`, text);
  return text;
}

function errorOf(result: CliResult): ErrorJson["error"] {
  return (JSON.parse(result.stderr) as ErrorJson).error;
}

describe.each([
  { where: "the local tree", alias: "", tasks: ".tasks" },
  { where: "a listed project", alias: "peer:", tasks: "../peer/.tasks" },
])("a write queued behind the lock of $where", ({ alias, tasks }) => {
  async function box(): Promise<Sandbox> {
    const spec = { tasks: { "nested/x": {}, other: {} } };
    if (alias === "") {
      sandbox = await treeSandbox(spec);
    } else {
      sandbox = await treeSandbox({ tasks: { local: {} } });
      await sandbox.project("peer", "../peer", spec);
    }
    return sandbox;
  }

  it("delete removes the task its argument named, not one that came to match it", async () => {
    const s = await box();
    let x = "";
    const result = await queued(s, tasks, ["delete", `${alias}x`], async () => {
      x = await writeTopLevelX(s, tasks);
    });
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(await s.exists(`${tasks}/nested/x`)).toBe(false);
    expect(await s.read(`${tasks}/x/task.md`)).toBe(x);
  });

  it("set writes the task its argument named, not one that came to match it", async () => {
    const s = await box();
    let x = "";
    const result = await queued(
      s,
      tasks,
      ["set", `${alias}x`, "pr=12", "--json"],
      async () => {
        x = await writeTopLevelX(s, tasks);
      },
    );
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.json()).toMatchObject({ id: `${alias}nested/x` });
    expect(await s.read(`${tasks}/nested/x/task.md`)).toMatch(/^pr: "?12"?$/m);
    expect(await s.read(`${tasks}/x/task.md`)).toBe(x);
  });

  it("move moves the task its argument named, not one that came to match it", async () => {
    const s = await box();
    let x = "";
    const result = await queued(
      s,
      tasks,
      ["move", `${alias}x`, `${alias}moved`],
      async () => {
        x = await writeTopLevelX(s, tasks);
      },
    );
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(await s.exists(`${tasks}/nested/x`)).toBe(false);
    expect(await s.exists(`${tasks}/moved/task.md`)).toBe(true);
    expect(await s.read(`${tasks}/x/task.md`)).toBe(x);
  });

  it("a task no longer at the id it resolved to is not found, and the one there now is untouched", async () => {
    const s = await box();
    let x = "";
    const result = await queued(
      s,
      tasks,
      ["set", `${alias}x`, "pr=12", "--json"],
      async () => {
        x = await writeTopLevelX(s, tasks);
        await fs.rm(path.resolve(s.dir, `${tasks}/nested`), {
          recursive: true,
        });
      },
    );
    expect(result.code).toBe(3);
    expect(errorOf(result)).toMatchObject({
      code: "NOT_FOUND",
      details: { id: `${alias}nested/x` },
    });
    expect(await s.read(`${tasks}/x/task.md`)).toBe(x);
  });
});
