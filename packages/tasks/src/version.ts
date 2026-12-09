// Replaced at build time (tsup/vitest `define`) with the package.json version,
// so `tasks -v` and the published version can never disagree.
declare const __PKG_VERSION__: string;

/** The version of this CLI, as its `package.json` has it. */
export const VERSION = __PKG_VERSION__;

/** A number of a version: no leading zero. */
const NUMBER = String.raw`(?:0|[1-9]\d*)`;
/** An identifier of a pre-release: a number, or alphanumerics and hyphens. */
const PRERELEASE_ID = String.raw`(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)`;
/** An identifier of a build: alphanumerics and hyphens, never empty. */
const BUILD_ID = "[0-9A-Za-z-]+";

/**
 * A whole version by the grammar of semantic versioning: three numbers,
 * then a pre-release and a build, each optional (`1.2.0`, `1.2.0-beta.1`,
 * `1.2.0+abc`), nothing else. Numbers carry no leading zero, and every
 * identifier after them is non-empty (`2.0.0-..` and `2.0.0+++` are not
 * versions).
 */
const VERSION_PATTERN = new RegExp(
  `^(${NUMBER})\\.(${NUMBER})\\.(${NUMBER})` +
    `(?:-${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*)?` +
    `(?:\\+${BUILD_ID}(?:\\.${BUILD_ID})*)?$`,
);

/** `text`, trimmed, when it is a whole version; `null` otherwise. */
export function wholeVersion(text: string): string | null {
  const trimmed = text.trim();
  return VERSION_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * Whether version `a` is older than, the same as or newer than `b`, by their
 * three numbers; `null` when either is not a whole version (`1.2.0`, with or
 * without a pre-release or build after the third number).
 */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | null {
  const numbers = (text: string): number[] | null => {
    const match = VERSION_PATTERN.exec(text.trim());
    return match === null ? null : match.slice(1, 4).map(Number);
  };
  const left = numbers(a);
  const right = numbers(b);
  if (left === null || right === null) return null;
  for (let at = 0; at < 3; at += 1) {
    if (left[at]! !== right[at]!) return left[at]! < right[at]! ? -1 : 1;
  }
  return 0;
}
