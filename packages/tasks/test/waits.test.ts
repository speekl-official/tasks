import { Readable } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { CollectionJson, TaskWithDerivedJson } from "../src/core/types.js";
import { ACTOR_ENV } from "../src/core/types.js";
import { FIXTURE_TIME } from "./fixtures.js";
import type { TaskSpec, TreeSpec } from "./fixtures.js";
import type { CliResult, Runner, Sandbox } from "./helpers.js";
import { PLAIN_TERMINAL_ENV, treeSandbox } from "./helpers.js";

/**
 * The commands that set and end a wait on an outside event: `pause --until`,
 * `wait`, `unwait`, and what `claim`, `done` and `cancel` do to a waiting
 * task. How a waiting task reads is in `events.test.ts`.
 */

let sandbox: Sandbox | undefined;

afterEach(async () => {
  await sandbox?.cleanup();
  sandbox = undefined;
});

const EVENTS = {
  landing: "a person commits and merges the change",
  answer: "a person answers outside the tree",
  "partner-answer": "a third party owes a reply",
};

const ACTORS = { alice: "maintainer", agent: null, bob: "reviewer" };

/** A task the agent is working on in session `s1`, with a resume point. */
const WORKED: TaskSpec = {
  status: "IN_PROGRESS",
  claimed_by: "agent",
  claimed_session: "s1",
  state: true,
};

/** A task paused into a wait for `landing`, expected of alice. */
const LANDING: TaskSpec = {
  status: "PAUSED",
  state: true,
  waits: { for: "landing", by: "alice" },
};

async function box(tasks: Record<string, TaskSpec>, spec: TreeSpec = {}) {
  sandbox = await treeSandbox({
    actors: ACTORS,
    events: EVENTS,
    ...spec,
    tasks,
  });
  return sandbox;
}

/** A runner acting as `actor`, in `session` when one is given. */
function as(target: Sandbox, actor: string, session?: string): Runner {
  return (...argv) =>
    target.runWith(
      { env: { [ACTOR_ENV]: actor } },
      ...argv,
      ...(session === undefined ? [] : ["--session", session]),
    );
}

const agentOf = (target: Sandbox) => as(target, "agent", "s1");

interface ErrorJson {
  error: { code: string; message: string; details: Record<string, unknown> };
}

type Rows = CollectionJson<TaskWithDerivedJson>;

async function ok(run: Promise<CliResult>): Promise<TaskWithDerivedJson> {
  const result = await run;
  expect(result.code, result.stderr).toBe(0);
  return result.json<TaskWithDerivedJson>();
}

async function refused(
  run: Promise<CliResult>,
  code: number,
): Promise<ErrorJson["error"]> {
  const result = await run;
  expect(result.code, result.stdout).toBe(code);
  return result.json<ErrorJson>().error;
}

async function ids(run: Promise<CliResult>): Promise<string[]> {
  const result = await run;
  expect(result.code, result.stderr).toBe(0);
  return result.json<Rows>().tasks.map((task) => task.id);
}

/** The body of the last entry of a task's log: the lines under its heading. */
async function lastEntry(target: Sandbox, id: string): Promise<string[]> {
  const log = await target.read(`.tasks/${id}/log.md`);
  const entry =
    log
      .trimEnd()
      .split(/^## .*$/m)
      .pop() ?? "";
  return entry.trim().split("\n");
}

const TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/;

function feedStdin(text: string): void {
  vi.spyOn(process, "stdin", "get").mockReturnValue(
    Readable.from([
      Buffer.from(text, "utf8"),
    ]) as unknown as typeof process.stdin,
  );
}

/* ------------------------------------------------------------------------ */
/* pause --until                                                            */
/* ------------------------------------------------------------------------ */

describe("pause --until", () => {
  it("pauses the task into a wait: not ready, skipped by claim --next, one log entry", async () => {
    const target = await box({ change: WORKED, free: {} });
    const agent = agentOf(target);
    const paused = await ok(
      agent(
        "pause",
        "change",
        "--until",
        "landing",
        "--by",
        "alice",
        "-m",
        "ready for commit: 3 files",
        "--json",
      ),
    );
    expect(paused).toMatchObject({
      status: "PAUSED",
      situation: "pending",
      ready: false,
      // An agent's pause leaves the task free: the wait hands it to nobody.
      assignee: null,
      waits: { for: "landing", by: "alice" },
    });
    expect(paused.waits!.since).toMatch(TIME);
    expect(paused.waits!.since).not.toBe(FIXTURE_TIME);
    expect(await target.read(".tasks/change/task.md")).toMatch(
      /\nupdated: "[^"]+"\nwaits: \{for: landing, by: alice, since: "[^"]+"\}\n---\n/,
    );

    expect(await ids(agent("ready", "--json"))).toEqual(["free"]);
    expect((await ok(agent("claim", "--next", "--json"))).id).toBe("free");
    // Nothing else is ready: the waiting task is never offered.
    expect((await agent("claim", "--next", "--json")).code).toBe(3);

    expect(await lastEntry(target, "change")).toEqual([
      "pause until landing (alice): IN_PROGRESS → PAUSED",
      "ready for commit: 3 files",
    ]);
  });

  it("changes nothing about who may write: the agent still writes state.md", async () => {
    const target = await box({ change: WORKED });
    const agent = agentOf(target);
    await ok(
      agent(
        "pause",
        "change",
        "--until",
        "landing",
        "--by",
        "alice",
        "-m",
        "x",
        "--json",
      ),
    );
    feedStdin("## Done\n\n- committed by alice\n");
    const written = await agent("state", "change");
    expect(written.code, written.stderr).toBe(0);
    expect(await target.read(".tasks/change/state.md")).toContain(
      "committed by alice",
    );
  });

  it("gives the actor it names no right over the task, and takes none away", async () => {
    const target = await box({
      owned: { ...LANDING, assignee: "bob" },
    });
    // alice is expected to make the event happen; the task is bob's.
    const error = await refused(
      as(target, "alice")("priority", "owned", "high", "--json"),
      4,
    );
    expect(error.details).toMatchObject({ kind: "authorization" });
    await ok(as(target, "bob")("priority", "owned", "high", "--json"));
  });

  it("keeps the task for a person who pauses, with the wait as its situation", async () => {
    const target = await box({
      change: { ...WORKED, claimed_by: "alice", claimed_session: null },
    });
    const paused = await ok(
      as(target, "alice")(
        "pause",
        "change",
        "--until",
        "partner-answer",
        "-m",
        "asked again",
        "--json",
      ),
    );
    expect(paused).toMatchObject({
      status: "PAUSED",
      assignee: "alice",
      situation: "pending",
      waits: { for: "partner-answer", by: null },
    });
    expect(await lastEntry(target, "change")).toEqual([
      "pause alice until partner-answer: IN_PROGRESS → PAUSED",
      "asked again",
    ]);
  });

  it("needs its message and its state.md, as pause does", async () => {
    const target = await box({
      change: WORKED,
      bare: { ...WORKED, state: false },
    });
    const agent = agentOf(target);
    const silent = await refused(
      agent("pause", "change", "--until", "landing", "--json"),
      2,
    );
    expect(silent.details).toMatchObject({ option: "--message" });
    const stateless = await refused(
      agent("pause", "bare", "--until", "landing", "-m", "x", "--json"),
      4,
    );
    expect(stateless.details).toMatchObject({ kind: "missing-state" });
    for (const id of ["change", "bare"]) {
      expect(await target.read(`.tasks/${id}/task.md`), id).not.toContain(
        "waits",
      );
    }
  });

  it("reports the subtree it now holds", async () => {
    const target = await box({
      epic: WORKED,
      "epic/one": {},
      "epic/two": {},
      "epic/closed": { status: "DONE" },
    });
    const agent = agentOf(target);
    const paused = await agent(
      "pause",
      "epic",
      "--until",
      "answer",
      "--by",
      "alice",
      "-m",
      "plan ready",
      "--json",
    );
    expect(paused.code, paused.stderr).toBe(0);
    expect(paused.json<{ holds: number }>().holds).toBe(2);
    // The children read as held, and their claim is refused by the hold.
    const rows = (await agent("list", "--json")).json<Rows>().tasks;
    expect(rows.find((task) => task.id === "epic/one")).toMatchObject({
      situation: "held",
      held_by: "epic",
    });
    const error = await refused(agent("claim", "epic/one", "--json"), 4);
    expect(error.details).toMatchObject({ kind: "held", ancestor: "epic" });

    // Once the approval is recorded they are ready.
    await ok(
      agent(
        "unwait",
        "epic",
        "-m",
        "alice: approved, start with part 2",
        "--json",
      ),
    );
    expect(await ids(agent("ready", "--json"))).toEqual([
      "epic/one",
      "epic/two",
    ]);
  });
});

/* ------------------------------------------------------------------------ */
/* wait                                                                     */
/* ------------------------------------------------------------------------ */

describe("wait", () => {
  it("puts an open task that nobody claims on a wait, without a state.md", async () => {
    const target = await box({ feed: {} });
    const agent = agentOf(target);
    const waiting = await ok(
      agent(
        "wait",
        "feed",
        "partner-answer",
        "-m",
        "asked on the 19th",
        "--json",
      ),
    );
    expect(waiting).toMatchObject({
      status: "TODO",
      situation: "pending",
      ready: false,
      waits: { for: "partner-answer", by: null },
    });
    expect(await ids(agent("ready", "--json"))).toEqual([]);
    expect(await lastEntry(target, "feed")).toEqual([
      "wait: partner-answer",
      "asked on the 19th",
    ]);
  });

  it("takes no message when none is given, and names the actor it expects", async () => {
    const target = await box({ feed: {} });
    await ok(
      agentOf(target)("wait", "feed", "landing", "--by", "alice", "--json"),
    );
    expect(await lastEntry(target, "feed")).toEqual(["wait: landing (alice)"]);
  });

  it("sets a wait on a BACKLOG task, where it shows as a label", async () => {
    const target = await box({ later: { status: "BACKLOG" } });
    const agent = agentOf(target);
    const waiting = await ok(agent("wait", "later", "landing", "--json"));
    expect(waiting).toMatchObject({
      status: "BACKLOG",
      situation: "backlog",
      waits: { for: "landing", by: null },
    });
    expect(await ids(agent("list", "--pending", "--json"))).toEqual([]);
  });

  it("changes the wait to another event, and the entry names the one it replaced", async () => {
    const target = await box({ change: LANDING });
    const changed = await ok(
      agentOf(target)(
        "wait",
        "change",
        "answer",
        "--by",
        "bob",
        "-m",
        "landed; bob owes the release note",
        "--json",
      ),
    );
    expect(changed.waits).toMatchObject({ for: "answer", by: "bob" });
    expect(changed.waits!.since).not.toBe(FIXTURE_TIME);
    expect(await lastEntry(target, "change")).toEqual([
      "wait: answer (bob)",
      `waited for landing (alice) since ${FIXTURE_TIME}`,
      "landed; bob owes the release note",
    ]);
  });

  it("needs a message to replace a wait, since it ends one, and no force stands in for it", async () => {
    const target = await box({ change: LANDING });
    const before = await target.read(".tasks/change/task.md");
    for (const argv of [
      ["answer", "--by", "alice"],
      ["landing", "--by", "bob"],
      ["landing"],
      ["answer", "--by", "alice", "--force"],
    ]) {
      const error = await refused(
        agentOf(target)("wait", "change", ...argv, "--json"),
        2,
      );
      expect(error.message, argv.join(" ")).toContain(
        "replacing it ends that wait and needs a message",
      );
      expect(error.details, argv.join(" ")).toMatchObject({
        option: "--message",
        waits: { for: "landing", by: "alice" },
      });
    }
    expect(await target.read(".tasks/change/task.md")).toBe(before);
    expect(await target.exists(".tasks/change/log.md")).toBe(false);
  });

  it("only logs when the task already waits for that event on that actor", async () => {
    const target = await box({ change: LANDING });
    const before = await target.read(".tasks/change/task.md");
    const same = await ok(
      agentOf(target)("wait", "change", "landing", "--by", "alice", "--json"),
    );
    expect(same.waits).toEqual({
      for: "landing",
      by: "alice",
      since: FIXTURE_TIME,
    });
    expect(await target.read(".tasks/change/task.md")).toBe(before);
    expect(await lastEntry(target, "change")).toEqual([
      "wait: landing (alice)",
    ]);
  });

  it("refuses a task that is being worked, pointing at pause --until", async () => {
    const target = await box({ change: WORKED });
    const error = await refused(
      agentOf(target)("wait", "change", "landing", "--json"),
      4,
    );
    expect(error.details).toMatchObject({
      kind: "illegal-transition",
      from: "IN_PROGRESS",
      allowed: ["BACKLOG", "TODO", "PAUSED"],
    });
    expect(error.message).toContain("tasks pause change --until <event>");
  });

  it("refuses a task whose task.md records a claimant, whatever its status", async () => {
    const target = await box({ stale: { claimed_by: "alice" } });
    const before = await target.read(".tasks/stale/task.md");
    for (const force of [[], ["--force"]]) {
      const error = await refused(
        agentOf(target)("wait", "stale", "answer", ...force, "--json"),
        4,
      );
      expect(error.details).toMatchObject({
        kind: "illegal-transition",
        from: "TODO",
        claimed_by: "alice",
      });
      expect(error.message).toContain("records alice as its claimant");
    }
    expect(await target.read(".tasks/stale/task.md")).toBe(before);
  });

  it("is authorized like every other write, and says what it would do", async () => {
    const target = await box({ owned: { assignee: "bob" } });
    const agent = agentOf(target);
    const error = await refused(agent("wait", "owned", "landing", "--json"), 4);
    expect(error.details).toMatchObject({ kind: "authorization" });
    expect(error.message).toContain("put it on a wait");

    await ok(agent("wait", "owned", "landing", "--force", "--json"));
    expect(await lastEntry(target, "owned")).toEqual([
      "wait: landing (forced)",
    ]);
  });
});

/* ------------------------------------------------------------------------ */
/* unwait                                                                   */
/* ------------------------------------------------------------------------ */

describe("unwait", () => {
  it("ends the wait on evidence and leaves the status as it is", async () => {
    const target = await box({
      feed: { waits: { for: "partner-answer" } },
    });
    const agent = agentOf(target);
    const ended = await ok(
      agent(
        "unwait",
        "feed",
        "-m",
        "answered: the feed format is confirmed",
        "--json",
      ),
    );
    expect(ended).toMatchObject({
      status: "TODO",
      situation: "ready",
      ready: true,
    });
    expect("waits" in ended).toBe(false);
    expect(await target.read(".tasks/feed/task.md")).not.toContain("waits");
    expect(await lastEntry(target, "feed")).toEqual([
      "unwait",
      `waited for partner-answer since ${FIXTURE_TIME}`,
      "answered: the feed format is confirmed",
    ]);
  });

  it("needs a message, and no force stands in for it", async () => {
    const target = await box({ change: LANDING });
    const agent = agentOf(target);
    for (const argv of [[], ["--force"], ["-m", "  "]]) {
      const error = await refused(
        agent("unwait", "change", ...argv, "--json"),
        2,
      );
      expect(error.details, argv.join(" ")).toMatchObject({
        command: "unwait",
        option: "--message",
      });
    }
    expect(await target.read(".tasks/change/task.md")).toContain(
      "waits: {for: landing",
    );
  });

  it("refuses a task that waits for nothing", async () => {
    const target = await box({ free: {} });
    const error = await refused(
      agentOf(target)("unwait", "free", "-m", "nothing to end", "--json"),
      4,
    );
    expect(error.details).toMatchObject({ kind: "not-waiting", id: "free" });
  });
});

/* ------------------------------------------------------------------------ */
/* What ends a wait, and what leaves it                                     */
/* ------------------------------------------------------------------------ */

describe("what ends a wait", () => {
  it("claim, with the reason work resumes and never without it", async () => {
    const target = await box({ change: LANDING });
    const agent = agentOf(target);
    for (const argv of [[], ["--force"]]) {
      const error = await refused(
        agent("claim", "change", ...argv, "--json"),
        2,
      );
      expect(error.details, argv.join(" ")).toMatchObject({
        command: "claim",
        option: "--message",
        id: "change",
        waits: { for: "landing", by: "alice" },
      });
    }
    expect(await target.read(".tasks/change/task.md")).toContain(
      "status: PAUSED",
    );

    const claimed = await ok(
      agent("claim", "change", "-m", "review comments to address", "--json"),
    );
    expect(claimed.status).toBe("IN_PROGRESS");
    expect("waits" in claimed).toBe(false);
    expect(await lastEntry(target, "change")).toEqual([
      "claim: PAUSED → IN_PROGRESS",
      `waited for landing (alice) since ${FIXTURE_TIME}`,
      "review comments to address",
    ]);

    // The round is over: the wait is set again.
    const again = await ok(
      agent(
        "pause",
        "change",
        "--until",
        "landing",
        "--by",
        "alice",
        "-m",
        "comments addressed",
        "--json",
      ),
    );
    expect(again.situation).toBe("pending");
  });

  it("done, on the evidence that the change landed", async () => {
    const target = await box({ change: LANDING });
    const done = await ok(
      agentOf(target)(
        "done",
        "change",
        "-m",
        "merged as abc123 (#12); docs: none needed",
        "--json",
      ),
    );
    expect(done.status).toBe("DONE");
    expect("waits" in done).toBe(false);
    expect(await target.read(".tasks/change/task.md")).not.toContain("waits");
    expect(await lastEntry(target, "change")).toEqual([
      "done: PAUSED → DONE",
      `waited for landing (alice) since ${FIXTURE_TIME}`,
      "merged as abc123 (#12); docs: none needed",
    ]);
  });

  it("cancel, for the task and for every descendant it cancels", async () => {
    const target = await box({
      epic: { ...LANDING, waits: { for: "answer", by: "alice" } },
      "epic/part": { waits: { for: "partner-answer" } },
      "epic/plain": {},
    });
    await ok(agentOf(target)("cancel", "epic", "-m", "dropped", "--json"));
    for (const id of ["epic", "epic/part", "epic/plain"]) {
      const text = await target.read(`.tasks/${id}/task.md`);
      expect(text, id).toContain("status: CANCELLED");
      expect(text, id).not.toContain("waits");
    }
    expect(await lastEntry(target, "epic/part")).toEqual([
      "cancel with epic: TODO → CANCELLED",
      `waited for partner-answer since ${FIXTURE_TIME}`,
      "dropped",
    ]);
    expect(await lastEntry(target, "epic/plain")).toEqual([
      "cancel with epic: TODO → CANCELLED",
      "dropped",
    ]);
    expect(await lastEntry(target, "epic")).toEqual([
      "cancel: PAUSED → CANCELLED",
      `waited for answer (alice) since ${FIXTURE_TIME}`,
      "reached: epic/part, epic/plain",
      "dropped",
    ]);
  });

  it("leaves nothing behind: a task closed while waiting and reopened has no wait", async () => {
    const target = await box({ change: LANDING });
    const agent = agentOf(target);
    await ok(agent("done", "change", "-m", "landed", "--json"));
    const reopened = await ok(
      agent("reopen", "change", "-m", "not quite", "--json"),
    );
    expect(reopened.status).toBe("PAUSED");
    expect(reopened.situation).toBe("ready");
    expect("waits" in reopened).toBe(false);
  });
});

describe("what leaves a wait as it is", () => {
  const WAIT = { for: "landing", by: "alice", since: FIXTURE_TIME };

  it("assign, unassign, priority and the dependency edits", async () => {
    const target = await box({ change: LANDING, other: {} });
    const agent = agentOf(target);
    for (const argv of [
      ["assign", "change", "agent"],
      ["unassign", "change"],
      ["priority", "change", "high"],
      ["dep", "add", "change", "other"],
      ["dep", "rm", "change", "other"],
      ["after", "add", "change", "other"],
    ]) {
      const result = await agent(...argv);
      expect(result.code, `${argv.join(" ")}: ${result.stderr}`).toBe(0);
    }
    const shown = await ok(agent("show", "change", "--json"));
    expect(shown.waits).toEqual(WAIT);
    expect(shown.situation).toBe("pending");
  });

  it("defer and schedule: a deferred waiting task is parked with its wait as a label", async () => {
    const target = await box({ change: LANDING });
    const agent = agentOf(target);
    const deferred = await ok(agent("defer", "change", "--json"));
    expect(deferred).toMatchObject({
      status: "BACKLOG",
      situation: "parked",
      waits: WAIT,
    });
    // The situation flag leaves it out; it is there for whoever lists it.
    expect(await ids(agent("list", "--pending", "--json"))).toEqual([]);
    expect(await ids(agent("list", "--parked", "--json"))).toEqual(["change"]);

    const scheduled = await ok(agent("schedule", "change", "--json"));
    expect(scheduled).toMatchObject({
      status: "PAUSED",
      situation: "pending",
      waits: WAIT,
    });
  });

  it("move, which takes the wait with the task", async () => {
    const target = await box({ change: LANDING });
    const agent = agentOf(target);
    const moved = await agent("move", "change", "payments/change");
    expect(moved.code, moved.stderr).toBe(0);
    const shown = await ok(agent("show", "payments/change", "--json"));
    expect(shown.waits).toEqual(WAIT);
  });
});

/* ------------------------------------------------------------------------ */
/* A step expected of an actor                                              */
/* ------------------------------------------------------------------------ */

describe("a step expected of an actor", () => {
  const TASKS: Record<string, TaskSpec> = {
    change: LANDING,
    // Assigned to bob; the event is still expected of alice.
    owned: { ...LANDING, assignee: "bob" },
    // Assigned to alice and waiting on her: the assignment says it already.
    kept: { ...LANDING, assignee: "alice" },
    inbox: { assignee: "alice" },
    // A wait that names nobody.
    feed: { waits: { for: "partner-answer" } },
  };

  async function mineOf(target: Sandbox, actor: string) {
    const result = await as(target, actor)("mine", "--json");
    expect(result.code, result.stderr).toBe(0);
    return result
      .json<Rows>()
      .tasks.map((task) => [task.id, task.yours] as const);
  }

  it("is in their mine as expected, after their inbox, whoever may write to the task", async () => {
    const target = await box(TASKS);
    expect(await mineOf(target, "alice")).toEqual([
      ["kept", "inbox"],
      ["inbox", "inbox"],
      ["change", "expected"],
      ["owned", "expected"],
    ]);
    // Being expected to act gives her no right over the task that is bob's.
    const error = await refused(
      as(target, "alice")("unwait", "owned", "-m", "merged", "--json"),
      4,
    );
    expect(error.details).toMatchObject({ kind: "authorization" });
  });

  it("is in nobody else's mine, and a wait that names nobody is in nobody's", async () => {
    const target = await box(TASKS);
    expect(await mineOf(target, "agent")).toEqual([]);
    expect(await mineOf(target, "bob")).toEqual([["owned", "inbox"]]);
  });

  it("is marked on every row that reports state, for the caller alone", async () => {
    const target = await box(TASKS);
    const seenBy = async (actor: string) => {
      const result = await as(target, actor)("show", "change", "--json");
      return result.json<TaskWithDerivedJson>().yours;
    };
    expect(await seenBy("alice")).toBe("expected");
    expect(await seenBy("agent")).toBeNull();
  });

  it("counts under what is on the caller, on the screen of the bare command", async () => {
    const target = await box(TASKS);
    const screen = await target.runWith({
      env: { ...PLAIN_TERMINAL_ENV, [ACTOR_ENV]: "alice" },
    });
    expect(screen.code, screen.stderr).toBe(0);
    expect(screen.stdout).toContain("on you 4 ·");
    const agents = await target.runWith({
      env: { ...PLAIN_TERMINAL_ENV, [ACTOR_ENV]: "agent" },
    });
    expect(agents.stdout).toContain("on you 0 ·");
  });

  it("says so when nothing is, where the tree declares events", async () => {
    const target = await box({ free: {} });
    const none = await target.runWith(
      { env: { ...PLAIN_TERMINAL_ENV, [ACTOR_ENV]: "alice" } },
      "mine",
    );
    expect(none.stdout).toContain(
      "Nothing claimed by or assigned to you, and no step expected of you.",
    );
  });
});

/* ------------------------------------------------------------------------ */
/* The vocabulary                                                           */
/* ------------------------------------------------------------------------ */

describe("the vocabulary of events", () => {
  it("makes the three commands usage errors in a tree that declares no events", async () => {
    sandbox = await treeSandbox({
      actors: ACTORS,
      tasks: {
        change: WORKED,
        free: {},
        other: { status: "PAUSED", state: true },
      },
    });
    const agent = agentOf(sandbox);
    for (const argv of [
      ["pause", "change", "--until", "landing", "-m", "x"],
      ["wait", "free", "landing"],
      ["unwait", "other", "-m", "x"],
    ]) {
      const error = await refused(agent(...argv, "--json"), 2);
      expect(error.message, argv.join(" ")).toContain("declares no events");
      expect(error.details, argv.join(" ")).toMatchObject({ key: "events" });
      expect(String(error.details.file), argv.join(" ")).toMatch(
        /\.tasks\/config\.yml$/,
      );
    }
    // Nothing was written: the worked task is still being worked.
    expect(await sandbox.read(".tasks/change/task.md")).toContain(
      "status: IN_PROGRESS",
    );
  });

  it("refuses an event the tree does not list, naming the ones it lists", async () => {
    const target = await box({ change: WORKED, free: {} });
    const agent = agentOf(target);
    for (const argv of [
      ["pause", "change", "--until", "deploy", "-m", "x"],
      ["wait", "free", "deploy"],
    ]) {
      const error = await refused(agent(...argv, "--json"), 2);
      expect(error.message, argv.join(" ")).toContain('Unknown event "deploy"');
      expect(error.details, argv.join(" ")).toMatchObject({
        field: "event",
        value: "deploy",
        events: ["landing", "answer", "partner-answer"],
      });
    }
  });

  it("refuses a --by the roster does not list, naming the roster", async () => {
    const target = await box({ free: {} });
    const error = await refused(
      agentOf(target)("wait", "free", "landing", "--by", "carol", "--json"),
      2,
    );
    expect(error.details).toMatchObject({
      field: "--by",
      value: "carol",
      actors: ["alice", "agent", "bob"],
    });
  });

  it("refuses --by without an event, and a name that is no event name", async () => {
    const target = await box({ change: WORKED, free: {} });
    const agent = agentOf(target);
    const by = await refused(
      agent("pause", "change", "--by", "alice", "-m", "x", "--json"),
      2,
    );
    expect(by.details).toMatchObject({ command: "pause", option: "--by" });
    const name = await refused(
      agent("wait", "free", "The Landing", "--json"),
      2,
    );
    expect(name.details).toMatchObject({
      field: "event",
      value: "The Landing",
    });
  });

  it("keeps and ends a wait whose event the list no longer has", async () => {
    const target = await box({ change: LANDING, free: {} }, { events: {} });
    const agent = agentOf(target);
    // No event can be waited for any more.
    const error = await refused(agent("wait", "free", "landing", "--json"), 2);
    expect(error.details).toMatchObject({ field: "event", events: [] });
    // The wait that is there stays until someone ends it.
    expect(await ids(agent("list", "--pending", "--json"))).toEqual(["change"]);
    const ended = await ok(
      agent("unwait", "change", "-m", "merged long ago", "--json"),
    );
    expect(ended.situation).toBe("ready");
  });

  it("judges a task of a listed project by that tree's events", async () => {
    sandbox = await treeSandbox({ actors: ACTORS, tasks: { here: {} } });
    await sandbox.project("api", "../api", {
      events: { landing: "merged" },
      tasks: { there: {} },
    });
    const agent = agentOf(sandbox);
    const waiting = await ok(agent("wait", "api:there", "landing", "--json"));
    expect(waiting).toMatchObject({
      id: "api:there",
      situation: "pending",
      waits: { for: "landing", by: null },
    });
    // The local tree declares none.
    const error = await refused(agent("wait", "here", "landing", "--json"), 2);
    expect(error.message).toContain("declares no events");
  });
});
