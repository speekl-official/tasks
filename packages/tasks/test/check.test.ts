import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import { CHECK_MEMO_FILENAME, writingOf } from "../src/core/check.js";
import type { CheckJson, TaskWithDerivedJson } from "../src/core/types.js";
import { ACTOR_ENV, LOCKS_DIRNAME } from "../src/core/types.js";
import { FIXTURE_TIME } from "./fixtures.js";
import type { TreeSpec } from "./fixtures.js";
import type { CliResult, Sandbox } from "./helpers.js";
import { PLAIN_TERMINAL_ENV, treeSandbox } from "./helpers.js";

/**
 * `tasks events check`: with the session-start hook that prints its report,
 * the one command that runs anything from the tree. An event's check is a
 * command of the repository; the checks here are small Node scripts, started
 * as a project would start its own.
 */

interface ErrorJson {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

let sandbox: Sandbox | undefined;

afterEach(async () => {
  await sandbox?.cleanup();
  sandbox = undefined;
});

function feedStdin(text: string): void {
  vi.spyOn(process, "stdin", "get").mockReturnValue(
    Readable.from([
      Buffer.from(text, "utf8"),
    ]) as unknown as typeof process.stdin,
  );
}

function as(box: Sandbox, actor: string) {
  return (...argv: string[]): Promise<CliResult> =>
    box.runWith({ env: { [ACTOR_ENV]: actor } }, ...argv);
}

/** Where a check of these tests is written, and how `config.yml` names it. */
const SCRIPT = ".tasks/checks/landing.mjs";
const COMMAND = `node ${SCRIPT}`;

/** One line for each run of the script: the ids it was given. */
const RUNS = "check-runs.log";

/** The tasks the last run was given, as it read them. */
const GIVEN = "check-given.json";

/**
 * A check: it counts its run, keeps what it was given, and then does what
 * `body` says with `tasks`, the waiting tasks as it read them.
 */
function check(body: string): string {
  return `import fs from "node:fs";
const tasks = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync(${JSON.stringify(RUNS)}, tasks.map((task) => task.id).join(",") + "\\n");
fs.writeFileSync(${JSON.stringify(GIVEN)}, JSON.stringify(tasks));
${body}
`;
}

/** The pull request of a task is merged when the task names one. */
const MERGED = check(`for (const task of tasks) {
  const pr = task.custom_fields?.pr;
  if (pr !== undefined) console.log(task.id + "\\tmerged as abc123 (#" + pr + ")");
}`);

const TREE: TreeSpec = {
  actors: { alice: "maintainer", agent: null },
  events: {
    landing: {
      description: "a person merges the change",
      check: COMMAND,
    },
    answer: "a person answers outside the tree",
  },
  tasks: {
    merged: {
      status: "PAUSED",
      state: true,
      waits: { for: "landing", by: "alice" },
      extra: { branch: "feature-x", pr: 12 },
    },
    pending: {
      waits: { for: "landing", by: "alice" },
      extra: { branch: "feature-y" },
    },
    asked: { waits: { for: "answer", by: "alice" } },
    free: {},
  },
};

async function checked(spec: TreeSpec = TREE, script = MERGED) {
  const box = await treeSandbox(spec);
  await box.write(SCRIPT, script);
  return box;
}

/** How many times the script has run. */
async function runs(box: Sandbox): Promise<number> {
  if (!(await box.exists(RUNS))) return 0;
  return (await box.read(RUNS)).trimEnd().split("\n").length;
}

async function report(run: Promise<CliResult>): Promise<CheckJson> {
  const result = await run;
  expect(result.code, result.stderr).toBe(0);
  return result.json<CheckJson>();
}

/** What the report says of each wait: `[event, id, happened, evidence]`. */
function verdicts(result: CheckJson) {
  return result.events.flatMap((event) =>
    event.waiting.map((wait) => [
      event.event,
      wait.id,
      wait.happened,
      wait.evidence,
    ]),
  );
}

/** Every file of the tree with its content, the transient `.locks/` aside. */
async function treeFiles(box: Sandbox): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.name === LOCKS_DIRNAME) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else
        out[path.relative(box.tasksDir, full)] = await fs.readFile(
          full,
          "utf8",
        );
    }
  };
  await walk(box.tasksDir);
  return out;
}

const MEMO = `.tasks/${LOCKS_DIRNAME}/${CHECK_MEMO_FILENAME}`;

describe("tasks events check", () => {
  it("runs an event's check once and reports which of its waiting tasks' event has happened, with the evidence", async () => {
    sandbox = await checked();
    const before = await treeFiles(sandbox);
    const result = await report(
      as(sandbox, "agent")("events", "check", "--json"),
    );

    expect(result.declared).toBe(true);
    expect(result.events.map((event) => event.event)).toEqual([
      "landing",
      "answer",
    ]);
    const [landing, answer] = result.events;
    expect(landing).toMatchObject({
      listed: true,
      description: "a person merges the change",
      rule: null,
      checked: true,
      check: { fresh: true, failure: null },
    });
    expect(landing!.check!.ran).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(landing!.waiting).toEqual([
      {
        id: "merged",
        title: "merged",
        situation: "pending",
        by: "alice",
        since: FIXTURE_TIME,
        happened: true,
        evidence: "merged as abc123 (#12)",
      },
      {
        id: "pending",
        title: "pending",
        situation: "pending",
        by: "alice",
        since: FIXTURE_TIME,
        happened: false,
        evidence: null,
      },
    ]);
    // An event without a check: its waits as recorded, nothing concluded.
    expect(answer).toMatchObject({ checked: false, check: null });
    expect(answer!.waiting).toEqual([
      {
        id: "asked",
        title: "asked",
        situation: "pending",
        by: "alice",
        since: FIXTURE_TIME,
        happened: null,
        evidence: null,
      },
    ]);
    expect(result).toMatchObject({ happened: 1, open: 2, failed: 0 });

    // One run, for the two tasks that wait for the event and no other.
    expect(await sandbox.read(RUNS)).toBe("merged,pending\n");
    // A check changes nothing in the tree: no transition, no entry, no field.
    expect(await treeFiles(sandbox)).toEqual(before);
  });

  it("gives the command the waiting tasks as task objects, with the wait and the project's own keys", async () => {
    sandbox = await checked();
    await report(as(sandbox, "agent")("events", "check", "--json"));
    const given = JSON.parse(
      await sandbox.read(GIVEN),
    ) as TaskWithDerivedJson[];
    const listed = (
      await as(sandbox, "agent")("list", "--event", "landing", "--json")
    ).json<{ tasks: TaskWithDerivedJson[] }>().tasks;
    // What `list --json` prints for the same tasks, under the same caller.
    expect(given).toEqual(listed);
    expect(given[0]).toMatchObject({
      id: "merged",
      situation: "pending",
      waits: { for: "landing", by: "alice", since: FIXTURE_TIME },
      custom_fields: { branch: "feature-x", pr: 12 },
    });
  });

  it("runs the command from the project root, whatever directory it is called from", async () => {
    sandbox = await checked(
      TREE,
      check(`fs.writeFileSync("check-cwd.txt", process.cwd());`),
    );
    await sandbox.write("src/deep/file.txt", "");
    const result = await sandbox.runWith(
      {
        env: { [ACTOR_ENV]: "agent" },
        cwd: path.join(sandbox.dir, "src/deep"),
      },
      "events",
      "check",
      "--json",
    );
    expect(result.code, result.stderr).toBe(0);
    expect(await sandbox.read("check-cwd.txt")).toBe(sandbox.dir);
  });

  it("includes a waiting task that another situation comes before", async () => {
    sandbox = await checked({
      ...TREE,
      tasks: {
        ...TREE.tasks,
        shelved: {
          status: "BACKLOG",
          waits: { for: "landing" },
          extra: { pr: 7 },
        },
      },
    });
    const result = await report(
      as(sandbox, "agent")("events", "check", "--json"),
    );
    expect(verdicts(result)).toContainEqual([
      "landing",
      "shelved",
      true,
      "merged as abc123 (#7)",
    ]);
  });

  it("takes the evidence as one line of text, and the first result for a task named twice", async () => {
    sandbox = await checked(
      TREE,
      check(
        `process.stdout.write("\\n  merged \\t  \\u001b[31mmerged\\u001b[0m as\\tabc123  \\r\\nmerged\\tagain\\n");`,
      ),
    );
    const result = await report(
      as(sandbox, "agent")("events", "check", "--json"),
    );
    expect(verdicts(result).slice(0, 2)).toEqual([
      ["landing", "merged", true, "merged as abc123"],
      ["landing", "pending", false, null],
    ]);
  });

  it("names the events to report: theirs alone, and only their checks run", async () => {
    sandbox = await checked();
    const agent = as(sandbox, "agent");
    const answer = await report(agent("events", "check", "answer", "--json"));
    expect(answer.events.map((event) => event.event)).toEqual(["answer"]);
    expect(await runs(sandbox)).toBe(0);
    const both = await report(
      agent("events", "check", "answer", "landing", "answer", "--json"),
    );
    expect(both.events.map((event) => event.event)).toEqual([
      "answer",
      "landing",
    ]);
    expect(await runs(sandbox)).toBe(1);
  });

  it("does not run the check of an event no task waits for", async () => {
    sandbox = await checked({
      ...TREE,
      tasks: { free: {}, done: { status: "DONE" } },
    });
    const agent = as(sandbox, "agent");
    expect(await report(agent("events", "check", "--json"))).toEqual({
      declared: true,
      events: [],
      happened: 0,
      open: 0,
      failed: 0,
      malformed: [],
    });
    const named = await report(agent("events", "check", "landing", "--json"));
    expect(named.events).toMatchObject([
      { event: "landing", checked: true, check: null, waiting: [] },
    ]);
    expect(await runs(sandbox)).toBe(0);
  });

  it("reports a wait for an event the list no longer has, which nothing checks", async () => {
    sandbox = await checked({
      ...TREE,
      events: { answer: "a person answers outside the tree" },
    });
    const agent = as(sandbox, "agent");
    const result = await report(agent("events", "check", "--json"));
    expect(
      result.events.map((event) => [event.event, event.listed, event.check]),
    ).toEqual([
      ["answer", true, null],
      ["landing", false, null],
    ]);
    expect(verdicts(result)).toEqual([
      ["answer", "asked", null, null],
      ["landing", "merged", null, null],
      ["landing", "pending", null, null],
    ]);
    expect(await runs(sandbox)).toBe(0);
    // It can be named although the list lacks it: tasks wait for it.
    expect(
      (await report(agent("events", "check", "landing", "--json"))).events,
    ).toHaveLength(1);
  });

  it("reads the local tree only: a listed project checks its own events", async () => {
    sandbox = await checked();
    await sandbox.project("backend", "../backend", {
      events: { landing: { check: "node nothing-here.mjs" } },
      tasks: { api: { waits: { for: "landing" } } },
    });
    const result = await report(
      as(sandbox, "agent")("events", "check", "--json"),
    );
    expect(verdicts(result).map(([, id]) => id)).toEqual([
      "merged",
      "pending",
      "asked",
    ]);
    expect(result.failed).toBe(0);
  });
});

describe("tasks events check --every", () => {
  it("keeps to the last run while it is young and covers every task that waits now", async () => {
    sandbox = await checked();
    const agent = as(sandbox, "agent");
    const first = await report(agent("events", "check", "--json"));
    expect(await runs(sandbox)).toBe(1);

    const kept = await report(
      agent("events", "check", "--every", "12h", "--json"),
    );
    expect(await runs(sandbox)).toBe(1);
    expect(verdicts(kept)).toEqual(verdicts(first));
    expect(kept.events[0]!.check).toEqual({
      ran: first.events[0]!.check!.ran,
      fresh: false,
      failure: null,
    });
    expect(kept).toMatchObject({ happened: 1, open: 2, failed: 0 });
  });

  it("runs again for a wait set since the last run, or ended and set again", async () => {
    // Each wait is set a second before the run that answers for it.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-28T10:00:00.100Z"));
    const tick = (seconds: number) =>
      vi.setSystemTime(
        new Date(Date.parse("2026-11-28T10:00:00.100Z") + seconds * 1000),
      );
    try {
      sandbox = await checked();
      const agent = as(sandbox, "agent");
      await report(agent("events", "check", "--every", "12h", "--json"));
      expect(await runs(sandbox)).toBe(1);

      // A third task starts to wait: the kept run says nothing of it.
      expect(
        (await agent("wait", "free", "landing", "-m", "ready for commit")).code,
      ).toBe(0);
      tick(1);
      const third = await report(
        agent("events", "check", "--every", "12h", "--json"),
      );
      expect(await runs(sandbox)).toBe(2);
      expect(third.events[0]!.check!.fresh).toBe(true);
      expect(verdicts(third).map(([, id]) => id)).toEqual([
        "merged",
        "pending",
        "free",
        "asked",
      ]);
      await report(agent("events", "check", "--every", "12h", "--json"));
      expect(await runs(sandbox)).toBe(2);

      // The same task and the same event, and another wait: its `since` differs.
      await agent("unwait", "pending", "-m", "alice: needs another round");
      await agent("wait", "pending", "landing", "--by", "alice", "-m", "again");
      tick(2);
      await report(agent("events", "check", "--every", "12h", "--json"));
      expect(await runs(sandbox)).toBe(3);

      // A wait that ended asks for nothing: the kept run still covers the rest.
      await agent("unwait", "free", "-m", "alice: dropped");
      const fewer = await report(
        agent("events", "check", "--every", "12h", "--json"),
      );
      expect(await runs(sandbox)).toBe(3);
      expect(fewer.events[0]!.check!.fresh).toBe(false);
      expect(verdicts(fewer).map(([, id]) => id)).toEqual([
        "merged",
        "pending",
        "asked",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs again for a wait set in the second of the last run: it may be another wait", async () => {
    // Timestamps carry seconds: a wait ended and set again within the
    // second of a run has the `since` of the wait that run answered for.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-28T10:00:00.100Z"));
    try {
      sandbox = await checked(
        TREE,
        check(`if (fs.existsSync("round")) console.log("free\\tfirst round");`),
      );
      const agent = as(sandbox, "agent");
      await sandbox.write("round", "");
      expect((await agent("wait", "free", "landing")).code).toBe(0);
      const first = await report(agent("events", "check", "--json"));
      expect(verdicts(first)).toContainEqual([
        "landing",
        "free",
        true,
        "first round",
      ]);
      expect((await agent("unwait", "free", "-m", "round ended")).code).toBe(0);
      await fs.rm(path.join(sandbox.dir, "round"));
      expect((await agent("wait", "free", "landing")).code).toBe(0);

      const second = await report(
        agent("events", "check", "--every", "12h", "--json"),
      );
      expect(await runs(sandbox)).toBe(2);
      expect(second.events[0]!.check!.fresh).toBe(true);
      expect(verdicts(second)).toContainEqual(["landing", "free", false, null]);

      // A second later the run stands for the waits set before it.
      vi.setSystemTime(new Date("2026-11-28T10:00:01.100Z"));
      const kept = await report(
        agent("events", "check", "--every", "12h", "--json"),
      );
      expect(await runs(sandbox)).toBe(3);
      vi.setSystemTime(new Date("2026-11-28T10:00:02.100Z"));
      await report(agent("events", "check", "--every", "12h", "--json"));
      expect(await runs(sandbox)).toBe(3);
      expect(kept.events[0]!.check!.fresh).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs again for a wait ended and set again after the clock was set back, before the clock catches up with the kept run and after", async () => {
    // A clock corrected backwards gives the second wait the `since` of the
    // first, a time earlier than the kept run: the `since` cannot tell them
    // apart, the task's files can.
    vi.useFakeTimers({ toFake: ["Date"] });
    const at = (time: string) =>
      vi.setSystemTime(new Date(`2026-11-28T${time}Z`));
    try {
      at("12:00:10.100");
      sandbox = await checked(
        TREE,
        check(`if (fs.existsSync("round")) console.log("free\\tfirst round");`),
      );
      const agent = as(sandbox, "agent");
      const every = () =>
        report(agent("events", "check", "--every", "12h", "--json"));
      const since = async () =>
        (await agent("show", "free", "--json")).json<{
          waits: { since: string };
        }>().waits.since;
      await sandbox.write("round", "");
      expect((await agent("wait", "free", "landing")).code).toBe(0);
      const first = await since();
      at("12:00:25.100");
      expect(verdicts(await every())).toContainEqual([
        "landing",
        "free",
        true,
        "first round",
      ]);

      at("12:00:09.100");
      expect((await agent("unwait", "free", "-m", "round ended")).code).toBe(0);
      await fs.rm(path.join(sandbox.dir, "round"));
      at("12:00:10.100");
      expect((await agent("wait", "free", "landing")).code).toBe(0);
      expect(await since()).toBe(first);

      at("12:00:11.100");
      const before = await every();
      expect(before.events[0]!.check!.fresh).toBe(true);
      expect(verdicts(before)).toContainEqual(["landing", "free", false, null]);
      at("12:00:26.100");
      const after = await every();
      expect(verdicts(after)).toContainEqual(["landing", "free", false, null]);
      // The run made for the second wait is the one kept to now.
      expect(after.events[0]!.check).toEqual({
        ran: before.events[0]!.check!.ran,
        fresh: false,
        failure: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs again when a waiting task's manifest was written since the kept run, and keeps to the run while it was not", async () => {
    sandbox = await checked();
    const agent = as(sandbox, "agent");
    const every = () =>
      report(agent("events", "check", "--every", "12h", "--json"));
    await every();
    await every();
    expect(await runs(sandbox)).toBe(1);

    // Any write of the manifest: the kept result was said of the file before.
    expect((await agent("priority", "pending", "high")).code).toBe(0);
    expect((await every()).events[0]!.check!.fresh).toBe(true);
    expect(await runs(sandbox)).toBe(2);
    expect((await every()).events[0]!.check!.fresh).toBe(false);
    expect(await runs(sandbox)).toBe(2);

    // A memo kept by a release that did not record the writing covers nothing.
    const memo = JSON.parse(await sandbox.read(MEMO)) as {
      events: Record<string, { results: Array<Record<string, unknown>> }>;
    };
    for (const result of memo.events.landing!.results) delete result.written;
    await sandbox.write(MEMO, JSON.stringify(memo));
    expect((await every()).events[0]!.check!.fresh).toBe(true);
    expect(await runs(sandbox)).toBe(3);
  });

  it("runs every command when the option is absent, and keeps what each run said", async () => {
    sandbox = await checked();
    const agent = as(sandbox, "agent");
    await report(agent("events", "check", "--json"));
    await report(agent("events", "check", "--json"));
    await report(agent("events", "check", "landing", "--json"));
    expect(await runs(sandbox)).toBe(3);
    // The run without the option is the one a later `--every` keeps to.
    await report(agent("events", "check", "--every", "12h", "--json"));
    expect(await runs(sandbox)).toBe(3);
  });

  it("runs again once the interval has passed, or when config.yml names another command", async () => {
    sandbox = await checked();
    const agent = as(sandbox, "agent");
    await report(agent("events", "check", "--json"));
    const memo = JSON.parse(await sandbox.read(MEMO)) as {
      events: Record<string, { ran: string }>;
    };
    memo.events["landing"]!.ran = new Date(Date.now() - 13 * 3600_000)
      .toISOString()
      .replace(/\.\d+Z$/, "Z");
    await sandbox.write(MEMO, JSON.stringify(memo));
    await report(agent("events", "check", "--every", "2d", "--json"));
    expect(await runs(sandbox)).toBe(1);
    const again = await report(
      agent("events", "check", "--every", "12h", "--json"),
    );
    expect(await runs(sandbox)).toBe(2);
    expect(again.events[0]!.check!.fresh).toBe(true);

    await sandbox.tree({
      ...TREE,
      events: { ...TREE.events, landing: { check: `${COMMAND} --strict` } },
    });
    await report(agent("events", "check", "--every", "12h", "--json"));
    expect(await runs(sandbox)).toBe(3);
  });

  it("keeps its memo under .locks/, runs when the memo does not read, and drops what no check answers for", async () => {
    sandbox = await checked();
    const agent = as(sandbox, "agent");
    await report(agent("events", "check", "--json"));
    const memo = JSON.parse(await sandbox.read(MEMO)) as {
      version: number;
      events: Record<string, unknown>;
    };
    expect(memo.version).toBe(1);
    expect(memo.events["landing"]).toMatchObject({
      command: COMMAND,
      failure: null,
      results: [
        {
          id: "merged",
          since: FIXTURE_TIME,
          happened: true,
          evidence: "merged as abc123 (#12)",
        },
        { id: "pending", since: FIXTURE_TIME, happened: false, evidence: null },
      ],
    });

    for (const broken of [
      "not json",
      "[]",
      JSON.stringify({ version: 2, events: {} }),
      JSON.stringify({ version: 1, events: { landing: { ran: 1 } } }),
      JSON.stringify({
        version: 1,
        events: {
          landing: { command: COMMAND, ran: "x", failure: null, results: [1] },
        },
      }),
    ]) {
      const before = await runs(sandbox);
      await sandbox.write(MEMO, broken);
      const result = await report(
        agent("events", "check", "--every", "12h", "--json"),
      );
      expect(result.events[0]!.check!.fresh, broken).toBe(true);
      expect(await runs(sandbox), broken).toBe(before + 1);
    }

    // An event that lost its check leaves the memo with the next run.
    await sandbox.tree({
      ...TREE,
      events: { ...TREE.events, deploy: { check: COMMAND } },
      tasks: { ...TREE.tasks, rollout: { waits: { for: "deploy" } } },
    });
    await report(agent("events", "check", "--json"));
    expect(
      Object.keys(
        (JSON.parse(await sandbox.read(MEMO)) as typeof memo).events,
      ).sort(),
    ).toEqual(["deploy", "landing"]);
    await sandbox.tree({
      ...TREE,
      events: { ...TREE.events, deploy: "ops roll the release out" },
      tasks: { ...TREE.tasks, rollout: { waits: { for: "deploy" } } },
    });
    await report(agent("events", "check", "--json"));
    expect(
      Object.keys((JSON.parse(await sandbox.read(MEMO)) as typeof memo).events),
    ).toEqual(["landing"]);
  });
});

describe("a working copy that cannot keep the memo", () => {
  it("is reported on all the same: the next run costs a check and nothing else", async () => {
    sandbox = await checked();
    const locks = path.join(sandbox.tasksDir, LOCKS_DIRNAME);
    await fs.mkdir(locks, { recursive: true });
    await fs.chmod(locks, 0o555);
    try {
      const result = await report(
        as(sandbox, "agent")("events", "check", "--every", "12h", "--json"),
      );
      expect(result).toMatchObject({ happened: 1, open: 2, failed: 0 });
    } finally {
      await fs.chmod(locks, 0o755);
    }
  });
});

describe("a working copy that cannot be written", () => {
  // Permissions do not bind root: there the heartbeat is written after all,
  // and the test would prove nothing.
  it.skipIf(process.getuid?.() === 0)(
    "is reported on with a session too: the heartbeat it cannot write is skipped",
    async () => {
      // A check that writes nothing of its own, as the directory is read-only.
      sandbox = await checked(
        TREE,
        `import fs from "node:fs";
for (const task of JSON.parse(fs.readFileSync(0, "utf8"))) {
  if (task.custom_fields?.pr !== undefined) console.log(task.id + "\\tmerged");
}
`,
      );
      const chmodAll = async (dir: string, mode: "lock" | "unlock") => {
        for (const entry of await fs.readdir(dir, {
          recursive: true,
          withFileTypes: true,
        })) {
          const file = path.join(entry.parentPath, entry.name);
          if (entry.isDirectory() || entry.isFile()) {
            await fs.chmod(
              file,
              entry.isDirectory()
                ? mode === "lock"
                  ? 0o555
                  : 0o755
                : mode === "lock"
                  ? 0o444
                  : 0o644,
            );
          }
        }
        await fs.chmod(dir, mode === "lock" ? 0o555 : 0o755);
      };
      await chmodAll(sandbox.dir, "lock");
      try {
        const result = await report(
          sandbox.runWith(
            { env: { [ACTOR_ENV]: "agent" } },
            "events",
            "check",
            "--session",
            "brandnew",
            "--json",
          ),
        );
        expect(result).toMatchObject({ happened: 1, open: 2, failed: 0 });
      } finally {
        await chmodAll(sandbox.dir, "unlock");
      }
      expect(
        await sandbox.exists(`.tasks/${LOCKS_DIRNAME}/sessions/brandnew`),
      ).toBe(false);
    },
  );
});

describe("a check that fails", () => {
  const FAILURES: Array<{
    name: string;
    script: string;
    options: string[];
    reason: string;
    exit: number | null;
    message: RegExp;
    stderr: string;
  }> = [
    {
      name: "exits with a code other than zero",
      script: check(
        `console.log("merged\\tmerged as abc123 (#12)");
console.error("fatal: unable to reach the forge");
process.exit(3);`,
      ),
      options: [],
      reason: "exit",
      exit: 3,
      message: /^exit code 3$/,
      stderr: "fatal: unable to reach the forge",
    },
    {
      name: "runs past its time",
      script: check(
        `console.error("asking the forge…");
setTimeout(() => {}, 60_000);`,
      ),
      options: ["--timeout", "1"],
      reason: "timeout",
      exit: null,
      message: /^ran past its 1 second and was stopped$/,
      stderr: "asking the forge…",
    },
    {
      name: "prints a line that names no waiting task",
      script: check(
        `console.log("merged\\tmerged as abc123 (#12)");
console.log("free\\tmerged as def456 (#13)");`,
      ),
      options: [],
      reason: "output",
      exit: null,
      message:
        /^line 2 of its output names "free", which is not a task that waits for landing$/,
      stderr: "",
    },
    {
      name: "prints a task without its evidence",
      script: check(`console.log("merged");`),
      options: [],
      reason: "output",
      exit: null,
      message:
        /^line 1 of its output names merged without evidence: a result is the task id, a tab and the evidence$/,
      stderr: "",
    },
  ];

  it.each(FAILURES)(
    "is reported as failed when it $name, concluding nothing, and is not run again within the interval",
    async ({ script, options, reason, exit, message, stderr }) => {
      sandbox = await checked(TREE, script);
      const agent = as(sandbox, "agent");
      const before = await treeFiles(sandbox);
      const result = await agent("events", "check", ...options, "--json");
      // A failed check is part of the report: the exit code stays 0.
      expect(result.code, result.stderr).toBe(0);
      const failed = result.json<CheckJson>();
      const landing = failed.events[0]!;
      expect(landing.check).toMatchObject({
        fresh: true,
        failure: { reason, exit, stderr },
      });
      expect(landing.check!.failure!.message).toMatch(message);
      // Nothing is concluded about its tasks, the one it printed included.
      expect(verdicts(failed)).toEqual([
        ["landing", "merged", null, null],
        ["landing", "pending", null, null],
        ["answer", "asked", null, null],
      ]);
      expect(failed).toMatchObject({ happened: 0, open: 3, failed: 1 });
      expect(await treeFiles(sandbox)).toEqual(before);
      expect(await runs(sandbox)).toBe(1);

      // The failure is kept: a check that hangs costs its time once.
      const kept = await report(
        agent("events", "check", "--every", "12h", ...options, "--json"),
      );
      expect(await runs(sandbox)).toBe(1);
      expect(kept.events[0]!.check).toEqual({
        ...landing.check,
        fresh: false,
      });
      expect(kept).toMatchObject({ happened: 0, open: 3, failed: 1 });

      // Without the option it runs, and a check that now works is believed.
      await sandbox.write(SCRIPT, MERGED);
      const mended = await report(agent("events", "check", "--json"));
      expect(await runs(sandbox)).toBe(2);
      expect(mended).toMatchObject({ happened: 1, open: 2, failed: 0 });
    },
  );

  it("is reported when the command cannot be found", async () => {
    sandbox = await checked({
      ...TREE,
      events: { ...TREE.events, landing: { check: "no-such-command-here" } },
    });
    const result = await report(
      as(sandbox, "agent")("events", "check", "--json"),
    );
    expect(result.events[0]!.check!.failure).toMatchObject({
      reason: "exit",
      exit: 127,
    });
    expect(result.failed).toBe(1);
  });

  it("stops what the command started with it when its time is up", async () => {
    sandbox = await checked(
      TREE,
      check(
        `import("node:child_process").then(({ spawn }) => {
  spawn(process.execPath, ["-e", "setTimeout(() => require('node:fs').writeFileSync('outlived.txt', ''), 2500)"], { stdio: "inherit" });
});
setTimeout(() => {}, 60_000);`,
      ),
    );
    const started = Date.now();
    const result = await report(
      as(sandbox, "agent")("events", "check", "--timeout", "1", "--json"),
    );
    expect(result.events[0]!.check!.failure!.reason).toBe("timeout");
    // The report does not wait for what the command left behind.
    expect(Date.now() - started).toBeLessThan(2500);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect(await sandbox.exists("outlived.txt")).toBe(false);
  }, 15_000);

  it("keeps the end of a long standard error", async () => {
    sandbox = await checked(
      TREE,
      check(
        `process.stderr.write("first line\\n" + "x".repeat(5000) + "\\nthe last line\\n");
process.exitCode = 1;`,
      ),
    );
    const result = await report(
      as(sandbox, "agent")("events", "check", "--json"),
    );
    const { stderr } = result.events[0]!.check!.failure!;
    expect(stderr.length).toBe(2000);
    expect(stderr.startsWith("…")).toBe(true);
    expect(stderr.endsWith("\nthe last line")).toBe(true);
  });

  it("cuts a long standard error at a code point, never inside a surrogate pair", async () => {
    sandbox = await checked(
      TREE,
      check(
        `process.stderr.write("\\u{1F600}".repeat(2500) + "x\\n");
process.exitCode = 1;`,
      ),
    );
    const result = await report(
      as(sandbox, "agent")("events", "check", "--json"),
    );
    const { stderr } = result.events[0]!.check!.failure!;
    // No half of a pair is left: each is matched alone only when lone.
    expect(stderr).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(Array.from(stderr)).toHaveLength(2000);
    expect(stderr).toBe(`…${"\u{1F600}".repeat(1998)}x`);
  });
});

describe("what a check may not do to the report", () => {
  it("cannot put control characters or a wall of text into the reason of its failure", async () => {
    sandbox = await checked(
      TREE,
      check(
        `process.stdout.write("merged\\u001b[2J\\u0007\\tmerged as abc123\\n" + "<html>" + "x".repeat(5000) + "\\n");`,
      ),
    );
    const agent = as(sandbox, "agent");
    const result = await report(agent("events", "check", "--json"));
    const { message } = result.events[0]!.check!.failure!;
    // The escape sequence is gone, and so is the bell.
    expect(message).toBe(
      'line 1 of its output names "merged", which is not a task that waits for landing',
    );

    await sandbox.write(
      SCRIPT,
      check(`console.log("<html>" + "x".repeat(5000));`),
    );
    const long = await report(agent("events", "check", "--json"));
    expect(long.events[0]!.check!.failure!.message).toBe(
      `line 1 of its output names "<html>${"x".repeat(73)}…", which is not a task that waits for landing`,
    );
    // The short form, which a session start prints, stays a line.
    const brief = await agent("events", "check", "--every", "12h", "--brief");
    expect(brief.stdout.split("\n")[0]!.length).toBeLessThan(200);
  });

  it("cuts an evidence that runs on, and keeps its beginning", async () => {
    sandbox = await checked(
      TREE,
      check(`console.log("merged\\tmerged as " + "a".repeat(1000));`),
    );
    const result = await report(
      as(sandbox, "agent")("events", "check", "--json"),
    );
    const [merged] = result.events[0]!.waiting;
    expect(merged!.happened).toBe(true);
    expect(merged!.evidence).toBe(`merged as ${"a".repeat(389)}…`);
  });

  it("cuts at a character, never inside one, with the ellipsis inside the limit", async () => {
    // The emoji is two UTF-16 units: a cut between them would leave half
    // of it, which no text can show.
    sandbox = await checked(
      TREE,
      check(
        `console.log("merged\\t" + "a".repeat(398) + "\u{1F600}\u{1F600} more text");
console.log("pending\\t<" + "\u{1F600}".repeat(398) + "x");`,
      ),
    );
    const agent = as(sandbox, "agent");
    const result = await report(agent("events", "check", "--json"));
    const [merged, pending] = result.events[0]!.waiting;
    expect(merged!.evidence).toBe(`${"a".repeat(398)}\u{1F600}…`);
    expect([...merged!.evidence!]).toHaveLength(400);
    // Exactly 400 characters are kept whole, however many units they take.
    expect(pending!.evidence).toBe(`<${"\u{1F600}".repeat(398)}x`);

    await sandbox.write(SCRIPT, check(`console.log("\u{1F600}".repeat(100));`));
    const quoted = await report(agent("events", "check", "--json"));
    expect(quoted.events[0]!.check!.failure!.message).toBe(
      `line 1 of its output names "${"\u{1F600}".repeat(79)}…", which is not a task that waits for landing`,
    );
  });
});

describe("how a check ends", () => {
  it("is reported as ended by a signal when one ended it", async () => {
    // The shell itself is ended, not a command it started: a shell that
    // forks its command answers a signal there with an exit code (128 + n).
    sandbox = await checked({
      ...TREE,
      events: {
        ...TREE.events,
        landing: {
          description: "a person merges the change",
          check: "kill -KILL $$",
        },
      },
    });
    const result = await report(
      as(sandbox, "agent")("events", "check", "--json"),
    );
    expect(result.events[0]!.check!.failure).toEqual({
      reason: "signal",
      exit: null,
      message: "ended by SIGKILL",
      stderr: "",
    });
    expect(result).toMatchObject({ happened: 0, open: 3, failed: 1 });
  });

  /** A process the check starts and leaves: it holds the check's output open. */
  const LEFT_BEHIND = `const { spawn } = await import("node:child_process");
spawn(process.execPath, ["-e", "setTimeout(() => {}, 6000)"], {
  detached: true,
  stdio: ["ignore", "inherit", "inherit"],
}).unref();`;

  it("is believed when it has ended, whatever it left running", async () => {
    sandbox = await checked(
      TREE,
      check(`${LEFT_BEHIND}
console.log("merged\\tmerged as abc123 (#12)");`),
    );
    const started = Date.now();
    const result = await report(
      as(sandbox, "agent")("events", "check", "--timeout", "5", "--json"),
    );
    // Its answer is its own: no time limit was passed, and none is waited.
    expect(result.events[0]!.check!.failure).toBeNull();
    expect(verdicts(result)[0]).toEqual([
      "landing",
      "merged",
      true,
      "merged as abc123 (#12)",
    ]);
    expect(Date.now() - started).toBeLessThan(4000);
  }, 15_000);

  it("is believed when it ends within its time, though what it left running outlives the time", async () => {
    // The time limit is the command's: the second its left-behind sleep
    // holds the output open is no part of it.
    sandbox = await checked({
      ...TREE,
      events: {
        ...TREE.events,
        landing: {
          description: "a person merges the change",
          check: "sleep 2 & printf 'merged\\tmerged as abc123\\n'",
        },
      },
    });
    const result = await report(
      as(sandbox, "agent")("events", "check", "--timeout", "1", "--json"),
    );
    expect(result.events[0]!.check!.failure).toBeNull();
    expect(verdicts(result)[0]).toEqual([
      "landing",
      "merged",
      true,
      "merged as abc123",
    ]);
  }, 15_000);

  it("is given up at its time limit although something it started left its process group", async () => {
    sandbox = await checked(
      TREE,
      check(`${LEFT_BEHIND}
setTimeout(() => {}, 60_000);`),
    );
    const started = Date.now();
    const result = await report(
      as(sandbox, "agent")("events", "check", "--timeout", "1", "--json"),
    );
    expect(result.events[0]!.check!.failure!.reason).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(4500);
  }, 15_000);
});

describe("what tasks events check keeps as it goes", () => {
  /** Two checked events, each with a task that waits for it. */
  const TWO: TreeSpec = {
    ...TREE,
    events: {
      ...TREE.events,
      deploy: { check: "node .tasks/checks/deploy.mjs" },
    },
    tasks: { ...TREE.tasks, rollout: { waits: { for: "deploy" } } },
  };

  it("keeps the run of each check at once, before the next one runs", async () => {
    sandbox = await checked(TWO);
    // The second check looks at what the memo holds while it runs.
    await sandbox.write(
      ".tasks/checks/deploy.mjs",
      `import fs from "node:fs";
fs.readFileSync(0, "utf8");
let kept = "nothing";
try {
  kept = Object.keys(JSON.parse(fs.readFileSync(${JSON.stringify(MEMO)}, "utf8")).events).join(",");
} catch {}
fs.writeFileSync("kept-when-deploy-ran.txt", kept);
`,
    );
    await report(as(sandbox, "agent")("events", "check", "--json"));
    // A report cut short there would have kept the first check's answer.
    expect(await sandbox.read("kept-when-deploy-ran.txt")).toBe("landing");
    expect(
      Object.keys(
        (
          JSON.parse(await sandbox.read(MEMO)) as {
            events: Record<string, unknown>;
          }
        ).events,
      ),
    ).toEqual(["landing", "deploy"]);
  });

  it("leaves in the memo what another run kept meanwhile", async () => {
    sandbox = await checked(TWO);
    // What a run of `deploy` would record of the task it answers for.
    const written = await writingOf(path.join(sandbox.tasksDir, "rollout"));
    expect(written).not.toBeNull();
    await sandbox.write(
      SCRIPT,
      // While this check runs, another report keeps the run of `deploy`.
      check(`fs.mkdirSync(${JSON.stringify(`.tasks/${LOCKS_DIRNAME}`)}, { recursive: true });
fs.writeFileSync(${JSON.stringify(MEMO)}, JSON.stringify({
  version: 1,
  events: {
    deploy: {
      command: "node .tasks/checks/deploy.mjs",
      ran: new Date().toISOString().replace(/\\.\\d+Z$/, "Z"),
      failure: null,
      results: [{ id: "rollout", since: ${JSON.stringify(FIXTURE_TIME)}, written: ${JSON.stringify(written)}, happened: true, evidence: "rolled out" }],
    },
  },
}));
console.log("merged\\tmerged as abc123 (#12)");`),
    );
    const agent = as(sandbox, "agent");
    await report(agent("events", "check", "landing", "--json"));
    // Both are there: the kept run of `deploy` stands in for a new one.
    const kept = await report(
      agent("events", "check", "--every", "12h", "--json"),
    );
    expect(
      kept.events.map((event) => [event.event, event.check?.fresh]),
    ).toEqual([
      ["landing", false],
      ["answer", undefined],
      ["deploy", false],
    ]);
    expect(verdicts(kept)).toContainEqual([
      "deploy",
      "rollout",
      true,
      "rolled out",
    ]);
  });
});

describe("what tasks events check prints", () => {
  const plain = (box: Sandbox, ...argv: string[]) =>
    box.runWith(
      { env: { ...PLAIN_TERMINAL_ENV, [ACTOR_ENV]: "agent" } },
      ...argv,
    );

  it("lists every open wait by event, with what the check said", async () => {
    sandbox = await checked();
    const printed = await plain(sandbox, "events", "check");
    expect(printed.code, printed.stderr).toBe(0);
    const lines = printed.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe("landing  checked just now");
    expect(lines[1]).toBe("  a person merges the change");
    expect(lines[2]).toMatch(/^ {2}happened +merged +alice +\S+ +merged$/);
    expect(lines[3]).toBe("    merged as abc123 (#12)");
    expect(lines[4]).toMatch(/^ {2}waiting +pending +alice +\S+ +pending$/);
    expect(lines[5]).toBe("");
    expect(lines[6]).toBe("answer  no check: the waits as recorded");
    expect(lines[8]).toMatch(/^ {2}waiting +asked +alice +\S+ +asked$/);
    expect(lines.at(-2)).toBe("1 happened · 2 still waiting");
    expect(lines.at(-1)).toContain("tasks done <task> -m");

    const kept = await plain(sandbox, "events", "check", "--every", "12h");
    expect(kept.stdout.split("\n")[0]).toBe(
      "landing  checked just now, not run again",
    );
  });

  it("says that a check failed, with what the command wrote to standard error", async () => {
    sandbox = await checked(
      TREE,
      check(
        `console.error("fatal: unable to reach the forge\\n\\u001b[2Jhint: check the network");
process.exit(3);`,
      ),
    );
    const printed = await plain(sandbox, "events", "check");
    expect(printed.code).toBe(0);
    const lines = printed.stdout.trimEnd().split("\n");
    expect(lines.slice(0, 4)).toEqual([
      "landing  ! check failed just now: exit code 3",
      "  a person merges the change",
      "    fatal: unable to reach the forge",
      "    hint: check the network",
    ]);
    expect(lines[4]).toMatch(/^ {2}waiting +merged +alice/);
    expect(lines.at(-1)).toBe("3 still waiting · 1 check failed");
  });

  it("--brief prints a line for each wait whose event has happened, one for each failed check, and the number still open", async () => {
    sandbox = await checked();
    const happened = await plain(
      sandbox,
      "events",
      "check",
      "--every",
      "12h",
      "--brief",
    );
    expect(happened.code, happened.stderr).toBe(0);
    expect(happened.stdout).toBe(
      "merged: landing happened: merged as abc123 (#12)\n2 waits still open\n",
    );

    await sandbox.write(
      SCRIPT,
      check(`console.error("fatal: unable to reach the forge");
process.exit(3);`),
    );
    const failed = await plain(sandbox, "events", "check", "--brief");
    expect(failed.code).toBe(0);
    expect(failed.stdout).toBe(
      "check of landing failed: exit code 3: fatal: unable to reach the forge\n3 waits still open\n",
    );
  });

  it("--brief prints nothing at all where no task waits, and the count alone where none has happened", async () => {
    sandbox = await checked({ ...TREE, tasks: { free: {} } });
    const none = await plain(
      sandbox,
      "events",
      "check",
      "--every",
      "12h",
      "--brief",
    );
    expect(none.code, none.stderr).toBe(0);
    expect(none.stdout).toBe("");

    await as(sandbox, "agent")("wait", "free", "answer", "-m", "asked alice");
    const one = await plain(
      sandbox,
      "events",
      "check",
      "--every",
      "12h",
      "--brief",
    );
    expect(one.stdout).toBe("1 wait still open\n");
  });

  it("says where a listed project's events are checked, since it reads this tree alone", async () => {
    sandbox = await checked();
    await sandbox.project("backend", "../backend", {
      events: { landing: "merged" },
      tasks: { api: { waits: { for: "landing" } } },
    });
    const printed = await plain(sandbox, "events", "check");
    expect(printed.code, printed.stderr).toBe(0);
    // The overviews beside it span the listed project; this report does not.
    expect(printed.stdout.trimEnd().split("\n").at(-1)).toBe(
      "This tree alone: a project it lists checks its own events (tasks -C ../backend events check).",
    );
    expect(printed.stdout).not.toContain("api");
    // The directory is the one to type from where the caller stands.
    await sandbox.write("src/deep/file.txt", "");
    const below = await sandbox.runWith(
      {
        env: { ...PLAIN_TERMINAL_ENV, [ACTOR_ENV]: "agent" },
        cwd: path.join(sandbox.dir, "src/deep"),
      },
      "events",
      "check",
    );
    expect(below.stdout.trimEnd().split("\n").at(-1)).toContain(
      "(tasks -C ../../../backend events check)",
    );

    // The same where this tree has nothing to check, and never in the
    // short form, which says what needs action here and nothing else.
    await sandbox.tree({ projects: { backend: "../backend" } });
    const nothing = await plain(sandbox, "events", "check");
    expect(nothing.stdout.trimEnd().split("\n")).toEqual([
      "This tree declares no events, so no task of it waits for one: nothing to check.",
      expect.stringMatching(
        /^This tree alone: .*\(tasks -C \S+ events check\)\.$/,
      ),
    ]);
    expect((await plain(sandbox, "events", "check", "--brief")).stdout).toBe(
      "",
    );
  });

  it("--json carries the whole report whatever the text form", async () => {
    sandbox = await checked();
    const agent = as(sandbox, "agent");
    const whole = await report(agent("events", "check", "--json"));
    const brief = await report(
      agent("events", "check", "--every", "12h", "--brief", "--json"),
    );
    expect(verdicts(brief)).toEqual(verdicts(whole));
  });
});

describe("tasks events check in a tree that declares no events", () => {
  const BARE: TreeSpec = {
    tasks: {
      change: { extra: { waits: { for: "landing", by: "alice" } } },
    },
  };

  it("exits 0 and reports nothing, in every form", async () => {
    sandbox = await treeSandbox(BARE);
    const agent = as(sandbox, "agent");
    expect(await report(agent("events", "check", "--json"))).toEqual({
      declared: false,
      events: [],
      happened: 0,
      open: 0,
      failed: 0,
      malformed: [],
    });
    const brief = await agent("events", "check", "--every", "12h", "--brief");
    expect(brief.code, brief.stderr).toBe(0);
    expect(brief.stdout).toBe("");
    const text = await agent("events", "check");
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("This tree declares no events");
    // Nothing ran, so nothing was kept.
    expect(await sandbox.exists(MEMO)).toBe(false);
  });

  it("refuses an event named there, as it refuses an unknown one elsewhere", async () => {
    sandbox = await treeSandbox(BARE);
    const bare = await as(sandbox, "agent")(
      "events",
      "check",
      "landing",
      "--json",
    );
    expect(bare.code).toBe(2);
    expect(bare.json<ErrorJson>().error).toMatchObject({
      code: "USAGE",
      details: { command: "events check", key: "events" },
    });
    await sandbox.cleanup();

    sandbox = await checked();
    const unknown = await as(sandbox, "agent")(
      "events",
      "check",
      "deploy",
      "--json",
    );
    expect(unknown.code).toBe(2);
    expect(unknown.json<ErrorJson>().error).toMatchObject({
      code: "USAGE",
      details: {
        field: "event",
        value: "deploy",
        events: ["landing", "answer"],
      },
    });
    expect(await runs(sandbox)).toBe(0);
  });
});

describe("the options of tasks events check", () => {
  it.each([
    [["--every", "soon"], "--every"],
    [["--every", "12"], "--every"],
    [["--timeout", "0"], "--timeout"],
    [["--timeout", "1.5"], "--timeout"],
    [["--timeout", "3601"], "--timeout"],
    [["--timeout", "soon"], "--timeout"],
  ])("refuses %j as a usage error", async (argv, option) => {
    sandbox = await checked();
    const result = await as(sandbox, "agent")(
      "events",
      "check",
      ...argv,
      "--json",
    );
    expect(result.code).toBe(2);
    expect(result.json<ErrorJson>().error).toMatchObject({
      code: "USAGE",
      details: { option, value: argv[1] },
    });
    expect(await runs(sandbox)).toBe(0);
  });
});

describe("a project that works through pull requests", () => {
  it("records the branch, waits for the landing, sees it happen in the report of check and closes on that evidence", async () => {
    sandbox = await checked({
      actors: { alice: "maintainer", agent: null },
      events: {
        landing: {
          description:
            "alice commits and opens the pull request; over when it is merged",
          check: COMMAND,
        },
      },
      tasks: {
        change: {
          status: "IN_PROGRESS",
          claimed_by: "agent",
          claimed_session: "s1",
          state: true,
        },
        other: {},
      },
    });
    const agent = (...argv: string[]) =>
      sandbox!.runWith(
        { env: { [ACTOR_ENV]: "agent" } },
        ...argv,
        "--session",
        "s1",
      );
    const alice = as(sandbox, "alice");
    const idsOf = async (run: Promise<CliResult>) =>
      (await run).json<{ tasks: TaskWithDerivedJson[] }>().tasks;

    // The change is ready and its files are uncommitted: the agent records
    // what the rule and the check will need, and waits for the landing.
    expect((await agent("set", "change", "branch=feature-x")).code).toBe(0);
    const paused = await agent(
      "pause",
      "change",
      "--until",
      "landing",
      "--by",
      "alice",
      "-m",
      "ready for commit: 3 files",
      "--json",
    );
    expect(paused.code, paused.stderr).toBe(0);
    expect(paused.json<TaskWithDerivedJson>()).toMatchObject({
      status: "PAUSED",
      situation: "pending",
      waits: { for: "landing", by: "alice" },
    });

    // It is nobody's to take, and the step is on alice.
    expect(
      (await idsOf(agent("ready", "--json"))).map((task) => task.id),
    ).toEqual(["other"]);
    const next = await agent("claim", "--next", "--json");
    expect(next.json<TaskWithDerivedJson>().id).toBe("other");
    expect(await idsOf(alice("mine", "--json"))).toMatchObject([
      { id: "change", yours: "expected" },
    ]);
    expect(
      (await idsOf(agent("mine", "--json"))).map((task) => task.id),
    ).toEqual(["other"]);

    // The agent stays its writer: a review comment is answered in place.
    feedStdin("## Done\n\n- addressed the review comment on rounding\n");
    const written = await agent("state", "change");
    expect(written.code, written.stderr).toBe(0);
    expect(await sandbox.read(".tasks/change/state.md")).toContain(
      "addressed the review comment",
    );
    expect(
      (await agent("events", "--json")).json<{
        events: Array<{ event: string; waiting: Array<{ id: string }> }>;
      }>().events,
    ).toMatchObject([{ event: "landing", waiting: [{ id: "change" }] }]);

    // Not merged yet: the check runs and says so.
    expect(verdicts(await report(agent("events", "check", "--json")))).toEqual([
      ["landing", "change", false, null],
    ]);
    // alice opens the pull request, and it is merged.
    expect((await alice("set", "change", "pr=12")).code).toBe(0);
    expect(verdicts(await report(agent("events", "check", "--json")))).toEqual([
      ["landing", "change", true, "merged as abc123 (#12)"],
    ]);

    // The report changed nothing: whoever reads it ends the wait.
    const done = await agent(
      "done",
      "change",
      "-m",
      "merged as abc123 (#12); docs: none needed",
      "--json",
    );
    expect(done.code, done.stderr).toBe(0);
    const closed = done.json<TaskWithDerivedJson>();
    expect(closed.status).toBe("DONE");
    expect("waits" in closed).toBe(false);
    const log = await sandbox.read(".tasks/change/log.md");
    expect(log.trimEnd().split("\n").slice(-3)).toEqual([
      "done: PAUSED → DONE",
      expect.stringMatching(/^waited for landing \(alice\) since \d{4}-/),
      "merged as abc123 (#12); docs: none needed",
    ]);
  });
});

describe("the commands that read a tree", () => {
  it("never run a check: only tasks events check does, and the session-start hook unless --no-check", async () => {
    sandbox = await checked();
    const agent = as(sandbox, "agent");
    const alice = as(sandbox, "alice");
    for (const argv of [
      ["mine"],
      ["mine", "--json"],
      ["events"],
      ["events", "--json"],
      ["list"],
      ["list", "--pending", "--json"],
      ["list", "--event", "landing", "--json"],
      ["tree"],
      ["ready"],
      ["actors"],
      ["show", "merged"],
      ["show", "merged", "--json"],
      ["resume", "merged"],
      ["resume", "merged", "--json"],
      ["log", "merged"],
      ["validate"],
      ["validate", "--json"],
      [],
    ]) {
      for (const run of [agent, alice]) {
        const result = await run(...argv);
        expect(result.code, argv.join(" ")).toBe(0);
      }
    }
    // Nor the commands that set and end a wait.
    await agent("wait", "free", "landing", "-m", "ready for commit");
    await agent("unwait", "free", "-m", "alice: dropped");
    await agent("claim", "merged", "-m", "review comments to address");
    await agent("pause", "merged", "--until", "landing", "-m", "ready again");
    await agent("done", "pending", "-m", "merged as def456");
    // Nor a hook: not the session-start one under --no-check, not the others.
    for (const [at, argv] of [
      ["SessionStart", "--no-check"],
      ["PostToolUse"],
      ["Stop"],
      ["SessionEnd"],
    ].entries()) {
      feedStdin(JSON.stringify({ session_id: `hook${at}` }));
      const result = await agent("hooks", "run", ...argv);
      expect(result.code, argv.join(" ")).toBe(0);
    }
    expect(await sandbox.exists(RUNS)).toBe(false);
    expect(await sandbox.exists(MEMO)).toBe(false);

    await report(agent("events", "check", "--json"));
    expect(await runs(sandbox)).toBe(1);
    // The session-start hook runs them for the report it prints.
    feedStdin(JSON.stringify({ session_id: "start" }));
    const start = await agent(
      "hooks",
      "run",
      "SessionStart",
      "--check-every",
      "0m",
    );
    expect(start.code).toBe(0);
    expect(await runs(sandbox)).toBe(2);
  });
});
