import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readFileIfExists, writeFileAtomic } from "./fs-utils.js";
import { TaskError } from "../errors.js";
import { VERSION, compareVersions, wholeVersion } from "../version.js";

/** Skill directory name, and therefore the `/tasks` command it installs as. */
export const SKILL_NAME = "tasks";

/** Where agent skills live in a project, per the Agent Skills convention. */
export const SKILLS_RELATIVE_DIR = path.join(".claude", "skills");

const SOURCE_DIRNAME = "skill";
const ENTRY_FILENAME = "SKILL.md";

/**
 * The file an install leaves beside the skill: the version of the CLI that
 * wrote it, one line. It is not part of the skill, which no agent is asked
 * to read it for: it lets a later CLI tell an install that is behind it from
 * one that is ahead of it.
 */
export const SKILL_VERSION_FILENAME = "VERSION";

/**
 * The bundled skill sits at `<package>/skill/`, but this module runs from
 * `dist/` when published and from `src/core/` under vitest. Walk up until the
 * package root is found rather than hardcoding a depth that only holds in one
 * of those layouts.
 */
async function findSkillSource(): Promise<string> {
  let dir = path.dirname(fileURLToPath(import.meta.url));

  for (let depth = 0; depth < 5; depth += 1) {
    const candidate = path.join(dir, SOURCE_DIRNAME);
    try {
      await fs.access(path.join(candidate, ENTRY_FILENAME));
      return candidate;
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  throw TaskError.internal(
    `Bundled skill not found. The ${SOURCE_DIRNAME}/ directory is missing from the installed package.`,
  );
}

async function collectFiles(root: string, prefix = ""): Promise<string[]> {
  const entries = await fs.readdir(path.join(root, prefix), {
    withFileTypes: true,
  });
  const files: string[] = [];

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = path.join(prefix, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(root, relative)));
    } else if (entry.isFile()) {
      files.push(relative);
    }
  }

  return files;
}

/**
 * The version the stamp beside the skill in `dir` names, or `null`: a
 * stamp that is absent, or that is not a whole version once trimmed
 * (`2.0.0oops`), is no stamp.
 */
async function readStamp(dir: string): Promise<string | null> {
  const text = await readFileIfExists(path.join(dir, SKILL_VERSION_FILENAME));
  return text === null ? null : wholeVersion(text);
}

export interface SkillInstallResult {
  /** False when an existing install was left alone; `force` overwrites it. */
  installed: boolean;
  dir: string;
  files: string[];
  skippedReason?: "exists";
}

/**
 * Copy the bundled skill into `<projectRoot>/.claude/skills/tasks/`, so an
 * agent arriving in the repo learns the CLI exists without being told.
 *
 * An existing install is left alone unless `force`, because the user may have
 * edited it — refreshing is an explicit `tasks skill install --force`.
 */
export async function installSkill(
  projectRoot: string,
  options: { force?: boolean } = {},
): Promise<SkillInstallResult> {
  const source = await findSkillSource();
  const dir = path.join(projectRoot, SKILLS_RELATIVE_DIR, SKILL_NAME);

  if (!options.force) {
    try {
      await fs.access(path.join(dir, ENTRY_FILENAME));
      return { installed: false, dir, files: [], skippedReason: "exists" };
    } catch {
      // Not installed yet — fall through and write it.
    }
  }

  // A refresh never goes backwards: a skill a newer CLI installed is the
  // project's, shared through the repository, and replacing it with this
  // version's would take from everyone else what their CLI expects. The
  // stamp exists only where this version or a later one installed.
  const stamp = await readStamp(dir);
  if (stamp !== null && compareVersions(stamp, VERSION) === 1) {
    throw TaskError.conflict(
      `The skill in ${path.join(SKILLS_RELATIVE_DIR, SKILL_NAME)} was installed by tasks ${stamp}, which is newer than this tasks (${VERSION}): upgrade tasks instead of replacing the skill with an older one. To replace it all the same, delete ${path.join(SKILLS_RELATIVE_DIR, SKILL_NAME, SKILL_VERSION_FILENAME)} first.`,
      { kind: "newer-skill", installed: stamp, version: VERSION, dir },
    );
  }

  const relatives = await collectFiles(source);
  const written: string[] = [];

  for (const relative of relatives) {
    const destination = path.join(dir, relative);
    await writeFileAtomic(
      destination,
      await fs.readFile(path.join(source, relative), "utf8"),
    );
    written.push(destination);
  }
  const stampFile = path.join(dir, SKILL_VERSION_FILENAME);
  await writeFileAtomic(stampFile, `${VERSION}\n`);
  written.push(stampFile);

  return { installed: true, dir, files: written };
}

/** The skill installed in a project, as a later CLI finds it. */
export interface InstalledSkill {
  /** The version of the CLI that installed it; `null` when it left none. */
  version: string | null;
  /** Its files are, byte for byte, the ones this CLI ships. */
  current: boolean;
}

/**
 * The skill installed at `<projectRoot>/.claude/skills/tasks/`, or `null`
 * when there is none: which CLI wrote it, and whether it is what this one
 * would write. Reading only; an install is refreshed by its own command.
 */
export async function installedSkill(
  projectRoot: string,
): Promise<InstalledSkill | null> {
  const dir = path.join(projectRoot, SKILLS_RELATIVE_DIR, SKILL_NAME);
  if ((await readFileIfExists(path.join(dir, ENTRY_FILENAME))) === null) {
    return null;
  }
  const version = await readStamp(dir);

  const source = await findSkillSource();
  const shipped = await collectFiles(source);
  const installed = (await collectFiles(dir)).filter(
    (relative) => relative !== SKILL_VERSION_FILENAME,
  );
  let current =
    shipped.length === installed.length &&
    shipped.every((relative, at) => relative === installed[at]);
  for (const relative of current ? shipped : []) {
    const [ours, theirs] = await Promise.all([
      fs.readFile(path.join(source, relative), "utf8"),
      fs.readFile(path.join(dir, relative), "utf8"),
    ]);
    if (ours !== theirs) {
      current = false;
      break;
    }
  }
  return { version, current };
}
