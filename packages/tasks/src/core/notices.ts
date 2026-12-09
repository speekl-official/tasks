import path from "node:path";

import { VERSION, compareVersions } from "../version.js";
import { SETTINGS_RELATIVE_PATH, installedHookForms } from "./hooks.js";
import { SKILLS_RELATIVE_DIR, SKILL_NAME, installedSkill } from "./skill.js";
import type { NoticeJson } from "./types.js";

/**
 * What a project's setup of this CLI needs from a person, found on the way:
 * hooks an older version wrote, a skill an older version installed, a skill
 * a newer version installed, which says the CLI itself is behind. A notice
 * stops nothing. It rides with the entry step, `mine`, so that it reaches
 * whoever starts work in the project, through hooks and a skill of any age:
 * the binary is what is current, and it says so itself.
 *
 * Everything here is read from the repository. Nothing asks a network what
 * the latest version is: a newer version shows when someone who has it
 * refreshes the skill and commits it.
 */

const HOOKS_COMMAND = "tasks hooks install --force";
const SKILL_COMMAND = "tasks skill install --force";
const UPGRADE_COMMAND = "npm install -g @speekl/tasks@latest";

/** The notices for the project at `projectRoot`; none when all is in step. */
export async function setupNotices(projectRoot: string): Promise<NoticeJson[]> {
  const notices: NoticeJson[] = [];

  const forms = await installedHookForms(projectRoot);
  if (forms.legacy.length > 0) {
    const events = forms.legacy.join(", ");
    notices.push({
      kind: "hooks-outdated",
      message: `The tasks hooks in ${SETTINGS_RELATIVE_PATH} (${events}) were written by an older tasks. A person runs \`${HOOKS_COMMAND}\` once to replace them, keeping their actor; the hooks this version writes need no refreshing after an upgrade.`,
      command: HOOKS_COMMAND,
    });
  }

  let skill: Awaited<ReturnType<typeof installedSkill>> = null;
  try {
    skill = await installedSkill(projectRoot);
  } catch {
    // An install that cannot be read is not this command's to report.
  }
  if (skill !== null) {
    const where = path.join(SKILLS_RELATIVE_DIR, SKILL_NAME);
    const order =
      skill.version === null ? -1 : compareVersions(skill.version, VERSION);
    if (order === 1) {
      notices.push({
        kind: "cli-outdated",
        message: `The skill in ${where} was installed by tasks ${skill.version}, which is newer than this tasks (${VERSION}): upgrade it, for example with \`${UPGRADE_COMMAND}\`.`,
        command: UPGRADE_COMMAND,
      });
    } else if (order !== 0 && !skill.current) {
      const by =
        skill.version === null ? "an older tasks" : `tasks ${skill.version}`;
      notices.push({
        kind: "skill-outdated",
        message: `The skill in ${where} was installed by ${by}, and this tasks (${VERSION}) ships another. A person runs \`${SKILL_COMMAND}\` to refresh it.`,
        command: SKILL_COMMAND,
      });
    }
  }
  return notices;
}
