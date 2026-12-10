import { Link } from "@tanstack/react-router";
import {
  AnimatePresence,
  motion,
  useInView,
  useReducedMotion,
  useScroll,
  useTransform,
} from "motion/react";
import { ArrowRight, RotateCcw, ScrollText } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { specVersion, standardName } from "@/lib/shared";
import { InstallCommand } from "./install-command";
import { Container, spring, springSnappy } from "./motion";
import { Status } from "./terminal";

const HEADLINE: { words: string[]; accent?: boolean }[] = [
  { words: ["A", "task", "format"] },
  { words: ["for", "AI", "agents"], accent: true },
];

export function Hero() {
  let index = 0;
  return (
    <section className="relative isolate overflow-hidden">
      <HeroBackdrop />

      <Container className="relative pt-16 pb-20 text-center sm:pt-24 sm:pb-28">
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={spring}
        >
          <Link
            to="/docs/$"
            params={{ _splat: "spec" }}
            className="group inline-flex h-9 items-center gap-2.5 rounded-full border border-fd-border bg-fd-background/60 pr-3 pl-2 text-sm text-fd-muted-foreground backdrop-blur-md transition-colors hover:text-fd-foreground"
          >
            <span className="relative flex size-2" aria-hidden>
              <span className="absolute inset-0 animate-ping rounded-full bg-fd-primary opacity-60 motion-reduce:hidden" />
              <span className="relative size-2 rounded-full bg-fd-primary" />
            </span>
            <span>
              <span className="font-mono text-fd-foreground">
                {standardName}
              </span>{" "}
              {specVersion} specification
            </span>
            <span className="h-4 w-px bg-fd-border" aria-hidden />
            <span className="inline-flex items-center gap-1 font-medium text-fd-foreground">
              Read it
              <ArrowRight
                className="size-3.5 transition-transform group-hover:translate-x-0.5"
                aria-hidden
              />
            </span>
          </Link>
        </motion.div>

        <h1 className="mx-auto mt-8 max-w-4xl text-[3.25rem]/[0.95] font-semibold tracking-[-0.05em] sm:text-7xl/[0.95] lg:text-[5.75rem]/[0.92]">
          {HEADLINE.map((line, row) => (
            <span
              key={row}
              // The gradient shows only inside the line box, and the tight
              // leading ends that box above descenders; pad it down to cover
              // the "g", then take the space back so the spacing is unchanged.
              className={
                line.accent
                  ? "text-gradient -mb-[0.14em] block pb-[0.22em]"
                  : "block pb-[0.08em]"
              }
            >
              {line.words.map((word) => {
                const delay = 0.12 + index++ * 0.07;
                return (
                  <motion.span
                    key={word}
                    className="inline-block whitespace-pre"
                    initial={{ opacity: 0, y: "0.35em", filter: "blur(10px)" }}
                    animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
                    transition={{ ...spring, delay }}
                  >
                    {word}{" "}
                  </motion.span>
                );
              })}
            </span>
          ))}
        </h1>

        <motion.p
          className="mx-auto mt-7 max-w-2xl text-lg/8 text-pretty text-fd-muted-foreground sm:text-xl/8"
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ ...spring, delay: 0.55 }}
        >
          <span className="font-mono text-[0.92em] text-fd-foreground">
            {standardName}
          </span>{" "}
          is an open format for work that outlives a single session. Tasks are
          markdown in your repository, committed with the code they describe,
          with the resume point the next session reads to continue.
        </motion.p>

        <motion.div
          className="mt-10 flex flex-col items-center justify-center gap-3 sm:flex-row"
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ ...spring, delay: 0.65 }}
        >
          <Link
            to="/docs/$"
            params={{ _splat: "quickstart" }}
            className="group inline-flex h-12 items-center gap-2 rounded-full bg-fd-foreground px-6 text-[15px] font-medium text-fd-background shadow-lg shadow-black/10 transition-[transform,opacity] duration-100 hover:opacity-90 active:scale-[0.97]"
          >
            Get started
            <ArrowRight
              className="size-4 transition-transform group-hover:translate-x-0.5"
              aria-hidden
            />
          </Link>
          <Link
            to="/docs/$"
            params={{ _splat: "spec" }}
            className="inline-flex h-12 items-center gap-2 rounded-full border border-fd-border bg-fd-background/60 px-6 text-[15px] font-medium backdrop-blur-md transition-[transform,background-color] duration-100 hover:bg-fd-accent active:scale-[0.97]"
          >
            <ScrollText className="size-4" aria-hidden />
            Read the spec
          </Link>
        </motion.div>

        <motion.div
          className="mt-8 flex flex-col items-center gap-2.5"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ ...spring, delay: 0.8 }}
        >
          <InstallCommand command="npm i -g @speekl/tasks" />
          <span className="text-xs text-fd-muted-foreground">
            The reference implementation · Node 20+
          </span>
        </motion.div>

        <HeroDemo />

        <ul className="mx-auto mt-14 grid max-w-3xl grid-cols-2 gap-y-4 font-mono text-xs tracking-wide text-fd-muted-foreground uppercase sm:grid-cols-4">
          {["No server", "No account", "No network", "Just git"].map(
            (item, i) => (
              <motion.li
                key={item}
                className="flex items-center justify-center gap-2"
                initial={{ opacity: 0, y: 8 }}
                whileInView={{ opacity: 1, y: 0 }}
                viewport={{ once: true }}
                transition={{ ...spring, delay: i * 0.08 }}
              >
                <span
                  className="size-1 rounded-full bg-fd-primary"
                  aria-hidden
                />
                {item}
              </motion.li>
            ),
          )}
        </ul>
      </Container>
    </section>
  );
}

function HeroBackdrop() {
  return (
    <div className="pointer-events-none absolute inset-0 -z-10" aria-hidden>
      <div className="hero-grid absolute inset-0" />
      <div className="hero-glow absolute top-[-18rem] left-1/2 h-[42rem] w-[64rem]" />
      <div className="absolute inset-x-0 bottom-0 h-40 bg-gradient-to-b from-transparent to-fd-background" />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* The demo: an agent session in a terminal, and the tree it changes.         */
/* -------------------------------------------------------------------------- */

type Situation = "ready" | "working" | "blocked" | "done";
type StatusName = "TODO" | "IN_PROGRESS" | "PAUSED" | "DONE";

interface Row {
  id: string;
  status: StatusName;
  situation: Situation;
  detail?: string;
}

type Tree = Record<string, Row>;

const INITIAL_TREE: Tree = {
  "audit-claims": { id: "audit-claims", status: "DONE", situation: "done" },
  "token-schema": {
    id: "token-schema",
    status: "PAUSED",
    situation: "ready",
    detail: "state.md",
  },
  "wire-refresh": {
    id: "wire-refresh",
    status: "TODO",
    situation: "blocked",
    detail: "waits on token-schema",
  },
};

interface Step {
  cmd: string;
  out: ReactNode[];
  /** The rows this step changes, and the row it puts in focus. */
  tree?: Partial<Record<string, Partial<Row>>>;
  focus: string;
}

const HEADER = " ID                         SITUATION   TITLE";

const STEPS: Step[] = [
  {
    cmd: "tasks ready",
    out: [
      <Dim key="h">{HEADER}</Dim>,
      <>
        {" auth-rework/token-schema   "}
        <span className="text-term-cyan">ready</span>
        {"       Design the token schema"}
      </>,
    ],
    focus: "token-schema",
  },
  {
    cmd: "tasks claim --next --session s2",
    out: [
      <Ok key="ok">
        {"claim "}
        <b>auth-rework/token-schema</b>
        {": "}
        <Status value="PAUSED" />
        {" → "}
        <Status value="IN_PROGRESS" />
      </Ok>,
      <Dim key="c">
        {"# state.md → Next: decide the refresh-token lifetime"}
      </Dim>,
    ],
    tree: {
      "token-schema": {
        status: "IN_PROGRESS",
        situation: "working",
        detail: "claimed by s2",
      },
    },
    focus: "token-schema",
  },
  {
    cmd: 'tasks done token-schema --session s2 -m "Schema agreed"',
    out: [
      <Ok key="ok">
        {"done "}
        <b>auth-rework/token-schema</b>
        {": "}
        <Status value="IN_PROGRESS" />
        {" → "}
        <Status value="DONE" />
      </Ok>,
      <Dim key="c">
        {"# wire-refresh was waiting on it, so it is ready now"}
      </Dim>,
    ],
    tree: {
      "token-schema": { status: "DONE", situation: "done", detail: undefined },
      "wire-refresh": { situation: "ready", detail: "unblocked" },
    },
    focus: "wire-refresh",
  },
  {
    cmd: "tasks ready",
    out: [
      <Dim key="h">{HEADER}</Dim>,
      <>
        {" auth-rework/wire-refresh   "}
        <span className="text-term-cyan">ready</span>
        {"       Wire refresh"}
      </>,
    ],
    focus: "wire-refresh",
  },
];

interface Frame {
  /** Steps whose command and output are fully printed. */
  printed: number;
  /** The command being typed, if one is. */
  typing: string | null;
  tree: Tree;
  focus: string | null;
  finished: boolean;
}

const START: Frame = {
  printed: 0,
  typing: null,
  tree: INITIAL_TREE,
  focus: null,
  finished: false,
};

function applyStep(tree: Tree, step: Step): Tree {
  if (!step.tree) return tree;
  const next = { ...tree };
  for (const [id, patch] of Object.entries(step.tree)) {
    next[id] = { ...next[id], ...patch };
  }
  return next;
}

const END: Frame = {
  printed: STEPS.length,
  typing: null,
  tree: STEPS.reduce(applyStep, INITIAL_TREE),
  focus: STEPS[STEPS.length - 1].focus,
  finished: true,
};

function useDemo(active: boolean, reduced: boolean) {
  const [frame, setFrame] = useState<Frame>(START);
  const [run, setRun] = useState(0);

  useEffect(() => {
    // Reduced motion shows the finished demo at once; see the return below.
    if (!active || reduced) return;

    let cancelled = false;
    const timers: number[] = [];
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        timers.push(window.setTimeout(resolve, ms));
      });

    void (async () => {
      setFrame(START);
      await wait(run === 0 ? 1100 : 400);
      for (const [i, step] of STEPS.entries()) {
        for (let c = 1; c <= step.cmd.length; c++) {
          if (cancelled) return;
          setFrame((f) => ({ ...f, typing: step.cmd.slice(0, c) }));
          await wait(22 + Math.random() * 38);
        }
        await wait(380);
        if (cancelled) return;
        setFrame((f) => ({
          ...f,
          printed: i + 1,
          typing: null,
          tree: applyStep(f.tree, step),
          focus: step.focus,
        }));
        await wait(1500);
      }
      if (!cancelled) setFrame((f) => ({ ...f, finished: true }));
    })();

    return () => {
      cancelled = true;
      timers.forEach((t) => window.clearTimeout(t));
    };
  }, [active, reduced, run]);

  return {
    frame: reduced ? END : frame,
    replay: () => setRun((r) => r + 1),
  };
}

function HeroDemo() {
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, { once: true, amount: 0.3 });
  const reduced = useReducedMotion() ?? false;
  const { frame, replay } = useDemo(inView, reduced);

  // The window starts tipped back and settles flat as it scrolls up, the way
  // a device turns toward you on a product page.
  const { scrollYProgress } = useScroll({
    target: ref,
    offset: ["start end", "start 0.35"],
  });
  const rotateX = useTransform(scrollYProgress, [0, 1], [18, 0]);
  const scale = useTransform(scrollYProgress, [0, 1], [0.92, 1]);

  return (
    <div className="mt-16 [perspective:1600px] sm:mt-20">
      <motion.div
        ref={ref}
        style={reduced ? undefined : { rotateX, scale }}
        initial={{ opacity: 0, y: 40 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ ...spring, duration: 1.1, delay: 0.75 }}
        className="relative mx-auto max-w-5xl origin-top"
      >
        <div
          className="absolute -inset-x-10 -top-10 -bottom-20 -z-10 rounded-[3rem] bg-fd-primary/20 opacity-70 blur-3xl dark:bg-fd-primary/15"
          aria-hidden
        />
        <div
          role="img"
          aria-label="Demo: an agent session finds the ready task, claims it, reads its resume point and finishes it; the task that was waiting on it becomes ready."
          className="demo-frame rounded-2xl p-px text-left shadow-2xl shadow-black/30"
        >
          <div
            className="overflow-hidden rounded-[calc(1rem-1px)] bg-term-bg"
            aria-hidden
          >
            <WindowChrome finished={frame.finished} onReplay={replay} />
            <div className="grid lg:grid-cols-[1fr_300px]">
              <DemoTerminal frame={frame} />
              <DemoTree frame={frame} />
            </div>
          </div>
        </div>
      </motion.div>
    </div>
  );
}

function WindowChrome({
  finished,
  onReplay,
}: {
  finished: boolean;
  onReplay: () => void;
}) {
  return (
    <div className="relative flex h-11 items-center border-b border-white/8 bg-term-chrome px-4">
      <span className="flex gap-1.5">
        <span className="size-3 rounded-full bg-[#ff5f57]" />
        <span className="size-3 rounded-full bg-[#febc2e]" />
        <span className="size-3 rounded-full bg-[#28c840]" />
      </span>
      <span className="absolute left-1/2 -translate-x-1/2 font-mono text-xs text-term-dim">
        agent session — ~/acme-api
      </span>
      <AnimatePresence>
        {finished ? (
          <motion.button
            type="button"
            onClick={onReplay}
            // The frame is hidden from assistive tech as a whole; the button
            // is a visual nicety, so it stays out of the tab order too.
            tabIndex={-1}
            initial={{ opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.9 }}
            transition={springSnappy}
            className="ml-auto inline-flex h-7 items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-3 font-mono text-[11px] text-term-fg transition-colors hover:bg-white/10 active:scale-95"
          >
            <RotateCcw className="size-3" />
            replay
          </motion.button>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

function DemoTerminal({ frame }: { frame: Frame }) {
  return (
    <div className="h-[22rem] overflow-hidden p-4 font-mono text-[11.5px]/[1.75] text-term-fg sm:h-[24rem] sm:p-6 sm:text-[13px]/[1.8]">
      <pre className="min-w-max">
        {STEPS.slice(0, frame.printed).map((step, i) => (
          <motion.span
            key={i}
            className="block"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            transition={springSnappy}
          >
            {i > 0 ? <span className="block h-3" /> : null}
            <Prompt>{step.cmd}</Prompt>
            {step.out.map((line, j) => (
              <motion.span
                key={j}
                className="block"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ ...springSnappy, delay: 0.08 + j * 0.12 }}
              >
                {line}
              </motion.span>
            ))}
          </motion.span>
        ))}
        {frame.printed > 0 && frame.typing !== null ? (
          <span className="block h-3" />
        ) : null}
        {!frame.finished ? (
          <Prompt>
            {frame.typing ?? ""}
            <span className="caret" />
          </Prompt>
        ) : null}
      </pre>
    </div>
  );
}

function Prompt({ children }: { children: ReactNode }) {
  return (
    <span className="block">
      <span className="text-term-accent select-none">$ </span>
      {children}
    </span>
  );
}

function Ok({ children }: { children: ReactNode }) {
  return (
    <>
      <span className="text-term-success">✓ </span>
      {children}
    </>
  );
}

function Dim({ children }: { children: ReactNode }) {
  return <span className="text-term-dim">{children}</span>;
}

const SITUATION_STYLE: Record<Situation, string> = {
  ready: "bg-term-cyan/15 text-term-cyan ring-term-cyan/30",
  working: "bg-status-progress/15 text-status-progress ring-status-progress/30",
  blocked: "bg-red-400/10 text-red-400 ring-red-400/25",
  done: "bg-term-success/15 text-term-success ring-term-success/30",
};

function DemoTree({ frame }: { frame: Frame }) {
  return (
    <div className="border-t border-white/8 bg-white/[0.02] p-4 font-mono text-[12px] sm:p-5 lg:border-t-0 lg:border-l">
      <p className="mb-3 text-[11px] tracking-wide text-term-dim uppercase">
        .tasks/auth-rework/
      </p>
      <ul className="space-y-2">
        {Object.values(frame.tree).map((row) => {
          const focused = frame.focus === row.id;
          return (
            <li key={row.id} className="relative">
              {focused ? (
                <motion.span
                  layoutId="demo-focus"
                  className="absolute inset-0 rounded-lg bg-white/[0.06] ring-1 ring-white/10"
                  transition={springSnappy}
                />
              ) : null}
              <div className="relative flex items-start justify-between gap-3 px-3 py-2.5">
                <div className="min-w-0">
                  <p className="truncate text-term-fg">{row.id}/</p>
                  <AnimatePresence mode="popLayout" initial={false}>
                    <motion.p
                      key={`${row.status}-${row.detail ?? ""}`}
                      className="mt-0.5 truncate text-[11px] text-term-dim"
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -6 }}
                      transition={springSnappy}
                    >
                      <Status value={row.status} />
                      {row.detail ? ` · ${row.detail}` : ""}
                    </motion.p>
                  </AnimatePresence>
                </div>
                <AnimatePresence mode="popLayout" initial={false}>
                  <motion.span
                    key={row.situation}
                    className={cn(
                      "shrink-0 rounded-full px-2 py-0.5 text-[10.5px] ring-1",
                      SITUATION_STYLE[row.situation],
                    )}
                    initial={{ opacity: 0, scale: 0.8 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.8 }}
                    transition={springSnappy}
                  >
                    {row.situation}
                  </motion.span>
                </AnimatePresence>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
