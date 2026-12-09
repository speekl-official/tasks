import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "tsup";

import { VERSION } from "../src/cli.js";
import { ACTOR_ENV, SESSION_ENV } from "../src/core/types.js";
import { ISOLATED_CONFIG_ENV } from "./helpers.js";

/**
 * Give a child its standard input and close it. A child may exit without
 * reading it, as a hook does that has nothing to do, and the write then
 * fails with EPIPE once the pipe is closed: a harness takes that in its
 * stride, and so does a test, whose verdict is the child's exit and output.
 */
export function feed(child: ChildProcess, input: string): void {
  child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error;
  });
  child.stdin?.end(input);
}

/**
 * The entry point built as `tsup.config.ts` ships it, dependencies external,
 * for the suites that run the CLI as a child process. It is built under the
 * package's node_modules, where the dependencies resolve from; `remove`
 * deletes it.
 */
export async function buildBin(): Promise<{
  bin: string;
  remove: () => Promise<void>;
}> {
  const cache = fileURLToPath(
    new URL("../node_modules/.cache/", import.meta.url),
  );
  await fs.mkdir(cache, { recursive: true });
  const outDir = await fs.mkdtemp(path.join(cache, "tasks-bin-"));
  await build({
    entry: [fileURLToPath(new URL("../src/index.ts", import.meta.url))],
    tsconfig: fileURLToPath(new URL("../tsconfig.json", import.meta.url)),
    outDir,
    format: ["esm"],
    target: "node20",
    platform: "node",
    define: { __PKG_VERSION__: JSON.stringify(VERSION) },
    config: false,
    clean: false,
    sourcemap: false,
    silent: true,
  });
  return {
    bin: path.join(outDir, "index.js"),
    remove: () => fs.rm(outDir, { recursive: true, force: true }),
  };
}

export interface ChildResult {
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
 * Run the bin in `cwd` as `tester`, with no session, none of the machine's
 * configuration, stdin closed and both output streams captured, in a session
 * of its own (`detached`): it has no controlling terminal, on a developer's
 * machine as in CI.
 */
export async function runDetached(
  bin: string,
  cwd: string,
  args: string[],
  env: Record<string, string | undefined> = {},
): Promise<ChildResult> {
  const child = spawn(process.execPath, [bin, ...args], {
    cwd,
    env: {
      ...process.env,
      ...ISOLATED_CONFIG_ENV,
      [ACTOR_ENV]: "tester",
      [SESSION_ENV]: undefined,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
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
