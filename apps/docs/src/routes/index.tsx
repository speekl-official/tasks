import { createFileRoute, Link } from "@tanstack/react-router";
import { HomeLayout } from "fumadocs-ui/layouts/home";
import { MotionConfig, motion } from "motion/react";
import {
  ArrowRight,
  ArrowUpRight,
  Bot,
  Braces,
  ScrollText,
  Terminal as TerminalIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { baseOptions } from "@/lib/layout.shared";
import {
  appName,
  gitConfig,
  packageName,
  siteUrl,
  specVersion,
  standardName,
} from "@/lib/shared";
import { AuthorCards } from "@/components/author";
import { Bento } from "@/components/home/bento";
import { FileExplorer } from "@/components/home/file-explorer";
import { Hero } from "@/components/home/hero";
import { HowItWorks } from "@/components/home/how-it-works";
import { InstallCommand } from "@/components/home/install-command";
import {
  Code,
  Container,
  Reveal,
  SectionHeading,
  Spotlight,
  spring,
} from "@/components/home/motion";
import { Roles } from "@/components/home/roles";

export const Route = createFileRoute("/")({
  component: Home,
  head: () => {
    const title = `${standardName} — An open format for agent task state`;
    const description =
      "An open format for tracking agent work that outlives a single session. Tasks are directories with a markdown manifest under .tasks/, committed with your code, with the resume point the next session reads. @speekl/tasks is the reference implementation.";

    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
      ],
      links: [{ rel: "canonical", href: `${siteUrl}/` }],
    };
  },
});

function Home() {
  return (
    // "user": springs that move things become fades for anyone who has asked
    // their system for reduced motion.
    <MotionConfig reducedMotion="user">
      {/* HomeLayout renders the <main> itself, so these are siblings inside it. */}
      <HomeLayout {...baseOptions()} className="landing">
        <Hero />
        <WhatIsIt />
        <Why />
        <HowItWorksSection />
        <WhereToUse />
        <OpenFormat />
        <GetStarted />
        <Author />
        <Footer />
      </HomeLayout>
    </MotionConfig>
  );
}

function Section({
  id,
  children,
  className,
}: {
  id?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section id={id} className={className}>
      <Container className="py-24 sm:py-32">{children}</Container>
    </section>
  );
}

/* -------------------------------------------------------------------------- */

function WhatIsIt() {
  return (
    <Section id="format">
      <div className="grid items-end gap-8 lg:grid-cols-[1fr_auto]">
        <SectionHeading
          eyebrow={`What is ${standardName}`}
          title="A directory of markdown files. That is the whole format."
        >
          <p>
            Each task is a directory holding a <Code>task.md</Code>: a YAML
            frontmatter block the tooling owns, and a body you write yourself.
            Beside it live the files the next session reads. A task&apos;s path
            is its id, and a task inside another task is a part of its
            deliverable.
          </p>
        </SectionHeading>
        <Reveal delay={0.1}>
          <p className="max-w-xs text-sm/6 text-fd-muted-foreground lg:text-right">
            Pick a file to open it. A person with a text editor can do anything
            the tooling can — and the tooling can repair what they get wrong.
          </p>
        </Reveal>
      </div>

      <Reveal className="mt-12" delay={0.05}>
        <FileExplorer />
      </Reveal>
    </Section>
  );
}

/* -------------------------------------------------------------------------- */

function Why() {
  return (
    <Section id="why" className="section-tint">
      <SectionHeading
        eyebrow={`Why ${standardName}`}
        title="State that survives losing the context."
      >
        <p>
          Left alone, an agent invents somewhere to put it: a{" "}
          <Code>TODO.md</Code>, a checklist buried in a pull request, a plan
          rewritten every session. None of that survives a second agent working
          in parallel, says what is ready to start, or tells the next session
          where the work stopped. A shared format does all three.
        </p>
      </SectionHeading>

      <div className="mt-14">
        <Bento />
      </div>
    </Section>
  );
}

/* -------------------------------------------------------------------------- */

function HowItWorksSection() {
  return (
    <Section id="how">
      <SectionHeading
        eyebrow="How it works"
        title="Two questions, answered the same way by every tool."
      >
        <p>
          <strong className="font-medium text-fd-foreground">
            What can be worked on right now
          </strong>
          , and{" "}
          <strong className="font-medium text-fd-foreground">
            what must the next session read to continue?
          </strong>{" "}
          A task is ready when it is free, everything it depends on is done, and
          nothing above it is still being planned. Every write happens under one
          lock per tree, so two agents never both win.
        </p>
      </SectionHeading>

      <div className="mt-16">
        <HowItWorks />
      </div>
    </Section>
  );
}

/* -------------------------------------------------------------------------- */

const CONSUMERS = [
  {
    icon: TerminalIcon,
    title: "The CLI",
    body: `${packageName} is the reference implementation. It enforces every rule in the specification, and it is the fastest way to try the format.`,
  },
  {
    icon: Bot,
    title: "An agent, directly",
    body: "Agents already read and write files. An agent can open the directory, parse the frontmatter, and answer what is ready without installing anything.",
  },
  {
    icon: Braces,
    title: "Something you build",
    body: "A CI check, an editor plugin, a dashboard, an MCP server. Pick a conformance role and implement against the spec.",
  },
];

function WhereToUse() {
  return (
    <Section id="where" className="section-tint">
      <SectionHeading
        eyebrow={`Where to use ${standardName}`}
        title="Anything that can read a directory can read a task tree."
      >
        <p>
          The format is the interface, so nothing is obliged to shell out to a
          particular tool.
        </p>
      </SectionHeading>

      <div className="mt-14 grid gap-4 md:grid-cols-3">
        {CONSUMERS.map((consumer, i) => (
          <motion.div
            key={consumer.title}
            initial={{ opacity: 0, y: 24 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: "0px 0px -60px 0px" }}
            transition={{ ...spring, delay: i * 0.08 }}
          >
            <Spotlight className="group h-full rounded-3xl border border-fd-border bg-fd-card p-7 transition-transform duration-300 hover:-translate-y-1">
              <span className="relative flex size-11 items-center justify-center rounded-xl border border-fd-border bg-gradient-to-b from-fd-background to-fd-muted shadow-sm">
                <consumer.icon className="size-5 text-fd-primary" aria-hidden />
              </span>
              <h3 className="relative mt-6 text-lg font-semibold tracking-tight">
                {consumer.title}
              </h3>
              <p className="relative mt-2 text-[15px]/7 text-fd-muted-foreground">
                {consumer.body}
              </p>
            </Spotlight>
          </motion.div>
        ))}
      </div>
    </Section>
  );
}

/* -------------------------------------------------------------------------- */

function OpenFormat() {
  return (
    <Section id="open">
      <SectionHeading
        eyebrow="An open format"
        title="Written apart from any tool. Versioned on its own."
      >
        <p>
          <Code>{standardName}</Code> {specVersion} is current. An
          implementation states which role it fills, so you know what it can be
          trusted to do. Where the spec and an implementation disagree, that is
          a bug in one of them.
        </p>
      </SectionHeading>

      <Reveal className="mt-14">
        <Roles />
      </Reveal>
    </Section>
  );
}

/* -------------------------------------------------------------------------- */

function GetStarted() {
  return (
    <section className="relative isolate overflow-hidden">
      <div
        className="cta-glow pointer-events-none absolute inset-0 -z-10"
        aria-hidden
      />
      <Container className="py-28 text-center sm:py-36">
        <Reveal>
          <p className="font-mono text-xs font-medium tracking-wide text-fd-primary uppercase">
            Get started
          </p>
          <h2 className="mx-auto mt-5 max-w-3xl text-5xl/[1] font-semibold tracking-[-0.045em] text-balance sm:text-7xl/[0.95]">
            Give the next session{" "}
            <span className="text-gradient">somewhere to start.</span>
          </h2>
          <p className="mx-auto mt-6 max-w-xl text-lg/8 text-pretty text-fd-muted-foreground">
            Install the reference implementation and work your first task, or
            read the complete definition of {standardName} {specVersion}.
          </p>
        </Reveal>

        <Reveal
          delay={0.1}
          className="mt-10 flex flex-col items-center justify-center gap-3 sm:flex-row"
        >
          <Link
            to="/docs/$"
            params={{ _splat: "quickstart" }}
            className="group inline-flex h-12 items-center gap-2 rounded-full bg-fd-foreground px-6 text-[15px] font-medium text-fd-background shadow-lg shadow-black/10 transition-[transform,opacity] duration-100 hover:opacity-90 active:scale-[0.97]"
          >
            Quick start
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
            Specification
          </Link>
        </Reveal>

        <Reveal delay={0.2} className="mt-8 flex justify-center">
          <InstallCommand command="npm i -g @speekl/tasks" />
        </Reveal>
      </Container>
    </section>
  );
}

function Author() {
  return (
    <Section id="authors">
      <SectionHeading title="Maintainers" />
      <Reveal className="mt-12">
        <AuthorCards />
      </Reveal>
    </Section>
  );
}

/* -------------------------------------------------------------------------- */

function Footer() {
  const links = [
    { label: "Quick start", to: "quickstart" },
    { label: "Specification", to: "spec" },
  ];
  const external = [
    { label: "npm", href: `https://www.npmjs.com/package/${packageName}` },
    {
      label: "GitHub",
      href: `https://github.com/${gitConfig.user}/${gitConfig.repo}`,
    },
  ];

  return (
    <footer className="border-t border-fd-border">
      <Container className="flex flex-col gap-6 py-10 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="inline-flex items-baseline gap-1.5 font-mono text-[15px] tracking-tight">
            <span className="text-fd-primary" aria-hidden>
              $
            </span>
            <span className="font-semibold">{appName}</span>
          </p>
          <p className="mt-1 text-sm text-fd-muted-foreground">
            An open format for agent task state.
          </p>
        </div>
        <nav aria-label="Footer">
          <ul className="flex flex-wrap gap-x-6 gap-y-2 text-sm text-fd-muted-foreground">
            {links.map((link) => (
              <li key={link.label}>
                <Link
                  to="/docs/$"
                  params={{ _splat: link.to }}
                  className="transition-colors hover:text-fd-foreground"
                >
                  {link.label}
                </Link>
              </li>
            ))}
            {external.map((link) => (
              <li key={link.label}>
                <a
                  href={link.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-0.5 transition-colors hover:text-fd-foreground"
                >
                  {link.label}
                  <ArrowUpRight className="size-3.5" aria-hidden />
                </a>
              </li>
            ))}
          </ul>
        </nav>
      </Container>
    </footer>
  );
}
