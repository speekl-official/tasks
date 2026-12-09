import fs from "node:fs/promises";
import path from "node:path";

import type { Command } from "commander";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { GlobalOptions } from "../src/context.js";
import { openContext } from "../src/context.js";
import type { Config } from "../src/core/config.js";
import { parseConfigText, renderConfig } from "../src/core/config.js";
import { withMutation, withPreview } from "../src/core/mutate.js";
import { writeTask } from "../src/core/tree.js";
import { CONFIG_FILENAME } from "../src/core/types.js";
import { isTaskError } from "../src/errors.js";
import { buildBin, runDetached } from "./built-bin.js";
import type { CliResult, Sandbox } from "./helpers.js";
import { PLAIN_TERMINAL_ENV, pinProcessEnv, treeSandbox } from "./helpers.js";

/**
 * A write into a listed project is granted by the local `config.yml`: the
 * project's alias and the acting actor's place on the local roster. The
 * command waits for the project's own lock, and what it writes is decided by
 * the local configuration as it is once that lock is taken.
 */

let sandbox: Sandbox | undefined;

afterEach(async () => {
  vi.unstubAllEnvs();
  await sandbox?.cleanup();
  sandbox = undefined;
});

interface ErrorJson {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

function errorOf(result: CliResult | { stderr: string }): ErrorJson["error"] {
  return (JSON.parse(result.stderr) as ErrorJson).error;
}

function command(options: GlobalOptions): Command {
  return { optsWithGlobals: () => options } as unknown as Command;
}

/** Rewrite the local `config.yml` as another process would. */
async function editConfig(
  s: Sandbox,
  change: (config: Config) => void,
): Promise<void> {
  const file = path.join(s.tasksDir, CONFIG_FILENAME);
  const detected = parseConfigText(await fs.readFile(file, "utf8"), file);
  if (detected.kind !== "v2") throw new Error("not a v2 configuration");
  change(detected.config);
  await fs.writeFile(file, renderConfig(detected.config), "utf8");
}

/** The local tree, with `peer` and `other` listed, each holding a task `x`. */
async function twoCheckouts(): Promise<Sandbox> {
  sandbox = await treeSandbox({
    actors: { tester: null, bob: null },
    tasks: { local: {} },
  });
  await sandbox.project("peer", "../peer", { tasks: { x: {} } });
  await sandbox.project("other", "../other", { tasks: { x: {} } });
  return sandbox;
}

function manifests(s: Sandbox): Promise<string[]> {
  return Promise.all([
    s.read("../peer/.tasks/x/task.md"),
    s.read("../other/.tasks/x/task.md"),
  ]);
}

/**
 * Run `priority peer:x high` while another process holds the peer's lock,
 * call `change` once the command is known to be waiting for it, release the
 * lock, and return what the command answered.
 */
async function queuedPriority(
  s: Sandbox,
  change: () => Promise<void>,
): Promise<CliResult> {
  const lock = path.join(s.dir, "../peer/.tasks/.locks/tree.lock");
  await fs.mkdir(path.dirname(lock), { recursive: true });
  await fs.writeFile(
    lock,
    JSON.stringify({ pid: 999999, hostname: "elsewhere", timestamp: "t" }),
  );
  const running = s.session("s1")("priority", "peer:x", "high", "--json");
  // The session's heartbeat is written once the tree is open; the command
  // then resolves its argument and waits for the peer's lock.
  while (!(await s.exists(".tasks/.locks/sessions/s1"))) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  await change();
  await fs.rm(lock);
  return running;
}

describe("a write into a listed project decided by the local configuration in force", () => {
  it("refuses an alias removed while the command waited as an unknown alias", async () => {
    const s = await twoCheckouts();
    const before = await manifests(s);

    const result = await queuedPriority(s, () =>
      editConfig(s, (config) => {
        delete config.projects.peer;
      }),
    );

    expect(result.code).toBe(2);
    expect(errorOf(result)).toMatchObject({
      code: "USAGE",
      details: { alias: "peer", aliases: ["other"] },
    });
    expect(errorOf(result).message).toContain('Unknown project alias "peer"');
    expect(await manifests(s)).toEqual(before);
  });

  it("refuses an actor removed from the local roster while the command waited", async () => {
    const s = await twoCheckouts();
    const before = await manifests(s);

    const result = await queuedPriority(s, () =>
      editConfig(s, (config) => {
        delete config.actors.tester;
      }),
    );

    expect(result.code).toBe(2);
    expect(errorOf(result)).toMatchObject({
      code: "USAGE",
      details: { field: "actor", value: "tester", actors: ["bob"] },
    });
    expect(await manifests(s)).toEqual(before);
  });

  it("refuses an alias pointed at another checkout while the command waited", async () => {
    const s = await twoCheckouts();
    const before = await manifests(s);

    const result = await queuedPriority(s, () =>
      editConfig(s, (config) => {
        config.projects.peer = "../other";
      }),
    );

    expect(result.code).toBe(4);
    const error = errorOf(result);
    expect(error).toMatchObject({
      code: "CONFLICT",
      details: { kind: "project-changed", alias: "peer" },
    });
    expect(error.message).toContain("changed while the command waited");
    expect(error.message).toContain("run the command again");
    expect(await manifests(s)).toEqual(before);
  });

  it("writes when the configuration changed in what does not grant it", async () => {
    const s = await twoCheckouts();

    const result = await queuedPriority(s, () =>
      editConfig(s, (config) => {
        config.actors.carol = { type: "person", description: null };
      }),
    );

    expect(result.code).toBe(0);
    expect(await s.read("../peer/.tasks/x/task.md")).toContain(
      "priority: high",
    );
  });

  it("refuses a write no argument addressed once no alias lists the tree, and makes it under any alias that does", async () => {
    const s = await twoCheckouts();
    pinProcessEnv();
    const context = await openContext(command({ dir: s.dir }));
    const peer = (await context.trees()).find((load) => load.alias === "peer")!;
    const raise = (
      fresh: Parameters<Parameters<typeof withMutation>[2]>[0],
    ) => {
      const task = fresh.tree.byId.get("x")!;
      return writeTask({
        ...task,
        frontmatter: {
          ...task.frontmatter,
          priority: "high",
          updated: fresh.now,
        },
      });
    };

    // Listed under another alias only: still a listed project.
    await editConfig(s, (config) => {
      delete config.projects.peer;
      config.projects.renamed = "../peer";
    });
    await withMutation(context, peer, raise);
    expect(await s.read("../peer/.tasks/x/task.md")).toContain(
      "priority: high",
    );

    await editConfig(s, (config) => {
      delete config.projects.renamed;
    });
    const refused = await withMutation(context, peer, raise).then(
      () => null,
      (err: unknown) => err,
    );
    expect(isTaskError(refused) && refused.code).toBe("CONFLICT");
    expect(isTaskError(refused) && refused.details).toMatchObject({
      kind: "project-changed",
      alias: "peer",
    });
    // A dry run decides as the real run would.
    const previewed = await withPreview(context, peer, async () => "seen").then(
      (value) => value,
      (err: unknown) => err,
    );
    expect(isTaskError(previewed) && previewed.code).toBe("CONFLICT");
  });
});

/**
 * Run `priority peer:x high` while another process holds the local lock:
 * the peer is written, then the command waits for the local lock to refresh
 * the local index. `change` runs once the peer's manifest shows the write.
 */
async function localRefreshQueued(
  s: Sandbox,
  change: () => Promise<void>,
): Promise<CliResult> {
  const lock = path.join(s.tasksDir, ".locks", "tree.lock");
  await fs.mkdir(path.dirname(lock), { recursive: true });
  await fs.writeFile(
    lock,
    JSON.stringify({ pid: 999999, hostname: "elsewhere", timestamp: "t" }),
  );
  // Without --json, where a warning the command survives is printed.
  const running = s.runWith(
    { env: PLAIN_TERMINAL_ENV },
    "priority",
    "peer:x",
    "high",
  );
  while (
    !(await s.read("../peer/.tasks/x/task.md")).includes("priority: high")
  ) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await change();
  await fs.rm(lock);
  return running;
}

describe("the local index after a write into a listed project", () => {
  it("is regenerated from the local tree and config.yml as they are inside the local lock", async () => {
    const s = await twoCheckouts();
    expect((await s.run("reindex")).code).toBe(0);

    const result = await localRefreshQueued(s, async () => {
      // While the foreign write waits for the local lock, events are
      // declared here and a local task starts waiting for one.
      await editConfig(s, (config) => {
        config.events = {
          landing: { description: "it is merged", rule: null, check: null },
        };
      });
      const manifest = await s.read(".tasks/local/task.md");
      await s.write(
        ".tasks/local/task.md",
        manifest.replace(
          "updated:",
          'waits:\n  for: landing\n  by: tester\n  since: "2026-01-02T00:00:00Z"\nupdated:',
        ),
      );
    });

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const check = await s.run("validate", "--json");
    const findings = check.json<{ findings: Array<{ kind: string }> }>()
      .findings;
    expect(findings.map((finding) => finding.kind)).not.toContain(
      "index-stale",
    );
  });

  it("is left behind, with a warning and the write kept, when config.yml can no longer be read there", async () => {
    const s = await twoCheckouts();
    expect((await s.run("reindex")).code).toBe(0);
    const index = await s.read(".tasks/index.md");

    const result = await localRefreshQueued(s, () =>
      s.write(".tasks/config.yml", "version: 2\nactors: [\n"),
    );

    expect(result.code).toBe(0);
    expect(result.stderr).toContain(
      "peer was written, but this tree's index.md was not refreshed",
    );
    expect(await s.read("../peer/.tasks/x/task.md")).toContain(
      "priority: high",
    );
    expect(await s.read(".tasks/index.md")).toBe(index);
  });
});

describe("an editor open on a task of a listed project", () => {
  let bin: string;
  let removeBin: () => Promise<void>;

  beforeAll(async () => {
    ({ bin, remove: removeBin } = await buildBin());
  }, 60_000);

  afterAll(async () => {
    await removeBin();
  });

  it("is refused when the alias is pointed at another checkout while it is open, and keeps the copy", async () => {
    const s = await twoCheckouts();
    const before = await manifests(s);
    const config = path.join(s.tasksDir, CONFIG_FILENAME);
    const text = await fs.readFile(config, "utf8");
    expect(text).toContain("peer: ../peer");
    // The stand-in editor retargets the alias, then saves an edited body.
    const retargeted = path.join(s.root, "retargeted.yml");
    await fs.writeFile(
      retargeted,
      text.replace("peer: ../peer", "peer: ../other"),
    );
    const script = path.join(s.root, "editor.sh");
    await fs.writeFile(
      script,
      `#!/bin/sh\ncp '${retargeted}' '${config}'\nprintf '# X\\n\\nedited\\n' > "$1"\n`,
    );

    const result = await runDetached(bin, s.dir, ["edit", "peer:x", "--json"], {
      VISUAL: `sh ${script}`,
      EDITOR: undefined,
    });

    expect(result.code).toBe(4);
    const error = errorOf(result);
    expect(error.details).toMatchObject({
      kind: "project-changed",
      alias: "peer",
    });
    const kept = error.details?.kept as string;
    expect(await fs.readFile(kept, "utf8")).toContain("edited");
    expect(await manifests(s)).toEqual(before);
  }, 30_000);
});
