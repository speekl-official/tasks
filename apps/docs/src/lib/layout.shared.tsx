import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";
import { appName, gitConfig, packageName } from "./shared";

export function baseOptions(layout: "home" | "docs" = "home"): BaseLayoutProps {
  // Home needs these links in both the header and the mobile menu.
  // The docs sidebar already lists both destinations in its page tree.
  const on = layout === "docs" ? "nav" : undefined;
  return {
    nav: {
      title: <Wordmark />,
      transparentMode: "top",
    },
    links: [
      // `active: "none"` because /docs/spec is nested under /docs — any
      // url-based rule marks both as current at once.
      { text: "Docs", url: "/docs", active: "none", on },
      { text: "Spec", url: "/docs/spec", active: "none", on },
      {
        text: "npm",
        url: `https://www.npmjs.com/package/${packageName}`,
        external: true,
      },
    ],
    githubUrl: `https://github.com/${gitConfig.user}/${gitConfig.repo}`,
  };
}

/**
 * A shell prompt rather than a logo: the product is a command, so the mark is
 * the thing you actually type.
 */
function Wordmark() {
  return (
    <span className="inline-flex items-baseline gap-1.5 font-mono text-[15px] tracking-tight">
      <span className="text-fd-primary select-none" aria-hidden>
        $
      </span>
      <span className="font-semibold text-fd-foreground">{appName}</span>
    </span>
  );
}
