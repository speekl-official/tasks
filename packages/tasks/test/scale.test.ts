import { spawnSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildBin } from "./built-bin.js";
import type { Sandbox } from "./helpers.js";
import { ISOLATED_CONFIG_ENV, asTerminal, treeSandbox } from "./helpers.js";

/**
 * One task blocked by thousands: what is printed of the list costs its
 * names, never every shorter form of it. Building those forms ahead made
 * `reindex` run out of a heap that 1.1.0 needed no more than.
 */
describe("a task blocked by thousands of tasks", () => {
  const COUNT = 2200;
  const ids = Array.from(
    { length: COUNT },
    (_, at) =>
      `workspace/model-dependency-number-${String(at).padStart(4, "0")}`,
  );
  let bin: string;
  let removeBin: () => Promise<void>;
  let sandbox: Sandbox;

  beforeAll(async () => {
    ({ bin, remove: removeBin } = await buildBin());
    sandbox = await treeSandbox({
      tasks: {
        ...Object.fromEntries(ids.map((id) => [id, {}])),
        "workspace/everything": { depends_on: ids },
      },
    });
  }, 120_000);

  afterAll(async () => {
    await removeBin();
    await sandbox.cleanup();
  });

  it("reindexes within a heap of 64 MiB", () => {
    const child = spawnSync(
      process.execPath,
      ["--max-old-space-size=64", bin, "reindex"],
      {
        cwd: sandbox.dir,
        env: {
          ...process.env,
          ...ISOLATED_CONFIG_ENV,
          TASKS_ACTOR: "tester",
          TASKS_SESSION: undefined,
        },
        encoding: "utf8",
      },
    );
    expect(child.status, child.stderr).toBe(0);
  });

  it("names every task piped, and counts them in a terminal too narrow for their names", async () => {
    const row = (text: string) =>
      stripVTControlCharacters(text)
        .split("\n")
        .find((line) => line.startsWith("workspace/everything "))!;
    const piped = row((await sandbox.run("list")).stdout);
    expect(piped).toContain(
      `blocked by model-dependency-number-0000, model-dependency-number-0001,`,
    );
    expect(piped).toContain("model-dependency-number-2199");
    const shown = row(
      (await asTerminal({ stdout: 120 }, () => sandbox.run("list"))).stdout,
    );
    expect(shown).toContain("blocked by 2200 tasks");
    expect(shown.length).toBeLessThanOrEqual(120);
  });
});
