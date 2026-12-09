import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import { setupNotices } from "../src/core/notices.js";
import {
  SKILL_VERSION_FILENAME,
  installSkill,
  installedSkill,
} from "../src/core/skill.js";
import type { CollectionJson, NoticeJson } from "../src/core/types.js";
import { ACTOR_ENV } from "../src/core/types.js";
import { VERSION, compareVersions } from "../src/version.js";
import type { Sandbox } from "./helpers.js";
import { PLAIN_TERMINAL_ENV, treeSandbox } from "./helpers.js";

/**
 * Notices: what a project's setup of the CLI needs from a person, said by
 * the CLI itself where work starts. Hooks an older version wrote, a skill an
 * older version installed, a skill a newer one installed. Nothing here asks
 * a network anything: what is newer shows through the repository.
 */

let sandbox: Sandbox | undefined;

afterEach(async () => {
  await sandbox?.cleanup();
  sandbox = undefined;
});

const SETTINGS = ".claude/settings.json";
const SKILL_DIR = ".claude/skills/tasks";
const STAMP = `${SKILL_DIR}/${SKILL_VERSION_FILENAME}`;

/** The SessionStart hook as 1.0.0 wrote it: its whole logic in the line. */
const OLD_START =
  'sid=$(jq -r .session_id); [ -n "$CLAUDE_ENV_FILE" ] && printf \'export TASKS_SESSION=%s\\nexport TASKS_ACTOR=agent\\n\' "$sid" >> "$CLAUDE_ENV_FILE"; mine=$(TASKS_ACTOR=agent tasks mine --json --session "$sid" 2>/dev/null) && printf \'Your tasks (tasks mine --json).\\n%s\\n\' "$mine"; exit 0';

function oldHooks(box: Sandbox): Promise<void> {
  return box.write(
    SETTINGS,
    JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: OLD_START }] }],
        PostToolUse: [
          {
            hooks: [
              {
                type: "command",
                command:
                  'TASKS_ACTOR=agent tasks heartbeat --session "$(jq -r .session_id)" >/dev/null 2>&1; exit 0',
              },
            ],
          },
        ],
      },
    }),
  );
}

function agent(box: Sandbox, ...argv: string[]) {
  return box.runWith(
    { env: { ...PLAIN_TERMINAL_ENV, [ACTOR_ENV]: "agent" } },
    ...argv,
  );
}

async function noticesOf(box: Sandbox): Promise<NoticeJson[] | undefined> {
  const result = await agent(box, "mine", "--json");
  expect(result.code, result.stderr).toBe(0);
  return result.json<CollectionJson>().notices;
}

describe("compareVersions", () => {
  it("orders versions by their three numbers, and knows what it cannot read", () => {
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("1.0.9", "1.1.0")).toBe(-1);
    expect(compareVersions("1.10.0", "1.9.3")).toBe(1);
    expect(compareVersions("2.0.0", "1.99.99")).toBe(1);
    expect(compareVersions(" 1.2.3\n", "1.2.3-beta.1")).toBe(0);
    expect(compareVersions("latest", "1.0.0")).toBeNull();
    expect(compareVersions("1.0", "1.0.0")).toBeNull();
    // A whole version or none: nothing may follow but a pre-release or build.
    expect(compareVersions("2.0.0oops", "1.0.0")).toBeNull();
    expect(compareVersions("2.0.0 1", "1.0.0")).toBeNull();
    expect(compareVersions("2.0.0+build.7", "2.0.0")).toBe(0);
  });

  it("reads a version by the whole grammar of semantic versioning", () => {
    // Pre-releases and builds as the grammar has them.
    for (const valid of [
      "2.0.0-rc.1",
      "2.0.0-0",
      "2.0.0-alpha-1.x-y",
      "2.0.0-0a.01b",
      "2.0.0+build.7",
      "2.0.0+001",
      "2.0.0-rc.1+build.7",
      "2.0.0-rc+-",
    ]) {
      expect(compareVersions(valid, "1.0.0"), valid).toBe(1);
    }
    // Empty identifiers, characters outside the grammar, leading zeroes.
    for (const invalid of [
      "2.0.0-..",
      "2.0.0+++",
      "2.0.0-",
      "2.0.0+",
      "2.0.0-rc..1",
      "2.0.0-rc.",
      "2.0.0+b..7",
      "2.0.0-rc+b+c",
      "2.0.0-rc_1",
      "2.0.0-01",
      "02.0.0",
      "2.00.0",
      "2.0.01",
    ]) {
      expect(compareVersions(invalid, "1.0.0"), invalid).toBeNull();
    }
  });
});

describe("hooks an older version wrote", () => {
  it("are named by mine, in the document and after the table, until they are replaced", async () => {
    sandbox = await treeSandbox({ actors: { agent: null } });
    // Nothing installed: no key at all, so the document keeps its shape.
    expect(await noticesOf(sandbox)).toBeUndefined();

    await oldHooks(sandbox);
    const notices = await noticesOf(sandbox);
    expect(notices).toEqual([
      {
        kind: "hooks-outdated",
        message:
          "The tasks hooks in .claude/settings.json (SessionStart, PostToolUse) were written by an older tasks. A person runs `tasks hooks install --force` once to replace them, keeping their actor; the hooks this version writes need no refreshing after an upgrade.",
        command: "tasks hooks install --force",
      },
    ]);
    // It rides on the collection, beside the rows `--fields` trims.
    const trimmed = await agent(
      sandbox,
      "mine",
      "--json",
      "--fields",
      "id,yours",
    );
    expect(trimmed.json<CollectionJson>().notices).toEqual(notices);

    // For a person: after the table, on the stream of warnings.
    const human = await agent(sandbox, "mine");
    expect(human.code).toBe(0);
    expect(human.stdout).not.toContain("written by an older tasks");
    expect(human.stderr.trim()).toBe(`! ${notices![0]!.message}`);

    // Said once it is done: the command it names ends it.
    const replaced = await agent(
      sandbox,
      "hooks",
      "install",
      "--force",
      "--json",
    );
    expect(replaced.code, replaced.stderr).toBe(0);
    expect(await noticesOf(sandbox)).toBeUndefined();
    expect((await agent(sandbox, "mine")).stderr).toBe("");
  });

  it("are named on the screen of the bare command and by validate, and by no other listing", async () => {
    sandbox = await treeSandbox({
      actors: { agent: null },
      tasks: { free: {} },
    });
    await oldHooks(sandbox);
    const bare = await agent(sandbox);
    expect(bare.code).toBe(0);
    expect(bare.stdout.trimEnd().split("\n").at(-1)).toMatch(
      /^! The tasks hooks in \.claude\/settings\.json \(SessionStart, PostToolUse\) were written by an older tasks\./,
    );

    const validated = await agent(sandbox, "validate", "--json");
    // A warning: it stops nothing, and the tree is as valid as it was.
    expect(validated.code).toBe(0);
    expect(
      validated.json<{
        ok: boolean;
        findings: Array<{ kind: string; severity: string; task: null }>;
      }>(),
    ).toMatchObject({
      ok: true,
      findings: [{ kind: "hooks-outdated", severity: "warning", task: null }],
    });

    for (const argv of [["ready"], ["list"], ["tree"], ["show", "free"]]) {
      const result = await agent(sandbox, ...argv, "--json");
      expect("notices" in result.json<object>(), argv.join(" ")).toBe(false);
      const human = await agent(sandbox, ...argv);
      expect(human.stderr, argv.join(" ")).toBe("");
    }
  });

  it("reach the agent through the session start too, in the document it prints", async () => {
    sandbox = await treeSandbox({ actors: { agent: null } });
    await oldHooks(sandbox);
    vi.spyOn(process, "stdin", "get").mockReturnValue(
      Readable.from([
        Buffer.from('{"session_id":"s1"}'),
      ]) as unknown as typeof process.stdin,
    );
    const start = await agent(sandbox, "hooks", "run", "SessionStart");
    expect(start.code).toBe(0);
    const lines = start.stdout.trimEnd().split("\n");
    const document = JSON.parse(
      lines.slice(1, lines.indexOf("}") + 1).join("\n"),
    ) as CollectionJson;
    expect(document.notices?.map((notice) => notice.kind)).toEqual([
      "hooks-outdated",
    ]);
  });
});

describe("the skill of another version", () => {
  /** A project with the skill installed, as this version installs it. */
  async function withSkill(): Promise<Sandbox> {
    const box = await treeSandbox({ actors: { agent: null } });
    await installSkill(box.dir);
    return box;
  }

  it("is installed with the version of the CLI that wrote it", async () => {
    sandbox = await withSkill();
    expect(await sandbox.read(STAMP)).toBe(`${VERSION}\n`);
    expect(await installedSkill(sandbox.dir)).toEqual({
      version: VERSION,
      current: true,
    });
    // The stamp is no part of the skill: what an agent reads is unchanged.
    expect(await sandbox.exists(`${SKILL_DIR}/SKILL.md`)).toBe(true);
    expect(await noticesOf(sandbox)).toBeUndefined();
    // No skill, nothing to say of one.
    await fs.rm(path.join(sandbox.dir, SKILL_DIR), { recursive: true });
    expect(await installedSkill(sandbox.dir)).toBeNull();
    expect(await noticesOf(sandbox)).toBeUndefined();
  });

  it("is asked to be refreshed when an older version installed another text", async () => {
    sandbox = await withSkill();
    await sandbox.write(STAMP, "0.9.0\n");
    // The same text, an older stamp: nothing to refresh.
    expect(await noticesOf(sandbox)).toBeUndefined();

    const entry = `${SKILL_DIR}/SKILL.md`;
    await sandbox.write(entry, `${await sandbox.read(entry)}\nold text\n`);
    expect(await noticesOf(sandbox)).toEqual([
      {
        kind: "skill-outdated",
        message: `The skill in .claude/skills/tasks was installed by tasks 0.9.0, and this tasks (${VERSION}) ships another. A person runs \`tasks skill install --force\` to refresh it.`,
        command: "tasks skill install --force",
      },
    ]);
    // An install from before the stamp existed reads as an older one.
    await fs.rm(path.join(sandbox.dir, STAMP));
    expect((await noticesOf(sandbox))![0]!.message).toContain(
      "was installed by an older tasks,",
    );
    // An edit of this version's own install is the project's, and is left.
    await sandbox.write(STAMP, `${VERSION}\n`);
    expect(await noticesOf(sandbox)).toBeUndefined();

    await sandbox.write(STAMP, "0.9.0\n");
    const refreshed = await agent(
      sandbox,
      "skill",
      "install",
      "--force",
      "--json",
    );
    expect(refreshed.code, refreshed.stderr).toBe(0);
    expect(await sandbox.read(STAMP)).toBe(`${VERSION}\n`);
    expect(await noticesOf(sandbox)).toBeUndefined();
  });

  it("says that the CLI is the older one when a newer version installed it", async () => {
    sandbox = await withSkill();
    await sandbox.write(STAMP, "99.0.0\n");
    expect(await noticesOf(sandbox)).toEqual([
      {
        kind: "cli-outdated",
        message: `The skill in .claude/skills/tasks was installed by tasks 99.0.0, which is newer than this tasks (${VERSION}): upgrade it, for example with \`npm install -g @speekl/tasks@latest\`.`,
        command: "npm install -g @speekl/tasks@latest",
      },
    ]);
    expect(await setupNotices(sandbox.dir)).toHaveLength(1);
  });

  it("is never replaced by an older one: skill install --force refuses, and says how to insist", async () => {
    sandbox = await withSkill();
    await sandbox.write(STAMP, "99.0.0\n");
    const entry = `${SKILL_DIR}/SKILL.md`;
    await sandbox.write(entry, "the newer skill\n");

    const refused = await agent(
      sandbox,
      "skill",
      "install",
      "--force",
      "--json",
    );
    expect(refused.code).toBe(4);
    expect(
      refused.json<{ error: { code: string; details: object } }>().error,
    ).toMatchObject({
      code: "CONFLICT",
      details: { kind: "newer-skill", installed: "99.0.0", version: VERSION },
    });
    expect(await sandbox.read(entry)).toBe("the newer skill\n");
    // Without --force an install that is there is left as it always was.
    const left = await agent(sandbox, "skill", "install", "--json");
    expect(left.code).toBe(0);
    expect(left.json<{ installed: boolean }>().installed).toBe(false);

    await fs.rm(path.join(sandbox.dir, STAMP));
    const insisted = await agent(
      sandbox,
      "skill",
      "install",
      "--force",
      "--json",
    );
    expect(insisted.code, insisted.stderr).toBe(0);
    expect(await sandbox.read(entry)).not.toBe("the newer skill\n");
  });

  it.each(["2.0.0oops", "2.0.0-..", "2.0.0+++"])(
    "reads a stamp that is not a whole version (%s) as no stamp",
    async (stamp) => {
      sandbox = await withSkill();
      await sandbox.write(STAMP, `${stamp}\n`);
      const entry = `${SKILL_DIR}/SKILL.md`;
      // Neither a newer CLI nor a refusal: an older install of unknown age.
      expect(await noticesOf(sandbox)).toBeUndefined();
      await sandbox.write(entry, "an edited skill\n");
      expect(await noticesOf(sandbox)).toEqual([
        {
          kind: "skill-outdated",
          message: `The skill in .claude/skills/tasks was installed by an older tasks, and this tasks (${VERSION}) ships another. A person runs \`tasks skill install --force\` to refresh it.`,
          command: "tasks skill install --force",
        },
      ]);
      const refreshed = await agent(
        sandbox,
        "skill",
        "install",
        "--force",
        "--json",
      );
      expect(refreshed.code, refreshed.stderr).toBe(0);
      expect(await sandbox.read(STAMP)).toBe(`${VERSION}\n`);
    },
  );

  it.each(["99.0.0-rc.1", "99.0.0+build.7", "99.0.0-rc.1+build.7"])(
    "reads a newer stamp with a pre-release or build (%s) as newer",
    async (stamp) => {
      sandbox = await withSkill();
      await sandbox.write(STAMP, `${stamp}\n`);
      const refused = await agent(
        sandbox,
        "skill",
        "install",
        "--force",
        "--json",
      );
      expect(refused.code).toBe(4);
      expect(
        refused.json<{ error: { details: object } }>().error.details,
      ).toMatchObject({ kind: "newer-skill", installed: stamp });
      expect(await noticesOf(sandbox)).toMatchObject([
        { kind: "cli-outdated" },
      ]);
    },
  );
});
