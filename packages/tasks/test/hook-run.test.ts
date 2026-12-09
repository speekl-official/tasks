import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { stripVTControlCharacters } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  SESSION_START_BUDGET,
  SESSION_START_FIELDS,
  fitDocument,
  moreNotPrinted,
} from "../src/commands/hook-run.js";
import type * as CheckModule from "../src/core/check.js";
import { installedHookForms } from "../src/core/hooks.js";
import type { CollectionJson } from "../src/core/types.js";
import { ACTOR_ENV } from "../src/core/types.js";
import { FIXTURE_TIME } from "./fixtures.js";
import type { TreeSpec } from "./fixtures.js";
import type { CliResult, Sandbox } from "./helpers.js";
import { treeSandbox } from "./helpers.js";

/**
 * `tasks hooks run <Event>`: what an installed hook runs. The harness hands
 * a hook its input as JSON on standard input; everything the hook does with
 * it is the CLI's, so these tests are the hooks' tests.
 */

let sandbox: Sandbox | undefined;

/**
 * The checks run as they are, unless a test says the report cannot be made:
 * nothing in a tree makes `checkTree` throw, so the one test of the line a
 * session start prints then has to.
 */
const checks = vi.hoisted(() => ({ fail: false }));
vi.mock("../src/core/check.js", async (importOriginal) => {
  const actual = await importOriginal<typeof CheckModule>();
  return {
    ...actual,
    checkTree: (...args: Parameters<typeof actual.checkTree>) =>
      checks.fail
        ? Promise.reject(new Error("the report could not be made"))
        : actual.checkTree(...args),
  };
});

afterEach(async () => {
  checks.fail = false;
  await sandbox?.cleanup();
  sandbox = undefined;
});

/** Run a hook as the harness does: its input on standard input. */
function hook(
  box: Sandbox,
  event: string,
  input: unknown,
  options: {
    argv?: string[];
    env?: Record<string, string | undefined>;
    cwd?: string;
  } = {},
): Promise<CliResult> {
  vi.spyOn(process, "stdin", "get").mockReturnValue(
    Readable.from([
      Buffer.from(
        typeof input === "string" ? input : JSON.stringify(input),
        "utf8",
      ),
    ]) as unknown as typeof process.stdin,
  );
  return box.runWith(
    {
      env: { [ACTOR_ENV]: "agent", ...options.env },
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    },
    "hooks",
    "run",
    event,
    ...(options.argv ?? []),
  );
}

const SCRIPT = ".tasks/checks/landing.mjs";

/** Its pull request is merged when a task names one; each run leaves a mark. */
const CHECK = `import fs from "node:fs";
const tasks = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync("check-runs.log", "ran\\n");
for (const task of tasks) {
  const pr = task.custom_fields?.pr;
  if (pr !== undefined) console.log(task.id + "\\tmerged as abc123 (#" + pr + ")");
}
`;

const TREE: TreeSpec = {
  actors: { alice: "maintainer", agent: null },
  events: {
    landing: {
      description: "a person merges the change",
      check: `node ${SCRIPT}`,
    },
  },
  tasks: {
    mine: {
      status: "IN_PROGRESS",
      claimed_by: "agent",
      claimed_session: "s1",
      state: true,
    },
    inbox: { assignee: "agent" },
    merged: { waits: { for: "landing", by: "alice" }, extra: { pr: 12 } },
    asked: { waits: { for: "landing", by: "agent" } },
    free: {},
  },
};

async function tree(spec: TreeSpec = TREE): Promise<Sandbox> {
  const box = await treeSandbox(spec);
  await box.write(SCRIPT, CHECK);
  return box;
}

/** A session start's output: its line of facts, the document, the report. */
function parts(stdout: string): {
  note: string;
  document: CollectionJson;
  report: string[];
} {
  const lines = stdout.trimEnd().split("\n");
  const end = lines.indexOf("}");
  return {
    note: lines[0] ?? "",
    document: JSON.parse(lines.slice(1, end + 1).join("\n")) as CollectionJson,
    report: lines.slice(end + 1),
  };
}

describe("hooks run SessionStart", () => {
  it("prints the entry step: what is on the actor, then which awaited events have happened", async () => {
    sandbox = await tree();
    const result = await hook(sandbox, "SessionStart", {
      session_id: "s1",
      hook_event_name: "SessionStart",
    });
    expect({ code: result.code, stderr: result.stderr }).toEqual({
      code: 0,
      stderr: "",
    });
    const { note, document, report } = parts(result.stdout);

    // A line of facts that names both commands, so neither is run again.
    expect(note).toMatch(
      new RegExp(
        `^Your tasks in this tree \\(tasks mine --json --fields ${SESSION_START_FIELDS.join(",")}\\): the entry step, already run`,
      ),
    );
    expect(note).toContain("tasks events check --every 12h --brief");

    // The document `mine --json --fields …` gives, for this session.
    const listed = await sandbox.runWith(
      { env: { [ACTOR_ENV]: "agent" } },
      "mine",
      "--json",
      "--fields",
      SESSION_START_FIELDS.join(","),
      "--session",
      "s1",
    );
    expect(document).toEqual(listed.json<CollectionJson>());
    expect(document.tasks.map((task) => [task.id, task.yours])).toEqual([
      ["mine", "this-session"],
      ["inbox", "inbox"],
      ["asked", "expected"],
    ]);
    expect(document.tasks[2]).toMatchObject({
      waits: { for: "landing", by: "agent", since: FIXTURE_TIME },
    });

    // One line for the wait whose event has happened, a count for the rest.
    expect(report).toEqual([
      "merged: landing happened: merged as abc123 (#12)",
      "1 wait still open",
    ]);
  });

  it("exports the session and the actor for every later command of the harness", async () => {
    sandbox = await tree();
    const envFile = path.join(sandbox.root, "claude-env");
    await fs.writeFile(envFile, "export OTHER=1\n");
    const run = () =>
      hook(
        sandbox!,
        "SessionStart",
        { session_id: "00893aaf-19fa-41d2" },
        { env: { CLAUDE_ENV_FILE: envFile } },
      );
    expect((await run()).code).toBe(0);
    // Appended, as the harness asks, and a second start appends again.
    expect(await fs.readFile(envFile, "utf8")).toBe(
      "export OTHER=1\nexport TASKS_SESSION=00893aaf-19fa-41d2\nexport TASKS_ACTOR=agent\n",
    );
    // The session is the hook's own: its heartbeat is left in the tree.
    expect(
      await sandbox.exists(".tasks/.locks/sessions/00893aaf-19fa-41d2"),
    ).toBe(true);
  });

  it("takes for a session only what is a session token, and does nothing without one", async () => {
    sandbox = await tree();
    const envFile = path.join(sandbox.root, "claude-env");
    for (const input of [
      { session_id: "x; rm -rf ~" },
      { session_id: "$(id)" },
      { session_id: 7 },
      {},
      "not json",
      "",
    ]) {
      for (const argv of [[], ["--json"]]) {
        const result = await hook(sandbox, "SessionStart", input, {
          argv,
          env: { CLAUDE_ENV_FILE: envFile },
        });
        // No entry step, no export, no heartbeat, and no check runs.
        expect({ input, argv, ...result }).toMatchObject({
          input,
          argv,
          code: 0,
          stdout: argv.length === 0 ? "" : "{}\n",
          stderr: "",
        });
      }
    }
    expect(await sandbox.exists(envFile)).toBe(false);
    expect(await sandbox.exists(".tasks/.locks/sessions")).toBe(false);
    expect(await sandbox.exists("check-runs.log")).toBe(false);
  });

  it("keeps to a check's last run, so a second start does not run the project's command again", async () => {
    sandbox = await tree();
    const first = await hook(sandbox, "SessionStart", { session_id: "s1" });
    const second = await hook(sandbox, "SessionStart", { session_id: "s1" });
    expect(parts(second.stdout).report).toEqual(parts(first.stdout).report);
    expect(await sandbox.read("check-runs.log")).toBe("ran\n");
    // Unless the line says another age.
    await hook(
      sandbox,
      "SessionStart",
      { session_id: "s1" },
      {
        argv: ["--check-every", "0m"],
      },
    );
    expect(await sandbox.read("check-runs.log")).toBe("ran\nran\n");
  });

  it("leaves the report out with --no-check, says the hook's configuration did, and no command of the project runs", async () => {
    sandbox = await tree();
    const result = await hook(
      sandbox,
      "SessionStart",
      { session_id: "s1" },
      {
        argv: ["--no-check"],
      },
    );
    const { note, report } = parts(result.stdout);
    // In its own words, so it is not taken for the line of an older hook.
    expect(note).toMatch(
      / The hook's configuration leaves the checks of events out of this session start \(--no-check\), so nothing here says which awaited events have happened: tasks events check runs the checks\.$/,
    );
    expect(note).not.toContain("--every");
    expect(report).toEqual([]);
    expect(await sandbox.exists("check-runs.log")).toBe(false);
  });

  it("names the age of a kept check the line gives, in its note and in the line of lines left out", async () => {
    const waiting: TreeSpec["tasks"] = {};
    for (let at = 0; at < 60; at += 1) {
      waiting[`merged-${String(at).padStart(2, "0")}`] = {
        waits: { for: "landing", by: "alice" },
        extra: { pr: at },
      };
    }
    sandbox = await tree({ ...TREE, tasks: { ...TREE.tasks, ...waiting } });
    await sandbox.write(
      ".tasks/broken/task.md",
      "---\ntitle: [unclosed\n---\n",
    );
    const result = await hook(
      sandbox,
      "SessionStart",
      { session_id: "s1" },
      { argv: ["--check-every", "2d"] },
    );
    const { note, report } = parts(result.stdout);
    expect(note).toContain("tasks events check --every 2d --brief");
    expect(note).not.toContain("12h");
    expect(report.at(-3)).toMatch(
      /^\d+ more lines of the report are not printed here: tasks events check --every 2d --brief prints them all\.$/,
    );
    // The closing lines are printed, cut or not: the count of the waits
    // still open and the one on manifests that could not be read.
    expect(report.at(-2)).toMatch(/^\d+ waits? still open$/);
    expect(report.at(-1)).toContain("1 task manifest could not be read");
    const left = Number(/^(\d+) more/.exec(report.at(-3)!)![1]);
    const happened = report.filter((line) => line.includes(" happened: "));
    // Sixty merged here and the one of the tree, printed or counted.
    expect(happened.length + left).toBe(61);
    expect(report.join("\n").length).toBeLessThanOrEqual(1500);
  });

  it("says so in one line where the report of the checks could not be made, and still prints the entry step", async () => {
    sandbox = await tree();
    checks.fail = true;
    const result = await hook(sandbox, "SessionStart", { session_id: "s1" });
    expect({ code: result.code, stderr: result.stderr }).toEqual({
      code: 0,
      stderr: "",
    });
    const { document, report } = parts(result.stdout);
    expect(document.tasks.length).toBeGreaterThan(0);
    expect(report).toEqual([
      "The report of tasks events check could not be made here: tasks events check shows why.",
    ]);
  });

  it("refuses an age it cannot read as a usage error, before it does anything", async () => {
    sandbox = await tree();
    const envFile = path.join(sandbox.root, "claude-env");
    const result = await hook(
      sandbox,
      "SessionStart",
      { session_id: "s1" },
      { argv: ["--check-every", "soon"], env: { CLAUDE_ENV_FILE: envFile } },
    );
    expect({ code: result.code, stdout: result.stdout }).toEqual({
      code: 2,
      stdout: "",
    });
    expect(result.stderr).toContain('Invalid --check-every "soon"');
    expect(await sandbox.exists(envFile)).toBe(false);
    expect(await sandbox.exists(".tasks/.locks/sessions")).toBe(false);
    expect(await sandbox.exists("check-runs.log")).toBe(false);
  });

  it("prints nothing after the document where no task waits, and in a tree that declares no events", async () => {
    for (const spec of [
      { ...TREE, tasks: { inbox: { assignee: "agent" } } },
      { tasks: { inbox: { assignee: "agent" } } },
    ] as TreeSpec[]) {
      const box = await tree(spec);
      const result = await hook(box, "SessionStart", { session_id: "s1" });
      expect(result.code).toBe(0);
      const { note, document, report } = parts(result.stdout);
      expect(note).toContain("tasks events check --every 12h --brief");
      expect(document.tasks.map((task) => task.id)).toEqual(["inbox"]);
      expect(report).toEqual([]);
      await box.cleanup();
    }
  });

  it("never fails a session: nothing printed and exit 0 where there is no tree, or one it cannot read", async () => {
    sandbox = await treeSandbox({});
    const outside = await hook(
      sandbox,
      "SessionStart",
      { session_id: "s1" },
      { cwd: sandbox.root },
    );
    expect(outside).toMatchObject({ code: 0, stdout: "", stderr: "" });

    await sandbox.write(".tasks/config.yml", "version: 2\nnot_a_key: 1\n");
    for (const event of ["SessionStart", "PostToolUse", "Stop", "SessionEnd"]) {
      const result = await hook(sandbox, event, { session_id: "s1" });
      expect({ event, code: result.code, stdout: result.stdout }).toEqual({
        event,
        code: 0,
        stdout: "",
      });
    }
  });

  it("answers in the harness's JSON form with --json", async () => {
    sandbox = await tree();
    const plain = await hook(sandbox, "SessionStart", { session_id: "s1" });
    const json = await hook(
      sandbox,
      "SessionStart",
      { session_id: "s1" },
      {
        argv: ["--json"],
      },
    );
    expect(json.code).toBe(0);
    expect(json.json()).toEqual({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: plain.stdout.trimEnd(),
      },
    });
    // Nothing to say is still one document.
    await sandbox.write(".tasks/config.yml", "version: 2\nnot_a_key: 1\n");
    const none = await hook(
      sandbox,
      "SessionStart",
      { session_id: "s1" },
      {
        argv: ["--json"],
      },
    );
    expect({ code: none.code, json: none.json() }).toEqual({
      code: 0,
      json: {},
    });
  });
});

describe("what a session start has room for", () => {
  const row = (at: number, text: string) => ({
    id: `task-${String(at).padStart(3, "0")}`,
    title: `Task ${at}`,
    yours: "inbox",
    last_entry: { time: FIXTURE_TIME, actor: "alice", text },
  });
  const collection = (count: number, text: string) => ({
    scope: null,
    projects: [],
    count,
    tasks: Array.from({ length: count }, (_, at) => row(at, text)),
    malformed: [],
    unavailable: [],
  });

  it("prints the document as mine does when it fits", () => {
    const document = collection(3, "assign: bob");
    expect(fitDocument(document, 5000)).toEqual({
      text: JSON.stringify(document, null, 2),
      left: 0,
      omitted: { malformed: 0, unavailable: 0, projects: 0 },
    });
  });

  it("puts each row on a line when that makes it fit: the same document, fewer characters", () => {
    const document = collection(12, "assign: bob");
    const pretty = JSON.stringify(document, null, 2);
    const fitted = fitDocument(document, pretty.length - 1);
    expect(fitted.left).toBe(0);
    expect(fitted.text.length).toBeLessThan(pretty.length);
    expect(JSON.parse(fitted.text)).toEqual(document);
    expect(fitted.text.split("\n")).toHaveLength(12 + 9);
  });

  it("cuts the last entries short, then keeps the first rows that fit and says how many are left", () => {
    const document = collection(40, "x".repeat(600));
    const fitted = fitDocument(document, 4000);
    expect(fitted.text.length).toBeLessThanOrEqual(4000);
    const shown = JSON.parse(fitted.text) as ReturnType<typeof collection>;
    // The rows printed are the first ones, and the count is theirs.
    expect(shown.count).toBe(shown.tasks.length);
    expect(shown.tasks.map((task) => task.id)).toEqual(
      document.tasks.slice(0, shown.count).map((task) => task.id),
    );
    expect(shown.count).toBeGreaterThan(5);
    expect(fitted.left).toBe(40 - shown.count);
    expect(shown.tasks[0]!.last_entry.text).toBe(`${"x".repeat(160)}…`);
  });

  it("cuts the lists beside the rows to their first entries, the longest first, before a row goes", () => {
    const document = {
      ...collection(3, "assign: bob"),
      projects: ["backend", "frontend"],
      malformed: Array.from({ length: 100 }, (_, at) => ({
        path: `/repo/.tasks/bad-${at}/task.md`,
        message: "status must be one of BACKLOG, TODO",
      })),
    };
    const fitted = fitDocument(document, 3000);
    expect(fitted.text.length).toBeLessThanOrEqual(3000);
    const shown = JSON.parse(fitted.text) as typeof document;
    expect(shown.tasks).toEqual(document.tasks);
    expect(shown.projects).toEqual(document.projects);
    expect(shown.malformed).toEqual(
      document.malformed.slice(0, shown.malformed.length),
    );
    expect(fitted).toMatchObject({
      left: 0,
      omitted: {
        malformed: 100 - shown.malformed.length,
        unavailable: 0,
        projects: 0,
      },
    });
    expect(shown.malformed.length).toBeGreaterThan(5);

    // And the rows go only once the lists are empty.
    const tight = fitDocument(document, 400);
    expect(tight.omitted).toEqual({
      malformed: 100,
      unavailable: 0,
      projects: 2,
    });
    expect(tight.left).toBeGreaterThan(0);
    expect(tight.text.length).toBeLessThanOrEqual(400);
  });

  it("holds a session start with a hundred malformed manifests inside what the harness passes on", async () => {
    sandbox = await tree();
    for (let at = 0; at < 100; at += 1) {
      await sandbox.write(
        `.tasks/bad-${String(at).padStart(3, "0")}/task.md`,
        "---\nstatus: WHAT\n---\n",
      );
    }
    for (const argv of [["--no-check"], []]) {
      const result = await hook(
        sandbox,
        "SessionStart",
        { session_id: "s1" },
        { argv },
      );
      expect(result.code).toBe(0);
      expect(result.stdout.length).toBeLessThanOrEqual(
        SESSION_START_BUDGET + 1,
      );
      const lines = result.stdout.trimEnd().split("\n");
      const end = lines.indexOf("}");
      const document = JSON.parse(
        lines.slice(1, end + 1).join("\n"),
      ) as CollectionJson;
      // Every task, and as many of the malformed as fit, then a line.
      expect(document.count).toBe(3);
      expect(lines[end + 1]).toBe(
        `${100 - document.malformed.length} more malformed manifests are not printed here, since a session start has room for the first ones only: tasks mine --json lists them all.`,
      );
      // Colour depends on the terminal the suite runs in; the words do not.
      expect(lines.slice(end + 2).map(stripVTControlCharacters)).toEqual(
        argv.length === 0
          ? [
              "merged: landing happened: merged as abc123 (#12)",
              "1 wait still open",
              "! 100 task manifests could not be read, so whether they wait is unknown: tasks validate names them",
            ]
          : [],
      );
    }
  });

  it("says how many were left out in number with the count", () => {
    expect(moreNotPrinted(1, "line of the report", "lines of the report")).toBe(
      "1 more line of the report is not printed here",
    );
    expect(moreNotPrinted(2, "line of the report", "lines of the report")).toBe(
      "2 more lines of the report are not printed here",
    );
    expect(moreNotPrinted(1, "task of yours", "of your tasks")).toBe(
      "1 more task of yours is not printed here",
    );
    expect(moreNotPrinted(3, "listed project", "listed projects")).toBe(
      "3 more listed projects are not printed here",
    );
  });

  it("says one more malformed manifest is not printed, in the singular, when one is left out", async () => {
    const malformed = async (count: number) => {
      sandbox = await tree();
      for (let at = 0; at < count; at += 1) {
        await sandbox.write(
          `.tasks/bad-${String(at).padStart(3, "0")}/task.md`,
          "---\nstatus: WHAT\n---\n",
        );
      }
      const result = await hook(
        sandbox,
        "SessionStart",
        { session_id: "s1" },
        { argv: ["--no-check"] },
      );
      const lines = result.stdout.trimEnd().split("\n");
      const end = lines.indexOf("}");
      const document = JSON.parse(
        lines.slice(1, end + 1).join("\n"),
      ) as CollectionJson;
      return { shown: document.malformed.length, after: lines.slice(end + 1) };
    };
    // As many as fit, learnt from a tree with more; then one more than that.
    const { shown } = await malformed(100);
    await sandbox!.cleanup();
    const { after } = await malformed(shown + 1);
    expect(after).toEqual([
      "1 more malformed manifest is not printed here, since a session start has room for the first ones only: tasks mine --json lists them all.",
    ]);
  });

  it("holds a session start with a long inbox inside what the harness passes on", async () => {
    const tasks: TreeSpec["tasks"] = {};
    for (let at = 0; at < 90; at += 1) {
      tasks[`inbox/item-${String(at).padStart(2, "0")}`] = {
        assignee: "agent",
        log: `## ${FIXTURE_TIME} alice\nassign: agent\n${"what to do, at length. ".repeat(12)}\n`,
      };
    }
    sandbox = await tree({ ...TREE, tasks: { ...TREE.tasks, ...tasks } });
    const result = await hook(sandbox, "SessionStart", { session_id: "s1" });
    expect(result.code).toBe(0);
    expect(result.stdout.length).toBeLessThanOrEqual(SESSION_START_BUDGET + 1);
    const lines = result.stdout.trimEnd().split("\n");
    const end = lines.indexOf("}");
    const document = JSON.parse(
      lines.slice(1, end + 1).join("\n"),
    ) as CollectionJson;
    // This session's claim first, as the entry step orders them.
    expect(document.tasks[0]).toMatchObject({
      id: "mine",
      yours: "this-session",
    });
    expect(document.count).toBe(document.tasks.length);
    expect(document.count).toBeLessThan(93);
    expect(lines[end + 1]).toBe(
      `${93 - document.count} more of your tasks are not printed here, since a session start has room for the first ones only: tasks mine --json --fields ${SESSION_START_FIELDS.join(",")} lists them all.`,
    );
    // The report still stands after it.
    expect(lines.slice(end + 2)).toEqual([
      "merged: landing happened: merged as abc123 (#12)",
      "1 wait still open",
    ]);
  });

  it("names the age it read, not the text typed, and stays inside the budget whatever was typed", async () => {
    sandbox = await tree({ actors: { agent: null }, tasks: {} });
    const typed = `${"0".repeat(10_000)}1h`;
    const result = await hook(
      sandbox,
      "SessionStart",
      { session_id: "s1" },
      { argv: ["--check-every", typed, "--json"] },
    );
    expect(result.code).toBe(0);
    const context = result.json<{
      hookSpecificOutput: { additionalContext: string };
    }>().hookSpecificOutput.additionalContext;
    expect(context.length).toBeLessThanOrEqual(SESSION_START_BUDGET);
    expect(context).toContain("tasks events check --every 1h --brief");
    expect(context).not.toContain("00");
    // The largest unit that holds the age whole.
    for (const [given, named] of [
      ["60m", "1h"],
      ["90m", "90m"],
      ["48h", "2d"],
      ["14d", "2w"],
    ]) {
      await sandbox.cleanup();
      sandbox = await tree({ actors: { agent: null }, tasks: {} });
      const start = await hook(
        sandbox,
        "SessionStart",
        { session_id: "s1" },
        { argv: ["--check-every", given!] },
      );
      expect(start.stdout, given).toContain(`--every ${named} --brief`);
    }
  });

  it("cuts a last entry by characters, never inside one, and keeps the whole output inside the budget", async () => {
    const tasks: TreeSpec["tasks"] = {};
    // The 160th character of each entry's text is one of two UTF-16 units.
    const text = `${"a".repeat(154)}${"\u{1F600}".repeat(200)}`;
    for (let at = 0; at < 40; at += 1) {
      tasks[`inbox/item-${String(at).padStart(2, "0")}`] = {
        assignee: "agent",
        log: `## ${FIXTURE_TIME} alice\nnote\n${text}\n`,
      };
    }
    sandbox = await tree({ ...TREE, tasks: { ...TREE.tasks, ...tasks } });
    const result = await hook(
      sandbox,
      "SessionStart",
      { session_id: "s1" },
      { argv: ["--json"] },
    );
    expect(result.code).toBe(0);
    // No lone half of a pair, escaped or not, in what the harness reads.
    expect(result.stdout).not.toMatch(/\\ud83d(?!\\ude00)/i);
    const context = result.json<{
      hookSpecificOutput: { additionalContext: string };
    }>().hookSpecificOutput.additionalContext;
    expect(context.length).toBeLessThanOrEqual(SESSION_START_BUDGET);
    const lone =
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(lone.test(context)).toBe(false);
    const { document } = parts(context);
    const cut = document.tasks
      .map((task) => (task.last_entry as { text: string } | null)?.text ?? "")
      .filter((entry) => entry.endsWith("…"));
    expect(cut.length).toBeGreaterThan(0);
    for (const entry of cut) {
      expect(Array.from(entry)).toHaveLength(161);
      expect(entry).toContain("\u{1F600}…");
    }
  });
});

describe("hooks run PostToolUse", () => {
  it("leaves the session's heartbeat, in this tree and the ones it lists, and prints nothing", async () => {
    sandbox = await tree({ ...TREE, projects: { backend: "../backend" } });
    await sandbox.project("backend", "../backend", {});
    const result = await hook(sandbox, "PostToolUse", {
      session_id: "s7",
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
    });
    expect(result).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(await sandbox.exists(".tasks/.locks/sessions/s7")).toBe(true);
    expect(await sandbox.exists("../backend/.tasks/.locks/sessions/s7")).toBe(
      true,
    );
    // Without a session there is nothing to keep alive.
    const none = await hook(sandbox, "PostToolUse", {});
    expect(none).toMatchObject({ code: 0, stdout: "" });
  });
});

describe("hooks run Stop", () => {
  const CLAIMED: TreeSpec = {
    actors: { agent: null },
    tasks: {
      worked: {
        status: "IN_PROGRESS",
        claimed_by: "agent",
        claimed_session: "s1",
      },
    },
  };

  it("exits 4 with the instruction and the violations on stderr when a claimed task has no state.md", async () => {
    sandbox = await treeSandbox(CLAIMED);
    const result = await hook(sandbox, "Stop", { session_id: "s1" });
    // The one code the hook's line turns into the harness's refusal.
    expect(result.code).toBe(4);
    expect(result.stdout).toBe("");
    const [first, ...rest] = result.stderr.trimEnd().split("\n");
    expect(first).toBe(
      "A claimed task has no state.md. Write its resume point (tasks state <task>), or pause, hand off or finish it, before ending the turn:",
    );
    expect(JSON.parse(rest.join("\n"))).toMatchObject({
      ok: false,
      session: "s1",
      violations: [{ id: "worked", kind: "missing-state" }],
    });
    // Nothing in it that the harness would take for a missing script.
    expect(result.stderr).not.toMatch(/no such file|can't open/i);
  });

  it("lets the turn end, silently, when the input names no session, even with a claim that has none", async () => {
    sandbox = await treeSandbox({
      actors: { agent: null },
      tasks: { worked: { status: "IN_PROGRESS", claimed_by: "agent" } },
    });
    for (const input of [{}, "", { session_id: "x; rm -rf ~" }]) {
      for (const argv of [[], ["--json"]]) {
        const result = await hook(sandbox, "Stop", input, { argv });
        expect({ input, argv, ...result }).toMatchObject({
          input,
          argv,
          code: 0,
          stdout: argv.length === 0 ? "" : "{}\n",
          stderr: "",
        });
      }
    }
    expect(await sandbox.exists(".tasks/.locks/sessions")).toBe(false);
  });

  it("lets the turn end, silently, once the resume point is there or the claim is another session's", async () => {
    sandbox = await treeSandbox(CLAIMED);
    const other = await hook(sandbox, "Stop", { session_id: "s2" });
    expect(other).toMatchObject({ code: 0, stdout: "", stderr: "" });
    await sandbox.write(".tasks/worked/state.md", "## Done\n\nnothing yet\n");
    const fine = await hook(sandbox, "Stop", { session_id: "s1" });
    expect(fine).toMatchObject({ code: 0, stdout: "" });
  });

  it("shows a warning to the person and stops nothing", async () => {
    sandbox = await treeSandbox({
      actors: { agent: null },
      tasks: {
        worked: {
          status: "IN_PROGRESS",
          claimed_by: "agent",
          claimed_session: "s1",
          claimed_at: "2026-06-01T00:00:00Z",
          state: true,
        },
      },
    });
    // The resume point is older than the claim: stale, not missing.
    await sandbox.age(".tasks/worked/state.md", 60 * 24 * 400);
    const result = await hook(sandbox, "Stop", { session_id: "s1" });
    expect(result.code).toBe(0);
    const message = (JSON.parse(result.stdout) as { systemMessage: string })
      .systemMessage;
    expect(message).toContain("worked");
    expect(Object.keys(JSON.parse(result.stdout) as object)).toEqual([
      "systemMessage",
    ]);
  });

  it("answers with the harness's decision under --json, and exit 0", async () => {
    sandbox = await treeSandbox(CLAIMED);
    const result = await hook(
      sandbox,
      "Stop",
      { session_id: "s1" },
      {
        argv: ["--json"],
      },
    );
    expect(result.code).toBe(0);
    const decision = result.json<{ decision: string; reason: string }>();
    expect(decision.decision).toBe("block");
    expect(decision.reason).toContain("A claimed task has no state.md.");
    expect(decision.reason).toContain('"id": "worked"');
    await sandbox.write(".tasks/worked/state.md", "## Done\n\nnothing yet\n");
    const fine = await hook(
      sandbox,
      "Stop",
      { session_id: "s1" },
      {
        argv: ["--json"],
      },
    );
    expect(fine.json()).toEqual({});
  });
});

describe("hooks run SessionEnd", () => {
  it("marks the session ended, so its claims are the next session's to take over", async () => {
    sandbox = await treeSandbox({
      actors: { agent: null },
      tasks: {
        worked: {
          status: "IN_PROGRESS",
          claimed_by: "agent",
          claimed_session: "s1",
          state: true,
        },
      },
    });
    const result = await hook(sandbox, "SessionEnd", {
      session_id: "s1",
      hook_event_name: "SessionEnd",
      reason: "clear",
    });
    expect(result).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(await sandbox.read(".tasks/.locks/sessions/s1")).toBe("ended\n");
    const mine = await sandbox.runWith(
      { env: { [ACTOR_ENV]: "agent" } },
      "mine",
      "--json",
      "--session",
      "s2",
    );
    expect(mine.json<CollectionJson>().tasks[0]).toMatchObject({
      id: "worked",
      yours: "orphaned",
    });
  });
});

describe("hooks run", () => {
  it("refuses an event that is none of the four as a usage error", async () => {
    sandbox = await treeSandbox({});
    const result = await hook(
      sandbox,
      "PreToolUse",
      {},
      {
        argv: ["--json"],
      },
    );
    expect(result.code).toBe(2);
    expect(
      result.json<{ error: { code: string; details: object } }>().error,
    ).toMatchObject({
      code: "USAGE",
      details: {
        field: "event",
        value: "PreToolUse",
        events: ["SessionStart", "PostToolUse", "Stop", "SessionEnd"],
      },
    });
  });
});

describe("the form a tasks hook is written in", () => {
  it("tells a hook that runs the command from one an older version wrote", async () => {
    sandbox = await treeSandbox({});
    const settings = (hooks: Record<string, string[]>) =>
      sandbox!.write(
        ".claude/settings.json",
        JSON.stringify({
          hooks: Object.fromEntries(
            Object.entries(hooks).map(([event, commands]) => [
              event,
              commands.map((command) => ({
                hooks: [{ type: "command", command }],
              })),
            ]),
          ),
        }),
      );
    expect(await installedHookForms(sandbox.dir)).toEqual({
      run: [],
      legacy: [],
    });

    await settings({
      SessionStart: [
        'sid=$(jq -r .session_id); mine=$(TASKS_ACTOR=agent tasks mine --json --session "$sid" 2>/dev/null) && printf \'%s\\n\' "$mine"; exit 0',
      ],
      PostToolUse: [
        "echo before",
        'TASKS_ACTOR=agent ./node_modules/.bin/tasks heartbeat --session "$(jq -r .session_id)" >/dev/null 2>&1; exit 0',
      ],
      Stop: [
        "TASKS_ACTOR=agent tasks hooks run Stop; [ $? -eq 4 ] && exit 2; exit 0",
      ],
      SessionEnd: [
        "TASKS_ACTOR=agent npx @speekl/tasks hooks run SessionEnd; exit 0",
      ],
      // Another tool's hook that happens to name a file of ours.
      PreToolUse: ["cat .tasks/README.md"],
    });
    expect(await installedHookForms(sandbox.dir)).toEqual({
      run: ["Stop", "SessionEnd"],
      legacy: ["SessionStart", "PostToolUse"],
    });

    // A file that does not read holds none, for a command that only reads.
    await sandbox.write(".claude/settings.json", "{ not json");
    expect(await installedHookForms(sandbox.dir)).toEqual({
      run: [],
      legacy: [],
    });
  });
});
