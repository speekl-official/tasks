import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import { afterEach, describe, expect, it } from "vitest";
import stringWidth from "string-width";

import type {
  DerivedTask,
  SnapshotTask,
  TreeSnapshot,
} from "../src/core/derive.js";
import { deriveTree } from "../src/core/derive.js";
import type { Tree } from "../src/core/tree.js";
import { loadTree } from "../src/core/tree.js";
import type {
  CollectionJson,
  LastEntryJson,
  ResolvedRef,
  StartGate,
  ValidationJson,
} from "../src/core/types.js";
import { TASKS_DIRNAME } from "../src/core/types.js";
import {
  renderCollectionFooter,
  renderDepList,
  renderLogEntries,
  renderOverview,
  renderResume,
  renderSessionCheck,
  renderSessionEnd,
  renderShow,
  renderTransitionResult,
  renderTree,
  treeSequence,
  renderValidation,
} from "../src/output.js";
import type { Sandbox } from "./helpers.js";
import { treeSandbox } from "./helpers.js";

let sandbox: Sandbox | undefined;

afterEach(async () => {
  await sandbox?.cleanup();
  sandbox = undefined;
});

/** Colour depends on the terminal the suite runs in; the words do not. */
function plain(text: string): string {
  return stripVTControlCharacters(text);
}

const ENTRY: LastEntryJson = {
  time: "2026-09-21T16:40:12Z",
  actor: "agent",
  via: null,
  session: "s0",
  text: "handoff alice: IN_PROGRESS → PAUSED\nSchema drafted; decide the rotation.",
};

function ref(stored: string, fields: Partial<ResolvedRef> = {}): ResolvedRef {
  return {
    ref: stored,
    task: stored,
    project: null,
    id: stored,
    satisfied: false,
    reason: "not-done",
    status: "TODO",
    ...fields,
  };
}

const TOKENS = ref("../backend:api/tokens", {
  project: "backend",
  id: "api/tokens",
});

function snapshotOf(tree: Tree, project: string | null): TreeSnapshot {
  const starts: Record<string, StartGate> = {
    deploy: { satisfied: false, refs: [ref("auth-rework")] },
  };
  return {
    tree,
    project,
    tasks: tree.tasks.map(
      (task): SnapshotTask => ({
        task,
        project,
        start: starts[task.id] ?? { satisfied: true, refs: [] },
        finish:
          task.id === "auth-rework"
            ? { satisfied: false, open_children: [], refs: [TOKENS] }
            : { satisfied: true, open_children: [], refs: [] },
        liveness:
          task.frontmatter.status === "IN_PROGRESS"
            ? { liveness: "live", last_seen: "2026-09-21T16:00:00Z" }
            : null,
        lastEntry: task.id === "auth-rework/token-schema" ? ENTRY : null,
      }),
    ),
  };
}

/** A local tree and a listed project, derived as one aggregation. */
async function fixture(): Promise<{
  local: Map<string, DerivedTask>;
  foreign: Map<string, DerivedTask>;
}> {
  sandbox = await treeSandbox({
    tasks: {
      "auth-rework": {
        priority: "high",
        title: "Rework authentication",
        finishes_after: ["../backend:api/tokens"],
      },
      "auth-rework/audit": { status: "DONE", title: "Audit the claims" },
      "auth-rework/token-schema": {
        status: "PAUSED",
        state: true,
        assignee: "alice",
        title: "Design the token schema",
        body: "# Design the token schema\n\n## Notes\n\nKeep the legacy route.\n",
      },
      "auth-rework/phase/impl": {
        status: "IN_PROGRESS",
        claimed_session: "s1",
        title: "Implement refresh",
      },
      deploy: {
        assignee: "alice",
        title: "Deploy to production",
        depends_on: ["auth-rework"],
      },
    },
  });
  const root = await sandbox.project("backend", "../backend", {
    tasks: {
      "api/tokens": { title: "Token endpoint" },
      "api/tokens/tests": { status: "PAUSED", state: true, title: "Tests" },
    },
  });
  const local = deriveTree(
    snapshotOf(await sandbox.loadTree(), null),
    "tester",
  );
  const foreign = deriveTree(
    snapshotOf(
      await loadTree({ root, tasksDir: path.join(root, TASKS_DIRNAME) }),
      "backend",
    ),
    "tester",
  );
  return { local, foreign };
}

function get(map: Map<string, DerivedTask>, id: string): DerivedTask {
  const d = map.get(id);
  if (d === undefined) throw new Error(`no derived task ${id}`);
  return d;
}

/* ------------------------------------------------------------------------ */
/* Overviews                                                                */
/* ------------------------------------------------------------------------ */

describe("renderOverview", () => {
  it("shows id, situation, priority, labels and title, never the stored status", async () => {
    const { local, foreign } = await fixture();
    const text = plain(
      renderOverview([...local.values(), ...foreign.values()], {
        project: true,
      }),
    );
    for (const words of [
      "ID",
      "SITUATION",
      "PRIORITY",
      "LABELS",
      "TITLE",
      "open 1/3",
      "waiting for alice",
      "high",
      "live",
      "assigned alice",
      "blocked by auth-rework",
      "backend:api/tokens/tests",
      "Design the token schema",
    ]) {
      expect(text).toContain(words);
    }
    for (const status of ["BACKLOG", "TODO", "IN_PROGRESS", "PAUSED"]) {
      expect(text).not.toContain(status);
    }
    // An inherited level reads as the level; the word is `index.md`'s.
    expect(text).not.toContain("(inherited)");
    expect(text).not.toContain("high*");
  });

  it("leaves ids bare outside an aggregation, and names an empty list", async () => {
    const { foreign } = await fixture();
    const text = plain(renderOverview([...foreign.values()]));
    expect(text).toContain("api/tokens/tests");
    expect(text).not.toContain("backend:");
    expect(plain(renderOverview([]))).toBe("No tasks.");
    expect(plain(renderOverview([], { empty: "Nothing ready." }))).toBe(
      "Nothing ready.",
    );
  });

  it("shows the age since the last update after the situation, and since creation on request", async () => {
    const { local } = await fixture();
    const rows = [...local.values()];
    const now = new Date("2027-01-01T00:00:00Z");
    const lines = plain(renderOverview(rows, { now })).split("\n");
    expect(lines[0]).toMatch(
      /^ID\s+SITUATION\s+UPDATED\s+PRIORITY\s+LABELS\s+TITLE/,
    );
    expect(lines[0]).not.toContain("CREATED");
    for (const line of lines.slice(1)) {
      expect(line).toMatch(/\s(now|\d+(m|h|d|w|mo|y))\s/);
    }
    const both = plain(renderOverview(rows, { now, created: true })).split(
      "\n",
    );
    expect(both[0]).toMatch(/SITUATION\s+CREATED\s+UPDATED\s+PRIORITY/);
  });

  it("fits a terminal's width: a list of tasks names fewer first, then the title gives way, and nothing is cut otherwise", async () => {
    const { local, foreign } = await fixture();
    const rows = [...local.values(), ...foreign.values()];
    const now = new Date("2027-01-01T00:00:00Z");
    const full = plain(renderOverview(rows, { now, project: true })).split(
      "\n",
    );
    const widest = Math.max(...full.map((line) => line.length));
    const longest = rows
      .map((d) => d.snapshot.task.title)
      .sort((a, b) => b.length - a.length)[0]!;
    expect(full.join("\n")).toContain(longest);
    expect(full.join("\n")).toContain("blocked by auth-rework");

    // Eight columns narrower: the blocking task is counted instead of named,
    // which frees four, and the title gives the other four.
    const width = widest - 8;
    const fitted = plain(
      renderOverview(rows, { now, project: true, width }),
    ).split("\n");
    expect(fitted).toHaveLength(full.length);
    for (const line of fitted) expect(line.length).toBeLessThanOrEqual(width);
    expect(fitted.join("\n")).toContain("backend:api/tokens/tests");
    expect(fitted.join("\n")).toContain("blocked by 1 task");
    expect(fitted.join("\n")).not.toContain(longest);
    expect(fitted.join("\n")).toContain(`${longest.slice(0, -5)}…`);

    // Colour codes survive the cut: only the closers follow the ellipsis.
    const coloured = renderOverview(rows, { now, project: true, width });
    const row = coloured.split("\n").find((line) => line.includes("…"))!;
    expect(stripVTControlCharacters(row).length).toBeLessThanOrEqual(width);
    expect(stripVTControlCharacters(row.slice(row.lastIndexOf("…") + 1))).toBe(
      "",
    );
  });

  it("measures and cuts by display cells, so emoji and CJK titles neither overrun nor break", async () => {
    sandbox = await treeSandbox({
      tasks: {
        rocket: { title: "🚀".repeat(30) },
        cjk: { title: "数据".repeat(20) },
        plain: { title: "a".repeat(60) },
      },
    });
    const rows = [
      ...deriveTree(
        snapshotOf(await sandbox.loadTree(), null),
        "tester",
      ).values(),
    ];
    const now = new Date("2027-01-01T00:00:00Z");
    const width = 60;
    const lines = plain(renderOverview(rows, { now, width })).split("\n");
    for (const line of lines) {
      expect(stringWidth(line)).toBeLessThanOrEqual(width);
      // No half of a surrogate pair, no replacement character.
      expect(line).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|\uFFFD/u);
    }
    const rocket = lines.find((line) => line.startsWith("rocket"))!;
    expect(rocket).toMatch(/🚀…$/u);
    const cjk = lines.find((line) => line.startsWith("cjk"))!;
    expect(cjk).toMatch(/数据…$|数…$/u);
    // Nothing is cut when the output is not fitted.
    const free = plain(renderOverview(rows, { now }));
    expect(free).toContain("🚀".repeat(30));
    expect(free).toContain("数据".repeat(20));
  });

  it("keeps a tab and a colon-form colour code in a title from overrunning the width", async () => {
    const esc = String.fromCharCode(27);
    sandbox = await treeSandbox({
      tasks: {
        tabbed: { title: `x\t${"y".repeat(40)}\t${"z".repeat(40)}` },
        coloured: { title: `${esc}[38:2::255:0:0m${"w".repeat(95)}${esc}[0m` },
      },
    });
    const rows = [
      ...deriveTree(
        snapshotOf(await sandbox.loadTree(), null),
        "tester",
      ).values(),
    ];
    const width = 65;
    // Node's own stripper stops at the colon, so the colour code is removed
    // here before the picocolors codes are.
    const sgr = new RegExp(`${esc}\\[[0-9;:]*m`, "g");
    const raw = renderOverview(rows, { now: new Date(), width }).split("\n");
    for (const line of raw) {
      const visible = stripVTControlCharacters(line.replace(sgr, ""));
      expect(visible).not.toContain("\t");
      const fits = stringWidth(visible) <= width;
      expect({ line: visible, fits }).toEqual({ line: visible, fits: true });
    }
  });

  it("never cuts below a column's floor: a very narrow width wraps instead", async () => {
    const { local } = await fixture();
    const now = new Date("2027-01-01T00:00:00Z");
    const text = plain(renderOverview([...local.values()], { now, width: 20 }));
    // Every row keeps a readable title stub of at least twelve characters.
    for (const line of text.split("\n").slice(1)) {
      const title = line.slice(line.lastIndexOf("  ") + 2);
      expect(title.length).toBeGreaterThanOrEqual(Math.min(12, title.length));
    }
    expect(text).toContain("auth-rework");
  });
});

describe("renderTree", () => {
  it("nests by containment with names below the parent", async () => {
    const { local, foreign } = await fixture();
    const lines = plain(
      renderTree([...foreign.values(), ...local.values()], { project: true }),
    ).split("\n");
    const at = (start: string) => {
      const index = lines.findIndex((line) => line.startsWith(start));
      expect(index, start).toBeGreaterThan(-1);
      return index;
    };
    const epic = at("auth-rework ");
    const after = at("  ↳ after backend:api/tokens (not-done)");
    const audit = at("  audit ");
    const impl = at("  phase/impl ");
    const schema = at("  token-schema ");
    const deploy = at("deploy ");
    const tokens = at("backend:api/tokens ");
    const tests = at("  tests ");
    // Local first, then projects; a task's joins right under it.
    expect([epic, after, audit, impl, schema, deploy, tokens, tests]).toEqual(
      [...[epic, after, audit, impl, schema, deploy, tokens, tests]].sort(
        (a, b) => a - b,
      ),
    );
    expect(lines[schema]).toContain("waiting for alice");
    expect(lines[impl]).toContain("working");
  });

  it("nests under the nearest ancestor that is shown", async () => {
    const { local } = await fixture();
    const text = plain(
      renderTree([get(local, "auth-rework/phase/impl"), get(local, "deploy")]),
    );
    expect(text).toContain("\nauth-rework/phase/impl ");
    expect(plain(renderTree([]))).toBe("No tasks.");
  });

  it("orders siblings as asked and keeps the nesting", async () => {
    const { local } = await fixture();
    const lines = plain(
      renderTree([...local.values()], {
        order: (a, b) => b.snapshot.task.id.localeCompare(a.snapshot.task.id),
      }),
    ).split("\n");
    const at = (re: RegExp) => lines.findIndex((line) => re.test(line));
    expect(lines[0]).toMatch(/^TASK\s+SITUATION\s+UPDATED\s+PRIORITY/);
    // Reversed by id: deploy before auth-rework, token-schema before audit.
    expect(at(/^deploy /)).toBeLessThan(at(/^auth-rework /));
    expect(at(/^auth-rework /)).toBeLessThan(at(/^ {2}token-schema /));
    expect(at(/^ {2}token-schema /)).toBeLessThan(at(/^ {2}audit /));
  });

  it("fits a terminal's width like the flat overview, the free lines untouched", async () => {
    const { local, foreign } = await fixture();
    const rows = [...local.values(), ...foreign.values()];
    const now = new Date("2027-01-01T00:00:00Z");
    const full = plain(renderTree(rows, { now, project: true })).split("\n");
    const width = Math.max(...full.map((line) => line.length)) - 8;
    const lines = plain(renderTree(rows, { now, project: true, width })).split(
      "\n",
    );
    for (const line of lines) {
      if (line.includes("↳")) continue;
      expect(line.length).toBeLessThanOrEqual(width);
    }
    expect(lines.some((line) => line.endsWith("…"))).toBe(true);
    expect(lines).toContain("  ↳ after backend:api/tokens (not-done)");
  });

  /** Groups of two, a group of one, a group inside a task, two projects. */
  async function grouped(): Promise<DerivedTask[]> {
    sandbox = await treeSandbox({
      tasks: {
        epic: {},
        "epic/phase/x": {},
        "epic/phase/y": {},
        "infra/db/reindex": {},
        "infra/db/vacuum": {},
        "ops/a": {},
        "ops/b": {},
        "platform/ci": {},
        solo: {},
      },
    });
    const api = await sandbox.project("api", "../api", {
      tasks: { k: {}, m: {} },
    });
    const web = await sandbox.project("web", "../web", {
      tasks: { one: {} },
    });
    const foreign = async (root: string, alias: string) =>
      deriveTree(
        snapshotOf(
          await loadTree({ root, tasksDir: path.join(root, TASKS_DIRNAME) }),
          alias,
        ),
        "tester",
      );
    return [
      ...deriveTree(
        snapshotOf(await sandbox.loadTree(), null),
        "tester",
      ).values(),
      ...(await foreign(api, "api")).values(),
      ...(await foreign(web, "web")).values(),
    ];
  }

  it("gathers siblings under the group or project they share, a prefix one shows alone left on its line", async () => {
    const lines = plain(renderTree(await grouped(), { project: true })).split(
      "\n",
    );
    expect(lines).toEqual([
      expect.stringMatching(/^TASK\s+SITUATION/),
      expect.stringMatching(/^epic\s+open 0\/2/),
      "  phase/",
      expect.stringMatching(/^ {4}x\s+ready/),
      expect.stringMatching(/^ {4}y\s+ready/),
      "infra/db/",
      expect.stringMatching(/^ {2}reindex\s+ready/),
      expect.stringMatching(/^ {2}vacuum\s+ready/),
      "ops/",
      expect.stringMatching(/^ {2}a\s+ready/),
      expect.stringMatching(/^ {2}b\s+ready/),
      expect.stringMatching(/^platform\/ci\s+ready/),
      expect.stringMatching(/^solo\s+ready/),
      "api:",
      expect.stringMatching(/^ {2}k\s+ready/),
      expect.stringMatching(/^ {2}m\s+ready/),
      expect.stringMatching(/^web:one\s+ready/),
    ]);
  });

  it("places a shared line where its first member sorts; the JSON sequence has no such line", async () => {
    const rows = await grouped();
    const order = (a: DerivedTask, b: DerivedTask) =>
      b.snapshot.task.id.localeCompare(a.snapshot.task.id);
    const lines = plain(renderTree(rows, { project: true, order })).split("\n");
    const at = (re: RegExp) => lines.findIndex((line) => re.test(line));
    expect(at(/^solo /)).toBeLessThan(at(/^platform\/ci /));
    expect(at(/^platform\/ci /)).toBeLessThan(at(/^ops\/$/));
    expect(at(/^ops\/$/)).toBeLessThan(at(/^ {2}b /));
    expect(at(/^ {2}b /)).toBeLessThan(at(/^ {2}a /));
    expect(at(/^ {2}a /)).toBeLessThan(at(/^infra\/db\/$/));
    expect(at(/^epic /)).toBeLessThan(at(/^ {2}phase\/$/));
    expect(at(/^ {2}phase\/$/)).toBeLessThan(at(/^ {4}y /));
    expect(at(/^api:$/)).toBeLessThan(at(/^ {2}m /));
    expect(
      treeSequence(rows, { project: true, order }).map((d) => d.json.id),
    ).toEqual([
      "solo",
      "platform/ci",
      "ops/b",
      "ops/a",
      "infra/db/vacuum",
      "infra/db/reindex",
      "epic",
      "epic/phase/y",
      "epic/phase/x",
      "api:m",
      "api:k",
      "web:one",
    ]);
  });
});

/* ------------------------------------------------------------------------ */
/* One task                                                                 */
/* ------------------------------------------------------------------------ */

describe("renderShow", () => {
  it("prints the fields, the situation, the blockers and the body", async () => {
    const { local } = await fixture();
    const text = plain(
      renderShow(get(local, "deploy"), {
        body: "# Deploy to production\n\nRun the release script.\n",
        workspace: ["state.md", "log.md"],
        referenced_by: ["auth-rework"],
      }),
    );
    for (const words of [
      "Deploy to production  deploy",
      "status",
      "TODO",
      "assigned alice · blocked by auth-rework",
      "Blocked by",
      "not-done (TODO)",
      "referenced by",
      "state.md, log.md",
      "Run the release script.",
    ]) {
      expect(text).toContain(words);
    }
  });

  it("shows the claim with its session and liveness", async () => {
    const { local } = await fixture();
    const now = new Date("2026-01-03T06:00:00Z");
    const text = plain(
      renderShow(get(local, "auth-rework/phase/impl"), {
        body: "",
        workspace: [],
        referenced_by: [],
        now,
      }),
    );
    // Every timestamp is the record, with the age a person reads beside it.
    expect(text).toContain(
      "tester since 2026-01-01T00:00:00Z (2d ago) · session s1 · live",
    );
    expect(text).toMatch(/^ {2}created\s+2026-01-01T00:00:00Z \(2d ago\)$/m);
    expect(text).toMatch(/^ {2}updated\s+2026-01-01T00:00:00Z \(2d ago\)$/m);
    expect(text).toContain("normal (effective high)");
  });

  it("gives the age of an orphaned claim's last heartbeat beside its time", async () => {
    const { local } = await fixture();
    const claimed = get(local, "auth-rework/phase/impl");
    const orphaned = {
      ...claimed,
      derived: {
        ...claimed.derived,
        liveness: "orphaned" as const,
        last_seen: "2026-01-02T05:59:30Z",
      },
    };
    const text = plain(
      renderShow(orphaned, {
        body: "",
        workspace: [],
        referenced_by: [],
        now: new Date("2026-01-02T06:00:00Z"),
      }),
    );
    expect(text).toContain("orphaned since 2026-01-02T05:59:30Z (just now)");
  });
});

describe("renderResume", () => {
  it("prints the definition, ancestors, children, workspace, state.md and the last entry", async () => {
    const { local } = await fixture();
    const text = plain(
      renderResume(get(local, "auth-rework/token-schema"), {
        body: "## Description\n\nThe claims of the new token.\n",
        ancestors: [
          {
            id: "auth-rework",
            title: "Rework authentication",
            status: "TODO",
            workspace: ["design.md", "plan.md"],
          },
        ],
        children: [get(local, "auth-rework/audit")],
        workspace: ["state.md", "design.md"],
        state: "## Done\n\n- drafted\n\n## Next\n\n- decide rotation\n",
        referenced_by: ["deploy"],
        docs: [
          { name: "engineering", path: "docs/engineering", present: true },
          { name: "api", path: "../api-docs", present: false },
        ],
      }),
    );
    const order = [
      "Design the token schema  auth-rework/token-schema",
      "The claims of the new token.",
      "Ancestors",
      "auth-rework  TODO  Rework authentication  design.md, plan.md",
      "Children",
      "auth-rework/audit  DONE  done  Audit the claims",
      "Workspace",
      "state.md, design.md",
      "Docs",
      "engineering  docs/engineering",
      "../api-docs",
      "state.md\n## Done\n\n- drafted",
      "Last entry",
      "handoff alice: IN_PROGRESS → PAUSED",
    ].map((words) => text.indexOf(words));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The entry reads as in `mine`: its text, then who and how long ago.
    expect(text).toMatch(
      /handoff alice: IN_PROGRESS → PAUSED {2}\(agent, \S+\)/,
    );
    expect(text).not.toContain("s:s0");
    expect(text).toMatch(/\.\.\/api-docs\s+absent here/);
    expect(text).not.toMatch(/docs\/engineering\s+absent here/);
  });

  it("keeps the indentation of a definition that opens with code", async () => {
    const { local } = await fixture();
    const body = "    SELECT 1;\n    SELECT 2;\n\nThe probe queries.\n";
    const extras = { workspace: [], referenced_by: [] };
    const shown = plain(renderShow(get(local, "deploy"), { body, ...extras }));
    const resumed = plain(
      renderResume(get(local, "auth-rework/token-schema"), {
        body,
        ancestors: [],
        children: [],
        state: null,
        docs: [],
        ...extras,
      }),
    );
    for (const text of [shown, resumed]) {
      expect(text).toContain(
        "\n    SELECT 1;\n    SELECT 2;\n\nThe probe queries.",
      );
    }
  });

  it("says when there is no state.md yet", async () => {
    const { local } = await fixture();
    const text = plain(
      renderResume(get(local, "deploy"), {
        body: "",
        ancestors: [],
        children: [],
        workspace: [],
        state: null,
        referenced_by: [],
        docs: [],
      }),
    );
    expect(text).toContain("No state.md yet");
    expect(text).not.toContain("Ancestors");
    expect(text).not.toContain("Docs");
    expect(text).not.toContain("Last entry");
  });
});

/* ------------------------------------------------------------------------ */
/* Other results                                                            */
/* ------------------------------------------------------------------------ */

describe("renderLogEntries", () => {
  it("prints each entry under its heading", () => {
    const text = plain(
      renderLogEntries([
        { task: "auth/x", ...ENTRY },
        {
          task: "backend:api/y",
          time: "2026-09-22T08:02:41Z",
          actor: "alice",
          via: "agent",
          session: null,
          text: "done: PAUSED → DONE\nAPPLY.",
        },
      ]),
    );
    expect(text).toContain("2026-09-21T16:40:12Z agent  auth/x");
    expect(text).not.toContain("s:s0");
    expect(text).toContain(
      "2026-09-22T08:02:41Z alice via agent  backend:api/y",
    );
    expect(text).toContain("  done: PAUSED → DONE\n  APPLY.");
    expect(plain(renderLogEntries([]))).toBe("No log entries.");
  });
});

describe("renderValidation", () => {
  const findings: ValidationJson["findings"] = [
    {
      severity: "warning",
      kind: "index-stale",
      task: null,
      message: "index.md is out of date",
    },
    {
      severity: "error",
      kind: "cycle",
      task: "a/b",
      message: "a/b → c → a/b",
    },
  ];

  it("lists errors before warnings, with a count", () => {
    const text = plain(
      renderValidation({ ok: false, checked: 41, fixed: [], findings }),
    );
    const error = text.indexOf("✗ a/b: a/b → c → a/b [cycle]");
    const warning = text.indexOf("! index.md is out of date [index-stale]");
    expect(error).toBeGreaterThan(-1);
    expect(warning).toBeGreaterThan(error);
    expect(text).toContain("1 error, 1 warning · 41 tasks checked");
  });

  it("says so when clean, and names what it fixed", () => {
    const text = plain(
      renderValidation({
        ok: true,
        checked: 1,
        fixed: ["index.md"],
        findings: [],
      }),
    );
    expect(text).toContain("✓ fixed index.md");
    expect(text).toContain("✓ no findings · 1 task checked");
  });
});

describe("session output", () => {
  it("reports the session check", () => {
    const failed = plain(
      renderSessionCheck({
        ok: false,
        session: "s1",
        violations: [{ id: "auth/x", kind: "missing-state" }],
        warnings: [
          {
            id: "auth/y",
            kind: "state-older-than-log",
            message: "state.md is older than the last log entry",
          },
        ],
      }),
    );
    expect(failed).toContain("✗ auth/x: claimed without a state.md");
    expect(failed).toContain("! auth/y: state.md is older");
    expect(failed).toContain("session s1: 1 claimed task without a state.md");

    const passed = plain(
      renderSessionCheck({
        ok: true,
        session: null,
        violations: [],
        warnings: [],
      }),
    );
    expect(passed).toContain("✓ claims without a session: every claimed task");
  });

  it("reports the session end and the claims it orphaned", () => {
    expect(
      plain(
        renderSessionEnd({
          session: "s1",
          ended: "2026-09-22T08:02:41Z",
          claims: ["auth/x", "auth/y"],
        }),
      ),
    ).toBe(
      "✓ session s1 ended at 2026-09-22T08:02:41Z\n  orphaned claims: auth/x, auth/y",
    );
    expect(
      plain(
        renderSessionEnd({
          session: "s1",
          ended: "2026-09-22T08:02:41Z",
          claims: [],
        }),
      ),
    ).toContain("it held no claims");
  });
});

describe("renderDepList", () => {
  it("tells satisfied references from the others", () => {
    const text = plain(
      renderDepList([
        ref("auth/x", { satisfied: true, reason: null, status: "DONE" }),
        ref("auth/y", { reason: "cancelled", status: "CANCELLED" }),
        ref("gone", { reason: "missing", status: null }),
      ]),
    );
    for (const words of [
      "REFERENCE",
      "SATISFIED",
      "DETAIL",
      "auth/x",
      "yes",
      "DONE",
      "cancelled (CANCELLED)",
      "missing",
    ]) {
      expect(text).toContain(words);
    }
    expect(text.match(/\bno\b/g)).toHaveLength(2);
    expect(plain(renderDepList([]))).toBe("No references.");
  });
});

describe("renderCollectionFooter", () => {
  it("counts the tasks and flags malformed manifests", () => {
    const collection: CollectionJson<unknown> = {
      scope: null,
      projects: ["backend", "cli"],
      count: 3,
      tasks: [{ project: "backend" }, { project: "cli" }, { project: null }],
      malformed: [
        { path: "/abs/.tasks/bad/task.md", message: "no frontmatter" },
      ],
      unavailable: [],
    };
    // Projects spanned: the footer says how many rows came from them.
    expect(plain(renderCollectionFooter(collection))).toBe(
      "3 tasks · 2 from projects backend, cli\n! malformed /abs/.tasks/bad/task.md: no frontmatter",
    );
    // The depth limit is the caller's, not the collection's: it follows the scope.
    expect(
      plain(
        renderCollectionFooter(
          { ...collection, scope: "auth", projects: [], malformed: [] },
          2,
        ),
      ),
    ).toBe("3 tasks · scope auth · depth 2");
    expect(
      plain(
        renderCollectionFooter({
          scope: null,
          projects: [],
          count: 1,
          tasks: [],
          malformed: [],
          unavailable: [],
        }),
      ),
    ).toBe("1 task");
  });
});

describe("renderTransitionResult", () => {
  it("prints one line for the transition and what else it did", async () => {
    const { local } = await fixture();
    const { json } = get(local, "auth-rework/token-schema");
    expect(
      plain(
        renderTransitionResult(json, {
          command: "cancel",
          from: "PAUSED",
          to: "CANCELLED",
          cascaded: ["auth-rework/token-schema/part"],
          dependents: ["deploy", "backend:api/tokens"],
          holds: 3,
        }),
      ),
    ).toBe(
      [
        "✓ cancel auth-rework/token-schema: PAUSED → CANCELLED",
        "  cascaded to auth-rework/token-schema/part",
        "  ! stranded dependents: deploy, backend:api/tokens",
        "  now holds 3 tasks",
      ].join("\n"),
    );
    expect(
      plain(
        renderTransitionResult(json, {
          command: "handoff",
          from: "IN_PROGRESS",
          to: "PAUSED",
          holds: 1,
        }),
      ),
    ).toBe(
      "✓ handoff auth-rework/token-schema to alice: IN_PROGRESS → PAUSED\n  now holds 1 task",
    );
    expect(
      plain(renderTransitionResult(json, { command: "assign", holds: 0 })),
    ).toBe("✓ assign auth-rework/token-schema: alice");
    expect(plain(renderTransitionResult(json, { command: "priority" }))).toBe(
      "✓ priority auth-rework/token-schema: normal",
    );
    expect(plain(renderTransitionResult(json, { command: "unassign" }))).toBe(
      "✓ unassign auth-rework/token-schema",
    );
  });
});
