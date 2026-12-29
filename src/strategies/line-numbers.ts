import {
  defineStrategy,
  type OptimizationStrategy,
  type StrategyOutcome,
} from "./strategy.js";

/**
 * Prints the line number of a numbered source listing only on every tenth line.
 *
 *     [skimroom: lines 8-52, every 10th numbered; code starts after the first tab]
 *     8<tab>export function load() {
 *     <tab>  const path = resolve();
 *     10<tab>  return read(path);
 *     ...
 *     52<tab>}
 *
 * What this guarantees:
 * - The code on every line is unchanged, including its indentation. The separator stays on
 *   every line, so one rule finds the code: it starts after the first separator.
 * - The first and last line keep their number, and text around the listing is untouched.
 * - The result can be decoded to the exact input, padding included: the first line shows
 *   it. `apply` does that before returning and otherwise leaves the input unchanged.
 *
 * What it does not guarantee: that a model counts to the right line between two numbers.
 */

const INTERVAL = 10;
/** Below this, the legend costs about as much as the numbers. */
const MIN_LINES = 40;
const NUMBERED = /^( *)(\d{1,9})([\t→])/;
const LEGEND =
  /^\[skimroom: lines (\d+)-(\d+), every 10th numbered; code starts after the first (?:tab|→)\]$/;

interface Listing {
  /** Index of the first and last numbered line in the content. */
  readonly start: number;
  readonly end: number;
  readonly firstNumber: number;
  readonly separator: string;
}

function legend(first: number, last: number, separator: string): string {
  const name = separator === "\t" ? "tab" : separator;
  return `[skimroom: lines ${String(first)}-${String(last)}, every ${String(INTERVAL)}th numbered; code starts after the first ${name}]`;
}

/** The only listing in the content; undefined for gaps, several listings or none. */
function findListing(lines: readonly string[]): Listing | undefined {
  let listing: Listing | undefined;
  for (const [index, line] of lines.entries()) {
    const match = NUMBERED.exec(line);
    if (!match) continue;
    const value = Number(match[2]);
    const separator = match[3] ?? "";
    if (!listing) {
      listing = { start: index, end: index, firstNumber: value, separator };
    } else if (
      index === listing.end + 1 &&
      value === listing.firstNumber + index - listing.start &&
      separator === listing.separator
    ) {
      listing = { ...listing, end: index };
    } else {
      return undefined;
    }
  }
  return listing;
}

/** Numbered rows of a table (`id<tab>name`) are data, not line numbers. */
function looksLikeSource(lines: readonly string[], listing: Listing): boolean {
  if (lines[listing.start - 1]?.includes("\t")) return false;
  const code = lines
    .slice(listing.start, listing.end + 1)
    .map((line) => line.slice(line.indexOf(listing.separator) + 1));
  const columns = new Set(code.map((line) => line.split("\t").length));
  const isTable = columns.size === 1 && !columns.has(1);
  // Real files have indented lines; a list of names does not, even with empty names.
  return !isTable && code.some((line) => /^\s+\S/.test(line));
}

/** Restores the exact input from a listing written by this strategy. */
export function expandLineNumbers(content: string): string {
  const lines = content.split("\n");
  const at = lines.findIndex((line) => LEGEND.test(line));
  const range = LEGEND.exec(lines[at] ?? "");
  const width = (NUMBERED.exec(lines[at + 1] ?? "")?.[0].length ?? 0) - 1;
  if (!range || width < 1) return content;

  const first = Number(range[1]);
  const count = Number(range[2]) - first + 1;
  const listing = lines
    .slice(at + 1, at + 1 + count)
    .map((line, index) =>
      /^[\t→]/.test(line) ? String(first + index).padStart(width) + line : line,
    );
  return [...lines.slice(0, at), ...listing, ...lines.slice(at + 1 + count)].join("\n");
}

function unchanged(message: string): StrategyOutcome {
  return { status: "unchanged", reason: "no-optimization-benefit", message };
}

function apply(content: string): StrategyOutcome {
  const lines = content.split("\n");
  const listing = findListing(lines);
  if (!listing || listing.end - listing.start + 1 < MIN_LINES) {
    return unchanged(
      `No single listing of at least ${String(MIN_LINES)} consecutively numbered lines`,
    );
  }
  if (!looksLikeSource(lines, listing)) {
    return unchanged("The numbers may be data rather than line numbers");
  }

  const { start, end, firstNumber, separator } = listing;
  const optimized = [
    ...lines.slice(0, start),
    legend(firstNumber, firstNumber + end - start, separator),
    ...lines.slice(start, end + 1).map((line, index) => {
      const isNumbered =
        index === 0 || index === end - start || (firstNumber + index) % INTERVAL === 0;
      return isNumbered ? line : line.slice(line.indexOf(separator));
    }),
    ...lines.slice(end + 1),
  ].join("\n");

  if (Buffer.byteLength(optimized) >= Buffer.byteLength(content)) {
    return unchanged("The listing is too short for the legend to pay off");
  }
  if (expandLineNumbers(optimized) !== content) {
    return unchanged("The listing could not be restored exactly");
  }
  return {
    status: "optimized",
    content: optimized,
    notes: [
      `Kept every ${String(INTERVAL)}th line number of ${String(end - start + 1)} lines; code unchanged`,
    ],
  };
}

export const lineNumbersStrategy: OptimizationStrategy = {
  metadata: defineStrategy({
    name: "line-numbers",
    version: "1.0.0",
    description: "Prints only every tenth line number of a numbered source listing.",
    supportedContentTypes: ["log"],
    lossless: true,
    reversible: true,
    qualities: ["byte-reversible"],
  }),
  apply,
};
