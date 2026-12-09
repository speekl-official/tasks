import path from "node:path";

import type { Command } from "commander";

import { openContext } from "../context.js";
import type { Situation } from "../core/types.js";
import { situationFilter } from "../core/derive.js";
import { setupNotices } from "../core/notices.js";
import { renderStatus, writeOut } from "../output.js";
import { mineRows } from "./mine.js";
import { malformedOf, spanOf, spanTasks } from "./overview.js";
import { readyRows } from "./ready.js";

/**
 * What `tasks` prints when no command is named and the tree can be read:
 * who the caller is here and four counts, each the number of rows its
 * command would show — `mine`, `list --working`, `ready`, `list --backlog`.
 * They overlap (the caller's inbox is ready too) and need not add up.
 *
 * A screen for people: it has no JSON form, and whatever keeps it from being
 * drawn — no tree, a v1 tree, an invalid configuration — is the caller's to
 * turn into the help. It reads as any command reads, so with a session known
 * it heartbeats, and without one it writes nothing.
 */
export async function showStatus(program: Command): Promise<void> {
  const now = new Date();
  const context = await openContext(program);
  // No scope restricts `mine`; the configured one restricts the rest.
  const whole = await spanOf(context, {}, false, now);
  const scoped =
    context.tree.config.scope === null
      ? whole
      : await spanOf(context, {}, true, now);
  const inSituation = (situation: Situation): number =>
    spanTasks(scoped).filter(situationFilter(situation)).length;

  writeOut(
    renderStatus({
      project: path.basename(context.project.root),
      actor: context.identity.actor,
      via: context.identity.via,
      scope: scoped.scope,
      counts: {
        mine: mineRows(whole).length,
        working: inSituation("working"),
        ready: readyRows(scoped).length,
        backlog: inSituation("backlog"),
      },
      notices: (await setupNotices(context.project.root)).map(
        (notice) => notice.message,
      ),
      // The unscoped span reads every manifest the scoped one does.
      malformed: malformedOf(whole),
    }),
  );
}
