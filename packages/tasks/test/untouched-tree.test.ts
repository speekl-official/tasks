import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ACTOR_ENV, LOCKS_DIRNAME } from "../src/core/types.js";
import { FIXTURE_TIME } from "./fixtures.js";
import type { TreeSpec } from "./fixtures.js";
import type { CliResult, Runner, Sandbox } from "./helpers.js";
import { treeSandbox } from "./helpers.js";

/**
 * A tree whose `config.yml` declares none of the keys a later revision of
 * the convention switches a behaviour on with, taken through a run of every
 * kind of write and then read by every reading command. What the run leaves
 * on disk and what the reads answer were recorded before the revision that
 * lets a task wait for an outside event, and must stay what they were: the
 * files byte for byte, the documents key for key and in the same order. The
 * output for people is not compared; it is not contract.
 *
 * To record anew, deliberately, and never to make a failure go away:
 * `TASKS_RECORD_GOLDEN=1 npx vitest run test/untouched-tree.test.ts`.
 */

const GOLDEN_DIR = fileURLToPath(
  new URL("./fixtures/untouched-tree/", import.meta.url),
);
const FILES_GOLDEN = path.join(GOLDEN_DIR, "files.json");
const READS_GOLDEN = path.join(GOLDEN_DIR, "reads.json");

let sandbox: Sandbox | undefined;

afterEach(async () => {
  await sandbox?.cleanup();
  sandbox = undefined;
});

const TREE: TreeSpec = {
  actors: {
    alice: "maintainer; approves plans",
    agent: null,
    bob: "reviews",
    tester: "plans the tree",
  },
  docs: { engineering: "docs/engineering" },
  tasks: {
    auth: { title: "Rework authentication", priority: "high" },
    "auth/schema": { title: "Design the token schema" },
    "auth/refresh": {
      title: "Wire the refresh endpoint",
      depends_on: ["auth/schema"],
    },
    "auth/audit": { title: "Audit the claims", status: "DONE" },
    "ops/deploy": { title: "Deploy the release", assignee: "alice" },
    "ops/partner-feed": {
      title: "Import the partner feed",
      status: "PAUSED",
      state: true,
      // The project's own keys. A later revision gives `waits` a meaning in
      // a tree that declares it; here it is one more key of the project's.
      extra: {
        branch: "feature-x",
        pr: 12,
        waits: { for: "landing", by: "alice", since: FIXTURE_TIME },
      },
    },
    "ops/rotate-keys": { title: "Rotate the signing keys", status: "BACKLOG" },
    "ops/old-faq": { title: "The old FAQ", status: "CANCELLED" },
    epic: {
      title: "A plan that awaits approval",
      status: "PAUSED",
      state: true,
      assignee: "alice",
    },
    "epic/part": { title: "The first part" },
    site: { title: "Docs site", finishes_after: ["auth"] },
  },
  archived: {
    "legacy/import": { title: "Import the legacy ledger", status: "DONE" },
  },
  groups: ["ideas"],
};

/** What a command reads as standard input for the rest of the test. */
function feedStdin(text: string): void {
  vi.spyOn(process, "stdin", "get").mockReturnValue(
    Readable.from([
      Buffer.from(text, "utf8"),
    ]) as unknown as typeof process.stdin,
  );
}

/** A runner acting as `actor`, in `session` when one is given. */
function as(box: Sandbox, actor: string, session?: string): Runner {
  return (...argv) =>
    box.runWith(
      { env: { [ACTOR_ENV]: actor } },
      ...argv,
      ...(session === undefined ? [] : ["--session", session]),
    );
}

/** A step of the run: it must succeed, or what follows records nothing true. */
async function step(result: Promise<CliResult>): Promise<void> {
  const { code, stderr } = await result;
  expect(code, stderr).toBe(0);
}

/** Every kind of write the CLI makes, once. */
async function run(box: Sandbox): Promise<void> {
  const tester = box.run;
  const agent = as(box, "agent", "s1");
  const second = as(box, "agent", "s2");
  const alice = as(box, "alice");
  const bob = as(box, "bob");

  await step(tester("reindex"));

  // Work: a claim, a resume point, a pause, a hand-off, an approval, a close.
  await step(agent("claim", "auth/schema"));
  feedStdin("## Done\n\n- the draft\n\n## Next\n\n- the review\n");
  await step(agent("state", "auth/schema"));
  await step(agent("pause", "auth/schema", "-m", "Draft written"));
  await step(agent("claim", "auth/schema"));
  await step(
    agent("handoff", "auth/schema", "alice", "-m", "Ready for review"),
  );
  await step(alice("unassign", "auth/schema", "-m", "APPLY"));
  await step(agent("claim", "auth/schema"));
  await step(
    agent("done", "auth/schema", "-m", "Schema agreed; docs: none needed"),
  );

  // Planning: new tasks, a priority, the backlog and back, the gates.
  await step(
    tester("new", "ops/dunning", "Backoff schedule", "--priority", "urgent"),
  );
  await step(
    tester("new", "ops/dunning/table", "The retry table", "--assign", "bob"),
  );
  await step(tester("new", "ideas/sketch", "A sketch", "--backlog"));
  await step(tester("priority", "ops/rotate-keys", "low"));
  await step(tester("schedule", "ops/rotate-keys"));
  await step(tester("defer", "ops/rotate-keys"));
  await step(tester("dep", "add", "auth/refresh", "ops/dunning"));
  await step(tester("dep", "rm", "auth/refresh", "ops/dunning"));
  await step(tester("after", "add", "site", "ops/dunning"));
  await step(tester("assign", "ideas/sketch", "bob"));

  // A write over a task that carries keys of the project's own.
  await step(tester("priority", "ops/partner-feed", "high"));
  await step(tester("note", "ops/deploy", "The window is Thursday"));
  await step(tester("log", "ops/deploy", "Asked alice about the window"));

  // Closing and reopening.
  await step(bob("cancel", "ideas/sketch", "-m", "Not needed"));
  await step(tester("reopen", "ops/old-faq", "-m", "Needed after all"));

  // A claim that produced nothing.
  await step(second("claim", "auth/refresh"));
  await step(second("release", "auth/refresh"));

  // Relocation, the archive, a deletion.
  await step(tester("move", "ops/rotate-keys", "ideas/rotate-keys"));
  await step(tester("archive", "auth/audit"));
  await step(tester("new", "scratch", "A scratch task"));
  await step(tester("delete", "scratch"));

  // Sessions.
  await step(agent("heartbeat"));
  await step(second("session-end"));
}

/** The reading commands, each under the name its answer is recorded by. */
function reads(box: Sandbox): Array<[string, () => Promise<CliResult>]> {
  const agent = as(box, "agent", "s1");
  const alice = as(box, "alice");
  const bob = as(box, "bob");
  return [
    ["list", () => agent("list", "--json")],
    ["list --resolved", () => agent("list", "--resolved", "--json")],
    [
      "list by situation",
      () =>
        agent(
          "list",
          "--blocked",
          "--waiting",
          "--assigned",
          "--held",
          "--parked",
          "--json",
        ),
    ],
    ["list --priority", () => agent("list", "--priority", "high", "--json")],
    ["tree", () => agent("tree", "--json")],
    ["tree --resolved", () => agent("tree", "--resolved", "--json")],
    ["ready as agent", () => agent("ready", "--json")],
    ["ready as alice", () => alice("ready", "--json")],
    ["mine as agent", () => agent("mine", "--json")],
    ["mine as alice", () => alice("mine", "--json")],
    ["mine as bob", () => bob("mine", "--json")],
    [
      "mine as the entry hook asks",
      () =>
        agent(
          "mine",
          "--json",
          "--fields",
          "id,title,yours,situation,liveness,effective_priority,last_entry",
        ),
    ],
    [
      "show a task with its own keys",
      () => agent("show", "partner-feed", "--json"),
    ],
    ["show a blocked task", () => agent("show", "auth/refresh", "--json")],
    [
      "show --archived",
      () => agent("show", "legacy/import", "--archived", "--json"),
    ],
    ["resume a parent", () => agent("resume", "auth", "--json")],
    [
      "resume a task with its own keys",
      () => agent("resume", "partner-feed", "--json"),
    ],
    ["actors", () => agent("actors", "--json")],
    ["validate", () => agent("validate", "--json")],
    ["log --since", () => agent("log", "--since", "2020-01-01", "--json")],
    ["log of one task", () => agent("log", "auth/schema", "--json")],
    ["dep list", () => agent("dep", "list", "auth/refresh", "--json")],
    ["after list", () => agent("after", "list", "site", "--json")],
    ["session-check", () => agent("session-check", "--json")],
  ];
}

const TIMESTAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/g;
const DATE = /\b\d{4}-\d{2}-\d{2}\b(?!T)/g;

/**
 * Text with what differs from run to run replaced: the sandbox's place on
 * this machine, the times the run wrote (the fixture's own are kept) and
 * the day a note is dated with.
 */
function settled(text: string, roots: readonly string[]): string {
  let out = text;
  for (const root of roots) out = out.split(root).join("<ROOT>");
  return out
    .replace(TIMESTAMP, (stamp) => (stamp === FIXTURE_TIME ? stamp : "<TIME>"))
    .replace(DATE, "<DATE>");
}

/** Every file of the tree but the transient ones, by posix path. */
async function filesOf(
  box: Sandbox,
  roots: readonly string[],
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name === LOCKS_DIRNAME) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      const relative = path.relative(box.tasksDir, full).split(path.sep);
      out[relative.join("/")] = settled(await fs.readFile(full, "utf8"), roots);
    }
  }
  await walk(box.tasksDir);
  return out;
}

interface ReadAnswer {
  code: number;
  document: unknown;
}

/**
 * Entries written within one second have no order of their own across
 * tasks, so a listing across tasks is compared task by task, each task's
 * entries in the order its log holds them.
 */
function byTask(document: unknown): unknown {
  const listing = document as { entries?: Array<{ task: string }> };
  if (!Array.isArray(listing.entries)) return document;
  const entries = listing.entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) =>
      a.entry.task === b.entry.task
        ? a.index - b.index
        : a.entry.task < b.entry.task
          ? -1
          : 1,
    )
    .map(({ entry }) => entry);
  return { ...listing, entries };
}

async function answersOf(
  box: Sandbox,
  roots: readonly string[],
): Promise<Record<string, ReadAnswer>> {
  const out: Record<string, ReadAnswer> = {};
  for (const [name, read] of reads(box)) {
    const { code, stdout } = await read();
    const document: unknown = JSON.parse(settled(stdout, roots));
    out[name] = {
      code,
      document: name === "log --since" ? byTask(document) : document,
    };
  }
  return out;
}

async function golden<T>(file: string): Promise<T> {
  return JSON.parse(await fs.readFile(file, "utf8")) as T;
}

describe("a tree that declares nothing new", () => {
  it("is written and read as it was before the revision", async () => {
    sandbox = await treeSandbox(TREE);
    const roots = [await fs.realpath(sandbox.root), sandbox.root];
    await run(sandbox);

    // The reads come first: a session's read touches only its heartbeat,
    // which is not among the files compared.
    const answers = await answersOf(sandbox, roots);
    const files = await filesOf(sandbox, roots);

    if (process.env.TASKS_RECORD_GOLDEN === "1") {
      await fs.mkdir(GOLDEN_DIR, { recursive: true });
      await fs.writeFile(FILES_GOLDEN, `${JSON.stringify(files, null, 2)}\n`);
      await fs.writeFile(READS_GOLDEN, `${JSON.stringify(answers, null, 2)}\n`);
      return;
    }

    const expectedFiles = await golden<Record<string, string>>(FILES_GOLDEN);
    expect(Object.keys(files)).toEqual(Object.keys(expectedFiles));
    for (const [name, content] of Object.entries(expectedFiles)) {
      expect(files[name], name).toBe(content);
    }

    const expectedAnswers =
      await golden<Record<string, ReadAnswer>>(READS_GOLDEN);
    expect(Object.keys(answers)).toEqual(Object.keys(expectedAnswers));
    for (const [name, expected] of Object.entries(expectedAnswers)) {
      expect(answers[name]!.code, name).toBe(expected.code);
      // The same keys with the same values, and, as text, in the same order.
      expect(answers[name]!.document, name).toEqual(expected.document);
      expect(JSON.stringify(answers[name]!.document), name).toBe(
        JSON.stringify(expected.document),
      );
    }
  });
});
