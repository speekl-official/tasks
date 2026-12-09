import type { StdioOptions } from "node:child_process";
import { spawn } from "node:child_process";
import type { FileHandle } from "node:fs/promises";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { keptStderr } from "../core/check.js";
import { TaskError, isTaskError } from "../errors.js";

/**
 * Editing a file of a task in the caller's own editor: what `state --edit`,
 * `tasks edit` and `new --edit` share. The editor works on a copy outside the
 * tree, with no lock held, since an editing session can last minutes; the
 * command that asked for it writes the result back under the lock and
 * refuses when the original changed meanwhile.
 */

/** What is being edited, for the copy's name and the messages. */
export interface EditTarget {
  /** The name of the copy the editor opens; editors read its extension. */
  filename: string;
  /** How a message names the file that was not written: `state.md`. */
  what: string;
  /** What to say when no editor is configured. */
  noEditor: string;
}

/**
 * The caller's editor: `VISUAL`, then `EDITOR`; an empty variable counts as
 * unset. Without one it is a usage error, which a command that writes before
 * it opens the editor asks for first, so that it refuses with nothing written.
 */
export function requireEditor(target: EditTarget): string {
  for (const name of ["VISUAL", "EDITOR"]) {
    const value = process.env[name];
    if (value !== undefined && value.trim() !== "") return value;
  }
  throw TaskError.usage(target.noEditor, { variables: ["VISUAL", "EDITOR"] });
}

/** How long the editor's pipes may stay open once it has exited. */
const PIPE_GRACE_MS = 1000;

/** The most of what the editor printed into a pipe that is held. */
const PIPE_HELD_BYTES = 16_384;

/** The controlling terminal, for writing, or `null` when there is none. */
async function openTerminal(): Promise<FileHandle | null> {
  if (process.platform === "win32") return null;
  try {
    return await fs.open("/dev/tty", "w");
  } catch {
    return null;
  }
}

interface EditorRun {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** What the editor printed into a pipe, at most its last bytes. */
  printed: string;
}

/**
 * Run the editor on `file` with the terminal handed over, and resolve with
 * how it ended. The variable is a shell command line (`code --wait` works),
 * so it runs through the shell with the file as its argument, as git does.
 *
 * Stdout is the command's answer. When it is not a terminal (`tasks edit x
 * | less`), the editor draws on stderr instead of into the reader's pipe.
 *
 * Under `--json` the answer is one document on stdout and an error one on
 * stderr, so a stream of ours that is not a terminal never receives a byte
 * from the editor. Each of the editor's two output streams goes to our
 * stream of that name when it is a terminal; else to the controlling
 * terminal; else, for its stdout, to our stderr when that is a terminal;
 * else into a pipe this command reads to the end.
 */
async function runEditor(
  editor: string,
  file: string,
  json: boolean,
): Promise<EditorRun> {
  const ours = [process.stdout, process.stderr];
  const terminal =
    !json || ours.every((stream) => stream.isTTY) ? null : await openTerminal();
  const stdio: StdioOptions = json
    ? [
        "inherit",
        ...ours.map((stream, index) => {
          if (stream.isTTY) return "inherit";
          if (terminal !== null) return terminal.fd;
          if (index === 0 && process.stderr.isTTY) return process.stderr;
          return "pipe";
        }),
      ]
    : ["inherit", process.stdout.isTTY ? "inherit" : process.stderr, "inherit"];
  let held = Buffer.alloc(0);
  try {
    return await new Promise((resolve, reject) => {
      const child =
        process.platform === "win32"
          ? spawn(`${editor} "${file}"`, { shell: true, stdio })
          : spawn("/bin/sh", ["-c", `${editor} "$@"`, editor, file], {
              stdio,
            });
      const pipes = [child.stdout, child.stderr].filter(
        (pipe) => pipe !== null,
      );
      const drained = pipes.map(
        (pipe) =>
          new Promise<void>((done) => {
            pipe.on("data", (chunk: Buffer) => {
              held = Buffer.concat([held, chunk]);
              if (held.length > PIPE_HELD_BYTES) {
                held = held.subarray(held.length - PIPE_HELD_BYTES);
              }
            });
            pipe.once("close", () => done());
            pipe.once("error", () => done());
          }),
      );
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        // Read the pipes to the end, but not past a process the editor left
        // running with them open.
        let timer: NodeJS.Timeout | undefined;
        const grace = new Promise<void>((done) => {
          timer = setTimeout(done, PIPE_GRACE_MS);
        });
        void Promise.race([Promise.all(drained), grace]).then(() => {
          clearTimeout(timer);
          for (const pipe of pipes) pipe.destroy();
          resolve({ code, signal, printed: held.toString("utf8") });
        });
      });
    });
  } finally {
    await terminal?.close();
  }
}

export interface Edited {
  content: string;
  /** The editor's copy, kept when the write is refused so no text is lost. */
  file: string;
  dir: string;
}

/**
 * Open a copy of `initial` in the caller's editor, outside the tree lock,
 * and return what it saved. A non-zero exit is the person's way to abandon
 * the edit: nothing is written.
 */
export async function editInEditor(
  initial: string,
  target: EditTarget,
  options: { json?: boolean } = {},
): Promise<Edited> {
  const editor = requireEditor(target);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tasks-edit-"));
  const file = path.join(dir, target.filename);
  try {
    await fs.writeFile(file, initial, "utf8");
    const { code, signal, printed } = await runEditor(
      editor,
      file,
      options.json === true,
    );
    if (code !== 0) {
      const how =
        code === null
          ? `was terminated by ${signal ?? "a signal"}`
          : `exited with code ${code}`;
      // What it printed into a pipe is dropped when it succeeds, and is the
      // reason when it fails: its end goes with the refusal.
      const output = keptStderr(printed);
      throw TaskError.conflict(
        `The editor ${how}; ${target.what} was not written.${output === "" ? "" : " It printed output, carried in details.output."}`,
        {
          kind: "editor",
          editor,
          code,
          signal,
          ...(output === "" ? {} : { output }),
        },
      );
    }
    return { content: await fs.readFile(file, "utf8"), file, dir };
  } catch (err) {
    await discardEdit(dir);
    throw err;
  }
}

/** Remove the editor's copy: the edit was written, or abandoned. */
export async function discardEdit(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
}

/** A refused write, naming where the edited text was kept. */
export function keptEdit(err: unknown, file: string): unknown {
  if (!isTaskError(err)) return err;
  return new TaskError(
    err.code,
    `${err.message} Your edit is kept at ${file}.`,
    { ...err.details, kept: file },
  );
}
