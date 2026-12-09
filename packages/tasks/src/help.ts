import type { Command, Help } from "commander";

/**
 * The top-level help: every command under the purpose a person comes with,
 * one short line each. A command's precise description, with every option,
 * is `tasks <command> --help`; the lines here only say which command to ask.
 */
export interface HelpGroup {
  title: string;
  /**
   * Command name, then its one line; then what is typed, where the
   * declaration says less than the truth (`new` checks its title itself).
   */
  commands: ReadonlyArray<readonly [name: string, line: string, term?: string]>;
}

export const HELP_GROUPS: readonly HelpGroup[] = [
  {
    title: "Look",
    commands: [
      ["tree", "open tasks, nested by containment"],
      ["list", "open tasks by situation, with filters"],
      ["ready", "what is free for you to take, best first"],
      ["mine", "on you: claims, inbox and steps expected of you"],
      ["show", "one task: its fields and its definition"],
      ["resume", "one task: everything it takes to continue it"],
      ["log", "a task's history, or everything since a time"],
      ["actors", "who is around, and what each has"],
      ["events", "the outside events, and the tasks that wait", "events"],
      [
        "events check",
        "ask the project which of them have happened",
        "events check [event…]",
      ],
    ],
  },
  {
    title: "Plan",
    commands: [
      ["new", "create a task", "new <path> <title…>"],
      ["edit", "edit a task's definition in your editor"],
      ["schedule", "put a backlog task on the plan, with its subtree"],
      ["defer", "take a task off the plan, with its subtree"],
      ["priority", "urgent, high, normal or low"],
      ["assign", "say who must act on a task next"],
      ["unassign", "clear who a task waits on"],
      ["wait", "make a task wait for an outside event"],
      ["unwait", "end a task's wait, with the evidence"],
      ["dep", "what must be done before a task can start"],
      ["after", "what must be closed before a task is done"],
      [
        "set",
        "write keys of the project's own into a task",
        "set <task> <key>=<value>…",
      ],
      [
        "unset",
        "remove keys of the project's own from a task",
        "unset <task> <key>…",
      ],
      ["move", "relocate a task or a group"],
    ],
  },
  {
    title: "Work",
    commands: [
      ["claim", "start working on a task; --next takes the first"],
      ["state", "write the task's resume point, state.md"],
      ["note", "leave an input under the task's Notes"],
      ["pause", "stop for now"],
      ["handoff", "stop and pass the task to someone"],
      ["done", "close a task as done"],
      ["cancel", "close a task as not to be done, with its subtree"],
      ["reopen", "bring a closed task back"],
      ["release", "give back a claim that produced nothing"],
    ],
  },
  {
    title: "Keep",
    commands: [
      ["archive", "move resolved tasks out of the live tree"],
      ["restore", "bring an archived task back"],
      ["purge", "delete an archive entry for good"],
      ["delete", "remove a task that was never worked"],
      ["validate", "check the tree against the convention"],
      ["reindex", "regenerate index.md"],
    ],
  },
  {
    title: "Set up",
    commands: [
      ["init", "create a .tasks/ tree here"],
      ["skill", "install the agent skill"],
      ["hooks", "install the Claude Code hooks"],
      [
        "completion",
        "print a completion script for your shell",
        "completion zsh|bash|fish",
      ],
      ["migrate", "upgrade a v1 tree, once"],
    ],
  },
  {
    title: "Harness",
    commands: [
      ["heartbeat", "mark the session alive"],
      ["session-check", "check that every claimed task has a state.md"],
      ["session-end", "mark the session ended"],
    ],
  },
];

/** A command registered without a place in the groups still shows, here. */
const UNGROUPED = "Other";

const INTRO = [
  "Local, git-versioned task manager for AI coding agents. Tasks live in",
  ".tasks/, one directory per task. `tasks` alone shows where you stand;",
  "`tasks <command> --help` has every option of a command.",
];

const OUTRO = [
  "Every command that prints takes --json; errors are JSON on stderr under it.",
  "Exit codes: 0 ok, 2 usage, 3 not found, 4 conflict.",
];

/** `show <task>`, `log [task] [text…]`, `dep add|rm|list`: what is typed. */
function termOf(command: Command): string {
  if (command.commands.length > 0) {
    const subs = command.commands.map((sub) => sub.name()).join("|");
    return `${command.name()} ${subs}`;
  }
  const args = command.registeredArguments.map((argument) => {
    const name = `${argument.name()}${argument.variadic ? "…" : ""}`;
    return argument.required ? `<${name}>` : `[${name}]`;
  });
  return [command.name(), ...args].join(" ");
}

/** `text` broken at spaces into lines of at most `width`. */
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line !== "" && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else {
      line = line === "" ? word : `${line} ${word}`;
    }
  }
  if (line !== "") lines.push(line);
  return lines;
}

/**
 * The help of the program itself, in place of commander's one list in
 * registration order: the groups above, each command once, then the options.
 */
export function rootHelp(program: Command, helper: Help): string {
  const width = helper.helpWidth ?? 80;
  const visible = new Map(
    helper
      .visibleCommands(program)
      .filter((command) => program.commands.includes(command))
      .map((command) => [command.name(), command]),
  );

  const sections: Array<{ title: string; rows: Array<[string, string]> }> = [];
  const placed = new Set<string>();
  for (const group of HELP_GROUPS) {
    const rows: Array<[string, string]> = [];
    for (const [name, line, term] of group.commands) {
      // A subcommand with a line of its own is named with its command:
      // `events check`.
      const [top = "", sub] = name.split(" ");
      const parent = visible.get(top);
      const command =
        sub === undefined
          ? parent
          : parent?.commands.find((child) => child.name() === sub);
      if (command === undefined || placed.has(name)) continue;
      placed.add(name);
      rows.push([term ?? termOf(command), line]);
    }
    if (rows.length > 0) sections.push({ title: group.title, rows });
  }
  const rest = [...visible.values()].filter(
    (command) => !placed.has(command.name()),
  );
  // (A subcommand without a line of its own shows with its command.)
  if (rest.length > 0) {
    sections.push({
      title: UNGROUPED,
      rows: rest.map((command) => [
        termOf(command),
        command.summary() || command.description(),
      ]),
    });
  }

  const options = helper
    .visibleOptions(program)
    .map((option): [string, string] => [
      helper.optionTerm(option),
      helper.optionDescription(option),
    ]);
  const column =
    Math.max(
      ...[...sections.flatMap((section) => section.rows), ...options].map(
        ([term]) => term.length,
      ),
    ) + 2;
  const row = ([term, text]: [string, string]): string[] => {
    const [first = "", ...more] = wrap(text, Math.max(20, width - 2 - column));
    return [
      `  ${term.padEnd(column)}${first}`.trimEnd(),
      ...more.map((line) => `  ${" ".repeat(column)}${line}`),
    ];
  };

  const out = [`Usage: ${helper.commandUsage(program)}`, "", ...INTRO];
  for (const section of sections) {
    out.push("", `${section.title}:`, ...section.rows.flatMap(row));
  }
  out.push("", "Options:", ...options.flatMap(row), "", ...OUTRO, "");
  return out.join("\n");
}
