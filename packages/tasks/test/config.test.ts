import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Config } from "../src/core/config.js";
import {
  defaultConfig,
  detectTreeVersion,
  loadConfig,
  parseConfigText,
  projectPathOf,
  renderConfig,
} from "../src/core/config.js";
import type { TaskError } from "../src/errors.js";
import { isTaskError } from "../src/errors.js";
import type { Sandbox } from "./helpers.js";
import { makeSandbox } from "./helpers.js";

const FILE = "/repo/.tasks/config.yml";

function v2(source: string): Config {
  const detected = parseConfigText(source, FILE);
  if (detected.kind !== "v2")
    throw new Error(`expected v2, got ${detected.kind}`);
  return detected.config;
}

function usage(fn: () => unknown): TaskError {
  try {
    fn();
  } catch (err) {
    if (isTaskError(err)) {
      expect(err.exitCode).toBe(2);
      return err;
    }
    throw err;
  }
  throw new Error("expected a usage error");
}

async function usageAsync(promise: Promise<unknown>): Promise<TaskError> {
  try {
    await promise;
  } catch (err) {
    if (isTaskError(err)) {
      expect(err.exitCode).toBe(2);
      return err;
    }
    throw err;
  }
  throw new Error("expected a usage error");
}

describe("parsing a v2 config.yml", () => {
  it("fills every default from `version: 2` alone", () => {
    expect(v2("version: 2\n")).toEqual({
      version: 2,
      scope: null,
      sessionTimeoutMinutes: 30,
      archiveResolvedAfterDays: null,
      actors: {},
      owners: [],
      docs: {},
      events: null,
      customFields: [],
      projects: {},
    });
  });

  it("reads the actors with their descriptions, a bare name as none", () => {
    const config = v2(`version: 2
actors:
  alice: maintainer; approves plans and does releases
  bob:
  agent: ""
  carol.d@example.com: "  reviews: everything  "
`);
    expect(Object.entries(config.actors)).toEqual([
      [
        "alice",
        {
          type: "person",
          description: "maintainer; approves plans and does releases",
        },
      ],
      ["bob", { type: "person", description: null }],
      // The conventional name is an agent without saying so.
      ["agent", { type: "agent", description: null }],
      [
        "carol.d@example.com",
        { type: "person", description: "reviews: everything" },
      ],
    ]);
    expect(Object.hasOwn(config.actors, "constructor")).toBe(false);
  });

  it("reads an actor's type from the mapping form, and refuses what it does not know", () => {
    const config = v2(`version: 2
actors:
  codex: { type: agent, description: a second coding agent }
  bot:
    type: agent
  agent: { type: person, description: "a person who took the name" }
  dana: { description: "" }
`);
    expect(Object.entries(config.actors)).toEqual([
      ["codex", { type: "agent", description: "a second coding agent" }],
      ["bot", { type: "agent", description: null }],
      ["agent", { type: "person", description: "a person who took the name" }],
      ["dana", { type: "person", description: null }],
    ]);
    expect(
      usage(() => v2("version: 2\nactors:\n  codex: { type: robot }\n"))
        .message,
    ).toContain('actor "codex" has type "robot"; expected person or agent');
    expect(
      usage(() => v2("version: 2\nactors:\n  codex: { kind: agent }\n"))
        .message,
    ).toContain('actor "codex" has an unknown key "kind"');
    expect(
      usage(() =>
        v2("version: 2\nactors:\n  codex: { type: agent, description: 3 }\n"),
      ).message,
    ).toContain("must carry a one-line description or nothing");
  });

  it("judges each name by its own key, whatever else the file holds", () => {
    // None of these lets `007` through as `7`: two keys of another mapping
    // that read alike as text, a quoted key of the same spelling beside it,
    // a flow mapping, an explicit key, a tag on the key itself.
    const sources = [
      'docs:\n  010: one\n  "010": two\nactors:\n  007: someone\n',
      'actors:\n  "007": quoted\n  007: plain\n',
      'actors:\n  007: plain\n  "007": quoted\n',
      "actors: { alice: maintainer, 007: someone }\n",
      "actors:\n  ? 007\n  : someone\n",
      "actors:\n  alice: maintainer\n  !!int 007: someone\n",
      '"actors":\n  007: someone\n',
    ];
    for (const source of sources) {
      expect(
        usage(() => v2(`version: 2\n${source}`)).message,
        source,
      ).toContain(
        'actor "007" is read by YAML as a number, a boolean or null, not as a name; quote it ("007")',
      );
    }
    // A name YAML leaves in its spelling is the name that was typed.
    expect(
      Object.keys(
        v2(
          'version: 2\ndocs:\n  010: one\n  "010": two\nactors:\n  7: a\n  true: b\n  !!str 007: c\n  !!int 12: d\n',
        ).actors,
      ),
    ).toEqual(["7", "12", "true", "007"]);
  });

  it("refuses a name YAML would read as something else, and takes it quoted", () => {
    for (const raw of ["007", "True", "1.50", "1e3"]) {
      expect(
        usage(() => v2(`version: 2\nactors:\n  ${raw}: someone\n`)).message,
      ).toContain(`actor "${raw}" is read by YAML as`);
      // A tag of the file's own elsewhere does not hide how the name is written.
      expect(
        usage(() =>
          v2(
            `version: 2\nsession_timeout_minutes: !!int 30\nactors:\n  ${raw}: someone\n`,
          ),
        ).message,
      ).toContain(`actor "${raw}" is read by YAML as`);
    }
    const config = v2('version: 2\nactors:\n  "007": someone\n  "true":\n');
    expect(Object.entries(config.actors)).toEqual([
      ["007", { type: "person", description: "someone" }],
      ["true", { type: "person", description: null }],
    ]);
    expect(renderConfig(config)).toBe(
      'version: 2\nactors:\n  "007": someone\n  "true":\n',
    );
  });

  it("refuses actors that are not a mapping of actor to a line", () => {
    expect(
      usage(() => v2("version: 2\nactors:\n  - alice\n  - bob\n")).message,
    ).toContain("actors must be a mapping of actor to a one-line description");
    expect(
      usage(() => v2("version: 2\nactors:\n  two words: here\n")).message,
    ).toContain('actor "two words" must match');
    expect(
      usage(() => v2("version: 2\nactors:\n  alice: 42\n")).message,
    ).toContain('actor "alice" must carry a one-line description or nothing');
    expect(
      usage(() => v2("version: 2\nactors:\n  alice: |\n    one\n    two\n"))
        .message,
    ).toContain("got several lines");
    expect(usage(() => v2("version: 2\nactors: alice\n")).details).toEqual({
      file: FILE,
      key: "actors",
    });
  });

  it("reads every key", () => {
    const config = v2(`version: 2
scope: auth-rework/tokens
session_timeout_minutes: 45
docs:
  engineering: docs/engineering
custom_fields: [review_ticket, estimate_days]
projects:
  backend: ../backend
  cli: ../cli
`);
    expect(config.scope).toBe("auth-rework/tokens");
    expect(config.sessionTimeoutMinutes).toBe(45);
    expect(config.customFields).toEqual(["review_ticket", "estimate_days"]);
    expect(Object.entries(config.docs)).toEqual([
      ["engineering", "docs/engineering"],
    ]);
    expect(Object.entries(config.projects)).toEqual([
      ["backend", "../backend"],
      ["cli", "../cli"],
    ]);
  });

  it("reads the docs locations: a directory or a file, inside or beside the repository", () => {
    const config = v2(`version: 2
docs:
  engineering: docs/engineering
  readme: README.md
  api: ../api-docs
`);
    expect(Object.entries(config.docs)).toEqual([
      ["engineering", "docs/engineering"],
      ["readme", "README.md"],
      ["api", "../api-docs"],
    ]);
    expect(Object.hasOwn(config.docs, "constructor")).toBe(false);
    expect(v2("version: 2\n").docs).toEqual({});
  });

  it("reads archive_resolved_after_days, absent by default, and writes it back", () => {
    expect(
      v2("version: 2\narchive_resolved_after_days: 45\n")
        .archiveResolvedAfterDays,
    ).toBe(45);
    expect(v2("version: 2\n").archiveResolvedAfterDays).toBeNull();
    expect(
      renderConfig({ ...defaultConfig(), archiveResolvedAfterDays: 45 }),
    ).toBe("version: 2\narchive_resolved_after_days: 45\n");
  });

  it("reads an optional key set to null as absent", () => {
    const config = v2(
      "version: 2\nscope:\nsession_timeout_minutes:\ndocs:\n  # engineering: docs\nprojects:\n  # backend: ../backend\n",
    );
    expect(config).toEqual(defaultConfig());
  });

  it("keeps the alias map free of inherited names", () => {
    const config = v2("version: 2\nprojects:\n  backend: ../backend\n");
    expect(projectPathOf(config, "backend")).toBe("../backend");
    expect(projectPathOf(config, "constructor")).toBeUndefined();
    expect(projectPathOf(config, "toString")).toBeUndefined();
  });

  it("does not coerce a date-shaped scope", () => {
    expect(v2("version: 2\nscope: 2026-10-01\n").scope).toBe("2026-10-01");
  });

  it("refuses an unknown key, naming the key and the file", () => {
    const err = usage(() =>
      parseConfigText("version: 2\nstatuses: [A, B]\n", FILE),
    );
    expect(err.message).toContain('unknown key "statuses"');
    expect(err.message).toContain(FILE);
    expect(err.details).toEqual({ file: FILE, key: "statuses" });
  });

  it("reads owners as people of the tree, and refuses anyone else", () => {
    const roster =
      "actors:\n  alice:\n  bob: reviews\n  agent:\n  codex: { type: agent }\n";
    expect(v2(`version: 2\n${roster}owners: [bob, alice]\n`).owners).toEqual([
      "bob",
      "alice",
    ]);
    // Without a roster any person's name will do; absent or empty names none.
    expect(v2("version: 2\nowners: [carol.d@example.com]\n").owners).toEqual([
      "carol.d@example.com",
    ]);
    expect(v2("version: 2\nowners:\n").owners).toEqual([]);
    expect(v2("version: 2\nowners: []\n").owners).toEqual([]);
    expect(v2(`version: 2\n${roster}`).owners).toEqual([]);

    for (const [source, message] of [
      ["version: 2\nowners: alice\n", "owners must be a list of actors"],
      ["version: 2\nowners: [007]\n", "is read by YAML as a number"],
      ["version: 2\nowners: [two words]\n", 'owner "two words" must match'],
      ["version: 2\nowners: [alice, alice]\n", 'lists "alice" twice'],
      // An owner is one of the tree's actors when it lists any.
      [
        `version: 2\n${roster}owners: [carol]\n`,
        'owner "carol" is not listed under actors: (alice, bob, agent, codex)',
      ],
      // Never an agent: by the conventional name, or by its declared type.
      ["version: 2\nowners: [agent]\n", 'owner "agent" is an agent'],
      [`version: 2\n${roster}owners: [agent]\n`, 'owner "agent" is an agent'],
      [`version: 2\n${roster}owners: [codex]\n`, 'owner "codex" is an agent'],
      // The name is the agent's whatever the roster says of it.
      [
        "version: 2\nactors:\n  agent: { type: person }\nowners: [agent]\n",
        "the name is the coding agent's by convention, whatever type the roster gives it",
      ],
    ] as const) {
      const err = usage(() => v2(source));
      expect(err.message, source).toContain(message);
      expect(err.details, source).toMatchObject({ file: FILE, key: "owners" });
    }
  });

  it("reads custom_fields as the project's own keys, and refuses what is not one", () => {
    expect(
      v2("version: 2\ncustom_fields: [review_ticket, estimate-days]\n")
        .customFields,
    ).toEqual(["review_ticket", "estimate-days"]);
    expect(v2("version: 2\ncustom_fields:\n").customFields).toEqual([]);
    for (const [source, words] of [
      ["version: 2\ncustom_fields: review_ticket\n", "must be a list"],
      ["version: 2\ncustom_fields: [007]\n", "is not a key name"],
      [
        "version: 2\ncustom_fields: [status]\n",
        "a field the convention defines",
      ],
      ["version: 2\ncustom_fields: [a, a]\n", "twice"],
    ] as const) {
      const err = usage(() => parseConfigText(source, FILE));
      expect(err.message).toContain(words);
      expect(err.details).toMatchObject({ file: FILE, key: "custom_fields" });
    }
  });

  it("points a v1 key at its v2 replacement", () => {
    const err = usage(() =>
      parseConfigText("version: 2\nactive_phase: x\n", FILE),
    );
    expect(err.message).toContain("scope");
  });

  it.each([
    ["scope: Auth", "scope"],
    ["scope: a/", "scope"],
    ["scope: [a]", "scope"],
    ["session_timeout_minutes: 0", "session_timeout_minutes"],
    ["session_timeout_minutes: -5", "session_timeout_minutes"],
    ["session_timeout_minutes: 1.5", "session_timeout_minutes"],
    ['session_timeout_minutes: "30"', "session_timeout_minutes"],
    ["archive_resolved_after_days: 0", "archive_resolved_after_days"],
    ["archive_resolved_after_days: 2.5", "archive_resolved_after_days"],
    ['archive_resolved_after_days: "30"', "archive_resolved_after_days"],
    ["docs: [a, b]", "docs"],
    ["docs:\n  Engineering: docs/engineering", "docs"],
    ["docs:\n  eng_docs: docs", "docs"],
    ["docs:\n  engineering: ''", "docs"],
    ["docs:\n  engineering: 3", "docs"],
    ["docs:\n  engineering: /abs/docs", "docs"],
    ["docs:\n  engineering: 'C:/docs'", "docs"],
    ["projects: [a, b]", "projects"],
    ["projects:\n  Backend: ../backend", "projects"],
    ["projects:\n  my_repo: ../x", "projects"],
    ["projects:\n  backend: ''", "projects"],
    ["projects:\n  backend: 3", "projects"],
    ["projects:\n  backend: /abs/backend", "projects"],
    ["projects:\n  backend: C:\\\\repos\\\\backend", "projects"],
    ["projects:\n  backend: 'C:/repos/backend'", "projects"],
    ["projects:\n  backend: '\\\\server\\share'", "projects"],
  ])("refuses %j", (line, key) => {
    const err = usage(() => parseConfigText(`version: 2\n${line}\n`, FILE));
    expect(err.details).toMatchObject({ file: FILE, key });
    expect(err.message.startsWith(FILE)).toBe(true);
  });

  it("refuses invalid YAML, naming the file", () => {
    const err = usage(() => parseConfigText("version: [2\n", FILE));
    expect(err.message).toContain(FILE);
    expect(err.message).toContain("invalid YAML");
  });

  it.each(["- version: 2\n", "just a string\n", "42\n"])(
    "refuses a document that is not a mapping: %j",
    (source) => {
      const err = usage(() => parseConfigText(source, FILE));
      expect(err.message).toContain(FILE);
      expect(err.message).toContain("mapping");
    },
  );
});

describe("tree version", () => {
  it.each([
    ["no version key", "active_phase: x\nstatuses: [A, B]\n"],
    ["version 1", "version: 1\n"],
    ["an empty file", ""],
    ["comments only", "# nothing here\n"],
  ])("reads a v1 tree from %s", (_label, source) => {
    expect(parseConfigText(source, FILE)).toEqual({ kind: "v1" });
  });

  it("reports a version it does not support", () => {
    expect(parseConfigText("version: 3\n", FILE)).toEqual({
      kind: "unsupported",
      version: 3,
    });
  });

  it("refuses a version that is not an integer", () => {
    for (const source of [
      'version: "2"\n',
      "version: null\n",
      "version: 2.5\n",
    ]) {
      const err = usage(() => parseConfigText(source, FILE));
      expect(err.details).toMatchObject({ key: "version" });
    }
  });

  it("does not let a v1 tree's unknown keys get in the way of detection", () => {
    expect(parseConfigText("roles:\n  ready: TODO\n", FILE).kind).toBe("v1");
  });
});

describe("loading from disk", () => {
  let sandbox: Sandbox;

  beforeEach(async () => {
    sandbox = await makeSandbox();
  });

  afterEach(async () => {
    await sandbox.cleanup();
  });

  it("treats a tree without config.yml as v1", async () => {
    await fs.mkdir(sandbox.tasksDir);
    expect(await detectTreeVersion(sandbox.tasksDir)).toEqual({ kind: "v1" });
  });

  it("loads a v2 tree", async () => {
    await sandbox.write(".tasks/config.yml", "version: 2\nscope: a\n");
    const config = await loadConfig(sandbox.tasksDir);
    expect(config.scope).toBe("a");
  });

  it.each([
    ["no config.yml", null],
    ["no version", "active_phase: x\n"],
    ["version: 1", "version: 1\n"],
  ])("refuses a v1 tree (%s) and names the upgrade", async (_label, source) => {
    await fs.mkdir(sandbox.tasksDir);
    if (source !== null) await sandbox.write(".tasks/config.yml", source);
    const err = await usageAsync(loadConfig(sandbox.tasksDir));
    expect(err.message).toContain("tasks migrate");
    expect(err.details).toMatchObject({ version: 1 });
  });

  it("returns the v1 marker when the caller allows a v1 tree", async () => {
    await sandbox.write(".tasks/config.yml", "version: 1\n");
    expect(await loadConfig(sandbox.tasksDir, { allowV1: true })).toEqual({
      version: 1,
    });
  });

  it("refuses an unsupported version even when v1 is allowed", async () => {
    await sandbox.write(".tasks/config.yml", "version: 3\n");
    for (const options of [{}, { allowV1: true }]) {
      const err = await usageAsync(loadConfig(sandbox.tasksDir, options));
      expect(err.message).toContain("version 3 is not supported");
      expect(err.details).toMatchObject({ version: 3, supported: 2 });
    }
  });

  it("refuses a config.yml that is not a file, naming it", async () => {
    await fs.mkdir(path.join(sandbox.tasksDir, "config.yml"), {
      recursive: true,
    });
    const err = await usageAsync(loadConfig(sandbox.tasksDir));
    expect(err.message).toContain("config.yml");
  });

  describe("self aliases", () => {
    it("refuses an alias to the project root", async () => {
      await sandbox.write(
        ".tasks/config.yml",
        "version: 2\nprojects:\n  me: .\n",
      );
      const err = await usageAsync(loadConfig(sandbox.tasksDir));
      expect(err.message).toContain('project "me"');
      expect(err.details).toMatchObject({ alias: "me", path: "." });
    });

    it("refuses an alias that discovery leads back to this tree", async () => {
      await fs.mkdir(path.join(sandbox.dir, "packages", "web"), {
        recursive: true,
      });
      await sandbox.write(
        ".tasks/config.yml",
        "version: 2\nprojects:\n  web: packages/web\n",
      );
      await usageAsync(loadConfig(sandbox.tasksDir));
    });

    it("refuses an alias that reaches this tree through a symlink", async () => {
      await fs.symlink(sandbox.dir, path.join(sandbox.root, "mirror"));
      await sandbox.write(
        ".tasks/config.yml",
        "version: 2\nprojects:\n  mirror: ../mirror\n",
      );
      await usageAsync(loadConfig(sandbox.tasksDir));
    });

    it("accepts a nested project that owns its own tree", async () => {
      await sandbox.write("packages/web/.tasks/config.yml", "version: 2\n");
      await sandbox.write(
        ".tasks/config.yml",
        "version: 2\nprojects:\n  web: packages/web\n",
      );
      const config = await loadConfig(sandbox.tasksDir);
      expect(projectPathOf(config, "web")).toBe("packages/web");
    });

    it("accepts a sibling project and one that is not checked out", async () => {
      await sandbox.project("backend", "../backend");
      await sandbox.write(
        ".tasks/config.yml",
        "version: 2\nprojects:\n  backend: ../backend\n  cli: ../not-here\n",
      );
      const config = await loadConfig(sandbox.tasksDir);
      expect(Object.keys(config.projects)).toEqual(["backend", "cli"]);
    });
  });
});

describe("rendering", () => {
  it("writes `version: 2` alone for the defaults", () => {
    expect(renderConfig(defaultConfig())).toBe("version: 2\n");
  });

  it("writes only the keys that differ from their defaults", () => {
    const config = defaultConfig();
    config.scope = "auth-rework";
    config.sessionTimeoutMinutes = 45;
    config.projects.backend = "../backend";
    config.projects.web = "packages/web site";
    expect(renderConfig(config)).toBe(`version: 2
scope: auth-rework
session_timeout_minutes: 45
projects:
  backend: ../backend
  web: "packages/web site"
`);
  });

  it("writes the owners after the actors, and nothing when the tree names none", () => {
    const config = defaultConfig();
    config.actors.alice = { type: "person", description: null };
    config.actors.agent = { type: "agent", description: null };
    expect(renderConfig(config)).not.toContain("owners");
    config.owners.push("alice");
    config.docs.engineering = "docs/engineering";
    expect(renderConfig(config)).toBe(`version: 2
actors:
  alice:
  agent:
owners: [alice]
docs:
  engineering: docs/engineering
`);
    expect(v2(renderConfig(config))).toEqual(config);
  });

  it("writes the actors, the docs, the custom fields, then the projects, a bare name without a value", () => {
    const config = defaultConfig();
    config.actors.alice = {
      type: "person",
      description: "maintainer; approves plans and does releases",
    };
    config.actors.bob = { type: "person", description: null };
    config.actors.agent = {
      type: "agent",
      description: "the coding agent: Claude",
    };
    // A type the name does not imply is written out; the others go without.
    config.actors.codex = {
      type: "agent",
      description: "a second coding agent",
    };
    config.actors.bot = { type: "agent", description: null };
    config.docs.engineering = "docs/engineering";
    config.docs.api = "../api docs";
    config.customFields.push("review_ticket", "estimate-days");
    config.projects.backend = "../backend";
    expect(renderConfig(config)).toBe(`version: 2
actors:
  alice: "maintainer; approves plans and does releases"
  bob:
  agent: "the coding agent: Claude"
  codex:
    type: agent
    description: "a second coding agent"
  bot:
    type: agent
docs:
  engineering: docs/engineering
  api: "../api docs"
custom_fields: [review_ticket, estimate-days]
projects:
  backend: ../backend
`);
    expect(v2(renderConfig(config))).toEqual(config);
  });

  it("round-trips through the parser", () => {
    const config = defaultConfig();
    config.scope = "2026-q1";
    config.docs.null = "../null-docs";
    config.projects.null = "../null";
    config.projects.backend = "../backend";
    expect(v2(renderConfig(config))).toEqual(config);
  });
});
