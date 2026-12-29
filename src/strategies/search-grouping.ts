import {
  defineStrategy,
  type OptimizationStrategy,
  type StrategyOutcome,
} from "./strategy.js";

/**
 * Writes a repeated path once, as `rg --heading` does, instead of on every line.
 *
 * Search hits (`path:12:text`, context lines `path-13-text`):
 *
 *     src/a.ts
 *     12:text
 *     13-text
 *
 * Path lists (one path per line), with the names below a directory indented by one space:
 *
 *     src/storage/
 *      encoding.ts
 *      store-lock.ts
 *
 * What this guarantees:
 * - Every path, line number, hit/context mark, text and the order of all lines is kept.
 *   Lines that are not recognized, and paths that occur on only one line, stay as they
 *   were.
 * - The result can be decoded to the exact input. `apply` does that before returning, so
 *   input that would be ambiguous is left unchanged instead.
 */

/** A group separator between non-adjacent context blocks. */
const SEPARATOR = "--";
/** `path:12:`; the only colon allowed inside the path is the one after a drive letter. */
const HIT = /^((?:[A-Za-z]:(?=[\\/]))?[^:]+):(\d+):/;
/** `12:text` or `13-text` below a heading. */
const ENTRY = /^\d+[:-]/;
/** Splits `directory/name`, where a count (`rg --count`) may follow the name. */
const LISTED = /^((?:[A-Za-z]:(?=[\\/]))?[^:]*[\\/])([^\\/:]+)(?::\d+)?$/;

const MAX_PATH_LENGTH = 1024;
/** Context lines whose path itself contains many `-12-` parts are not worth resolving. */
const MAX_CONTEXT_SPLITS = 16;
const MIN_GROUPED_LINES = 3;

const FILE_NAME =
  /(?:\.[A-Za-z][A-Za-z0-9_+-]{0,15}|^(?:[A-Z][a-z]+file|LICENSE|README|CHANGELOG|CODEOWNERS))$/;
// eslint-disable-next-line no-control-regex
const NOT_IN_A_PATH = /[\u0000-\u001f<>"|?*]|\s{2}|^\s|\s$/;
const ABSOLUTE = /^(?:[A-Za-z]:)?[\\/]/;

interface Grouping {
  readonly content: string;
  /** Lines written below a heading. */
  readonly grouped: number;
  /** Lines recognized as part of the format, including those left as they were. */
  readonly recognized: number;
}

interface SearchLine {
  readonly path: string;
  readonly line: number;
  /** The original line without its path and the mark after it. */
  readonly entry: string;
}

function isBalanced(path: string): boolean {
  for (const [open, close] of ["()", "[]", "{}"].map((pair) => pair.split(""))) {
    if (path.split(open ?? "").length !== path.split(close ?? "").length) return false;
  }
  return true;
}

/** Rejects prose, log prefixes and stack frames that merely contain a path. */
function looksLikePath(path: string): boolean {
  if (path.length > MAX_PATH_LENGTH || NOT_IN_A_PATH.test(path) || !isBalanced(path)) {
    return false;
  }
  const firstSegment = path.split(/[\\/]/, 1)[0] ?? "";
  return ABSOLUTE.test(path) || !/\s/.test(firstSegment);
}

function fileName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
}

function parseHit(text: string): SearchLine | undefined {
  const match = HIT.exec(text);
  const path = match?.[1];
  if (path === undefined || !looksLikePath(path) || !FILE_NAME.test(fileName(path))) {
    return undefined;
  }
  return { path, line: Number(match?.[2]), entry: text.slice(path.length + 1) };
}

/** Whether `text` is line `line` of `path`, as a hit or as context. */
function isLineOf(text: string | undefined, path: string, line: number): boolean {
  return (
    text !== undefined &&
    [":", "-"].some((mark) => text.startsWith(`${path}${mark}${String(line)}${mark}`))
  );
}

/**
 * Reads `path-13-text`. A dash is common in paths and in text, so the path must have a hit
 * elsewhere in the same output, and the previous or next line of the file must be adjacent.
 */
function parseContext(
  lines: readonly string[],
  index: number,
  hitPaths: ReadonlySet<string>,
): SearchLine | "ambiguous" | undefined {
  const text = lines[index] ?? "";
  const splits = text.slice(0, MAX_PATH_LENGTH).matchAll(/-(?=(\d+)-)/g);
  let result: "ambiguous" | undefined;
  let tried = 0;
  for (const split of splits) {
    tried += 1;
    if (tried > MAX_CONTEXT_SPLITS) break;
    const path = text.slice(0, split.index);
    if (!hitPaths.has(path)) continue;
    const line = Number(split[1]);
    if (
      isLineOf(lines[index - 1], path, line - 1) ||
      isLineOf(lines[index + 1], path, line + 1)
    ) {
      return { path, line, entry: text.slice(path.length + 1) };
    }
    result = "ambiguous";
  }
  return result;
}

function parseSearchLines(lines: readonly string[]): (SearchLine | undefined)[] {
  const hits = lines.map(parseHit);
  const hitPaths = new Set(hits.flatMap((hit) => (hit ? [hit.path] : [])));
  if (hitPaths.size === 0) return hits;
  return hits.map((hit, index) => {
    const context = parseContext(lines, index, hitPaths);
    return context === "ambiguous" ? undefined : (context ?? hit);
  });
}

function groupHits(lines: readonly string[]): Omit<Grouping, "content"> & {
  readonly lines: string[];
} {
  const parsed = parseSearchLines(lines);
  const out: string[] = [];
  let grouped = 0;
  let recognized = 0;
  let index = 0;
  while (index < lines.length) {
    const first = parsed[index];
    if (!first) {
      const line = lines[index] ?? "";
      if (line === SEPARATOR) recognized += 1;
      out.push(line);
      index += 1;
      continue;
    }

    // One run: the same path with line numbers that never go back.
    let end = index + 1;
    let last = first;
    let size = 1;
    for (let next = end; next < lines.length; next += 1) {
      const candidate = parsed[next];
      if (!candidate && lines[next] === SEPARATOR) continue;
      if (candidate?.path !== first.path || candidate.line < last.line) break;
      last = candidate;
      size += 1;
      end = next + 1;
    }

    // One repeated number is more likely `host:port:` than a search result.
    const useHeading = size > 1 && last.line > first.line;
    if (useHeading) {
      out.push(first.path);
      grouped += size;
    }
    for (; index < end; index += 1) {
      const line = lines[index] ?? "";
      out.push(useHeading ? (parsed[index]?.entry ?? line) : line);
      recognized += 1;
    }
  }
  return { lines: out, grouped, recognized };
}

function ungroupHits(lines: readonly string[]): string[] {
  const out: string[] = [];
  let heading: string | undefined;
  lines.forEach((line, index) => {
    if (line === SEPARATOR) {
      out.push(line);
    } else if (heading !== undefined && ENTRY.test(line)) {
      const mark = /\D/.exec(line)?.[0] ?? "";
      out.push(`${heading}${mark}${line}`);
    } else if (ENTRY.test(lines[index + 1] ?? "")) {
      heading = line;
    } else {
      heading = undefined;
      out.push(line);
    }
  });
  return out;
}

/** The directory of a listed path including its last slash, or undefined. */
function listedDirectory(line: string): string | undefined {
  const match = LISTED.exec(line);
  const directory = match?.[1];
  const name = match?.[2] ?? "";
  if (directory === undefined || !looksLikePath(directory + name)) return undefined;
  const plausible = FILE_NAME.test(name) || (/[A-Za-z]/.test(name) && !/\s/.test(name));
  return plausible ? directory : undefined;
}

function groupPaths(lines: readonly string[]): ReturnType<typeof groupHits> {
  const directories = lines.map(listedDirectory);
  const out: string[] = [];
  let grouped = 0;
  let recognized = 0;
  let index = 0;
  while (index < lines.length) {
    const directory = directories[index];
    let end = index + 1;
    if (directory !== undefined) {
      while (end < lines.length && directories[end] === directory) end += 1;
      recognized += end - index;
    }
    if (directory === undefined || end - index === 1) {
      out.push(...lines.slice(index, end));
    } else {
      out.push(directory);
      grouped += end - index;
      for (const line of lines.slice(index, end)) {
        out.push(` ${line.slice(directory.length)}`);
      }
    }
    index = end;
  }
  return { lines: out, grouped, recognized };
}

function ungroupPaths(lines: readonly string[]): string[] {
  const out: string[] = [];
  let heading: string | undefined;
  lines.forEach((line, index) => {
    if (heading !== undefined && line.startsWith(" ")) {
      out.push(heading + line.slice(1));
    } else if (/[\\/]$/.test(line) && (lines[index + 1] ?? "").startsWith(" ")) {
      heading = line;
    } else {
      heading = undefined;
      out.push(line);
    }
  });
  return out;
}

/** CRLF only when every line ends that way; otherwise a `\r` is part of the line's text. */
function lineEnding(content: string): "\n" | "\r\n" {
  return content.includes("\n") && !/(?:^|[^\r])\n/.test(content) ? "\r\n" : "\n";
}

function convert(
  content: string,
  transform: (lines: readonly string[]) => string[],
): string {
  const ending = lineEnding(content);
  return transform(content.split(ending)).join(ending);
}

/** Restores the exact input from search hits grouped by this strategy. */
export function expandGroupedHits(content: string): string {
  return convert(content, ungroupHits);
}

/** Restores the exact input from a path list grouped by this strategy. */
export function expandGroupedPaths(content: string): string {
  return convert(content, ungroupPaths);
}

const FORMATS = [
  { group: groupHits, expand: expandGroupedHits, heading: "file" },
  { group: groupPaths, expand: expandGroupedPaths, heading: "directory" },
] as const;

function apply(content: string): StrategyOutcome {
  const ending = lineEnding(content);
  const lines = content.split(ending);
  const filled = lines.filter((line) => line.trim() !== "").length;

  for (const { group, expand, heading } of FORMATS) {
    const result = group(lines);
    // Anything that is mostly something else (logs, prose, source) is left alone.
    if (result.grouped < MIN_GROUPED_LINES || result.recognized * 2 < filled) continue;

    const optimized = result.lines.join(ending);
    if (Buffer.byteLength(optimized) >= Buffer.byteLength(content)) continue;
    if (expand(optimized) !== content) continue;
    return {
      status: "optimized",
      content: optimized,
      notes: [`Grouped ${String(result.grouped)} lines by ${heading}; no text removed`],
    };
  }

  return {
    status: "unchanged",
    reason: "no-optimization-benefit",
    message: "No search hits or path list with repeated paths to group",
  };
}

export const searchGroupingStrategy: OptimizationStrategy = {
  metadata: defineStrategy({
    name: "search-grouping",
    version: "1.0.0",
    description:
      "Writes repeated paths in search results and path lists once, as a heading.",
    supportedContentTypes: ["log"],
    lossless: true,
    reversible: true,
    qualities: ["byte-reversible"],
  }),
  apply,
};
