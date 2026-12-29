import { Mismatch, type OmittedGroup } from "./document.js";
import { isDiagnostic } from "./diagnostics.js";

/** What a runner's own summary says, by status word. */
export type Counts = ReadonlyMap<string, number>;

/** Reads `1 failed, 2 passed` or `1 failed | 2 passed`; anything else is no summary. */
export function parseCounts(text: string, separator: string): Counts | undefined {
  const counts = new Map<string, number>();
  for (const part of text.split(separator)) {
    const match = /^\s*(\d+) ([a-z][a-z ]*?)\s*$/.exec(part);
    if (match === null || counts.has(match[2] ?? "")) {
      return undefined;
    }
    counts.set(match[2] ?? "", Number(match[1]));
  }
  return counts;
}

/** The evidence a claim rests on: lines found in the text against the summary. */
export function requireEqual(what: string, found: number, stated: number): void {
  if (found !== stated) {
    throw new Mismatch(
      `${what}: found ${String(found)}, but the summary says ${String(stated)}`,
    );
  }
}

const CUT_OFF =
  /\b\d+ (?:more )?(?:lines?|characters|chars|bytes|tokens) (?:truncated|omitted|hidden|skipped)\b|\boutput truncated\b/i;

/**
 * Rejects a run in which equal counts could be a coincidence: a result that is glued
 * to the output of the application would not be counted, and a line that imitates a
 * result would then take its place. The same goes for text that somebody cut out.
 */
export function rejectUnclear(text: string, glued: RegExp): void {
  if (glued.test(text)) {
    throw new Mismatch("A test result is mixed with other output on one line");
  }
  if (CUT_OFF.test(text)) {
    throw new Mismatch("The output was cut");
  }
}

/**
 * Collects passing-test lines per file or suite.
 *
 * A line that reads like a diagnostic stays, even though the counts prove that the
 * test passed; so does a line the runner itself marks as slow.
 */
export class PassingTests {
  readonly #groups = new Map<
    string,
    { lines: number[]; tests: number; marker: (tests: number) => string }
  >();

  /** Adds one passing test that is printed on `lines`. Returns whether it is omitted. */
  add(
    key: string,
    lines: readonly number[],
    texts: readonly string[],
    marker: (tests: number) => string,
    slow = false,
  ): boolean {
    if (slow || texts.some(isDiagnostic)) {
      return false;
    }
    const group = this.#groups.get(key) ?? { lines: [], tests: 0, marker };
    group.lines.push(...lines);
    group.tests += 1;
    this.#groups.set(key, group);
    return true;
  }

  /** Adds lines that only frame tests which are already in the group `key`. */
  addFrame(key: string, line: number): void {
    this.#groups.get(key)?.lines.push(line);
  }

  groups(): OmittedGroup[] {
    return [...this.#groups.values()].map(({ lines, tests, marker }) => ({
      lines: lines.sort((a, b) => a - b),
      marker: marker(tests),
    }));
  }
}

export function omittedTests(tests: number): string {
  return `[... ${String(tests)} passing ${tests === 1 ? "test" : "tests"} omitted]`;
}
