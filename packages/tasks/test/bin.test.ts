import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { CollectionJson } from "../src/core/types.js";
import { ACTOR_ENV, SESSION_ENV, TASKS_DIRNAME } from "../src/core/types.js";
import { readmeTemplate } from "../src/core/templates.js";
import { ExitCode } from "../src/errors.js";
import { buildBin, feed } from "./built-bin.js";
import type { TaskSpec } from "./fixtures.js";
import { writeTree } from "./fixtures.js";
import { ISOLATED_CONFIG_ENV } from "./helpers.js";

/**
 * The entry point as a child process. The in-process runner of the other
 * suites stubs the streams, so what only the bin can get wrong is checked
 * here: that a --json answer longer than a pipe's buffer reaches the reader
 * whole, that the exit code survives the way the process ends, and that a
 * wide tree is read within the descriptor limit of the process.
 */

/** The pipe buffer of macOS, where stdout to a pipe is asynchronous. */
const PIPE_BUFFER = 65_536;
/** The default soft descriptor limit of a macOS process. */
const DESCRIPTORS = 256;
/**
 * Tasks enough for `list --json` to pass the pipe buffer several times over,
 * and for a log read per task at once to pass the descriptor limit.
 */
const WIDE = 600;

let root: string;
let removeBin: () => Promise<void>;
let bin: string;
let project: string;

interface BinResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function collect(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

/**
 * Run the bin with stdout and stderr piped, as a harness captures them, and
 * none of the machine's configuration. With `descriptors`, the process runs
 * under that hard limit of open files, set by the shell before it starts.
 */
async function runBin(
  args: string[],
  options: {
    descriptors?: number;
    env?: Record<string, string | undefined>;
  } = {},
): Promise<BinResult> {
  const env = {
    ...process.env,
    ...ISOLATED_CONFIG_ENV,
    [ACTOR_ENV]: "tester",
    [SESSION_ENV]: undefined,
    ...options.env,
  };
  const [command, argv]: [string, string[]] =
    options.descriptors === undefined
      ? [process.execPath, [bin, ...args]]
      : [
          "/bin/sh",
          [
            "-c",
            `ulimit -n ${options.descriptors} && exec "$0" "$@"`,
            process.execPath,
            bin,
            ...args,
          ],
        ];
  const child = spawn(command, argv, {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const [stdout, stderr, code] = await Promise.all([
    collect(child.stdout),
    collect(child.stderr),
    new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (exitCode) => resolve(exitCode));
    }),
  ]);
  return { code, stdout, stderr };
}

function collectionOf(result: BinResult): CollectionJson {
  expect(result.stderr).toBe("");
  expect(result.code).toBe(ExitCode.Success);
  return JSON.parse(result.stdout) as CollectionJson;
}

beforeAll(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "agent-tasks-bin-")),
  );
  ({ bin, remove: removeBin } = await buildBin());

  project = path.join(root, "repo");
  const tasks: Record<string, TaskSpec> = {};
  for (let i = 0; i < WIDE; i += 1) {
    tasks[`item-${i}`] = { log: "## 2026-01-01T00:00:00Z tester\nnew: TODO\n" };
  }
  await writeTree(path.join(project, TASKS_DIRNAME), { tasks });
}, 60_000);

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await removeBin();
});

describe("the bin", () => {
  it("delivers a --json answer longer than the pipe buffer whole", async () => {
    const result = await runBin(["-C", project, "list", "--json"]);
    expect(Buffer.byteLength(result.stdout)).toBeGreaterThan(PIPE_BUFFER);
    const collection = collectionOf(result);
    expect(collection.count).toBe(WIDE);
    expect(collection.tasks).toHaveLength(WIDE);
  });

  it("exits with the error's code, the envelope on stderr alone", async () => {
    const result = await runBin(["-C", project, "show", "nope", "--json"]);
    expect(result.code).toBe(ExitCode.NotFound);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toMatchObject({
      error: { code: "NOT_FOUND" },
    });
  });

  it.skipIf(process.platform === "win32")(
    "reads a wide tree within the default descriptor limit",
    async () => {
      const result = await runBin(["-C", project, "ready", "--json"], {
        descriptors: DESCRIPTORS,
      });
      expect(collectionOf(result).count).toBe(WIDE);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps what an editor prints out of a piped stdout, and under --json out of a piped stderr",
    async () => {
      const tree = path.join(root, "edit-repo");
      await writeTree(path.join(tree, TASKS_DIRNAME), { tasks: { a: {} } });
      // An editor that draws on its stdout, as a terminal editor does.
      const script = path.join(root, "noisy-editor.sh");
      await fs.writeFile(
        script,
        '#!/bin/sh\necho "editor screen"\nprintf "# Edited\\n" > "$1"\n',
      );
      const env = { VISUAL: `sh ${script}`, EDITOR: undefined };
      const runs: string[][] = [
        ["edit", "a"],
        ["new", "b", "Made here", "--edit"],
        ["state", "a", "--edit"],
      ];
      for (const args of runs) {
        const result = await runBin(["-C", tree, ...args, "--json"], { env });
        const what = args.join(" ");
        expect(result.code, what).toBe(ExitCode.Success);
        // One document on stdout, and neither stream, neither of them a
        // terminal, received the editor's screen.
        expect(() => JSON.parse(result.stdout) as unknown, what).not.toThrow();
        expect(result.stdout, what).not.toContain("editor screen");
        expect(result.stderr, what).toBe("");
      }
      // Without --json the screen goes to stderr, out of the reader's pipe.
      const human = await runBin(["-C", tree, "edit", "a"], { env });
      expect(human.code).toBe(ExitCode.Success);
      expect(human.stdout).not.toContain("editor screen");
      expect(human.stderr).toBe("editor screen\n");
    },
  );
});

/* ------------------------------------------------------------------------ */
/* The installed hooks, as the harness runs them                            */
/* ------------------------------------------------------------------------ */

/** True when `program` can be run here. */
function hasProgram(program: string): boolean {
  return spawnSync(program, ["--version"], { stdio: "ignore" }).status === 0;
}

/** What a session start prints, taken apart. */
interface StartOutput {
  /** The line above the output: its first. */
  note: string;
  /** The document `mine` gives; `null` when the hook printed none. */
  mine: CollectionJson | null;
  /** Whatever follows the document: the report of the checks. */
  report: string[];
}

function startOutput(stdout: string): StartOutput {
  const lines = stdout.split("\n");
  // The document is printed indented: its last line is the one bare brace.
  const end = lines.indexOf("}");
  return {
    note: lines[0] ?? "",
    mine:
      end === -1
        ? null
        : (JSON.parse(lines.slice(1, end + 1).join("\n")) as CollectionJson),
    report: lines.slice(end + 1).filter((line) => line !== ""),
  };
}

/**
 * Lay out `spec` as a tree and install the hooks there with this bin. What
 * comes back runs the installed line of an event the way the harness does:
 * through the shell, from the project root, the hook's input on standard
 * input, with a `tasks` on PATH that is this bin, or one that answers as
 * `older` says, the way a binary that does not know a command does.
 */
async function installedHooks(
  name: string,
  spec: Parameters<typeof writeTree>[1],
  files: Record<string, string> = {},
  older: { refuses: string[] } = { refuses: [] },
): Promise<
  (event: string, session?: string) => Promise<BinResult & { tree: string }>
> {
  const binDir = path.join(root, `${name}-path`);
  await fs.mkdir(binDir, { recursive: true });
  const refusals = older.refuses
    .map(
      (subcommand) =>
        `[ "$1" = ${subcommand} ] && { echo "error: unknown command" >&2; exit 2; }\n`,
    )
    .join("");
  await fs.writeFile(
    path.join(binDir, "tasks"),
    `#!/bin/sh\n${refusals}exec "${process.execPath}" "${bin}" "$@"\n`,
    { mode: 0o755 },
  );
  const tree = path.join(root, name);
  await writeTree(path.join(tree, TASKS_DIRNAME), spec);
  for (const [relative, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(tree, relative)), {
      recursive: true,
    });
    await fs.writeFile(path.join(tree, relative), contents);
  }
  const installed = await runBin(["-C", tree, "hooks", "install", "--json"]);
  expect(installed.code).toBe(ExitCode.Success);
  const settings = JSON.parse(
    await fs.readFile(path.join(tree, ".claude", "settings.json"), "utf8"),
  ) as {
    hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  };

  return async (event, session = "hook-1") => {
    const child = spawn(
      "/bin/sh",
      ["-c", settings.hooks[event]![0]!.hooks[0]!.command],
      {
        cwd: tree,
        env: {
          ...process.env,
          ...ISOLATED_CONFIG_ENV,
          PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
          CLAUDE_ENV_FILE: path.join(tree, "claude-env"),
          [ACTOR_ENV]: undefined,
          [SESSION_ENV]: undefined,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    feed(
      child,
      JSON.stringify({ session_id: session, hook_event_name: event }),
    );
    const [stdout, stderr, code] = await Promise.all([
      collect(child.stdout),
      collect(child.stderr),
      new Promise<number | null>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (exitCode) => resolve(exitCode));
      }),
    ]);
    return { code, stdout, stderr, tree };
  };
}

describe("the installed hooks", () => {
  const runnable = process.platform !== "win32";

  it.skipIf(!runnable)(
    "print at a session start what is on the agent, with the wait of an expected row, then the short report of the checks, which a second start does not run again",
    async () => {
      const run = await installedHooks(
        "hook-repo",
        {
          actors: { alice: null, agent: null },
          events: {
            landing: {
              description: "the change is merged",
              check: `"${process.execPath}" .tasks/checks/landing.mjs`,
            },
            answer: "a person answers outside the tree",
          },
          tasks: {
            merged: {
              waits: { for: "landing", by: "alice" },
              extra: { pr: 12 },
            },
            pending: { waits: { for: "landing", by: "agent" } },
            asked: { waits: { for: "answer", by: "alice" } },
          },
        },
        {
          ".tasks/checks/landing.mjs": `import fs from "node:fs";
const tasks = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync("check-runs.log", "ran\\n");
for (const task of tasks) {
  const pr = task.custom_fields?.pr;
  if (pr !== undefined) console.log(task.id + "\\tmerged as abc123 (#" + pr + ")");
}
`,
        },
      );

      const first = await run("SessionStart");
      expect({ code: first.code, stderr: first.stderr }).toEqual({
        code: 0,
        stderr: "",
      });
      const start = startOutput(first.stdout);
      // The line names both commands, so the agent runs neither again.
      expect(start.note).toMatch(
        /^Your tasks in this tree \(tasks mine --json --fields \S+,waits\): the entry step, already run /,
      );
      expect(start.note).toContain("tasks events check --every 12h --brief");
      // A step expected of the agent is on it, and the row names its event.
      expect(start.mine!.tasks).toEqual([
        expect.objectContaining({
          id: "pending",
          yours: "expected",
          situation: "pending",
          waits: {
            for: "landing",
            by: "agent",
            since: "2026-01-01T00:00:00Z",
          },
        }),
      ]);
      // One line for the wait whose event has happened, a count for the rest.
      expect(start.report).toEqual([
        "merged: landing happened: merged as abc123 (#12)",
        "2 waits still open",
      ]);

      // A resume, a clear or a compaction starts the hook again: the same
      // report, and the project's command is not run a second time.
      const second = await run("SessionStart");
      expect(startOutput(second.stdout).report).toEqual(start.report);
      expect(
        await fs.readFile(path.join(first.tree, "check-runs.log"), "utf8"),
      ).toBe("ran\n");
      // The session is exported for every later command of the harness.
      expect(
        await fs.readFile(path.join(first.tree, "claude-env"), "utf8"),
      ).toBe(
        "export TASKS_SESSION=hook-1\nexport TASKS_ACTOR=agent\n".repeat(2),
      );
    },
    30_000,
  );

  it.skipIf(!runnable)(
    "print nothing after the document where no task waits, and in a tree that declares no events",
    async () => {
      for (const [name, spec] of [
        ["hook-quiet", { events: { landing: "merged" }, tasks: { free: {} } }],
        [
          "hook-bare",
          { tasks: { change: { extra: { waits: { for: "landing" } } } } },
        ],
      ] as const) {
        const run = await (await installedHooks(name, spec))("SessionStart");
        expect({ name, code: run.code, stderr: run.stderr }).toEqual({
          name,
          code: 0,
          stderr: "",
        });
        const start = startOutput(run.stdout);
        expect(start.note).toContain("tasks events check --every 12h --brief");
        expect(start.mine!.tasks).toEqual([]);
        expect(start.report).toEqual([]);
      }
    },
    30_000,
  );

  it.skipIf(!runnable)(
    "keep a claim live, refuse the end of a turn that leaves it without a resume point, and end the session",
    async () => {
      const run = await installedHooks("hook-turn", {
        actors: { agent: null },
        tasks: {
          worked: {
            status: "IN_PROGRESS",
            claimed_by: "agent",
            claimed_session: "hook-1",
          },
        },
      });

      const tool = await run("PostToolUse");
      expect(tool).toMatchObject({ code: 0, stdout: "", stderr: "" });
      const sessionFile = path.join(
        tool.tree,
        TASKS_DIRNAME,
        ".locks",
        "sessions",
        "hook-1",
      );
      expect(await fs.readFile(sessionFile, "utf8")).toBe("");

      // The command's exit 4 is the one thing the line turns into the
      // harness's refusal, with the reason where the harness reads it.
      const refused = await run("Stop");
      expect(refused.code).toBe(2);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).toContain(
        "A claimed task has no state.md. Write its resume point (tasks state <task>)",
      );
      expect(refused.stderr).toContain('"id": "worked"');

      await fs.writeFile(
        path.join(tool.tree, TASKS_DIRNAME, "worked", "state.md"),
        "## Done\n\nnothing yet\n",
      );
      expect(await run("Stop")).toMatchObject({ code: 0, stdout: "" });
      // Another session's turn is not this claim's business.
      expect(await run("Stop", "hook-2")).toMatchObject({ code: 0 });

      const ended = await run("SessionEnd");
      expect(ended).toMatchObject({ code: 0, stdout: "", stderr: "" });
      expect(await fs.readFile(sessionFile, "utf8")).toBe("ended\n");
    },
    30_000,
  );

  it.skipIf(!runnable)(
    "do nothing, and never refuse, with a tasks on PATH that does not know the command",
    async () => {
      // An older binary answers `hooks run` with a usage error, exit 2: the
      // code the harness takes for a refusal at the end of a turn.
      const run = await installedHooks(
        "hook-older-binary",
        {
          actors: { agent: null },
          tasks: {
            worked: {
              status: "IN_PROGRESS",
              claimed_by: "agent",
              claimed_session: "hook-1",
            },
          },
        },
        {},
        { refuses: ["hooks"] },
      );
      for (const event of [
        "SessionStart",
        "PostToolUse",
        "Stop",
        "SessionEnd",
      ]) {
        const result = await run(event);
        expect({ event, code: result.code, stdout: result.stdout }).toEqual({
          event,
          code: 0,
          stdout: "",
        });
      }
    },
    30_000,
  );
});

/* ------------------------------------------------------------------------ */
/* The hooks an older version wrote, with this binary                       */
/* ------------------------------------------------------------------------ */

/** The hooks of 1.0.0, as it installed them: the logic in the line, and `jq`. */
const HOOKS_OF_1_0_0 = {
  SessionStart:
    'sid=$(jq -r .session_id); [ -n "$CLAUDE_ENV_FILE" ] && printf \'export TASKS_SESSION=%s\\nexport TASKS_ACTOR=agent\\n\' "$sid" >> "$CLAUDE_ENV_FILE"; mine=$(TASKS_ACTOR=agent tasks mine --json --session "$sid" 2>/dev/null) && printf \'Your tasks (tasks mine --json). Resume a claimed task with tasks resume <id> before taking new work; a task only assigned to you is your inbox.\\n%s\\n\' "$mine"; exit 0',
  PostToolUse:
    'TASKS_ACTOR=agent tasks heartbeat --session "$(jq -r .session_id)" >/dev/null 2>&1; exit 0',
  Stop: 'out=$(TASKS_ACTOR=agent tasks session-check --json --session "$(jq -r .session_id)" 2>/dev/null); code=$?; if [ "$code" -eq 4 ]; then printf \'A claimed task has no state.md. Write its resume point (tasks state <task>), or pause, hand off or finish it, before ending the turn:\\n%s\\n\' "$out" >&2; exit 2; fi; [ "$code" -eq 0 ] && printf \'%s\' "$out" | jq -c \'select(.warnings | length > 0) | {systemMessage: ([.warnings[].message] | join("\\n"))}\'; exit 0',
  SessionEnd:
    'TASKS_ACTOR=agent tasks session-end --session "$(jq -r .session_id)" >/dev/null 2>&1; exit 0',
};

describe("the hooks of an older version", () => {
  const runnable = process.platform !== "win32" && hasProgram("jq");

  it.skipIf(!runnable)(
    "keep working with this binary, and carry its notice that they can be replaced",
    async () => {
      const binDir = path.join(root, "old-hooks-path");
      await fs.mkdir(binDir, { recursive: true });
      await fs.writeFile(
        path.join(binDir, "tasks"),
        `#!/bin/sh\nexec "${process.execPath}" "${bin}" "$@"\n`,
        { mode: 0o755 },
      );
      const tree = path.join(root, "old-hooks-repo");
      await writeTree(path.join(tree, TASKS_DIRNAME), {
        actors: { agent: null },
        tasks: {
          worked: {
            status: "IN_PROGRESS",
            claimed_by: "agent",
            claimed_session: "old-1",
          },
        },
      });
      await fs.mkdir(path.join(tree, ".claude"), { recursive: true });
      await fs.writeFile(
        path.join(tree, ".claude", "settings.json"),
        JSON.stringify({
          hooks: Object.fromEntries(
            Object.entries(HOOKS_OF_1_0_0).map(([event, command]) => [
              event,
              [{ hooks: [{ type: "command", command }] }],
            ]),
          ),
        }),
      );
      const run = async (event: keyof typeof HOOKS_OF_1_0_0) => {
        const child = spawn("/bin/sh", ["-c", HOOKS_OF_1_0_0[event]], {
          cwd: tree,
          env: {
            ...process.env,
            ...ISOLATED_CONFIG_ENV,
            PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
            [ACTOR_ENV]: undefined,
            [SESSION_ENV]: undefined,
          },
          stdio: ["pipe", "pipe", "pipe"],
        });
        feed(child, JSON.stringify({ session_id: "old-1" }));
        const [stdout, stderr, code] = await Promise.all([
          collect(child.stdout),
          collect(child.stderr),
          new Promise<number | null>((resolve, reject) => {
            child.on("error", reject);
            child.on("close", (exitCode) => resolve(exitCode));
          }),
        ]);
        return { code, stdout, stderr };
      };

      // The entry is printed as that hook always printed it, and the
      // document now says, through it, what the project is to do once.
      const start = await run("SessionStart");
      expect(start.code).toBe(0);
      const output = startOutput(start.stdout);
      expect(output.note).toMatch(/^Your tasks \(tasks mine --json\)\./);
      expect(output.mine!.tasks.map((task) => task.id)).toEqual(["worked"]);
      expect(output.mine!.notices).toEqual([
        expect.objectContaining({
          kind: "hooks-outdated",
          command: "tasks hooks install --force",
        }),
      ]);
      expect(output.mine!.notices![0]!.message).toContain(
        "(SessionStart, PostToolUse, Stop, SessionEnd)",
      );

      // The other three do what they did.
      expect((await run("PostToolUse")).code).toBe(0);
      const refused = await run("Stop");
      expect(refused.code).toBe(2);
      expect(refused.stderr).toContain("A claimed task has no state.md.");
      expect((await run("SessionEnd")).code).toBe(0);

      // Replaced once, for the actor they had, and nothing is left to say.
      const replaced = await runBin([
        "-C",
        tree,
        "hooks",
        "install",
        "--force",
        "--json",
      ]);
      expect(JSON.parse(replaced.stdout)).toMatchObject({
        installed: true,
        actor: "agent",
        written: ["SessionStart", "PostToolUse", "Stop", "SessionEnd"],
      });
      const mine = await runBin(["-C", tree, "mine", "--json"], {
        env: { [ACTOR_ENV]: "agent" },
      });
      expect("notices" in (JSON.parse(mine.stdout) as object)).toBe(false);
    },
    30_000,
  );
});

/* ------------------------------------------------------------------------ */
/* A second SessionStart hook, for a project the tree lists                 */
/* ------------------------------------------------------------------------ */

/** The harness guide, where the hooks and their adjustments are shown. */
const HARNESS_GUIDE = fileURLToPath(
  new URL(
    "../../../apps/docs/content/docs/guides/harness.mdx",
    import.meta.url,
  ),
);

/** The hook of the guide that reports a listed project's waits. */
async function listedProjectHook(): Promise<string> {
  const page = await fs.readFile(HARNESS_GUIDE, "utf8");
  const command = /^ *# A second SessionStart hook: .*\n *(out=\$\(.*)$/m
    .exec(page)
    ?.at(1);
  if (command === undefined) {
    throw new Error(`${HARNESS_GUIDE} has no hook for a listed project`);
  }
  return command;
}

describe("a second SessionStart hook for a listed project", () => {
  const runnable = process.platform !== "win32" && hasProgram("jq");

  it.skipIf(!runnable)(
    "reports the waits of the project in ../backend from a session rooted in the tracker, and nothing where none waits",
    async () => {
      const binDir = path.join(root, "tracker-path");
      await fs.mkdir(binDir, { recursive: true });
      await fs.writeFile(
        path.join(binDir, "tasks"),
        `#!/bin/sh\nexec "${process.execPath}" "${bin}" "$@"\n`,
        { mode: 0o755 },
      );
      const tracker = path.join(root, "trackers", "tracker");
      const backend = path.join(root, "trackers", "backend");
      await writeTree(path.join(tracker, TASKS_DIRNAME), {
        actors: { alice: null, agent: null },
        projects: { backend: "../backend" },
      });
      const backendTree = (
        waits: boolean,
      ): Parameters<typeof writeTree>[1] => ({
        actors: { alice: null, agent: null },
        events: {
          landing: {
            description: "the pull request is merged",
            check: `"${process.execPath}" .tasks/checks/landing.mjs`,
          },
        },
        tasks: {
          "kernel/claims-api": waits
            ? { waits: { for: "landing", by: "alice" }, extra: { pr: 12 } }
            : {},
        },
      });
      await writeTree(path.join(backend, TASKS_DIRNAME), backendTree(true));
      await fs.mkdir(path.join(backend, TASKS_DIRNAME, "checks"), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(backend, TASKS_DIRNAME, "checks", "landing.mjs"),
        `import fs from "node:fs";
for (const task of JSON.parse(fs.readFileSync(0, "utf8"))) {
  console.log(task.id + "\\tmerged as abc123 (#" + task.custom_fields.pr + ")");
}
`,
      );

      const command = await listedProjectHook();
      const start = async (): Promise<BinResult> => {
        const child = spawn("/bin/sh", ["-c", command], {
          cwd: tracker,
          env: {
            ...process.env,
            ...ISOLATED_CONFIG_ENV,
            PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
            [ACTOR_ENV]: undefined,
            [SESSION_ENV]: undefined,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        const [stdout, stderr, code] = await Promise.all([
          collect(child.stdout),
          collect(child.stderr),
          new Promise<number | null>((resolve, reject) => {
            child.on("error", reject);
            child.on("close", (exitCode) => resolve(exitCode));
          }),
        ]);
        return { code, stdout, stderr };
      };

      const waiting = await start();
      expect({ code: waiting.code, stderr: waiting.stderr }).toEqual({
        code: 0,
        stderr: "",
      });
      expect(waiting.stdout.split("\n")).toEqual([
        "Waits in ../backend, by tasks -C ../backend events check --every 12h --brief (ids as that tree names them):",
        "kernel/claims-api: landing happened: merged as abc123 (#12)",
        "",
      ]);
      // The tracker's own check reads its own tree, and ran nothing there.
      const own = await runBin(["-C", tracker, "events", "check", "--json"]);
      expect(JSON.parse(own.stdout)).toMatchObject({
        declared: false,
        events: [],
      });

      // The wait is over: the hook has nothing to say, and says nothing.
      await writeTree(path.join(backend, TASKS_DIRNAME), backendTree(false));
      const quiet = await start();
      expect(quiet).toEqual({ code: 0, stdout: "", stderr: "" });
    },
    30_000,
  );
});

/* ------------------------------------------------------------------------ */
/* The loop of the tree's README, as an agent without hooks runs it         */
/* ------------------------------------------------------------------------ */

/**
 * The commands of the README that `init` writes for an agent starting work:
 * the lines of that section's block, without its comments.
 */
function readmeLoop(): string[] {
  const section = readmeTemplate()
    .split("## For an agent starting work")[1]
    ?.split("\n## ")[0];
  const block = /^```sh\n([\s\S]*?)^```$/m.exec(section ?? "")?.at(1);
  if (block === undefined) {
    throw new Error("the README has no loop for an agent starting work");
  }
  return block
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("#"));
}

describe("the loop of the tree's README", () => {
  it.skipIf(process.platform === "win32")(
    "runs as printed, each command in a shell of its own that has no name and no token",
    async () => {
      const binDir = path.join(root, "readme-path");
      await fs.mkdir(binDir, { recursive: true });
      await fs.writeFile(
        path.join(binDir, "tasks"),
        `#!/bin/sh\nexec "${process.execPath}" "${bin}" "$@"\n`,
        { mode: 0o755 },
      );
      const tree = path.join(root, "readme-repo");
      await writeTree(path.join(tree, TASKS_DIRNAME), {
        actors: { agent: null },
        tasks: { first: {} },
      });
      await fs.writeFile(path.join(tree, "state.md"), "## Done\n\nNothing.\n");

      const loop = readmeLoop();
      expect(loop).toHaveLength(7);
      for (const line of loop) {
        // What an agent puts in place of the three names, and nothing else.
        const command = line
          .replaceAll("<name>", "agent")
          .replaceAll("<token>", "readme-1")
          .replaceAll("<task>", "first");
        // A shell for each command: a variable set in one would not reach
        // the next, which is why the name and the token ride on every line.
        const child = spawnSync("/bin/sh", ["-c", command], {
          cwd: tree,
          env: {
            ...process.env,
            ...ISOLATED_CONFIG_ENV,
            PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
            [ACTOR_ENV]: undefined,
            [SESSION_ENV]: undefined,
          },
          encoding: "utf8",
        });
        expect({ command, code: child.status, stderr: child.stderr }).toEqual({
          command,
          code: ExitCode.Success,
          stderr: "",
        });
      }

      // The claim, the pause and the finish are the agent's, in one session.
      const log = await fs.readFile(
        path.join(tree, TASKS_DIRNAME, "first", "log.md"),
        "utf8",
      );
      const headings = log.split("\n").filter((line) => line.startsWith("## "));
      expect(headings).toHaveLength(3);
      for (const heading of headings) {
        expect(heading).toMatch(/ agent s:readme-1$/);
      }
    },
    30_000,
  );
});

/* ------------------------------------------------------------------------ */
/* A project's own script: the commit closes the task                       */
/* ------------------------------------------------------------------------ */

/** The command reference, where a project's own scripts are shown. */
const COMMANDS_PAGE = fileURLToPath(
  new URL(
    "../../../apps/docs/content/docs/reference/commands.mdx",
    import.meta.url,
  ),
);

/**
 * The post-commit hook of the command reference, as the page has it: the
 * task of the branch that waits for its commit is closed by the commit,
 * under the committer's name. Nothing in the CLI knows what a commit is;
 * the script does.
 */
async function postCommitScript(): Promise<string> {
  const page = await fs.readFile(COMMANDS_PAGE, "utf8");
  const script =
    /^```sh\n(#!\/bin\/sh\n# \.git\/hooks\/post-commit:[\s\S]*?)^```$/m
      .exec(page)
      ?.at(1);
  if (script === undefined) {
    throw new Error(`${COMMANDS_PAGE} has no post-commit script`);
  }
  return script;
}

/** The check of the command reference, as the page has it. */
async function landingCheckScript(): Promise<string> {
  const page = await fs.readFile(COMMANDS_PAGE, "utf8");
  const script =
    /^```sh\n(#!\/bin\/sh\n# \.tasks\/rules\/landing\.sh:[\s\S]*?)^```$/m
      .exec(page)
      ?.at(1);
  if (script === undefined) {
    throw new Error(`${COMMANDS_PAGE} has no check script`);
  }
  return script;
}

describe("a project's check script", () => {
  const runnable = process.platform !== "win32" && hasProgram("jq");

  it.skipIf(!runnable)(
    "reports the tasks whose pull request is merged, and fails when the forge cannot be reached",
    async () => {
      const binDir = path.join(root, "check-path");
      await fs.mkdir(binDir, { recursive: true });
      // A stand-in for the forge's command line: pull request 12 is merged,
      // 99 cannot be reached, every other one is open.
      await fs.writeFile(
        path.join(binDir, "gh"),
        `#!/bin/sh
case "$3" in
  12) echo "abc123def4567890" ;;
  99) echo "could not resolve host: api.github.com" >&2; exit 1 ;;
  *) echo "" ;;
esac
`,
        { mode: 0o755 },
      );
      const tree = path.join(root, "check-repo");
      const spec = (pending: number): Parameters<typeof writeTree>[1] => ({
        events: {
          landing: {
            description: "the pull request is merged",
            check: ".tasks/rules/landing.sh",
          },
        },
        tasks: {
          merged: { waits: { for: "landing" }, extra: { pr: 12 } },
          pending: { waits: { for: "landing" }, extra: { pr: pending } },
          unrecorded: { waits: { for: "landing" } },
        },
      });
      await writeTree(path.join(tree, TASKS_DIRNAME), spec(13));
      const script = path.join(tree, TASKS_DIRNAME, "rules", "landing.sh");
      await fs.mkdir(path.dirname(script), { recursive: true });
      await fs.writeFile(script, await landingCheckScript(), { mode: 0o755 });

      const check = async () => {
        const result = await runBin(["-C", tree, "events", "check", "--json"], {
          env: { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` },
        });
        expect(result.code).toBe(ExitCode.Success);
        return JSON.parse(result.stdout) as {
          events: Array<{
            check: { failure: { reason: string; stderr: string } | null };
            waiting: Array<{ id: string; happened: boolean | null }>;
          }>;
          happened: number;
          failed: number;
        };
      };

      const report = await check();
      expect(report.events[0]!.check.failure).toBeNull();
      expect(report.events[0]!.waiting).toMatchObject([
        {
          id: "merged",
          happened: true,
          evidence: "merged as abc123def4567890 (#12)",
        },
        { id: "pending", happened: false },
        { id: "unrecorded", happened: false },
      ]);

      // The forge cannot be reached for one of them: nothing is concluded,
      // the merged one included.
      await writeTree(path.join(tree, TASKS_DIRNAME), spec(99));
      const failed = await check();
      expect(failed).toMatchObject({ happened: 0, failed: 1 });
      expect(failed.events[0]!.check.failure).toMatchObject({
        reason: "exit",
        stderr: "could not resolve host: api.github.com",
      });
    },
    30_000,
  );

  it.skipIf(!runnable)(
    "fails when jq fails, and prints nothing for no recorded pull request",
    async () => {
      const binDir = path.join(root, "check-path-broken-jq");
      await fs.mkdir(binDir, { recursive: true });
      await fs.writeFile(
        path.join(binDir, "jq"),
        `#!/bin/sh\necho "jq: error: broken" >&2\nexit 5\n`,
        { mode: 0o755 },
      );
      const tree = path.join(root, "check-repo-broken-jq");
      await writeTree(path.join(tree, TASKS_DIRNAME), {
        events: {
          landing: {
            description: "the pull request is merged",
            check: ".tasks/rules/landing.sh",
          },
        },
        tasks: { merged: { waits: { for: "landing" }, extra: { pr: 12 } } },
      });
      const script = path.join(tree, TASKS_DIRNAME, "rules", "landing.sh");
      await fs.mkdir(path.dirname(script), { recursive: true });
      await fs.writeFile(script, await landingCheckScript(), { mode: 0o755 });

      const broken = await runBin(["-C", tree, "events", "check", "--json"], {
        env: {
          PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
        },
      });
      expect(broken.code).toBe(ExitCode.Success);
      const report = JSON.parse(broken.stdout) as {
        events: Array<{ check: { failure: unknown } }>;
        failed: number;
      };
      expect(report.failed).toBe(1);
      expect(report.events[0]!.check.failure).toMatchObject({
        reason: "exit",
        stderr: "jq: error: broken",
      });

      // No task records a pull request: nothing to say, and the check ran.
      const none = spawnSync("sh", [script], {
        input: '[{"id":"unrecorded","custom_fields":{}}]',
        encoding: "utf8",
      });
      expect({ status: none.status, stdout: none.stdout }).toEqual({
        status: 0,
        stdout: "",
      });
    },
    30_000,
  );
});

describe("a project's post-commit script", () => {
  const runnable =
    process.platform !== "win32" && hasProgram("jq") && hasProgram("git");

  it.skipIf(!runnable)(
    "finds the task of its branch that waits for the commit, and closes it, not one of a listed project",
    async () => {
      const binDir = path.join(root, "commit-path");
      await fs.mkdir(binDir, { recursive: true });
      await fs.writeFile(
        path.join(binDir, "tasks"),
        `#!/bin/sh\nexec "${process.execPath}" "${bin}" "$@"\n`,
        { mode: 0o755 },
      );
      const tree = path.join(root, "commit-repo");
      // A listed project whose task waits for its own commit on a branch of
      // the same name: this repository's commit is no evidence there.
      const sibling = path.join(root, "commit-sibling");
      const siblingTask = {
        waits: { for: "landing", by: "alice" },
        extra: { branch: "feature-x" },
      };
      await writeTree(path.join(sibling, TASKS_DIRNAME), {
        actors: { alice: null, agent: null },
        events: { landing: "alice commits the change; over when it is in" },
        tasks: { "web/change": siblingTask },
      });
      await writeTree(path.join(tree, TASKS_DIRNAME), {
        // A configured scope, which the script's --all sets aside.
        scope: "billing",
        actors: { alice: null, agent: null },
        events: { landing: "alice commits the change; over when it is in" },
        projects: { sibling: "../commit-sibling" },
        tasks: {
          "billing/invoice": {},
          "web/change": {
            status: "PAUSED",
            state: true,
            waits: { for: "landing", by: "alice" },
            extra: { branch: "feature-x" },
          },
          "web/other": {
            waits: { for: "landing", by: "alice" },
            extra: { branch: "feature-y" },
          },
        },
      });

      // A repository of its own, apart from the configuration of this machine.
      const empty = path.join(root, "empty-gitconfig");
      await fs.writeFile(empty, "");
      const env = {
        ...process.env,
        ...ISOLATED_CONFIG_ENV,
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
        GIT_CONFIG_GLOBAL: empty,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "A Committer",
        GIT_AUTHOR_EMAIL: "committer@example.com",
        GIT_COMMITTER_NAME: "A Committer",
        GIT_COMMITTER_EMAIL: "committer@example.com",
        [ACTOR_ENV]: undefined,
        [SESSION_ENV]: undefined,
      };
      const git = (...args: string[]) => {
        const result = spawnSync("git", args, {
          cwd: tree,
          env,
          encoding: "utf8",
        });
        expect({ args, status: result.status, stderr: result.stderr }).toEqual({
          args,
          status: 0,
          stderr: expect.any(String),
        });
        return result.stdout;
      };
      git("init", "-q", "-b", "feature-x");
      const script = await postCommitScript();
      expect(script).toContain(
        'tasks list --all --local --event landing --where "branch=$branch" --json',
      );
      await fs.writeFile(
        path.join(tree, ".git", "hooks", "post-commit"),
        script,
        { mode: 0o755 },
      );
      await fs.writeFile(path.join(tree, "change.txt"), "the change\n");
      git("add", "change.txt");
      git("commit", "-q", "-m", "the change");
      const sha = git("rev-parse", "--short", "HEAD").trim();

      const shown = async (id: string) =>
        JSON.parse(
          (await runBin(["-C", tree, "show", id, "--json"])).stdout,
        ) as Record<string, unknown>;
      // The task of the branch is closed by the commit, the wait with it.
      const change = await shown("web/change");
      expect(change).toMatchObject({ status: "DONE" });
      expect("waits" in change).toBe(false);
      const log = await fs.readFile(
        path.join(tree, TASKS_DIRNAME, "web", "change", "log.md"),
        "utf8",
      );
      const entry = log.trimEnd().split("\n").slice(-4);
      expect(entry[0]).toMatch(/^## \S+ alice$/);
      expect(entry.slice(1)).toEqual([
        "done: PAUSED → DONE",
        "waited for landing (alice) since 2026-01-01T00:00:00Z",
        `committed as ${sha}`,
      ]);
      // The task of another branch goes on waiting.
      expect(await shown("web/other")).toMatchObject({
        status: "TODO",
        situation: "pending",
      });
      // So does the listed project's task of the same branch.
      expect(await shown("sibling:web/change")).toMatchObject({
        status: "TODO",
        situation: "pending",
      });
    },
    30_000,
  );

  it.skipIf(!runnable)(
    "exits non-zero when a done is refused, and closes the others",
    async () => {
      const binDir = path.join(root, "commit-path-refused");
      await fs.mkdir(binDir, { recursive: true });
      await fs.writeFile(
        path.join(binDir, "tasks"),
        `#!/bin/sh\nexec "${process.execPath}" "${bin}" "$@"\n`,
        { mode: 0o755 },
      );
      const tree = path.join(root, "commit-repo-refused");
      const waiting = {
        waits: { for: "landing", by: "alice" },
        extra: { branch: "feature-x" },
      };
      await writeTree(path.join(tree, TASKS_DIRNAME), {
        actors: { alice: null, agent: null },
        events: { landing: "alice commits the change; over when it is in" },
        tasks: {
          "web/change": waiting,
          // Its open child keeps it from being done: the commit is refused.
          "web/parent": waiting,
          "web/parent/child": {},
        },
      });
      const empty = path.join(root, "empty-gitconfig-refused");
      await fs.writeFile(empty, "");
      const env = {
        ...process.env,
        ...ISOLATED_CONFIG_ENV,
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
        GIT_CONFIG_GLOBAL: empty,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "A Committer",
        GIT_AUTHOR_EMAIL: "committer@example.com",
        GIT_COMMITTER_NAME: "A Committer",
        GIT_COMMITTER_EMAIL: "committer@example.com",
        [ACTOR_ENV]: undefined,
        [SESSION_ENV]: undefined,
      };
      for (const args of [
        ["init", "-q", "-b", "feature-x"],
        ["commit", "-q", "--allow-empty", "-m", "the change"],
      ]) {
        const git = spawnSync("git", args, { cwd: tree, env });
        expect(git.status).toBe(0);
      }
      // The hook as git would run it after that commit.
      const hook = path.join(root, "post-commit-refused");
      await fs.writeFile(hook, await postCommitScript(), { mode: 0o755 });
      const run = spawnSync("sh", [hook], {
        cwd: tree,
        env,
        encoding: "utf8",
      });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("web/parent");

      const shown = async (id: string) =>
        JSON.parse(
          (await runBin(["-C", tree, "show", id, "--json"])).stdout,
        ) as Record<string, unknown>;
      expect(await shown("web/change")).toMatchObject({ status: "DONE" });
      expect(await shown("web/parent")).toMatchObject({
        status: "TODO",
        situation: "pending",
      });
    },
    30_000,
  );

  it.skipIf(!runnable)(
    "closes nothing when a git call fails, or on a detached checkout",
    async () => {
      const realGit = spawnSync("sh", ["-c", "command -v git"], {
        encoding: "utf8",
      }).stdout.trim();
      const tree = path.join(root, "commit-repo-git-fails");
      await writeTree(path.join(tree, TASKS_DIRNAME), {
        actors: { alice: null, agent: null },
        events: { landing: "alice commits the change; over when it is in" },
        tasks: {
          "web/change": {
            waits: { for: "landing", by: "alice" },
            extra: { branch: "feature-x" },
          },
        },
      });
      const empty = path.join(root, "empty-gitconfig-git-fails");
      await fs.writeFile(empty, "");
      const baseEnv = {
        ...process.env,
        ...ISOLATED_CONFIG_ENV,
        GIT_CONFIG_GLOBAL: empty,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "A Committer",
        GIT_AUTHOR_EMAIL: "committer@example.com",
        GIT_COMMITTER_NAME: "A Committer",
        GIT_COMMITTER_EMAIL: "committer@example.com",
        [ACTOR_ENV]: undefined,
        [SESSION_ENV]: undefined,
      };
      for (const args of [
        ["init", "-q", "-b", "feature-x"],
        ["commit", "-q", "--allow-empty", "-m", "the change"],
      ]) {
        const git = spawnSync("git", args, { cwd: tree, env: baseEnv });
        expect(git.status).toBe(0);
      }
      const hook = path.join(root, "post-commit-git-fails");
      await fs.writeFile(hook, await postCommitScript(), { mode: 0o755 });

      /**
       * Run the hook with a `git` on PATH that fails for the one call
       * `failing` names (its first word) and passes the rest to git.
       */
      const called = path.join(root, "commit-git-fails-tasks-called");
      const runHook = async (failing: string | null) => {
        const binDir = path.join(root, `commit-path-git-${failing ?? "none"}`);
        await fs.mkdir(binDir, { recursive: true });
        // A tasks that leaves a mark when the hook gets as far as calling it.
        await fs.writeFile(
          path.join(binDir, "tasks"),
          `#!/bin/sh\necho "$*" >> "${called}"\nexec "${process.execPath}" "${bin}" "$@"\n`,
          { mode: 0o755 },
        );
        await fs.writeFile(
          path.join(binDir, "git"),
          `#!/bin/sh
if [ "$1" = "${failing ?? ""}" ]; then
  echo "fatal: $1 failed" >&2
  exit 128
fi
exec "${realGit}" "$@"
`,
          { mode: 0o755 },
        );
        return spawnSync("sh", [hook], {
          cwd: tree,
          env: {
            ...baseEnv,
            PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
          },
          encoding: "utf8",
        });
      };
      const shown = async () =>
        JSON.parse(
          (await runBin(["-C", tree, "show", "web/change", "--json"])).stdout,
        ) as Record<string, unknown>;
      const waiting = { status: "TODO", situation: "pending" };
      const tasksCalled = async () =>
        fs.readFile(called, "utf8").then(
          (text) => text,
          () => "",
        );

      // The branch cannot be read: a failure, and nothing closed.
      const branch = await runHook("branch");
      expect(branch.status).toBe(1);
      expect(branch.stderr).toContain("fatal: branch failed");
      expect(await shown()).toMatchObject(waiting);

      // The commit cannot be named: a failure, and nothing closed without it.
      const sha = await runHook("rev-parse");
      expect(sha.status).toBe(1);
      expect(sha.stderr).toContain("fatal: rev-parse failed");
      expect(await shown()).toMatchObject(waiting);

      // A detached checkout is on no branch: nothing to close, no failure.
      const detach = spawnSync("git", ["checkout", "-q", "--detach"], {
        cwd: tree,
        env: baseEnv,
      });
      expect(detach.status).toBe(0);
      const detached = await runHook(null);
      expect({ status: detached.status, stdout: detached.stdout }).toEqual({
        status: 0,
        stdout: "",
      });
      expect(await shown()).toMatchObject(waiting);
      // In none of the three did the hook list a task.
      expect(await tasksCalled()).toBe("");
    },
    30_000,
  );
});

/* ------------------------------------------------------------------------ */
/* Completion scripts, in the shells they are written for                   */
/* ------------------------------------------------------------------------ */

/** True when `shell` can be run here; a shell that is absent is skipped. */
function hasShell(shell: string): boolean {
  return spawnSync(shell, ["-c", "exit 0"], { stdio: "ignore" }).status === 0;
}

/**
 * Run `script` in `shell` with a `tasks` command on PATH that is this bin,
 * from inside a small tree, as a person's shell would.
 */
async function inShell(
  shell: string,
  flags: string[],
  script: string,
): Promise<BinResult> {
  const binDir = path.join(root, "path");
  await fs.mkdir(binDir, { recursive: true });
  await fs.writeFile(
    path.join(binDir, "tasks"),
    `#!/bin/sh\nexec "${process.execPath}" "${bin}" "$@"\n`,
    { mode: 0o755 },
  );
  const tree = path.join(root, "shell-repo");
  await writeTree(path.join(tree, TASKS_DIRNAME), {
    actors: { alice: null, agent: null, "dana@example.com": null },
    tasks: {
      "ops/payments/refund-round": {},
      "ops/payments/chargeback": {},
      "ops/ledger/close": { status: "DONE" },
    },
  });
  const child = spawn(shell, [...flags, "-c", script], {
    cwd: tree,
    env: {
      ...process.env,
      ...ISOLATED_CONFIG_ENV,
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
      [ACTOR_ENV]: "alice",
      [SESSION_ENV]: undefined,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const [stdout, stderr, code] = await Promise.all([
    collect(child.stdout),
    collect(child.stderr),
    new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (exitCode) => resolve(exitCode));
    }),
  ]);
  return { code, stdout, stderr };
}

describe("the completion scripts", () => {
  it("prints each script whole, ending with a newline, and the candidates fast enough to use", async () => {
    for (const shell of ["zsh", "bash", "fish"]) {
      const script = await runBin(["completion", shell]);
      expect(script.code, shell).toBe(ExitCode.Success);
      expect(script.stderr, shell).toBe("");
      expect(script.stdout.endsWith("\n"), shell).toBe(true);
      expect(script.stdout, shell).toContain("tasks completion candidates --");
    }
    // The ids of a 600-task tree, in one call a Tab can wait for.
    const started = Date.now();
    const ids = await runBin([
      "-C",
      project,
      "completion",
      "candidates",
      "--",
      "show",
      "item-59",
    ]);
    expect(ids.stdout.trimEnd().split("\n")).toEqual([
      "item-59",
      ...Array.from({ length: 10 }, (_, i) => `item-59${i}`),
    ]);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it.skipIf(!hasShell("bash"))(
    "bash: loads without an error and completes ids, last names, groups and actors",
    async () => {
      const result = await inShell(
        "bash",
        ["--norc", "--noprofile"],
        [
          "set -u",
          'eval "$(tasks completion bash)"',
          "complete -p tasks",
          't() { COMP_LINE="$1"; COMP_POINT=${#COMP_LINE}; _tasks; printf "[%s]" "${COMPREPLY[@]}"; echo; }',
          "t 'tasks sho'",
          "t 'tasks show ch'",
          "t 'tasks show ops/payments/r'",
          "t 'tasks reopen '",
          "t 'tasks new ops/p'",
          "t 'tasks assign chargeback a'",
          "t 'tasks priority chargeback '",
          "t 'tasks list --wa'",
          "t 'tasks assign chargeback da'",
          "t 'tasks assign chargeback dana@ex'",
        ].join("\n"),
      );
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.stdout.trimEnd().split("\n")).toEqual([
        "complete -o nospace -F _tasks tasks",
        "[show ]",
        "[chargeback ]",
        "[ops/payments/refund-round ]",
        "[ops/ledger/close ]",
        // A group is typed on from: no space after it.
        "[ops/payments/][ops/payments/chargeback/][ops/payments/refund-round/]",
        "[alice ][agent ]",
        "[urgent ][high ][normal ][low ]",
        "[--waiting ]",
        "[dana@example.com ]",
        // '@' breaks a word for readline, which replaces the word from it on.
        "[@example.com ]",
      ]);
    },
  );

  it.skipIf(!hasShell("bash"))(
    "bash: completes after an alias without repeating it, and a directory for -C",
    async () => {
      const result = await inShell(
        "bash",
        ["--norc", "--noprofile"],
        [
          'eval "$(tasks completion bash)"',
          "printf 'projects:\\n  api: ../repo\\n' >> .tasks/config.yml",
          't() { COMP_LINE="$1"; COMP_POINT=${#COMP_LINE}; _tasks; printf "[%s]" "${COMPREPLY[@]}"; echo; }',
          "t 'tasks show ap'",
          "t 'tasks show api:item-59'",
          "mkdir -p sub/dir && t 'tasks -C su'",
        ].join("\n"),
      );
      expect(result.stderr).toBe("");
      const lines = result.stdout.trimEnd().split("\n");
      expect(lines[0]).toBe("[api:]");
      // Readline replaces what follows the colon: the alias is not repeated.
      expect(lines[1]).toContain("[item-59 ][item-590 ]");
      expect(lines[1]).not.toContain("api:");
      expect(lines[2]).toBe("[sub/]");
    },
  );

  it.skipIf(!hasShell("zsh"))(
    "zsh: loads without an error, registers itself and hands the candidates to compadd",
    async () => {
      const result = await inShell(
        "zsh",
        ["-f"],
        [
          "autoload -Uz compinit && compinit -u -D",
          "source <(tasks completion zsh)",
          "print -r -- ${_comps[tasks]}",
          // Stand-ins for the completion builtins, which only run in a widget.
          'compadd() { print -r -- "compadd $*" }',
          '_files() { print -r -- "_files $*" }',
          't() { words=("$@"); CURRENT=${#words}; _tasks }',
          "t tasks show ch",
          "t tasks new ops/p",
          "t tasks -C ''",
        ].join("\n"),
      );
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.stdout.trimEnd().split("\n")).toEqual([
        "_tasks",
        "compadd -V tasks -l -d disp -- chargeback",
        "compadd -V tasks -l -S  -d open_disp -- ops/payments/ ops/payments/chargeback/ ops/payments/refund-round/",
        "_files -/",
      ]);
    },
  );

  /** A second tree beside the shell's, whose directory name has a blank. */
  async function quotedTarget(): Promise<void> {
    await writeTree(path.join(root, "target tree", TASKS_DIRNAME), {
      tasks: { umbrella: {} },
    });
  }

  it.skipIf(!hasShell("bash"))(
    "bash: a quoted word is one word, an inline value completes, and nothing typed runs",
    async () => {
      await quotedTarget();
      const result = await inShell(
        "bash",
        ["--norc", "--noprofile"],
        [
          "set -u",
          'eval "$(tasks completion bash)"',
          't() { COMP_LINE="$1"; COMP_POINT=${#COMP_LINE}; _tasks; printf "[%s]" "${COMPREPLY[@]-}"; echo; }',
          `t 'tasks -C "../target tree" show umb'`,
          `t "tasks -C '../target tree' show umb"`,
          `t 'tasks -C ../target\\ tree show umb'`,
          "t 'tasks list --ids=sh'",
          "t 'tasks show -- --'",
          `t 'tasks -C "$(touch ran)" show ch'`,
          "t 'tasks -C `touch ran` show ch'",
          "t 'tasks show $(touch ran)ch'",
          "test -e ran && echo ran || echo nothing ran",
        ].join("\n"),
      );
      expect(result.stderr).toBe("");
      expect(result.stdout.trimEnd().split("\n")).toEqual([
        "[umbrella ]",
        "[umbrella ]",
        "[umbrella ]",
        // '=' breaks a word for readline, which replaces what follows it.
        "[short ]",
        "[]",
        "[]",
        "[]",
        "[]",
        "nothing ran",
      ]);
    },
  );

  it.skipIf(!hasShell("zsh"))(
    "zsh: a quoted word is one word, an inline value completes, and nothing typed runs",
    async () => {
      await quotedTarget();
      const result = await inShell(
        "zsh",
        ["-f"],
        [
          "autoload -Uz compinit && compinit -u -D",
          "source <(tasks completion zsh)",
          'compadd() { print -r -- "compadd $*" }',
          't() { words=("$@"); CURRENT=${#words}; _tasks }',
          `t tasks -C '"../target tree"' show umb`,
          `t tasks -C "'../target tree'" show umb`,
          `t tasks -C '../target\\ tree' show umb`,
          "t tasks list --ids=sh",
          "t tasks show -- --",
          `t tasks -C '"$(touch ran)"' show ch`,
          "test -e ran && echo ran || echo nothing ran",
        ].join("\n"),
      );
      expect(result.stderr).toBe("");
      expect(result.stdout.trimEnd().split("\n")).toEqual([
        "compadd -V tasks -l -d disp -- umbrella",
        "compadd -V tasks -l -d disp -- umbrella",
        "compadd -V tasks -l -d disp -- umbrella",
        "compadd -V tasks -l -d disp -- --ids=short",
        "nothing ran",
      ]);
    },
  );

  it.skipIf(!hasShell("fish"))(
    "fish: a quoted word is one word, an inline value completes, and no option after --",
    async () => {
      await quotedTarget();
      const result = await inShell(
        "fish",
        ["--no-config"],
        [
          "tasks completion fish | source",
          "function t; complete -C \"$argv[1]\" | string replace -r '\\t.*' '' | string join '|'; echo .; end",
          `t 'tasks -C "../target tree" show umb'`,
          "t 'tasks list --ids=sh'",
          "t 'tasks show -- --'",
        ].join("\n"),
      );
      expect(result.stderr).toBe("");
      expect(result.stdout.trimEnd().split("\n")).toEqual([
        "umbrella",
        ".",
        "--ids=short",
        ".",
        ".",
      ]);
    },
  );

  it.skipIf(!hasShell("fish"))(
    "fish: loads without an error and completes ids, last names, groups, actors and aliases",
    async () => {
      const result = await inShell(
        "fish",
        ["--no-config"],
        [
          "tasks completion fish | source",
          // The values fish would offer, in its order, without descriptions.
          "function t; complete -C \"$argv[1]\" | string replace -r '\\t.*' '' | string join '|'; end",
          "t 'tasks show ch'",
          "t 'tasks show ops/payments/r'",
          "t 'tasks reopen '",
          "t 'tasks new ops/p'",
          "t 'tasks assign chargeback a'",
          "t 'tasks assign chargeback dana@ex'",
          "t 'tasks priority chargeback '",
          "t 'tasks list --wa'",
          "mkdir -p sub/dir; t 'tasks -C su'",
          "printf 'projects:\\n  api: ../repo\\n' >> .tasks/config.yml",
          "t 'tasks show ap'",
          "t 'tasks show api:item-59' | string replace -r '\\|.*' ''",
          // A description rides behind a tab, as fish reads it.
          "complete -C 'tasks sho'",
        ].join("\n"),
      );
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(result.stdout.trimEnd().split("\n")).toEqual([
        "chargeback",
        "ops/payments/refund-round",
        "ops/ledger/close",
        "ops/payments/|ops/payments/chargeback/|ops/payments/refund-round/",
        "alice|agent",
        "dana@example.com",
        // The order the candidates were given in, not the alphabet's.
        "urgent|high|normal|low",
        "--waiting",
        "sub/",
        "api:",
        // Fish replaces the whole word, so the alias stays on the value.
        "api:item-59",
        "show\tone task: its fields and its definition",
      ]);
    },
  );
});
