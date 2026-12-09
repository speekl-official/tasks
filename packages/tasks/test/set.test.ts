import fs from "node:fs/promises";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import type { TaskWithDerivedJson } from "../src/core/types.js";
import { readLog } from "../src/core/workspace.js";
import type { TreeSpec } from "./fixtures.js";
import { FIXTURE_TIME } from "./fixtures.js";
import type { CliResult, Sandbox } from "./helpers.js";
import { PLAIN_TERMINAL_ENV, treeSandbox } from "./helpers.js";

/**
 * `set` and `unset`: the project's own frontmatter keys, written because a
 * caller names them, under the rules of every other write to the task.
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
  return (JSON.parse(result.stderr) as ErrorJson).error;
}

const TREE: TreeSpec = {
  tasks: {
    "payments/refund": {},
    "payments/tagged": { extra: { tags: ["api", "auth"], pr: 12 } },
    "payments/theirs": { assignee: "alice" },
    "payments/closed": { status: "DONE" },
  },
};

async function box(spec: TreeSpec = TREE): Promise<Sandbox> {
  sandbox = await treeSandbox(spec);
  return sandbox;
}

async function logOf(s: Sandbox, id: string) {
  return readLog(path.join(s.tasksDir, ...id.split("/")));
}

function manifest(s: Sandbox, id: string): Promise<string> {
  return s.read(`.tasks/${id}/task.md`);
}

/** The frontmatter lines after the ten defined fields. */
async function ownLines(s: Sandbox, id: string): Promise<string[]> {
  const text = await manifest(s, id);
  const block = text.split("---\n")[1]!.trimEnd().split("\n");
  return block.slice(10);
}

describe("set", () => {
  it("writes several keys in canonical form with one log entry, and show carries them", async () => {
    const s = await box();
    const result = await s.run(
      "set",
      "refund",
      "branch=feature-x",
      "pr=12",
      "--json",
    );
    expect(result.code).toBe(0);
    const json = result.json<TaskWithDerivedJson>();
    expect(json.custom_fields).toEqual({ branch: "feature-x", pr: "12" });
    expect(json.updated).not.toBe(FIXTURE_TIME);
    expect(json).toHaveProperty("situation");

    expect(await ownLines(s, "payments/refund")).toEqual([
      "branch: feature-x",
      'pr: "12"',
    ]);
    const entries = await logOf(s, "payments/refund");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      actor: "tester",
      text: "set: branch=feature-x pr=12",
    });

    const shown = (
      await s.run("show", "refund", "--json")
    ).json<TaskWithDerivedJson>();
    expect(shown.custom_fields).toEqual({ branch: "feature-x", pr: "12" });
  });

  it("replaces a value in its place, appends a new key, and keeps the others byte for byte", async () => {
    const s = await box();
    const before = await ownLines(s, "payments/tagged");
    expect(before).toEqual(["tags: [api, auth]", "pr: 12"]);
    const result = await s.run("set", "tagged", "pr=13", "branch=b");
    expect(result.code).toBe(0);
    expect(await ownLines(s, "payments/tagged")).toEqual([
      "tags: [api, auth]",
      'pr: "13"',
      "branch: b",
    ]);
  });

  it("logs and prints a value with whitespace as a JSON string, and writes it in canonical form", async () => {
    const s = await box();
    const result = await s.runWith(
      { env: PLAIN_TERMINAL_ENV },
      "set",
      "refund",
      "review=waiting on QA",
    );
    expect(result.code).toBe(0);
    expect(stripVTControlCharacters(result.stdout)).toContain(
      'set payments/refund: review="waiting on QA"',
    );
    expect(await ownLines(s, "payments/refund")).toEqual([
      "review: waiting on QA",
    ]);
    expect((await logOf(s, "payments/refund"))[0]?.text).toBe(
      'set: review="waiting on QA"',
    );
  });

  it("writes a value YAML would read as another type as a string", async () => {
    const s = await box();
    await s.run("set", "refund", "flag=true", "none=null", "when=2026-01-01");
    const shown = (
      await s.run("show", "refund", "--json")
    ).json<TaskWithDerivedJson>();
    expect(shown.custom_fields).toEqual({
      flag: "true",
      none: "null",
      when: "2026-01-01",
    });
  });

  it("changes nothing when every value is already so, index.md included", async () => {
    const s = await box();
    await s.run("set", "refund", "branch=feature-x");
    const file = await manifest(s, "payments/refund");
    // A stale index stays as it is: nothing was written to bring it up.
    expect((await s.run("reindex")).code).toBe(0);
    const stale = `${await s.read(".tasks/index.md")}a stale line\n`;
    await s.write(".tasks/index.md", stale);
    const result = await s.runWith(
      { env: PLAIN_TERMINAL_ENV },
      "set",
      "refund",
      "branch=feature-x",
    );
    expect(result.code).toBe(0);
    expect(stripVTControlCharacters(result.stdout)).toContain(
      "payments/refund already has branch=feature-x; nothing changed",
    );
    expect(await manifest(s, "payments/refund")).toBe(file);
    expect(await logOf(s, "payments/refund")).toHaveLength(1);
    expect(await s.read(".tasks/index.md")).toBe(stale);
  });

  it("logs only what changed when part of the call is already so", async () => {
    const s = await box();
    await s.run("set", "refund", "branch=feature-x");
    await s.run("set", "refund", "branch=feature-x", "pr=7");
    const entries = await logOf(s, "payments/refund");
    expect(entries.map((entry) => entry.text)).toEqual([
      "set: branch=feature-x",
      "set: pr=7",
    ]);
  });

  it.each([
    ["status", "the transitions"],
    ["priority", "tasks priority"],
    ["depends_on", "tasks dep"],
    ["finishes_after", "tasks after"],
    ["assignee", "tasks assign"],
  ])(
    "refuses the defined field %s and names the command that writes it",
    async (key, writer) => {
      const s = await box();
      const result = await s.run("set", "refund", `${key}=DONE`, "--json");
      expect(result.code).toBe(2);
      const error = errorOf(result);
      expect(error.code).toBe("USAGE");
      expect(error.message).toContain(writer);
      expect(error.details).toMatchObject({ key });
    },
  );

  it.each([
    "created",
    "updated",
    "claimed_by",
    "claimed_at",
    "claimed_session",
  ])("says the CLI maintains %s", async (key) => {
    const s = await box();
    const result = await s.run("set", "refund", `${key}=x`, "--json");
    expect(result.code).toBe(2);
    expect(errorOf(result).message).toContain("the CLI maintains it");
  });

  it("refuses a key outside custom_fields when the configuration lists any, and names the list", async () => {
    const s = await box({ ...TREE, custom_fields: ["branch"] });
    const result = await s.run("set", "refund", "pr=12", "--json");
    expect(result.code).toBe(2);
    const error = errorOf(result);
    expect(error.message).toContain("lists branch under custom_fields:");
    expect(error.details).toMatchObject({
      key: "pr",
      custom_fields: ["branch"],
    });
    expect(String(error.details?.file)).toMatch(/config\.yml$/);
    expect((await s.run("set", "refund", "branch=feature-x")).code).toBe(0);
  });

  it("refuses a malformed key, a pair without =, an empty value and a line break", async () => {
    const s = await box();
    const file = await manifest(s, "payments/refund");
    for (const [arg, words] of [
      ["9lives=x", "not a key name"],
      ["has space=x", "not a key name"],
      ["branch", "key=value pairs"],
      ["branch=", "tasks unset"],
      ["note=a\nb", "line break"],
    ] as const) {
      const result = await s.run("set", "refund", arg, "--json");
      expect({ arg, code: result.code }).toEqual({ arg, code: 2 });
      expect(errorOf(result).message).toContain(words);
    }
    expect(await manifest(s, "payments/refund")).toBe(file);
  });

  it("refuses to replace a list or a mapping, as a conflict of kind collection", async () => {
    const s = await box({
      tasks: {
        tagged: { extra: { tags: ["api"], meta: { a: 1 } } },
      },
    });
    for (const key of ["tags", "meta"]) {
      const result = await s.run("set", "tagged", `${key}=x`, "--json");
      expect(result.code).toBe(4);
      const error = errorOf(result);
      expect(error.code).toBe("CONFLICT");
      expect(error.details).toMatchObject({
        id: "tagged",
        key,
        kind: "collection",
      });
    }
    expect(await logOf(s, "tagged")).toHaveLength(0);
  });

  it("is refused on a task assigned to someone else, like any edit, and --force is logged", async () => {
    const s = await box();
    const refused = await s.run("set", "theirs", "branch=x", "--json");
    expect(refused.code).toBe(4);
    const error = errorOf(refused);
    expect(error.details).toMatchObject({ kind: "authorization" });
    expect(error.message).toContain("may set its keys");

    const forced = await s.run("set", "theirs", "branch=x", "--force");
    expect(forced.code).toBe(0);
    expect((await logOf(s, "payments/theirs"))[0]?.text).toBe(
      "set: branch=x (forced)",
    );
    const unset = await s.run("unset", "theirs", "branch", "--json");
    expect(unset.code).toBe(4);
    expect(errorOf(unset).message).toContain("may set its keys");
  });

  it("is refused on another session's live claim", async () => {
    const s = await box({
      tasks: {
        claimed: {
          status: "IN_PROGRESS",
          claimed_by: "tester",
          claimed_session: "s1",
          state: true,
        },
      },
    });
    await s.session("s1")("heartbeat");
    const result = await s.session("s2")("set", "claimed", "b=x", "--json");
    expect(result.code).toBe(4);
    expect(errorOf(result).details).toMatchObject({ kind: "authorization" });
    expect((await s.session("s1")("set", "claimed", "b=x")).code).toBe(0);
  });

  it("writes to a resolved task, as edit and the dependency edits do", async () => {
    const s = await box();
    const result = await s.run("set", "closed", "pr=12", "--json");
    expect(result.code).toBe(0);
    expect(result.json<TaskWithDerivedJson>().status).toBe("DONE");
  });

  it("decides by the configuration read inside the lock: one that declared events while it waited refuses waits", async () => {
    const s = await box({ tasks: { x: {} } });
    const file = await manifest(s, "x");
    // Another command holds the lock: set opens the tree, then waits.
    await s.write(
      ".tasks/.locks/tree.lock",
      JSON.stringify({ pid: 999999, hostname: "elsewhere", timestamp: "t" }),
    );
    const running = s.session("s1")("set", "x", "waits=x", "--json");
    // The session's heartbeat is written once the tree is open.
    while (!(await s.exists(".tasks/.locks/sessions/s1"))) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await s.tree({ events: { landing: "the change is merged" } });
    await fs.rm(path.join(s.tasksDir, ".locks", "tree.lock"));

    const result = await running;
    expect(result.code).toBe(2);
    expect(errorOf(result)).toMatchObject({ code: "USAGE" });
    expect(await manifest(s, "x")).toBe(file);
    expect(await logOf(s, "x")).toHaveLength(0);
  });

  it("takes --fields with --json", async () => {
    const s = await box();
    const result = await s.run(
      "set",
      "refund",
      "pr=12",
      "--json",
      "--fields",
      "id,custom_fields",
    );
    expect(result.json()).toEqual({
      id: "payments/refund",
      custom_fields: { pr: "12" },
    });
  });
});

describe("unset", () => {
  it("removes keys with one log entry and leaves the rest as they were", async () => {
    const s = await box();
    await s.run("set", "refund", "branch=feature-x", "pr=12", "review=r");
    const result = await s.run("unset", "refund", "pr", "review", "--json");
    expect(result.code).toBe(0);
    expect(result.json<TaskWithDerivedJson>().custom_fields).toEqual({
      branch: "feature-x",
    });
    expect(await ownLines(s, "payments/refund")).toEqual(["branch: feature-x"]);
    const entries = await logOf(s, "payments/refund");
    expect(entries.map((entry) => entry.text)).toEqual([
      "set: branch=feature-x pr=12 review=r",
      "unset: pr review",
    ]);
  });

  it("removes the last key, and the task object loses custom_fields", async () => {
    const s = await box();
    await s.run("set", "refund", "pr=12");
    const result = await s.run("unset", "refund", "pr", "--json");
    expect("custom_fields" in result.json<object>()).toBe(false);
  });

  it("removes a list, and a hand-written key custom_fields does not list", async () => {
    const s = await box({ ...TREE, custom_fields: ["branch"] });
    const result = await s.run("unset", "tagged", "tags", "pr", "--json");
    expect(result.code).toBe(0);
    expect("custom_fields" in result.json<object>()).toBe(false);
    expect(await ownLines(s, "payments/tagged")).toEqual([]);
  });

  it("changes nothing for a key the task does not carry, index.md included", async () => {
    const s = await box();
    const file = await manifest(s, "payments/refund");
    expect((await s.run("reindex")).code).toBe(0);
    const stale = `${await s.read(".tasks/index.md")}a stale line\n`;
    await s.write(".tasks/index.md", stale);
    const result = await s.runWith(
      { env: PLAIN_TERMINAL_ENV },
      "unset",
      "refund",
      "pr",
    );
    expect(result.code).toBe(0);
    expect(stripVTControlCharacters(result.stdout)).toContain(
      "payments/refund carries no pr; nothing changed",
    );
    expect(await manifest(s, "payments/refund")).toBe(file);
    expect(await logOf(s, "payments/refund")).toHaveLength(0);
    expect(await s.read(".tasks/index.md")).toBe(stale);
  });

  it("refuses a defined field and a malformed name", async () => {
    const s = await box();
    const field = await s.run("unset", "refund", "assignee", "--json");
    expect(field.code).toBe(2);
    expect(errorOf(field).message).toContain("tasks assign");
    const bad = await s.run("unset", "refund", "a=b", "--json");
    expect(bad.code).toBe(2);
  });
});

describe("list --where", () => {
  const WHERE_TREE: TreeSpec = {
    scope: "payments",
    tasks: {
      "payments/refund": { extra: { branch: "feature-x", pr: 12 } },
      "payments/tax": { extra: { branch: "other", pr: "12" } },
      "payments/tagged": {
        extra: { tags: ["api"], draft: true, gone: null },
      },
      "payments/plain": {},
      "payments/closed": { status: "DONE", extra: { branch: "feature-x" } },
      "ops/elsewhere": { extra: { branch: "feature-x" } },
    },
  };

  async function ids(s: Sandbox, ...args: string[]): Promise<string[]> {
    const result = await s.run("list", ...args, "--json");
    expect(result.code).toBe(0);
    return result
      .json<{ tasks: Array<{ id: string }> }>()
      .tasks.map((task) => task.id)
      .sort();
  }

  it("selects the tasks that carry a key, or carry it with a value", async () => {
    const s = await box(WHERE_TREE);
    expect(await ids(s, "--where", "branch=feature-x")).toEqual([
      "payments/refund",
    ]);
    expect(await ids(s, "--where", "branch=nothing")).toEqual([]);
    expect(await ids(s, "--where", "branch")).toEqual([
      "payments/refund",
      "payments/tax",
    ]);
  });

  it("compares a value as text, so a written number and a string both match", async () => {
    const s = await box(WHERE_TREE);
    expect(await ids(s, "--where", "pr=12")).toEqual([
      "payments/refund",
      "payments/tax",
    ]);
    expect(await ids(s, "--where", "draft=true")).toEqual(["payments/tagged"]);
    expect(await ids(s, "--where", "gone=null")).toEqual(["payments/tagged"]);
    expect(await ids(s, "--where", "gone")).toEqual(["payments/tagged"]);
  });

  it("matches a list or a mapping only by the key", async () => {
    const s = await box(WHERE_TREE);
    expect(await ids(s, "--where", "tags")).toEqual(["payments/tagged"]);
    expect(await ids(s, "--where", "tags=api")).toEqual([]);
    expect(await ids(s, "--where", "tags=[api]")).toEqual([]);
  });

  it("combines with AND: with another --where, the situation flags and the scope", async () => {
    const s = await box(WHERE_TREE);
    expect(
      await ids(s, "--where", "branch", "--where", "pr=12", "--where", "pr"),
    ).toEqual(["payments/refund", "payments/tax"]);
    expect(await ids(s, "--where", "branch=other", "--where", "pr=12")).toEqual(
      ["payments/tax"],
    );
    expect(await ids(s, "--where", "branch=feature-x", "--done")).toEqual([
      "payments/closed",
    ]);
    expect(
      await ids(s, "--where", "branch=feature-x", "--ready", "--done"),
    ).toEqual(["payments/closed", "payments/refund"]);
    // The configured scope holds unless --all lifts it.
    expect(await ids(s, "--where", "branch=feature-x", "--all")).toEqual([
      "ops/elsewhere",
      "payments/refund",
    ]);
  });

  it("keeps the shape of the collection", async () => {
    const s = await box(WHERE_TREE);
    const plain = (await s.run("list", "--json")).json<object>();
    const narrowed = (
      await s.run("list", "--where", "branch", "--json")
    ).json<object>();
    expect(Object.keys(narrowed)).toEqual(Object.keys(plain));
  });

  it("refuses a name that cannot be a key of the project's own", async () => {
    const s = await box(WHERE_TREE);
    const field = await s.run("list", "--where", "status=DONE", "--json");
    expect(field.code).toBe(2);
    expect(errorOf(field).message).toContain(
      "--where asks for the project's own keys",
    );
    const bad = await s.run("list", "--where", "9x=1", "--json");
    expect(bad.code).toBe(2);
    expect(errorOf(bad).message).toContain("not a key name");
  });

  it("is an option of list alone", async () => {
    const s = await box(WHERE_TREE);
    for (const command of ["tree", "ready", "mine"]) {
      const result = await s.run(command, "--where", "branch", "--json");
      expect({ command, code: result.code }).toEqual({ command, code: 2 });
    }
  });

  it("completes the keys the tree's tasks carry", async () => {
    const s = await box(WHERE_TREE);
    const result = await s.run(
      "completion",
      "candidates",
      "--",
      "list",
      "--where",
      "",
    );
    expect(result.stdout.trim().split("\n")).toEqual([
      "branch",
      "draft",
      "gone",
      "pr",
      "tags",
    ]);
  });
});

describe("a project's own keys, end to end", () => {
  it("sets, lists, unsets, and refuses as the convention says", async () => {
    const s = await box({
      tasks: {
        t: {},
        other: {},
        theirs: { assignee: "alice" },
        listy: { extra: { links: ["a", "b"] } },
        hand: { extra: { pr: 12 } },
      },
    });
    const set = await s.run("set", "t", "branch=feature-x", "pr=12");
    expect(set.code).toBe(0);
    expect(await ownLines(s, "t")).toEqual(["branch: feature-x", 'pr: "12"']);
    expect((await logOf(s, "t")).map((entry) => entry.text)).toEqual([
      "set: branch=feature-x pr=12",
    ]);
    expect(
      (await s.run("show", "t", "--json")).json<TaskWithDerivedJson>()
        .custom_fields,
    ).toEqual({ branch: "feature-x", pr: "12" });

    expect((await s.run("unset", "t", "pr")).code).toBe(0);
    expect(await ownLines(s, "t")).toEqual(["branch: feature-x"]);

    const listed = async (...args: string[]) =>
      (await s.run("list", ...args, "--json"))
        .json<{ tasks: Array<{ id: string }> }>()
        .tasks.map((task) => task.id);
    expect(await listed("--where", "branch=feature-x")).toEqual(["t"]);
    expect(await listed("--where", "branch=other")).toEqual([]);
    expect(await listed("--where", "pr=12")).toEqual(["hand"]);

    const status = await s.run("set", "t", "status=DONE", "--json");
    expect(status.code).toBe(2);
    expect(errorOf(status).message).toContain("transitions");
    const updated = await s.run("set", "t", "updated=2026-01-01", "--json");
    expect(updated.code).toBe(2);
    expect(errorOf(updated).message).toContain("the CLI maintains it");
    const assigned = await s.run("set", "theirs", "branch=x", "--json");
    expect(assigned.code).toBe(4);
    expect(errorOf(assigned).details).toMatchObject({
      kind: "authorization",
    });
    const list = await s.run("set", "listy", "links=c", "--json");
    expect(list.code).toBe(4);
    expect(errorOf(list).details).toMatchObject({ kind: "collection" });

    await s.tree({
      custom_fields: ["branch"],
      tasks: { hand: { extra: { pr: 12 } } },
    });
    const unlisted = await s.run("set", "t", "pr=12", "--json");
    expect(unlisted.code).toBe(2);
    expect(errorOf(unlisted).details).toMatchObject({
      custom_fields: ["branch"],
    });
    expect((await s.run("unset", "hand", "pr")).code).toBe(0);
    expect(await ownLines(s, "hand")).toEqual([]);
  });
});
