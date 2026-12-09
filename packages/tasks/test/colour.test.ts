import { afterEach, describe, expect, it } from "vitest";

import { ExitCode } from "../src/errors.js";
import { colorEnabled } from "../src/output.js";
import type { Sandbox } from "./helpers.js";
import { PLAIN_TERMINAL_ENV, asTerminal, treeSandbox } from "./helpers.js";

let sandbox: Sandbox;

afterEach(async () => {
  await sandbox?.cleanup();
});

const ESC = String.fromCharCode(27);

function coloured(text: string): boolean {
  return text.includes(`${ESC}[`);
}

/* ------------------------------------------------------------------------ */
/* Which stream is coloured                                                 */
/* ------------------------------------------------------------------------ */

describe("colorEnabled", () => {
  const terminal = { isTTY: true };
  const pipe = { isTTY: false };
  const env = { TERM: "xterm-256color" };

  it("colours a terminal and nothing else", () => {
    expect(colorEnabled(terminal, env, [], "darwin")).toBe(true);
    expect(colorEnabled(pipe, env, [], "darwin")).toBe(false);
    expect(colorEnabled({}, env, [], "darwin")).toBe(false);
  });

  it("is turned off by NO_COLOR and by a dumb terminal", () => {
    expect(
      colorEnabled(terminal, { ...env, NO_COLOR: "1" }, [], "darwin"),
    ).toBe(false);
    expect(colorEnabled(terminal, { TERM: "dumb" }, [], "darwin")).toBe(false);
  });

  it("is turned on by FORCE_COLOR, and NO_COLOR wins over it", () => {
    expect(colorEnabled(pipe, { FORCE_COLOR: "1" }, [], "darwin")).toBe(true);
    expect(
      colorEnabled(pipe, { FORCE_COLOR: "1", NO_COLOR: "1" }, [], "darwin"),
    ).toBe(false);
  });
});

describe("colour per stream", () => {
  async function overviewAndError(
    terminal: { stdout?: boolean; stderr?: boolean },
    env: Record<string, string | undefined> = {},
  ): Promise<{ overview: string; error: string }> {
    sandbox = await treeSandbox({ tasks: { one: {}, two: {} } });
    return asTerminal(terminal, async () => {
      const options = { env: { ...PLAIN_TERMINAL_ENV, ...env } };
      const listed = await sandbox.runWith(options, "list");
      expect(listed.code).toBe(ExitCode.Success);
      const missing = await sandbox.runWith(options, "show", "nope");
      expect(missing.code).toBe(ExitCode.NotFound);
      return { overview: listed.stdout, error: missing.stderr };
    });
  }

  it("colours both streams when both are terminals", async () => {
    const { overview, error } = await overviewAndError({
      stdout: true,
      stderr: true,
    });
    expect(coloured(overview)).toBe(true);
    expect(coloured(error)).toBe(true);
  });

  it("leaves an error plain when stderr is redirected and stdout is a terminal", async () => {
    const { overview, error } = await overviewAndError({ stdout: true });
    expect(coloured(overview)).toBe(true);
    expect(coloured(error)).toBe(false);
    expect(error).toContain("✗ No task matches");
  });

  it("leaves the output plain when stdout is a pipe and stderr is a terminal", async () => {
    const { overview, error } = await overviewAndError({ stderr: true });
    expect(coloured(overview)).toBe(false);
    expect(coloured(error)).toBe(true);
  });

  it("writes no codes into a pipe", async () => {
    const { overview, error } = await overviewAndError({});
    expect(coloured(overview)).toBe(false);
    expect(coloured(error)).toBe(false);
  });

  it("writes no codes under NO_COLOR or TERM=dumb, terminal or not", async () => {
    for (const env of [{ NO_COLOR: "1" }, { TERM: "dumb" }]) {
      const { overview, error } = await overviewAndError(
        { stdout: true, stderr: true },
        env,
      );
      expect(coloured(overview), JSON.stringify(env)).toBe(false);
      expect(coloured(error), JSON.stringify(env)).toBe(false);
      await sandbox.cleanup();
    }
  });

  it("colours a pipe under FORCE_COLOR", async () => {
    const { overview, error } = await overviewAndError(
      {},
      { FORCE_COLOR: "1" },
    );
    expect(coloured(overview)).toBe(true);
    expect(coloured(error)).toBe(true);
  });

  it("writes no codes under --json, on either stream", async () => {
    sandbox = await treeSandbox({ tasks: { one: {} } });
    await asTerminal({ stdout: true, stderr: true }, async () => {
      const options = { env: PLAIN_TERMINAL_ENV };
      const listed = await sandbox.runWith(options, "list", "--json");
      const missing = await sandbox.runWith(options, "show", "nope", "--json");
      expect(coloured(listed.stdout)).toBe(false);
      expect(coloured(missing.stderr)).toBe(false);
    });
  });

  it("colours a warning by stderr, not by stdout", async () => {
    sandbox = await treeSandbox({
      actors: { alice: null },
      tasks: { one: {} },
    });
    const warned = await asTerminal({ stdout: true }, () =>
      sandbox.runWith({ env: PLAIN_TERMINAL_ENV }, "list"),
    );
    expect(warned.stderr).toContain("! actor tester is not listed");
    expect(coloured(warned.stderr)).toBe(false);
    expect(coloured(warned.stdout)).toBe(true);
  });
});

/* ------------------------------------------------------------------------ */
/* What carries the emphasis                                                */
/* ------------------------------------------------------------------------ */

const BOLD = `${ESC}[1m`;
const DIM = `${ESC}[2m`;

describe("the log of one task", () => {
  const LOG = [
    "## 2026-01-01T00:00:00Z alice",
    "new: TODO",
    "",
    "## 2026-01-02T00:00:00Z agent s:s1",
    "handoff alice: IN_PROGRESS → PAUSED",
    "The table is in design.md.",
    "",
  ].join("\n");

  async function shown(...argv: string[]): Promise<string[]> {
    sandbox = await treeSandbox({
      tasks: { "ops/refund-round": { log: LOG }, "ops/other": { log: LOG } },
    });
    const result = await asTerminal({ stdout: 100 }, () =>
      sandbox.runWith({ env: PLAIN_TERMINAL_ENV }, ...argv),
    );
    expect(result.code).toBe(ExitCode.Success);
    return result.stdout.trimEnd().split("\n");
  }

  it("names the task once, dimmed, and gives the emphasis to what happened", async () => {
    const lines = await shown("log", "ops/refund-round");
    // The id once, above the entries, receding.
    expect(lines[0]).toBe(`${DIM}ops/refund-round${ESC}[22m`);
    expect(
      lines.filter((line) => line.includes("ops/refund-round")),
    ).toHaveLength(1);
    // Each heading is when and who, dimmed, with no id beside it.
    expect(lines[2]).toBe(`${DIM}2026-01-01T00:00:00Z alice${ESC}[22m`);
    expect(lines[5]).toBe(`${DIM}2026-01-02T00:00:00Z agent${ESC}[22m`);
    // The first line of an entry is the bright one; the rest is plain.
    expect(lines[3]).toBe(`  ${BOLD}new: TODO${ESC}[22m`);
    expect(lines[6]).toBe(
      `  ${BOLD}handoff alice: IN_PROGRESS → PAUSED${ESC}[22m`,
    );
    expect(lines[7]).toBe("  The table is in design.md.");
  });

  it("keeps the id on every entry of a listing across tasks", async () => {
    const lines = await shown("log", "--since", "2025-01-01");
    const headings = lines.filter((line) => line.startsWith(DIM));
    expect(headings).toHaveLength(4);
    for (const heading of headings) {
      expect(heading).toMatch(
        new RegExp(`  \\x1b\\[1mops/(refund-round|other)\\x1b\\[22m$`),
      );
    }
  });
});

/* ------------------------------------------------------------------------ */
/* The colour of a situation                                                */
/* ------------------------------------------------------------------------ */

describe("the colour of a situation", () => {
  const OFF = `${ESC}[39m`;
  const END = `${ESC}[22m`;
  /** Text in a colour, as it is written to a terminal. */
  const paint = (code: number, text: string) => `${ESC}[${code}m${text}${OFF}`;
  const CYAN = 36;
  const YELLOW = 33;
  const GREEN = 32;
  const RED = 31;
  const BRIGHT_RED = 91;

  /** Every situation an overview prints, some of them on alice. */
  async function everySituation(): Promise<void> {
    sandbox = await treeSandbox({
      tasks: {
        "ops/free": {},
        "ops/hers": { assignee: "alice" },
        "ops/paused-hers": { status: "PAUSED", state: true, assignee: "alice" },
        "ops/agents": { assignee: "agent" },
        "ops/live": {
          status: "IN_PROGRESS",
          claimed_by: "agent",
          claimed_session: "s1",
        },
        "ops/orphan": {
          status: "IN_PROGRESS",
          claimed_by: "agent",
          claimed_session: "s0",
          priority: "urgent",
        },
        "ops/unknown": {
          status: "IN_PROGRESS",
          claimed_by: "bob",
          claimed_session: "s9",
          priority: "low",
        },
        "ops/stuck": {
          depends_on: ["ops/free", "ops/finished"],
          priority: "high",
        },
        "ops/later": { status: "BACKLOG" },
        "ops/begun": { status: "BACKLOG", state: true },
        "ops/finished": { status: "DONE" },
        "ops/dropped": { status: "CANCELLED" },
        epic: {},
        "epic/part": { status: "DONE" },
      },
    });
    await sandbox.write(".tasks/.locks/sessions/s1", "");
    await sandbox.write(".tasks/.locks/sessions/s0", "ended\n");
  }

  /** A command's output in a terminal wide enough to cut nothing. */
  async function inTerminal(...argv: string[]): Promise<string> {
    const result = await asTerminal({ stdout: 200 }, () =>
      sandbox.runWith({ env: PLAIN_TERMINAL_ENV }, ...argv),
    );
    expect(result.code, argv.join(" ")).toBe(ExitCode.Success);
    return result.stdout;
  }

  /** A command's output through a pipe, where nothing forces colour. */
  async function throughPipe(...argv: string[]): Promise<string> {
    const result = await sandbox.runWith({ env: PLAIN_TERMINAL_ENV }, ...argv);
    expect(result.code, argv.join(" ")).toBe(ExitCode.Success);
    return result.stdout;
  }

  /** The row of `id`, codes and all. */
  function row(output: string, id: string): string {
    const found = output
      .split("\n")
      .find((line) => line.replace(/^\s+/, "").startsWith(`${id} `));
    expect(found, id).toBeDefined();
    return found!;
  }

  it("makes the rows that wait on the caller bold, whoever the caller is", async () => {
    await everySituation();
    const hers = await inTerminal("list", "--as", "alice");
    // Her rows: the words in bold, in the colour of the text.
    expect(row(hers, "ops/hers")).toContain(` ${BOLD}assigned alice${END} `);
    expect(row(hers, "ops/paused-hers")).toContain(
      ` ${BOLD}waiting for alice${END} `,
    );
    // What waits on someone else is plain: no weight and no colour.
    expect(row(hers, "ops/agents")).toMatch(/^ops\/agents +assigned agent /);

    // For another caller the same rows carry no emphasis.
    const others = await inTerminal("list", "--as", "bob");
    expect(row(others, "ops/hers")).toMatch(/^ops\/hers +assigned alice /);
    expect(row(others, "ops/paused-hers")).toMatch(
      /^ops\/paused-hers +waiting for alice /,
    );
    // For the agent its own row is the emphasised one.
    const agents = await inTerminal("list", "--as", "agent");
    expect(row(agents, "ops/agents")).toContain(
      ` ${BOLD}assigned agent${END} `,
    );
    // The same in every overview.
    for (const argv of [["tree"], ["ready"], ["mine"]]) {
      const out = await inTerminal(...argv, "--as", "alice");
      expect(out, argv[0]).toContain(`${BOLD}assigned alice${END}`);
    }
  });

  it("colours the words by what the row asks of its reader", async () => {
    await everySituation();
    const out = await inTerminal("tree", "--resolved", "--as", "alice");
    // `closable` is coloured as `ready` is: the next thing someone can do.
    expect(row(out, "free")).toContain(paint(CYAN, "ready"));
    expect(row(out, "epic")).toContain(paint(CYAN, "closable"));
    expect(row(out, "live")).toContain(paint(YELLOW, "working by agent"));
    expect(row(out, "finished")).toContain(paint(GREEN, "done"));
    // Bright red: red itself is too dim to read on a dark background.
    expect(row(out, "stuck")).toContain(paint(BRIGHT_RED, "blocked by free"));
    expect(out).not.toContain(`${ESC}[${RED}m`);
    // What is off the plan or given up recedes.
    for (const [id, word] of [
      ["later", "backlog"],
      ["begun", "parked"],
      ["dropped", "cancelled"],
    ] as const) {
      expect(row(out, id), id).toContain(`${DIM}${word}${END}`);
    }
    // What is someone else's to move is plain.
    expect(row(out, "agents")).toMatch(/^ +agents +assigned agent /);
  });

  it("marks a label that reports trouble, and makes urgent and high bold", async () => {
    await everySituation();
    const out = await inTerminal("list", "--as", "alice");
    expect(row(out, "ops/orphan")).toMatch(
      new RegExp(`\\x1b\\[33m!\\x1b\\[39m orphaned( \\S+)? `),
    );
    expect(row(out, "ops/unknown")).toContain(
      `${paint(YELLOW, "!")} liveness unknown`,
    );
    // A live claim is no trouble.
    expect(row(out, "ops/live")).toMatch(/ live /);
    expect(row(out, "ops/live")).not.toContain(paint(YELLOW, "!"));

    expect(row(out, "ops/orphan")).toContain(`${BOLD}urgent${END}`);
    expect(row(out, "ops/stuck")).toContain(`${BOLD}high${END}`);
    expect(row(out, "ops/unknown")).toMatch(/ low /);
    expect(row(out, "ops/unknown")).not.toContain(`${BOLD}low`);
  });

  it("answers dep list in coloured words, and flags an actor the roster lacks", async () => {
    await everySituation();
    await sandbox.write(".tasks/config.yml", "version: 2\nactors:\n  alice:\n");
    const refs = await inTerminal("dep", "list", "ops/stuck", "--as", "alice");
    expect(row(refs, "ops/free")).toContain(paint(BRIGHT_RED, "no"));
    expect(row(refs, "ops/finished")).toContain(paint(GREEN, "yes"));
    const actors = await inTerminal("actors", "--as", "alice");
    expect(actors).toContain(
      `${paint(YELLOW, "!")} not listed in this tree's config.yml`,
    );
  });

  it("prints the same text without colour", async () => {
    await everySituation();
    for (const argv of [
      ["tree", "--resolved"],
      ["list"],
      ["ready"],
      ["mine"],
      ["show", "ops/paused-hers"],
      ["dep", "list", "ops/stuck"],
    ]) {
      const inColour = await inTerminal(...argv, "--as", "alice");
      const piped = await throughPipe(...argv, "--as", "alice");
      expect(piped, argv.join(" ")).not.toContain(ESC);
      expect(
        inColour.replace(new RegExp(`\\x1b\\[[0-9;]*m`, "g"), ""),
        argv.join(" "),
      ).toBe(piped);
    }
    const piped = await throughPipe("list", "--as", "alice");
    // The words stand alone under the heading: nothing before a situation.
    expect(piped).toMatch(/^ops\/free +ready /m);
    expect(piped).toMatch(/^ops\/later +backlog /m);
    // The `!` of a label in trouble is text, so a pipe carries it too.
    expect(piped).toMatch(/^ops\/orphan .* ! orphaned/m);
  });
});
