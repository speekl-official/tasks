import { motion } from "motion/react";
import { Bot } from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";
import { cn } from "@/lib/cn";
import { springSnappy } from "./motion";

type Role = "Reader" | "Writer" | "Manager" | "Agent";

const ROLES: [Role, string][] = [
  ["Reader", "Parses a tree and answers questions about it. Never writes."],
  ["Writer", "Creates and modifies tasks, preserving every invariant."],
  ["Manager", "Writer, plus claims, sessions, validation, and archival."],
  [
    "Agent",
    "Works tasks for an actor: a session token on every command, a resume point before it leaves.",
  ],
];

/**
 * The conformance roles as the spec defines them: cumulative (a Writer is a
 * Reader, a Manager is a Writer), with Agent on its own axis, acting through
 * a Manager. Pointing at a role lights it up in the diagram.
 */
export function Roles() {
  const [active, setActive] = useState<Role>("Manager");

  return (
    <div className="grid items-center gap-10 lg:grid-cols-2 lg:gap-16">
      <ul className="space-y-2">
        {ROLES.map(([role, meaning]) => {
          const on = role === active;
          return (
            <li key={role}>
              <button
                type="button"
                aria-pressed={on}
                onPointerEnter={() => setActive(role)}
                onFocus={() => setActive(role)}
                onClick={() => setActive(role)}
                className={cn(
                  "relative flex w-full gap-4 rounded-2xl px-5 py-4 text-left transition-colors",
                  on
                    ? "text-fd-foreground"
                    : "text-fd-muted-foreground hover:text-fd-foreground",
                )}
              >
                {on ? (
                  <motion.span
                    layoutId="role-active"
                    className="absolute inset-0 rounded-2xl border border-fd-border bg-fd-card shadow-sm"
                    transition={springSnappy}
                  />
                ) : null}
                <span
                  className={cn(
                    "relative w-20 shrink-0 font-mono text-sm font-medium",
                    on && "text-fd-primary",
                  )}
                >
                  {role}
                </span>
                <span className="relative text-[15px]/6">{meaning}</span>
              </button>
            </li>
          );
        })}
      </ul>

      <div className="flex items-center gap-4 sm:gap-6" aria-hidden>
        <Box
          label="Agent"
          on={active === "Agent"}
          className="flex w-24 shrink-0 flex-col items-center justify-center gap-2 py-6 sm:w-28"
        >
          <Bot className="size-5" />
        </Box>
        <div className="flex flex-col items-center gap-1 font-mono text-[10px] text-fd-muted-foreground">
          <motion.span
            className="h-px w-8 bg-fd-border sm:w-12"
            animate={{
              backgroundColor:
                active === "Agent"
                  ? "var(--color-fd-primary)"
                  : "var(--color-fd-border)",
            }}
          />
          acts through
        </div>
        <Box
          label="Manager"
          on={active === "Manager"}
          className="flex-1 p-4 pt-10 sm:p-5 sm:pt-11"
        >
          <Box
            label="Writer"
            on={active === "Writer"}
            className="p-4 pt-10 sm:p-5 sm:pt-11"
          >
            <Box
              label="Reader"
              on={active === "Reader"}
              className="h-20 sm:h-24"
            />
          </Box>
        </Box>
      </div>
    </div>
  );
}

function Box({
  label,
  on,
  className,
  children,
}: {
  label: Role;
  on: boolean;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <motion.div
      className={cn("relative rounded-2xl border", className)}
      animate={{
        borderColor: on ? "var(--color-fd-primary)" : "var(--color-fd-border)",
        backgroundColor: on
          ? "color-mix(in oklab, var(--color-fd-primary) 9%, transparent)"
          : "color-mix(in oklab, var(--color-fd-card) 70%, transparent)",
        scale: on ? 1.015 : 1,
      }}
      transition={springSnappy}
    >
      <span
        className={cn(
          "absolute top-3 left-4 font-mono text-[11px] font-medium transition-colors",
          on ? "text-fd-primary" : "text-fd-muted-foreground",
          label === "Agent" && "static",
        )}
      >
        {label}
      </span>
      {children}
    </motion.div>
  );
}
