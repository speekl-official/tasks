import { motion, useInView, useReducedMotion } from "motion/react";
import { Check, GitCommitHorizontal, Lock } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { Spotlight, spring, springSnappy } from "./motion";

/**
 * The four reasons for a shared format, each with a small scene that plays
 * once when the tile scrolls into view. The scenes illustrate the rule in the
 * copy beside them; none of them claims anything the copy does not.
 */
export function Bento() {
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-6">
      <Tile
        className="lg:col-span-2"
        title="One source of truth"
        body="Task state is committed with the code it describes, so it branches, merges, and reviews like everything else in the repo."
        delay={0}
      >
        <CommitsScene />
      </Tile>
      <Tile
        className="lg:col-span-4"
        title="Safe to run in parallel"
        body="Every write takes the tree's one lock, and a claim records the session that holds it. Two agents cannot pick up the same task, and a crashed session's claim is taken over, not lost."
        delay={0.08}
      >
        <ParallelScene />
      </Tile>
      <Tile
        className="lg:col-span-4"
        title="Resumable by design"
        body="Pausing is refused until the task has a state.md, its resume point. The next session reads it first and starts where the last one stopped."
        delay={0}
      >
        <ResumeScene />
      </Tile>
      <Tile
        className="lg:col-span-2"
        title="Order that means something"
        body={
          'Tasks declare what they wait on, and a parent waits for its parts, so "what can I start right now" is a real answer instead of a guess.'
        }
        delay={0.08}
      >
        <OrderScene />
      </Tile>
    </div>
  );
}

function Tile({
  title,
  body,
  children,
  className,
  delay,
}: {
  title: string;
  body: string;
  children: ReactNode;
  className?: string;
  delay: number;
}) {
  return (
    <motion.div
      className={className}
      initial={{ opacity: 0, y: 28 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: "0px 0px -60px 0px" }}
      transition={{ ...spring, delay }}
    >
      <Spotlight className="flex h-full flex-col overflow-hidden rounded-3xl border border-fd-border bg-fd-card">
        <div
          className="relative flex h-64 items-center justify-center overflow-hidden border-b border-fd-border bg-fd-muted/40 px-3 sm:px-6"
          aria-hidden
        >
          <div className="tile-dots absolute inset-0" />
          {children}
        </div>
        <div className="p-6 sm:p-7">
          <h3 className="text-lg font-semibold tracking-tight">{title}</h3>
          <p className="mt-2 text-[15px]/7 text-fd-muted-foreground">{body}</p>
        </div>
      </Spotlight>
    </motion.div>
  );
}

/** Steps through `count` stages once the element is in view. */
function useStage(count: number, interval: number, startDelay = 400) {
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, { once: true, amount: 0.5 });
  const reduced = useReducedMotion() ?? false;
  const [stage, setStage] = useState(0);

  useEffect(() => {
    // Reduced motion shows the final stage at once; see the return below.
    if (!inView || reduced) return;
    const timers: number[] = [];
    for (let s = 1; s < count; s++) {
      timers.push(
        window.setTimeout(() => setStage(s), startDelay + (s - 1) * interval),
      );
    }
    return () => timers.forEach((t) => window.clearTimeout(t));
  }, [inView, reduced, count, interval, startDelay]);

  return { ref, stage: reduced ? count - 1 : stage };
}

/* -- One source of truth: a git log where every commit carries both. ------- */

const COMMITS = [
  {
    sha: "a1c9e2",
    msg: "auth: single-use refresh tokens",
    task: "done token-schema",
  },
  { sha: "7f3a10", msg: "auth: claims table", task: "state.md written" },
  { sha: "3be4d1", msg: "plan the auth rework", task: "new auth-rework" },
];

function CommitsScene() {
  const { ref, stage } = useStage(COMMITS.length + 1, 380);
  return (
    <div ref={ref} className="relative w-full max-w-xs">
      <motion.span
        className="absolute top-3 bottom-3 left-[11px] w-px origin-top bg-fd-border"
        initial={{ scaleY: 0 }}
        animate={{ scaleY: stage > 0 ? 1 : 0 }}
        transition={{ ...spring, duration: 1.2 }}
      />
      <ul className="space-y-3">
        {COMMITS.map((commit, i) => (
          <motion.li
            key={commit.sha}
            className="relative flex items-start gap-3"
            initial={{ opacity: 0, x: -8 }}
            animate={stage > i ? { opacity: 1, x: 0 } : { opacity: 0, x: -8 }}
            transition={springSnappy}
          >
            <span className="relative z-10 mt-1 flex size-[23px] shrink-0 items-center justify-center rounded-full border border-fd-border bg-fd-card">
              <GitCommitHorizontal className="size-3.5 text-fd-muted-foreground" />
            </span>
            <span className="min-w-0 rounded-xl border border-fd-border bg-fd-card px-3 py-2 shadow-sm">
              <span className="block truncate text-[13px] font-medium">
                {commit.msg}
              </span>
              <span className="mt-1 flex items-center gap-1.5 font-mono text-[10.5px] text-fd-muted-foreground">
                {commit.sha}
                <span className="rounded bg-fd-primary/12 px-1.5 py-px text-fd-primary">
                  .tasks/ {commit.task}
                </span>
              </span>
            </span>
          </motion.li>
        ))}
      </ul>
    </div>
  );
}

/* -- Parallel: two sessions run `claim --next`; the lock serialises them. -- */

function ParallelScene() {
  // 0 idle · 1 s1 through the lock · 2 s1 claimed, s2 through · 3 both claimed
  const { ref, stage } = useStage(4, 900, 500);
  return (
    <div
      ref={ref}
      className="grid w-full max-w-xl grid-cols-[auto_auto_minmax(0,1fr)] items-center gap-3 sm:grid-cols-[1fr_auto_1fr] sm:gap-6"
    >
      <div className="space-y-3">
        <Agent name="s1" active={stage >= 1} />
        <Agent name="s2" active={stage >= 2} />
      </div>

      <div className="flex flex-col items-center gap-2">
        <motion.span
          className="flex size-14 items-center justify-center rounded-2xl border border-fd-border bg-fd-card shadow-sm"
          animate={
            stage === 1 || stage === 2
              ? { scale: [1, 1.08, 1], borderColor: "var(--color-fd-primary)" }
              : { scale: 1, borderColor: "var(--color-fd-border)" }
          }
          transition={{ duration: 0.5 }}
        >
          <Lock className="size-5 text-fd-primary" />
        </motion.span>
        <span className="font-mono text-[10.5px] text-fd-muted-foreground">
          tree lock
        </span>
      </div>

      <div className="space-y-3">
        <Claim task="token-schema" owner="s1" claimed={stage >= 2} />
        <Claim task="audit-claims" owner="s2" claimed={stage >= 3} />
      </div>
    </div>
  );
}

function Agent({ name, active }: { name: string; active: boolean }) {
  return (
    <motion.div
      className="flex items-center gap-2 rounded-xl border border-fd-border bg-fd-card px-3 py-2 font-mono text-[11.5px] shadow-sm"
      animate={{ x: active ? 6 : 0 }}
      transition={springSnappy}
    >
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full transition-colors duration-300",
          active ? "bg-fd-primary" : "bg-fd-muted-foreground/40",
        )}
      />
      <span className="truncate">
        <span className="hidden text-fd-muted-foreground sm:inline">
          claim --next
        </span>{" "}
        <span className="hidden sm:inline">--session </span>
        {name}
      </span>
    </motion.div>
  );
}

function Claim({
  task,
  owner,
  claimed,
}: {
  task: string;
  owner: string;
  claimed: boolean;
}) {
  return (
    <motion.div
      className="rounded-xl border bg-fd-card px-3 py-2 shadow-sm"
      animate={{
        borderColor: claimed
          ? "color-mix(in oklab, var(--color-status-progress) 55%, transparent)"
          : "var(--color-fd-border)",
      }}
      transition={{ duration: 0.4 }}
    >
      <p className="truncate font-mono text-[11.5px]">{task}</p>
      <motion.p
        className="mt-0.5 truncate font-mono text-[10.5px]"
        animate={{ opacity: claimed ? 1 : 0.55 }}
      >
        {claimed ? (
          <span className="status-progress">
            <span className="hidden sm:inline">IN_PROGRESS · </span>
            {owner}
          </span>
        ) : (
          <span className="text-status-ready">ready</span>
        )}
      </motion.p>
    </motion.div>
  );
}

/* -- Resumable: a paused session leaves state.md; the next one starts at Next. */

const STATE = [
  ["Done", "Claims table drafted in design.md"],
  ["Verified", "Token fixtures parse (12/12)"],
  ["Open", "src/auth/claims.ts, branch auth-schema"],
  ["Next", "Decide the refresh-token lifetime"],
] as const;

function ResumeScene() {
  // 0 idle · 1–4 sections written · 5 s1 paused · 6 s2 picks up at Next
  const { ref, stage } = useStage(7, 420, 400);
  return (
    <div ref={ref} className="flex w-full max-w-xl items-center gap-3 sm:gap-5">
      <Session
        name="s1"
        label={stage >= 5 ? "paused" : "working"}
        dim={stage >= 5}
      />

      <div className="relative min-w-0 flex-1 rounded-2xl border border-fd-border bg-fd-card p-4 shadow-lg shadow-black/5">
        <p className="mb-2 font-mono text-[10.5px] text-fd-muted-foreground">
          state.md
        </p>
        <ul className="space-y-1.5">
          {STATE.map(([section, text], i) => {
            const isNext = section === "Next";
            return (
              <motion.li
                key={section}
                className={cn(
                  "relative rounded-md px-2 py-1 text-[12px] leading-snug",
                )}
                initial={{ opacity: 0, y: 4 }}
                animate={
                  stage > i ? { opacity: 1, y: 0 } : { opacity: 0, y: 4 }
                }
                transition={springSnappy}
              >
                {isNext ? (
                  <motion.span
                    className="absolute inset-0 rounded-md bg-fd-primary/12 ring-1 ring-fd-primary/40"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: stage >= 6 ? 1 : 0 }}
                    transition={{ duration: 0.4 }}
                  />
                ) : null}
                <span className="relative">
                  <span className="font-mono text-[10.5px] font-medium text-fd-primary">
                    {section}
                  </span>{" "}
                  <span className="text-fd-muted-foreground">{text}</span>
                </span>
              </motion.li>
            );
          })}
        </ul>
      </div>

      <Session
        name="s2"
        label={stage >= 6 ? "reads it first" : "—"}
        dim={stage < 6}
      />
    </div>
  );
}

function Session({
  name,
  label,
  dim,
}: {
  name: string;
  label: string;
  dim: boolean;
}) {
  return (
    <motion.div
      className="hidden w-24 shrink-0 rounded-xl border border-fd-border bg-fd-card px-3 py-2.5 text-center shadow-sm sm:block"
      animate={{ opacity: dim ? 0.45 : 1, scale: dim ? 0.96 : 1 }}
      transition={spring}
    >
      <p className="font-mono text-[11px]">session {name}</p>
      <p className="mt-0.5 truncate text-[10.5px] text-fd-muted-foreground">
        {label}
      </p>
    </motion.div>
  );
}

/* -- Order: finishing one task makes the one waiting on it ready. ---------- */

function OrderScene() {
  // 0 initial · 1 token-schema done · 2 wire-refresh ready
  const { ref, stage } = useStage(3, 1000, 700);
  const nodes = [
    { id: "audit-claims", state: "done" as const },
    {
      id: "token-schema",
      state: stage >= 1 ? ("done" as const) : ("working" as const),
    },
    {
      id: "wire-refresh",
      state: stage >= 2 ? ("ready" as const) : ("blocked" as const),
    },
  ];
  return (
    <div ref={ref} className="flex w-full max-w-[13rem] flex-col items-stretch">
      {nodes.map((node, i) => (
        <div key={node.id} className="flex flex-col items-center">
          {i > 0 ? (
            <span className="relative h-5 w-px overflow-hidden bg-fd-border">
              <motion.span
                className="absolute inset-0 origin-top bg-term-success"
                initial={{ scaleY: 0 }}
                animate={{ scaleY: nodes[i - 1].state === "done" ? 1 : 0 }}
                transition={spring}
              />
            </span>
          ) : null}
          <motion.div
            layout
            className="flex w-full items-center justify-between gap-2 rounded-xl border border-fd-border bg-fd-card px-3 py-2 shadow-sm"
          >
            <span className="truncate font-mono text-[11.5px]">{node.id}</span>
            <NodeBadge state={node.state} />
          </motion.div>
        </div>
      ))}
    </div>
  );
}

const BADGE = {
  done: "bg-term-success/15 text-status-done",
  working: "bg-status-progress/15 text-status-progress",
  ready: "bg-status-ready/12 text-status-ready",
  blocked: "bg-red-500/10 text-red-600 dark:text-red-400",
} as const;

function NodeBadge({ state }: { state: keyof typeof BADGE }) {
  return (
    <motion.span
      key={state}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px font-mono text-[10px]",
        BADGE[state],
      )}
      initial={{ opacity: 0, scale: 0.85 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={springSnappy}
    >
      {state === "done" ? <Check className="size-2.5" /> : null}
      {state}
    </motion.span>
  );
}
