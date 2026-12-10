import { AnimatePresence, motion } from "motion/react";
import { FileText, Folder, FolderOpen } from "lucide-react";
import type { ReactNode } from "react";
import { useId, useState } from "react";
import { cn } from "@/lib/cn";
import { springSnappy } from "./motion";

/**
 * The tree from the spec's layout, with the files a visitor most needs to
 * understand open for reading. Contents follow the examples in
 * `content/docs/reference/file-format.mdx`.
 */
interface Entry {
  name: string;
  depth: number;
  dir?: boolean;
  note: string;
  file?: FileKey;
}

type FileKey = "config" | "manifest" | "state" | "log";

const ENTRIES: Entry[] = [
  { name: ".tasks/", depth: 0, dir: true, note: "" },
  { name: "config.yml", depth: 1, note: "version: 2", file: "config" },
  { name: "index.md", depth: 1, note: "generated overview" },
  { name: "auth-rework/", depth: 1, dir: true, note: "a task" },
  { name: "task.md", depth: 2, note: "its manifest" },
  { name: "design.md", depth: 2, note: "decisions" },
  { name: "token-schema/", depth: 2, dir: true, note: "a part of it" },
  { name: "task.md", depth: 3, note: "the manifest", file: "manifest" },
  { name: "state.md", depth: 3, note: "the resume point", file: "state" },
  { name: "log.md", depth: 3, note: "history", file: "log" },
  { name: "wire-refresh/", depth: 2, dir: true, note: "another part" },
  { name: ".archive/", depth: 1, dir: true, note: "archived tasks" },
];

const FILES: Record<
  FileKey,
  { path: string; caption: string; lines: ReactNode[] }
> = {
  manifest: {
    path: ".tasks/auth-rework/token-schema/task.md",
    caption:
      "Frontmatter the tooling owns, and a body you write yourself. The path is the id.",
    lines: [
      <D key="a">---</D>,
      <KV
        key="b"
        k="status"
        v={<span className="status-progress">PAUSED</span>}
      />,
      <KV key="c" k="priority" v="high" />,
      <KV key="d" k="depends_on" v="[auth-rework/audit-claims]" />,
      <KV key="e" k="finishes_after" v="[]" />,
      <KV key="f" k="assignee" v="alice" />,
      <KV key="g" k="claimed_by" v="null" />,
      <KV key="h" k="claimed_session" v="null" />,
      <D key="i">---</D>,
      "",
      <H key="j"># Design the token schema</H>,
      "",
      <D key="k">## Acceptance criteria</D>,
      <D key="l">- [ ] Refresh tokens are single-use</D>,
    ],
  },
  state: {
    path: ".tasks/auth-rework/token-schema/state.md",
    caption:
      "The resume point. Pausing is refused without it; the next session reads it first.",
    lines: [
      <H key="a">## Done</H>,
      "- Claims table drafted in design.md; the refresh claim is new.",
      "",
      <H key="b">## Verified</H>,
      "- Token fixtures parse under the new schema (12/12).",
      "",
      <H key="c">## Open</H>,
      "- design.md and src/auth/claims.ts are uncommitted, on branch auth-schema.",
      "",
      <H key="d">## Next</H>,
      "- Decide the refresh-token lifetime with alice.",
    ],
  },
  log: {
    path: ".tasks/auth-rework/token-schema/log.md",
    caption:
      "History only, appended by the CLI. Its heading grammar is part of the spec.",
    lines: [
      <H key="a">## 2026-09-21T16:40:12Z agent s:7f3a</H>,
      <span key="b">
        pause: <span className="status-progress">IN_PROGRESS</span> →{" "}
        <span className="status-progress">PAUSED</span>
      </span>,
      "Claims table drafted; refresh-token lifetime still open.",
      "",
      <H key="c">## 2026-09-22T08:02:41Z alice via agent</H>,
      <span key="d">
        done: <span className="status-progress">PAUSED</span> →{" "}
        <span className="status-done">DONE</span>
      </span>,
      "Schema agreed. Committed as abc123.",
    ],
  },
  config: {
    path: ".tasks/config.yml",
    caption:
      "Marks the tree and its version. Scope and projects across repositories are optional.",
    lines: [<KV key="a" k="version" v="2" />],
  },
};

export function FileExplorer() {
  const [selected, setSelected] = useState<FileKey>("manifest");
  const panelId = useId();
  const file = FILES[selected];

  return (
    <div className="demo-frame overflow-hidden rounded-2xl p-px shadow-2xl shadow-black/20">
      <div className="grid overflow-hidden rounded-[calc(1rem-1px)] bg-term-bg md:grid-cols-[minmax(0,17rem)_1fr] xl:grid-cols-[minmax(0,20rem)_1fr]">
        <nav
          aria-label="Files in a .tasks tree"
          className="border-b border-white/8 bg-term-chrome/60 p-3 md:border-r md:border-b-0"
        >
          <ul className="font-mono text-[12.5px]">
            {ENTRIES.map((entry, i) => {
              const active = entry.file === selected;
              const Icon = entry.dir
                ? entry.depth < 2
                  ? FolderOpen
                  : Folder
                : FileText;
              const body = (
                <>
                  <Icon
                    className={cn(
                      "size-3.5 shrink-0",
                      entry.dir ? "text-term-accent" : "text-term-dim",
                      active && "text-term-fg",
                    )}
                    aria-hidden
                  />
                  <span className="truncate">{entry.name}</span>
                  {entry.note && entry.depth > 0 ? (
                    <span className="ml-auto hidden truncate pl-2 text-[11px] text-term-dim/80 xl:inline">
                      {entry.note}
                    </span>
                  ) : null}
                </>
              );
              const indent = {
                paddingLeft: `${0.625 + entry.depth * 0.875}rem`,
              };

              return (
                <li key={i} className="relative">
                  {active ? (
                    <motion.span
                      layoutId="explorer-active"
                      className="absolute inset-0 rounded-md bg-fd-primary/15 ring-1 ring-fd-primary/30"
                      transition={springSnappy}
                    />
                  ) : null}
                  {entry.file ? (
                    <button
                      type="button"
                      aria-controls={panelId}
                      aria-pressed={active}
                      onClick={() => setSelected(entry.file!)}
                      style={indent}
                      className={cn(
                        "relative flex h-8 w-full items-center gap-2 rounded-md pr-2 text-left transition-colors",
                        active
                          ? "text-term-fg"
                          : "text-term-fg/85 hover:bg-white/5 hover:text-term-fg",
                      )}
                    >
                      {body}
                    </button>
                  ) : (
                    <div
                      style={indent}
                      className="flex h-8 items-center gap-2 pr-2 text-term-dim"
                    >
                      {body}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </nav>

        <div
          id={panelId}
          className="flex min-h-[23rem] min-w-0 flex-col"
          aria-live="polite"
        >
          <div className="flex h-10 items-center gap-2 border-b border-white/8 px-4 font-mono text-[11px] text-term-dim">
            <FileText className="size-3.5" aria-hidden />
            <span className="truncate">{file.path}</span>
          </div>
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={selected}
              className="flex flex-1 flex-col"
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4, transition: { duration: 0.12 } }}
              transition={springSnappy}
            >
              <pre className="flex-1 overflow-x-auto p-5 font-mono text-[12.5px]/[1.8] text-term-fg">
                {file.lines.map((line, i) => (
                  <span key={i} className="block min-h-[1.8em]">
                    {line}
                  </span>
                ))}
              </pre>
              <p className="border-t border-white/8 px-5 py-3.5 text-[13px]/6 text-term-dim">
                {file.caption}
              </p>
            </motion.div>
          </AnimatePresence>
        </div>
      </div>
    </div>
  );
}

function D({ children }: { children: ReactNode }) {
  return <span className="text-term-dim">{children}</span>;
}

function H({ children }: { children: ReactNode }) {
  return <span className="text-term-accent">{children}</span>;
}

function KV({ k, v }: { k: string; v: ReactNode }) {
  return (
    <span>
      <span className="text-term-cyan">{k}</span>: {v}
    </span>
  );
}
