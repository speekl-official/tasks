import { Command, Option } from "commander";

import type { GlobalOptions } from "../context.js";
import {
  discoveryOptions,
  globalOptions,
  heartbeatAt,
  resolveCommandIdentity,
  startDirectory,
} from "../context.js";
import type { Candidate, Shell } from "../core/completion.js";
import type { LineStart } from "../core/completion.js";
import {
  SHELLS,
  complete,
  lineStart,
  lineWords,
  readWords,
} from "../core/completion.js";
import { findProject } from "../core/discovery.js";
import { assertActor, resolveSession } from "../core/sessions.js";
import { TaskError, isTaskError } from "../errors.js";
import { HELP_GROUPS } from "../help.js";
import { emitJson, writeOut } from "../output.js";

/**
 * `tasks completion <shell>` prints a completion script for that shell, and
 * `tasks completion candidates -- <words…>` is what every script calls: the
 * candidates for the last word, one per line, a tab and a few words on each
 * after it. The scripts hold no knowledge of the CLI; they pass the words
 * typed so far and show what comes back, so a new command or option is
 * completed without a new script.
 */

/** What each script calls; kept in one place so the three agree. */
const CALL = "tasks completion candidates";
const CANDIDATES = `${CALL} --`;

const ZSH = `#compdef tasks
# Completion for the tasks CLI. Load it once per shell:
#   source <(tasks completion zsh)
# or save it as _tasks in a directory of $fpath.

_tasks() {
  local line value
  local -a vals disp open_vals open_disp

  # A directory for -C is the shell's own business.
  if [[ \${words[CURRENT-1]} == (-C|--dir) ]]; then
    _files -/
    return
  fi

  while IFS= read -r line; do
    [[ -z $line ]] && continue
    value=\${line%%$'\\t'*}
    if [[ $line == *$'\\t'?* ]]; then
      line="$value  -- \${line#*$'\\t'}"
    else
      line=$value
    fi
    # A group, an alias or a key= is typed on from: no space after it.
    if [[ $value == *[:/=] ]]; then
      open_vals+=("$value")
      open_disp+=("$line")
    else
      vals+=("$value")
      disp+=("$line")
    fi
  # (Q): each word's value, its quotes and escapes removed, nothing expanded.
  done < <(${CANDIDATES} "\${(@Q)words[2,CURRENT]}" 2>/dev/null)

  # -V: in the order given, which for commands is the order of the help.
  (( \${#vals} )) && compadd -V tasks -l -d disp -- "\${vals[@]}"
  (( \${#open_vals} )) && compadd -V tasks -l -S '' -d open_disp -- "\${open_vals[@]}"
  return 0
}

if [[ \${funcstack[1]} == _tasks ]]; then
  _tasks "$@"
elif (( \${+functions[compdef]} )); then
  compdef _tasks tasks
fi
`;

const BASH = `# Completion for the tasks CLI. Load it once per shell:
#   eval "$(tasks completion bash)"
# (bash 3.2, as macOS ships it, cannot source a process substitution).

_tasks() {
  # The line up to the cursor, as typed. The CLI splits it into words, quotes
  # and escapes removed and nothing expanded: bash's own words keep the quotes
  # and are cut at ':' and '=' as well, which would cut an alias:path id in
  # two. Here it is split at blanks only to find the word being typed.
  local before="\${COMP_LINE:0:COMP_POINT}"
  local -a parts
  read -r -a parts <<< "$before"
  case "$before" in *" ") parts+=("") ;; esac
  local count=\${#parts[@]}
  local cur="" prev=""
  (( count > 0 )) && cur="\${parts[count-1]}"
  (( count > 1 )) && prev="\${parts[count-2]}"
  COMPREPLY=()

  # Readline replaces only the end of a word that holds one of its word-break
  # characters (':' in alias:path, '@' in an actor's name): what follows the
  # last of them, or, for '@', what starts at it. That much of the word is
  # cut from the front of every candidate.
  local keep=0 at=\${#cur}
  while (( at > 0 )); do
    case "\${COMP_WORDBREAKS-}" in
      *"\${cur:at-1:1}"*)
        keep=$at
        if [[ \${cur:at-1:1} == "@" ]]; then keep=$(( at - 1 )); fi
        break
        ;;
    esac
    at=$(( at - 1 ))
  done
  local head="\${cur:0:keep}"

  # A directory for -C is the shell's own business.
  if [[ $prev == "-C" || $prev == "--dir" ]]; then
    local dir
    while IFS= read -r dir; do
      dir="$dir/"
      COMPREPLY+=("\${dir#"$head"}")
    done < <(compgen -d -- "$cur")
    return
  fi

  local line value
  while IFS= read -r line; do
    [[ -z $line ]] && continue
    value="\${line%%$'\\t'*}"
    value="\${value#"$head"}"
    # A group, an alias or a key= is typed on from: no space after it.
    case "$value" in
      */ | *: | *=) COMPREPLY+=("$value") ;;
      *) COMPREPLY+=("$value ") ;;
    esac
  done < <(${CALL} --line "$before" 2>/dev/null)
}

complete -o nospace -F _tasks tasks
`;

const FISH = `# Completion for the tasks CLI. Load it once per shell:
#   tasks completion fish | source
# or save it as ~/.config/fish/completions/tasks.fish

function __tasks_complete
    set -l tokens (commandline -opc)
    set -l current (commandline -ct)
    # A directory for -C is the shell's own business.
    if test (count $tokens) -gt 0
        switch $tokens[-1]
            case -C --dir
                __fish_complete_directories "$current"
                return
        end
    end
    ${CANDIDATES} $tokens[2..-1] "$current" 2>/dev/null
end

# -k: in the order given, which for commands is the order of the help.
complete -c tasks -f -k -a '(__tasks_complete)'
`;

const SCRIPTS: Readonly<Record<Shell, string>> = {
  zsh: ZSH,
  bash: BASH,
  fish: FISH,
};

/** How to load the script, for the group's help. */
const LOADING: Readonly<Record<Shell, string>> = {
  zsh: "source <(tasks completion zsh)",
  bash: 'eval "$(tasks completion bash)"',
  fish: "tasks completion fish | source",
};

/** `value<TAB>description`, the form fish reads and the others split. */
function line(candidate: Candidate): string {
  return candidate.description === null || candidate.description === ""
    ? candidate.value
    : `${candidate.value}\t${candidate.description.replace(/\s+/g, " ")}`;
}

function shellCommand(shell: Shell): Command {
  return new Command(shell)
    .description(
      `print the completion script for ${shell}; load it with: ${LOADING[shell]}`,
    )
    .option("--json", "emit machine-readable JSON")
    .action(async (_options: { json?: boolean }, command: Command) => {
      const global = globalOptions(command);
      const start = startDirectory(global);
      // Like every command: a bad --as or --session is a usage error, and a
      // known session leaves its heartbeat in the tree here, when there is
      // one. The script itself is the same wherever it is printed.
      const project = await findProject(start, discoveryOptions(global));
      const identity = await resolveCommandIdentity(
        global,
        project?.root ?? start,
      );
      if (project) await heartbeatAt(project, identity.session);
      if (global.json === true) {
        emitJson({ shell, script: SCRIPTS[shell] });
        return;
      }
      // The script ends with its own newline.
      writeOut(SCRIPTS[shell].replace(/\n$/, ""));
    });
}

/**
 * The heartbeat of a known session, in the tree the line addresses. A Tab
 * never fails for the tree's sake: where none can be read there, it leaves
 * no heartbeat and the commands and options still complete. A bad `--as` or
 * session is the call's own usage error, as for every command; the patterns
 * alone are checked, since looking a name up would run git on every Tab.
 */
async function completionHeartbeat(
  global: GlobalOptions,
  start: LineStart,
): Promise<void> {
  if (global.as !== undefined) assertActor(global.as, "--as");
  const session = resolveSession({ session: global.session });
  try {
    const project = await findProject(start.dir, { worktree: start.worktree });
    if (project) await heartbeatAt(project, session);
  } catch (error) {
    if (!isTaskError(error)) throw error;
  }
}

/**
 * The scripts' own call. `--line` is the bash script's form of the words:
 * the line as the shell holds it, up to the cursor, split into words here;
 * it has no interface of its own.
 */
function candidatesCommand(): Command {
  return new Command("candidates")
    .description(
      "print what completes the last of the words given, one per line, each followed by a tab and a few words on it; what the scripts call",
    )
    .argument(
      "[words...]",
      "the command line after `tasks` up to the cursor; the last word is the one being typed, empty after a space",
    )
    .option("--json", "emit machine-readable JSON")
    .addOption(
      new Option(
        "--line <text>",
        "the command line up to the cursor, as the shell holds it",
      ).hideHelp(),
    )
    .action(
      async (
        given: string[],
        options: { json?: boolean; line?: string },
        command: Command,
      ) => {
        if (options.line !== undefined && given.length > 0) {
          throw TaskError.usage("--line takes the place of the words.", {
            command: "completion candidates",
          });
        }
        // The line itself says where a `~` was quoted; words that come
        // without their quotes do not.
        const { words, literalHome } =
          options.line === undefined
            ? { words: given, literalHome: new Set<number>() }
            : lineWords(options.line);
        const global = globalOptions(command);
        const program = command.parent?.parent ?? command;
        // The line is read once: a `-C` on it names the tree the candidates
        // come from and the one a known session's heartbeat goes to.
        const typed = readWords(program, words, literalHome);
        const start = lineStart(
          typed,
          startDirectory(global),
          !discoveryOptions(global).worktree,
        );
        await completionHeartbeat(global, start);

        // The commands in the order of the help, each with its line there.
        const lines = new Map(
          HELP_GROUPS.flatMap((group) =>
            group.commands.map(([name, text]) => [name, text] as const),
          ),
        );
        const candidates = await complete(program, typed, { start, lines });
        if (global.json === true) {
          emitJson({ candidates });
          return;
        }
        if (candidates.length > 0) writeOut(candidates.map(line).join("\n"));
      },
    );
}

export function completionCommand(): Command {
  const completion = new Command("completion")
    .summary("print a shell completion script")
    .description(
      "print a completion script for a shell: commands, options, task ids,\n" +
        "groups, actors and levels are then completed with Tab",
    )
    // An option on the bare group (`--json`) must not stop it short of its
    // own usage error, whose details the envelope then carries.
    .allowUnknownOption()
    .action(() => {
      throw TaskError.usage(
        `completion needs a shell: ${SHELLS.map((shell) => `tasks completion ${shell}`).join(", ")}.`,
        { command: "completion", subcommands: [...SHELLS, "candidates"] },
      );
    });
  for (const shell of SHELLS) completion.addCommand(shellCommand(shell));
  // The scripts' own call: it works like any command, and no help lists it.
  completion.addCommand(candidatesCommand(), { hidden: true });
  return completion;
}
