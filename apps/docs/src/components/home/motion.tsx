import { motion } from "motion/react";
import type { ReactNode } from "react";
import { useRef } from "react";
import { cn } from "@/lib/cn";

/**
 * Critically damped springs: no overshoot, because nothing on this page was
 * thrown. `duration` is the spring's perceived response, not a fixed length.
 */
export const spring = { type: "spring", bounce: 0, duration: 0.8 } as const;
export const springSnappy = {
  type: "spring",
  bounce: 0,
  duration: 0.45,
} as const;

/** Content that rises into place the first time it scrolls into view. */
export function Reveal({
  children,
  className,
  delay = 0,
  y = 24,
}: {
  children: ReactNode;
  className?: string;
  delay?: number;
  y?: number;
}) {
  return (
    <motion.div
      className={className}
      initial={{ opacity: 0, y }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: "0px 0px -80px 0px" }}
      transition={{ ...spring, delay }}
    >
      {children}
    </motion.div>
  );
}

export function SectionHeading({
  title,
  children,
  align = "left",
}: {
  title: ReactNode;
  children?: ReactNode;
  align?: "left" | "center";
}) {
  return (
    <Reveal
      className={cn("max-w-3xl", align === "center" && "mx-auto text-center")}
    >
      <h2 className="text-[2rem]/[1.12] font-semibold tracking-[-0.035em] text-balance sm:text-5xl/[1.1]">
        {title}
      </h2>
      {children ? (
        <div className="mt-4 space-y-4 text-base/7 sm:text-lg/8 text-pretty text-fd-muted-foreground">
          {children}
        </div>
      ) : null}
    </Reveal>
  );
}

/**
 * A surface with a soft light that follows the pointer. The position is written
 * straight to CSS variables, so moving the pointer never re-renders React.
 */
export function Spotlight({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={ref}
      onPointerMove={(event) => {
        const el = ref.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        el.style.setProperty("--mx", `${event.clientX - rect.left}px`);
        el.style.setProperty("--my", `${event.clientY - rect.top}px`);
      }}
      className={cn("spotlight relative", className)}
    >
      {children}
    </div>
  );
}

export function Container({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("mx-auto w-full max-w-6xl px-5 sm:px-8", className)}>
      {children}
    </div>
  );
}

export function Code({ children }: { children: ReactNode }) {
  return (
    <code className="rounded-md border border-fd-border bg-fd-muted px-1.5 py-0.5 font-mono text-[0.85em] text-fd-foreground">
      {children}
    </code>
  );
}
