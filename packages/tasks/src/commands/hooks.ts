import os from "node:os";
import path from "node:path";

import { Command } from "commander";

import {
  discoveryOptions,
  globalOptions,
  heartbeatAt,
  resolveCommandIdentity,
  startDirectory,
} from "../context.js";
import { assertListedActor } from "../core/actors.js";
import { detectTreeVersion } from "../core/config.js";
import type { DelegationAdvice } from "../core/delegation.js";
import { delegateKey, delegationAdvice } from "../core/delegation.js";
import { requireProject } from "../core/discovery.js";
import type { HookEvent } from "../core/hooks.js";
import {
  DEFAULT_HOOKS_ACTOR,
  HOOK_EVENTS,
  SETTINGS_RELATIVE_PATH,
  installHooks,
  installedHooksActor,
  sessionStartActor,
} from "../core/hooks.js";
import { assertActor } from "../core/sessions.js";
import { TaskError } from "../errors.js";
import { emitJson, ui, writeOut } from "../output.js";
import type { HookRunOptions } from "./hook-run.js";
import { SESSION_START_CHECK_EVERY, runHook } from "./hook-run.js";

/** What `hooks install --json` prints. */
export interface HooksInstallJson {
  installed: boolean;
  /** The settings file. */
  file: string;
  /** The actor the hooks this run writes act as. */
  actor: string;
  /** The events whose tasks hook was added or replaced. */
  written: HookEvent[];
  /** The events whose tasks hook was already there and was left as it was. */
  kept: HookEvent[];
  /** Present only when nothing was written. */
  skipped?: "exists";
  /**
   * Present when git config delegates the person's writes to the actor the
   * installed SessionStart hook gives a session (`tasks.actor`,
   * `tasks.<person>.delegate`): the Claude Code allow rules that let them
   * through, and those the person's settings lack. Never written.
   */
  delegation?: DelegationAdvice;
}

interface InstallOptions {
  actor?: string;
  force?: boolean;
  json?: boolean;
}

/** `Stop hook`, `Stop and SessionEnd hooks`, `A, B and C hooks`. */
function hooksText(events: readonly string[]): string {
  if (events.length === 1) return `${events[0]} hook`;
  return `${events.slice(0, -1).join(", ")} and ${events.at(-1)} hooks`;
}

/** `~/…` for a file under the home directory, else the file as given. */
function homeRelative(file: string): string {
  const relative = path.relative(os.homedir(), file);
  return relative !== "" &&
    !relative.startsWith("..") &&
    !path.isAbsolute(relative)
    ? path.join("~", relative)
    : file;
}

/**
 * The lines that ask the person to add the allow rules a delegation to the
 * hooks' actor lacks, ready to paste into the array. The person adds them:
 * the agent runs this command too, and must not widen its own permissions.
 */
function delegationText(advice: DelegationAdvice): string {
  const rules = advice.missing
    .map((rule) => `    ${JSON.stringify(rule)}`)
    .join(",\n");
  return ui.info(
    `${ui.bold(advice.person)} delegates to ${ui.bold(advice.delegate)} (git config ${delegateKey(advice.person)}). For Claude Code to run ${advice.delegate}'s commands as ${advice.person} without a prompt or auto mode's judgment, add to permissions.allow in ${ui.bold(homeRelative(advice.settings))} yourself:\n${rules}`,
  );
}

export function hooksCommand(): Command {
  const hooks = new Command("hooks")
    .description(
      "manage the Claude Code hooks that make the agent protocol automatic",
    )
    // An option on the bare group (`--json`) must not stop it short of its
    // own usage error, whose details the envelope then carries.
    .allowUnknownOption()
    // Without a subcommand there is nothing to do: an error, not help.
    .action(() => {
      throw TaskError.usage(
        "hooks needs a subcommand: hooks install or hooks run.",
        { command: "hooks", subcommands: ["install", "run"] },
      );
    });

  hooks
    .command("install")
    .description(
      `write the SessionStart, PostToolUse, Stop and SessionEnd hooks into ${SETTINGS_RELATIVE_PATH} at the root of the tree, keeping the rest of the file; each runs tasks hooks run <Event>, so the hooks need tasks on PATH and nothing else`,
    )
    .option(
      "--actor <name>",
      `the actor the hooks act as, set as TASKS_ACTOR in each command; a fresh install defaults to ${DEFAULT_HOOKS_ACTOR}, hooks already in the file keep their actor when it is a complete literal, else --actor is required before adding or replacing hooks`,
    )
    .option(
      "--force",
      "replace the tasks hooks already in the file with the current ones: needed once, for hooks an older version wrote; upgrade tasks on every machine first, since an older tasks does nothing for the new hooks",
    )
    .option("--json", "emit machine-readable JSON")
    .action(async (options: InstallOptions, command: Command) => {
      if (options.actor !== undefined) assertActor(options.actor, "--actor");
      const global = globalOptions(command);
      // The settings belong to the repository the tree is in: they sit at
      // the root of the discovered tree, wherever below it this runs.
      const project = await requireProject(
        startDirectory(global),
        discoveryOptions(global),
      );
      // A write beside hooks already in the file acts as their actor: an
      // upgrade must not change whose tasks a session sees. Hooks whose actor
      // cannot be read as a complete literal leave the choice to --actor
      // before anything is added or replaced; with nothing to write, nothing
      // is asked.
      const installed = await installedHooksActor(project.root);
      if (
        options.actor === undefined &&
        installed.installed &&
        installed.actor === null &&
        (options.force === true || installed.missing.length > 0)
      ) {
        throw TaskError.usage(
          `Could not determine the actor of the installed tasks hooks. Run tasks hooks install${options.force === true ? " --force" : ""} --actor <name> to choose the actor.`,
          { file: path.join(project.root, SETTINGS_RELATIVE_PATH) },
        );
      }
      const actor = assertActor(
        options.actor ?? installed.actor ?? DEFAULT_HOOKS_ACTOR,
        "--actor",
      );

      // The hooks will write under this name: a v2 tree with a roster must
      // list it, like any actor named for someone else.
      const detected = await detectTreeVersion(project.tasksDir);
      if (detected.kind === "v2") {
        assertListedActor(
          detected.config,
          project,
          actor,
          "--actor",
          `pass --actor <name> with one of them, or add "${actor}" there`,
        );
      }

      // Like every command: a bad --as or --session is a usage error before
      // anything is written, and a known session leaves its heartbeat in a
      // v2 tree and in the trees it lists.
      const identity = await resolveCommandIdentity(global, project.root);
      await heartbeatAt(project, identity.session);

      const result = await installHooks(project.root, {
        actor,
        force: options.force,
      });
      // The setup of Claude Code is where a person learns what a standing
      // delegation needs from Claude Code itself. It is advice for the actor
      // the installed SessionStart hook gives a session, whatever this run
      // asked for: a run that kept another actor's hooks keeps that actor,
      // and hooks that name none get no advice.
      const running = await sessionStartActor(project.root);
      const advice =
        running === null ? null : await delegationAdvice(project.root, running);

      if (options.json) {
        const json: HooksInstallJson = {
          installed: result.installed,
          file: result.file,
          actor: result.actor,
          written: result.written,
          kept: result.kept,
          ...(result.skippedReason ? { skipped: result.skippedReason } : {}),
          ...(advice === null ? {} : { delegation: advice }),
        };
        emitJson(json);
        return;
      }

      const shown = ui.bold(path.relative(process.cwd(), result.file));
      if (!result.installed) {
        writeOut(
          ui.info(
            options.force
              ? `Hooks already installed in ${shown}, as documented for actor ${ui.bold(actor)}.`
              : `Hooks already installed in ${shown}. Use --force to refresh them.`,
          ),
        );
      } else {
        const { kept } = result;
        const one = kept.length === 1;
        const keptNote =
          kept.length === 0
            ? ""
            : options.force
              ? `; the ${hooksText(kept)} ${one ? "was" : "were"} up to date`
              : `; kept the existing ${hooksText(kept)} (--force replaces ${one ? "it" : "them"})`;
        writeOut(
          ui.success(
            `Installed the ${hooksText(result.written)} in ${shown} for actor ${ui.bold(actor)}${keptNote}`,
          ),
        );
      }
      if (advice !== null && advice.missing.length > 0) {
        writeOut(delegationText(advice));
      }
    });

  hooks
    .command("run")
    .description(
      `what an installed hook runs for its event (${HOOK_EVENTS.join(", ")}): it reads the harness's JSON on standard input and does the event's work, so the line in ${SETTINGS_RELATIVE_PATH} stays the same in every release; it never fails a session, and exits 4 only at the end of a turn that leaves a claimed task without a state.md`,
    )
    .argument("<event>", `the hook's event: ${HOOK_EVENTS.join(", ")}`)
    .option(
      "--no-check",
      "SessionStart: leave out the report of tasks events check, which runs the project's own check commands",
    )
    .option(
      "--check-every <age>",
      `SessionStart: keep to a check's last run while it is younger than this (default: ${SESSION_START_CHECK_EVERY})`,
    )
    .option(
      "--json",
      "answer in the harness's JSON output form, with exit 0: the context of a session start, the refusal of a turn's end, the message for the person",
    )
    .action(
      async (event: string, options: HookRunOptions, command: Command) => {
        if (!(HOOK_EVENTS as readonly string[]).includes(event)) {
          throw TaskError.usage(
            `Unknown hook event "${event}": tasks hooks run takes ${HOOK_EVENTS.join(", ")}.`,
            { field: "event", value: event, events: [...HOOK_EVENTS] },
          );
        }
        await runHook(event as HookEvent, command, options);
      },
    );

  return hooks;
}
