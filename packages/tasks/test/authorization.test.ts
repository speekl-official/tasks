import { describe, expect, it } from "vitest";

import type { Verdict } from "../src/core/authorization.js";
import { actOf, judgeAuthorization } from "../src/core/authorization.js";
import type { Task } from "../src/core/task.js";
import { makeTask } from "../src/core/task.js";
import type { ClaimLiveness, Identity } from "../src/core/types.js";
import { TRANSITION_COMMANDS } from "../src/core/types.js";
import type { TaskSpec } from "./fixtures.js";
import { specFrontmatter } from "./fixtures.js";

function task(id: string, spec: TaskSpec = {}): Task {
  const slash = id.lastIndexOf("/");
  return makeTask({
    id,
    dir: `/repo/.tasks/${id}`,
    archived: false,
    parent: slash === -1 ? null : id.slice(0, slash),
    frontmatter: specFrontmatter(spec),
    body: `# ${id}\n`,
  });
}

const alice: Identity = { actor: "alice", via: null, session: "s1" };
const bob: Identity = { actor: "bob", via: null, session: "s2" };
const LIVE: ClaimLiveness = {
  liveness: "live",
  last_seen: "2026-01-01T00:00:00Z",
};
const ORPHANED: ClaimLiveness = {
  liveness: "orphaned",
  last_seen: "2026-01-01T00:00:00Z",
};
const UNKNOWN: ClaimLiveness = { liveness: "unknown", last_seen: null };

interface Case {
  identity?: Identity;
  claimed?: ClaimLiveness | null;
  ancestors?: Task[];
  owners?: string[];
  command?: string;
}

function judge(subject: Task, options: Case = {}): Verdict {
  return judgeAuthorization({
    task: subject,
    ancestors: options.ancestors ?? [],
    owners: options.owners ?? [],
    identity: options.identity ?? alice,
    claimed: options.claimed ?? null,
    shown: subject.id,
    command: options.command ?? "pause",
  });
}

function refused(verdict: Verdict) {
  expect(verdict.admitted).toBe(false);
  if (verdict.admitted) throw new Error("unreachable");
  return verdict;
}

describe("the words of a refusal", () => {
  it("says what each command does, never the command's name as a verb", () => {
    expect(
      Object.fromEntries(
        [...TRANSITION_COMMANDS, "state", "dep", "after", "edit"].map(
          (command) => [command, actOf(command)],
        ),
      ),
    ).toEqual({
      schedule: "schedule it",
      defer: "defer it",
      claim: "claim it",
      pause: "pause it",
      release: "release it",
      done: "close it",
      cancel: "cancel it",
      reopen: "reopen it",
      handoff: "hand it off",
      assign: "assign it",
      unassign: "unassign it",
      priority: "change its priority",
      wait: "put it on a wait",
      unwait: "end its wait",
      state: "write its state.md",
      dep: "change what it depends on",
      after: "change what it finishes after",
      edit: "edit it",
    });
    expect(actOf("delete")).toBe("delete it");
    expect(actOf("move")).toBe("move it");
    // A name of the prototype is no command.
    expect(actOf("constructor")).toBe("constructor it");
  });

  it("puts those words into both refusals", () => {
    const given = task("x", { assignee: "bob" });
    expect(refused(judge(given, { command: "priority" })).refusal.message).toBe(
      "x is assigned to bob: while no live session claims it, only bob or the assignee of an ancestor may change its priority. Pass --force to override.",
    );
    expect(
      refused(judge(given, { command: "done" })).refusal.message,
    ).toContain("may close it.");
    const claimed = task("x", {
      status: "IN_PROGRESS",
      claimed_by: "bob",
      claimed_session: "s2",
    });
    expect(
      refused(judge(claimed, { claimed: LIVE, command: "handoff" })).refusal
        .message,
    ).toContain("only its claimant may hand it off.");
    expect(
      refused(judge(claimed, { claimed: LIVE, command: "state" })).refusal
        .message,
    ).toContain("only its claimant may write its state.md.");
  });
});

describe("judgeAuthorization", () => {
  it("admits anyone to a task nobody claims or holds", () => {
    expect(judge(task("x"))).toEqual({ admitted: true, superseded: null });
  });

  it("admits the assignee and an ancestor's assignee, refuses others", () => {
    const held = task("epic/part", { assignee: "bob" });
    expect(judge(held, { identity: bob }).admitted).toBe(true);
    expect(
      judge(held, { ancestors: [task("epic", { assignee: "alice" })] })
        .admitted,
    ).toBe(true);

    const verdict = refused(judge(held, { command: "edit" }));
    expect(verdict.superseded).toBeNull();
    expect(verdict.refusal.exitCode).toBe(4);
    expect(verdict.refusal.message).toContain("only bob or the assignee");
    expect(verdict.refusal.message).toContain("may edit it");
    expect(verdict.refusal.details).toEqual({
      id: "epic/part",
      kind: "authorization",
      claimed_by: null,
      claimed_session: null,
      assignee: "bob",
      liveness: null,
    });
  });

  it("admits an owner of the tree to an assigned task, and names the owners in a refusal", () => {
    const given = task("epic/part", { assignee: "agent" });
    // Without owners alice is refused, as she always was.
    const plain = refused(judge(given, { command: "defer" }));
    expect(plain.refusal.message).toContain(
      "only agent or the assignee of an ancestor may defer it",
    );

    expect(judge(given, { owners: ["alice"] })).toEqual({
      admitted: true,
      superseded: null,
    });
    // Another person is refused as before, and learns who the owner is.
    const other = refused(
      judge(given, { identity: bob, owners: ["alice"], command: "defer" }),
    );
    expect(other.refusal.message).toContain(
      "only agent, the assignee of an ancestor or the owner of this tree (alice) may defer it",
    );
    expect(
      refused(judge(given, { identity: bob, owners: ["alice", "carol"] }))
        .refusal.message,
    ).toContain("or an owner of this tree (alice, carol)");
    // The details are the ones the refusal always carried.
    expect(other.refusal.details).toEqual({
      id: "epic/part",
      kind: "authorization",
      claimed_by: null,
      claimed_session: null,
      assignee: "agent",
      liveness: null,
    });
  });

  it("protects a live or unknown claim from an owner, and lets an owner past an orphaned one", () => {
    const claimed = task("x", {
      status: "IN_PROGRESS",
      claimed_by: "bob",
      claimed_session: "s2",
      assignee: "bob",
    });
    for (const liveness of [LIVE, UNKNOWN]) {
      const verdict = refused(
        judge(claimed, { claimed: liveness, owners: ["alice"] }),
      );
      expect(verdict.refusal.message).toContain("only its claimant may");
    }
    expect(judge(claimed, { claimed: ORPHANED, owners: ["alice"] })).toEqual({
      admitted: true,
      superseded: {
        id: "x",
        claimant: "bob",
        session: "s2",
        liveness: "orphaned",
        last_seen: ORPHANED.last_seen,
      },
    });
    // An owner's `claim` of live work is refused like anyone's.
    expect(
      refused(
        judge(claimed, { claimed: LIVE, owners: ["alice"], command: "claim" }),
      ).refusal.message,
    ).toContain("a claim on live work is refused");
  });

  it("admits the claimant from the claim's session and nobody else while the claim is live", () => {
    const claimed = task("x", {
      status: "IN_PROGRESS",
      claimed_by: "alice",
      claimed_session: "s1",
      assignee: "bob",
    });
    expect(judge(claimed, { claimed: LIVE })).toEqual({
      admitted: true,
      superseded: null,
    });

    const other = { ...alice, session: "s9" };
    for (const [identity, liveness] of [
      [other, LIVE],
      [bob, LIVE],
      [bob, UNKNOWN],
    ] as const) {
      const verdict = refused(
        judge(claimed, { identity, claimed: liveness, command: "move" }),
      );
      expect(verdict.refusal.message).toContain(
        "only its claimant may move it",
      );
      expect(verdict.refusal.details).toMatchObject({
        kind: "authorization",
        claimed_by: "alice",
        claimed_session: "s1",
        liveness: liveness.liveness,
      });
      // What a forced write records: the claim it went past.
      expect(verdict.superseded).toEqual({
        id: "x",
        claimant: "alice",
        session: "s1",
        liveness: liveness.liveness,
        last_seen: liveness.last_seen,
      });
    }
  });

  it("never lets `claim` pass as the claimant: another claim is a takeover or a refusal", () => {
    const claimed = task("x", {
      status: "IN_PROGRESS",
      claimed_by: "alice",
      claimed_session: null,
    });
    const verdict = refused(
      judge(claimed, { claimed: UNKNOWN, command: "claim" }),
    );
    expect(verdict.refusal.message).toContain(
      "a claim whose liveness cannot be judged is refused",
    );
    expect(
      judge(claimed, { claimed: ORPHANED, command: "claim" }).admitted,
    ).toBe(true);
  });

  it("passes an orphaned claim, records it, and still applies the assignee rule", () => {
    const orphaned = task("x", {
      status: "IN_PROGRESS",
      claimed_by: "bob",
      claimed_session: "s2",
      assignee: "bob",
    });
    const passed = {
      id: "x",
      claimant: "bob",
      session: "s2",
      liveness: "orphaned",
      last_seen: ORPHANED.last_seen,
    };
    const verdict = refused(judge(orphaned, { claimed: ORPHANED }));
    expect(verdict.refusal.message).toContain("is assigned to bob");
    expect(verdict.superseded).toEqual(passed);

    const free = task("x", {
      status: "IN_PROGRESS",
      claimed_by: "bob",
      claimed_session: "s2",
    });
    expect(judge(free, { claimed: ORPHANED })).toEqual({
      admitted: true,
      superseded: passed,
    });
  });

  it("records nobody when the claim fields name nobody", () => {
    const odd = task("x", { status: "IN_PROGRESS", claimed_by: null });
    expect(judge(odd, { claimed: ORPHANED })).toEqual({
      admitted: true,
      superseded: null,
    });
  });
});
