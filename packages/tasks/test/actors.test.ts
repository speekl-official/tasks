import path from "node:path";
import { Readable } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { HooksInstallJson } from "../src/commands/hooks.js";
import type {
  ActorsJson,
  TaskWithDerivedJson,
  ValidationJson,
} from "../src/core/types.js";
import { ACTOR_ENV, CONFIG_FILENAME } from "../src/core/types.js";
import { ExitCode } from "../src/errors.js";
import type { Sandbox } from "./helpers.js";
import { treeSandbox } from "./helpers.js";
import { errorOf, frontmatterOf, plain } from "./transitions-support.js";

/**
 * The roster: `actors:` in `config.yml`. A name typed for someone else must
 * be on it, the identity a command resolves for itself is only diagnosed,
 * validation reports the names open tasks carry that it lacks, and `actors`
 * shows who is around.
 */

let sandbox: Sandbox;

afterEach(async () => {
  await sandbox?.cleanup();
});

const ROSTER = {
  alice: "maintainer; approves plans and does releases",
  tester: null,
  agent: "the coding agent",
};

function configFile(s: Sandbox): string {
  return path.join(s.tasksDir, CONFIG_FILENAME);
}

describe("a typed actor against the roster", () => {
  it("assign refuses an actor the roster lacks, naming the listed ones and the file", async () => {
    sandbox = await treeSandbox({ actors: ROSTER, tasks: { a: {} } });
    const result = await sandbox.run("assign", "a", "Alice", "--json");
    expect(result.code).toBe(ExitCode.Usage);
    const error = errorOf(result);
    expect(error.code).toBe("USAGE");
    expect(error.details).toEqual({
      field: "actor",
      value: "Alice",
      actors: ["alice", "tester", "agent"],
      file: configFile(sandbox),
    });
    expect(error.message).toBe(
      `Unknown actor "Alice": ${configFile(sandbox)} lists alice, tester, agent under actors:; use one of them or add "Alice" there. Did you mean alice?`,
    );
    expect((await frontmatterOf(sandbox, "a")).assignee).toBeNull();
    expect(await sandbox.exists(".tasks/a/log.md")).toBe(false);
  });

  it("assign and handoff accept a listed actor and refuse an unlisted one", async () => {
    sandbox = await treeSandbox({
      actors: ROSTER,
      tasks: { a: {}, b: { status: "IN_PROGRESS", state: true } },
    });
    expect((await sandbox.run("assign", "a", "alice")).code).toBe(0);
    expect((await frontmatterOf(sandbox, "a")).assignee).toBe("alice");

    const refused = await sandbox.run(
      "handoff",
      "b",
      "bob",
      "-m",
      "x",
      "--json",
    );
    expect(refused.code).toBe(ExitCode.Usage);
    expect(errorOf(refused).message).not.toContain("Did you mean");
    expect((await frontmatterOf(sandbox, "b")).status).toBe("IN_PROGRESS");

    expect((await sandbox.run("handoff", "b", "agent", "-m", "x")).code).toBe(
      0,
    );
    expect(await frontmatterOf(sandbox, "b")).toMatchObject({
      status: "PAUSED",
      assignee: "agent",
    });
  });

  it("judges assign and handoff by the roster of the tree that holds the task, and --force lifts nothing", async () => {
    sandbox = await treeSandbox({ actors: ROSTER });
    const backend = await sandbox.project("backend", "../backend", {
      actors: { bob: null, tester: null },
      tasks: { x: {}, y: { status: "IN_PROGRESS", state: true } },
    });
    expect((await sandbox.run("assign", "backend:x", "bob")).code).toBe(0);
    const refused = await sandbox.run("assign", "backend:x", "alice", "--json");
    expect(refused.code).toBe(ExitCode.Usage);
    expect(errorOf(refused).details).toMatchObject({
      actors: ["bob", "tester"],
      file: path.join(backend, ".tasks", CONFIG_FILENAME),
    });
    const forced = await sandbox.run(
      "handoff",
      "backend:y",
      "alice",
      "-m",
      "x",
      "--force",
      "--json",
    );
    expect(forced.code).toBe(ExitCode.Usage);
    expect((await frontmatterOf(sandbox, "y", backend)).status).toBe(
      "IN_PROGRESS",
    );
  });

  it("refuses an unlisted name before judging the transition itself", async () => {
    sandbox = await treeSandbox({
      actors: ROSTER,
      tasks: { done: { status: "DONE" } },
    });
    // A bad argument is a usage error, like a name that fails the pattern,
    // whatever the task's state would have said.
    expect((await sandbox.run("assign", "done", "zed", "--json")).code).toBe(
      ExitCode.Usage,
    );
    expect((await sandbox.run("assign", "done", "alice", "--json")).code).toBe(
      ExitCode.Conflict,
    );
  });

  it("constrains nothing without a roster", async () => {
    sandbox = await treeSandbox({ tasks: { a: {} } });
    expect((await sandbox.run("assign", "a", "whoever")).code).toBe(0);
    expect((await frontmatterOf(sandbox, "a")).assignee).toBe("whoever");
  });

  it("judges new --assign by the roster of the tree that holds the task", async () => {
    sandbox = await treeSandbox({ actors: ROSTER });
    const backend = await sandbox.project("backend", "../backend", {
      actors: { bob: null, tester: null },
    });

    const foreign = await sandbox.run(
      "new",
      "backend:x",
      "X",
      "--assign",
      "bob",
      "--json",
    );
    expect(foreign.code).toBe(0);
    expect(foreign.json<TaskWithDerivedJson>().assignee).toBe("bob");

    const refused = await sandbox.run(
      "new",
      "backend:y",
      "Y",
      "--assign",
      "alice",
      "--json",
    );
    expect(refused.code).toBe(ExitCode.Usage);
    expect(errorOf(refused).details).toEqual({
      field: "--assign",
      value: "alice",
      actors: ["bob", "tester"],
      file: path.join(backend, ".tasks", CONFIG_FILENAME),
    });
    expect(await sandbox.exists("../backend/.tasks/y")).toBe(false);

    const local = await sandbox.run(
      "new",
      "z",
      "Z",
      "--assign",
      "bob",
      "--json",
    );
    expect(local.code).toBe(ExitCode.Usage);
    expect(errorOf(local).details).toMatchObject({
      actors: ["alice", "tester", "agent"],
      file: configFile(sandbox),
    });
    expect(await sandbox.exists(".tasks/z")).toBe(false);
    expect((await sandbox.run("new", "w", "W", "--assign", "alice")).code).toBe(
      0,
    );
  });

  it("refuses an --as the roster lacks and only diagnoses the operator behind it", async () => {
    sandbox = await treeSandbox({
      actors: { alice: ROSTER.alice, agent: null },
      tasks: { a: {} },
    });
    const refused = await sandbox.run("mine", "--as", "bob", "--json");
    expect(refused.code).toBe(ExitCode.Usage);
    expect(errorOf(refused).details).toMatchObject({
      field: "--as",
      value: "bob",
      actors: ["alice", "agent"],
    });

    // The operator, tester, is not listed: a warning, not a refusal.
    const done = await sandbox.run("assign", "a", "agent", "--as", "alice");
    expect(done.code).toBe(0);
    expect(plain(done.stderr)).toContain(
      `operator tester is not listed under actors: in ${configFile(sandbox)} (alice, agent); set your name once to a listed one`,
    );
    expect((await frontmatterOf(sandbox, "a")).assignee).toBe("agent");

    // A listed operator behind a listed --as: nothing to say.
    const quiet = await sandbox.runWith(
      { env: { [ACTOR_ENV]: "alice" } },
      "unassign",
      "a",
      "--as",
      "agent",
    );
    expect(quiet.code).toBe(0);
    expect(quiet.stderr).toBe("");
  });

  it("diagnoses an identity the roster lacks on reads, silently under --json, and refuses its writes", async () => {
    sandbox = await treeSandbox({
      actors: { alice: ROSTER.alice, agent: null },
      tasks: { a: {} },
    });
    const result = await sandbox.run("ready");
    expect(result.code).toBe(0);
    expect(plain(result.stderr)).toBe(
      `! actor tester is not listed under actors: in ${configFile(sandbox)} (alice, agent); reads go on, writes are refused. Set your name once to a listed one — git config --global tasks.actor <name>, or ${ACTOR_ENV} — or add tester there.\n`,
    );
    // Under --json stderr is reserved for the error envelope.
    const json = await sandbox.run("ready", "--json");
    expect(json.stderr).toBe("");
    expect(json.json<{ count: number }>().count).toBe(1);

    // A write under the unlisted name is refused before anything is touched.
    const before = await sandbox.read(".tasks/a/task.md");
    const refused = await sandbox.run("claim", "a", "--json");
    expect(refused.code).toBe(ExitCode.Usage);
    expect(errorOf(refused).details).toEqual({
      field: "actor",
      value: "tester",
      actors: ["alice", "agent"],
      file: configFile(sandbox),
    });
    expect(errorOf(refused).message).toContain(
      "a write under a name the roster lacks is refused",
    );
    expect(await sandbox.read(".tasks/a/task.md")).toBe(before);
    expect(await sandbox.exists(".tasks/a/log.md")).toBe(false);

    // A name off by case alone is refused with the near match suggested.
    const near = await sandbox.runWith(
      { env: { [ACTOR_ENV]: "Agent" } },
      "claim",
      "a",
      "--json",
    );
    expect(near.code).toBe(ExitCode.Usage);
    expect(errorOf(near).message).toContain("Did you mean agent?");
    // An e-mail address a git name fell back to suggests its local part.
    const mail = await sandbox.runWith(
      { env: { [ACTOR_ENV]: "alice@example.com" } },
      "claim",
      "a",
      "--json",
    );
    expect(errorOf(mail).message).toContain(
      "git config --global tasks.actor alice",
    );

    // Regenerating index.md records no actor: not refused.
    expect((await sandbox.run("reindex")).code).toBe(0);

    const listed = await sandbox.runWith(
      { env: { [ACTOR_ENV]: "agent" } },
      "claim",
      "a",
    );
    expect(listed.code).toBe(0);
    expect(listed.stderr).toBe("");
    expect((await frontmatterOf(sandbox, "a")).claimed_by).toBe("agent");
  });

  it("hooks install refuses an actor the roster lacks and writes nothing", async () => {
    sandbox = await treeSandbox({ actors: { alice: null } });
    const refused = await sandbox.run("hooks", "install", "--json");
    expect(refused.code).toBe(ExitCode.Usage);
    const error = errorOf(refused);
    expect(error.details).toEqual({
      field: "--actor",
      value: "agent",
      actors: ["alice"],
      file: configFile(sandbox),
    });
    expect(error.message).toContain("pass --actor <name> with one of them");
    expect(await sandbox.exists(".claude")).toBe(false);

    // The roster is read from config.yml, so a broken one is refused too.
    await sandbox.write(".tasks/config.yml", "version: 2\nnonsense: 1\n");
    const broken = await sandbox.run("hooks", "install", "--json");
    expect(broken.code).toBe(ExitCode.Usage);
    expect(errorOf(broken).message).toContain('unknown key "nonsense"');
    expect(await sandbox.exists(".claude")).toBe(false);
    await sandbox.write(".tasks/config.yml", "version: 2\nactors:\n  alice:\n");

    const result = await sandbox.run(
      "hooks",
      "install",
      "--actor",
      "alice",
      "--json",
    );
    expect(result.code).toBe(0);
    expect(result.json<HooksInstallJson>()).toMatchObject({
      installed: true,
      actor: "alice",
    });
  });
});

describe("validate", () => {
  it("warns about an open task's assignee or claimant the roster lacks", async () => {
    sandbox = await treeSandbox({
      actors: { alice: null, tester: null },
      tasks: {
        a: { assignee: "bob" },
        b: { status: "IN_PROGRESS", claimed_by: "carol" },
        c: { status: "DONE", assignee: "dave" },
        d: { assignee: "alice" },
        e: { status: "IN_PROGRESS" },
      },
    });
    const result = await sandbox.run("validate", "--json");
    expect(result.code).toBe(0);
    const findings = result.json<ValidationJson>().findings;
    expect(
      findings.map(({ severity, kind, task }) => ({ severity, kind, task })),
    ).toEqual([
      { severity: "warning", kind: "unknown-actor", task: "a" },
      { severity: "warning", kind: "unknown-actor", task: "b" },
    ]);
    expect(findings[0]!.message).toBe(
      "is assigned to bob, who is not listed under actors: in config.yml (alice, tester); `tasks assign` a listed actor, or add the name there",
    );
    expect(findings[1]!.message).toContain(
      "is claimed by carol, who is not listed",
    );
  });

  it("reports nothing without a roster", async () => {
    sandbox = await treeSandbox({
      tasks: { a: { assignee: "bob" }, b: { status: "IN_PROGRESS" } },
    });
    const result = await sandbox.run("validate", "--json");
    expect(result.code).toBe(0);
    expect(result.json<ValidationJson>().findings).toEqual([]);
  });
});

describe("owners", () => {
  /** A flat tree: groups, no epics, so nobody is an ancestor's assignee. */
  const PEOPLE = { alice: null, bob: null, agent: "the coding agent" };
  const GIVEN = {
    "ops/a": { assignee: "agent" },
    "ops/b": { assignee: "agent" },
    "ops/c": { assignee: "agent" },
    "ops/d": { assignee: "agent" },
    "ops/e": { assignee: "agent" },
    "ops/free": {},
    "ops/hers": { assignee: "alice" },
    "ops/live": {
      status: "IN_PROGRESS" as const,
      claimed_by: "agent",
      claimed_session: "s1",
      assignee: "agent",
      state: true,
    },
    "ops/gone": {
      status: "IN_PROGRESS" as const,
      claimed_by: "agent",
      claimed_session: "s0",
      assignee: "agent",
      state: true,
    },
  };

  async function tree(owners?: string[]): Promise<void> {
    sandbox = await treeSandbox({ actors: PEOPLE, owners, tasks: GIVEN });
    await sandbox.write(".tasks/.locks/sessions/s1", "");
    await sandbox.write(".tasks/.locks/sessions/s0", "ended\n");
  }

  const as = (actor: string) => ({ env: { [ACTOR_ENV]: actor } });

  /** What a planner does to a task given to the agent, one task each. */
  const PLANNING: Array<[string, string[]]> = [
    ["ops/a", ["priority", "ops/a", "high"]],
    ["ops/b", ["defer", "ops/b"]],
    ["ops/c", ["unassign", "ops/c"]],
    ["ops/d", ["done", "ops/d", "-m", "done elsewhere"]],
    ["ops/e", ["claim", "ops/e"]],
  ];

  it("lets an owner replan what was assigned to the agent, without force", async () => {
    await tree(["alice"]);
    for (const [id, argv] of PLANNING) {
      const result = await sandbox.runWith(as("alice"), ...argv, "--json");
      expect(result.code, argv.join(" ")).toBe(0);
      expect(result.json<TaskWithDerivedJson>().id).toBe(id);
    }
    expect((await frontmatterOf(sandbox, "ops/a")).priority).toBe("high");
    expect((await frontmatterOf(sandbox, "ops/b")).status).toBe("BACKLOG");
    expect((await frontmatterOf(sandbox, "ops/c")).assignee).toBeNull();
    expect((await frontmatterOf(sandbox, "ops/d")).status).toBe("DONE");
    expect((await frontmatterOf(sandbox, "ops/e")).claimed_by).toBe("alice");
    // Nothing was forced: the log says what happened and no more.
    expect(await sandbox.read(".tasks/ops/b/log.md")).not.toContain("forced");
  });

  it("lets an owner make the other writes too: state.md, a dependency, a delete", async () => {
    await tree(["alice"]);
    vi.spyOn(process, "stdin", "get").mockReturnValue(
      Readable.from([
        Buffer.from("## Next\n- ask the provider\n"),
      ]) as unknown as typeof process.stdin,
    );
    const state = await sandbox.runWith(
      as("alice"),
      "state",
      "ops/a",
      "--json",
    );
    expect(state.code).toBe(0);
    expect(await sandbox.read(".tasks/ops/a/state.md")).toContain(
      "ask the provider",
    );
    expect(
      (await sandbox.runWith(as("alice"), "dep", "add", "ops/b", "ops/free"))
        .code,
    ).toBe(0);
    expect((await sandbox.runWith(as("alice"), "delete", "ops/c")).code).toBe(
      0,
    );
  });

  it("keeps a live claim out of an owner's reach, and lets an owner past an orphaned one", async () => {
    await tree(["alice"]);
    for (const argv of [
      ["priority", "ops/live", "high"],
      ["pause", "ops/live", "-m", "stop"],
      ["defer", "ops/live"],
    ]) {
      const refused = await sandbox.runWith(as("alice"), ...argv, "--json");
      expect(refused.code, argv.join(" ")).toBe(4);
      expect(errorOf(refused).details, argv.join(" ")).toMatchObject({
        kind: argv[0] === "defer" ? "illegal-transition" : "authorization",
      });
    }
    const forced = await sandbox.runWith(
      as("alice"),
      "priority",
      "ops/live",
      "high",
      "--force",
    );
    expect(forced.code).toBe(0);

    // The session that held `ops/gone` ended: the claim protects nothing.
    const past = await sandbox.runWith(
      as("alice"),
      "pause",
      "ops/gone",
      "-m",
      "taking it back",
      "--json",
    );
    expect(past.code).toBe(0);
    expect(await sandbox.read(".tasks/ops/gone/log.md")).toContain(
      "supersedes agent s:s0",
    );
  });

  it("refuses a person who is no owner as it always did, naming the owner", async () => {
    await tree(["alice"]);
    for (const [, argv] of PLANNING) {
      const refused = await sandbox.runWith(as("bob"), ...argv, "--json");
      expect(refused.code, argv.join(" ")).toBe(4);
      const error = errorOf(refused);
      expect(error.details, argv.join(" ")).toMatchObject({
        kind: "authorization",
        assignee: "agent",
      });
      expect(error.message).toContain(
        "only agent, the assignee of an ancestor or the owner of this tree (alice) may",
      );
    }
    expect((await frontmatterOf(sandbox, "ops/a")).priority).toBe("normal");
  });

  it("refuses everyone but the assignee in a tree that names no owners", async () => {
    await tree();
    for (const [, argv] of PLANNING) {
      const refused = await sandbox.runWith(as("alice"), ...argv, "--json");
      expect(refused.code, argv.join(" ")).toBe(4);
      const error = errorOf(refused);
      expect(error.details, argv.join(" ")).toMatchObject({
        kind: "authorization",
      });
      expect(error.message).toContain(
        "only agent or the assignee of an ancestor may",
      );
      expect(error.message).not.toContain("owner");
    }
  });

  it("changes nobody's ready set: an owner holds nothing", async () => {
    const ids = async (actor: string): Promise<string[]> => {
      const result = await sandbox.runWith(as(actor), "ready", "--json");
      return result
        .json<{ tasks: TaskWithDerivedJson[] }>()
        .tasks.map((task) => task.id);
    };
    await tree();
    const without = { agent: await ids("agent"), alice: await ids("alice") };
    await sandbox.cleanup();
    await tree(["alice"]);
    expect({ agent: await ids("agent"), alice: await ids("alice") }).toEqual(
      without,
    );
    // The agent's queue, and for the owner only what is free or hers.
    expect(without.agent).toEqual([
      "ops/a",
      "ops/b",
      "ops/c",
      "ops/d",
      "ops/e",
      "ops/free",
    ]);
    expect(without.alice).toEqual(["ops/free", "ops/hers"]);
    // An assigned task held nothing more for being reachable by an owner.
    const mine = await sandbox.runWith(as("alice"), "mine", "--json");
    expect(
      mine.json<{ tasks: TaskWithDerivedJson[] }>().tasks.map((t) => t.id),
    ).toEqual(["ops/hers"]);
  });

  it.each([
    ["an owner the roster does not list", "owners: [carol]", "is not listed"],
    ["the agent", "owners: [agent]", "is an agent"],
    ["an actor of type agent", "owners: [codex]", "is an agent"],
  ])(
    "refuses %s as a usage error on every command",
    async (_what, key, said) => {
      sandbox = await treeSandbox({
        actors: { ...PEOPLE, codex: { type: "agent" } },
        tasks: { a: {} },
      });
      const file = configFile(sandbox);
      await sandbox.write(file, `${await sandbox.read(file)}${key}\n`);
      for (const argv of [["list"], ["show", "a"], ["done", "a", "-m", "x"]]) {
        const result = await sandbox.run(...argv, "--json");
        expect(result.code, argv.join(" ")).toBe(ExitCode.Usage);
        const error = errorOf(result);
        expect(error.message).toContain(said);
        expect(error.details).toMatchObject({ file, key: "owners" });
      }
      // Nothing ran: the tree is refused before any command reads it.
      expect(await sandbox.read(".tasks/a/task.md")).toContain("status: TODO");
    },
  );

  it("refuses the agent's name as an owner whatever type the roster gives it", async () => {
    sandbox = await treeSandbox({
      actors: { ...PEOPLE, agent: { type: "person" } },
      tasks: { a: {} },
    });
    const file = configFile(sandbox);
    await sandbox.write(file, `${await sandbox.read(file)}owners: [agent]\n`);
    const result = await sandbox.run("list", "--json");
    expect(result.code).toBe(ExitCode.Usage);
    const error = errorOf(result);
    expect(error.message).toContain(
      `owner "agent" is an agent: the name is the coding agent's by convention, whatever type the roster gives it, and an owner is a person. Name the person who owns the tree instead.`,
    );
    expect(error.details).toMatchObject({ file, key: "owners" });
  });

  it("applies the owners of the tree that holds the task", async () => {
    sandbox = await treeSandbox({ actors: PEOPLE, owners: ["alice"] });
    await sandbox.project("api", "../api", {
      actors: PEOPLE,
      tasks: { x: { assignee: "agent" } },
    });
    // Alice owns the local tree, not the listed one.
    const refused = await sandbox.runWith(
      as("alice"),
      "priority",
      "api:x",
      "high",
      "--json",
    );
    expect(refused.code).toBe(4);
    expect(errorOf(refused).message).not.toContain("owner");
  });
});

describe("tasks actors", () => {
  it("says who is an owner, with a key only where the tree names owners", async () => {
    sandbox = await treeSandbox({
      actors: ROSTER,
      owners: ["alice"],
      tasks: { a: { assignee: "zed" } },
    });
    const json = (await sandbox.run("actors", "--json")).json<ActorsJson>();
    expect(json.actors.map((row) => [row.actor, row.owner])).toEqual([
      ["alice", true],
      ["tester", false],
      ["agent", false],
      ["zed", false],
    ]);
    const out = plain((await sandbox.run("actors")).stdout);
    expect(out).toMatch(/^alice +person · owner +maintainer/m);
    expect(out).toMatch(/^tester \(you\) +person +—$/m);
    expect(out).toContain(
      "3 listed actors · owner alice: may write to any task no live claim protects",
    );

    await sandbox.cleanup();
    sandbox = await treeSandbox({ actors: ROSTER, tasks: { a: {} } });
    const plainTree = (
      await sandbox.run("actors", "--json")
    ).json<ActorsJson>();
    for (const row of plainTree.actors) expect(row).not.toHaveProperty("owner");
    expect(plain((await sandbox.run("actors")).stdout)).not.toContain("owner");
  });

  it("lists an owner of a tree without a roster", async () => {
    sandbox = await treeSandbox({ owners: ["carol"], tasks: { a: {} } });
    const json = (await sandbox.run("actors", "--json")).json<ActorsJson>();
    expect(json.actors).toEqual([
      {
        actor: "carol",
        type: "person",
        description: null,
        listed: false,
        claimed: 0,
        assigned: 0,
        owner: true,
      },
      {
        actor: "tester",
        type: "person",
        description: null,
        listed: false,
        claimed: 0,
        assigned: 0,
        owner: false,
      },
    ]);
  });

  it("lists an actor that only an open task's wait names, without counting it", async () => {
    sandbox = await treeSandbox({
      events: { answer: "someone answers outside the tree" },
      tasks: {
        asked: { waits: { for: "answer", by: "reviewer" } },
        closed: { status: "DONE", waits: { for: "answer", by: "gone" } },
      },
    });
    const json = (await sandbox.run("actors", "--json")).json<ActorsJson>();
    expect(json.actors).toEqual([
      {
        actor: "reviewer",
        type: "person",
        description: null,
        listed: false,
        claimed: 0,
        assigned: 0,
      },
      {
        actor: "tester",
        type: "person",
        description: null,
        listed: false,
        claimed: 0,
        assigned: 0,
      },
    ]);
  });

  async function roster(): Promise<void> {
    sandbox = await treeSandbox({
      actors: ROSTER,
      tasks: {
        a: { assignee: "alice" },
        b: { status: "IN_PROGRESS", claimed_by: "alice" },
        c: { assignee: "zed" },
        d: { status: "DONE", assignee: "bob" },
        e: { status: "IN_PROGRESS" },
      },
    });
    await sandbox.project("backend", "../backend", {
      tasks: { x: { assignee: "alice" }, y: { assignee: "yuri" } },
    });
  }

  it("lists the roster in its order with counts across the trees, then the unlisted names", async () => {
    await roster();
    const result = await sandbox.run("actors", "--json");
    expect(result.code).toBe(0);
    expect(result.json<ActorsJson>()).toEqual({
      actor: "tester",
      via: null,
      projects: ["backend"],
      actors: [
        {
          actor: "alice",
          type: "person",
          description: ROSTER.alice,
          listed: true,
          claimed: 1,
          assigned: 2,
        },
        {
          actor: "tester",
          type: "person",
          description: null,
          listed: true,
          claimed: 1,
          assigned: 0,
        },
        {
          actor: "agent",
          type: "agent",
          description: ROSTER.agent,
          listed: true,
          claimed: 0,
          assigned: 0,
        },
        {
          actor: "yuri",
          type: "person",
          description: null,
          listed: false,
          claimed: 0,
          assigned: 1,
        },
        {
          actor: "zed",
          type: "person",
          description: null,
          listed: false,
          claimed: 0,
          assigned: 1,
        },
      ],
      unavailable: [],
    });

    const local = await sandbox.run("actors", "--local", "--json");
    const json = local.json<ActorsJson>();
    expect(json.projects).toEqual([]);
    expect(json.actors.map((row) => row.actor)).toEqual([
      "alice",
      "tester",
      "agent",
      "zed",
    ]);
    expect(json.actors[0]).toMatchObject({ claimed: 1, assigned: 1 });
  });

  it("marks the caller and the names to fix in its human output", async () => {
    await roster();
    const result = await sandbox.run("actors");
    expect(result.code).toBe(0);
    const out = plain(result.stdout);
    expect(out).toMatch(
      /^alice +person +maintainer; approves plans and does releases +1 claimed · 2 assigned$/m,
    );
    expect(out).toMatch(/^tester \(you\) +person +1 claimed$/m);
    expect(out).toMatch(/^agent +agent +the coding agent +—$/m);
    expect(out).toMatch(
      /^zed +person +! not listed in this tree's config.yml +1 assigned$/m,
    );
    expect(out).toContain("3 listed actors · projects backend");
  });

  it("shows the caller and the names in use when nothing is listed", async () => {
    sandbox = await treeSandbox({ tasks: { a: { assignee: "alice" } } });
    const result = await sandbox.run("actors", "--json");
    expect(result.json<ActorsJson>().actors).toEqual([
      {
        actor: "alice",
        type: "person",
        description: null,
        listed: false,
        claimed: 0,
        assigned: 1,
      },
      {
        actor: "tester",
        type: "person",
        description: null,
        listed: false,
        claimed: 0,
        assigned: 0,
      },
    ]);
    expect(plain((await sandbox.run("actors")).stdout)).toContain(
      "config.yml lists no actors: any name may be assigned",
    );
  });

  it("names the manifests it could not count, as mine does", async () => {
    await roster();
    // Whoever claimed these is unknown: the counts are not the whole answer.
    const broken = "---\nclaimed_by: [alice\n---\n";
    await sandbox.write(".tasks/b/task.md", broken);
    await sandbox.write("../backend/.tasks/y/task.md", broken);

    const mine = await sandbox.run("mine", "--json");
    const expected = mine.json<{ malformed: unknown[] }>().malformed;
    expect(expected).toHaveLength(2);
    const result = await sandbox.run("actors", "--json");
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const json = result.json<ActorsJson>();
    expect(json.malformed).toEqual(expected);
    // The rest is counted as before: b's claim is not among them.
    expect(json.actors[0]).toMatchObject({ actor: "alice", claimed: 0 });

    // For a person, the same warnings `mine` prints, after the roster.
    const warnings = (text: string) =>
      plain(text)
        .split("\n")
        .filter((line) => line.startsWith("! malformed "));
    const human = await sandbox.run("actors");
    expect(human.code).toBe(0);
    expect(warnings(human.stdout)).toHaveLength(2);
    expect(warnings(human.stdout)).toEqual(
      warnings((await sandbox.run("mine")).stdout),
    );
  });
});
