import fs from "node:fs/promises";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { VERSION, buildCli } from "../src/cli.js";
import { HELP_GROUPS } from "../src/help.js";
import type { HeartbeatJson } from "../src/commands/heartbeat.js";
import type { InitJson } from "../src/commands/init.js";
import { LIST_FILTERS } from "../src/commands/list.js";
import type { ResumeJson } from "../src/commands/resume.js";
import type { ShowJson } from "../src/commands/show.js";
import { readSession } from "../src/core/sessions.js";
import { SKILLS_RELATIVE_DIR, SKILL_NAME } from "../src/core/skill.js";
import {
  configTemplate,
  defaultRoster,
  gitignoreTemplate,
  readmeTemplate,
} from "../src/core/templates.js";
import { formatIso } from "../src/core/time.js";
import type {
  CollectionJson,
  SessionCheckJson,
  SessionEndJson,
} from "../src/core/types.js";
import { SITUATIONS } from "../src/core/types.js";
import { ExitCode } from "../src/errors.js";
import type { TreeSpec } from "./fixtures.js";
import { writeTree } from "./fixtures.js";
import type { CliResult, Sandbox } from "./helpers.js";
import { asTerminal, makeSandbox, treeSandbox } from "./helpers.js";

let sandbox: Sandbox;

afterEach(async () => {
  await sandbox?.cleanup();
});

/** Colour depends on the terminal the suite runs in; the words do not. */
function plain(text: string): string {
  return stripVTControlCharacters(text);
}

interface ErrorJson {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

/** The error envelope: one JSON document on stderr and nothing on stdout. */
function envelope(result: CliResult): ErrorJson {
  expect(result.stdout).toBe("");
  return JSON.parse(result.stderr) as ErrorJson;
}

function collection(result: CliResult): CollectionJson {
  expect(result.code).toBe(ExitCode.Success);
  return result.json<CollectionJson>();
}

function ids(result: CliResult): string[] {
  return collection(result).tasks.map((task) => task.id);
}

/** The commands this module registers, every one of which takes --json. */
const CLI_COMMANDS = [
  "init",
  "show",
  "resume",
  "ready",
  "mine",
  "actors",
  "list",
  "tree",
  "heartbeat",
  "session-end",
  "session-check",
];

/** A stored status as a word of its own: what overviews must not print. */
const STATUS_WORD = /\b(?:BACKLOG|TODO|IN_PROGRESS|PAUSED|DONE|CANCELLED)\b/;

/** Every file and directory under `dir`, with file contents. */
async function filesUnder(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (current: string): Promise<void> => {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const key = path.relative(dir, full);
      if (entry.isDirectory()) {
        out[`${key}/`] = "";
        await walk(full);
      } else {
        out[key] = await fs.readFile(full, "utf8");
      }
    }
  };
  await walk(dir);
  return out;
}

/** One task in each situation, by the precedence table. */
const SITUATION_TREE: TreeSpec = {
  tasks: {
    d1: { status: "DONE" },
    c1: { status: "CANCELLED" },
    w1: { status: "IN_PROGRESS" },
    p1: { status: "BACKLOG", state: true },
    b1: { status: "BACKLOG" },
    hold: { assignee: "alice" },
    "hold/part": {},
    wt: { status: "PAUSED", assignee: "alice", state: true },
    bl: { depends_on: ["b1"] },
    cl: {},
    "cl/x": { status: "DONE" },
    op: {},
    "op/y": {},
    r1: {},
  },
};

/** What each `list` flag selects from `SITUATION_TREE`, in id order. */
const SITUATION_ROWS: Record<string, string[]> = {
  ready: ["op/y", "r1"],
  blocked: ["bl"],
  waiting: ["wt"],
  assigned: ["hold"],
  held: ["hold/part"],
  working: ["w1"],
  active: [],
  parked: ["p1"],
  backlog: ["b1"],
  closable: ["cl"],
  open: ["op"],
  done: ["cl/x", "d1"],
  cancelled: ["c1"],
  resolved: ["c1", "cl/x", "d1"],
};

/** The open tasks of `SITUATION_TREE`, as `list` shows them by default. */
const OPEN_ROWS = [
  "b1",
  "bl",
  "cl",
  "hold",
  "hold/part",
  "op",
  "op/y",
  "p1",
  "r1",
  "w1",
  "wt",
];

/* ------------------------------------------------------------------------ */
/* The program                                                              */
/* ------------------------------------------------------------------------ */

describe("the program", () => {
  it("lists every registered command and the global options in --help", async () => {
    sandbox = await makeSandbox();
    const result = await sandbox.run("--help");
    expect(result.code).toBe(ExitCode.Success);

    const names = buildCli().commands.map((command) => command.name());
    expect(names).toEqual(
      expect.arrayContaining([...CLI_COMMANDS, "skill", "hooks"]),
    );
    for (const name of names) {
      expect(result.stdout).toMatch(new RegExp(`^ {2}${name}\\b`, "m"));
    }
    expect(result.stdout).toContain("-C, --dir <dir>");
    expect(result.stdout).toContain("--as <actor>");
    expect(result.stdout).toContain("--session <token>");
  });

  it("shows the global options in every command's help, and --json where there is output", async () => {
    sandbox = await makeSandbox();
    for (const command of buildCli().commands) {
      const result = await sandbox.run(command.name(), "--help");
      expect(result.code).toBe(ExitCode.Success);
      expect(result.stdout).toContain("-C, --dir <dir>");
      expect(result.stdout).toContain("--as <actor>");
      expect(result.stdout).toContain("--session <token>");
    }
    for (const name of CLI_COMMANDS) {
      expect((await sandbox.run(name, "--help")).stdout).toContain("--json");
    }
  });

  it("prints the version with -v", async () => {
    sandbox = await makeSandbox();
    const result = await sandbox.run("-v");
    expect(result.code).toBe(ExitCode.Success);
    expect(result.stdout.trim()).toBe(VERSION);
  });

  it("accepts the global options after the command name", async () => {
    sandbox = await treeSandbox({ tasks: { a: { assignee: "alice" } } });

    const asTester = await sandbox.run("show", "a", "--json");
    expect(asTester.json<ShowJson>().ready).toBe(false);
    const asAlice = await sandbox.run("show", "a", "--as", "alice", "--json");
    expect(asAlice.code).toBe(ExitCode.Success);
    expect(asAlice.json<ShowJson>().ready).toBe(true);

    expect((await readSession(sandbox.tasksDir, "s1")).exists).toBe(false);
    expect((await sandbox.run("list", "--session", "s1")).code).toBe(
      ExitCode.Success,
    );
    expect((await readSession(sandbox.tasksDir, "s1")).exists).toBe(true);

    const outside = { cwd: sandbox.root };
    expect(
      ids(await sandbox.runWith(outside, "list", "-C", "repo", "--json")),
    ).toEqual(["a"]);
    expect(
      ids(await sandbox.runWith(outside, "-C", "repo", "list", "--json")),
    ).toEqual(["a"]);
  });

  it("discovers the tree upwards from -C", async () => {
    sandbox = await treeSandbox({ tasks: { a: {} } });
    await fs.mkdir(path.join(sandbox.dir, "src", "deep"), { recursive: true });
    const result = await sandbox.runWith(
      { cwd: sandbox.root },
      "-C",
      path.join("repo", "src", "deep"),
      "list",
      "--json",
    );
    expect(ids(result)).toEqual(["a"]);
  });

  it("answers an unknown command, an unknown option and a missing argument as usage", async () => {
    sandbox = await treeSandbox({ tasks: { a: {} } });

    const command = await sandbox.run("bogus");
    expect(command.code).toBe(ExitCode.Usage);
    expect(command.stderr).toContain("bogus");
    const commandJson = await sandbox.run("bogus", "--json");
    expect(commandJson.code).toBe(ExitCode.Usage);
    expect(envelope(commandJson).error.code).toBe("USAGE");

    const option = await sandbox.run("list", "--bogus");
    expect(option.code).toBe(ExitCode.Usage);
    expect(option.stderr).toContain("--bogus");
    const optionJson = await sandbox.run("list", "--bogus", "--json");
    expect(optionJson.code).toBe(ExitCode.Usage);
    expect(envelope(optionJson).error).toMatchObject({ code: "USAGE" });

    const missing = await sandbox.run("show", "--json");
    expect(missing.code).toBe(ExitCode.Usage);
    expect(envelope(missing).error.message).toContain("task");
  });

  it("fails as not found without a tree, naming tasks init", async () => {
    sandbox = await makeSandbox();
    const text = await sandbox.run("list");
    expect(text.code).toBe(ExitCode.NotFound);
    expect(text.stderr).toContain("tasks init");

    const json = await sandbox.run("ready", "--json");
    expect(json.code).toBe(ExitCode.NotFound);
    expect(envelope(json).error.code).toBe("NOT_FOUND");
  });

  it("refuses a v1 tree as usage naming tasks migrate", async () => {
    sandbox = await treeSandbox({ tasks: { a: {} } });
    await sandbox.write(".tasks/config.yml", "version: 1\n");
    for (const name of ["list", "ready"]) {
      const text = await sandbox.run(name);
      expect(text.code).toBe(ExitCode.Usage);
      expect(text.stderr).toContain("tasks migrate");

      const json = await sandbox.run(name, "--json");
      expect(json.code).toBe(ExitCode.Usage);
      expect(envelope(json).error).toMatchObject({
        code: "USAGE",
        details: { upgrade: "tasks migrate" },
      });
    }
  });

  it("refuses a tree of an unsupported version", async () => {
    sandbox = await treeSandbox({ tasks: { a: {} } });
    await sandbox.write(".tasks/config.yml", "version: 3\n");
    const result = await sandbox.run("tree");
    expect(result.code).toBe(ExitCode.Usage);
    expect(result.stderr).toContain("version 3");
  });

  it("rejects an actor or a session that fails the pattern", async () => {
    sandbox = await treeSandbox({ tasks: { a: {} } });
    expect((await sandbox.run("list", "--as", "two words")).code).toBe(
      ExitCode.Usage,
    );
    expect((await sandbox.run("list", "--session", "bad/token")).code).toBe(
      ExitCode.Usage,
    );
    const env = { env: { TASKS_ACTOR: "no spaces" } };
    expect((await sandbox.runWith(env, "list")).code).toBe(ExitCode.Usage);
  });

  it("writes errors as the envelope on stderr, with the exit code of their kind", async () => {
    sandbox = await treeSandbox({ tasks: { a: {} } });

    const usage = await sandbox.run("ready", "--scope", "a", "--all", "--json");
    expect(usage.code).toBe(ExitCode.Usage);
    expect(envelope(usage).error.code).toBe("USAGE");

    const notFound = await sandbox.run("show", "nope", "--json");
    expect(notFound.code).toBe(ExitCode.NotFound);
    expect(envelope(notFound).error).toMatchObject({
      code: "NOT_FOUND",
      details: { argument: "nope" },
    });

    const conflict = await sandbox.run("init", "--no-skill", "--json");
    expect(conflict.code).toBe(ExitCode.Conflict);
    expect(envelope(conflict).error.code).toBe("CONFLICT");
  });
});

describe("the top-level help", () => {
  it("places every registered command in exactly one group", () => {
    const registered = buildCli()
      .commands.map((command) => command.name())
      .sort();
    const grouped = HELP_GROUPS.flatMap((group) =>
      group.commands.map(([name]) => name),
    );
    // A subcommand may have a line of its own, named with its command
    // (`events check`): it is one of that command's, and beside its line.
    const subcommands = grouped.filter((name) => name.includes(" "));
    expect(subcommands).toEqual(["events check"]);
    for (const name of subcommands) {
      const [top, sub] = name.split(" ");
      const parent = buildCli().commands.find(
        (command) => command.name() === top,
      );
      expect(parent?.commands.map((command) => command.name())).toContain(sub);
      expect(grouped.indexOf(name)).toBe(grouped.indexOf(top!) + 1);
    }
    expect(grouped.filter((name) => !name.includes(" ")).sort()).toEqual(
      registered,
    );
    expect(new Set(grouped).size).toBe(grouped.length);
  });

  it("lists every command exactly once, under its group, one line each", async () => {
    sandbox = await makeSandbox();
    const result = await sandbox.run("--help");
    expect(result.code).toBe(ExitCode.Success);
    expect(result.stderr).toBe("");
    const lines = result.stdout.split("\n");
    const subcommandLines = HELP_GROUPS.flatMap((group) =>
      group.commands.map(([name]) => name).filter((name) => name.includes(" ")),
    );
    for (const command of buildCli().commands) {
      const name = command.name();
      const rows = lines.filter((line) =>
        new RegExp(`^ {2}${name}(?: |$)`).test(line),
      );
      // Its own line, and one for each subcommand the groups give a line.
      const own = subcommandLines.filter((entry) =>
        entry.startsWith(`${name} `),
      );
      expect(rows, name).toHaveLength(1 + own.length);
    }
    // No command fell outside the groups, and nothing wraps at 80 columns.
    expect(result.stdout).not.toContain("Other:");
    expect(lines.map((line) => line.replace(/:$/, ""))).toEqual(
      expect.arrayContaining(HELP_GROUPS.map((group) => group.title)),
    );
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(80);
    // The order is the groups', not the order of registration.
    const at = (name: string) =>
      lines.findIndex((line) => line.startsWith(`  ${name}`));
    expect(at("tree")).toBeLessThan(at("new"));
    expect(at("new")).toBeLessThan(at("claim"));
    expect(at("claim")).toBeLessThan(at("archive"));
    expect(at("archive")).toBeLessThan(at("init"));
    expect(at("init")).toBeLessThan(at("heartbeat"));
  });

  it("keeps a command's own help as it was: the full description and its options", async () => {
    sandbox = await makeSandbox();
    const result = await sandbox.run("defer", "--help");
    expect(result.stdout).toContain("Usage: tasks defer [options] <task>");
    expect(result.stdout).toContain(
      "defer a TODO or PAUSED task to BACKLOG with every open descendant",
    );
    expect(result.stdout).toContain("--dry-run");
  });

  it("says in the help what the hooks need, and when claim needs a message", async () => {
    sandbox = await makeSandbox();
    // Help wraps at the terminal's width; the words are what counts.
    const help = async (...argv: string[]) =>
      (await sandbox.run(...argv, "--help")).stdout.replace(/\s+/g, " ");
    const hooks = await help("hooks", "install");
    expect(hooks).not.toContain("jq");
    expect(hooks).toContain("the hooks need tasks on PATH and nothing else");
    expect(hooks).toContain("upgrade tasks on every machine first");
    expect(await help("claim")).toContain(
      "required when the task waits for an outside event",
    );
  });
});

describe("tasks alone", () => {
  /** What a command counts for the caller, from its JSON. */
  async function count(
    options: Parameters<Sandbox["runWith"]>[0],
    ...argv: string[]
  ): Promise<number> {
    return collection(await sandbox.runWith(options, ...argv, "--json")).count;
  }

  it("prints a short screen on stdout, each number the count of its command", async () => {
    sandbox = await treeSandbox({
      tasks: {
        "ops/mine": { assignee: "tester" },
        "ops/paused": { status: "PAUSED", state: true, assignee: "tester" },
        "ops/free": {},
        "ops/also-free": {},
        "ops/agents": { assignee: "agent" },
        "ops/working": { status: "IN_PROGRESS", claimed_by: "agent" },
        "ops/later": { status: "BACKLOG" },
        "ops/parked": { status: "BACKLOG", state: true },
        "ops/done": { status: "DONE" },
      },
    });
    await sandbox.project("api", "../api", {
      tasks: {
        "x/hers": { assignee: "tester" },
        "x/later": { status: "BACKLOG" },
      },
    });
    const result = await sandbox.run();
    expect(result.code).toBe(ExitCode.Success);
    expect(result.stderr).toBe("");
    const numbers = {
      mine: await count({}, "mine"),
      working: await count({}, "list", "--working"),
      ready: await count({}, "ready"),
      backlog: await count({}, "list", "--backlog"),
    };
    // The inbox is ready too: the numbers overlap and need not add up.
    expect(numbers).toEqual({ mine: 3, working: 1, ready: 5, backlog: 2 });
    expect(plain(result.stdout)).toBe(
      [
        ".tasks · repo · you are tester",
        `on you ${numbers.mine} · in work ${numbers.working} · ready to take ${numbers.ready} · backlog ${numbers.backlog}`,
        "",
        "tasks mine   what is on you          tasks tree    the whole tree",
        "tasks ready  what is free to take    tasks --help  every command",
        "",
      ].join("\n"),
    );
  });

  it("counts within the configured scope what ready and list count there, and mine everywhere", async () => {
    sandbox = await treeSandbox({
      scope: "ops",
      tasks: {
        "ops/a": {},
        "ops/b": { status: "BACKLOG" },
        "web/c": { assignee: "tester" },
        "web/d": { status: "BACKLOG" },
        "web/e": { status: "IN_PROGRESS" },
      },
    });
    const result = await sandbox.run();
    expect(plain(result.stdout).split("\n").slice(0, 2)).toEqual([
      ".tasks · repo · you are tester · scope ops",
      "on you 2 · in work 0 · ready to take 1 · backlog 1",
    ]);
    expect({
      mine: await count({}, "mine"),
      working: await count({}, "list", "--working"),
      ready: await count({}, "ready"),
      backlog: await count({}, "list", "--backlog"),
    }).toEqual({ mine: 2, working: 0, ready: 1, backlog: 1 });
  });

  it("says under its counts which manifests it could not read, as mine does", async () => {
    sandbox = await treeSandbox({
      scope: "ops",
      tasks: { "ops/a": {}, "web/b": {} },
    });
    await sandbox.project("api", "../api", { tasks: { "x/c": {} } });
    // An unreadable manifest inside the scope, outside it, and in a project.
    const files = [
      ".tasks/ops/a/task.md",
      ".tasks/web/b/task.md",
      "../api/.tasks/x/c/task.md",
    ];
    const readable = await Promise.all(files.map((file) => sandbox.read(file)));
    const broken = "---\nassignee: [tester\n---\n";
    await sandbox.write(".tasks/ops/a/task.md", broken);
    await sandbox.write(".tasks/web/b/task.md", broken);
    await sandbox.write("../api/.tasks/x/c/task.md", broken);

    const result = await sandbox.run();
    expect(result.code).toBe(ExitCode.Success);
    expect(result.stderr).toBe("");
    const lines = plain(result.stdout).split("\n");
    expect(lines[1]).toBe("on you 0 · in work 0 · ready to take 0 · backlog 0");
    const warnings = (text: string) =>
      plain(text)
        .split("\n")
        .filter((line) => line.startsWith("! malformed "));
    // Right under the counts, the very lines `mine` prints for the tree.
    expect(lines.slice(2, 5)).toEqual(warnings(result.stdout));
    expect(warnings(result.stdout)).toHaveLength(3);
    expect(warnings(result.stdout)).toEqual(
      warnings((await sandbox.run("mine")).stdout),
    );

    // A tree that reads whole says nothing of the kind.
    for (const [at, file] of files.entries()) {
      await sandbox.write(file, readable[at]!);
    }
    expect(warnings((await sandbox.run()).stdout)).toEqual([]);
  });

  it("takes -C, --as and --session like a command, and is the caller's own screen", async () => {
    sandbox = await treeSandbox({
      tasks: { a: { assignee: "alice" }, b: { assignee: "alice" }, c: {} },
    });
    const outside = { cwd: sandbox.root };
    const elsewhere = await sandbox.runWith(outside, "-C", "repo");
    expect(plain(elsewhere.stdout)).toContain("on you 0 · in work 0");

    const asAlice = await sandbox.run("--as", "alice");
    expect(plain(asAlice.stdout).split("\n").slice(0, 2)).toEqual([
      ".tasks · repo · you are alice via tester",
      "on you 2 · in work 0 · ready to take 3 · backlog 0",
    ]);
    expect(await count({}, "mine", "--as", "alice")).toBe(2);

    // Like any read: nothing written without a session, a heartbeat with one.
    expect(await sandbox.exists(".tasks/.locks")).toBe(false);
    expect((await sandbox.run("--session", "s1")).code).toBe(0);
    expect((await readSession(sandbox.tasksDir, "s1")).exists).toBe(true);
  });

  it.each([
    ["outside a tree", async () => {}, "No .tasks/ directory found"],
    [
      "in a v1 tree",
      async (s: Sandbox) => s.write(".tasks/config.yml", "statuses: [OPEN]\n"),
      "is a .tasks v1 tree",
    ],
    [
      "in a tree of a newer version",
      async (s: Sandbox) => s.write(".tasks/config.yml", "version: 3\n"),
      "version 3 is not supported",
    ],
    [
      "with an invalid config.yml",
      async (s: Sandbox) =>
        s.write(".tasks/config.yml", "version: 2\nbogus: true\n"),
      'unknown key "bogus"',
    ],
  ])("prints the grouped help, exit 0, %s", async (_where, prepare, reason) => {
    sandbox = await makeSandbox();
    await prepare(sandbox);
    const result = await sandbox.run();
    expect(result.code).toBe(ExitCode.Success);
    expect(result.stdout).toBe("");
    const text = plain(result.stderr);
    expect(text).toContain("Usage: tasks [options] [command]");
    expect(text).toContain("\nLook:\n  tree ");
    // The help, and under it why there is no screen; never an error mark.
    expect(text).toContain(`No status to show here:`);
    expect(text).toContain(reason);
    expect(text).not.toContain("✗");
    // A command that reads such a tree is refused as before.
    const listed = await sandbox.run("list");
    expect(listed.code).not.toBe(ExitCode.Success);
  });

  it("prints the help when no actor can be told, and with an actor that fails the pattern", async () => {
    sandbox = await treeSandbox({ tasks: { a: {} } });
    const bad = await sandbox.runWith({ env: { TASKS_ACTOR: "two words" } });
    expect(bad.code).toBe(ExitCode.Success);
    expect(bad.stdout).toBe("");
    expect(plain(bad.stderr)).toContain("No status to show here: Invalid");
  });

  it("leaves everything else to the parser: --json, an unknown command, a missing value", async () => {
    sandbox = await treeSandbox({ tasks: { a: {} } });
    const json = await sandbox.run("--json");
    expect(json.code).toBe(ExitCode.Usage);
    expect(envelope(json).error).toMatchObject({
      code: "USAGE",
      details: { kind: "parser" },
    });
    const typo = await sandbox.run("lst");
    expect(typo.code).toBe(ExitCode.Usage);
    expect(typo.stderr).toContain("(Did you mean list?)");
    expect((await sandbox.run("--as")).code).toBe(ExitCode.Usage);
    expect((await sandbox.run("-C")).code).toBe(ExitCode.Usage);
  });
});

describe("arguments a command does not take", () => {
  const TWO: TreeSpec = {
    tasks: {
      a: {},
      b: {},
      late: { status: "BACKLOG" },
      later: { status: "BACKLOG" },
    },
  };

  it.each([
    [["done", "a", "b", "-m", "x"], "a", "DONE"],
    [["defer", "a", "b"], "a", "BACKLOG"],
    [["schedule", "late", "later"], "late", "TODO"],
    [["show", "a", "b"], "a", "TODO"],
  ] as const)(
    "%j acts on the first task as it always did and names the other",
    async (argv, first, status) => {
      const other = argv[2];
      sandbox = await treeSandbox(TWO);
      const before = await sandbox.read(`.tasks/${other}/task.md`);

      const human = await sandbox.run(...argv);
      expect(human.code).toBe(ExitCode.Success);
      expect(plain(human.stdout)).toContain(first);
      expect(plain(human.stderr)).toBe(
        `! ignored ${other}: ${argv[0]} takes one task; run it once for each task.\n`,
      );
      expect(await sandbox.read(`.tasks/${other}/task.md`)).toBe(before);
      expect(await sandbox.exists(`.tasks/${other}/log.md`)).toBe(false);

      await sandbox.cleanup();
      sandbox = await treeSandbox(TWO);
      const json = await sandbox.run(...argv, "--json");
      expect(json.code).toBe(ExitCode.Success);
      expect(json.stderr).toBe("");
      expect(json.json()).toMatchObject({
        id: first,
        status,
        ignored: [other],
      });
      expect(await sandbox.read(`.tasks/${other}/task.md`)).toBe(before);
    },
  );

  it("names every unused argument, and says what the command takes", async () => {
    sandbox = await treeSandbox(TWO);
    const three = await sandbox.run("show", "a", "b", "late");
    expect(plain(three.stderr)).toContain(
      "ignored b, late: show takes one task",
    );

    const none = await sandbox.run("ready", "a");
    expect(none.code).toBe(ExitCode.Success);
    expect(plain(none.stderr)).toBe("! ignored a: ready takes no arguments.\n");
    expect((await sandbox.run("ready", "a", "--json")).json()).toMatchObject({
      count: 2,
      ignored: ["a"],
    });

    const pair = await sandbox.run("assign", "a", "alice", "bob");
    expect(pair.code).toBe(ExitCode.Success);
    expect(plain(pair.stderr)).toBe(
      "! ignored bob: assign takes <task> <actor>.\n",
    );
    const nested = await sandbox.run("dep", "list", "a", "b", "--json");
    expect(nested.json()).toMatchObject({ id: "a", ignored: ["b"] });
  });

  it("keeps a document that ignored nothing as it was", async () => {
    sandbox = await treeSandbox(TWO);
    for (const argv of [["show", "a"], ["list"], ["actors"]]) {
      const result = await sandbox.run(...argv, "--json");
      expect(result.json<object>(), argv.join(" ")).not.toHaveProperty(
        "ignored",
      );
      expect(result.stderr).toBe("");
    }
    // A variadic argument takes every word: nothing is left over.
    const note = await sandbox.run("note", "a", "three", "more", "words");
    expect(note.stderr).toBe("");
    const dep = await sandbox.run("dep", "add", "a", "b", "late", "--json");
    expect(dep.json<object>()).not.toHaveProperty("ignored");
  });

  it("reports a refusal with its own exit code, and the unused argument beside it", async () => {
    sandbox = await treeSandbox(TWO);
    const human = await sandbox.run("pause", "a", "b", "-m", "x");
    expect(human.code).toBe(ExitCode.Conflict);
    const lines = plain(human.stderr).trimEnd().split("\n");
    expect(lines[0]).toMatch(/^✗ Cannot pause a/);
    expect(lines[1]).toBe(
      "! ignored b: pause takes one task; run it once for each task.",
    );

    const json = await sandbox.run("pause", "a", "b", "-m", "x", "--json");
    expect(json.code).toBe(ExitCode.Conflict);
    const document = JSON.parse(json.stderr) as ErrorJson & {
      ignored?: string[];
    };
    expect(json.stdout).toBe("");
    expect(document.error.details).toMatchObject({
      kind: "illegal-transition",
    });
    expect(document.ignored).toEqual(["b"]);
  });

  it("warns a person whose line carries --json as an argument, not as the option", async () => {
    sandbox = await treeSandbox(TWO);
    const delimited = await sandbox.run("show", "a", "--", "b", "--json");
    expect(delimited.code).toBe(ExitCode.Success);
    expect(plain(delimited.stdout)).toContain("a");
    expect(plain(delimited.stderr)).toBe(
      "! ignored b: show takes one task; run it once for each task.\n",
    );

    const message = await sandbox.run("cancel", "a", "-m", "--json", "b");
    expect(message.code).toBe(ExitCode.Success);
    expect(plain(message.stderr)).toBe(
      "! ignored b: cancel takes one task; run it once for each task.\n",
    );
    expect(await sandbox.read(".tasks/a/log.md")).toContain("--json");
  });

  it("refuses what it refused before, without a word about arguments", async () => {
    sandbox = await treeSandbox(TWO);
    const next = await sandbox.run("claim", "a", "--next", "--json");
    expect(next.code).toBe(ExitCode.Usage);
    expect(JSON.parse(next.stderr)).not.toHaveProperty("ignored");
    const unknown = await sandbox.run("show", "a", "b", "--bogus", "--json");
    expect(unknown.code).toBe(ExitCode.Usage);
    expect(JSON.parse(unknown.stderr)).not.toHaveProperty("ignored");
    // A group without its subcommand: `--json` shaped the answer, so it is
    // not named as ignored.
    for (const group of ["dep", "after", "hooks", "skill", "completion"]) {
      const bare = await sandbox.run(group, "--json");
      expect(bare.code, group).toBe(ExitCode.Usage);
      expect(bare.stdout, group).toBe("");
      expect(JSON.parse(bare.stderr), group).not.toHaveProperty("ignored");
    }
    // What such a group was given beside it still is.
    const extra = await sandbox.run("dep", "--bogus", "--json");
    expect(JSON.parse(extra.stderr)).toMatchObject({ ignored: ["--bogus"] });
  });
});

describe("read commands", () => {
  it("write nothing without a session", async () => {
    sandbox = await treeSandbox({
      tasks: {
        epic: { design: true },
        "epic/a": {
          state: true,
          log: "## 2026-01-02T00:00:00Z tester\nnote: looked at it\n",
        },
        b: { status: "IN_PROGRESS" },
      },
    });
    const before = await filesUnder(sandbox.tasksDir);
    const runs: Array<[string[], number]> = [
      [["show", "a"], ExitCode.Success],
      [["resume", "a", "--json"], ExitCode.Success],
      [["ready"], ExitCode.Success],
      [["mine", "--json"], ExitCode.Success],
      [["actors"], ExitCode.Success],
      [["list"], ExitCode.Success],
      [["list", "--resolved", "--json"], ExitCode.Success],
      [["tree"], ExitCode.Success],
      // `b` is claimed without a session and has no state.md.
      [["session-check"], ExitCode.Conflict],
    ];
    for (const [argv, code] of runs) {
      expect((await sandbox.run(...argv)).code, argv.join(" ")).toBe(code);
    }
    expect(await filesUnder(sandbox.tasksDir)).toEqual(before);
  });
});

/* ------------------------------------------------------------------------ */
/* init                                                                     */
/* ------------------------------------------------------------------------ */

describe("init", () => {
  it("scaffolds config.yml, README.md, .gitignore and .locks/, and prints the actor", async () => {
    sandbox = await makeSandbox();
    const result = await sandbox.run("init", "--no-skill");
    expect(result.code).toBe(ExitCode.Success);

    expect(await sandbox.read(".tasks/config.yml")).toBe(
      configTemplate({ actors: defaultRoster("tester") }),
    );
    expect(await sandbox.read(".tasks/README.md")).toBe(readmeTemplate());
    expect(await sandbox.read(".tasks/.gitignore")).toBe(gitignoreTemplate());
    const locks = await fs.stat(path.join(sandbox.tasksDir, ".locks"));
    expect(locks.isDirectory()).toBe(true);

    const out = plain(result.stdout);
    expect(out).toContain(`Initialized .tasks/ at ${sandbox.tasksDir}`);
    expect(out).toMatch(/^ {2}actor: tester \(/m);
    for (const name of ["config.yml", "README.md", ".gitignore"]) {
      expect(out).toContain(path.join(".tasks", name));
    }
    expect(out).toContain(path.join(".tasks", ".locks") + path.sep);

    // The scaffold is a tree every other command opens.
    expect(ids(await sandbox.run("list", "--json"))).toEqual([]);
  });

  it("prints the principal and the operator under --as", async () => {
    sandbox = await makeSandbox();
    const text = await sandbox.run("init", "--no-skill", "--as", "alice");
    expect(plain(text.stdout)).toMatch(/^ {2}actor: alice via tester \(/m);

    await fs.rm(sandbox.tasksDir, { recursive: true });
    const json = await sandbox.run(
      "init",
      "--no-skill",
      "--as",
      "alice",
      "--json",
    );
    expect(json.json<InitJson>()).toMatchObject({
      actor: "alice",
      via: "tester",
    });
  });

  it("emits its JSON shape and installs the skill", async () => {
    sandbox = await makeSandbox();
    const result = await sandbox.run("init", "--json");
    expect(result.code).toBe(ExitCode.Success);

    const json = result.json<InitJson>();
    expect(Object.keys(json)).toEqual([
      "actor",
      "via",
      "actors",
      "tasksDir",
      "created",
      "skill",
    ]);
    expect(json).toMatchObject({
      actor: "tester",
      via: null,
      tasksDir: sandbox.tasksDir,
    });
    expect(json.created).toEqual(
      ["config.yml", "README.md", ".gitignore", ".locks"].map((name) =>
        path.join(sandbox.tasksDir, name),
      ),
    );
    const skillDir = path.join(sandbox.dir, ".claude", "skills", "tasks");
    expect(json.skill).toMatchObject({ installed: true, dir: skillDir });
    expect(json.skill?.files).toContain(path.join(skillDir, "SKILL.md"));
    expect(await sandbox.exists(".claude/skills/tasks/SKILL.md")).toBe(true);
  });

  it("names the resolved actor and agent in the commented actors example", async () => {
    sandbox = await makeSandbox();
    const result = await sandbox.run(
      "init",
      "--no-skill",
      "--as",
      "alice",
      "--json",
    );
    expect(result.json<InitJson>().actors).toBeNull();
    expect(await sandbox.read(".tasks/config.yml")).toContain(
      "# actors:\n#   alice:\n#   agent: the coding agent\n",
    );
    const listed = await sandbox.run("actors", "--json");
    expect(
      listed
        .json<{ actors: { listed: boolean }[] }>()
        .actors.every((row) => !row.listed),
    ).toBe(true);
  });

  it("writes the roster live with --actors: the resolved actor and agent, or the names given", async () => {
    sandbox = await makeSandbox();
    const result = await sandbox.run(
      "init",
      "--no-skill",
      "--actors",
      "--json",
    );
    expect(result.code).toBe(ExitCode.Success);
    expect(result.json<InitJson>().actors).toEqual(["tester", "agent"]);
    expect(await sandbox.read(".tasks/config.yml")).toContain(
      "\nactors:\n  tester:\n  agent: the coding agent\n",
    );
    const listed = await sandbox.run("actors", "--json");
    expect(
      listed
        .json<{ actors: { actor: string; listed: boolean }[] }>()
        .actors.map((row) => [row.actor, row.listed]),
    ).toEqual([
      ["tester", true],
      ["agent", true],
    ]);
    // The roster is on from the first command.
    expect((await sandbox.run("new", "a", "A", "--assign", "bob")).code).toBe(
      ExitCode.Usage,
    );

    await fs.rm(sandbox.tasksDir, { recursive: true });
    const named = await sandbox.run(
      "init",
      "--no-skill",
      "--actors",
      " alice, agent,,dan ",
      "--json",
    );
    expect(named.json<InitJson>().actors).toEqual(["alice", "agent", "dan"]);
    expect(await sandbox.read(".tasks/config.yml")).toContain(
      "\nactors:\n  alice:\n  agent: the coding agent\n  dan:\n",
    );
  });

  it("refuses a bare --actors when it runs as agent, and quotes a name YAML would retype", async () => {
    sandbox = await makeSandbox();
    const bare = await sandbox.runWith(
      { env: { TASKS_ACTOR: "agent" } },
      "init",
      "--no-skill",
      "--actors",
      "--json",
    );
    expect(bare.code).toBe(ExitCode.Usage);
    expect(await sandbox.exists(".tasks")).toBe(false);

    const named = await sandbox.run(
      "init",
      "--no-skill",
      "--actors",
      "007,agent",
      "--json",
    );
    expect(named.json<InitJson>().actors).toEqual(["007", "agent"]);
    expect(await sandbox.read(".tasks/config.yml")).toContain(
      '\nactors:\n  "007":\n  agent: the coding agent\n',
    );
    const listed = await sandbox.run("actors", "--json");
    expect(
      listed
        .json<{ actors: { actor: string; listed: boolean }[] }>()
        .actors.map((row) => row.actor),
    ).toEqual(["007", "agent", "tester"]);
  });

  it("prints the roster it wrote, or how to switch one on", async () => {
    sandbox = await makeSandbox();
    const on = await sandbox.run("init", "--no-skill", "--actors", "ada,agent");
    expect(plain(on.stdout)).toMatch(
      /^ {2}actors: ada, agent \(listed in config\.yml/m,
    );
    await fs.rm(sandbox.tasksDir, { recursive: true });
    const off = await sandbox.run("init", "--no-skill");
    expect(plain(off.stdout)).toMatch(
      /^ {2}actors: none listed; uncomment actors: in config\.yml/m,
    );
  });

  it("refuses --actors with a bad name, an empty list or an existing config.yml, writing nothing", async () => {
    sandbox = await makeSandbox();
    const bad = await sandbox.run(
      "init",
      "--no-skill",
      "--actors",
      "two words",
      "--json",
    );
    expect(bad.code).toBe(ExitCode.Usage);
    expect(await sandbox.exists(".tasks")).toBe(false);
    const empty = await sandbox.run(
      "init",
      "--no-skill",
      "--actors",
      " , ",
      "--json",
    );
    expect(empty.code).toBe(ExitCode.Usage);
    expect(await sandbox.exists(".tasks")).toBe(false);

    await sandbox.run("init", "--no-skill");
    await fs.rm(path.join(sandbox.tasksDir, "README.md"));
    const existing = await sandbox.run(
      "init",
      "--no-skill",
      "--force",
      "--actors",
      "--json",
    );
    expect(existing.code).toBe(ExitCode.Usage);
    expect(
      (JSON.parse(existing.stderr) as { error: { details: unknown } }).error
        .details,
    ).toMatchObject({ option: "--actors" });
    expect(await sandbox.exists(".tasks/README.md")).toBe(false);
  });

  it("skips the skill with --no-skill", async () => {
    sandbox = await makeSandbox();
    const result = await sandbox.run("init", "--no-skill", "--json");
    expect(result.json<InitJson>().skill).toBeNull();
    expect(await sandbox.exists(".claude")).toBe(false);
  });

  it("refuses an existing tree without --force", async () => {
    sandbox = await makeSandbox();
    expect((await sandbox.run("init", "--no-skill")).code).toBe(
      ExitCode.Success,
    );
    const again = await sandbox.run("init", "--no-skill");
    expect(again.code).toBe(ExitCode.Conflict);
    expect(again.stderr).toContain("--force");
  });

  it("keeps an edited config under --force and writes only what is missing", async () => {
    sandbox = await makeSandbox();
    await sandbox.run("init", "--no-skill");
    await sandbox.write(".tasks/config.yml", "version: 2\nscope: mine\n");
    await fs.rm(path.join(sandbox.tasksDir, "README.md"));

    const result = await sandbox.run("init", "--no-skill", "--force", "--json");
    expect(result.code).toBe(ExitCode.Success);
    expect(result.json<InitJson>().created).toEqual([
      path.join(sandbox.tasksDir, "README.md"),
    ]);
    expect(await sandbox.read(".tasks/config.yml")).toBe(
      "version: 2\nscope: mine\n",
    );
    expect(await sandbox.read(".tasks/README.md")).toBe(readmeTemplate());

    const complete = await sandbox.run("init", "--no-skill", "--force");
    expect(plain(complete.stdout)).toContain("nothing to create");
  });

  it("leaves an installed skill alone", async () => {
    sandbox = await makeSandbox();
    await sandbox.run("init");
    await sandbox.write(".claude/skills/tasks/SKILL.md", "edited\n");

    const result = await sandbox.run("init", "--force", "--json");
    expect(result.json<InitJson>().skill).toMatchObject({
      installed: false,
      files: [],
    });
    expect(await sandbox.read(".claude/skills/tasks/SKILL.md")).toBe(
      "edited\n",
    );
    const text = await sandbox.run("init", "--force");
    expect(plain(text.stdout)).toContain("skill install --force");
  });

  it("scaffolds the directory -C names", async () => {
    sandbox = await makeSandbox();
    await fs.mkdir(path.join(sandbox.dir, "nested"));
    const result = await sandbox.run(
      "-C",
      "nested",
      "init",
      "--no-skill",
      "--json",
    );
    expect(result.json<InitJson>().tasksDir).toBe(
      path.join(sandbox.dir, "nested", ".tasks"),
    );
    expect(await sandbox.exists("nested/.tasks/config.yml")).toBe(true);
    expect(await sandbox.exists(".tasks")).toBe(false);

    const missing = await sandbox.run("-C", "absent", "init", "--no-skill");
    expect(missing.code).toBe(ExitCode.NotFound);
  });

  it("refuses a v1 tree, even with --force, naming tasks migrate", async () => {
    sandbox = await makeSandbox();
    await sandbox.write(".tasks/config.yml", "version: 1\n");
    for (const extra of [[], ["--force"]]) {
      const result = await sandbox.run("init", "--no-skill", ...extra);
      expect(result.code).toBe(ExitCode.Usage);
      expect(result.stderr).toContain("tasks migrate");
    }
    expect(await sandbox.read(".tasks/config.yml")).toBe("version: 1\n");
    expect(await sandbox.exists(".tasks/README.md")).toBe(false);

    // Without config.yml, a phase directory is what makes it a v1 tree.
    await fs.rm(path.join(sandbox.tasksDir, "config.yml"));
    await sandbox.write(".tasks/backend/login.md", "---\nid: login\n---\n");
    const phase = await sandbox.run("init", "--no-skill", "--force");
    expect(phase.code).toBe(ExitCode.Usage);
    expect(await sandbox.exists(".tasks/config.yml")).toBe(false);
  });

  it("completes an unfinished scaffold under --force", async () => {
    sandbox = await makeSandbox();
    await fs.mkdir(sandbox.tasksDir);
    await sandbox.write(".tasks/.gitignore", ".locks/\n");
    expect((await sandbox.run("init", "--no-skill")).code).toBe(
      ExitCode.Conflict,
    );

    const result = await sandbox.run("init", "--no-skill", "--force", "--json");
    expect(result.code).toBe(ExitCode.Success);
    expect(result.json<InitJson>().created).toEqual(
      ["config.yml", "README.md", ".locks"].map((name) =>
        path.join(sandbox.tasksDir, name),
      ),
    );
    expect(await sandbox.read(".tasks/.gitignore")).toBe(".locks/\n");
  });

  it("touches the registry of the new tree when a session is known", async () => {
    sandbox = await makeSandbox();
    const bad = await sandbox.run("init", "--no-skill", "--session", "a b");
    expect(bad.code).toBe(ExitCode.Usage);
    expect(await sandbox.exists(".tasks")).toBe(false);

    const result = await sandbox.session("s1")("init", "--no-skill");
    expect(result.code).toBe(ExitCode.Success);
    expect(await sandbox.exists(".tasks/.locks/sessions/s1")).toBe(true);
  });
});

/* ------------------------------------------------------------------------ */
/* show and resume                                                          */
/* ------------------------------------------------------------------------ */

describe("show", () => {
  it("reads an archived task with --archived, without restoring it", async () => {
    sandbox = await treeSandbox({
      tasks: { a: { depends_on: ["old/t"] } },
      archived: {
        "old/t": {
          status: "DONE",
          state: true,
          log: "## 2026-01-02T00:00:00Z tester\ndone: IN_PROGRESS → DONE\nShipped.\n",
          body: "# Old\n\nGone.\n",
        },
        "old/t/part": { status: "DONE" },
      },
    });
    const result = await sandbox.run("show", "old/t", "--archived", "--json");
    expect(result.code).toBe(0);
    expect(result.json<ShowJson>()).toMatchObject({
      id: "old/t",
      status: "DONE",
      situation: "done",
      archived: true,
      children: { open: 0, resolved: 1 },
      referenced_by: ["a"],
      workspace: ["state.md", "log.md"],
      body: "# Old\n\nGone.",
      last_entry: {
        actor: "tester",
        text: "done: IN_PROGRESS → DONE\nShipped.",
      },
    });
    expect(await sandbox.exists(".tasks/.archive/old/t/task.md")).toBe(true);
    expect(await sandbox.exists(".tasks/old/t/task.md")).toBe(false);

    const human = plain(
      (await sandbox.run("show", "old/t", "--archived")).stdout,
    );
    expect(human).toContain("archived");
    expect(human).toContain("tasks restore old/t");

    // Without the flag the archived path is not found, with the read as the hint.
    const refused = await sandbox.run("show", "old/t", "--json");
    expect(refused.code).toBe(3);
    expect(envelope(refused).error.message).toContain(
      "tasks show --archived old/t",
    );
    // The flag on a live path finds nothing in the archive.
    const live = await sandbox.run("show", "a", "--archived", "--json");
    expect(live.code).toBe(3);
    expect(envelope(live).error.message).toContain("Nothing is archived at a");
  });

  it("emits the task object with derived conditions, body, workspace and referrers", async () => {
    sandbox = await treeSandbox({
      tasks: {
        a: {
          status: "PAUSED",
          priority: "high",
          depends_on: ["b"],
          state: true,
          design: true,
          log: "## 2026-01-02T00:00:00Z tester s:s0\npause: IN_PROGRESS → PAUSED\nHalfway there.\n",
          body: "# Alpha\n\nThe body.\n",
        },
        b: {},
        c: { finishes_after: ["a"] },
      },
    });
    await sandbox.project("backend", "../backend", {
      tasks: { x: { depends_on: ["../repo:a"] } },
    });

    const result = await sandbox.run("show", "a", "--json");
    expect(result.code).toBe(ExitCode.Success);
    expect(result.json<ShowJson>()).toEqual({
      id: "a",
      name: "a",
      parent: null,
      project: null,
      title: "Alpha",
      status: "PAUSED",
      priority: "high",
      depends_on: ["b"],
      finishes_after: [],
      assignee: null,
      claimed_by: null,
      claimed_at: null,
      claimed_session: null,
      created: "2026-01-01T00:00:00Z",
      updated: "2026-01-01T00:00:00Z",
      path: path.join(sandbox.tasksDir, "a"),
      situation: "blocked",
      blocked_by: [{ ref: "b", task: "b", reason: "not-done", status: "TODO" }],
      ready: false,
      effective_priority: "high",
      held_by: null,
      started: true,
      children: { open: 0, resolved: 0 },
      active: false,
      waiting_for: null,
      closable: false,
      liveness: null,
      last_seen: null,
      yours: null,
      last_entry: {
        time: "2026-01-02T00:00:00Z",
        actor: "tester",
        via: null,
        session: "s0",
        text: "pause: IN_PROGRESS → PAUSED\nHalfway there.",
      },
      body: "# Alpha\n\nThe body.",
      workspace: ["state.md", "design.md", "log.md"],
      referenced_by: ["c", "backend:x"],
    });
  });

  it("prints an archived task's references as the command line takes them", async () => {
    sandbox = await treeSandbox({
      tasks: {},
      archived: { old: { status: "CANCELLED", depends_on: ["../backend:x"] } },
    });
    await sandbox.project("backend", "../backend", { tasks: { x: {} } });
    const out = plain((await sandbox.run("show", "old", "--archived")).stdout);
    expect(out).toMatch(/depends on\s+backend:x/);
    expect(out).not.toContain("../backend:x");
  });

  it("says where a paused task stands: its last entry and its state.md", async () => {
    const log = [
      "## 2026-01-01T00:00:00Z tester",
      "new: TODO",
      "",
      "## 2026-01-03T10:00:00Z agent via alice s:s7",
      "handoff tester: IN_PROGRESS → PAUSED",
      "The table is in design.md; pick a rounding rule.",
      "",
    ].join("\n");
    sandbox = await treeSandbox({
      tasks: {
        "ops/round": {
          status: "PAUSED",
          assignee: "tester",
          state: true,
          log,
        },
        "ops/fresh": {},
        "ops/noted": { log: "## 2026-01-02T00:00:00Z tester\n\n" },
      },
    });
    await sandbox.age(".tasks/ops/round/state.md", 3 * 60);

    const lines = plain((await sandbox.run("show", "ops/round")).stdout).split(
      "\n",
    );
    const field = (label: string) =>
      lines.find((line) => line.startsWith(`  ${label} `))?.trim();
    // Who, on whose behalf, when, and the line that names what happened;
    // the entry's further lines are `log`'s and `resume`'s.
    expect(field("last entry")).toMatch(
      /^last entry\s+agent via alice · \d+(mo|y) ago · handoff tester: IN_PROGRESS → PAUSED$/,
    );
    expect(field("state.md")).toMatch(
      /^state\.md\s+written 3h ago · `tasks resume ops\/round` prints it$/,
    );
    expect(lines.join("\n")).not.toContain("pick a rounding rule");
    // After the timestamps, before the path.
    const at = (label: string) =>
      lines.findIndex((line) => line.startsWith(`  ${label} `));
    expect(at("updated")).toBeLessThan(at("last entry"));
    expect(at("last entry")).toBeLessThan(at("state.md"));
    expect(at("state.md")).toBeLessThan(at("path"));

    // No state.md, no such line; no log, no last entry.
    const fresh = plain((await sandbox.run("show", "ops/fresh")).stdout);
    expect(fresh).not.toMatch(/^ {2}state\.md /m);
    expect(fresh).not.toMatch(/^ {2}last entry /m);
    // An entry without text still says who and when.
    expect(plain((await sandbox.run("show", "ops/noted")).stdout)).toMatch(
      /^ {2}last entry\s+tester · \d+(mo|y) ago$/m,
    );
    // The JSON is as it was: the entry whole, nothing about the file's age.
    const json = (
      await sandbox.run("show", "ops/round", "--json")
    ).json<ShowJson>();
    expect(json.last_entry?.text).toBe(
      "handoff tester: IN_PROGRESS → PAUSED\nThe table is in design.md; pick a rounding rule.",
    );
    expect(Object.keys(json)).not.toContain("state_written");
  });

  it("keeps the last entry on one line in a terminal, cutting the text and never who or when", async () => {
    const text =
      "Compared the three retry schedules against the last quarter. ".repeat(6);
    sandbox = await treeSandbox({
      tasks: {
        "ops/long": { log: `## 2026-01-02T00:00:00Z tester\n${text}\n` },
      },
    });
    const narrow = await asTerminal({ stdout: 80 }, () =>
      sandbox.run("show", "ops/long"),
    );
    const line = plain(narrow.stdout)
      .split("\n")
      .find((candidate) => candidate.startsWith("  last entry"))!;
    expect(line.length).toBe(80);
    expect(line).toMatch(
      /^ {2}last entry\s+tester · \d+(mo|y) ago · Compared the three/,
    );
    expect(line.endsWith("…")).toBe(true);
    // Piped, nothing is cut.
    const piped = plain((await sandbox.run("show", "ops/long")).stdout);
    expect(piped).toContain(text.trimEnd());
  });

  it("names an archived task's state.md without the command that reads live tasks", async () => {
    sandbox = await treeSandbox({
      archived: { old: { status: "DONE", state: true } },
    });
    const shown = plain(
      (await sandbox.run("show", "old", "--archived")).stdout,
    );
    expect(shown).toMatch(/^ {2}state\.md\s+written (just now|\d+\w+ ago)$/m);
    expect(shown).not.toContain("tasks resume");
  });

  it("prints the stored status beside the situation", async () => {
    sandbox = await treeSandbox({
      tasks: { a: { status: "PAUSED", state: true, depends_on: ["b"] }, b: {} },
    });
    const out = plain((await sandbox.run("show", "a")).stdout);
    expect(out).toMatch(/status\s+PAUSED/);
    expect(out).toMatch(/situation\s+blocked by b/);
    expect(out).toContain("# a");
  });

  it("prints references as the command line takes them and keeps the JSON as stored", async () => {
    sandbox = await treeSandbox({
      tasks: {
        a: { depends_on: ["../backend:x"], finishes_after: ["../bare:q"] },
        b: {},
      },
    });
    await sandbox.project("backend", "../backend", {
      tasks: { x: { depends_on: ["../repo:b", "y"] }, y: {} },
    });
    // A sibling tree nothing lists: reached by its path, read-only, and named
    // by that path.
    await writeTree(path.join(sandbox.root, "bare", ".tasks"), {
      tasks: { q: {} },
    });

    const shown = plain((await sandbox.run("show", "a")).stdout);
    expect(shown).toMatch(/depends on\s+backend:x/);
    expect(shown).toMatch(/finishes after\s+\.\.\/bare:q/);
    expect(plain((await sandbox.run("resume", "a")).stdout)).toMatch(
      /depends on\s+backend:x/,
    );
    expect(plain((await sandbox.run("dep", "list", "a")).stdout)).toContain(
      "backend:x",
    );
    // A foreign task's references, from here: ours bare, its own by alias.
    const foreign = plain((await sandbox.run("show", "backend:x")).stdout);
    expect(foreign).toMatch(/depends on\s+b, backend:y/);
    expect(
      (await sandbox.run("show", "a", "--json")).json<ShowJson>().depends_on,
    ).toEqual(["../backend:x"]);
  });

  it("resolves a unique suffix and names the candidates of an ambiguous one", async () => {
    sandbox = await treeSandbox({
      tasks: { "epic/part": {}, "a/tests": {}, "b/tests": {} },
    });
    const unique = await sandbox.run("show", "part", "--json");
    expect(unique.json<ShowJson>().id).toBe("epic/part");

    const ambiguous = await sandbox.run("show", "tests", "--json");
    expect(ambiguous.code).toBe(ExitCode.Usage);
    expect(envelope(ambiguous).error.details).toMatchObject({
      argument: "tests",
      candidates: ["a/tests", "b/tests"],
    });
  });

  it("names the tasks whose id contains what was typed, and still exits 3", async () => {
    sandbox = await treeSandbox({
      tasks: {
        "ops/payments/refund-round-rounding": {},
        "ops/ledger/refund-round": {},
        "docs/glossary": {},
      },
    });
    await sandbox.project("api", "../api", {
      tasks: { "search/index-docs": {} },
    });
    // Part of a last name: one task holds it.
    const one = await sandbox.run("show", "rounding", "--json");
    expect(one.code).toBe(ExitCode.NotFound);
    expect(envelope(one).error.details).toEqual({
      argument: "rounding",
      candidates: ["ops/payments/refund-round-rounding"],
    });
    const human = await sandbox.run("show", "rounding");
    expect(human.code).toBe(ExitCode.NotFound);
    expect(plain(human.stderr)).toContain(
      'No task matches "rounding". The id that contains it is ops/payments/refund-round-rounding.',
    );
    // Every command that takes a task answers so, a write included.
    const done = await sandbox.run("done", "gloss", "-m", "x", "--json");
    expect(done.code).toBe(ExitCode.NotFound);
    expect(envelope(done).error.details).toMatchObject({
      candidates: ["docs/glossary"],
    });
    // In a listed project the candidates carry its alias.
    const foreign = await sandbox.run("show", "api:index", "--json");
    expect(envelope(foreign).error.details).toEqual({
      argument: "api:index",
      candidates: ["api:search/index-docs"],
    });
    // Nothing near: the answer it always gave.
    expect(envelope(await sandbox.run("show", "nope", "--json")).error).toEqual(
      {
        code: "NOT_FOUND",
        message: 'No task matches "nope".',
        details: { argument: "nope" },
      },
    );
  });

  it("offers the candidates in a listed project with its alias, in every command", async () => {
    sandbox = await treeSandbox({ tasks: { "group/code": {} } });
    await sandbox.project("peer", "../peer", { tasks: { "group/code": {} } });
    const runs: string[][] = [
      ["show", "peer:cod"],
      ["priority", "peer:cod", "high"],
      ["edit", "peer:cod"],
      ["delete", "peer:cod"],
      ["assign", "peer:cod", "tester"],
      ["defer", "peer:cod"],
      ["note", "peer:cod", "A thought"],
      ["dep", "add", "peer:group/code", "peer:cod"],
    ];
    for (const args of runs) {
      const result = await sandbox.runWith(
        { env: { VISUAL: "true" } },
        ...args,
        "--json",
      );
      const what = args.join(" ");
      expect(result.code, what).toBe(ExitCode.NotFound);
      // Following the candidate addresses the listed project, not the
      // local tree's task of the same id.
      expect(envelope(result).error.details, what).toEqual({
        argument: "peer:cod",
        candidates: ["peer:group/code"],
      });
    }
    // An ambiguous suffix names its candidates the same way.
    await sandbox.project("peer", "../peer", {
      tasks: { "group/code": {}, "other/code": {} },
    });
    const ambiguous = await sandbox.run(
      "priority",
      "peer:code",
      "high",
      "--json",
    );
    expect(ambiguous.code).toBe(ExitCode.Usage);
    expect(envelope(ambiguous).error.details).toEqual({
      argument: "peer:code",
      candidates: ["peer:group/code", "peer:other/code"],
    });
  });

  it("names the argument of a refusal as it was typed, by the alias that was typed, in every command", async () => {
    sandbox = await treeSandbox({ tasks: { local: {} } });
    await sandbox.project("first", "../peer", {
      tasks: { "group/code": {}, apricot: { status: "CANCELLED" } },
    });
    expect((await sandbox.run("archive", "first:apricot")).code).toBe(0);
    // One checkout under two aliases, which `validate` warns of and every
    // command reads: output names it by the first, a refusal by the one typed.
    await sandbox.write(
      ".tasks/config.yml",
      "version: 2\nprojects:\n  first: ../peer\n  second: ../peer\n",
    );
    const near = { argument: "second:cod", candidates: ["second:group/code"] };
    const runs: Array<[string[], Record<string, unknown>, string]> = [
      [["show", "second:cod"], near, 'No task matches "second:cod".'],
      [
        ["priority", "second:cod", "high"],
        near,
        'No task matches "second:cod".',
      ],
      [["delete", "second:cod"], near, 'No task matches "second:cod".'],
      [["edit", "second:cod"], near, 'No task matches "second:cod".'],
      [
        ["state", "second:cod", "--edit"],
        near,
        'No task matches "second:cod".',
      ],
      [
        ["dep", "add", "second:group/code", "second:cod"],
        near,
        'No task matches "second:cod".',
      ],
      [
        ["move", "second:cod", "second:elsewhere"],
        { argument: "second:cod" },
        'No task or group matches "second:cod"',
      ],
      [
        ["restore", "second:apri"],
        { id: "second:apri", archived: true },
        'No archived task "second:apri".',
      ],
      [
        ["purge", "second:apri"],
        { id: "second:apri", archived: true },
        "Nothing is archived at second:apri.",
      ],
      [
        ["show", "second:apri", "--archived"],
        { id: "second:apri", archived: false },
        "Nothing is archived at second:apri.",
      ],
    ];
    for (const [args, details, message] of runs) {
      const result = await sandbox.runWith(
        { env: { VISUAL: "true" } },
        ...args,
        "--json",
      );
      const what = args.join(" ");
      expect(result.code, what).toBe(ExitCode.NotFound);
      expect(envelope(result).error.details, what).toMatchObject(details);
      expect(envelope(result).error.message, what).toContain(message);
    }
    // What succeeds names the project as it always did.
    const shown = await sandbox.run("show", "second:code", "--json");
    expect(shown.json<{ id: string }>().id).toBe("first:group/code");
  });

  it("fails as not found for a missing task and for an archived-only path", async () => {
    sandbox = await treeSandbox({
      tasks: { a: {} },
      archived: { old: { status: "DONE" } },
    });
    expect((await sandbox.run("show", "nope")).code).toBe(ExitCode.NotFound);

    const archived = await sandbox.run("show", "old", "--json");
    expect(archived.code).toBe(ExitCode.NotFound);
    expect(envelope(archived).error.details).toMatchObject({
      id: "old",
      archived: true,
    });
  });

  it("addresses a listed project by alias; a bare suffix stays local", async () => {
    sandbox = await treeSandbox({ tasks: { "kernel/tests": {} } });
    await sandbox.project("backend", "../backend", {
      tasks: { "kernel/tests": { status: "DONE" }, "api/tests": {} },
    });

    const foreign = await sandbox.run("show", "backend:kernel/tests", "--json");
    expect(foreign.json<ShowJson>()).toMatchObject({
      id: "backend:kernel/tests",
      project: "backend",
      status: "DONE",
      situation: "done",
    });
    const local = await sandbox.run("show", "tests", "--json");
    expect(local.json<ShowJson>().id).toBe("kernel/tests");

    const ambiguous = await sandbox.run("show", "backend:tests", "--json");
    expect(ambiguous.code).toBe(ExitCode.Usage);
    expect(envelope(ambiguous).error.details?.candidates).toEqual([
      "backend:api/tests",
      "backend:kernel/tests",
    ]);

    const unknown = await sandbox.run("show", "nowhere:tests");
    expect(unknown.code).toBe(ExitCode.Usage);
  });

  it("names a listed project that is not checked out", async () => {
    sandbox = await treeSandbox({ projects: { gone: "../gone" } });
    const result = await sandbox.run("show", "gone:x", "--json");
    expect(result.code).toBe(ExitCode.NotFound);
    expect(envelope(result).error.details).toMatchObject({
      argument: "gone:x",
      project: "gone",
      reason: "not-checked-out",
    });
  });

  it("refuses a listed v1 tree, naming its migration", async () => {
    sandbox = await treeSandbox({ tasks: { a: {} } });
    const old = await sandbox.project("old", "../old", { tasks: { x: {} } });
    await fs.writeFile(path.join(old, ".tasks", "config.yml"), "version: 1\n");

    const shown = await sandbox.run("show", "old:x", "--json");
    expect(shown.code).toBe(ExitCode.Usage);
    expect(envelope(shown).error.details).toMatchObject({
      argument: "old:x",
      project: "old",
      reason: "unsupported-version",
      version: 1,
      upgrade: "tasks migrate old",
    });
    const listed = await sandbox.run("list");
    expect(listed.code).toBe(ExitCode.Success);
    expect(plain(listed.stdout)).toContain("not shown: old (v1)");
  });

  it("refuses a malformed manifest as a conflict naming the file", async () => {
    sandbox = await treeSandbox({});
    await sandbox.write(".tasks/broken/task.md", "nonsense\n");
    const result = await sandbox.run("show", "broken", "--json");
    expect(result.code).toBe(ExitCode.Conflict);
    expect(envelope(result).error.details).toMatchObject({
      id: "broken",
      kind: "malformed",
    });
  });
});

describe("resume", () => {
  const RESUME_TREE: TreeSpec = {
    tasks: {
      program: { design: true, title: "Program" },
      "program/epic": { plan: true, title: "Epic" },
      "program/epic/task": {
        status: "IN_PROGRESS",
        claimed_session: "s1",
        state: "## Done\n\nThe schema.\n\n## Next\n\nThe migration.\n",
        log: "## 2026-01-03T00:00:00Z tester s:s1\nclaim: TODO → IN_PROGRESS\nPicked up.\n",
        body: "# Task\n\nDo it.\n",
      },
      "program/epic/task/one": { status: "DONE" },
      "program/epic/task/two": {},
    },
  };

  it("emits the ancestors root first, the children, the workspace and state.md in full", async () => {
    sandbox = await treeSandbox(RESUME_TREE);
    const result = await sandbox.session("s1")("resume", "task", "--json");
    expect(result.code).toBe(ExitCode.Success);

    const json = result.json<ResumeJson>();
    expect(json).toMatchObject({
      id: "program/epic/task",
      parent: "program/epic",
      status: "IN_PROGRESS",
      situation: "working",
      liveness: "live",
      children: { open: 1, resolved: 1 },
      workspace: ["state.md", "log.md"],
      state: "## Done\n\nThe schema.\n\n## Next\n\nThe migration.\n",
      referenced_by: [],
      body: "# Task\n\nDo it.",
      last_entry: {
        time: "2026-01-03T00:00:00Z",
        actor: "tester",
        via: null,
        session: "s1",
        text: "claim: TODO → IN_PROGRESS\nPicked up.",
      },
    });
    expect(json.ancestors).toEqual([
      {
        id: "program",
        title: "Program",
        status: "TODO",
        workspace: ["design.md"],
      },
      {
        id: "program/epic",
        title: "Epic",
        status: "TODO",
        workspace: ["plan.md"],
      },
    ]);
    expect(
      json.child_tasks.map((child) => [child.id, child.situation]),
    ).toEqual([
      ["program/epic/task/one", "done"],
      ["program/epic/task/two", "held"],
    ]);
    expect(json.child_tasks[1]).toMatchObject({
      held_by: "program/epic/task",
      ready: false,
    });
  });

  it("prints the reading order for a person", async () => {
    sandbox = await treeSandbox(RESUME_TREE);
    const out = plain(
      (await sandbox.run("resume", "program/epic/task")).stdout,
    );
    const order = [
      "Do it.",
      "Ancestors",
      "program/epic ",
      "Children",
      "program/epic/task/two",
      "Workspace",
      "The migration.",
      "Last entry",
      "Picked up.",
    ].map((fragment) => out.indexOf(fragment));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("says when there is no resume point yet", async () => {
    sandbox = await treeSandbox({ tasks: { a: {} } });
    const json = await sandbox.run("resume", "a", "--json");
    expect(json.json<ResumeJson>()).toMatchObject({
      state: null,
      ancestors: [],
      child_tasks: [],
      workspace: [],
      docs: [],
      last_entry: null,
    });
    expect(plain((await sandbox.run("resume", "a")).stdout)).toContain(
      "No state.md yet",
    );
  });

  it("names where the documentation lives, with whether each location exists here", async () => {
    sandbox = await treeSandbox({
      docs: {
        engineering: "docs/engineering",
        readme: "README.md",
        api: "../api-docs",
      },
      tasks: { a: {} },
    });
    await sandbox.write("docs/engineering/index.md", "# Engineering\n");
    await sandbox.write("README.md", "# Project\n");

    const json = (
      await sandbox.run("resume", "a", "--json")
    ).json<ResumeJson>();
    expect(json.docs).toEqual([
      { name: "engineering", path: "docs/engineering", present: true },
      { name: "readme", path: "README.md", present: true },
      { name: "api", path: "../api-docs", present: false },
    ]);

    const out = plain((await sandbox.run("resume", "a")).stdout);
    expect(out).toMatch(
      /Docs\n {2}engineering {2}docs\/engineering\n {2}readme\s+README\.md\n {2}api\s+\.\.\/api-docs\s+absent here/,
    );
  });

  it("qualifies the ancestors of a task in a listed project, and reports that tree's docs", async () => {
    sandbox = await treeSandbox({ docs: { local: "docs" } });
    await sandbox.project("backend", "../backend", {
      docs: { api: "docs/api" },
      tasks: { epic: {}, "epic/part": {} },
    });
    const result = await sandbox.run("resume", "backend:part", "--json");
    const json = result.json<ResumeJson>();
    expect(json.id).toBe("backend:epic/part");
    expect(json.ancestors.map((ancestor) => ancestor.id)).toEqual([
      "backend:epic",
    ]);
    // The locations of the tree that holds the task, from its own root.
    expect(json.docs).toEqual([
      { name: "api", path: "docs/api", present: false },
    ]);
  });
});

/* ------------------------------------------------------------------------ */
/* ready                                                                    */
/* ------------------------------------------------------------------------ */

describe("ready", () => {
  it("orders by effective priority, then paused before todo, then oldest", async () => {
    sandbox = await treeSandbox({
      tasks: {
        hot: { priority: "urgent" },
        "hot/part": { created: "2026-02-01T00:00:00Z" },
        "late-high": { priority: "high", created: "2026-01-09T00:00:00Z" },
        "paused-new": {
          status: "PAUSED",
          state: true,
          created: "2026-01-05T00:00:00Z",
        },
        "todo-old": { created: "2026-01-02T00:00:00Z" },
        "todo-new": { created: "2026-01-04T00:00:00Z" },
        "low-old": { priority: "low", created: "2025-12-01T00:00:00Z" },
      },
    });
    const json = collection(await sandbox.run("ready", "--json"));
    expect(json.tasks.map((task) => task.id)).toEqual([
      "hot/part",
      "late-high",
      "paused-new",
      "todo-old",
      "todo-new",
      "low-old",
    ]);
    expect(json.tasks.every((task) => task.ready)).toBe(true);
    expect(json.tasks[0]?.effective_priority).toBe("urgent");
  });

  it("keeps with --priority the ready tasks at that effective level or above", async () => {
    sandbox = await treeSandbox({
      tasks: {
        hot: { priority: "urgent" },
        "hot/part": {},
        imp: { priority: "high" },
        plain: {},
        stuck: { priority: "urgent", depends_on: ["plain"] },
      },
    });
    expect(
      ids(await sandbox.run("ready", "--priority", "high", "--json")),
    ).toEqual(["hot/part", "imp"]);
    const urgent = collection(
      await sandbox.run("ready", "--priority", "urgent", "--json"),
    );
    expect(urgent.count).toBe(1);
    expect(urgent.tasks[0]?.id).toBe("hot/part");
  });

  it("offers only free, unblocked tasks outside held and unscheduled subtrees", async () => {
    sandbox = await treeSandbox({
      tasks: {
        epic: {},
        "epic/part": {},
        // A broken invariant: the BACKLOG ancestor still keeps it out.
        later: { status: "BACKLOG" },
        "later/part": {},
        claimed: { status: "IN_PROGRESS" },
        "claimed/part": {},
        owned: { assignee: "alice" },
        "owned/part": {},
        blocked: { depends_on: ["epic/part"] },
        theirs: { assignee: "alice" },
        yours: { assignee: "tester" },
        finished: { status: "DONE" },
      },
    });
    expect(ids(await sandbox.run("ready", "--json"))).toEqual([
      "epic/part",
      "yours",
    ]);
    expect(ids(await sandbox.run("ready", "--as", "alice", "--json"))).toEqual([
      "epic/part",
      "theirs",
    ]);
  });

  it("applies the configured scope; --scope replaces it and --all lifts it", async () => {
    sandbox = await treeSandbox({
      scope: "epic",
      tasks: { epic: {}, "epic/a": {}, "epic/b": {}, other: {} },
    });
    const scoped = collection(await sandbox.run("ready", "--json"));
    expect(scoped.scope).toBe("epic");
    expect(scoped.tasks.map((task) => task.id)).toEqual(["epic/a", "epic/b"]);

    const all = collection(await sandbox.run("ready", "--all", "--json"));
    expect(all.scope).toBeNull();
    expect(all.tasks.map((task) => task.id)).toEqual([
      "epic/a",
      "epic/b",
      "other",
    ]);

    const other = collection(
      await sandbox.run("ready", "--scope", "other", "--json"),
    );
    expect(other.scope).toBe("other");
    expect(other.tasks.map((task) => task.id)).toEqual(["other"]);
  });

  it("refuses --scope with --all, a scope that is no path, and one that names nothing", async () => {
    sandbox = await treeSandbox({ tasks: { epic: {} }, groups: ["area"] });
    expect((await sandbox.run("ready", "--scope", "epic", "--all")).code).toBe(
      ExitCode.Usage,
    );
    expect((await sandbox.run("ready", "--scope", "Not A Path")).code).toBe(
      ExitCode.Usage,
    );
    const nothing = await sandbox.run("ready", "--scope", "nope", "--json");
    expect(nothing.code).toBe(ExitCode.NotFound);
    expect(envelope(nothing).error.details).toEqual({ scope: "nope" });
    // A group is a scope like a task.
    expect(
      ids(await sandbox.run("ready", "--scope", "area", "--json")),
    ).toEqual([]);
  });

  it("warns about a configured scope that names nothing and still applies it", async () => {
    sandbox = await treeSandbox({ scope: "gone", tasks: { a: {} } });
    const result = await sandbox.run("ready", "--json");
    expect(collection(result)).toMatchObject({ scope: "gone", count: 0 });
    // The warning is for a person: under --json stderr is the envelope's.
    expect(result.stderr).toBe("");
    expect((await sandbox.run("ready")).stderr).toContain('scope "gone"');
  });

  it("spans the listed projects without a scope, qualifies their ids and interleaves them by the ready order", async () => {
    sandbox = await treeSandbox({
      scope: "epic",
      tasks: {
        a: { created: "2026-01-02T00:00:00Z" },
        epic: {},
        "epic/x": {},
      },
    });
    const backend = await sandbox.project("backend", "../backend", {
      // A listed tree's own scope never applies from here.
      scope: "elsewhere",
      tasks: {
        k: { created: "2025-12-31T00:00:00Z" },
        z: { priority: "high" },
      },
    });

    // The configured scope is in force: the local tree alone.
    const json = collection(await sandbox.run("ready", "--json"));
    expect(json.scope).toBe("epic");
    expect(json.projects).toEqual([]);
    expect(json.tasks.map((task) => task.id)).toEqual(["epic/x"]);

    // --all lifts it, and the projects are spanned, interleaved by ready order.
    const all = collection(await sandbox.run("ready", "--all", "--json"));
    expect(all.scope).toBeNull();
    expect(all.projects).toEqual(["backend"]);
    expect(all.tasks.map((task) => task.id)).toEqual([
      "backend:z",
      "backend:k",
      "epic/x",
      "a",
    ]);
    expect(all.tasks[0]).toMatchObject({
      project: "backend",
      path: path.join(backend, ".tasks", "z"),
    });

    const local = collection(
      await sandbox.run("ready", "--all", "--local", "--json"),
    );
    expect(local.projects).toEqual([]);
    expect(local.tasks.map((task) => task.id)).toEqual(["epic/x", "a"]);

    // A scope given on the command line keeps to the local tree too.
    const scoped = collection(
      await sandbox.run("ready", "--scope", "epic", "--json"),
    );
    expect(scoped.projects).toEqual([]);
    expect(scoped.tasks.map((task) => task.id)).toEqual(["epic/x"]);
  });

  it("prints situations, qualified ids and a footer", async () => {
    sandbox = await treeSandbox({ scope: "epic", tasks: { "epic/x": {} } });
    await sandbox.project("backend", "../backend", { tasks: { k: {} } });
    const out = plain((await sandbox.run("ready", "--all")).stdout);
    expect(out).toMatch(/epic\/x\s+ready/);
    expect(out).toMatch(/backend:k\s+ready/);
    expect(out).toContain("2 tasks · 1 from projects backend");
    expect(out).not.toMatch(STATUS_WORD);
    const scoped = plain((await sandbox.run("ready")).stdout);
    expect(scoped).not.toContain("backend:k");
    expect(scoped).toContain("1 task · scope epic");

    await sandbox.cleanup();
    sandbox = await treeSandbox({ tasks: { a: { status: "BACKLOG" } } });
    const empty = plain((await sandbox.run("ready")).stdout);
    expect(empty).toContain("Nothing is ready for you to take.");
    expect(empty).toContain("0 tasks");
  });
});

/* ------------------------------------------------------------------------ */
/* mine                                                                     */
/* ------------------------------------------------------------------------ */

describe("mine", () => {
  const MINE_TREE: TreeSpec = {
    tasks: {
      "this-session": {
        status: "IN_PROGRESS",
        claimed_session: "s1",
        state: true,
        log: "## 2026-01-03T00:00:00Z tester s:s1\nclaim: TODO → IN_PROGRESS\nStarted on the schema.\n",
      },
      "other-session": {
        status: "IN_PROGRESS",
        claimed_session: "s0",
        created: "2025-12-01T00:00:00Z",
      },
      inbox: {
        assignee: "tester",
        created: "2025-11-01T00:00:00Z",
        log: "## 2026-01-02T00:00:00Z alice\nassign tester\nPlease deploy after the review.\n",
      },
      waiting: { status: "PAUSED", assignee: "tester", state: true },
      theirs: { status: "IN_PROGRESS", claimed_by: "alice" },
      "assigned-done": { status: "DONE", assignee: "tester" },
      free: {},
    },
  };

  it("lists the open tasks the actor claimed or is assigned, this session's claims first", async () => {
    sandbox = await treeSandbox(MINE_TREE);
    const json = collection(await sandbox.session("s1")("mine", "--json"));
    expect(json.scope).toBeNull();
    expect(json.tasks.map((task) => task.id)).toEqual([
      "this-session",
      "other-session",
      "waiting",
      "inbox",
    ]);
    expect(json.tasks[0]).toMatchObject({ liveness: "live" });
    expect(json.tasks.map((task) => task.yours)).toEqual([
      "this-session",
      "elsewhere",
      "inbox",
      "inbox",
    ]);
    expect(json.tasks[3]?.last_entry).toEqual({
      time: "2026-01-02T00:00:00Z",
      actor: "alice",
      via: null,
      session: null,
      text: "assign tester\nPlease deploy after the review.",
    });

    // Without a session, both claims are equally someone else's run.
    const sessionless = collection(await sandbox.run("mine", "--json"));
    expect(sessionless.tasks.map((task) => task.id)).toEqual([
      "other-session",
      "this-session",
      "waiting",
      "inbox",
    ]);
    expect(sessionless.tasks.map((task) => task.yours)).toEqual([
      "elsewhere",
      "elsewhere",
      "inbox",
      "inbox",
    ]);
  });

  it("keeps an open task whose stale claim names the actor, as elsewhere", async () => {
    sandbox = await treeSandbox({
      tasks: {
        stale: { status: "TODO", claimed_by: "tester" },
        theirs: { status: "TODO", claimed_by: "alice" },
      },
    });
    const json = collection(await sandbox.session("s1")("mine", "--json"));
    expect(json.tasks.map((task) => [task.id, task.yours])).toEqual([
      ["stale", "elsewhere"],
    ]);
    const shown = await sandbox.run("show", "stale", "--json");
    expect(shown.json<ShowJson>().yours).toBe("elsewhere");
  });

  it("carries yours on every reporting command, so ready names the inbox", async () => {
    sandbox = await treeSandbox(MINE_TREE);
    const ready = collection(await sandbox.session("s1")("ready", "--json"));
    expect(
      Object.fromEntries(ready.tasks.map((task) => [task.id, task.yours])),
    ).toEqual({ waiting: "inbox", inbox: "inbox", free: null });
    const shown = await sandbox.session("s1")("show", "this-session", "--json");
    expect(shown.json<ShowJson>().yours).toBe("this-session");
    // A write answers with the task as the writer now sees it.
    const claimed = await sandbox.session("s1")("claim", "free", "--json");
    expect(claimed.code).toBe(ExitCode.Success);
    expect(claimed.json<ShowJson>().yours).toBe("this-session");
  });

  it("is a plain table for a person: one line per task, no log text", async () => {
    sandbox = await treeSandbox(MINE_TREE);
    const out = plain((await sandbox.session("s1")("mine")).stdout);
    const lines = out.trimEnd().split("\n");
    // The heading, the four rows, a blank line and the footer.
    expect(lines).toHaveLength(7);
    expect(lines[0]).toMatch(/^ID\s+SITUATION\s+UPDATED\s+LABELS\s+TITLE$/);
    expect(lines[1]).toMatch(/^this-session\s+working by tester\s+\S+\s+live/);
    expect(lines[6]).toBe("4 tasks");
    // What the entries say is for `show`, `log` and the JSON.
    for (const text of [
      "claim: TODO",
      "Started on the schema.",
      "assign tester",
      "Please deploy after the review.",
    ]) {
      expect(out).not.toContain(text);
    }
  });

  it("stays one line per task whatever the entries hold, at any width", async () => {
    const long = "Сверил три варианта округления и свёл их в таблицу. "
      .repeat(8)
      .trimEnd();
    expect(long.length).toBeGreaterThan(400);
    const log = (text: string) =>
      `## 2026-01-02T00:00:00Z agent s:s9\n${text}\n`;
    sandbox = await treeSandbox({
      tasks: {
        "ops/payments/refund-round-rounding": {
          status: "PAUSED",
          state: true,
          assignee: "tester",
          log: log(`handoff tester: IN_PROGRESS → PAUSED\n${long}`),
        },
        "ops/payments/chargeback-evidence-upload": {
          assignee: "tester",
          log: log(`assign: tester\n${long}\n\n${long}`),
        },
      },
    });
    for (const width of [80, 100, 120, 160]) {
      const mine = await asTerminal({ stdout: width }, () =>
        sandbox.run("mine"),
      );
      const lines = plain(mine.stdout).trimEnd().split("\n");
      // The heading and one line per task; the footer follows a blank line.
      expect(lines.slice(0, lines.indexOf("")), String(width)).toHaveLength(3);
      expect(mine.stdout, String(width)).not.toContain("Сверил");
    }
    // The JSON carries each entry whole, as it always did.
    const json = collection(await sandbox.run("mine", "--json"));
    expect(json.tasks.map((task) => task.last_entry?.text)).toEqual([
      `handoff tester: IN_PROGRESS → PAUSED\n${long}`,
      `assign: tester\n${long}\n\n${long}`,
    ]);
    expect(json.tasks[0]?.last_entry).toMatchObject({
      time: "2026-01-02T00:00:00Z",
      actor: "agent",
      session: "s9",
    });
  });

  it("follows --as, ignores the configured scope and spans the listed projects", async () => {
    sandbox = await treeSandbox({
      scope: "elsewhere",
      groups: ["elsewhere"],
      tasks: { a: { assignee: "alice" }, b: { assignee: "tester" } },
    });
    await sandbox.project("backend", "../backend", {
      tasks: { x: { status: "IN_PROGRESS", claimed_by: "alice" } },
    });
    const json = collection(
      await sandbox.run("mine", "--as", "alice", "--json"),
    );
    expect(json.tasks.map((task) => task.id)).toEqual(["backend:x", "a"]);
    expect(json.projects).toEqual(["backend"]);

    const local = await sandbox.run(
      "mine",
      "--as",
      "alice",
      "--local",
      "--json",
    );
    expect(ids(local)).toEqual(["a"]);
  });

  it("says so when nothing is yours", async () => {
    sandbox = await treeSandbox({ tasks: { a: {} } });
    expect(ids(await sandbox.run("mine", "--json"))).toEqual([]);
    expect(plain((await sandbox.run("mine")).stdout)).toContain(
      "Nothing claimed by or assigned to you.",
    );
  });
});

/* ------------------------------------------------------------------------ */
/* list and tree                                                            */
/* ------------------------------------------------------------------------ */

describe("list", () => {
  it("offers a flag for every situation, --resolved and --active", () => {
    expect(LIST_FILTERS.map(([name]) => name).sort()).toEqual(
      [...SITUATIONS, "resolved", "active"].sort(),
    );
  });

  it("selects with --active every task with a claimed task beneath it, resolved too", async () => {
    sandbox = await treeSandbox({
      tasks: {
        epic: {},
        "epic/mid": {},
        "epic/mid/w": { status: "IN_PROGRESS" },
        quiet: {},
        "quiet/t": {},
        // A resolved parent over a claimed task breaks an invariant; the flag shows it.
        gone: { status: "DONE" },
        "gone/w": { status: "IN_PROGRESS" },
      },
    });
    expect(ids(await sandbox.run("list", "--active", "--json"))).toEqual([
      "epic",
      "epic/mid",
      "gone",
    ]);
    expect(
      ids(await sandbox.run("list", "--active", "--top", "--json")),
    ).toEqual(["epic", "gone"]);
    // The flags combine with OR: the epics with work going on, at any level.
    expect(
      ids(
        await sandbox.run("list", "--active", "--working", "--top", "--json"),
      ),
    ).toEqual(["epic", "gone"]);
  });

  it("shows the open tasks by default, in tree order", async () => {
    sandbox = await treeSandbox(SITUATION_TREE);
    const json = collection(await sandbox.run("list", "--json"));
    expect(json).toMatchObject({ scope: null, projects: [], malformed: [] });
    expect(json.tasks.map((task) => task.id)).toEqual(OPEN_ROWS);
    expect(json.count).toBe(OPEN_ROWS.length);
  });

  it("filters by each situation", async () => {
    sandbox = await treeSandbox(SITUATION_TREE);
    for (const [name, expected] of Object.entries(SITUATION_ROWS)) {
      const result = await sandbox.run("list", `--${name}`, "--json");
      expect(ids(result), `--${name}`).toEqual(expected);
    }
  });

  it("combines situation flags with OR, resolved tasks included when asked for", async () => {
    sandbox = await treeSandbox(SITUATION_TREE);
    expect(
      ids(await sandbox.run("list", "--ready", "--blocked", "--json")),
    ).toEqual(["bl", "op/y", "r1"]);
    expect(
      ids(await sandbox.run("list", "--done", "--waiting", "--json")),
    ).toEqual(["cl/x", "d1", "wt"]);
    expect(
      ids(await sandbox.run("list", "--cancelled", "--resolved", "--json")),
    ).toEqual(["c1", "cl/x", "d1"]);
  });

  it("shows a level an ancestor gives as the level itself, with no mark and no note", async () => {
    sandbox = await treeSandbox({
      tasks: {
        hot: { priority: "urgent" },
        "hot/part": {},
        imp: { priority: "high" },
        plain: {},
      },
    });
    for (const argv of [["list"], ["tree"], ["ready"]]) {
      const text = plain((await sandbox.run(...argv)).stdout);
      const what = argv[0]!;
      const row = (name: string) =>
        text.split("\n").find((line) => line.trim().startsWith(`${name} `));
      expect(row("hot/part") ?? row("part"), what).toMatch(/ urgent /);
      // `ready` leaves out the epic, whose work is its part's.
      if (what !== "ready") expect(row("hot"), what).toMatch(/ urgent /);
      expect(row("imp"), what).toMatch(/ high /);
      expect(text, what).not.toContain("(inherited)");
      expect(text, what).not.toContain("*");
    }

    // The card gives both levels, index.md keeps the word, the JSON its fields.
    expect(plain((await sandbox.run("show", "hot/part")).stdout)).toMatch(
      /^ {2}priority +normal \(effective urgent\)$/m,
    );
    expect((await sandbox.run("reindex")).code).toBe(ExitCode.Success);
    expect(
      await fs.readFile(path.join(sandbox.tasksDir, "index.md"), "utf8"),
    ).toContain("part · ready · urgent (inherited)");
    const part = collection(await sandbox.run("list", "--json")).tasks.find(
      (task) => task.id === "hot/part",
    )!;
    expect([part.priority, part.effective_priority]).toEqual([
      "normal",
      "urgent",
    ]);
  });

  it("keeps with --priority the tasks at that effective level or above, narrowing the situation filters", async () => {
    sandbox = await treeSandbox({
      tasks: {
        hot: { priority: "urgent" },
        "hot/part": {},
        imp: { priority: "high" },
        plain: {},
        slow: { priority: "low" },
        stuck: { priority: "high", depends_on: ["plain"] },
      },
    });
    // The inherited level counts: hot/part is urgent through its parent.
    expect(
      ids(await sandbox.run("list", "--priority", "high", "--json")),
    ).toEqual(["hot", "hot/part", "imp", "stuck"]);
    expect(
      ids(await sandbox.run("list", "--priority", "low", "--json")),
    ).toEqual(["hot", "hot/part", "imp", "plain", "slow", "stuck"]);
    // With situation filters the level is a second condition, not an OR term.
    expect(
      ids(
        await sandbox.run("list", "--blocked", "--priority", "high", "--json"),
      ),
    ).toEqual(["stuck"]);
    expect(
      ids(
        await sandbox.run(
          "list",
          "--blocked",
          "--ready",
          "--priority",
          "urgent",
          "--json",
        ),
      ),
    ).toEqual(["hot/part"]);
  });

  it("refuses a --priority outside the four levels", async () => {
    sandbox = await treeSandbox({ tasks: { t: {} } });
    const result = await sandbox.run("list", "--priority", "medium", "--json");
    expect(result.code).toBe(ExitCode.Usage);
    expect(envelope(result).error).toMatchObject({
      message:
        'Invalid --priority "medium": expected one of urgent, high, normal, low.',
      details: {
        priority: "medium",
        allowed: ["urgent", "high", "normal", "low"],
      },
    });
  });

  it("applies the configured scope, which --all lifts", async () => {
    sandbox = await treeSandbox({ ...SITUATION_TREE, scope: "op" });
    const scoped = collection(await sandbox.run("list", "--json"));
    expect(scoped.scope).toBe("op");
    expect(scoped.tasks.map((task) => task.id)).toEqual(["op", "op/y"]);
    expect(ids(await sandbox.run("list", "--all", "--json"))).toEqual(
      OPEN_ROWS,
    );
    expect(
      ids(await sandbox.run("list", "--scope", "cl", "--done", "--json")),
    ).toEqual(["cl/x"]);
  });

  it("lists malformed manifests in the collection and in the footer, within the scope", async () => {
    sandbox = await treeSandbox({ tasks: { a: {}, epic: {}, "epic/b": {} } });
    await sandbox.write(".tasks/broken/task.md", "nonsense\n");
    await sandbox.write(".tasks/epic/bad/task.md", "---\nstatus: NOPE\n---\n");

    const json = collection(await sandbox.run("list", "--json"));
    expect(json.malformed.map((entry) => entry.path)).toEqual([
      path.join(sandbox.tasksDir, "broken", "task.md"),
      path.join(sandbox.tasksDir, "epic", "bad", "task.md"),
    ]);
    expect(json.malformed[0]?.message).toEqual(expect.any(String));
    expect(json.tasks.map((task) => task.id)).toEqual(["a", "epic", "epic/b"]);

    const scoped = collection(
      await sandbox.run("list", "--scope", "epic", "--json"),
    );
    expect(scoped.malformed.map((entry) => entry.path)).toEqual([
      path.join(sandbox.tasksDir, "epic", "bad", "task.md"),
    ]);

    const out = plain((await sandbox.run("list")).stdout);
    expect(out).toContain(
      `malformed ${path.join(sandbox.tasksDir, "broken", "task.md")}`,
    );
  });

  it("spans the listed projects without a scope; a scope keeps to the local tree", async () => {
    sandbox = await treeSandbox({ scope: "epic", tasks: { a: {}, epic: {} } });
    await sandbox.project("backend", "../backend", {
      tasks: { k: {}, "k/sub": { status: "DONE" } },
    });
    const scoped = collection(await sandbox.run("list", "--json"));
    expect(scoped.projects).toEqual([]);
    expect(scoped.tasks.map((task) => task.id)).toEqual(["epic"]);

    const json = collection(await sandbox.run("list", "--all", "--json"));
    expect(json.projects).toEqual(["backend"]);
    expect(json.tasks.map((task) => task.id)).toEqual([
      "a",
      "epic",
      "backend:k",
    ]);
    expect(ids(await sandbox.run("list", "--all", "--done", "--json"))).toEqual(
      ["backend:k/sub"],
    );
    expect(
      ids(await sandbox.run("list", "--all", "--local", "--json")),
    ).toEqual(["a", "epic"]);
  });

  it("notes a listed project it could not show", async () => {
    sandbox = await treeSandbox({
      tasks: { a: {} },
      projects: { gone: "../gone" },
    });
    expect(collection(await sandbox.run("list", "--json")).projects).toEqual(
      [],
    );
    expect(collection(await sandbox.run("list", "--json")).unavailable).toEqual(
      [{ alias: "gone", reason: "not-checked-out" }],
    );
    expect(
      collection(await sandbox.run("list", "--local", "--json")).unavailable,
    ).toEqual([]);
    const out = plain((await sandbox.run("list")).stdout);
    expect(out).toContain("1 task · not shown: gone (not checked out)");
    expect(plain((await sandbox.run("list", "--local")).stdout)).not.toContain(
      "not shown",
    );
  });
});

describe("depth", () => {
  it("tells from the top what waits or is blocked beneath an epic", async () => {
    sandbox = await treeSandbox({
      tasks: {
        epic: {},
        "epic/leaf": { status: "PAUSED", assignee: "bob", state: true },
        "epic/deep/blocked": { depends_on: ["elsewhere"] },
        elsewhere: {},
      },
    });
    const out = plain((await sandbox.run("tree", "--top")).stdout);
    expect(out).toMatch(/epic\s+open 0\/2\s+\S+\s+1 waiting · 1 blocked/);
    expect(out).not.toContain("epic/leaf");
  });

  it("limits list to a depth, --top being --depth 1, counted from the scope", async () => {
    sandbox = await treeSandbox({
      tasks: {
        epic: {},
        "epic/a": {},
        "epic/a/deep": {},
        solo: {},
        "area/t": {},
        "area/t/sub": {},
        "bad/under": {},
      },
    });
    // A malformed manifest anchors parenthood: the task beneath it is deeper.
    await sandbox.write(".tasks/bad/task.md", "nonsense\n");
    await sandbox.project("backend", "../backend", {
      tasks: { k: {}, "k/sub": {}, "k/sub/leaf": {} },
    });

    expect(ids(await sandbox.run("list", "--top", "--json"))).toEqual([
      "area/t",
      "epic",
      "solo",
      "backend:k",
    ]);
    expect(ids(await sandbox.run("list", "--depth", "2", "--json"))).toEqual([
      "area/t",
      "area/t/sub",
      "bad/under",
      "epic",
      "epic/a",
      "solo",
      "backend:k",
      "backend:k/sub",
    ]);
    // The depth counts from the scope, which keeps to the local tree.
    expect(
      ids(await sandbox.run("list", "--scope", "epic", "--top", "--json")),
    ).toEqual(["epic"]);
    expect(
      ids(
        await sandbox.run(
          "list",
          "--scope",
          "epic",
          "--depth",
          "2",
          "--local",
          "--json",
        ),
      ),
    ).toEqual(["epic", "epic/a"]);
    // A group is no task: beneath it the depth starts at its tasks.
    expect(
      ids(
        await sandbox.run(
          "list",
          "--scope",
          "area",
          "--top",
          "--local",
          "--json",
        ),
      ),
    ).toEqual(["area/t"]);
    // Situation filters apply within the depth.
    expect(
      ids(await sandbox.run("list", "--top", "--ready", "--json")),
    ).toEqual(["solo"]);

    const out = plain(
      (await sandbox.run("list", "--scope", "epic", "--depth", "2")).stdout,
    );
    expect(out).toContain("2 tasks · scope epic · depth 2");
    expect(out).not.toContain("projects");
    const spanned = plain((await sandbox.run("list", "--top")).stdout);
    expect(spanned).toContain("4 tasks · depth 1 · 1 from projects backend");
  });

  it("refuses --depth below one or not a number, and --top with --depth", async () => {
    sandbox = await treeSandbox({ tasks: { a: {} } });
    for (const argv of [
      ["list", "--depth", "0"],
      ["list", "--depth", "two"],
      ["tree", "--depth", "1.5"],
      ["tree", "--top", "--depth", "2"],
      ["list", "--top", "--depth", "1"],
    ]) {
      const result = await sandbox.run(...argv, "--json");
      expect(result.code, argv.join(" ")).toBe(ExitCode.Usage);
      expect(envelope(result).error.details, argv.join(" ")).toEqual({
        depth: argv[argv.indexOf("--depth") + 1],
      });
    }
  });
});

describe("tree", () => {
  const NESTED: TreeSpec = {
    tasks: {
      epic: { finishes_after: ["solo"] },
      "epic/a": {},
      "epic/a/deep": {},
      "epic/b": { status: "DONE" },
      solo: {},
    },
  };

  it("nests open tasks by containment, with resolved ones under --resolved", async () => {
    sandbox = await treeSandbox(NESTED);
    const lines = plain((await sandbox.run("tree")).stdout).split("\n");
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^epic\s+open 1\/2/),
        expect.stringMatching(/^ {2}↳ after solo/),
        expect.stringMatching(/^ {2}a\s+open 0\/1/),
        expect.stringMatching(/^ {4}deep\s+ready/),
        expect.stringMatching(/^solo\s+ready/),
      ]),
    );
    expect(lines.some((line) => /^ {2}b\b/.test(line))).toBe(false);

    const resolved = plain((await sandbox.run("tree", "--resolved")).stdout);
    expect(resolved).toMatch(/^ {2}b\s+done/m);
  });

  it("keeps the roots with --top, their children too with --depth 2, from the scope", async () => {
    sandbox = await treeSandbox(NESTED);
    const top = plain((await sandbox.run("tree", "--top")).stdout).split("\n");
    expect(top).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^epic\s+open 1\/2/),
        expect.stringMatching(/^ {2}↳ after solo/),
        expect.stringMatching(/^solo\s+ready/),
        "2 tasks · depth 1",
      ]),
    );
    expect(top.some((line) => /^ {2}a\b/.test(line))).toBe(false);

    const result = await sandbox.run("tree", "--scope", "epic", "--depth", "2");
    const two = plain(result.stdout).split("\n");
    expect(two).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^epic\s+open 1\/2/),
        expect.stringMatching(/^ {2}a\s+open 0\/1/),
        "2 tasks · scope epic · depth 2",
      ]),
    );
    expect(two.some((line) => line.includes("deep"))).toBe(false);
    expect(
      ids(
        await sandbox.run("tree", "--scope", "epic", "--depth", "2", "--json"),
      ),
    ).toEqual(["epic", "epic/a"]);
  });

  it("emits the flat collection, every task carrying its parent", async () => {
    sandbox = await treeSandbox(NESTED);
    await sandbox.project("backend", "../backend", {
      tasks: { k: {}, "k/sub": {} },
    });
    const json = collection(await sandbox.run("tree", "--json"));
    expect(json.tasks.map((task) => [task.id, task.parent])).toEqual([
      ["epic", null],
      ["epic/a", "epic"],
      ["epic/a/deep", "epic/a"],
      ["solo", null],
      ["backend:k", null],
      ["backend:k/sub", "backend:k"],
    ]);
    const resolved = collection(
      await sandbox.run("tree", "--resolved", "--local", "--json"),
    );
    expect(resolved.tasks.map((task) => task.id)).toContain("epic/b");
  });

  it("gathers siblings under the group or project they share; groups are no level and the JSON has no such line", async () => {
    sandbox = await treeSandbox({
      tasks: { "ops/a": {}, "ops/b": {}, "platform/ci": {}, solo: {} },
    });
    await sandbox.project("backend", "../backend", { tasks: { k: {}, m: {} } });
    const lines = plain((await sandbox.run("tree")).stdout).split("\n");
    expect(lines.slice(0, 9)).toEqual([
      expect.stringMatching(/^TASK\s+SITUATION/),
      "ops/",
      expect.stringMatching(/^ {2}a\s+ready/),
      expect.stringMatching(/^ {2}b\s+ready/),
      expect.stringMatching(/^platform\/ci\s+ready/),
      expect.stringMatching(/^solo\s+ready/),
      "backend:",
      expect.stringMatching(/^ {2}k\s+ready/),
      expect.stringMatching(/^ {2}m\s+ready/),
    ]);
    expect(plain((await sandbox.run("tree", "--top")).stdout)).toContain(
      "\nops/\n  a ",
    );
    expect(ids(await sandbox.run("tree", "--top", "--json"))).toEqual([
      "ops/a",
      "ops/b",
      "platform/ci",
      "solo",
      "backend:k",
      "backend:m",
    ]);
  });
});

describe("time in overviews", () => {
  const DATED: TreeSpec = {
    tasks: {
      a: { created: "2026-01-01T00:00:00Z", updated: "2026-03-01T00:00:00Z" },
      b: { created: "2026-02-01T00:00:00Z", updated: "2026-01-15T00:00:00Z" },
      c: { created: "2026-01-20T00:00:00Z", updated: "2026-02-10T00:00:00Z" },
    },
  };

  it("orders list by a time with --sort, newest first, oldest first with --reverse", async () => {
    sandbox = await treeSandbox(DATED);
    expect(ids(await sandbox.run("list", "--json"))).toEqual(["a", "b", "c"]);
    expect(
      ids(await sandbox.run("list", "--sort", "updated", "--json")),
    ).toEqual(["a", "c", "b"]);
    expect(
      ids(
        await sandbox.run("list", "--sort", "updated", "--reverse", "--json"),
      ),
    ).toEqual(["b", "c", "a"]);
    expect(
      ids(await sandbox.run("list", "--sort", "created", "--json")),
    ).toEqual(["b", "c", "a"]);
  });

  it("refuses --sort outside created and updated, and --reverse on its own", async () => {
    sandbox = await treeSandbox({ tasks: { t: {} } });
    const bad = await sandbox.run("list", "--sort", "title", "--json");
    expect(bad.code).toBe(ExitCode.Usage);
    expect(envelope(bad).error).toMatchObject({
      message: 'Invalid --sort "title": expected created or updated.',
      details: { sort: "title", allowed: ["created", "updated"] },
    });
    const alone = await sandbox.run("tree", "--reverse", "--json");
    expect(alone.code).toBe(ExitCode.Usage);
    expect(envelope(alone).error.message).toContain("--reverse without --sort");
  });

  it("bounds list by time with --updated-before and --created-since, in the grammar of --since", async () => {
    sandbox = await treeSandbox(DATED);
    // Strictly before: b, updated at that midnight, is not.
    expect(
      ids(
        await sandbox.run("list", "--updated-before", "2026-02-10", "--json"),
      ),
    ).toEqual(["b"]);
    // At or after; the rows keep the tree order.
    expect(
      ids(await sandbox.run("list", "--created-since", "2026-01-20", "--json")),
    ).toEqual(["b", "c"]);
    expect(
      ids(
        await sandbox.run(
          "list",
          "--created-since",
          "2026-01-20",
          "--updated-before",
          "2026-02-01",
          "--json",
        ),
      ),
    ).toEqual(["b"]);
    // A duration counts back from now, so every task of 2026 is before it.
    expect(
      ids(await sandbox.run("list", "--updated-before", "1d", "--json")),
    ).toEqual(["a", "b", "c"]);
    const bad = await sandbox.run("list", "--created-since", "soon", "--json");
    expect(bad.code).toBe(ExitCode.Usage);
    expect(envelope(bad).error.details).toEqual({
      option: "--created-since",
      value: "soon",
    });
  });

  it("orders siblings in tree with --sort and keeps the nesting", async () => {
    sandbox = await treeSandbox({
      tasks: {
        epic: { created: "2026-01-01T00:00:00Z" },
        "epic/a": { created: "2026-01-02T00:00:00Z" },
        "epic/b": { created: "2026-01-03T00:00:00Z" },
        solo: { created: "2026-02-01T00:00:00Z" },
      },
    });
    const lines = plain(
      (await sandbox.run("tree", "--sort", "created")).stdout,
    ).split("\n");
    const at = (re: RegExp) => lines.findIndex((line) => re.test(line));
    expect(at(/^solo\s/)).toBeLessThan(at(/^epic\s/));
    expect(at(/^epic\s/)).toBeLessThan(at(/^ {2}b\s/));
    expect(at(/^ {2}b\s/)).toBeLessThan(at(/^ {2}a\s/));
    const reversed = plain(
      (await sandbox.run("tree", "--sort", "created", "--reverse")).stdout,
    ).split("\n");
    expect(reversed.findIndex((line) => /^epic\s/.test(line))).toBeLessThan(
      reversed.findIndex((line) => /^solo\s/.test(line)),
    );
    // The JSON is the same nesting flattened, in the same order.
    expect(
      ids(await sandbox.run("tree", "--sort", "created", "--json")),
    ).toEqual(["solo", "epic", "epic/b", "epic/a"]);
    expect(
      ids(
        await sandbox.run("tree", "--sort", "created", "--reverse", "--json"),
      ),
    ).toEqual(["epic", "epic/a", "epic/b", "solo"]);
  });

  it("shows UPDATED after the situation in every overview, CREATED beside it when created is the key or the bound", async () => {
    sandbox = await treeSandbox({
      tasks: {
        t: { created: "2026-01-01T00:00:00Z", updated: "2026-01-02T00:00:00Z" },
        w: { status: "IN_PROGRESS" },
      },
    });
    for (const argv of [["list"], ["ready"], ["tree"], ["mine"]]) {
      const out = plain((await sandbox.run(...argv)).stdout);
      expect(out, argv.join(" ")).toMatch(/SITUATION\s+UPDATED\s+TITLE/);
      expect(out, argv.join(" ")).not.toContain("CREATED");
    }
    const sorted = plain(
      (await sandbox.run("list", "--sort", "created")).stdout,
    );
    expect(sorted).toMatch(/SITUATION\s+CREATED\s+UPDATED\s+TITLE/);
    const bounded = plain(
      (await sandbox.run("list", "--created-since", "2025-01-01")).stdout,
    );
    expect(bounded).toMatch(/CREATED\s+UPDATED/);
    const tree = plain((await sandbox.run("tree", "--sort", "created")).stdout);
    expect(tree).toMatch(/CREATED\s+UPDATED/);
    // The cell is a compact age; the JSON keeps its timestamps and gains nothing.
    const row = plain((await sandbox.run("list")).stdout)
      .split("\n")
      .find((line) => /^\s?t\s/.test(line));
    expect(row).toMatch(/\s\d+(m|h|d|w|mo|y)\s/);
    const json = collection(
      await sandbox.run("list", "--sort", "updated", "--json"),
    );
    expect(Object.keys(json)).toEqual([
      "scope",
      "projects",
      "count",
      "tasks",
      "malformed",
      "unavailable",
    ]);
    expect(json.tasks[0]).toMatchObject({
      created: "2026-01-01T00:00:00Z",
      updated: "2026-01-02T00:00:00Z",
    });
  });
});

describe("overview width", () => {
  it("cuts nothing when stdout is not a terminal", async () => {
    const title = `A title long enough to wrap any terminal ${"x".repeat(160)}`;
    sandbox = await treeSandbox({
      tasks: { long: { title }, "long/part": { title } },
    });
    for (const argv of [["list"], ["ready"], ["tree"]]) {
      const out = plain((await sandbox.run(...argv)).stdout);
      expect(out, argv.join(" ")).toContain(title);
      expect(out, argv.join(" ")).not.toContain("…");
    }
  });
});

describe("overview columns", () => {
  const PLAIN: TreeSpec = {
    tasks: {
      "ops/a": {},
      "ops/b": { status: "BACKLOG" },
      "ops/c": { assignee: "tester" },
    },
  };
  const OVERVIEWS = [["list"], ["ready"], ["tree"], ["mine"]];

  function heading(text: string): string[] {
    return plain(text)
      .split("\n")[0]!
      .trim()
      .split(/\s{2,}/);
  }

  it("print neither PRIORITY nor LABELS while no row has a value there", async () => {
    sandbox = await treeSandbox(PLAIN);
    for (const argv of OVERVIEWS) {
      const out = (await sandbox.run(...argv)).stdout;
      expect(heading(out), argv.join(" ")).toEqual([
        argv[0] === "tree" ? "TASK" : "ID",
        "SITUATION",
        "UPDATED",
        "TITLE",
      ]);
    }
  });

  it("bring PRIORITY back as soon as one task has a level other than normal", async () => {
    sandbox = await treeSandbox(PLAIN);
    expect((await sandbox.run("priority", "ops/c", "high")).code).toBe(0);
    for (const argv of OVERVIEWS) {
      const out = (await sandbox.run(...argv)).stdout;
      expect(heading(out), argv.join(" ")).toEqual([
        argv[0] === "tree" ? "TASK" : "ID",
        "SITUATION",
        "UPDATED",
        "PRIORITY",
        "TITLE",
      ]);
      expect(plain(out), argv.join(" ")).toMatch(/\bc\s.*\shigh\s/);
    }
    // A listing the high task is not in has nothing to show in the column.
    const backlog = (await sandbox.run("list", "--backlog")).stdout;
    expect(heading(backlog)).not.toContain("PRIORITY");
  });

  it("bring LABELS back as soon as one row carries a label, each on its own", async () => {
    sandbox = await treeSandbox({
      tasks: { ...PLAIN.tasks, "ops/d": { state: true } },
    });
    for (const argv of [["list"], ["ready"], ["tree"]]) {
      const out = (await sandbox.run(...argv)).stdout;
      expect(heading(out), argv.join(" ")).toEqual([
        argv[0] === "tree" ? "TASK" : "ID",
        "SITUATION",
        "UPDATED",
        "LABELS",
        "TITLE",
      ]);
      expect(plain(out)).toMatch(/\bd\s+ready\s+\S+\s+started\s/);
    }
  });

  it("give the freed width to the title", async () => {
    const title = "A title that needs the whole of the line it is given";
    sandbox = await treeSandbox({
      tasks: {
        "ops/payments/refund-round-rounding": { title },
        "ops/payments/other": { title: "Short" },
      },
    });
    /** The title as the row of the long task shows it at 80 columns. */
    const shownTitle = async (): Promise<string> => {
      const listed = await asTerminal({ stdout: 80 }, () =>
        sandbox.run("list"),
      );
      const row = plain(listed.stdout)
        .split("\n")
        .find((line) => line.startsWith("ops/payments/refund-round-rounding"))!;
      expect(row.length).toBeLessThanOrEqual(80);
      return row.slice(row.lastIndexOf("  ") + 2);
    };
    // Id, situation and age leave the title what is left of 80 columns.
    const free = await shownTitle();
    expect(free).toBe("A title that needs the …");
    // One row with a priority brings the column back: ten columns less.
    await sandbox.run("priority", "ops/payments/other", "low");
    const squeezed = await shownTitle();
    expect(squeezed).toBe("A title that …");
    expect(free.length - squeezed.length).toBe("PRIORITY".length + 2);
  });
});

describe("--ids", () => {
  /** Flat under groups, long ids and long titles: a tree as a person keeps one. */
  const LONG: TreeSpec = {
    tasks: {
      "ops/payments/chargeback-evidence-upload": {
        title: "Upload chargeback evidence within the deadline",
        assignee: "tester",
      },
      "ops/payments/refund-round-rounding": {
        title: "Округление возвратов при частичном возврате",
      },
      "ops/ledger-reconciliation/daily-close-export": {
        title: "Экспорт ежедневного закрытия для finance",
        assignee: "tester",
      },
      "ops/ledger-reconciliation/monthly-export": {
        title: "Monthly export of the ledger for the auditors",
      },
      "ops/payments-reconciliation/monthly-export": {
        title: "Monthly export of reconciled payments for finance",
      },
      "billing/subscriptions/trial-extension-rules": {
        title: "Rules for extending a trial",
        assignee: "tester",
      },
      export: { title: "A task at the top, named like a last name" },
      "docs/export": { title: "How to export" },
    },
  };
  /** The shortest name the command line accepts for each task of `LONG`. */
  const SHORT: Record<string, string> = {
    "ops/payments/chargeback-evidence-upload": "chargeback-evidence-upload",
    "ops/payments/refund-round-rounding": "refund-round-rounding",
    "ops/ledger-reconciliation/daily-close-export": "daily-close-export",
    // Two tasks end alike: as many names as tell them apart.
    "ops/ledger-reconciliation/monthly-export":
      "ledger-reconciliation/monthly-export",
    "ops/payments-reconciliation/monthly-export":
      "payments-reconciliation/monthly-export",
    "billing/subscriptions/trial-extension-rules": "trial-extension-rules",
    // An exact id wins on the command line, so `export` is the task at the
    // top and the one beneath `docs` keeps its group.
    export: "export",
    "docs/export": "docs/export",
  };
  const FLAT = [["list"], ["ready"], ["mine"]];
  const HINT =
    "wider than this terminal; --ids short prints the shortest name of each task";

  /** The heading of the first column, then the first cell of every row. */
  function firstColumn(text: string): string[] {
    const lines = plain(text).split("\n");
    const end = lines.indexOf("");
    return lines
      .slice(0, end === -1 ? undefined : end)
      .map((line) => line.split(/\s+/)[0]!);
  }

  /** The widest line of an output, in columns (no wide character here). */
  function widest(text: string): number {
    return Math.max(
      ...plain(text)
        .split("\n")
        .map((line) => [...line].length),
    );
  }

  it("names each task by the shortest name the command line accepts, under TASK", async () => {
    sandbox = await treeSandbox(LONG);
    const ids = collection(await sandbox.run("list", "--json")).tasks.map(
      (task) => task.id,
    );
    expect(ids).toHaveLength(8);
    const [heading, ...names] = firstColumn(
      (await sandbox.run("list", "--ids", "short")).stdout,
    );
    // ID stands over whole ids only.
    expect(heading).toBe("TASK");
    expect(names).toEqual(ids.map((id) => SHORT[id]));
    // What is shown can be typed: each name is the task of its row.
    for (const [index, name] of names.entries()) {
      const shown = await sandbox.run("show", name, "--json");
      expect(shown.json<ShowJson>().id, name).toBe(ids[index]);
    }

    // `ready` and `mine` name their rows the same way, `=` or a space.
    for (const argv of [
      ["ready", "--ids=short"],
      ["mine", "--ids", "short"],
    ]) {
      const [head, ...rows] = firstColumn((await sandbox.run(...argv)).stdout);
      expect(head, argv[0]).toBe("TASK");
      expect(rows.length, argv[0]).toBeGreaterThan(0);
      for (const row of rows) {
        expect(Object.values(SHORT), argv[0]).toContain(row);
      }
    }
  });

  it("keeps the alias of a listed project on a short name", async () => {
    sandbox = await treeSandbox({ tasks: { "ops/a": {} } });
    await sandbox.project("api", "../api", {
      tasks: {
        "webhooks/delivery/retry-log": {},
        "webhooks/delivery/dead-letters": {},
      },
    });
    const listed = await sandbox.run("list", "--ids", "short");
    expect(firstColumn(listed.stdout)).toEqual([
      "TASK",
      "a",
      "api:dead-letters",
      "api:retry-log",
    ]);
    const shown = await sandbox.run("show", "api:retry-log", "--json");
    expect(shown.json<ShowJson>().id).toBe("api:webhooks/delivery/retry-log");
  });

  it("is asked for, never taken from the width of the terminal", async () => {
    sandbox = await treeSandbox(LONG);
    for (const argv of FLAT) {
      const what = argv.join(" ");
      const piped = plain((await sandbox.run(...argv)).stdout);
      const narrow = plain(
        (await asTerminal({ stdout: 80 }, () => sandbox.run(...argv))).stdout,
      );
      // The same ids, whole, in a terminal of any width: the title alone
      // gives way.
      expect(firstColumn(narrow), what).toEqual(firstColumn(piped));
      expect(firstColumn(narrow)[0], what).toBe("ID");
      // Too wide for 80 columns even so: the rows are cut at the edge of
      // the window, and the last line names what helps.
      expect(widest(narrow), what).toBeLessThanOrEqual(80);
      expect(narrow, what).toMatch(/…$/m);
      expect(narrow.trimEnd().split("\n").at(-1), what).toBe(HINT);
      expect(HINT.length).toBeLessThanOrEqual(80);

      // Nothing is said where nothing is cut, or where the table fits.
      expect(piped, what).not.toContain("--ids");
      const wide = await asTerminal({ stdout: 160 }, () =>
        sandbox.run(...argv),
      );
      expect(plain(wide.stdout), what).not.toContain("--ids");
      expect(widest(wide.stdout), what).toBeLessThanOrEqual(160);

      // A caller who chose a form is told nothing about the other.
      const chosen = plain(
        (
          await asTerminal({ stdout: 80 }, () =>
            sandbox.run(...argv, "--ids", "full"),
          )
        ).stdout,
      );
      expect(firstColumn(chosen), what).toEqual(firstColumn(piped));
      expect(chosen, what).not.toContain("--ids");
    }
  });

  it("fits every listing into 80 columns and wider with --ids short", async () => {
    sandbox = await treeSandbox(LONG);
    for (const width of [80, 100, 120, 160]) {
      for (const argv of FLAT) {
        const short = await asTerminal({ stdout: width }, () =>
          sandbox.run(...argv, "--ids", "short"),
        );
        const what = `${argv[0]} at ${width}`;
        expect(short.code, what).toBe(ExitCode.Success);
        expect(widest(short.stdout), what).toBeLessThanOrEqual(width);
        expect(plain(short.stdout), what).not.toContain("--ids");
        // From 100 columns the ids fit whole, without the option.
        if (width >= 100) {
          const whole = await asTerminal({ stdout: width }, () =>
            sandbox.run(...argv),
          );
          expect(widest(whole.stdout), what).toBeLessThanOrEqual(width);
        }
      }
    }
  });

  it("says nothing when the short names would not make the table narrower", async () => {
    const name =
      "a-task-at-the-top-whose-own-name-is-as-long-as-a-line-of-a-terminal";
    sandbox = await treeSandbox({ tasks: { [name]: {}, [`${name}-b`]: {} } });
    const narrow = await asTerminal({ stdout: 80 }, () => sandbox.run("list"));
    // Cut at the edge of the window, as no short name would spare it.
    expect(widest(narrow.stdout)).toBeLessThanOrEqual(80);
    expect(plain(narrow.stdout)).toMatch(/…$/m);
    expect(plain(narrow.stdout)).not.toContain("--ids");
  });

  it("leaves the JSON as it is, refuses a form it does not know, and is no option of tree", async () => {
    sandbox = await treeSandbox(LONG);
    for (const argv of FLAT) {
      const plainJson = collection(await sandbox.run(...argv, "--json"));
      const shortJson = collection(
        await sandbox.run(...argv, "--ids", "short", "--json"),
      );
      expect(shortJson, argv[0]).toEqual(plainJson);
    }

    const wrong = await sandbox.run("list", "--ids", "tiny", "--json");
    expect(wrong.code).toBe(ExitCode.Usage);
    expect(envelope(wrong).error).toMatchObject({
      message: 'Invalid --ids "tiny": expected full or short.',
      details: { ids: "tiny", allowed: ["full", "short"] },
    });

    // `tree` names tasks beneath the line of their group already.
    const tree = await sandbox.run("tree", "--ids", "short", "--json");
    expect(tree.code).toBe(ExitCode.Usage);
    expect(envelope(tree).error.details).toEqual({ kind: "parser" });
  });
});

describe("the tasks a line mentions", () => {
  /**
   * A held epic whose children block one another. Two of them end like a
   * task elsewhere, and one of those is done: the command line judges a
   * name against every live task, finished or not.
   */
  const MENTIONS: TreeSpec = {
    tasks: {
      "billing/rework": { assignee: "alice" },
      "billing/rework/invoice-api": {
        title: "Serve invoices over the public API",
        depends_on: ["billing/rework/tax-rules", "billing/rework/pdf-export"],
        finishes_after: ["billing/rework/test-suite"],
      },
      "billing/rework/tax-rules": {},
      "billing/rework/pdf-export": {},
      "billing/rework/test-suite": {},
      "reports/pdf-export": {},
      "legacy/tax-rules": { status: "DONE" },
      "docs/quickstart": {
        depends_on: ["billing/rework/invoice-api"],
      },
    },
  };
  const BLOCKERS = "blocked by rework/tax-rules, rework/pdf-export";

  /** The line of `text` that names `name` first, colour stripped. */
  function lineOf(text: string, name: string): string {
    const line = plain(text)
      .split("\n")
      .find((candidate) => candidate.trim().startsWith(`${name} `));
    expect(line, name).toBeDefined();
    return line!;
  }

  it("names a holder and the blocking tasks by their shortest names in every overview", async () => {
    sandbox = await treeSandbox(MENTIONS);
    const list = (await sandbox.run("list")).stdout;
    const api = lineOf(list, "billing/rework/invoice-api");
    expect(api).toContain("held by rework");
    expect(api).toContain(BLOCKERS);
    expect(lineOf(list, "docs/quickstart")).toContain("blocked by invoice-api");
    expect(plain(list)).not.toContain("held by billing/rework");

    const tree = (await sandbox.run("tree")).stdout;
    const nested = lineOf(tree, "invoice-api");
    expect(nested).toContain("held by rework");
    expect(nested).toContain(BLOCKERS);
    // A join beneath its task is named the same way.
    expect(plain(tree)).toContain("↳ after test-suite (not-done)");

    // `--ids short` names the rows so too; the mentions do not depend on it.
    const short = (await sandbox.run("list", "--ids", "short")).stdout;
    expect(lineOf(short, "invoice-api")).toContain(BLOCKERS);

    // Each name shown is one the command line takes for that very task.
    for (const [name, id] of [
      ["rework", "billing/rework"],
      ["rework/tax-rules", "billing/rework/tax-rules"],
      ["rework/pdf-export", "billing/rework/pdf-export"],
      ["invoice-api", "billing/rework/invoice-api"],
      ["test-suite", "billing/rework/test-suite"],
    ]) {
      const shown = await sandbox.run("show", name!, "--json");
      expect(shown.json<ShowJson>().id, name).toBe(id);
    }
  });

  it("names the other tasks of a card by their shortest names, the card's own task in full", async () => {
    sandbox = await treeSandbox(MENTIONS);
    for (const command of ["show", "resume"]) {
      const card = plain((await sandbox.run(command, "invoice-api")).stdout);
      const field = (label: string) =>
        card
          .split("\n")
          .find((line) => line.startsWith(`  ${label} `))
          ?.slice(label.length + 2)
          .trim();
      expect(card.split("\n")[0], command).toBe(
        "Serve invoices over the public API  billing/rework/invoice-api",
      );
      expect(field("situation"), command).toBe(`held by rework · ${BLOCKERS}`);
      expect(field("depends on"), command).toBe(
        "rework/tax-rules, rework/pdf-export",
      );
      expect(field("finishes after"), command).toBe("test-suite");
      expect(field("path"), command).toMatch(
        /\/\.tasks\/billing\/rework\/invoice-api$/,
      );
      const blocked = card.split("\n");
      const heading = blocked.indexOf("Blocked by");
      expect(heading, command).toBeGreaterThan(0);
      expect(
        blocked
          .slice(heading + 1, heading + 3)
          .map((line) => line.trim().split(/ {2,}/)),
        command,
      ).toEqual([
        ["rework/tax-rules", "not-done (TODO)"],
        ["rework/pdf-export", "not-done (TODO)"],
      ]);
    }
    const referenced = plain(
      (await sandbox.run("show", "rework/tax-rules")).stdout,
    );
    expect(referenced).toMatch(/^ {2}referenced by +invoice-api$/m);
  });

  it("keeps whole a reference into a tree no alias names, though its path reads like an alias", async () => {
    sandbox = await treeSandbox({
      tasks: { "uses-check": { depends_on: ["api:internal/deep/check"] } },
    });
    // The stored reference leads to the tree at the path `api` of this
    // project, which no alias names…
    await writeTree(path.join(sandbox.dir, "api", ".tasks"), {
      tasks: { "internal/deep/check": { title: "Check in the nested tree" } },
    });
    // …while the alias `api` names another project with the same id.
    await sandbox.project("api", "../peer", {
      tasks: { "internal/deep/check": { title: "Check in peer" } },
    });
    const whole = "api:internal/deep/check";
    const card = plain((await sandbox.run("show", "uses-check")).stdout);
    expect(card).toMatch(/^ {2}depends on +api:internal\/deep\/check$/m);
    expect(card).toContain(`blocked by ${whole}`);
    expect(card).not.toContain("api:check");
    expect(lineOf((await sandbox.run("list")).stdout, "uses-check")).toContain(
      `blocked by ${whole}`,
    );
    // The short name would have been the listed project's task.
    const other = await sandbox.run("show", "api:check", "--json");
    expect(other.json<ShowJson>().title).toBe("Check in peer");
  });

  it("keeps the alias of a listed project, and the JSON keeps every id whole", async () => {
    sandbox = await treeSandbox({
      tasks: {
        "ops/a": { depends_on: ["../api:webhooks/delivery/retry-log"] },
      },
    });
    await sandbox.project("api", "../api", {
      tasks: {
        "webhooks/delivery/retry-log": {},
        "webhooks/delivery/dead-letters": {},
      },
    });
    expect(lineOf((await sandbox.run("list")).stdout, "ops/a")).toContain(
      "blocked by api:retry-log",
    );
    expect(plain((await sandbox.run("show", "ops/a")).stdout)).toMatch(
      /^ {2}depends on +api:retry-log$/m,
    );

    sandbox = await treeSandbox(MENTIONS);
    const listed = collection(await sandbox.run("list", "--json")).tasks;
    const api = listed.find(
      (task) => task.id === "billing/rework/invoice-api",
    )!;
    expect(api.held_by).toBe("billing/rework");
    expect(api.blocked_by.map((blocked) => blocked.task)).toEqual([
      "billing/rework/tax-rules",
      "billing/rework/pdf-export",
    ]);

    // index.md is read in the repository, beside no command line: whole ids.
    expect((await sandbox.run("reindex")).code).toBe(ExitCode.Success);
    const index = await fs.readFile(
      path.join(sandbox.tasksDir, "index.md"),
      "utf8",
    );
    expect(index).toContain(
      "Serve invoices over the public API · held by billing/rework",
    );
    expect(index).toContain(
      "quickstart · blocked by billing/rework/invoice-api",
    );
  });
});

describe("an overview in a terminal", () => {
  /** A task blocked by three, beside long titles: what gives way, in order. */
  const BLOCKED: TreeSpec = {
    tasks: {
      "billing/statements/send-mail": {
        title: "Send the monthly statements by email",
        depends_on: [
          "billing/statements/tax-ruleset",
          "billing/statements/pdf-exporter",
          "billing/statements/test-runner",
        ],
      },
      "billing/statements/tax-ruleset": { title: "Apply the tax ruleset" },
      "billing/statements/pdf-exporter": { title: "Export statements as PDF" },
      "billing/statements/test-runner": { title: "Run the test runner" },
    },
  };

  /** The row of `id` in `command`'s output at `width` columns, and its widest line. */
  async function rowAt(
    width: number,
    id: string,
    ...argv: string[]
  ): Promise<{ row: string; widest: number }> {
    const result = await asTerminal({ stdout: width }, () =>
      sandbox.run(...argv),
    );
    const lines = plain(result.stdout).split("\n");
    const row = lines.find((line) => line.trim().startsWith(`${id} `));
    expect(row, `${id} at ${width}`).toBeDefined();
    return {
      row: row!,
      widest: Math.max(...lines.map((line) => [...line].length)),
    };
  }

  it("names fewer of the tasks a list holds before the title gives way, then counts them", async () => {
    sandbox = await treeSandbox(BLOCKED);
    const id = "billing/statements/send-mail";
    const title = "Send the monthly statements by email";
    const piped = plain((await sandbox.run("list")).stdout);
    expect(piped).toContain(
      "blocked by tax-ruleset, pdf-exporter, test-runner",
    );
    const natural = Math.max(
      ...piped.split("\n").map((line) => [...line].length),
    );
    // The full list is 49 columns, two names and the count 47, one 33, the
    // count alone 18.
    for (const [narrower, list] of [
      [0, "blocked by tax-ruleset, pdf-exporter, test-runner"],
      [2, "blocked by tax-ruleset, pdf-exporter and 1 more"],
      [16, "blocked by tax-ruleset and 2 more"],
      [31, "blocked by 3 tasks"],
    ] as const) {
      const { row, widest } = await rowAt(natural - narrower, id, "list");
      expect(widest, String(narrower)).toBeLessThanOrEqual(natural - narrower);
      expect(row, String(narrower)).toContain(list);
      // The title keeps every word while the list can still give.
      expect(row, String(narrower)).toContain(title);
    }
    // Then the title gives way.
    const { row } = await rowAt(natural - 40, id, "list");
    expect(row).toContain("blocked by 3 tasks");
    expect(row).toMatch(/ {2}Send the monthly \S.*…$/);
    expect(row).not.toContain(title);
  });

  it("cuts one long situation before it costs every row its title", async () => {
    const event = "threat-model-sign-off-by-the-security-and-platform-teams";
    const situation = `pending ${event} (bob)`;
    const title = "Treat an empty search query like a query for any item";
    sandbox = await treeSandbox({
      events: { [event]: "the two teams sign the threat model off" },
      tasks: {
        "security/review-gate": {
          title: "Accept the reviewed value",
          waits: { for: event, by: "bob" },
        },
        "search/empty-query": { title },
        "search/language-filter": {
          title: "Filter search results by language explicitly",
        },
      },
    });
    const piped = plain((await sandbox.run("list")).stdout);
    expect(piped).toContain(situation);
    const natural = Math.max(
      ...piped.split("\n").map((line) => [...line].length),
    );

    // The situation is the widest: it alone gives way, and every title
    // stays whole.
    const wait = await rowAt(natural - 16, "security/review-gate", "list");
    expect(wait.widest).toBeLessThanOrEqual(natural - 16);
    expect(wait.row).toContain(situation.slice(0, 50));
    expect(wait.row).not.toContain(situation);
    const whole = await rowAt(natural - 16, "search/empty-query", "list");
    expect(whole.row).toContain(title);

    // Narrower, the two give way in turn, neither to its floor yet.
    const tight = await rowAt(natural - 40, "security/review-gate", "list");
    expect(tight.widest).toBeLessThanOrEqual(natural - 40);
    expect(tight.row).toContain(situation.slice(0, 39));
    const cut = await rowAt(natural - 40, "search/empty-query", "list");
    expect(cut.row).toContain(title.slice(0, 30));
    expect(cut.row).not.toContain(title);
  });

  it("measures a tab in a join's line as the cells' tabs are, so the line stays inside the window", async () => {
    sandbox = await treeSandbox({
      tasks: { release: { finishes_after: ["deep\tname:other"] } },
    });
    /** Columns a line takes, a tab reaching the next stop of eight. */
    const columns = (line: string) =>
      [...line].reduce(
        (at, char) => (char === "\t" ? at + 8 - (at % 8) : at + 1),
        0,
      );
    for (const width of [25, 30, 40]) {
      const shown = await asTerminal({ stdout: width }, () =>
        sandbox.run("tree"),
      );
      const lines = plain(shown.stdout).split("\n");
      const table = lines.slice(0, lines.indexOf(""));
      expect(
        table.some((line) => line.includes("↳ after")),
        String(width),
      ).toBe(true);
      for (const line of table) {
        expect(columns(line), `${width}: ${line}`).toBeLessThanOrEqual(width);
      }
    }
    // Piped, the line is printed as it is.
    expect((await sandbox.run("tree")).stdout).toContain("deep\tname:other");
  });

  it("leaves no gap after a list that names fewer tasks than its column could hold", async () => {
    sandbox = await treeSandbox({
      tasks: {
        x: {
          title: "Wait for both",
          depends_on: [
            "long-blocker-name-number-one",
            "long-blocker-name-number-two",
          ],
        },
        "long-blocker-name-number-one": { title: "One" },
        "long-blocker-name-number-two": { title: "Two" },
      },
    });
    const piped = plain((await sandbox.run("list")).stdout);
    const natural = Math.max(
      ...piped.split("\n").map((line) => [...line].length),
    );
    // Five columns narrower the full list (69) no longer fits; the next
    // form that does is one name and the count (50), well inside the 64
    // the column was given: the column closes up behind it.
    const { row } = await rowAt(natural - 5, "x", "list");
    expect(row).toMatch(
      /^x +blocked by long-blocker-name-number-one and 1 more {2}\S/,
    );
  });

  it("lets the situation give way before the title when the two are as wide", async () => {
    const event = "e".repeat(36);
    const situation = `pending ${event} (bob)`;
    const title = "t".repeat(situation.length);
    sandbox = await treeSandbox({
      events: { [event]: null },
      tasks: { waits: { title, waits: { for: event, by: "bob" } } },
    });
    expect(situation.length).toBe(50);
    const piped = plain((await sandbox.run("list")).stdout);
    const natural = Math.max(
      ...piped.split("\n").map((line) => [...line].length),
    );
    const { row } = await rowAt(natural - 1, "waits", "list");
    expect(row).toContain(`${situation.slice(0, 48)}…  `);
    expect(row.endsWith(title)).toBe(true);
  });

  it("never names fewer tasks at the cost of a reason that waiting cannot help", async () => {
    sandbox = await treeSandbox({
      tasks: {
        rotate: {
          title: "Rotate the signing keys",
          depends_on: [
            "a-long-blocker-name",
            "old-exporter",
            "gone",
            "b-long-blocker-name",
          ],
        },
        "a-long-blocker-name": {},
        "b-long-blocker-name": {},
        "old-exporter": { status: "CANCELLED" },
      },
    });
    const full =
      "blocked by a-long-blocker-name, old-exporter (cancelled), gone (missing), b-long-blocker-name";
    const piped = plain((await sandbox.run("list")).stdout);
    expect(piped).toContain(full);
    const natural = Math.max(
      ...piped.split("\n").map((line) => [...line].length),
    );
    const seen: string[] = [];
    for (let narrower = 0; narrower <= 70; narrower += 1) {
      const { row } = await rowAt(natural - narrower, "rotate", "list");
      // Only the edge of the window may take a reason away.
      if (row.endsWith("…")) break;
      const situation = row.slice("rotate".length).trim().split(/ {2,}/)[0]!;
      if (!seen.includes(situation)) seen.push(situation);
      expect(situation, String(narrower)).toContain("cancelled");
      expect(situation, String(narrower)).toContain("missing");
    }
    // In stored order whole; shortened, the tasks with a reason first.
    expect(seen).toEqual([
      full,
      "blocked by old-exporter (cancelled), gone (missing), a-long-blocker-name and 1 more",
      "blocked by old-exporter (cancelled), gone (missing) and 2 more",
      "blocked by 4 tasks, 1 cancelled, 1 missing",
    ]);
  });

  it("cuts a row at the edge of the window when nothing else gives way, so no line wraps", async () => {
    sandbox = await treeSandbox(BLOCKED);
    for (const argv of [["list"], ["tree"], ["ready"]]) {
      for (const width of [80, 60, 40]) {
        const result = await asTerminal({ stdout: width }, () =>
          sandbox.run(...argv),
        );
        // The table: what follows its blank line is the footer.
        const lines = plain(result.stdout).split("\n");
        const table = lines.slice(0, lines.indexOf(""));
        const what = `${argv[0]} at ${width}`;
        expect(table.length, what).toBeGreaterThan(1);
        for (const line of table) {
          expect([...line].length, what).toBeLessThanOrEqual(width);
        }
      }
    }
    // The id comes first and stays whole while it fits.
    const { row } = await rowAt(40, "billing/statements/send-mail", "list");
    expect(row).toMatch(/^billing\/statements\/send-mail +\S*…$/);
    // Piped, nothing is cut.
    const piped = plain((await sandbox.run("list")).stdout);
    expect(piped).toContain("Send the monthly statements by email");
    expect(piped).not.toContain("…");
  });
});

describe("overviews", () => {
  it("speak situation, never the stored status", async () => {
    sandbox = await treeSandbox(SITUATION_TREE);
    for (const argv of [
      ["list"],
      ["list", "--resolved"],
      ["ready"],
      ["tree", "--resolved"],
      ["mine"],
      ["mine", "--as", "alice"],
    ]) {
      const result = await sandbox.run(...argv);
      expect(result.code).toBe(ExitCode.Success);
      expect(plain(result.stdout), argv.join(" ")).not.toMatch(STATUS_WORD);
    }
    const out = plain((await sandbox.run("list")).stdout);
    for (const words of [
      "held by hold",
      "waiting for alice",
      "assigned alice",
      "blocked by b1",
      "open 0/1",
      "closable",
      "parked",
      "backlog",
      "working",
      "ready",
    ]) {
      expect(out).toContain(words);
    }
  });
});

/* ------------------------------------------------------------------------ */
/* Session commands                                                         */
/* ------------------------------------------------------------------------ */

describe("heartbeat", () => {
  it("is a usage error without a session, and writes nothing", async () => {
    sandbox = await treeSandbox({ tasks: { a: {} } });
    const result = await sandbox.run("heartbeat", "--json");
    expect(result.code).toBe(ExitCode.Usage);
    expect(envelope(result).error.message).toContain("TASKS_SESSION");
    expect(await sandbox.exists(".tasks/.locks")).toBe(false);
  });

  it("touches the registry of the local and every listed tree", async () => {
    sandbox = await treeSandbox({ tasks: { a: {} } });
    const backend = await sandbox.project("backend", "../backend", {});
    const backendTasks = path.join(backend, ".tasks");

    const result = await sandbox.run("heartbeat", "--session", "s1", "--json");
    expect(result.code).toBe(ExitCode.Success);
    expect(result.json<HeartbeatJson>()).toEqual({
      session: "s1",
      touched: [sandbox.tasksDir, backendTasks],
    });
    for (const tasksDir of [sandbox.tasksDir, backendTasks]) {
      expect(await readSession(tasksDir, "s1")).toMatchObject({
        exists: true,
        ended: false,
      });
    }
  });

  it("takes the session from TASKS_SESSION", async () => {
    sandbox = await treeSandbox({ tasks: { a: {} } });
    const backend = await sandbox.project("backend", "../backend", {});
    const result = await sandbox.runWith(
      { env: { TASKS_SESSION: "s2" } },
      "heartbeat",
    );
    expect(result.code).toBe(ExitCode.Success);
    expect(plain(result.stdout)).toContain("session s2 is alive in 2 trees");
    expect((await readSession(path.join(backend, ".tasks"), "s2")).exists).toBe(
      true,
    );
  });

  it("keeps a claim live that a previous run left to age", async () => {
    sandbox = await treeSandbox({
      session_timeout_minutes: 30,
      tasks: {
        a: { status: "IN_PROGRESS", claimed_session: "s1", state: true },
      },
    });
    await sandbox.run("heartbeat", "--session", "s1");
    await sandbox.age(".tasks/.locks/sessions/s1", 60);
    const stale = await sandbox.run("show", "a", "--json");
    expect(stale.json<ShowJson>().liveness).toBe("orphaned");

    await sandbox.run("heartbeat", "--session", "s1");
    const live = await sandbox.run("show", "a", "--json");
    expect(live.json<ShowJson>().liveness).toBe("live");
  });
});

describe("session-end", () => {
  async function claimsInTwoTrees(): Promise<string> {
    sandbox = await treeSandbox({
      tasks: {
        a: { status: "IN_PROGRESS", claimed_session: "s1", state: true },
        b: { status: "IN_PROGRESS", claimed_session: "s0", state: true },
      },
    });
    return sandbox.project("backend", "../backend", {
      tasks: { x: { status: "IN_PROGRESS", claimed_session: "s1" } },
    });
  }

  it("marks the session ended in every tree and lists its claims, qualified", async () => {
    const backend = await claimsInTwoTrees();
    const before = Date.now();
    const result = await sandbox.run(
      "session-end",
      "--session",
      "s1",
      "--json",
    );
    expect(result.code).toBe(ExitCode.Success);

    const json = result.json<SessionEndJson>();
    expect(json).toMatchObject({ session: "s1", claims: ["a", "backend:x"] });
    expect(Date.parse(json.ended)).toBeGreaterThanOrEqual(before - 1000);
    for (const tasksDir of [sandbox.tasksDir, path.join(backend, ".tasks")]) {
      expect(await readSession(tasksDir, "s1")).toMatchObject({ ended: true });
    }
    expect(await sandbox.read(".tasks/.locks/sessions/s1")).toBe("ended\n");

    // Orphaned at once, without waiting for the timeout.
    const shown = await sandbox.run("show", "a", "--json");
    expect(shown.json<ShowJson>().liveness).toBe("orphaned");
  });

  it("is cleared by a later command of the same session", async () => {
    const backend = await claimsInTwoTrees();
    await sandbox.run("session-end", "--session", "s1");
    expect((await sandbox.run("list", "--session", "s1")).code).toBe(
      ExitCode.Success,
    );
    for (const tasksDir of [sandbox.tasksDir, path.join(backend, ".tasks")]) {
      expect(await readSession(tasksDir, "s1")).toMatchObject({
        exists: true,
        ended: false,
      });
    }
    const shown = await sandbox.run("show", "a", "--json");
    expect(shown.json<ShowJson>().liveness).toBe("live");
  });

  it("exits 0 for a session that holds no claim", async () => {
    sandbox = await treeSandbox({ tasks: { a: {} } });
    const result = await sandbox.run(
      "session-end",
      "--session",
      "s9",
      "--json",
    );
    expect(result.code).toBe(ExitCode.Success);
    expect(result.json<SessionEndJson>().claims).toEqual([]);
    expect(
      plain((await sandbox.run("session-end", "--session", "s9")).stdout),
    ).toContain("it held no claims");
  });

  it("is a usage error without a session", async () => {
    sandbox = await treeSandbox({ tasks: { a: {} } });
    const result = await sandbox.run("session-end", "--json");
    expect(result.code).toBe(ExitCode.Usage);
    expect(envelope(result).error.code).toBe("USAGE");
  });

  it("prints the claims it orphaned", async () => {
    await claimsInTwoTrees();
    const out = plain(
      (await sandbox.run("session-end", "--session", "s1")).stdout,
    );
    expect(out).toContain("session s1 ended at");
    expect(out).toContain("orphaned claims: a, backend:x");
  });
});

describe("session-check", () => {
  it("passes for a claim taken from PAUSED, which carries its state.md", async () => {
    sandbox = await treeSandbox({
      tasks: {
        resumed: { status: "IN_PROGRESS", claimed_session: "s1", state: true },
      },
    });
    const result = await sandbox.session("s1")("session-check", "--json");
    expect(result.code).toBe(ExitCode.Success);
    expect(result.json<SessionCheckJson>()).toEqual({
      ok: true,
      session: "s1",
      violations: [],
      warnings: [],
    });
    expect(
      plain((await sandbox.session("s1")("session-check")).stdout),
    ).toContain("every claimed task has a state.md");
  });

  it("fails with exit 4 and the violations for a claim without state.md", async () => {
    sandbox = await treeSandbox({
      tasks: {
        fresh: { status: "IN_PROGRESS", claimed_session: "s1" },
        resumed: { status: "IN_PROGRESS", claimed_session: "s1", state: true },
        elsewhere: { status: "IN_PROGRESS", claimed_session: "s0" },
      },
    });
    await sandbox.project("backend", "../backend", {
      tasks: { x: { status: "IN_PROGRESS", claimed_session: "s1" } },
    });
    const result = await sandbox.session("s1")("session-check", "--json");
    expect(result.code).toBe(ExitCode.Conflict);
    // The verdict is the command's output, not an error envelope.
    expect(result.stderr).toBe("");
    expect(result.json<SessionCheckJson>()).toEqual({
      ok: false,
      session: "s1",
      violations: [
        { id: "fresh", kind: "missing-state" },
        { id: "backend:x", kind: "missing-state" },
      ],
      warnings: [],
    });

    const text = await sandbox.session("s1")("session-check");
    expect(text.code).toBe(ExitCode.Conflict);
    expect(plain(text.stdout)).toContain("fresh: claimed without a state.md");
  });

  it("covers the actor's claims without a session when none is known", async () => {
    sandbox = await treeSandbox({
      tasks: {
        terminal: { status: "IN_PROGRESS" },
        "with-session": { status: "IN_PROGRESS", claimed_session: "s1" },
        "alice-terminal": { status: "IN_PROGRESS", claimed_by: "alice" },
      },
    });
    const own = await sandbox.run("session-check", "--json");
    expect(own.code).toBe(ExitCode.Conflict);
    expect(own.json<SessionCheckJson>()).toMatchObject({
      session: null,
      violations: [{ id: "terminal", kind: "missing-state" }],
    });

    const alice = await sandbox.run("session-check", "--as", "alice", "--json");
    expect(alice.json<SessionCheckJson>().violations).toEqual([
      { id: "alice-terminal", kind: "missing-state" },
    ]);
  });

  it("warns, without failing, about a state.md older than the claim or the last entry", async () => {
    const now = Date.now();
    const claimedAt = formatIso(new Date(now - 30 * 60_000));
    const logged = formatIso(new Date(now - 10 * 60_000));
    sandbox = await treeSandbox({
      tasks: {
        stale: {
          status: "IN_PROGRESS",
          claimed_session: "s1",
          claimed_at: claimedAt,
          state: true,
          log: `## ${logged} tester s:s1\nnote: moved on\n`,
        },
      },
    });
    await sandbox.age(".tasks/stale/state.md", 60);

    const result = await sandbox.session("s1")("session-check", "--json");
    expect(result.code).toBe(ExitCode.Success);
    const json = result.json<SessionCheckJson>();
    expect(json.ok).toBe(true);
    expect(json.warnings.map((warning) => warning.kind)).toEqual([
      "state-older-than-claim",
      "state-older-than-log",
    ]);
    expect(json.warnings.every((warning) => warning.id === "stale")).toBe(true);
  });
});

/* ------------------------------------------------------------------------ */
/* Paths no other suite runs                                                */
/* ------------------------------------------------------------------------ */

describe("human output not covered elsewhere", () => {
  it("claim --next prints the task it took", async () => {
    sandbox = await treeSandbox({ tasks: { a: {}, b: { status: "BACKLOG" } } });
    const result = await sandbox.session("s1")("claim", "--next");
    expect(result.code).toBe(ExitCode.Success);
    expect(plain(result.stdout)).toBe("✓ claim a: TODO → IN_PROGRESS\n");
  });

  it("handoff prints the transition and whom the task now waits for", async () => {
    sandbox = await treeSandbox({
      tasks: { a: { status: "IN_PROGRESS", state: true }, "a/part": {} },
    });
    const result = await sandbox.run("handoff", "a", "alice", "-m", "review");
    expect(result.code).toBe(ExitCode.Success);
    expect(plain(result.stdout)).toBe(
      "✓ handoff a to alice: IN_PROGRESS → PAUSED\n  now holds 1 task\n",
    );
  });

  it("after add, list and rm speak of finishes_after", async () => {
    sandbox = await treeSandbox({
      tasks: { epic: {}, part: {}, dropped: { status: "CANCELLED" } },
    });

    const added = await sandbox.run("after", "add", "epic", "part", "dropped");
    expect(added.code).toBe(ExitCode.Success);
    expect(plain(added.stdout)).toBe(
      "✓ after add epic: part, dropped\n  finishes after: part, dropped\n",
    );

    const listed = await sandbox.run("after", "list", "epic");
    expect(listed.code).toBe(ExitCode.Success);
    const rows = plain(listed.stdout).split("\n");
    expect(rows[0]).toBe("epic finishes_after");
    // A cancelled join satisfies the finish gate; an open one does not.
    expect(rows.find((row) => row.includes("part"))).toMatch(
      /part\s+no\s+not-done \(TODO\)/,
    );
    expect(rows.find((row) => row.includes("dropped"))).toMatch(
      /dropped\s+yes\s+CANCELLED/,
    );

    const removed = await sandbox.run("after", "rm", "epic", "part");
    expect(removed.code).toBe(ExitCode.Success);
    expect(plain(removed.stdout)).toBe(
      "✓ after rm epic: part\n  finishes after: dropped\n",
    );
  });
});

describe("skill install", () => {
  const skillDir = path.join(SKILLS_RELATIVE_DIR, SKILL_NAME);

  it("installs the bundled skill and reports the files as JSON", async () => {
    sandbox = await treeSandbox({});
    const result = await sandbox.run("skill", "install", "--json");
    expect(result.code).toBe(ExitCode.Success);
    const json = result.json<{
      installed: boolean;
      dir: string;
      files: string[];
    }>();
    const dir = path.join(sandbox.dir, skillDir);
    expect(json).toMatchObject({ installed: true, dir });
    expect(json.files).toEqual(
      expect.arrayContaining([
        path.join(dir, "SKILL.md"),
        path.join(dir, "reference", "convention.md"),
      ]),
    );
    const skill = await sandbox.read(path.join(skillDir, "SKILL.md"));
    expect(skill.startsWith("---\n")).toBe(true);
    expect(skill).toContain("name: tasks");
  });

  it("leaves an existing install alone, since it may have been edited", async () => {
    sandbox = await treeSandbox({});
    await sandbox.write(path.join(skillDir, "SKILL.md"), "edited by hand\n");

    const json = await sandbox.run("skill", "install", "--json");
    expect(json.code).toBe(ExitCode.Success);
    expect(json.json()).toEqual({
      installed: false,
      dir: path.join(sandbox.dir, skillDir),
      files: [],
      skipped: "exists",
    });
    const human = await sandbox.run("skill", "install");
    expect(plain(human.stdout)).toBe(
      `• Skill already installed at ${skillDir}. Use --force to refresh.\n`,
    );
    expect(await sandbox.read(path.join(skillDir, "SKILL.md"))).toBe(
      "edited by hand\n",
    );
  });

  it("refreshes an install with --force and lists what it wrote", async () => {
    sandbox = await treeSandbox({});
    await sandbox.write(path.join(skillDir, "SKILL.md"), "stale\n");

    const result = await sandbox.run("skill", "install", "--force");
    expect(result.code).toBe(ExitCode.Success);
    const lines = plain(result.stdout).trimEnd().split("\n");
    expect(lines[0]).toBe(`✓ Installed the tasks skill at ${skillDir}`);
    expect(lines.slice(1).map((line) => line.trim())).toEqual(
      expect.arrayContaining([
        path.join(skillDir, "SKILL.md"),
        path.join(skillDir, "reference", "convention.md"),
      ]),
    );
    expect(await sandbox.read(path.join(skillDir, "SKILL.md"))).toContain(
      "name: tasks",
    );
  });

  it("installs at the root of the tree from a subdirectory, and where it runs without one", async () => {
    sandbox = await treeSandbox({});
    await sandbox.write(path.join("src", "deep", ".keep"), "");
    const below = await sandbox.runWith(
      { cwd: path.join("src", "deep") },
      "skill",
      "install",
      "--json",
    );
    expect(below.code).toBe(ExitCode.Success);
    expect(below.json<{ dir: string }>().dir).toBe(
      path.join(sandbox.dir, skillDir),
    );

    // The parent of the project has no tree: the skill lands where this runs.
    const outside = await sandbox.runWith(
      { cwd: ".." },
      "skill",
      "install",
      "--json",
    );
    expect(outside.code).toBe(ExitCode.Success);
    expect(outside.json<{ dir: string }>().dir).toBe(
      path.join(path.dirname(sandbox.dir), skillDir),
    );
  });

  it("writes the session's heartbeat into the tree and the trees it lists", async () => {
    sandbox = await treeSandbox({ projects: { backend: "../backend" } });
    await sandbox.project("backend", "../backend", {});
    const result = await sandbox.run(
      "skill",
      "install",
      "--json",
      "--session",
      "s7",
    );
    expect(result.code).toBe(ExitCode.Success);
    expect(await sandbox.exists(".tasks/.locks/sessions/s7")).toBe(true);
    expect(await sandbox.exists("../backend/.tasks/.locks/sessions/s7")).toBe(
      true,
    );
  });
});

describe("command groups", () => {
  it("refuse a bare group as a usage error instead of printing help", async () => {
    sandbox = await treeSandbox({});
    for (const group of ["dep", "after", "skill", "hooks"]) {
      const result = await sandbox.run(group);
      expect({ group, code: result.code }).toEqual({
        group,
        code: ExitCode.Usage,
      });
      expect(result.stderr).toContain(`${group} needs a subcommand`);
      // Under --json the envelope carries the details, option and all.
      const json = await sandbox.run(group, "--json");
      expect(json.code).toBe(ExitCode.Usage);
      expect(json.stdout).toBe("");
      expect(
        json.json<{ error: { code: string; details: unknown } }>().error,
      ).toMatchObject({
        code: "USAGE",
        details: { command: group, subcommands: expect.any(Array) },
      });
    }
  });
});

describe("--fields", () => {
  const FIELDS_TREE: TreeSpec = {
    tasks: {
      a: { status: "PAUSED", state: true, assignee: "tester" },
      epic: {},
      "epic/part": {},
      free: {},
    },
  };

  it("trims each row of a collection to the named keys, in that order", async () => {
    sandbox = await treeSandbox(FIELDS_TREE);
    const result = await sandbox.run(
      "list",
      "--json",
      "--fields",
      "situation,id",
    );
    expect(result.code).toBe(ExitCode.Success);
    const json = result.json<CollectionJson<Record<string, unknown>>>();
    expect(Object.keys(json)).toEqual([
      "scope",
      "projects",
      "count",
      "tasks",
      "malformed",
      "unavailable",
    ]);
    expect(json.count).toBe(4);
    for (const row of json.tasks) {
      expect(Object.keys(row)).toEqual(["situation", "id"]);
    }
    const none = collection(
      await sandbox.run("list", "--done", "--json", "--fields", "id"),
    );
    expect(none).toMatchObject({ count: 0, tasks: [] });
  });

  it("trims a task object, the extras of show and resume included", async () => {
    sandbox = await treeSandbox(FIELDS_TREE);
    const shown = await sandbox.run(
      "show",
      "a",
      "--json",
      "--fields",
      "id,body,yours",
    );
    expect(shown.json<Record<string, unknown>>()).toEqual({
      id: "a",
      body: expect.any(String),
      yours: "inbox",
    });
    const resumed = await sandbox.run(
      "resume",
      "a",
      "--json",
      "--fields",
      "state,id",
    );
    expect(Object.keys(resumed.json<Record<string, unknown>>())).toEqual([
      "state",
      "id",
    ]);
    // The task objects under child_tasks answer to the same list.
    const parent = await sandbox.run(
      "resume",
      "epic",
      "--json",
      "--fields",
      "id,child_tasks",
    );
    expect(parent.json<{ child_tasks: object[] }>().child_tasks).toEqual([
      { id: "epic/part" },
    ]);
  });

  it("trims what a write answers with, leaving out an extra this run has not got", async () => {
    sandbox = await treeSandbox(FIELDS_TREE);
    const claimed = await sandbox.session("s1")(
      "claim",
      "free",
      "--json",
      "--fields",
      "id,status,yours,cascaded",
    );
    expect(claimed.code).toBe(ExitCode.Success);
    expect(claimed.json<Record<string, unknown>>()).toEqual({
      id: "free",
      status: "IN_PROGRESS",
      yours: "this-session",
    });
    const created = await sandbox.run(
      "new",
      "fresh",
      "A fresh task",
      "--json",
      "--fields",
      "id,situation",
    );
    expect(created.json<Record<string, unknown>>()).toEqual({
      id: "fresh",
      situation: "ready",
    });
  });

  it("refuses a key no document has before anything is written, an empty list, and --fields without --json", async () => {
    sandbox = await treeSandbox(FIELDS_TREE);
    const unknown = await sandbox.session("s1")(
      "claim",
      "free",
      "--json",
      "--fields",
      "id,nope",
    );
    expect(unknown.code).toBe(ExitCode.Usage);
    expect(envelope(unknown).error.details).toMatchObject({ field: "nope" });
    expect(
      collection(await sandbox.run("list", "--working", "--json")).count,
    ).toBe(0);
    expect((await sandbox.run("ready", "--json", "--fields", " , ")).code).toBe(
      ExitCode.Usage,
    );
    const human = await sandbox.run("ready", "--fields", "id");
    expect(human.code).toBe(ExitCode.Usage);
    expect(human.stderr).toContain("--json");
    // A command whose document is no task object does not take the flag.
    expect((await sandbox.run("actors", "--json", "--fields", "id")).code).toBe(
      ExitCode.Usage,
    );
  });
});

describe("custom fields", () => {
  const CUSTOM = {
    review_ticket: "QA-417",
    estimate_days: 3,
    tags: ["api", "auth"],
  };
  const TREE: TreeSpec = {
    tasks: { ticketed: { extra: CUSTOM }, plain: {} },
  };

  it("carries the project's own frontmatter keys as custom_fields, absent when there are none", async () => {
    sandbox = await treeSandbox(TREE);
    const shown = (
      await sandbox.run("show", "ticketed", "--json")
    ).json<ShowJson>();
    expect(shown.custom_fields).toEqual(CUSTOM);
    expect(Object.keys(shown.custom_fields ?? {})).toEqual([
      "review_ticket",
      "estimate_days",
      "tags",
    ]);
    const keys = Object.keys(shown);
    expect(keys.indexOf("custom_fields")).toBe(keys.indexOf("updated") + 1);
    const bare = (
      await sandbox.run("show", "plain", "--json")
    ).json<ShowJson>();
    expect("custom_fields" in bare).toBe(false);

    // Rows of a collection, through --fields: the key only where the file has keys.
    const listed = (
      await sandbox.run("list", "--json", "--fields", "id,custom_fields")
    ).json<CollectionJson<Record<string, unknown>>>();
    expect(
      [...listed.tasks].sort((a, b) =>
        String(a.id).localeCompare(String(b.id)),
      ),
    ).toEqual([{ id: "plain" }, { id: "ticketed", custom_fields: CUSTOM }]);

    // A transition keeps them in the file and returns them.
    const assigned = (
      await sandbox.run("assign", "ticketed", "alice", "--json")
    ).json<ShowJson>();
    expect(assigned.custom_fields).toEqual(CUSTOM);
    expect(
      (await sandbox.run("show", "ticketed", "--json")).json<ShowJson>()
        .custom_fields,
    ).toEqual(CUSTOM);
  });

  it("prints them with the fields in show and resume, as the file spells them", async () => {
    sandbox = await treeSandbox(TREE);
    const shown = plain((await sandbox.run("show", "ticketed")).stdout);
    // A block of their own after the fields, so a key named like a field is
    // never taken for one.
    expect(shown).toMatch(
      /\n {2}custom fields\n {4}review_ticket +QA-417\n {4}estimate_days +3\n {4}tags +\[api, auth\]\n/,
    );
    expect(shown.indexOf("custom fields")).toBeGreaterThan(
      shown.indexOf("  path "),
    );
    const resumed = plain((await sandbox.run("resume", "ticketed")).stdout);
    expect(resumed).toMatch(/\n {2}custom fields\n {4}review_ticket +QA-417\n/);
    expect(resumed).toMatch(/ {4}tags +\[api, auth\]\n/);
    expect(plain((await sandbox.run("show", "plain")).stdout)).not.toContain(
      "review_ticket",
    );
  });

  it("spells a number JSON cannot carry as YAML does", async () => {
    sandbox = await treeSandbox({ tasks: { metered: {} } });
    const file = ".tasks/metered/task.md";
    await sandbox.write(
      file,
      (await sandbox.read(file)).replace(
        "\n---\n\n",
        "\nquota: .inf\nmeasurement: .nan\nsamples: [null, -.inf]\n---\n\n",
      ),
    );
    const shown = (
      await sandbox.run("show", "metered", "--json")
    ).json<ShowJson>();
    expect(shown.custom_fields).toEqual({
      quota: ".inf",
      measurement: ".nan",
      samples: [null, "-.inf"],
    });
    const text = plain((await sandbox.run("show", "metered")).stdout);
    expect(text).toMatch(/quota +\.inf\n/);
    expect(text).toMatch(/samples +\[null, -\.inf\]\n/);
  });
});
