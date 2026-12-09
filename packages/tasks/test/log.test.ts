import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { formatIso } from "../src/core/time.js";
import type { LogEntriesJson, LogEntryJson } from "../src/core/types.js";
import { readLog } from "../src/core/workspace.js";
import type { TreeSpec } from "./fixtures.js";
import type { CliResult, Sandbox } from "./helpers.js";
import { asTerminal, treeSandbox } from "./helpers.js";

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

const MINUTE = 60_000;
const DAY = 24 * 60;

function ago(minutes: number): string {
  return formatIso(new Date(Date.now() - minutes * MINUTE));
}

/** One entry of `log.md` in the heading grammar. */
function entry(time: string, actor: string, text: string): string {
  return `## ${time} ${actor}\n${text}\n`;
}

describe("log <task> <text>", () => {
  it("appends a narrative entry without touching the manifest", async () => {
    const s = await box({ tasks: { "x/a": {} } });
    const manifest = await s.read(".tasks/x/a/task.md");

    const result = await s.run("log", "a", "Found the cause: a stale cache.");
    expect(result.code).toBe(0);
    expect(stripVTControlCharacters(result.stdout)).toBe(
      "✓ log x/a: Found the cause: a stale cache.\n",
    );

    expect(await s.read(".tasks/x/a/task.md")).toBe(manifest);
    const entries = await readLog(path.join(s.tasksDir, "x", "a"));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      actor: "tester",
      via: null,
      session: null,
      text: "Found the cause: a stale cache.",
    });
    const log = await s.read(".tasks/x/a/log.md");
    expect(log).toBe(
      `## ${entries[0]!.time} tester\nFound the cause: a stale cache.\n`,
    );
  });

  it("returns the entry as written, with the session and the operator", async () => {
    const s = await box({ tasks: { a: { log: entry(ago(5), "bob", "x") } } });
    const result = await s.session("s1")(
      "log",
      "a",
      "Second note",
      "--as",
      "alice",
      "--json",
    );
    expect(result.code).toBe(0);
    const json = result.json<LogEntryJson>();
    expect(json).toMatchObject({
      task: "a",
      actor: "alice",
      via: "tester",
      session: "s1",
      text: "Second note",
    });
    expect(await s.read(".tasks/a/log.md")).toContain(
      `## ${json.time} alice via tester s:s1\nSecond note\n`,
    );
  });

  it("joins unquoted words and keeps multi-line text", async () => {
    const s = await box({ tasks: { a: {} } });
    expect((await s.run("log", "a", "two", "words")).code).toBe(0);
    expect((await s.run("log", "a", "line one\nline two")).code).toBe(0);
    const entries = await readLog(path.join(s.tasksDir, "a"));
    expect(entries.map((e) => e.text)).toEqual([
      "two words",
      "line one\nline two",
    ]);
  });

  it("lets anyone append, even to a task another session holds", async () => {
    const s = await box({
      tasks: { w: { status: "IN_PROGRESS", claimed_session: "s2" } },
    });
    await s.write(".tasks/.locks/sessions/s2", "");
    const result = await s.session("s1")("log", "w", "Observed from outside");
    expect(result.code).toBe(0);
  });

  it("appends to a task of a listed project", async () => {
    const s = await box({});
    const backend = await s.project("backend", "../backend", {
      tasks: { "kernel/x": {} },
    });
    const result = await s.run("log", "backend:x", "Remote note", "--json");
    expect(result.code).toBe(0);
    expect(result.json<LogEntryJson>().task).toBe("backend:kernel/x");
    const entries = await readLog(path.join(backend, ".tasks", "kernel", "x"));
    expect(entries.map((e) => e.text)).toEqual(["Remote note"]);
  });

  it("refuses text that would corrupt the log, and invocations that make no sense", async () => {
    const s = await box({ tasks: { a: {} } });
    const heading = await s.run(
      "log",
      "a",
      "ok\n## 2026-01-01T00:00:00Z mallory",
      "--json",
    );
    expect(heading.code).toBe(2);
    expect(errorOf(heading).details).toMatchObject({ line: 2 });

    expect((await s.run("log", "a", "<<<<<<< HEAD")).code).toBe(2);
    expect((await s.run("log", "a", "   ")).code).toBe(2);
    // No text is a read of the log, which writes nothing.
    expect((await s.run("log", "a")).code).toBe(0);
    expect((await s.run("log")).code).toBe(2);
    expect((await s.run("log", "a", "x", "--since", "1d")).code).toBe(2);
    expect((await s.run("log", "a", "x", "--local")).code).toBe(2);
    expect(await s.exists(".tasks/a/log.md")).toBe(false);

    expect((await s.run("log", "nope", "text")).code).toBe(3);
  });
});

describe("log <task> (read)", () => {
  it("prints one task's entries, oldest first, as the entries object", async () => {
    // Stamped once: computed twice, the two stamps can straddle a second.
    const first = entry(ago(60), "bob", "first");
    const second = entry(ago(5), "alice", "second\ntwo lines");
    const s = await box({
      tasks: { a: { log: `${first}\n${second}` }, b: {} },
    });
    const result = await s.run("log", "a", "--json");
    expect(result.code).toBe(0);
    const json = result.json<LogEntriesJson>();
    expect(json.count).toBe(2);
    expect(json.entries.map((e) => [e.task, e.actor, e.text])).toEqual([
      ["a", "bob", "first"],
      ["a", "alice", "second\ntwo lines"],
    ]);
    // Nothing was written: a read.
    expect(await s.read(".tasks/a/log.md")).toBe(`${first}\n${second}`);

    // For a person: the task once, then each entry under when and who.
    const human = await s.run("log", "a");
    const lines = stripVTControlCharacters(human.stdout).trimEnd().split("\n");
    expect(lines[0]).toBe("a");
    expect(lines[2]).toMatch(/^\S+Z bob$/);
    expect(lines.slice(3, 7)).toEqual([
      "  first",
      "",
      expect.stringMatching(/^\S+Z alice$/),
      "  second",
    ]);
    expect(lines[7]).toBe("  two lines");
    // No heading repeats the id.
    expect(lines.filter((line) => /\ba\b/.test(line))).toEqual(["a"]);
    const empty = await s.run("log", "b", "--json");
    expect(empty.json<LogEntriesJson>()).toEqual({ count: 0, entries: [] });
    expect(
      stripVTControlCharacters((await s.run("log", "b")).stdout),
    ).toContain("No log entries.");
  });

  it("reads an archived task's log with --archived, and refuses to append to one", async () => {
    const s = await box({
      tasks: { live: {} },
      archived: {
        "old/t": {
          status: "DONE",
          log: entry(
            "2026-01-02T00:00:00Z",
            "bob",
            "done: IN_PROGRESS → DONE\nShipped.",
          ),
        },
      },
    });
    const result = await s.run("log", "old/t", "--archived", "--json");
    expect(result.code).toBe(0);
    expect(result.json<LogEntriesJson>().entries).toEqual([
      {
        task: "old/t",
        time: "2026-01-02T00:00:00Z",
        actor: "bob",
        via: null,
        session: null,
        text: "done: IN_PROGRESS → DONE\nShipped.",
      },
    ]);
    expect(
      stripVTControlCharacters(
        (await s.run("log", "old/t", "--archived")).stdout,
      ),
    ).toContain("old/t (archived)");

    // Without the flag an archived path is not found, and the hint names the read.
    const plain = await s.run("log", "old/t", "--json");
    expect(plain.code).toBe(3);
    expect(errorOf(plain).message).toContain("tasks show --archived old/t");
    // The flag on a live path: nothing is archived there.
    const live = await s.run("log", "live", "--archived", "--json");
    expect(live.code).toBe(3);
    expect(errorOf(live).message).toContain("Nothing is archived at live");
    expect(errorOf(live).message).toContain("tasks show live");
    // Appending to the archive is refused.
    const append = await s.run("log", "old/t", "--archived", "text", "--json");
    expect(append.code).toBe(2);
    expect(errorOf(append).message).toContain("--archived reads a log");
  });
});

describe("log --since", () => {
  /** Entries spread over time in the local tree and in a listed project. */
  async function history(): Promise<{ s: Sandbox; hour: string }> {
    const hour = ago(60);
    const s = await box({
      tasks: {
        a: {
          log: [
            entry(ago(2 * DAY), "alice", "a two days ago"),
            entry(hour, "alice", "a an hour ago"),
          ].join("\n"),
        },
        b: { log: entry(hour, "bob", "b an hour ago") },
        c: { log: entry(ago(10 * DAY), "carol", "c too old") },
        quiet: {},
      },
    });
    await s.project("backend", "../backend", {
      tasks: {
        x: {
          log: [
            entry(ago(3 * DAY), "dave", "x three days ago"),
            entry(hour, "dave", "x an hour ago"),
          ].join("\n"),
        },
      },
    });
    return { s, hour };
  }

  it("lists entries across trees, oldest first, foreign tasks qualified", async () => {
    const { s, hour } = await history();
    const result = await s.run("log", "--since", "7d", "--json");
    expect(result.code).toBe(0);
    const json = result.json<LogEntriesJson>();
    expect(json.count).toBe(json.entries.length);
    // Equal times: the local tree first, then by task id.
    expect(json.entries.map((e) => [e.task, e.text])).toEqual([
      ["backend:x", "x three days ago"],
      ["a", "a two days ago"],
      ["a", "a an hour ago"],
      ["b", "b an hour ago"],
      ["backend:x", "x an hour ago"],
    ]);
    expect(json.entries[2]).toEqual({
      task: "a",
      time: hour,
      actor: "alice",
      via: null,
      session: null,
      text: "a an hour ago",
    });
  });

  it("takes a timestamp as the lower bound, inclusive", async () => {
    const { s, hour } = await history();
    const result = await s.run("log", "--since", hour, "--json");
    expect(result.code).toBe(0);
    expect(result.json<LogEntriesJson>().entries.map((e) => e.text)).toEqual([
      "a an hour ago",
      "b an hour ago",
      "x an hour ago",
    ]);
  });

  it("includes the archive on request, marking its tasks for a person", async () => {
    const s = await box({
      tasks: { a: { log: entry(ago(10), "alice", "live entry") } },
      archived: {
        "old/t": {
          status: "DONE",
          log: entry(ago(20), "bob", "archived entry"),
        },
      },
    });
    const without = await s.run("log", "--since", "1d", "--json");
    expect(without.json<LogEntriesJson>().entries.map((e) => e.task)).toEqual([
      "a",
    ]);
    const withArchive = await s.run(
      "log",
      "--since",
      "1d",
      "--archived",
      "--json",
    );
    expect(
      withArchive.json<LogEntriesJson>().entries.map((e) => [e.task, e.text]),
    ).toEqual([
      ["old/t", "archived entry"],
      ["a", "live entry"],
    ]);
    const human = stripVTControlCharacters(
      (await s.run("log", "--since", "1d", "--archived")).stdout,
    );
    expect(human).toContain("old/t (archived)");
    expect(human).not.toContain("a (archived)");
  });

  it("restricts to the local tree with --local", async () => {
    const { s } = await history();
    const result = await s.run("log", "--since", "7d", "--local", "--json");
    expect(result.code).toBe(0);
    expect(result.json<LogEntriesJson>().entries.map((e) => e.task)).toEqual([
      "a",
      "a",
      "b",
    ]);
  });

  it("renders the entries for a person and reports an empty window", async () => {
    const { s } = await history();
    const human = await s.run("log", "--since", "7d");
    expect(human.code).toBe(0);
    const text = stripVTControlCharacters(human.stdout);
    expect(text).toContain("backend:x");
    expect(text).toContain("a two days ago");
    expect(text).not.toContain("c too old");

    const empty = await s.run("log", "--since", "1m", "--json");
    expect(empty.code).toBe(0);
    expect(empty.json<LogEntriesJson>()).toEqual({ count: 0, entries: [] });
  });

  it("refuses a --since it cannot read, after the tree and the usage checks as before", async () => {
    const { s } = await history();
    const result = await s.run("log", "--since", "yesterday", "--json");
    expect(result.code).toBe(2);
    expect(errorOf(result).details).toMatchObject({ since: "yesterday" });

    // Text beside --since is the refusal 1.0.0 gave, bound unread.
    const both = await s.run(
      "log",
      "a",
      "text",
      "--since",
      "yesterday",
      "--json",
    );
    expect(both.code).toBe(2);
    expect(errorOf(both).details).toEqual({ task: "a", since: "yesterday" });

    // --local belongs to the listing; a single task's read refuses it too.
    const local = await s.run("log", "a", "--since", "1d", "--local", "--json");
    expect(local.code).toBe(2);
    expect(errorOf(local).details).toEqual({ task: "a", since: "1d" });

    // Without a tree, the missing tree is reported first, as for every command.
    const nowhere = await fs.mkdtemp(path.join(os.tmpdir(), "tasks-nowhere-"));
    try {
      const lost = await s.run(
        "-C",
        nowhere,
        "log",
        "--since",
        "yesterday",
        "--json",
      );
      expect(lost.code).toBe(3);
    } finally {
      await fs.rm(nowhere, { recursive: true, force: true });
    }
  });
});

describe("log filters", () => {
  /** Two actors over a nested epic and a listed project. */
  async function nested(): Promise<Sandbox> {
    const s = await box({
      tasks: {
        epic: { log: entry(ago(2 * DAY), "alice", "epic two days ago") },
        "epic/part": {
          log: [
            entry(ago(3 * DAY), "bob", "part three days ago"),
            entry(ago(30), "bob", "part half an hour ago"),
          ].join("\n"),
        },
        other: { log: entry(ago(60), "alice", "other an hour ago") },
      },
    });
    await s.project("backend", "../backend", {
      tasks: { x: { log: entry(ago(60), "alice", "x an hour ago") } },
    });
    return s;
  }

  function texts(result: CliResult): string[] {
    expect(result.code).toBe(0);
    return result.json<LogEntriesJson>().entries.map((e) => e.text);
  }

  it("keeps one actor's entries with --actor, across trees", async () => {
    const s = await nested();
    expect(
      texts(await s.run("log", "--since", "7d", "--actor", "alice", "--json")),
    ).toEqual(["epic two days ago", "other an hour ago", "x an hour ago"]);
    expect(
      texts(await s.run("log", "--since", "7d", "--actor", "nobody", "--json")),
    ).toEqual([]);
  });

  it("keeps a subtree of the local tree with --scope, and the two combine", async () => {
    const s = await nested();
    const scoped = await s.run(
      "log",
      "--since",
      "7d",
      "--scope",
      "epic",
      "--json",
    );
    expect(texts(scoped)).toEqual([
      "part three days ago",
      "epic two days ago",
      "part half an hour ago",
    ]);
    expect(scoped.json<LogEntriesJson>().entries.map((e) => e.task)).toEqual([
      "epic/part",
      "epic",
      "epic/part",
    ]);
    expect(
      texts(
        await s.run(
          "log",
          "--since",
          "7d",
          "--scope",
          "epic",
          "--actor",
          "bob",
          "--json",
        ),
      ),
    ).toEqual(["part three days ago", "part half an hour ago"]);
  });

  it("refuses a scope that names nothing, as an overview does", async () => {
    const s = await nested();
    const result = await s.run(
      "log",
      "--since",
      "7d",
      "--scope",
      "nope",
      "--json",
    );
    expect(result.code).toBe(3);
    expect(errorOf(result).details).toMatchObject({ scope: "nope" });
  });

  it("reads one task's history since a time, by actor on request", async () => {
    const s = await nested();
    const recent = await s.run("log", "epic/part", "--since", "1d", "--json");
    expect(recent.json<LogEntriesJson>()).toMatchObject({
      count: 1,
      entries: [{ task: "epic/part", text: "part half an hour ago" }],
    });
    expect(
      texts(await s.run("log", "epic/part", "--actor", "bob", "--json")),
    ).toEqual(["part three days ago", "part half an hour ago"]);
    expect(
      texts(
        await s.run(
          "log",
          "epic/part",
          "--since",
          "1d",
          "--actor",
          "alice",
          "--json",
        ),
      ),
    ).toEqual([]);
  });

  it("refuses the filters where they mean nothing", async () => {
    const s = await nested();
    const refused: Array<[string[], Record<string, unknown>]> = [
      [
        ["log", "epic", "a", "note", "--since", "1d"],
        { task: "epic", since: "1d" },
      ],
      [
        ["log", "epic", "--since", "1d", "--scope", "epic"],
        { task: "epic", scope: "epic" },
      ],
      [["log", "epic", "--scope", "epic"], { task: "epic", scope: "epic" }],
      [
        ["log", "epic", "a", "note", "--actor", "bob"],
        { task: "epic", actor: "bob" },
      ],
    ];
    for (const [argv, details] of refused) {
      const result = await s.run(...argv, "--json");
      expect({ argv, code: result.code }).toEqual({ argv, code: 2 });
      expect(errorOf(result).details).toMatchObject(details);
    }
    // Without --since and without a task there is no listing to filter.
    expect((await s.run("log", "--actor", "bob", "--json")).code).toBe(2);
  });
});

describe("log --oneline", () => {
  const LONG =
    "Сверил три варианта округления и свёл их в таблицу в design.md. ".repeat(
      6,
    );

  /** A day of entries across tasks with long ids, some long, one archived. */
  async function day(): Promise<Sandbox> {
    return box({
      tasks: {
        "ops/ledger-reconciliation/daily-close-export": {
          log:
            entry(ago(20 * 60), "tester", "new: TODO") +
            "\n" +
            `## ${ago(3 * 60)} agent via alice s:s1\nhandoff alice: IN_PROGRESS → PAUSED\n${LONG}\n`,
        },
        "ops/payments/refund": { log: entry(ago(90), "tester", LONG) },
        "ops/payments/empty": { log: `## ${ago(30)} tester\n\n` },
        old: { log: entry(ago(3 * DAY), "tester", "long ago") },
      },
      archived: {
        "gone/task": {
          status: "DONE",
          log: entry(ago(60), "tester", "done: TODO → DONE"),
        },
      },
    });
  }

  it("prints one line per entry: its age, who made it, its task, its first line", async () => {
    const s = await day();
    const listed = await s.run("log", "--since", "1d", "--oneline");
    expect(listed.code).toBe(0);
    const lines = stripVTControlCharacters(listed.stdout).trimEnd().split("\n");
    expect(lines).toEqual([
      "20h  tester           ops/ledger-reconciliation/daily-close-export  new: TODO",
      "3h   agent via alice  ops/ledger-reconciliation/daily-close-export  handoff alice: IN_PROGRESS → PAUSED",
      `1h   tester           ops/payments/refund                           ${LONG.trimEnd()}`,
      "30m  tester           ops/payments/empty",
    ]);
    // The same listing as blocks takes more than twice the lines.
    const blocks = await s.run("log", "--since", "1d");
    expect(blocks.stdout.trimEnd().split("\n").length).toBeGreaterThan(
      2 * lines.length,
    );
  });

  it("never runs wider than the terminal: the text gives way, never the id", async () => {
    const s = await day();
    for (const width of [80, 100, 120, 160]) {
      const listed = await asTerminal({ stdout: width }, () =>
        s.run("log", "--since", "1d", "--oneline"),
      );
      const lines = stripVTControlCharacters(listed.stdout)
        .trimEnd()
        .split("\n");
      expect(lines, String(width)).toHaveLength(4);
      for (const line of lines) {
        expect(line.length, `${width}: ${line}`).toBeLessThanOrEqual(width);
        expect(line).toMatch(
          /ops\/(ledger-reconciliation\/daily-close-export|payments\/(refund|empty))/,
        );
      }
      expect(lines[2]!.endsWith("…"), String(width)).toBe(true);
    }
  });

  it("cuts the text down to a lone ellipsis while the id fits, and only then runs over", async () => {
    async function line(id: string): Promise<string> {
      await sandbox?.cleanup();
      const s = await box({
        tasks: { [id]: { log: entry(ago(90), "tester", LONG) } },
      });
      const listed = await asTerminal({ stdout: 80 }, () =>
        s.run("log", "--since", "1d", "--oneline"),
      );
      return stripVTControlCharacters(listed.stdout).trimEnd();
    }
    // 1h, tester and a 61-character id leave five columns to the text.
    const id = `${"a".repeat(30)}/${"b".repeat(30)}`;
    const fits = await line(id);
    expect(fits).toBe(`1h  tester  ${id}  ${LONG.slice(0, 4)}…`);
    expect(fits.length).toBe(80);
    // One column: the ellipsis alone, and the line still fits.
    const tight = `${"a".repeat(30)}/${"b".repeat(34)}`;
    expect(await line(tight)).toBe(`1h  tester  ${tight}  …`);
    // Not even the gap and the ellipsis fit: the text is left out.
    const longer = `${"a".repeat(30)}/${"c".repeat(44)}`;
    const over = await line(longer);
    expect(over).toBe(`1h  tester  ${longer}`);
    // The id is never cut: a line whose rest alone is wider runs over.
    expect(over.length).toBeGreaterThan(80);
  });

  it("is never wider than an 80-column terminal while the columns before the text fit", async () => {
    async function line(id: string): Promise<string> {
      await sandbox?.cleanup();
      const s = await box({
        tasks: { [id]: { log: entry(ago(90), "alice", LONG) } },
      });
      const listed = await asTerminal({ stdout: 80 }, () =>
        s.run("log", "--since", "1d", "--oneline"),
      );
      return stripVTControlCharacters(listed.stdout).trimEnd();
    }
    // 1h, alice and a 66-character id leave one column: the ellipsis.
    const at66 = "a".repeat(66);
    expect(await line(at66)).toBe(`1h  alice  ${at66}  …`);
    expect((await line(at66)).length).toBe(80);
    // From 67 on the id fits and its gap and the ellipsis do not: no text.
    for (const length of [67, 68]) {
      const id = "a".repeat(length);
      const shown = await line(id);
      expect(shown).toBe(`1h  alice  ${id}`);
      expect(shown.length).toBeLessThanOrEqual(80);
    }
  });

  it("leaves the text out of every line of a listing when a longer id takes its room", async () => {
    const ids = [66, 67, 68].map((length) => "a".repeat(length));
    const s = await box({
      tasks: Object.fromEntries(
        ids.map((id) => [id, { log: entry(ago(90), "alice", LONG) }]),
      ),
    });
    const listed = await asTerminal({ stdout: 80 }, () =>
      s.run("log", "--since", "1d", "--oneline"),
    );
    const lines = stripVTControlCharacters(listed.stdout)
      .trimEnd()
      .split("\n")
      .sort((a, b) => a.length - b.length);
    // The id column is as wide as the longest: the text has no room left.
    expect(lines).toEqual(ids.map((id) => `1h  alice  ${id}`));
    expect(lines.map((one) => one.length)).toEqual([77, 78, 79]);
  });

  it("leaves the task out of one task's log, and marks an archived entry in a listing", async () => {
    const s = await day();
    const one = await s.run(
      "log",
      "ops/ledger-reconciliation/daily-close-export",
      "--oneline",
    );
    expect(stripVTControlCharacters(one.stdout).trimEnd().split("\n")).toEqual([
      "20h  tester           new: TODO",
      "3h   agent via alice  handoff alice: IN_PROGRESS → PAUSED",
    ]);
    const since = await s.run(
      "log",
      "daily-close-export",
      "--since",
      "12h",
      "--oneline",
    );
    expect(stripVTControlCharacters(since.stdout).trimEnd()).toBe(
      "3h  agent via alice  handoff alice: IN_PROGRESS → PAUSED",
    );

    const archived = await s.run(
      "log",
      "--since",
      "2h",
      "--oneline",
      "--archived",
    );
    expect(stripVTControlCharacters(archived.stdout)).toContain(
      "1h   tester  gone/task (archived)",
    );
    expect(
      stripVTControlCharacters(
        (await s.run("log", "--since", "10m", "--oneline")).stdout,
      ).trim(),
    ).toBe("No log entries.");
  });

  it("shapes the listing for a person only: the JSON is the same with and without it", async () => {
    const s = await day();
    const plainJson = await s.run("log", "--since", "1d", "--json");
    const oneline = await s.run("log", "--since", "1d", "--oneline", "--json");
    expect(oneline.code).toBe(0);
    expect(oneline.json<LogEntriesJson>()).toEqual(
      plainJson.json<LogEntriesJson>(),
    );
    expect(oneline.json<LogEntriesJson>().entries[1]?.text).toContain(
      LONG.trimEnd(),
    );
  });

  it("is refused with a text to append", async () => {
    const s = await day();
    const before = await s.read(".tasks/old/log.md");
    const result = await s.run("log", "old", "a note", "--oneline", "--json");
    expect(result.code).toBe(2);
    expect(errorOf(result).message).toContain("--oneline shapes a listing");
    expect(await s.read(".tasks/old/log.md")).toBe(before);
  });
});
