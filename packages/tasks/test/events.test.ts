import fs from "node:fs/promises";

import yaml from "js-yaml";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Config } from "../src/core/config.js";
import { parseConfigText, renderConfig } from "../src/core/config.js";
import { renderTaskFile, safeParseTaskFile } from "../src/core/frontmatter.js";
import type {
  CheckJson,
  CollectionJson,
  EventsJson,
  TaskWithDerivedJson,
} from "../src/core/types.js";
import { ACTOR_ENV } from "../src/core/types.js";
import type { TaskError } from "../src/errors.js";
import { isTaskError } from "../src/errors.js";
import { FIXTURE_TIME, specFrontmatter } from "./fixtures.js";
import type { TreeSpec } from "./fixtures.js";
import type { CliResult, Sandbox } from "./helpers.js";
import { PLAIN_TERMINAL_ENV, asTerminal, treeSandbox } from "./helpers.js";

/**
 * The reading side of waits on outside events: the `events` key of
 * `config.yml`, the `waits` field it defines, and what a wait does to how a
 * task reads. The commands that set and end a wait have their own file.
 */

let sandbox: Sandbox | undefined;

afterEach(async () => {
  await sandbox?.cleanup();
  sandbox = undefined;
});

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

/* ------------------------------------------------------------------------ */
/* The configuration key                                                    */
/* ------------------------------------------------------------------------ */

describe("events in config.yml", () => {
  it("reads the events a tree declares: a description, nothing, or the long form", () => {
    const config = v2(`version: 2
events:
  landing:
    description: a person commits and merges the change; over when it is on the main branch
    rule: docs/tasks-rules.md
    check: .tasks/rules/landing.sh
  answer: a person owes an answer outside the tree
  partner-answer:
`);
    expect(Object.entries(config.events ?? {})).toEqual([
      [
        "landing",
        {
          description:
            "a person commits and merges the change; over when it is on the main branch",
          rule: "docs/tasks-rules.md",
          check: ".tasks/rules/landing.sh",
        },
      ],
      [
        "answer",
        {
          description: "a person owes an answer outside the tree",
          rule: null,
          check: null,
        },
      ],
      ["partner-answer", { description: null, rule: null, check: null }],
    ]);
  });

  it("declares by being there: a key with no entry is not an absent key", () => {
    expect(v2("version: 2\n").events).toBeNull();
    // Every entry commented out leaves a null value; the key still declares.
    expect(v2("version: 2\nevents:\n").events).toEqual({});
    expect(v2("version: 2\nevents: {}\n").events).toEqual({});
  });

  it("refuses what is not a mapping of events", () => {
    const error = usage(() => v2("version: 2\nevents: [landing]\n"));
    expect(error.message).toContain("events must be a mapping");
    expect(error.details).toMatchObject({ file: FILE, key: "events" });
  });

  it("refuses an event name outside the pattern", () => {
    for (const name of ["Landing", "-landing", "the landing", "landing_2"]) {
      const error = usage(() =>
        v2(`version: 2\nevents:\n  "${name}": merged\n`),
      );
      expect(error.message, name).toContain(`event "${name}" must match`);
    }
  });

  it("refuses a name YAML reads as a number, quoted or not, naming it as written", () => {
    // Every form the convention lists: digits alone, digits with an
    // exponent, and 0x, 0o or 0b before digits of that base.
    const names = [
      "0",
      "10",
      "001",
      "1e3",
      "12e-5",
      "0x1f",
      "0o17",
      "0b101",
      '"22"',
      "'1e3'",
      "!!str 7",
    ];
    for (const name of names) {
      const error = usage(() =>
        v2(`version: 2\nevents:\n  ship: shipped\n  ${name}: a number\n`),
      );
      const written = name.replace(/^!!str /, "").replace(/["']/g, "");
      expect(error.message, name).toContain(
        `event "${written}" is read by YAML as a number`,
      );
      expect(error.message, name).toContain(
        `begin the name with a letter (pr-${written}).`,
      );
      expect(error.details).toMatchObject({ file: FILE, key: "events" });
    }
  });

  it("takes a name that begins with a digit and is no number, in the configured order", () => {
    const names = [
      "2fa",
      "1e",
      "1e-",
      "0x",
      "0xg",
      "0b2",
      "0o8",
      "1-2",
      "007-bond",
      "2026-12-01",
      "true",
      "null",
    ];
    const config = v2(
      `version: 2\nevents:\n  ship: shipped\n${names.map((name) => `  ${name}: such a name\n`).join("")}  b10: the tenth build\n`,
    );
    expect(Object.keys(config.events ?? {})).toEqual(["ship", ...names, "b10"]);
  });

  it("judges a name as it is written, not as YAML reads it", () => {
    // YAML gives each of these another spelling, which would pass.
    for (const name of ["True", "NULL", "~", "FALSE"]) {
      const error = usage(() =>
        v2(`version: 2\nevents:\n  ${name}: not a name\n`),
      );
      expect(error.message, name).toContain(`event "${name}" must match`);
    }
    for (const name of ["1E3", "+10", "1.5", "1_000", "0x1F"]) {
      const error = usage(() =>
        v2(`version: 2\nevents:\n  ${name}: a number\n`),
      );
      expect(error.message, name).toContain(
        `event "${name}" is read by YAML as a number`,
      );
      expect(error.message, name).toContain("begin the name with a letter.");
    }
  });

  it("reads the names as written where the file carries a tag of its own", () => {
    const tagged = [
      "session_timeout_minutes: !!int 30\n",
      "archive_resolved_after_days: !!float 30\n",
      "scope: !!null\n",
      "owners: !!null ~\n",
    ];
    for (const line of tagged) {
      const error = usage(() =>
        v2(`version: 2\n${line}events:\n  ship: shipped\n  001: a number\n`),
      );
      expect(error.message, line).toContain(
        'event "001" is read by YAML as a number',
      );
    }
    const error = usage(() =>
      v2("version: 2\nevents:\n  ship: shipped\n  !!int 001: a number\n"),
    );
    expect(error.message).toContain('event "001" is read by YAML as a number');
  });

  it("judges each name by its own key, whatever else the file holds", () => {
    // None of these puts a name out of the check's reach: two keys of
    // another mapping that read alike as text, a quoted key of the same
    // spelling beside the plain one, a flow mapping, an explicit key.
    const elsewhere = 'docs:\n  010: one\n  "010": two\n';
    const cases: Array<[string, string]> = [
      [`${elsewhere}events:\n  True: text\n`, 'event "True" must match'],
      [
        `${elsewhere}events:\n  001: a number\n`,
        'event "001" is read by YAML as a number',
      ],
      [
        'events:\n  "~": quoted\n  ~: plain\n  ship: shipped\n',
        'event "~" must match',
      ],
      [
        "events: { ship: shipped, 0x1f: hex }\n",
        'event "0x1f" is read by YAML',
      ],
      ["events:\n  ? 1e3\n  : a number\n", 'event "1e3" is read by YAML'],
    ];
    for (const [source, message] of cases) {
      expect(
        usage(() => v2(`version: 2\n${source}`)).message,
        source,
      ).toContain(message);
    }
    expect(
      Object.keys(
        v2(`version: 2\n${elsewhere}events:\n  ship: shipped\n  2fa: x\n`)
          .events ?? {},
      ),
    ).toEqual(["ship", "2fa"]);
  });

  it("refuses a file whose names cannot be read as written, rather than take them on trust", () => {
    const load = yaml.load.bind(yaml);
    const spy = vi.spyOn(yaml, "load").mockImplementation((text, options) => {
      // The read that types the file, and the one that asks about a name.
      if (options === undefined || options.schema === yaml.JSON_SCHEMA) {
        return load(text, options);
      }
      throw new Error("no such read");
    });
    try {
      for (const source of [
        "events:\n  ship: shipped\n",
        "actors:\n  alice: maintainer\n",
        "scope: api\n",
      ]) {
        expect(
          usage(() => v2(`version: 2\n${source}`)).message,
          source,
        ).toContain(
          "its keys cannot be read as they are written, so the names of actors and events cannot be checked",
        );
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses an entry it cannot read", () => {
    const cases: Array<[string, string]> = [
      ["  landing: 12\n", "a one-line description or nothing"],
      ['  landing: "one\\ntwo"\n', "got several lines"],
      ["  landing: { type: checked }\n", 'an unknown key "type"'],
      ["  landing: { rule: /etc/rules.md }\n", "absolute path"],
      ["  landing: { rule: 12 }\n", "by a relative path"],
      ["  landing: { check: [a, b] }\n", "a command on one line"],
    ];
    for (const [entry, expected] of cases) {
      const error = usage(() => v2(`version: 2\nevents:\n${entry}`));
      expect(error.message, entry).toContain(expected);
      expect(error.details, entry).toMatchObject({ key: "events" });
    }
  });

  it("keeps the name waits for the convention where events are declared, and only there", () => {
    const error = usage(() =>
      v2("version: 2\nevents:\n  landing: merged\ncustom_fields: [waits]\n"),
    );
    expect(error.message).toContain(
      'custom_fields names "waits", which is a field of the convention in a tree that declares events',
    );
    // Without the key the name is the project's own, as before.
    expect(v2("version: 2\ncustom_fields: [waits]\n").customFields).toEqual([
      "waits",
    ]);
  });

  it("renders the events back, the empty key included", () => {
    const config = v2(`version: 2
events:
  landing:
    description: merged into main
    rule: docs/tasks-rules.md
    check: .tasks/rules/landing.sh
  answer: a person answers in chat
  partner-answer:
`);
    // Canonical: text with spaces is quoted, as an actor's description is.
    expect(renderConfig(config)).toBe(`version: 2
events:
  landing:
    description: "merged into main"
    rule: docs/tasks-rules.md
    check: .tasks/rules/landing.sh
  answer: "a person answers in chat"
  partner-answer:
`);
    expect(v2(renderConfig(config))).toEqual(config);

    const empty = v2("version: 2\nevents:\n");
    expect(renderConfig(empty)).toBe("version: 2\nevents: {}\n");
    expect(v2(renderConfig(empty)).events).toEqual({});
  });
});

/* ------------------------------------------------------------------------ */
/* The field                                                                */
/* ------------------------------------------------------------------------ */

const WAITING = `---
status: PAUSED
priority: normal
depends_on: []
finishes_after: []
assignee: null
claimed_by: null
claimed_at: null
claimed_session: null
created: "${FIXTURE_TIME}"
updated: "${FIXTURE_TIME}"
waits: {for: landing, by: alice, since: "2026-11-25T23:48:15Z"}
branch: feature-x
---

# A change
`;

function manifest(waitsLine: string): string {
  return WAITING.replace(/^waits: .*\n/m, waitsLine);
}

describe("waits in task.md", () => {
  it("is a field where the tree declares events, and the project's key elsewhere", () => {
    const declared = safeParseTaskFile(WAITING, { waits: true });
    expect(declared.ok && declared.frontmatter.waits).toEqual({
      for: "landing",
      by: "alice",
      since: "2026-11-25T23:48:15Z",
    });
    expect(declared.ok && declared.extra).toEqual([["branch", "feature-x"]]);

    const elsewhere = safeParseTaskFile(WAITING);
    expect(elsewhere.ok && elsewhere.frontmatter.waits).toBeUndefined();
    expect(elsewhere.ok && elsewhere.extra).toEqual([
      ["waits", { for: "landing", by: "alice", since: "2026-11-25T23:48:15Z" }],
      ["branch", "feature-x"],
    ]);
  });

  it("reads a wait that names nobody, and a task without the key as waiting for nothing", () => {
    const nobody = safeParseTaskFile(
      manifest(`waits: {for: partner-answer, since: "${FIXTURE_TIME}"}\n`),
      { waits: true },
    );
    expect(nobody.ok && nobody.frontmatter.waits).toEqual({
      for: "partner-answer",
      by: null,
      since: FIXTURE_TIME,
    });
    const none = safeParseTaskFile(manifest(""), { waits: true });
    expect(none.ok && none.frontmatter.waits).toBeNull();
  });

  it("makes the manifest malformed when the value is not a wait", () => {
    const cases: Array<[string, string]> = [
      ["waits: soon\n", "waits must be a mapping such as"],
      // Present, the key holds a wait: nothing, or a list, is none.
      ["waits:\n", "waits must be a mapping such as"],
      ["waits: null\n", "waits must be a mapping such as"],
      ["waits: [landing]\n", "waits must be a mapping such as"],
      [
        `waits: {by: alice, since: "${FIXTURE_TIME}"}\n`,
        "waits.for is required",
      ],
      ["waits: {for: landing}\n", "waits.since is required"],
      [
        "waits: {for: landing, since: yesterday}\n",
        "waits.since must be an ISO 8601 UTC timestamp",
      ],
      [
        `waits: {for: The Landing, since: "${FIXTURE_TIME}"}\n`,
        "waits.for must be the name of an event",
      ],
      [
        `waits: {for: landing, by: "al ice", since: "${FIXTURE_TIME}"}\n`,
        "waits.by must be an identity",
      ],
      [
        `waits: {for: landing, since: "${FIXTURE_TIME}", until: later}\n`,
        "waits carries a key other than for, by and since",
      ],
    ];
    for (const [line, expected] of cases) {
      const parsed = safeParseTaskFile(manifest(line), { waits: true });
      expect(parsed.ok, line).toBe(false);
      if (parsed.ok) continue;
      expect(parsed.message, line).toContain(expected);
      expect(parsed.issues[0]!.field, line).toBe("waits");
      // Elsewhere the same text is a project's value, whatever it holds.
      expect(safeParseTaskFile(manifest(line)).ok, line).toBe(true);
    }
  });

  it("is written on one line after the ten fields and before the project's keys", () => {
    const frontmatter = specFrontmatter({
      status: "PAUSED",
      waits: { for: "landing", by: "alice", since: "2026-11-25T23:48:15Z" },
    });
    const text = renderTaskFile(
      frontmatter,
      [["branch", "feature-x"]],
      "# A change\n",
    );
    expect(text).toBe(WAITING);
    // Written again from what was read, the bytes are the same.
    const back = safeParseTaskFile(text, { waits: true });
    expect(
      back.ok && renderTaskFile(back.frontmatter, back.extra, back.body),
    ).toBe(text);
  });

  it("is written without by when the wait names nobody, and not at all when unset", () => {
    const nobody = renderTaskFile(
      specFrontmatter({ waits: { for: "partner-answer" } }),
      [],
      "# A task\n",
    );
    expect(nobody).toContain(
      `\nwaits: {for: partner-answer, since: "${FIXTURE_TIME}"}\n---\n`,
    );
    const unset = renderTaskFile(
      { ...specFrontmatter({}), waits: null },
      [],
      "# A task\n",
    );
    expect(unset).not.toContain("waits");
  });

  it("takes its place when a hand edit put it after the project's keys", () => {
    const moved = WAITING.replace(
      /^(waits: .*\n)(branch: .*\n)/m,
      (_all, waits: string, branch: string) => branch + waits,
    );
    const parsed = safeParseTaskFile(moved, { waits: true });
    expect(
      parsed.ok &&
        renderTaskFile(parsed.frontmatter, parsed.extra, parsed.body),
    ).toBe(WAITING);
  });
});

/* ------------------------------------------------------------------------ */
/* How a waiting task reads                                                 */
/* ------------------------------------------------------------------------ */

const TREE: TreeSpec = {
  events: {
    landing: "a person merges the change",
    answer: "a person answers outside the tree",
  },
  tasks: {
    change: {
      status: "PAUSED",
      state: true,
      waits: { for: "landing", by: "alice" },
    },
    partner: { waits: { for: "answer" } },
    epic: {
      status: "PAUSED",
      state: true,
      waits: { for: "answer", by: "alice" },
    },
    "epic/part": {},
    kept: {
      status: "PAUSED",
      state: true,
      assignee: "alice",
      waits: { for: "landing", by: "alice" },
    },
    later: { status: "BACKLOG", waits: { for: "landing" } },
    begun: { status: "BACKLOG", state: true, waits: { for: "landing" } },
    free: {},
  },
};

type Rows = CollectionJson<TaskWithDerivedJson>;

function as(box: Sandbox, actor: string) {
  return (...argv: string[]): Promise<CliResult> =>
    box.runWith({ env: { [ACTOR_ENV]: actor } }, ...argv);
}

async function rowsOf(run: Promise<CliResult>): Promise<TaskWithDerivedJson[]> {
  const result = await run;
  expect(result.code, result.stderr).toBe(0);
  return result.json<Rows>().tasks;
}

function row(
  rows: readonly TaskWithDerivedJson[],
  id: string,
): TaskWithDerivedJson {
  const found = rows.find((task) => task.id === id);
  expect(found, id).toBeDefined();
  return found!;
}

describe("a task that waits for an outside event", () => {
  it("reads as pending its event and is nobody's ready work", async () => {
    sandbox = await treeSandbox(TREE);
    for (const actor of ["agent", "alice"]) {
      const rows = await rowsOf(as(sandbox, actor)("list", "--json"));
      for (const id of ["change", "partner", "epic"]) {
        expect(row(rows, id).situation, `${actor} ${id}`).toBe("pending");
        expect(row(rows, id).ready, `${actor} ${id}`).toBe(false);
      }
      const ready = await rowsOf(as(sandbox, actor)("ready", "--json"));
      expect(
        ready.map((task) => task.id),
        actor,
      ).toEqual(["free"]);
    }
  });

  it("holds its subtree, as a claimed or an assigned task does", async () => {
    sandbox = await treeSandbox(TREE);
    const rows = await rowsOf(as(sandbox, "agent")("list", "--json"));
    expect(row(rows, "epic/part")).toMatchObject({
      situation: "held",
      held_by: "epic",
      ready: false,
    });
  });

  it("shows the wait as a label where another situation comes first", async () => {
    sandbox = await treeSandbox(TREE);
    const rows = await rowsOf(as(sandbox, "agent")("list", "--json"));
    expect(row(rows, "later").situation).toBe("backlog");
    expect(row(rows, "begun").situation).toBe("parked");
    // A person's pause keeps the task for them: the wait is the situation
    // and the assignee the label.
    expect(row(rows, "kept").situation).toBe("pending");

    const listed = await sandbox.runWith(
      { env: { ...PLAIN_TERMINAL_ENV, [ACTOR_ENV]: "agent" } },
      "list",
    );
    const lines = listed.stdout.split("\n");
    const line = (id: string) =>
      lines.find((text) => text.startsWith(`${id} `));
    expect(line("change")).toMatch(/^change +pending landing \(alice\) /);
    expect(line("partner")).toMatch(/^partner +pending answer /);
    expect(line("later")).toMatch(/^later +backlog .* pending landing /);
    expect(line("begun")).toMatch(/^begun +parked .* pending landing /);
    expect(line("kept")).toMatch(
      /^kept +pending landing \(alice\) .* waiting for alice /,
    );
  });

  it("is what --pending selects: the situation, not every task with a wait", async () => {
    sandbox = await treeSandbox(TREE);
    const rows = await rowsOf(
      as(sandbox, "agent")("list", "--pending", "--json"),
    );
    expect(rows.map((task) => task.id)).toEqual([
      "change",
      "epic",
      "kept",
      "partner",
    ]);
  });

  it("carries waits in its task object, and a task without a wait carries no such key", async () => {
    sandbox = await treeSandbox(TREE);
    const rows = await rowsOf(as(sandbox, "agent")("list", "--json"));
    expect(row(rows, "change").waits).toEqual({
      for: "landing",
      by: "alice",
      since: FIXTURE_TIME,
    });
    expect(row(rows, "partner").waits).toEqual({
      for: "answer",
      by: null,
      since: FIXTURE_TIME,
    });
    expect("waits" in row(rows, "free")).toBe(false);
    // The key stands after the fields of every tree, before the project's.
    const keys = Object.keys(row(rows, "change"));
    expect(keys[keys.indexOf("updated") + 1]).toBe("waits");
  });

  it("keeps waiting for an event the tree no longer lists", async () => {
    sandbox = await treeSandbox({ ...TREE, events: {} });
    const rows = await rowsOf(as(sandbox, "agent")("list", "--json"));
    expect(row(rows, "change").situation).toBe("pending");
    expect(row(rows, "change").ready).toBe(false);
  });

  it("is bold for the actor its wait names, and plain for anyone else", async () => {
    sandbox = await treeSandbox(TREE);
    const esc = String.fromCharCode(27);
    const seen = async (actor: string): Promise<string> => {
      const result = await asTerminal({ stdout: 200 }, () =>
        sandbox!.runWith(
          { env: { ...PLAIN_TERMINAL_ENV, [ACTOR_ENV]: actor } },
          "list",
        ),
      );
      return result.stdout;
    };
    expect(await seen("alice")).toContain(
      `${esc}[1mpending landing (alice)${esc}[22m`,
    );
    expect(await seen("agent")).toMatch(/\nchange +pending landing \(alice\) /);
  });
});

describe("a tree that declares no events", () => {
  const PLAIN: TreeSpec = {
    tasks: {
      change: {
        status: "PAUSED",
        state: true,
        extra: { waits: { for: "landing", by: "alice", since: FIXTURE_TIME } },
      },
    },
  };

  it("leaves waits one of the project's own keys, and the task ready", async () => {
    sandbox = await treeSandbox(PLAIN);
    const rows = await rowsOf(as(sandbox, "agent")("list", "--json"));
    const change = row(rows, "change");
    expect(change.situation).toBe("ready");
    expect(change.ready).toBe(true);
    expect("waits" in change).toBe(false);
    expect(change.custom_fields).toEqual({
      waits: { for: "landing", by: "alice", since: FIXTURE_TIME },
    });
    const pending = await rowsOf(
      as(sandbox, "agent")("list", "--pending", "--json"),
    );
    expect(pending).toEqual([]);
  });

  it("takes waits among --fields all the same, so one command line serves every tree", async () => {
    sandbox = await treeSandbox(PLAIN);
    const result = await as(sandbox, "agent")(
      "list",
      "--json",
      "--fields",
      "id,waits",
    );
    expect(result.code, result.stderr).toBe(0);
    expect(result.json<Rows>().tasks).toEqual([{ id: "change" }]);
  });
});

interface ErrorJson {
  error: { code: string; message: string; details: Record<string, unknown> };
}

describe("what a waiting task holds", () => {
  it("refuses a claim beneath it, naming what it waits for, unless forced", async () => {
    sandbox = await treeSandbox(TREE);
    const agent = as(sandbox, "agent");
    const refused = await agent("claim", "epic/part", "--json");
    expect(refused.code).toBe(4);
    const { error } = refused.json<ErrorJson>();
    expect(error.details).toMatchObject({
      kind: "held",
      id: "epic/part",
      ancestor: "epic",
    });
    expect(error.message).toContain(
      "epic/part is held by epic, which waits for answer: what it waits for comes first.",
    );

    const forced = await agent("claim", "epic/part", "--force", "--json");
    expect(forced.code, forced.stderr).toBe(0);
    expect(forced.json<TaskWithDerivedJson>().status).toBe("IN_PROGRESS");
  });
});

describe("the name waits among a project's own keys", () => {
  it("is refused by set, unset and --where where the tree declares events", async () => {
    sandbox = await treeSandbox(TREE);
    const agent = as(sandbox, "agent");
    for (const argv of [
      ["set", "free", "waits=later"],
      ["unset", "change", "waits"],
      ["list", "--where", "waits"],
    ]) {
      const refused = await agent(...argv, "--json");
      expect(refused.code, argv.join(" ")).toBe(2);
      const { error } = refused.json<ErrorJson>();
      expect(error.message, argv.join(" ")).toContain(
        "waits is a field of the convention in a tree that declares events",
      );
      expect(error.details, argv.join(" ")).toMatchObject({ key: "waits" });
      // Like every defined field, it names what writes it, or what filters
      // by it.
      expect(error.message, argv.join(" ")).toContain(
        argv[0] === "list"
          ? "--pending lists the tasks that wait, and --event <name>"
          : "it is written by tasks wait and tasks pause --until, and ended by tasks unwait",
      );
    }
    // Nothing was written: the wait is as it was.
    expect(await sandbox.read(".tasks/change/task.md")).toContain(
      `waits: {for: landing, by: alice, since: "${FIXTURE_TIME}"}`,
    );
  });

  it("is the project's to write in a tree that declares none", async () => {
    sandbox = await treeSandbox({ tasks: { free: {} } });
    const agent = as(sandbox, "agent");
    const set = await agent("set", "free", "waits=later", "--json");
    expect(set.code, set.stderr).toBe(0);
    expect(set.json<TaskWithDerivedJson>().custom_fields).toEqual({
      waits: "later",
    });
    const listed = await rowsOf(agent("list", "--where", "waits", "--json"));
    expect(listed.map((task) => task.id)).toEqual(["free"]);
  });
});

/* ------------------------------------------------------------------------ */
/* tasks events, and list --event                                           */
/* ------------------------------------------------------------------------ */

describe("tasks events", () => {
  const SINCE = (day: number) =>
    `2026-02-${String(day).padStart(2, "0")}T00:00:00Z`;

  const WAITING: TreeSpec = {
    events: {
      landing: {
        description: "a person merges the change",
        rule: "docs/tasks-rules.md",
        check: ".tasks/rules/landing.sh",
      },
      answer: "a person answers outside the tree",
      "partner-answer": null,
    },
    tasks: {
      newer: { waits: { for: "landing", by: "alice", since: SINCE(9) } },
      older: {
        status: "PAUSED",
        state: true,
        title: "The older change",
        waits: { for: "landing", by: "alice", since: SINCE(2) },
      },
      deferred: {
        status: "BACKLOG",
        waits: { for: "answer", since: SINCE(5) },
      },
      closed: { status: "DONE", waits: { for: "answer", since: SINCE(1) } },
      stray: { waits: { for: "deploy", by: "bob", since: SINCE(3) } },
      free: {},
    },
  };

  it("lists the declared events in their order, each with the open tasks that wait for it, oldest first", async () => {
    sandbox = await treeSandbox(WAITING);
    await sandbox.write("docs/tasks-rules.md", "# Rules\n");
    const result = await as(sandbox, "agent")("events", "--json");
    expect(result.code, result.stderr).toBe(0);
    const document = result.json<EventsJson>();
    expect(document.declared).toBe(true);
    expect(document.events.map((row) => row.event)).toEqual([
      "landing",
      "answer",
      "partner-answer",
      "deploy",
    ]);
    expect(document.events[0]).toEqual({
      event: "landing",
      listed: true,
      description: "a person merges the change",
      rule: { path: "docs/tasks-rules.md", present: true },
      checked: true,
      waiting: [
        {
          id: "older",
          title: "The older change",
          situation: "pending",
          by: "alice",
          since: SINCE(2),
        },
        {
          id: "newer",
          title: "newer",
          situation: "pending",
          by: "alice",
          since: SINCE(9),
        },
      ],
    });
    // A deferred task waits all the same, under the situation it shows; a
    // resolved one carries no wait an actor could end.
    expect(document.events[1]).toMatchObject({
      event: "answer",
      rule: null,
      checked: false,
      waiting: [{ id: "deferred", situation: "backlog", by: null }],
    });
    expect(document.events[2]).toMatchObject({
      event: "partner-answer",
      description: null,
      waiting: [],
    });
  });

  it("says when a rule's file is absent here, and keeps an event a task still waits for", async () => {
    sandbox = await treeSandbox(WAITING);
    const document = (
      await as(sandbox, "agent")("events", "--json")
    ).json<EventsJson>();
    expect(document.events[0]!.rule).toEqual({
      path: "docs/tasks-rules.md",
      present: false,
    });
    // The list no longer has it; the wait lasts until someone ends it.
    expect(document.events[3]).toEqual({
      event: "deploy",
      listed: false,
      description: null,
      rule: null,
      checked: false,
      waiting: [
        {
          id: "stray",
          title: "stray",
          situation: "pending",
          by: "bob",
          since: SINCE(3),
        },
      ],
    });
  });

  it("prints each event with its line and the tasks under it", async () => {
    sandbox = await treeSandbox(WAITING);
    const printed = await sandbox.runWith(
      { env: { ...PLAIN_TERMINAL_ENV, [ACTOR_ENV]: "agent" } },
      "events",
    );
    expect(printed.code, printed.stderr).toBe(0);
    const lines = printed.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe(
      "landing  checked by the project · rule: docs/tasks-rules.md (absent here)",
    );
    expect(lines[1]).toBe("  a person merges the change");
    expect(lines[2]).toMatch(/^ {2}older +alice +\S+ +The older change$/);
    expect(lines[3]).toMatch(/^ {2}newer +alice +\S+ +newer$/);
    expect(lines).toContain("partner-answer");
    expect(lines).toContain("  no task waits for it");
    expect(lines).toContain("deploy  ! not listed in this tree's config.yml");
    expect(lines.at(-1)).toBe("4 events · 4 tasks waiting");
  });

  it("lists none and succeeds in a tree that declares no events", async () => {
    sandbox = await treeSandbox({ tasks: { free: {} } });
    const result = await as(sandbox, "agent")("events", "--json");
    expect(result.code, result.stderr).toBe(0);
    expect(result.json<EventsJson>()).toEqual({
      declared: false,
      events: [],
      malformed: [],
    });
    const printed = await sandbox.runWith(
      { env: { ...PLAIN_TERMINAL_ENV, [ACTOR_ENV]: "agent" } },
      "events",
    );
    expect(printed.code).toBe(0);
    expect(printed.stdout).toContain("This tree declares no events");
  });
});

describe("list --event", () => {
  it("selects the tasks that wait for the event, whatever their situation", async () => {
    sandbox = await treeSandbox(TREE);
    const agent = as(sandbox, "agent");
    // The deferred ones too, which the situation flag leaves out.
    expect(
      (await rowsOf(agent("list", "--event", "landing", "--json"))).map(
        (task) => [task.id, task.situation],
      ),
    ).toEqual([
      ["begun", "parked"],
      ["change", "pending"],
      ["kept", "pending"],
      ["later", "backlog"],
    ]);
    expect(
      (await rowsOf(agent("list", "--event", "answer", "--json"))).map(
        (task) => task.id,
      ),
    ).toEqual(["epic", "partner"]);
  });

  it("narrows what the situation flags and --where select", async () => {
    sandbox = await treeSandbox(TREE);
    const agent = as(sandbox, "agent");
    expect(
      (
        await rowsOf(
          agent(
            "list",
            "--pending",
            "--parked",
            "--event",
            "landing",
            "--json",
          ),
        )
      ).map((task) => task.id),
    ).toEqual(["begun", "change", "kept"]);

    const set = await agent("set", "change", "branch=feature-x");
    expect(set.code, set.stderr).toBe(0);
    // What a project's own script asks: the task of this branch that waits.
    expect(
      (
        await rowsOf(
          agent(
            "list",
            "--all",
            "--event",
            "landing",
            "--where",
            "branch=feature-x",
            "--json",
          ),
        )
      ).map((task) => task.id),
    ).toEqual(["change"]);
  });

  it("finds what waits for an event the tree no longer lists, and nothing in a tree that declares none", async () => {
    sandbox = await treeSandbox({ ...TREE, events: {} });
    expect(
      (
        await rowsOf(
          as(sandbox, "agent")("list", "--event", "answer", "--json"),
        )
      ).map((task) => task.id),
    ).toEqual(["epic", "partner"]);
    await sandbox.cleanup();

    sandbox = await treeSandbox({ tasks: { free: {} } });
    expect(
      await rowsOf(
        as(sandbox, "agent")("list", "--event", "landing", "--json"),
      ),
    ).toEqual([]);
  });

  it("refuses a name that is no event name", async () => {
    sandbox = await treeSandbox(TREE);
    const refused = await as(sandbox, "agent")(
      "list",
      "--event",
      "The Landing",
      "--json",
    );
    expect(refused.code).toBe(2);
    expect(refused.json<ErrorJson>().error.details).toMatchObject({
      field: "event",
      value: "The Landing",
    });
  });
});

/* ------------------------------------------------------------------------ */
/* show and resume, validate, init                                          */
/* ------------------------------------------------------------------------ */

const RULED: TreeSpec = {
  actors: { alice: "maintainer", agent: null },
  events: {
    landing: {
      description: "a person merges the change",
      rule: "docs/tasks-rules.md",
      check: ".tasks/rules/landing.sh",
    },
    answer: "a person answers outside the tree",
  },
  tasks: {
    change: {
      status: "PAUSED",
      state: true,
      waits: { for: "landing", by: "alice" },
    },
    asked: { waits: { for: "answer" } },
    free: {},
  },
};

interface WithEvent extends TaskWithDerivedJson {
  event?: {
    event: string;
    listed: boolean;
    description: string | null;
    rule: { path: string; present: boolean } | null;
    checked: boolean;
  };
}

describe("show and resume on a waiting task", () => {
  it("carry what the tree says of the event: its line, its rule and whether the file is here", async () => {
    sandbox = await treeSandbox(RULED);
    const agent = as(sandbox, "agent");
    for (const command of ["show", "resume"]) {
      const absent = (
        await agent(command, "change", "--json")
      ).json<WithEvent>();
      expect(absent.event, command).toEqual({
        event: "landing",
        listed: true,
        description: "a person merges the change",
        rule: { path: "docs/tasks-rules.md", present: false },
        checked: true,
      });
    }
    await sandbox.write("docs/tasks-rules.md", "# Rules\n");
    const present = (
      await agent("resume", "change", "--json")
    ).json<WithEvent>();
    expect(present.event?.rule).toEqual({
      path: "docs/tasks-rules.md",
      present: true,
    });
    // An event with a line and nothing more.
    const asked = (await agent("show", "asked", "--json")).json<WithEvent>();
    expect(asked.event).toEqual({
      event: "answer",
      listed: true,
      description: "a person answers outside the tree",
      rule: null,
      checked: false,
    });
  });

  it("carry no such key for a task that waits for nothing, and take it among --fields", async () => {
    sandbox = await treeSandbox(RULED);
    const agent = as(sandbox, "agent");
    const free = (await agent("show", "free", "--json")).json<WithEvent>();
    expect("event" in free).toBe(false);
    const trimmed = await agent(
      "resume",
      "change",
      "--json",
      "--fields",
      "id,event",
    );
    expect(trimmed.code, trimmed.stderr).toBe(0);
    expect(Object.keys(trimmed.json<WithEvent>())).toEqual(["id", "event"]);
  });

  it("say so when the list no longer has the event", async () => {
    sandbox = await treeSandbox({ ...RULED, events: {} });
    const shown = (
      await as(sandbox, "agent")("show", "change", "--json")
    ).json<WithEvent>();
    expect(shown.event).toEqual({
      event: "landing",
      listed: false,
      description: null,
      rule: null,
      checked: false,
    });
  });

  it("print the wait, the event's line and the rule on the card", async () => {
    sandbox = await treeSandbox(RULED);
    for (const command of ["show", "resume"]) {
      const printed = await sandbox.runWith(
        { env: { ...PLAIN_TERMINAL_ENV, [ACTOR_ENV]: "agent" } },
        command,
        "change",
      );
      const lines = printed.stdout.split("\n");
      const field = (name: string) =>
        lines.find((line) => line.trimStart().startsWith(`${name} `))?.trim();
      expect(field("situation"), command).toMatch(
        /^situation +pending landing \(alice\) · started$/,
      );
      expect(field("waits"), command).toMatch(
        new RegExp(
          `^waits +for landing, by alice, since ${FIXTURE_TIME} \\(.+ ago\\)$`,
        ),
      );
      expect(field("event"), command).toMatch(
        /^event +a person merges the change$/,
      );
      expect(field("rule"), command).toMatch(
        /^rule +docs\/tasks-rules\.md \(absent here\)$/,
      );
    }
  });
});

interface Findings {
  ok: boolean;
  findings: Array<{
    severity: string;
    kind: string;
    task: string | null;
    message: string;
  }>;
}

describe("validate on a tree that declares events", () => {
  async function findingsOf(target: Sandbox): Promise<Findings> {
    const result = await as(target, "agent")("validate", "--json");
    expect(result.code, result.stdout).toBe(0);
    return result.json<Findings>();
  }

  it("warns about a rule whose file is absent here", async () => {
    sandbox = await treeSandbox(RULED);
    const missing = (await findingsOf(sandbox)).findings.filter(
      (finding) => finding.kind === "rule-missing",
    );
    expect(missing).toMatchObject([{ severity: "warning", task: null }]);
    expect(missing[0]!.message).toContain(
      "event landing names its rule as docs/tasks-rules.md",
    );
    await sandbox.write("docs/tasks-rules.md", "# Rules\n");
    expect(
      (await findingsOf(sandbox)).findings.map((finding) => finding.kind),
    ).not.toContain("rule-missing");
  });

  it("warns about a task that waits for an event the list no longer has, and about an actor the roster lacks", async () => {
    sandbox = await treeSandbox({
      actors: { alice: "maintainer", agent: null },
      events: { answer: "a person answers" },
      tasks: {
        change: { waits: { for: "landing", by: "alice" } },
        asked: { waits: { for: "answer", by: "carol" } },
        fine: { waits: { for: "answer", by: "alice" } },
      },
    });
    const report = await findingsOf(sandbox);
    expect(report.ok).toBe(true);
    expect(
      report.findings.map((finding) => [finding.kind, finding.task]),
    ).toEqual([
      ["unknown-actor", "asked"],
      ["unknown-event", "change"],
    ]);
    expect(report.findings[1]!.message).toContain(
      "waits for landing, which config.yml does not list under events: (it lists answer)",
    );
    expect(report.findings[0]!.message).toContain(
      "waits for answer on carol, who is not listed under actors:",
    );
  });

  it("warns about a wait on a task that is being worked or is resolved", async () => {
    sandbox = await treeSandbox({
      events: { landing: "merged" },
      tasks: {
        worked: {
          status: "IN_PROGRESS",
          claimed_by: "agent",
          state: true,
          waits: { for: "landing" },
        },
        closed: { status: "DONE", waits: { for: "landing" } },
        waiting: { waits: { for: "landing" } },
      },
      archived: { shelved: { status: "DONE", waits: { for: "landing" } } },
    });
    const stray = (await findingsOf(sandbox)).findings.filter(
      (finding) => finding.kind === "stray-wait",
    );
    expect(stray.map((finding) => [finding.severity, finding.task])).toEqual([
      ["warning", "closed"],
      ["warning", "shelved"],
      ["warning", "worked"],
    ]);
    expect(stray[0]!.message).toContain("a resolved task waits for nothing");
    expect(stray[1]!.message).toMatch(/^archived at .*shelved.*: is DONE/);
  });

  it("says nothing of waits in a tree that declares no events", async () => {
    sandbox = await treeSandbox({
      tasks: {
        change: {
          status: "DONE",
          extra: { waits: { for: "landing", by: "nobody-listed" } },
        },
      },
    });
    expect(
      (await findingsOf(sandbox)).findings.map((finding) => finding.kind),
    ).toEqual(["unknown-key"]);
  });
});

describe("init", () => {
  it("scaffolds a commented events example, and a tree that declares none", async () => {
    sandbox = await treeSandbox({});
    await fs.rm(sandbox.tasksDir, { recursive: true });
    const created = await as(sandbox, "alice")("init", "--no-skill", "--json");
    expect(created.code, created.stderr).toBe(0);
    const config = await sandbox.read(".tasks/config.yml");
    expect(config).toContain("\n# events:\n#   landing: alice commits");
    expect(config).not.toMatch(/^events:/m);
    // Nothing waits until the key is declared.
    await as(sandbox, "alice")("new", "task", "A task");
    const refused = await as(sandbox, "alice")(
      "wait",
      "task",
      "landing",
      "--json",
    );
    expect(refused.code).toBe(2);
    expect(refused.json<ErrorJson>().error.message).toContain(
      "declares no events",
    );
  });
});

describe("a wait that does not read", () => {
  it("makes its task malformed, and the rest of the tree reads on", async () => {
    sandbox = await treeSandbox(TREE);
    const file = ".tasks/partner/task.md";
    const text = await sandbox.read(file);
    await sandbox.write(file, text.replace(/^waits: .*$/m, "waits: soon"));

    const listed = await as(sandbox, "agent")("list", "--json");
    expect(listed.code, listed.stderr).toBe(0);
    const collection = listed.json<Rows>();
    expect(collection.tasks.map((task) => task.id)).not.toContain("partner");
    expect(collection.malformed).toHaveLength(1);
    expect(collection.malformed[0]!.message).toContain(
      "waits must be a mapping",
    );

    const validated = await as(sandbox, "agent")("validate", "--json");
    expect(validated.code).toBe(4);
    expect(
      validated
        .json<{ findings: Array<{ kind: string; task: string }> }>()
        .findings.filter((finding) => finding.kind === "malformed"),
    ).toMatchObject([{ task: "partner" }]);
  });

  it("is malformed when the key holds nothing, and the reports of the waits say a task could not be read", async () => {
    sandbox = await treeSandbox(TREE);
    const file = ".tasks/partner/task.md";
    const text = await sandbox.read(file);
    await sandbox.write(file, text.replace(/^waits: .*$/m, "waits:"));
    const agent = as(sandbox, "agent");

    const ready = await agent("ready", "--json");
    expect(ready.json<Rows>().tasks.map((task) => task.id)).not.toContain(
      "partner",
    );
    const events = await agent("events", "--json");
    expect(events.json<EventsJson>().malformed).toEqual([
      { path: expect.stringContaining("partner"), message: expect.any(String) },
    ]);
    const checked = await agent("events", "check", "--json");
    expect(checked.json<CheckJson>().malformed).toEqual(
      events.json<EventsJson>().malformed,
    );

    // Every text form says so in one line, the short one too.
    const unread =
      "! 1 task manifest could not be read, so whether it waits is unknown: tasks validate names it";
    for (const argv of [
      ["events"],
      ["events", "check"],
      ["events", "check", "--brief"],
    ]) {
      const printed = await sandbox.runWith(
        { env: { ...PLAIN_TERMINAL_ENV, [ACTOR_ENV]: "agent" } },
        ...argv,
      );
      expect(printed.code, argv.join(" ")).toBe(0);
      expect(
        printed.stdout.split("\n").filter((line) => line === unread),
        argv.join(" "),
      ).toHaveLength(1);
    }
  });

  it("stays a key of the project's own, whatever it holds, in a tree without events", async () => {
    sandbox = await treeSandbox({ tasks: { free: {} } });
    const file = ".tasks/free/task.md";
    const text = await sandbox.read(file);
    await sandbox.write(file, text.replace(/^status: .*$/m, "$&\nwaits:"));
    const agent = as(sandbox, "agent");
    const ready = await agent("ready", "--json");
    expect(ready.json<Rows>().tasks.map((task) => task.id)).toEqual(["free"]);
    expect(
      (await agent("events", "--json")).json<EventsJson>().malformed,
    ).toEqual([]);
  });
});
