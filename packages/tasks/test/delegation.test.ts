import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import type { HooksInstallJson } from "../src/commands/hooks.js";
import { readDelegation, ruleCovers } from "../src/core/delegation.js";
import { ExitCode } from "../src/errors.js";
import type { CliResult, Sandbox } from "./helpers.js";
import { treeSandbox } from "./helpers.js";

let sandbox: Sandbox | undefined;

afterEach(async () => {
  await sandbox?.cleanup();
  sandbox = undefined;
});

/** How the agent's commands as maria begin, with the hooks and without them. */
const BARE = "tasks --as maria ";
const PREFIXED = "TASKS_ACTOR=agent tasks --as maria ";

const RULES = [
  "Bash(tasks --as maria *)",
  "Bash(TASKS_ACTOR=agent tasks --as maria *)",
];

/** Colour depends on the terminal the suite runs in; the words do not. */
function plain(text: string): string {
  return stripVTControlCharacters(text);
}

/**
 * A global git config in the sandbox that names `actor` and lists
 * `delegates`, and a Claude Code configuration directory beside it: the
 * environment a call needs to see them instead of the suite's empty ones.
 */
async function delegating(
  s: Sandbox,
  delegates: string[] = ["agent"],
  actor: string | null = "maria",
): Promise<Record<string, string>> {
  const lines = ["[tasks]"];
  if (actor !== null) lines.push(`\tactor = ${actor}`);
  // The grant is the key that carries the person's name; without a person
  // it is maria's key, and names nobody's delegates.
  lines.push(`[tasks "${actor ?? "maria"}"]`);
  for (const name of delegates) lines.push(`\tdelegate = ${name}`);
  const gitconfig = path.join(s.root, "gitconfig");
  await fs.writeFile(gitconfig, `${lines.join("\n")}\n`);
  return {
    GIT_CONFIG_GLOBAL: gitconfig,
    CLAUDE_CONFIG_DIR: path.join(s.root, "claude"),
  };
}

/** The person's own Claude Code settings, holding `allow`. */
function userSettingsPath(s: Sandbox): string {
  return path.join(s.root, "claude", "settings.json");
}

async function userSettings(s: Sandbox, allow: string[]): Promise<string> {
  const text = `${JSON.stringify({ permissions: { allow } }, null, 2)}\n`;
  await fs.mkdir(path.dirname(userSettingsPath(s)), { recursive: true });
  await fs.writeFile(userSettingsPath(s), text);
  return text;
}

function install(
  s: Sandbox,
  env: Record<string, string>,
  ...args: string[]
): Promise<CliResult> {
  return s.runWith({ env }, "hooks", "install", ...args);
}

/** Run git in the sandbox's project, with the sandbox's configuration. */
async function git(
  s: Sandbox,
  env: Record<string, string>,
  ...args: string[]
): Promise<void> {
  await promisify(execFile)("git", args, {
    cwd: s.dir,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", ...env },
  });
}

function delegationOf(result: CliResult): HooksInstallJson["delegation"] {
  expect(result.code, result.stderr).toBe(ExitCode.Success);
  return result.json<HooksInstallJson>().delegation;
}

/** What `hooks install` adds for the rules `missing`. */
function advice(s: Sandbox, missing: string[]): string {
  return [
    `• maria delegates to agent (git config tasks.maria.delegate). For Claude Code to run agent's commands as maria without a prompt or auto mode's judgment, add to permissions.allow in ${userSettingsPath(s)} yourself:`,
    missing.map((rule) => `    ${JSON.stringify(rule)}`).join(",\n"),
  ].join("\n");
}

describe("which allow rule lets the delegated commands through", () => {
  it("is a Bash rule ending in its one wildcard that reaches past the command word", () => {
    for (const rule of [
      "Bash(tasks --as maria *)",
      "Bash(tasks --as maria:*)",
      "Bash(tasks --as maria*)",
      "Bash(tasks *)",
      "Bash(tasks:*)",
    ]) {
      expect(ruleCovers(rule, BARE), rule).toBe(true);
    }
    for (const rule of [
      "Bash(TASKS_ACTOR=agent tasks --as maria *)",
      "Bash(TASKS_ACTOR=agent tasks --as maria:*)",
      "Bash(TASKS_ACTOR=agent tasks:*)",
    ]) {
      expect(ruleCovers(rule, PREFIXED), rule).toBe(true);
    }
  });

  it("is never a rule auto mode sets aside, one for a single subcommand, or one for someone else", () => {
    for (const rule of [
      "Bash",
      "Bash(*)",
      "Bash(task*)",
      "Bash(tasks --as * *)",
      "Bash(tasks --as maria state *)",
      "Bash(tasks --as maria state demo)",
      "Bash(tasks --as mario *)",
      "Read(tasks *)",
    ]) {
      expect(ruleCovers(rule, BARE), rule).toBe(false);
    }
    // An allow rule does not match past an assignment it does not name.
    expect(ruleCovers("Bash(tasks --as maria *)", PREFIXED)).toBe(false);
    expect(ruleCovers("Bash(TASKS_ACTOR=agent *)", PREFIXED)).toBe(false);
    expect(ruleCovers("Bash(TASKS_ACTOR=agent tasks *)", BARE)).toBe(false);
    // The command word is found after the assignment, never inside its value.
    const named = "TASKS_ACTOR=tasks-bot tasks --as maria ";
    expect(ruleCovers("Bash(TASKS_ACTOR=tasks*)", named)).toBe(false);
    expect(ruleCovers("Bash(TASKS_ACTOR=tasks-bot *)", named)).toBe(false);
    expect(ruleCovers("Bash(TASKS_ACTOR=tasks-bot tasks:*)", named)).toBe(true);
    // `:*` is ` *`, a word boundary: a part of the name reaches no further.
    expect(ruleCovers("Bash(tasks --as mari:*)", BARE)).toBe(false);
    expect(ruleCovers("Bash(tasks --a:*)", BARE)).toBe(false);
    expect(
      ruleCovers("Bash(TASKS_ACTOR=agent tasks --as mari:*)", PREFIXED),
    ).toBe(false);
    // Without the colon and the blank, `*` is a plain prefix, as in Claude Code.
    expect(ruleCovers("Bash(tasks --as mari*)", BARE)).toBe(true);
  });
});

describe("hooks install and a standing delegation", () => {
  it("names the two allow rules a delegation to the hooks' actor needs, and writes neither", async () => {
    sandbox = await treeSandbox({});
    const env = await delegating(sandbox);

    const fresh = await install(sandbox, env);
    expect(fresh.code, fresh.stderr).toBe(ExitCode.Success);
    expect(plain(fresh.stdout)).toBe(
      "✓ Installed the SessionStart, PostToolUse, Stop and SessionEnd hooks in .claude/settings.json for actor agent\n" +
        `${advice(sandbox, RULES)}\n`,
    );

    // Said again on every run while the rules are missing, a run that
    // writes nothing included: the setup of Claude Code is where it belongs.
    const again = await install(sandbox, env);
    expect(plain(again.stdout)).toBe(
      "• Hooks already installed in .claude/settings.json. Use --force to refresh them.\n" +
        `${advice(sandbox, RULES)}\n`,
    );
    expect(delegationOf(await install(sandbox, env, "--json"))).toEqual({
      person: "maria",
      delegate: "agent",
      settings: userSettingsPath(sandbox),
      allow: RULES,
      missing: RULES,
    });

    // The person adds them; the command never does.
    expect(
      await fs.stat(path.join(sandbox.root, "claude")).catch(() => null),
    ).toBeNull();
  });

  it("says no more once the person's settings allow them, in either spelling or by a wider tasks rule", async () => {
    sandbox = await treeSandbox({});
    const env = await delegating(sandbox);
    const text = await userSettings(sandbox, [
      "Bash(tasks:*)",
      "Bash(TASKS_ACTOR=agent tasks --as maria:*)",
    ]);

    const human = await install(sandbox, env);
    expect(plain(human.stdout)).toBe(
      "✓ Installed the SessionStart, PostToolUse, Stop and SessionEnd hooks in .claude/settings.json for actor agent\n",
    );
    expect(delegationOf(await install(sandbox, env, "--json"))).toEqual({
      person: "maria",
      delegate: "agent",
      settings: userSettingsPath(sandbox),
      allow: RULES,
      missing: [],
    });
    expect(await fs.readFile(userSettingsPath(sandbox), "utf8")).toBe(text);
  });

  it("names only what the person's own settings lack, and reads no other file", async () => {
    sandbox = await treeSandbox({});
    const env = await delegating(sandbox);
    // Bash(*) does not count: auto mode sets it aside.
    await userSettings(sandbox, ["Bash(*)", "Bash(tasks --as maria *)"]);

    const human = await install(sandbox, env);
    expect(plain(human.stdout)).toContain(`${advice(sandbox, [RULES[1]!])}\n`);
    expect(
      delegationOf(await install(sandbox, env, "--json"))?.missing,
    ).toEqual([RULES[1]]);

    // A repository's local settings are not counted: which of them Claude
    // Code reads is its own to say.
    await sandbox.write(
      ".claude/settings.local.json",
      JSON.stringify({ permissions: { allow: [RULES[1]] } }),
    );
    expect(
      delegationOf(await install(sandbox, env, "--json"))?.missing,
    ).toEqual([RULES[1]]);
    await userSettings(sandbox, ["Bash(tasks --as maria *)", RULES[1]!]);
    expect(
      delegationOf(await install(sandbox, env, "--json"))?.missing,
    ).toEqual([]);
    expect(plain((await install(sandbox, env)).stdout)).toBe(
      "• Hooks already installed in .claude/settings.json. Use --force to refresh them.\n",
    );
  });

  it("reads delegates added with --add, and the hooks' own actor", async () => {
    sandbox = await treeSandbox({});
    const env = await delegating(sandbox, ["codex", "agent"]);
    expect(
      delegationOf(await install(sandbox, env, "--json"))?.missing,
    ).toEqual(RULES);

    const other = await treeSandbox({});
    try {
      const forCodex = delegationOf(
        await other.runWith(
          { env: await delegating(other, ["codex"]) },
          "hooks",
          "install",
          "--actor",
          "codex",
          "--json",
        ),
      );
      expect(forCodex?.allow).toEqual([
        "Bash(tasks --as maria *)",
        "Bash(TASKS_ACTOR=codex tasks --as maria *)",
      ]);
    } finally {
      await other.cleanup();
    }
  });

  it("says nothing of a delegation to someone else, of one without a person, or of an unreadable settings file's rules", async () => {
    sandbox = await treeSandbox({});
    const toCodex = await delegating(sandbox, ["codex"]);
    const result = await install(sandbox, toCodex, "--json");
    expect(result.code).toBe(ExitCode.Success);
    expect(result.json<HooksInstallJson>()).not.toHaveProperty("delegation");
    expect(plain((await install(sandbox, toCodex)).stdout)).toBe(
      "• Hooks already installed in .claude/settings.json. Use --force to refresh them.\n",
    );

    const nobody = await delegating(sandbox, ["agent"], null);
    expect(
      (await install(sandbox, nobody, "--json")).json<HooksInstallJson>(),
    ).not.toHaveProperty("delegation");

    // A settings file that is not JSON holds no rule the command can see.
    const env = await delegating(sandbox);
    await fs.mkdir(path.dirname(userSettingsPath(sandbox)), {
      recursive: true,
    });
    await fs.writeFile(userSettingsPath(sandbox), "{ not json");
    expect(
      delegationOf(await install(sandbox, env, "--json"))?.missing,
    ).toEqual(RULES);
  });

  it("reads a value that holds a line break as one name, which is no actor, never as two delegates", async () => {
    sandbox = await treeSandbox({});
    // Git reads the quoted escape as one value: "agent", a line break, "codex".
    const env = await delegating(sandbox, ['"agent\\ncodex"']);
    const result = await install(sandbox, env, "--json");
    expect(result.code).toBe(ExitCode.Success);
    expect(result.json<HooksInstallJson>()).not.toHaveProperty("delegation");
  });

  it("binds a grant to the person whose name its key carries", async () => {
    sandbox = await treeSandbox({});
    const env = await delegating(sandbox); // global: maria, and maria's key lists agent
    await git(sandbox, env, "init", "-q");

    // The repository names another person, who granted nothing: maria's
    // grant does not pass to them.
    await git(sandbox, env, "config", "tasks.actor", "reviewer");
    const other = await install(sandbox, env, "--json");
    expect(other.code).toBe(ExitCode.Success);
    expect(other.json<HooksInstallJson>()).not.toHaveProperty("delegation");

    // Their own key makes the grant theirs.
    await git(sandbox, env, "config", "tasks.reviewer.delegate", "agent");
    expect(delegationOf(await install(sandbox, env, "--json"))).toMatchObject({
      person: "reviewer",
      allow: [
        "Bash(tasks --as reviewer *)",
        "Bash(TASKS_ACTOR=agent tasks --as reviewer *)",
      ],
    });

    // A repository may add a delegate for the same person, beside the
    // global ones, in the order git reads them.
    await git(sandbox, env, "config", "--unset", "tasks.actor");
    await git(sandbox, env, "config", "tasks.maria.delegate", "codex");
    expect(
      await readDelegation(sandbox.dir, {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        ...env,
      }),
    ).toEqual({ person: "maria", delegates: ["agent", "codex"] });
  });
  it("advises for the actor the installed SessionStart hook gives a session, whatever the run asked for", async () => {
    sandbox = await treeSandbox({});
    const env = await delegating(sandbox); // maria's key lists agent
    await install(sandbox, env);
    // A run for codex that keeps agent's hooks advises for agent, who runs.
    expect(
      delegationOf(await install(sandbox, env, "--actor", "codex", "--json")),
    ).toMatchObject({ delegate: "agent", allow: RULES, missing: RULES });

    // Hooks for codex, to whom maria granted nothing: no advice, whatever
    // the run asks for.
    const forCodex = await treeSandbox({});
    try {
      const codexEnv = await delegating(forCodex);
      await forCodex.runWith(
        { env: codexEnv },
        "hooks",
        "install",
        "--actor",
        "codex",
      );
      const asked = await forCodex.runWith(
        { env: codexEnv },
        "hooks",
        "install",
        "--actor",
        "agent",
        "--json",
      );
      expect(asked.code).toBe(ExitCode.Success);
      expect(asked.json<HooksInstallJson>()).not.toHaveProperty("delegation");
    } finally {
      await forCodex.cleanup();
    }

    // A SessionStart hook that names no literal actor: whom a session acts
    // as cannot be said, so no advice.
    const unnamed = await treeSandbox({});
    try {
      const unnamedEnv = await delegating(unnamed);
      await unnamed.write(
        ".claude/settings.json",
        JSON.stringify({
          hooks: {
            SessionStart: [
              {
                hooks: [
                  {
                    type: "command",
                    command:
                      'TASKS_ACTOR="$WHO" tasks hooks run SessionStart; exit 0',
                  },
                ],
              },
            ],
          },
        }),
      );
      const result = await unnamed.runWith(
        { env: unnamedEnv },
        "hooks",
        "install",
        "--actor",
        "agent",
        "--json",
      );
      expect(result.code, result.stderr).toBe(ExitCode.Success);
      expect(result.json<HooksInstallJson>()).not.toHaveProperty("delegation");
    } finally {
      await unnamed.cleanup();
    }
  });
});
