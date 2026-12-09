import fs from "node:fs/promises";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { safeParseTaskFile } from "../src/core/frontmatter.js";
import type { TaskWithDerivedJson } from "../src/core/types.js";
import { readLog } from "../src/core/workspace.js";
import type { TreeSpec } from "./fixtures.js";
import type { CliResult, Sandbox } from "./helpers.js";
import { treeSandbox } from "./helpers.js";

/**
 * `tasks edit <task>`: the body of `task.md` in the caller's editor, written
 * back under the lock when nobody changed it meanwhile.
 */

let sandbox: Sandbox | undefined;

afterEach(async () => {
  await sandbox?.cleanup();
  sandbox = undefined;
});

interface ErrorJson {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

function errorOf(result: CliResult): ErrorJson["error"] {
  return result.json<ErrorJson>().error;
}

async function box(spec: TreeSpec): Promise<Sandbox> {
  sandbox = await treeSandbox(spec);
  return sandbox;
}

/**
 * A stand-in editor, as a command line with its script: it keeps what it was
 * given beside itself as `seen.md`, then saves `content`, or exits with
 * `code` and saves nothing.
 */
async function editor(
  s: Sandbox,
  options: { content?: string; code?: number },
): Promise<{ env: { VISUAL: string; EDITOR: undefined } }> {
  const script = path.join(s.root, "editor.sh");
  const act =
    options.code !== undefined
      ? `exit ${options.code}`
      : `printf '%s' '${options.content ?? ""}' > "$1"`;
  await fs.writeFile(
    script,
    `#!/bin/sh\ncp "$1" "$(dirname "$0")/seen.md"\n${act}\n`,
  );
  return { env: { VISUAL: `sh ${script}`, EDITOR: undefined } };
}

const BODY = "# Round refunds\n\n## Description\n\nRound half up.\n";
const EDITED = "# Round refunds to the cent\n\n## Description\n\nBankers.";

function manifest(source: string) {
  const parsed = safeParseTaskFile(source);
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed;
}

describe("edit", () => {
  it("writes the edited text as the body and leaves the frontmatter but for updated", async () => {
    const s = await box({
      custom_fields: ["review_ticket"],
      tasks: {
        "ops/round": {
          body: BODY,
          priority: "high",
          assignee: "tester",
          depends_on: ["ops/other"],
          extra: { review_ticket: "OPS-7" },
          log: "## 2026-01-01T00:00:00Z tester\nnew: TODO\n",
        },
        "ops/other": {},
      },
    });
    const before = manifest(await s.read(".tasks/ops/round/task.md"));
    const result = await s.runWith(
      await editor(s, { content: `${EDITED}\n\n\n` }),
      "edit",
      "round",
    );
    expect(result.code).toBe(0);
    expect(stripVTControlCharacters(result.stdout)).toBe(
      "✓ edit ops/round: wrote the body of .tasks/ops/round/task.md\n",
    );

    // The editor was given the body, and the body alone.
    expect(await fs.readFile(path.join(s.root, "seen.md"), "utf8")).toBe(BODY);
    const after = manifest(await s.read(".tasks/ops/round/task.md"));
    expect(after.body).toBe(EDITED);
    const { updated, ...fields } = after.frontmatter;
    const { updated: was, ...fieldsBefore } = before.frontmatter;
    expect(fields).toEqual(fieldsBefore);
    expect(updated > was).toBe(true);
    expect(after.extra).toEqual(before.extra);
    // No transition and no entry: the log is as it was.
    expect(await s.read(".tasks/ops/round/log.md")).toBe(
      "## 2026-01-01T00:00:00Z tester\nnew: TODO\n",
    );
  });

  it("answers with the task object, whose title is the edited heading", async () => {
    const s = await box({ tasks: { "ops/round": { body: BODY } } });
    const env = await editor(s, { content: EDITED });
    const result = await s.runWith(env, "edit", "ops/round", "--json");
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.json<TaskWithDerivedJson>()).toMatchObject({
      id: "ops/round",
      title: "Round refunds to the cent",
      status: "TODO",
    });
    const fields = await s.runWith(
      await editor(s, { content: "# Again" }),
      "edit",
      "ops/round",
      "--json",
      "--fields",
      "id,title",
    );
    expect(fields.json()).toEqual({ id: "ops/round", title: "Again" });
  });

  it("refuses with body-changed when another writer changed the body meanwhile, keeping the edit", async () => {
    const s = await box({ tasks: { a: { body: BODY } } });
    const file = path.join(s.tasksDir, "a", "task.md");
    const theirs = (await s.read(".tasks/a/task.md")).replace(
      "Round half up.",
      "Round half up. Decided on Monday.",
    );
    const racer = path.join(s.root, "racer.sh");
    // Saves its own text while another writer rewrites the real file.
    await fs.writeFile(
      racer,
      `#!/bin/sh\nprintf 'mine' > "$1"\ncat > '${file}' <<'EOT'\n${theirs}EOT\n`,
    );
    const result = await s.runWith(
      { env: { VISUAL: `sh ${racer}`, EDITOR: undefined } },
      "edit",
      "a",
      "--json",
    );
    expect(result.code).toBe(4);
    const error = errorOf(result);
    expect(error.details).toMatchObject({ id: "a", kind: "body-changed" });
    const kept = String(error.details?.kept);
    expect(error.message).toContain(
      "the body of task.md changed while it was being edited; nothing was written.",
    );
    expect(error.message).toContain(kept);
    expect(await fs.readFile(kept, "utf8")).toBe("mine");
    expect(await s.read(".tasks/a/task.md")).toBe(theirs);
    await fs.rm(path.dirname(kept), { recursive: true, force: true });
  });

  it("writes nothing for an unchanged save, an empty one, a failed editor or none", async () => {
    const s = await box({ tasks: { a: { body: BODY } } });
    const before = await s.read(".tasks/a/task.md");

    const same = await s.runWith(
      await editor(s, { content: BODY }),
      "edit",
      "a",
    );
    expect(same.code).toBe(0);
    expect(stripVTControlCharacters(same.stdout)).toBe(
      "• edit a: no change, nothing was written\n",
    );

    const empty = await s.runWith(
      await editor(s, { content: "\n\n" }),
      "edit",
      "a",
      "--json",
    );
    expect(empty.code).toBe(2);
    expect(errorOf(empty).message).toContain("Refusing to write an empty body");

    const failed = await s.runWith(
      await editor(s, { code: 3 }),
      "edit",
      "a",
      "--json",
    );
    expect(failed.code).toBe(4);
    expect(errorOf(failed).details).toMatchObject({ kind: "editor", code: 3 });
    expect(errorOf(failed).message).toBe(
      "The editor exited with code 3; the body of task.md was not written.",
    );

    const none = await s.runWith(
      { env: { VISUAL: undefined, EDITOR: "" } },
      "edit",
      "a",
      "--json",
    );
    expect(none.code).toBe(2);
    expect(errorOf(none).message).toContain("set VISUAL or EDITOR");

    expect(await s.read(".tasks/a/task.md")).toBe(before);
    expect(await s.exists(".tasks/a/log.md")).toBe(false);
  });

  it("is authorized like any other write, before the editor opens", async () => {
    const s = await box({
      actors: { tester: null, alice: null, agent: null },
      tasks: {
        given: { assignee: "agent", body: BODY },
        live: {
          status: "IN_PROGRESS",
          claimed_by: "agent",
          claimed_session: "s1",
          body: BODY,
        },
      },
    });
    await s.write(".tasks/.locks/sessions/s1", "");
    const env = await editor(s, { content: EDITED });
    for (const id of ["given", "live"]) {
      const refused = await s.runWith(env, "edit", id, "--json");
      expect(refused.code, id).toBe(4);
      expect(errorOf(refused).details, id).toMatchObject({
        kind: "authorization",
      });
      expect(errorOf(refused).message, id).toContain("may edit it");
    }
    // The editor never ran.
    expect(await s.exists("../seen.md")).toBe(false);
    expect(manifest(await s.read(".tasks/given/task.md")).body).toBe(
      BODY.trimEnd(),
    );
  });

  it("records a forced edit, and one that went past an orphaned claim, in the log", async () => {
    const s = await box({
      tasks: {
        given: { assignee: "agent", body: BODY },
        gone: {
          status: "IN_PROGRESS",
          claimed_by: "agent",
          claimed_session: "s0",
          body: BODY,
        },
      },
    });
    await s.write(".tasks/.locks/sessions/s0", "ended\n");
    const env = await editor(s, { content: EDITED });

    const forced = await s.runWith(env, "edit", "given", "--force");
    expect(forced.code).toBe(0);
    expect(manifest(await s.read(".tasks/given/task.md")).body).toBe(EDITED);
    expect(
      (await readLog(path.join(s.tasksDir, "given"))).at(-1),
    ).toMatchObject({ actor: "tester", text: "edit (forced)" });

    // An orphaned claim protects nothing; the write says whose it went past.
    const past = await s.runWith(env, "edit", "gone");
    expect(past.code).toBe(0);
    expect((await readLog(path.join(s.tasksDir, "gone"))).at(-1)?.text).toMatch(
      /^edit\nover the claim of agent s:s0 \(orphaned, last seen \S+Z\)$/,
    );
  });

  it("lets the assignee and an owner edit without a word in the log", async () => {
    const s = await box({
      actors: { tester: null, alice: null, agent: null },
      owners: ["alice"],
      tasks: {
        mine: { assignee: "tester", body: BODY },
        agents: { assignee: "agent", body: BODY },
      },
    });
    const env = await editor(s, { content: EDITED });
    expect((await s.runWith(env, "edit", "mine")).code).toBe(0);
    const owner = await s.runWith(
      { env: { ...env.env, TASKS_ACTOR: "alice" } },
      "edit",
      "agents",
    );
    expect(owner.code).toBe(0);
    for (const id of ["mine", "agents"]) {
      expect(manifest(await s.read(`.tasks/${id}/task.md`)).body).toBe(EDITED);
      expect(await s.exists(`.tasks/${id}/log.md`)).toBe(false);
    }
  });

  it("edits a task of a listed project, and refuses a caller the roster lacks", async () => {
    const s = await box({
      actors: { alice: null },
      tasks: { a: { body: BODY } },
    });
    await s.project("api", "../api", { tasks: { "x/y": { body: BODY } } });
    const env = await editor(s, { content: EDITED });
    const unlisted = await s.runWith(env, "edit", "a", "--json");
    expect(unlisted.code).toBe(2);
    expect(errorOf(unlisted).message).toContain("You act as tester");

    const alice = { env: { ...env.env, TASKS_ACTOR: "alice" } };
    const foreign = await s.runWith(alice, "edit", "api:y", "--json");
    expect(foreign.code).toBe(0);
    expect(foreign.json<TaskWithDerivedJson>().id).toBe("api:x/y");
    expect(
      manifest(
        await fs.readFile(path.join(s.root, "api/.tasks/x/y/task.md"), "utf8"),
      ).body,
    ).toBe(EDITED);
  });

  it("is not found for a task that is not there, and never opens the editor for it", async () => {
    const s = await box({ tasks: { a: {} } });
    const result = await s.runWith(
      await editor(s, { content: EDITED }),
      "edit",
      "nope",
      "--json",
    );
    expect(result.code).toBe(3);
    expect(await s.exists("../seen.md")).toBe(false);
  });
});
