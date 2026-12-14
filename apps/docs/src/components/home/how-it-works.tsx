import { AnimatePresence, motion, useScroll, useSpring } from "motion/react";
import type { ReactNode } from "react";
import { useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { Code, spring, springSnappy } from "./motion";
import { Blank, Cmd, Ok, Out, Situation, Status, Terminal } from "./terminal";

interface Stage {
  title: string;
  body: ReactNode;
  session: ReactNode;
}

const STAGES: Stage[] = [
  {
    title: "Describe the work",
    body: (
      <>
        Create a task at a path and say what it waits on. A task inside another
        task is a part of it; the directories on the way are created for you.
      </>
    ),
    session: (
      <>
        <Cmd>tasks new auth-rework/wire-refresh &quot;Wire refresh&quot;</Cmd>
        <Ok>
          {"new "}
          <b>auth-rework/wire-refresh</b>
        </Ok>
        <Blank />
        <Cmd>tasks dep add wire-refresh token-schema</Cmd>
        <Ok>
          {"dep add "}
          <b>auth-rework/wire-refresh</b>
          {": auth-rework/token-schema"}
        </Ok>
      </>
    ),
  },
  {
    title: "Claim it",
    body: (
      <>
        A claim records who took the task and in which session, and fails if the
        task is blocked or another live session has it. Claim before working,
        not after.
      </>
    ),
    session: (
      <>
        <Cmd>tasks ready</Cmd>
        <Out dim>{" ID                         SITUATION   TITLE"}</Out>
        <Out>
          {" auth-rework/token-schema   "}
          <Situation value="ready" />
          {"       Design the token schema"}
        </Out>
        <Out dim>{"# wire-refresh is blocked, so it is not listed"}</Out>
        <Blank />
        <Cmd>tasks claim token-schema --session s1</Cmd>
        <Ok>
          {"claim "}
          <b>auth-rework/token-schema</b>
          {": "}
          <Status value="PAUSED" />
          {" → "}
          <Status value="IN_PROGRESS" />
        </Ok>
      </>
    ),
  },
  {
    title: "Leave a resume point",
    body: (
      <>
        Before stopping, write <Code>state.md</Code>: done, verified, open,
        next. Pausing without one is refused, so the next session starts where
        this one stopped.
      </>
    ),
    session: (
      <>
        <Cmd>
          tasks pause token-schema --session s1 -m &quot;Lifetime open&quot;
        </Cmd>
        <Ok>
          {"pause "}
          <b>auth-rework/token-schema</b>
          {": "}
          <Status value="IN_PROGRESS" />
          {" → "}
          <Status value="PAUSED" />
        </Ok>
        <Out dim>{"# state.md tells the next session where it stopped"}</Out>
        <Blank />
        <Cmd>tasks claim --next --session s2</Cmd>
        <Ok>
          {"claim "}
          <b>auth-rework/token-schema</b>
          {": "}
          <Status value="PAUSED" />
          {" → "}
          <Status value="IN_PROGRESS" />
        </Ok>
      </>
    ),
  },
  {
    title: "Finish it",
    body: (
      <>
        A parent is done only when its parts are, and completing a task unblocks
        whatever was waiting on it, so the next <Code>ready</Code> answer is
        different.
      </>
    ),
    session: (
      <>
        <Cmd>
          tasks done token-schema --session s2 -m &quot;Schema agreed&quot;
        </Cmd>
        <Ok>
          {"done "}
          <b>auth-rework/token-schema</b>
          {": "}
          <Status value="IN_PROGRESS" />
          {" → "}
          <Status value="DONE" />
        </Ok>
        <Out dim>{"# wire-refresh is now ready"}</Out>
        <Blank />
        <Cmd>tasks ready</Cmd>
        <Out dim>{" ID                         SITUATION   TITLE"}</Out>
        <Out>
          {" auth-rework/wire-refresh   "}
          <Situation value="ready" />
          {"       Wire refresh"}
        </Out>
      </>
    ),
  },
];

/**
 * Four steps on the left scroll past a terminal that stays put on the right
 * and changes to the step in the middle of the viewport. Below `lg` there is
 * no room to pin anything, so each step carries its own terminal.
 */
export function HowItWorks() {
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLOListElement>(null);
  const { scrollYProgress } = useScroll({
    target: listRef,
    offset: ["start 0.5", "end 0.5"],
  });
  const progress = useSpring(scrollYProgress, {
    stiffness: 200,
    damping: 40,
    restDelta: 0.001,
  });

  return (
    <div className="grid grid-cols-1 gap-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] lg:gap-16">
      <ol ref={listRef} className="relative">
        <span
          className="absolute top-2 bottom-2 left-[15px] hidden w-px bg-fd-border lg:block"
          aria-hidden
        />
        <motion.span
          className="absolute top-2 bottom-2 left-[15px] hidden w-px origin-top bg-fd-primary lg:block"
          style={{ scaleY: progress }}
          aria-hidden
        />
        {STAGES.map((stage, i) => (
          <motion.li
            key={stage.title}
            className="relative py-6 lg:flex lg:min-h-[46vh] lg:items-center lg:py-0"
            onViewportEnter={() => setActive(i)}
            viewport={{ margin: "-50% 0px -50% 0px" }}
          >
            <div className="flex gap-5">
              <motion.span
                className={cn(
                  "relative z-10 flex size-8 shrink-0 items-center justify-center rounded-full border font-mono text-xs font-medium",
                )}
                animate={{
                  backgroundColor:
                    active >= i
                      ? "var(--color-fd-primary)"
                      : "var(--color-fd-background)",
                  borderColor:
                    active >= i
                      ? "var(--color-fd-primary)"
                      : "var(--color-fd-border)",
                  color:
                    active >= i
                      ? "var(--color-fd-primary-foreground)"
                      : "var(--color-fd-muted-foreground)",
                }}
                transition={springSnappy}
                aria-hidden
              >
                {i + 1}
              </motion.span>
              <motion.div
                className="min-w-0 flex-1"
                animate={{ opacity: active === i ? 1 : 0.8 }}
                transition={spring}
              >
                <h3 className="text-2xl font-semibold tracking-[-0.02em]">
                  {stage.title}
                </h3>
                <p className="mt-3 max-w-md text-base/7 text-fd-muted-foreground">
                  {stage.body}
                </p>
                <Terminal className="mt-6 lg:hidden">{stage.session}</Terminal>
              </motion.div>
            </div>
          </motion.li>
        ))}
      </ol>

      <div className="hidden lg:block">
        <div className="sticky top-[calc(50vh-11rem)]">
          <div className="relative">
            <div
              className="absolute -inset-6 -z-10 rounded-[2rem] bg-fd-primary/10 blur-2xl"
              aria-hidden
            />
            <div className="mb-3 flex gap-1.5" aria-hidden>
              {STAGES.map((stage, i) => (
                <motion.span
                  key={stage.title}
                  className="h-1 flex-1 rounded-full"
                  animate={{
                    backgroundColor:
                      i <= active
                        ? "var(--color-fd-primary)"
                        : "var(--color-fd-border)",
                  }}
                  transition={springSnappy}
                />
              ))}
            </div>
            <Terminal
              title={`step ${active + 1} of ${STAGES.length} — ~/acme-api`}
            >
              <span className="block h-[15.5rem]">
                <AnimatePresence mode="wait" initial={false}>
                  <motion.span
                    className="block"
                    key={active}
                    initial={{ opacity: 0, y: 10, filter: "blur(4px)" }}
                    animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
                    exit={{
                      opacity: 0,
                      y: -6,
                      filter: "blur(4px)",
                      transition: { duration: 0.15 },
                    }}
                    transition={springSnappy}
                  >
                    {STAGES[active].session}
                  </motion.span>
                </AnimatePresence>
              </span>
            </Terminal>
          </div>
        </div>
      </div>
    </div>
  );
}
