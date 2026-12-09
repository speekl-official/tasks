import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildCli } from "../src/cli.js";
import type { Candidate } from "../src/core/completion.js";
import {
  COMMAND_ARGUMENTS,
  SHELLS,
  lineWords,
  readWords,
  shellWords,
} from "../src/core/completion.js";
import { readSession } from "../src/core/sessions.js";
import { HELP_GROUPS } from "../src/help.js";
import type { TreeSpec } from "./fixtures.js";
import type { CliResult, Sandbox } from "./helpers.js";
import { makeSandbox, treeSandbox } from "./helpers.js";
import { treeFiles } from "./transitions-support.js";

/**
 * What a shell is offered when Tab is pressed: `tasks completion candidates
 * -- <words…>`, the call every completion script makes.
 */

let sandbox: Sandbox;

afterEach(async () => {
  await sandbox?.cleanup();
});

const TREE: TreeSpec = {
  actors: { alice: "maintainer", tester: null, agent: "the coding agent" },
  projects: {},
  groups: ["empty"],
  tasks: {
    "ops/payments/refund-round": { title: "Round refunds" },
    "ops/payments/chargeback": { status: "BACKLOG", title: "Chargebacks" },
    "ops/ledger/refund-round": { title: "Reconcile rounding" },
    "ops/ledger/close-export": { assignee: "zed", title: "Export the close" },
    "billing/proration": { status: "DONE", title: "Prorate upgrades" },
    "billing/tax-ids": { status: "CANCELLED", title: "Validate tax ids" },
    refund: { title: "A task named like a suffix" },
  },
  archived: {
    "old/shipped": { status: "DONE", title: "Shipped long ago" },
  },
};

/** The values offered for the words typed after `tasks`. */
async function offered(...words: string[]): Promise<string[]> {
  const result = await sandbox.run("completion", "candidates", "--", ...words);
  expect(result.code).toBe(0);
  expect(result.stderr).toBe("");
  return result.stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => line.split("\t")[0]!);
}

async function candidates(result: Promise<CliResult>): Promise<Candidate[]> {
  return (await result).json<{ candidates: Candidate[] }>().candidates;
}

describe("completion candidates: commands and options", () => {
  it("offers the commands in the order of the help, each with its line", async () => {
    sandbox = await treeSandbox(TREE);
    const result = await sandbox.run("completion", "candidates", "--", "");
    const lines = result.stdout.trimEnd().split("\n");
    // A subcommand with a line of its own (`events check`) is offered after
    // its command, not here.
    const grouped = HELP_GROUPS.flatMap((group) =>
      group.commands
        .filter(([name]) => !name.includes(" "))
        .map(([name, line]) => `${name}\t${line}`),
    );
    expect(lines).toEqual(grouped);
    expect(await offered("sh")).toEqual(["show"]);
    expect(await offered("re")).toEqual([
      "ready",
      "resume",
      "reopen",
      "release",
      "restore",
      "reindex",
    ]);
  });

  it("offers the subcommands of a group, and the shells of completion", async () => {
    sandbox = await treeSandbox(TREE);
    expect(await offered("dep", "")).toEqual(["add", "rm", "list"]);
    // `events` lists by itself and has one subcommand, with the help's line.
    const events = await sandbox.run(
      "completion",
      "candidates",
      "--",
      "events",
      "",
    );
    expect(events.stdout.trimEnd()).toBe(
      "check\task the project which of them have happened",
    );
    expect(await offered("skill", "")).toEqual(["install"]);
    // The scripts' own call is not something a person completes.
    expect(await offered("completion", "")).toEqual([...SHELLS]);
  });

  it("offers a command's options and the program's, once each", async () => {
    sandbox = await treeSandbox(TREE);
    expect(await offered("list", "--b")).toEqual(["--blocked", "--backlog"]);
    const all = await offered("defer", "x", "--");
    expect(all).toEqual(
      expect.arrayContaining([
        "--dry-run",
        "--message",
        "--force",
        "--json",
        "--dir",
        "--as",
        "--session",
        "--help",
      ]),
    );
    expect(new Set(all).size).toBe(all.length);
    expect(await offered("--s")).toEqual(["--session"]);
  });

  it("answers in JSON with a value and what to say of it", async () => {
    sandbox = await treeSandbox(TREE);
    expect(
      await candidates(
        sandbox.run("completion", "candidates", "--json", "--", "sho"),
      ),
    ).toEqual([
      { value: "show", description: "one task: its fields and its definition" },
    ]);
    expect(
      await candidates(
        sandbox.run(
          "completion",
          "candidates",
          "--json",
          "--",
          "show",
          "ops/payments/r",
        ),
      ),
    ).toEqual([
      { value: "ops/payments/refund-round", description: "Round refunds" },
    ]);
  });
});

describe("completion candidates: task ids as the command line takes them", () => {
  it("offers full ids for what is typed from the start, open tasks for most commands", async () => {
    sandbox = await treeSandbox(TREE);
    const open = [
      "ops/ledger/close-export",
      "ops/ledger/refund-round",
      "ops/payments/chargeback",
      "ops/payments/refund-round",
      "refund",
    ];
    for (const command of ["show", "done", "claim", "edit", "note", "log"]) {
      expect(await offered(command, ""), command).toEqual(open);
    }
    expect(await offered("defer", "ops/l")).toEqual([
      "ops/ledger/close-export",
      "ops/ledger/refund-round",
    ]);
  });

  it("offers the shortest last names that resolve to one task, and never an ambiguous one", async () => {
    sandbox = await treeSandbox(TREE);
    // `chargeback` and `close-export` are unique as last names.
    expect(await offered("show", "ch")).toEqual(["chargeback"]);
    expect(await offered("show", "cl")).toEqual(["close-export"]);
    // Two tasks end with `refund-round`: only a longer name tells them apart.
    expect(await offered("show", "refund-")).toEqual([]);
    expect(await offered("show", "ledger/r")).toEqual(["ledger/refund-round"]);
    expect(await offered("show", "payments/")).toEqual([
      "payments/chargeback",
      "payments/refund-round",
    ]);
    // `refund` is a task of its own: the full id wins, as it does when typed.
    expect(await offered("show", "refun")).toEqual(["refund"]);
    // Every name offered is one the command line takes.
    for (const name of ["chargeback", "ledger/refund-round", "refund"]) {
      expect((await sandbox.run("show", name, "--json")).code, name).toBe(0);
    }
  });

  it("offers resolved tasks to reopen and archive, and archive entries to restore, purge and --archived", async () => {
    sandbox = await treeSandbox(TREE);
    for (const command of ["reopen", "archive"]) {
      expect(await offered(command, ""), command).toEqual([
        "billing/proration",
        "billing/tax-ids",
      ]);
    }
    for (const words of [
      ["restore", ""],
      ["purge", ""],
      ["show", "--archived", ""],
      ["log", "--archived", ""],
    ]) {
      expect(await offered(...words), words.join(" ")).toEqual(["old/shipped"]);
    }
    // An archive entry is named in full, never by its last name.
    expect(await offered("restore", "ship")).toEqual([]);
  });

  it("offers the aliases of listed projects, and that project's tasks after the colon", async () => {
    sandbox = await treeSandbox(TREE);
    await sandbox.project("api", "../api", {
      tasks: {
        "search/index": { title: "Index documents" },
        "search/rank": { status: "DONE" },
      },
    });
    expect(await offered("show", "a")).toEqual(["api:"]);
    expect(await offered("show", "api:")).toEqual(["api:search/index"]);
    expect(await offered("show", "api:ind")).toEqual(["api:index"]);
    expect(await offered("reopen", "api:")).toEqual(["api:search/rank"]);
    expect(await offered("show", "nope:")).toEqual([]);
    expect(await offered("migrate", "")).toEqual(["api"]);
  });

  it("offers every live task as a reference, after the task that holds it", async () => {
    sandbox = await treeSandbox(TREE);
    expect(await offered("dep", "add", "refund", "billing/")).toEqual([
      "billing/proration",
      "billing/tax-ids",
    ]);
    expect(await offered("after", "rm", "refund", "x", "tax")).toEqual([
      "tax-ids",
    ]);
  });
});

describe("completion candidates: groups, actors, levels", () => {
  it("offers where a new task may go, each ending in a slash", async () => {
    sandbox = await treeSandbox(TREE);
    expect(await offered("new", "")).toEqual(
      expect.arrayContaining([
        "empty/",
        "ops/",
        "ops/ledger/",
        "ops/payments/",
        "ops/payments/refund-round/",
        "billing/",
        "refund/",
      ]),
    );
    expect(await offered("new", "ops/l")).toEqual([
      "ops/ledger/",
      "ops/ledger/close-export/",
      "ops/ledger/refund-round/",
    ]);
    // The title is free text: nothing completes it.
    expect(await offered("new", "ops/x", "")).toEqual([]);
  });

  it("offers groups and tasks for --scope and for what move takes", async () => {
    sandbox = await treeSandbox(TREE);
    expect(await offered("list", "--scope", "ops/p")).toEqual([
      "ops/payments",
      "ops/payments/chargeback",
      "ops/payments/refund-round",
    ]);
    expect(await offered("move", "em")).toEqual(["empty"]);
    expect(await offered("move", "refund", "em")).toEqual(["empty/"]);
  });

  it("offers the roster and the names in use where an actor is typed", async () => {
    sandbox = await treeSandbox(TREE);
    const actors = ["alice", "tester", "agent", "zed"];
    for (const words of [
      ["assign", "refund", ""],
      ["handoff", "refund", ""],
      ["list", "--as", ""],
      ["new", "x/y", "A title", "--assign", ""],
      ["log", "--since", "1d", "--actor", ""],
    ]) {
      expect(await offered(...words), words.join(" ")).toEqual(actors);
    }
    expect(await offered("assign", "refund", "a")).toEqual(["alice", "agent"]);
  });

  it("completes a value written into its option, and arguments but no option after --", async () => {
    sandbox = await treeSandbox(TREE);
    expect(await offered("list", "--ids=sh")).toEqual(["--ids=short"]);
    expect(await offered("list", "--ids=")).toEqual([
      "--ids=full",
      "--ids=short",
    ]);
    expect(await offered("list", "--priority=h")).toEqual(["--priority=high"]);
    expect(await offered("list", "--scope=ops/p")).toEqual([
      "--scope=ops/payments",
      "--scope=ops/payments/chargeback",
      "--scope=ops/payments/refund-round",
    ]);
    expect(await offered("assign", "refund", "--as=al")).toEqual([
      "--as=alice",
    ]);
    // An option that takes no value, or one the command lacks, offers nothing.
    expect(await offered("list", "--top=")).toEqual([]);
    expect(await offered("list", "--nope=x")).toEqual([]);
    // After a literal `--`, every word is an argument: no option is
    // offered, and an argument completes as it does anywhere, as the
    // command takes it there.
    expect(await offered("show", "--", "--")).toEqual([]);
    expect(await offered("show", "--", "-")).toEqual([]);
    expect(await offered("show", "--", "char")).toEqual(["chargeback"]);
    expect(await offered("show", "--", "")).toContain(
      "ops/payments/chargeback",
    );
    expect(await offered("assign", "--", "refund", "al")).toEqual(["alice"]);
    expect((await sandbox.run("show", "--", "chargeback")).code).toBe(0);
    expect(await offered("list", "--ids", "s")).toEqual(["short"]);
    expect(await offered("defer", "x", "--j")).toEqual(["--json"]);
  });

  it("splits a line as the shell does: quotes and escapes removed, nothing expanded", async () => {
    sandbox = await treeSandbox(TREE);
    await sandbox.project("target", "../target tree", {
      tasks: { umbrella: { title: "The umbrella" } },
    });
    const line = async (text: string) => {
      const result = await sandbox.run(
        "completion",
        "candidates",
        "--line",
        text,
      );
      expect(result.code, text).toBe(0);
      return result.stdout
        .split("\n")
        .filter((entry) => entry !== "")
        .map((entry) => entry.split("\t")[0]!);
    };
    for (const dir of [
      '"../target tree"',
      "'../target tree'",
      "../target\\ tree",
      '../"target tree"',
    ]) {
      expect(await line(`tasks -C ${dir} show umb`), dir).toEqual(["umbrella"]);
    }
    // Bash's own quoting: $'…' with its escapes, $"…" as "…".
    for (const dir of [
      "$'../target tree'",
      "$'../target\\x20tree'",
      "$'../target\\040tree'",
      '$"../target tree"',
    ]) {
      expect(await line(`tasks -C ${dir} show umb`), dir).toEqual(["umbrella"]);
    }
    // A backslash before a newline joins the lines and starts no word.
    expect(await line("tasks show \\\n  charg")).toEqual(["chargeback"]);
    expect(await line("tasks assign \\\n  refund-round \\\n  al")).toEqual([
      "alice",
    ]);
    expect(await line("tasks show charg")).toEqual(["chargeback"]);
    expect(await line('tasks show "charg')).toEqual(["chargeback"]);
    expect(await line("tasks list --ids=sh")).toEqual(["--ids=short"]);
    expect(await line("tasks sho")).toEqual(["show"]);
    expect(await line("tasks ")).toContain("show");
    // What was typed is never run: a command substitution is text.
    expect(await line('tasks -C "$(touch ran)" show charg')).toEqual([]);
    expect(await line("tasks show `touch ran`charg")).toEqual([]);
    expect(await sandbox.exists("ran")).toBe(false);
    // The words and the line are two forms of one thing.
    const both = await sandbox.run(
      "completion",
      "candidates",
      "--line",
      "tasks show x",
      "--",
      "show",
    );
    expect(both.code).toBe(2);
  });

  it("offers the priority levels, the sort keys and the forms of --ids", async () => {
    sandbox = await treeSandbox(TREE);
    const levels = ["urgent", "high", "normal", "low"];
    expect(await offered("priority", "refund", "")).toEqual(levels);
    expect(await offered("ready", "--priority", "")).toEqual(levels);
    expect(await offered("list", "--sort", "")).toEqual(["created", "updated"]);
    for (const command of ["list", "ready", "mine"]) {
      expect(await offered(command, "--ids", ""), command).toEqual([
        "full",
        "short",
      ]);
    }
    expect(await offered("ready", "--ids", "s")).toEqual(["short"]);
    // A value that is free text gets no candidates.
    expect(await offered("log", "--since", "")).toEqual([]);
    expect(await offered("done", "refund", "-m", "")).toEqual([]);
  });
});

describe("completion candidates: the project's own keys", () => {
  it("offers the keys the tasks carry, as key= for set and bare for unset", async () => {
    sandbox = await treeSandbox({
      tasks: {
        a: { extra: { branch: "x", pr: 12 } },
        b: { extra: { review_ticket: "QA-1", branch: "y" } },
      },
    });
    expect(await offered("set", "a", "")).toEqual([
      "branch=",
      "pr=",
      "review_ticket=",
    ]);
    expect(await offered("set", "a", "branch=x", "p")).toEqual(["pr="]);
    expect(await offered("unset", "a", "")).toEqual([
      "branch",
      "pr",
      "review_ticket",
    ]);
    expect(await offered("set", "")).toContain("a");
  });

  it("offers the keys custom_fields lists, when it lists any", async () => {
    sandbox = await treeSandbox({
      custom_fields: ["branch", "pr"],
      tasks: { a: { extra: { stray: "x" } } },
    });
    expect(await offered("set", "a", "")).toEqual(["branch=", "pr="]);
    expect(await offered("unset", "a", "")).toEqual(["branch", "pr"]);
  });

  it("offers the events the tree declares, where a wait names one", async () => {
    sandbox = await treeSandbox({
      actors: { alice: "maintainer", agent: null },
      events: { landing: "the change is merged", "partner-answer": null },
      tasks: { a: {} },
    });
    const events = ["landing", "partner-answer"];
    expect(await offered("wait", "a", "")).toEqual(events);
    expect(await offered("pause", "a", "--until", "")).toEqual(events);
    expect(await offered("wait", "a", "p")).toEqual(["partner-answer"]);
    // `check` takes any number of them.
    expect(await offered("events", "check", "")).toEqual(events);
    expect(await offered("events", "check", "landing", "p")).toEqual([
      "partner-answer",
    ]);
    expect(await offered("list", "--event", "")).toEqual(events);
    // The actor a wait expects is one of the roster.
    expect(await offered("wait", "a", "landing", "--by", "")).toEqual([
      "alice",
      "agent",
    ]);
  });

  it("offers a listed project's events, keys and roster after a task of that project", async () => {
    sandbox = await treeSandbox({
      actors: { alice: "maintainer" },
      events: { landing: "the change is merged" },
      custom_fields: ["branch"],
      tasks: { a: {} },
      projects: { api: "../api" },
    });
    await sandbox.project("api", "../api", {
      actors: { bob: "api maintainer" },
      events: { deploy: "the release is live" },
      custom_fields: ["ticket"],
      tasks: { x: {} },
    });
    expect(await offered("wait", "api:x", "")).toEqual(["deploy"]);
    expect(await offered("pause", "api:x", "--until", "")).toEqual(["deploy"]);
    expect(await offered("set", "api:x", "")).toEqual(["ticket="]);
    expect(await offered("unset", "api:x", "")).toEqual(["ticket"]);
    // The actor a wait there expects is one of that project's roster.
    expect(await offered("wait", "api:x", "deploy", "--by", "")).toEqual([
      "bob",
    ]);
    expect(
      await offered("pause", "api:x", "--until", "deploy", "--by", ""),
    ).toEqual(["bob"]);
    // A task of the local tree keeps to its roster, and --as is this tree's.
    expect(await offered("wait", "a", "landing", "--by", "")).toEqual([
      "alice",
    ]);
    expect(await offered("wait", "api:x", "deploy", "--as", "")).toEqual([
      "alice",
    ]);
    // An assignee is checked against the roster of the task's project.
    for (const words of [
      ["assign", "api:x", ""],
      ["handoff", "api:x", ""],
      ["new", "api:x/plan", "A title", "--assign", ""],
    ]) {
      expect(await offered(...words), words.join(" ")).toEqual(["bob"]);
    }
    for (const words of [
      ["assign", "a", ""],
      ["new", "a/plan", "A title", "--assign", ""],
      ["log", "--since", "1d", "--actor", ""],
    ]) {
      expect(await offered(...words), words.join(" ")).toEqual(["alice"]);
    }
    // As the command itself does.
    const assign = (who: string) =>
      sandbox.run("assign", "api:x", who, "--as", "alice");
    expect((await assign("alice")).code).toBe(2);
    expect((await assign("bob")).code).toBe(0);
    // A scope is a path of the local tree: no alias, no task of a project.
    for (const command of ["list", "ready", "tree", "claim"]) {
      expect(await offered(command, "--scope", ""), command).toEqual(["a"]);
      expect(await offered(command, "--scope", "api:"), command).toEqual([]);
    }
    expect(await offered("log", "--since", "1d", "--scope", "")).toEqual(["a"]);
    // A task of the local tree keeps to the local tree's.
    expect(await offered("wait", "a", "")).toEqual(["landing"]);
    expect(await offered("set", "a", "")).toEqual(["branch="]);
    // An alias the tree does not list offers nothing.
    expect(await offered("wait", "nowhere:x", "")).toEqual([]);
  });

  it("offers no event in a tree that declares none", async () => {
    sandbox = await treeSandbox({ tasks: { a: {} } });
    expect(await offered("wait", "a", "")).toEqual([]);
  });
});

describe("completion candidates: what it reads and writes", () => {
  it("writes nothing without a session: not even the lock directory", async () => {
    sandbox = await treeSandbox(TREE);
    const before = await treeFiles(sandbox);
    expect(before).not.toHaveProperty([".locks/"]);
    for (const words of [
      [""],
      ["show", ""],
      ["new", ""],
      ["assign", "x", ""],
    ]) {
      await offered(...words);
    }
    expect(await treeFiles(sandbox)).toEqual(before);
  });

  it("leaves the heartbeat of a known session, as every command does", async () => {
    sandbox = await treeSandbox(TREE);
    const result = await sandbox.runWith(
      { env: { TASKS_SESSION: "s1" } },
      "completion",
      "candidates",
      "--",
      "show",
      "",
    );
    expect(result.code).toBe(0);
    expect((await readSession(sandbox.tasksDir, "s1")).exists).toBe(true);
  });

  it("leaves the heartbeat in the tree -C names among the words, and only there", async () => {
    sandbox = await treeSandbox(TREE);
    const target = await sandbox.project("target", "../target tree", {
      tasks: { umbrella: { title: "The umbrella" } },
    });
    const tab = (session: string) =>
      sandbox.runWith(
        { env: { TASKS_SESSION: session } },
        "completion",
        "candidates",
        "--",
        "-C",
        "../target tree",
        "show",
        "umb",
      );
    const directed = await tab("directed-tab");
    expect(directed.code).toBe(0);
    expect(directed.stdout).toBe("umbrella\tThe umbrella\n");
    const there = path.join(target, ".tasks");
    expect((await readSession(there, "directed-tab")).exists).toBe(true);
    expect((await readSession(sandbox.tasksDir, "directed-tab")).exists).toBe(
      false,
    );

    // A tree it cannot read where the call starts stands in the way of
    // nothing: the line names another.
    await sandbox.write(".tasks/config.yml", "version: 2\nactors: [oops\n");
    const fromInvalid = await tab("from-invalid");
    expect(fromInvalid.code).toBe(0);
    expect(fromInvalid.stderr).toBe("");
    expect(fromInvalid.stdout).toBe("umbrella\tThe umbrella\n");
    expect((await readSession(there, "from-invalid")).exists).toBe(true);
  });

  it("reads -C with its directory attached, as the CLI does, for the candidates and the heartbeat", async () => {
    sandbox = await treeSandbox(TREE);
    const peer = await sandbox.project("peer", "../peer", {
      tasks: { remote: { title: "The remote" } },
    });
    // The CLI itself takes the attached form for that checkout.
    const shown = await sandbox.run("-C../peer", "show", "remote", "--json");
    expect(shown.code).toBe(0);
    const there = path.join(peer, ".tasks");
    for (const [session, words] of [
      ["attached-words", ["--", "-C../peer", "show", "re"]],
      ["attached-line", ["--line", "tasks -C../peer show re"]],
    ] as const) {
      const result = await sandbox.runWith(
        { env: { TASKS_SESSION: session } },
        "completion",
        "candidates",
        ...words,
      );
      expect(result.code, session).toBe(0);
      expect(result.stdout, session).toBe("remote\tThe remote\n");
      expect((await readSession(there, session)).exists, session).toBe(true);
      expect(
        (await readSession(sandbox.tasksDir, session)).exists,
        session,
      ).toBe(false);
    }
  });

  it("reads an option word as commander does", () => {
    const program = buildCli();
    const read = (...words: string[]) => readWords(program, [...words, ""]);
    expect(read("-C../peer", "show").dir).toBe("../peer");
    expect(read("--dir=../peer", "show").dir).toBe("../peer");
    expect(read("-C", "../peer", "show").dir).toBe("../peer");
    // A leading ~ of a directory given as its own word is the home directory.
    expect(read("-C", "~/peer", "show").dir).toBe(
      path.join(os.homedir(), "peer"),
    );
    expect(read("-C", "~", "show").dir).toBe(os.homedir());
    expect(read("--dir=~/peer", "show").dir).toBe("~/peer");
    expect(read("-C~/peer", "show").dir).toBe("~/peer");
    expect(read("-C", "~other/peer", "show").dir).toBe("~other/peer");
    expect(readWords(program, ["-C", "~/peer", ""], new Set([1])).dir).toBe(
      "~/peer",
    );
    // commander keeps the "=" of a short flag in its value.
    expect(read("-C=../peer").dir).toBe("=../peer");
    // The last -C stands, as it does for the CLI.
    expect(read("-C", "a", "-Cb", "show").dir).toBe("b");
    // A value attached to -m is no word of its own: the next one is the task.
    const done = read("done", "-mshipped", "x");
    expect(done.positionals).toEqual(["x"]);
    expect(done.valueOf).toBeNull();
    // A group of short flags: a boolean, then -C with what follows it.
    expect(read("-vC", "../peer").dir).toBe("../peer");
    expect(read("-vC../peer").dir).toBe("../peer");
    // A required value is the next word, and the word being typed is it.
    expect(read("done", "x", "-m").valueOf?.long).toBe("--message");
  });

  it("takes a leading ~ of a directory given as its own word for the home directory, as the shell does before the CLI runs", async () => {
    sandbox = await treeSandbox(TREE);
    const peer = await sandbox.project("peer", "../peer", {
      tasks: { remote: { title: "The remote" } },
    });
    const home = path.dirname(peer);
    const there = path.join(peer, ".tasks");
    // The shells hand the word over unexpanded; the CLI itself is given the
    // directory, since the shell expands the word before it runs.
    for (const [session, words, offered] of [
      ["home-words", ["--", "-C", "~/peer", "show", "re"], true],
      ["home-long", ["--", "--dir", "~/peer", "show", "re"], true],
      ["home-line", ["--line", "tasks -C ~/peer show re"], true],
      // Quoted or escaped on the line, the shell leaves it: no such directory.
      ["quoted-line", ["--line", "tasks -C '~/peer' show re"], false],
      ["escaped-line", ["--line", "tasks -C \\~/peer show re"], false],
      // Written into its option, the shell leaves it as well.
      ["inline-long", ["--", "--dir=~/peer", "show", "re"], false],
      ["inline-short", ["--", "-C~/peer", "show", "re"], false],
      // No other spelling of a home is read: nothing typed is expanded.
      ["other-user", ["--", "-C", "~someone/peer", "show", "re"], false],
      ["variable", ["--", "-C", "$HOME/peer", "show", "re"], false],
    ] as const) {
      const result = await sandbox.runWith(
        { env: { TASKS_SESSION: session, HOME: home } },
        "completion",
        "candidates",
        ...words,
      );
      expect(result.code, session).toBe(0);
      expect(result.stdout, session).toBe(
        offered ? "remote\tThe remote\n" : "",
      );
      expect((await readSession(there, session)).exists, session).toBe(offered);
    }
  });

  it("reads which words of a line begin with a ~ the shell would not expand", () => {
    const literal = (line: string) => [...lineWords(line).literalHome];
    expect(lineWords("tasks -C ~/x show ").words).toEqual([
      "-C",
      "~/x",
      "show",
      "",
    ]);
    expect(literal("tasks -C ~/x show ")).toEqual([]);
    expect(literal("tasks -C ~ show ")).toEqual([]);
    expect(literal("tasks -C '~/x' show ")).toEqual([1]);
    expect(literal('tasks -C "~/x" show ')).toEqual([1]);
    expect(literal("tasks -C \\~/x show ")).toEqual([1]);
    expect(literal("tasks -C $'~/x' show ")).toEqual([1]);
    // The slash that ends the ~ must be plain too.
    expect(literal('tasks -C ~"/x" show ')).toEqual([1]);
    expect(literal("tasks -C ~\\/x show ")).toEqual([1]);
    expect(literal("tasks -C ~/'x y' show ")).toEqual([]);
  });

  it("never fails a Tab for the tree's sake", async () => {
    sandbox = await treeSandbox(TREE);
    await sandbox.write(".tasks/config.yml", "version: 2\nactors: [oops\n");
    for (const session of ["s1", "s2"]) {
      const tab = (...words: string[]) =>
        sandbox.runWith(
          { env: { TASKS_SESSION: session } },
          "completion",
          "candidates",
          "--",
          ...words,
        );
      for (const [words, first] of [
        [["sho"], "show"],
        [["list", "--to"], "--top"],
        [["show", ""], ""],
      ] as const) {
        const result = await tab(...words);
        const where = `${session}: ${words.join(" ")}`;
        expect({ code: result.code, err: result.stderr }, where).toEqual({
          code: 0,
          err: "",
        });
        expect(result.stdout.split("\t")[0], where).toBe(first);
      }
    }
  });

  it("reads the tree -C names among the words, and is silent where there is none to read", async () => {
    sandbox = await treeSandbox(TREE);
    const outside = { cwd: sandbox.root };
    const result = await sandbox.runWith(
      outside,
      "completion",
      "candidates",
      "--",
      "-C",
      "repo",
      "show",
      "ch",
    );
    expect(result.stdout).toBe("chargeback\tChargebacks\n");

    // No tree, a v1 tree: commands and options still complete, tasks do not.
    const none = await sandbox.runWith(
      outside,
      "completion",
      "candidates",
      "--",
      "show",
      "",
    );
    expect({ code: none.code, out: none.stdout, err: none.stderr }).toEqual({
      code: 0,
      out: "",
      err: "",
    });
    await sandbox.write(".tasks/config.yml", "statuses: [OPEN]\n");
    expect(await offered("show", "")).toEqual([]);
    expect(await offered("sho")).toEqual(["show"]);
  });

  it("works without a tree at all, for the commands and the scripts", async () => {
    sandbox = await makeSandbox();
    expect(await offered("li")).toEqual(["list"]);
    for (const shell of SHELLS) {
      const script = await sandbox.run("completion", shell);
      expect(script.code, shell).toBe(0);
      expect(script.stdout, shell).toContain("tasks completion candidates --");
      const json = await sandbox.run("completion", shell, "--json");
      expect(json.json<{ shell: string; script: string }>()).toEqual({
        shell,
        script: `${script.stdout}`,
      });
    }
    const bare = await sandbox.run("completion", "--json");
    expect(bare.code).toBe(2);
    expect(bare.json<{ error: { message: string } }>().error.message).toContain(
      "completion needs a shell: tasks completion zsh",
    );
  });
});

describe("shellWords", () => {
  it("reads bash's $'…' with its escapes and evaluates nothing", () => {
    const one = (text: string) => shellWords(`tasks ${text}`)[1];
    expect(one("$'a b'")).toBe("a b");
    expect(one("$'\\\\ \\' \\\" \\?'")).toBe("\\ ' \" ?");
    expect(one("$'\\a\\b\\e\\E\\f\\n\\r\\t\\v'")).toBe(
      "\x07\b\x1b\x1b\f\n\r\t\v",
    );
    // Octal of one to three digits, hex of one or two, \u of up to four
    // and \U of up to eight.
    expect(one("$'\\101\\0612\\7'")).toBe("A12\x07");
    expect(one("$'\\x41\\x4g\\xg'")).toBe("A\x04g\\xg");
    expect(one("$'\\u00e9\\u00e9x\\U0001F600'")).toBe("ééx😀");
    expect(one("$'\\uz'")).toBe("\\uz");
    expect(one("$'\\ca\\cZ\\c?'")).toBe("\x01\x1a\x7f");
    // An escape bash does not know keeps its backslash.
    expect(one("$'\\q'")).toBe("\\q");
    // Nothing is expanded inside it, and $"…" is "…".
    expect(one("$'$(touch x) $HOME'")).toBe("$(touch x) $HOME");
    expect(one('$"a b"')).toBe("a b");
    expect(one('$"a \\" b"')).toBe('a " b');
    // A $' left open runs to the end of the line: the word being typed.
    expect(shellWords("tasks -C $'a\\tb")).toEqual(["tasks", "-C", "a\tb"]);
    // A $ before anything else is itself.
    expect(one("$x")).toBe("$x");
    expect(one('"$\'x"')).toBe("$'x");
  });

  it("joins the lines at a backslash before a newline and starts no word there", () => {
    expect(shellWords("tasks show \\\n  ")).toEqual(["tasks", "show", ""]);
    expect(shellWords("tasks sh\\\now x")).toEqual(["tasks", "show", "x"]);
    expect(shellWords('tasks "sh\\\now" x')).toEqual(["tasks", "show", "x"]);
    expect(shellWords("tasks 'a\\\nb'")).toEqual(["tasks", "a\\\nb"]);
    expect(shellWords("tasks a\\ b")).toEqual(["tasks", "a b"]);
  });
});

describe("the table of what each command takes", () => {
  it("names every command whose first argument is a task, a path or an event, and no command that is gone", () => {
    const program = buildCli();
    const leaves: Array<{ name: string; first: string | undefined }> = [];
    const walk = (
      command: (typeof program)["commands"][number],
      prefix: string,
    ) => {
      const name =
        prefix === "" ? command.name() : `${prefix} ${command.name()}`;
      if (command.commands.length > 0) {
        for (const sub of command.commands) walk(sub, name);
      } else {
        leaves.push({ name, first: command.registeredArguments[0]?.name() });
      }
    };
    for (const command of program.commands) walk(command, "");

    const taking = leaves
      .filter(({ first }) =>
        ["task", "path", "source", "alias", "event"].includes(first ?? ""),
      )
      .map(({ name }) => name)
      .sort();
    expect(Object.keys(COMMAND_ARGUMENTS).sort()).toEqual(taking);
  });
});
