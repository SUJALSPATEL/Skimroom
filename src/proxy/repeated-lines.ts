/**
 * Finds runs of lines in a tool output that already stand in an earlier one.
 *
 * This is the line-level half of `repeat-reference` (see `./repeat-reference.ts`):
 * a file read again after an edit, or an overlapping range of it, shares long runs
 * of lines with the first read without being identical to it.
 *
 * Every distinct line of the indexed texts gets a number, so comparing two lines
 * is comparing two integers and is exact, never a hash guess. A short window of
 * line numbers is hashed to find candidate positions; each candidate is then
 * verified and extended line by line. Indexing every `WINDOW`th window is enough:
 * any run of `MIN_RUN_LINES` lines contains one of them whole.
 */

/** Shortest run of repeated lines worth a reference. */
export const MIN_RUN_LINES = 20;
/** Lines hashed together, and the distance between two indexed windows. */
const WINDOW = 10;
/** Positions kept per window hash; bounds the work for very repetitive text. */
const MAX_POSITIONS = 8;
/** Lines indexed per request. Later texts are then no longer added as sources. */
const MAX_INDEXED_LINES = 500_000;
/** Number of a line that no indexed text has; it matches nothing. */
const UNKNOWN_LINE = -1;

/** A run of lines that repeats a run in one earlier text. Positions are 0-based. */
export interface RepeatedRun<Source> {
  readonly start: number;
  readonly length: number;
  readonly source: Source;
  readonly sourceStart: number;
}

interface IndexedText<Source> {
  readonly source: Source;
  readonly lines: Int32Array;
}

interface Position<Source> {
  readonly text: IndexedText<Source>;
  readonly start: number;
}

function hashWindow(lines: Int32Array, start: number): number {
  let hash = 0;
  for (let index = start; index < start + WINDOW; index += 1) {
    hash = Math.imul(hash ^ (lines[index] ?? 0), 0x9e3779b1);
    hash ^= hash >>> 15;
  }
  return hash;
}

/** Whether two lines are the same known line. */
function sameLine(
  left: Int32Array,
  leftIndex: number,
  right: Int32Array,
  rightIndex: number,
): boolean {
  const line = left[leftIndex];
  return line !== undefined && line !== UNKNOWN_LINE && line === right[rightIndex];
}

/** Index over the lines of earlier texts of one request. */
export class RepeatedLineIndex<Source> {
  readonly #lineNumbers = new Map<string, number>();
  readonly #positions = new Map<number, Position<Source>[]>();
  #indexedLines = 0;

  clear(): void {
    this.#lineNumbers.clear();
    this.#positions.clear();
    this.#indexedLines = 0;
  }

  /** Makes a text available as a source for later ones. */
  add(textLines: readonly string[], source: Source): void {
    if (
      textLines.length < MIN_RUN_LINES ||
      this.#indexedLines + textLines.length > MAX_INDEXED_LINES
    ) {
      return;
    }
    this.#indexedLines += textLines.length;
    const lines = Int32Array.from(textLines, (line) => {
      let number = this.#lineNumbers.get(line);
      if (number === undefined) {
        number = this.#lineNumbers.size;
        this.#lineNumbers.set(line, number);
      }
      return number;
    });
    const text = { source, lines };
    for (let start = 0; start + WINDOW <= lines.length; start += WINDOW) {
      const hash = hashWindow(lines, start);
      const positions = this.#positions.get(hash);
      if (positions === undefined) {
        this.#positions.set(hash, [{ text, start }]);
      } else if (positions.length < MAX_POSITIONS) {
        positions.push({ text, start });
      }
    }
  }

  /**
   * Non-overlapping runs of at least `MIN_RUN_LINES` lines, in order. Each is as
   * long as its source allows; among sources the longest run wins, then the
   * earliest source. `accepts` filters sources.
   */
  find(
    textLines: readonly string[],
    accepts: (source: Source) => boolean,
  ): RepeatedRun<Source>[] {
    const runs: RepeatedRun<Source>[] = [];
    if (textLines.length < MIN_RUN_LINES || this.#positions.size === 0) {
      return runs;
    }
    const lines = Int32Array.from(
      textLines,
      (line) => this.#lineNumbers.get(line) ?? UNKNOWN_LINE,
    );
    let free = 0;
    let index = 0;
    while (index + WINDOW <= lines.length) {
      let best: RepeatedRun<Source> | undefined;
      for (const { text, start } of this.#positions.get(hashWindow(lines, index)) ?? []) {
        if (!accepts(text.source)) {
          continue;
        }
        let before = 0;
        while (
          index - before > free &&
          sameLine(lines, index - before - 1, text.lines, start - before - 1)
        ) {
          before += 1;
        }
        // Also verifies the window itself: a hash collision ends up too short.
        let after = 0;
        while (sameLine(lines, index + after, text.lines, start + after)) {
          after += 1;
        }
        const length = before + after;
        if (after > 0 && length >= MIN_RUN_LINES && length > (best?.length ?? 0)) {
          best = {
            start: index - before,
            length,
            source: text.source,
            sourceStart: start - before,
          };
        }
      }
      if (best === undefined) {
        index += 1;
      } else {
        runs.push(best);
        index = best.start + best.length;
        free = index;
      }
    }
    return runs;
  }
}

/**
 * The numbered file listing inside a tool output, as `cat -n` and the agents' own
 * file readers print it.
 */
export interface NumberedListing {
  /** Index of the listing's first line in the output. */
  readonly start: number;
  readonly firstNumber: number;
  /** Each line from its separator on, so without padding and number. */
  readonly code: readonly string[];
}

const NUMBERED_LINE = /^( *\d{1,9})([\t\u2192])/;

/**
 * Finds the only numbered listing of a text. Numbers must count up by one, share
 * one separator, and be padded to the width of the first: every number can then be
 * written again from its value and the first line alone. Anything else, such as two
 * listings, a gap, or rows of a table that start with an id, gives `undefined`.
 */
export function findNumberedListing(
  lines: readonly string[],
): NumberedListing | undefined {
  let start = -1;
  let firstNumber = 0;
  let width = 0;
  let separator: string | undefined;
  const code: string[] = [];
  for (const [index, line] of lines.entries()) {
    const match = NUMBERED_LINE.exec(line);
    if (match === null) {
      continue;
    }
    const prefix = match[1] ?? "";
    if (start === -1) {
      start = index;
      firstNumber = Number(prefix);
      width = prefix.length;
      separator = match[2];
    }
    if (
      index !== start + code.length ||
      prefix !== String(firstNumber + code.length).padStart(width) ||
      match[2] !== separator
    ) {
      return undefined;
    }
    code.push(line.slice(prefix.length));
  }
  if (code.length < MIN_RUN_LINES || (lines[start - 1]?.includes("\t") ?? false)) {
    return undefined;
  }
  // Files have indented or blank lines, and not the same number of tabs in each.
  const tabs = new Set(code.map((line) => line.split("\t").length));
  const isTable = tabs.size === 1 && !tabs.has(separator === "\t" ? 2 : 1);
  return !isTable && code.some((line) => /^.(?:\s|$)/.test(line))
    ? { start, firstNumber, code }
    : undefined;
}
