import type { CommandContext } from "../context.js";
import { isTaskError } from "../errors.js";
import { assertActingActorListed } from "./actors.js";
import type { Config } from "./config.js";
import { loadConfig } from "./config.js";
import type { LockPayload } from "./lock.js";
import { holderText, isLockBusy, withTreeLock } from "./lock.js";
import type { LoadedTree } from "./projects.js";
import { refreshIndexFor, snapshotFromContext } from "./snapshot.js";
import { nowIso } from "./time.js";
import type { Tree } from "./tree.js";

/** What a mutation sees inside the lock: the tree as it is right now. */
export interface Fresh {
  load: LoadedTree;
  tree: Tree;
  /** One timestamp for everything the mutation stamps and logs. */
  now: string;
  /**
   * The local tree's configuration as it is inside the lock: `tree.config`
   * for a local write, read again for a write into a listed project, whose
   * permission it grants. A decision the local configuration makes (the
   * scope of `claim --next`) is taken from it.
   */
  localConfig: Config;
}

export interface MutationOptions<T = unknown> {
  /**
   * Regenerate `index.md` afterwards when it exists; on by default. A
   * function decides from what the mutation returned, so a call that wrote
   * nothing leaves the index as it is.
   */
  refreshIndex?: boolean | ((value: T) => boolean);
  /**
   * Refuse the write when the local roster does not list the acting
   * identity; on by default. Off for a write that records no actor — the
   * regeneration of `index.md`.
   */
  checkActor?: boolean;
}

/**
 * Run a write against one tree. The tree's lock is taken, the tree and its
 * `config.yml` are re-read inside it before `fn` decides anything (whatever
 * the command read earlier may be stale), and after the write the tree is
 * re-read again, by the same configuration, so
 * every later lookup sees the result and `index.md` follows it. A command
 * that writes several trees calls this once per tree: there are no
 * cross-tree transactions.
 */
export async function withMutation<T>(
  context: CommandContext,
  load: LoadedTree,
  fn: (fresh: Fresh) => Promise<T>,
  options: MutationOptions<T> = {},
): Promise<T> {
  const refresh = (value: T): boolean =>
    typeof options.refreshIndex === "function"
      ? options.refreshIndex(value)
      : options.refreshIndex !== false;
  if (options.checkActor !== false) {
    assertActingActorListed(
      context.tree.config,
      context.project,
      context.identity.actor,
    );
  }
  const result = await withTreeLock(load.project.tasksDir, async () => {
    // The manifests and config.yml as they are now: what the command read
    // before it waited for the lock may have changed meanwhile.
    const before = await context.projects.reload(load);
    context.gates.invalidate();
    const localConfig = await grantInForce(
      context,
      before,
      options.checkActor !== false,
    );

    const value = await fn({
      load: before,
      tree: before.tree,
      now: nowIso(),
      localConfig,
    });

    const after = await context.projects.reload(before, {
      config: before.tree.config,
    });
    context.gates.invalidate();
    if (refresh(value)) {
      await refreshIndexFor(snapshotFromContext(context), after);
    }
    return value;
  });

  // A write into a listed tree can change what the local overview says
  // (`blocked by backend:x` comes and goes with that task), so the local
  // index follows it too, under its own lock, once the foreign one is free.
  if (refresh(result) && !load.local) {
    await refreshLocalIndex(context, load);
  }
  return result;
}

/**
 * Decide a write without making it: everything `withMutation` does up to
 * the write. The acting identity is checked before and inside, the tree's
 * lock is taken with the same wait and the same `locked` refusal, and the
 * tree and its `config.yml` are re-read inside it, so `fn` decides from what
 * the real run would find and never from the middle of another command's
 * cascade. The lock is released without a write and `index.md` is left as it
 * is; a `.locks/` the lock had to create goes with it.
 */
export async function withPreview<T>(
  context: CommandContext,
  load: LoadedTree,
  fn: (fresh: Fresh) => Promise<T>,
): Promise<T> {
  assertActingActorListed(
    context.tree.config,
    context.project,
    context.identity.actor,
  );
  return withTreeLock(
    load.project.tasksDir,
    async () => {
      const before = await context.projects.reload(load);
      context.gates.invalidate();
      const localConfig = await grantInForce(context, before, true);
      return fn({
        load: before,
        tree: before.tree,
        now: nowIso(),
        localConfig,
      });
    },
    { leaveNoTrace: true },
  );
}

/**
 * The local configuration as it is inside the lock of the tree `before` was
 * read from, and what it grants: the acting actor is listed by it (when
 * `checkActor`), and a listed project is still listed. The local
 * `config.yml` is what makes another tree writable from here, so a write
 * into one is decided by it as it is now, not as it was when the command
 * started waiting: an alias removed, retargeted, or an actor dropped from
 * the roster meanwhile refuses the write. Reading it needs no local lock.
 */
async function grantInForce(
  context: CommandContext,
  before: LoadedTree,
  checkActor: boolean,
): Promise<Config> {
  const config = before.local
    ? before.tree.config
    : await loadConfig(context.projects.local.project.tasksDir);
  if (checkActor) {
    assertActingActorListed(config, context.project, context.identity.actor);
  }
  if (!before.local) await context.projects.assertListed(before, config);
  return config;
}

/**
 * The write is done by now, so a local lock that stays busy fails nothing:
 * it only leaves `index.md` behind, which `validate` reports and the next
 * local write or `reindex` regenerates. The index is regenerated from the
 * local tree and its `config.yml` as they are inside the local lock, which
 * may have changed while the foreign write ran; a configuration that cannot
 * be read there any more leaves the index behind the same way. Anything
 * else is still an error.
 */
async function refreshLocalIndex(
  context: CommandContext,
  written: LoadedTree,
): Promise<void> {
  const local = context.projects.local;
  const notRefreshed = (why: string, then: string): void => {
    context.diagnose(
      `${context.projects.qualifier(written) ?? written.project.root} was written, but this tree's index.md was not refreshed: ${why}. Run \`tasks reindex\` once ${then}.`,
    );
  };
  try {
    await withTreeLock(local.project.tasksDir, async () => {
      let fresh: LoadedTree;
      try {
        fresh = await context.projects.reload(local);
      } catch (err) {
        if (!isTaskError(err)) throw err;
        notRefreshed(err.message.replace(/\.$/, ""), "it is fixed");
        return;
      }
      context.gates.invalidate();
      await refreshIndexFor(snapshotFromContext(context), fresh);
    });
  } catch (err) {
    if (!isLockBusy(err)) throw err;
    const holder = holderText(
      (err.details?.holder as LockPayload | null | undefined) ?? null,
    );
    notRefreshed(`the tree is locked${holder}`, "it is free");
  }
}
