/**
 * Reads the text notations of the strategies the way the text itself explains them.
 *
 * These readers are written from the legends, not from the strategies' own decoders,
 * and stand in for a reader who follows the instructions. The original serves only to
 * recognize a line that was put together correctly. Whatever does not come out as an
 * original line is left as it is, so the questions then fail on it.
 */
import { normalizeLine } from "./text-facts.js";

export interface Original {
  /** Comparable lines of the original, in order. */
  readonly lines: readonly string[];
  readonly known: ReadonlySet<string>;
  readonly strict: boolean;
}

const LEGEND =
  /^\[skimroom: lines (\d+)-(\d+), every \d+th numbered; code starts after the first (tab|→)\]$/;

/** A line without a number is one further than the line before it. */
function readSparseNumbers(lines: readonly string[]): string[] {
  const out: string[] = [];
  let last = 0;
  let end = -1;
  let width = 0;
  let separator = "";
  for (const line of lines) {
    const legend = LEGEND.exec(line);
    if (legend !== null && last > end) {
      last = Number(legend[1]) - 1;
      end = Number(legend[2]);
      separator = legend[3] === "tab" ? "\t" : "→";
      width = 0;
      continue;
    }
    const at = last < end ? line.indexOf(separator) : -1;
    if (at === -1) {
      out.push(line);
      continue;
    }
    const printed = line.slice(0, at).trim();
    last = printed === "" ? last + 1 : Number(printed);
    width ||= at;
    out.push(`${String(last).padStart(width)}${line.slice(at)}`);
    if (last === end) {
      last = end + 1;
    }
  }
  return out;
}

/** Puts a file or directory heading back in front of the entries below it. */
function readHeadings(lines: readonly string[], original: Original): string[] {
  const isKnown = (line: string): boolean =>
    original.known.has(normalizeLine(line, original.strict));
  const out: string[] = [];
  let at = 0;
  while (at < lines.length) {
    const heading = lines[at] ?? "";
    const entries: string[] = [];
    if (/[\w\\/)\]]$/.test(heading) && !/^\s/.test(heading) && !isKnown(heading)) {
      const read = (line: string): string | undefined =>
        (/[\\/]$/.test(heading)
          ? [heading + line.replace(/^ /, "")]
          : [`${heading}:${line}`, `${heading}-${line}`]
        ).find(isKnown);
      for (let next = at + 1; next < lines.length; next += 1) {
        const line = lines[next] ?? "";
        // `--` also stands between two blocks of the same file.
        const isGap = line === "--" && read(lines[next + 1] ?? "") !== undefined;
        const full = isGap ? line : read(line);
        if (full === undefined) {
          break;
        }
        entries.push(full);
      }
    }
    if (entries.length === 0) {
      out.push(heading);
    } else {
      out.push(...entries);
    }
    at += 1 + entries.length;
  }
  return out;
}

const FINDINGS =
  /^\[(\d+) findings, regrouped, none omitted(?:; paths are relative to (.+))?\]$/;
const squeeze = (text: string): string => text.trim().replace(/\s+/g, " ");

/** Where each finding of the original stands: `path position text` to line numbers. */
function locateFindings(original: Original): Map<string, number[]> {
  const places = new Map<string, number[]>();
  let path = "";
  original.lines.forEach((line, index) => {
    const compiler = /^(\S.*?)\((\d+,\d+)\): (.*)$/.exec(line);
    const finding = /^\s+(\d+:\d+)\s+(.*)$/.exec(line);
    const [owner, position, text] = compiler?.slice(1) ?? [
      path,
      finding?.[1],
      finding?.[2],
    ];
    if (position !== undefined) {
      const key = squeeze(`${owner ?? ""} ${position} ${text ?? ""}`);
      places.set(key, [...(places.get(key) ?? []), index]);
    } else if (/^\S/.test(line)) {
      path = line;
    }
  });
  return places;
}

/**
 * Reads a block of regrouped findings. They come out in the order of the original,
 * because the block says that it does not keep it.
 */
function readFindings(lines: readonly string[], original: Original): string[] {
  const out: string[] = [];
  let places: Map<string, number[]> | undefined;
  for (let at = 0; at < lines.length; at += 1) {
    const header = FINDINGS.exec(lines[at] ?? "");
    const end = header === null ? -1 : lines.indexOf("[end of findings]", at);
    if (header === null || end === -1) {
      out.push(lines[at] ?? "");
      continue;
    }
    places ??= locateFindings(original);
    const directory = header[2] ?? "";
    const found: number[] = [];
    const unknown: string[] = [];
    let message: string | undefined;
    let path = "";
    let count = 0;
    const add = (owner: string, position: string, text: string): void => {
      count += 1;
      const index = places?.get(squeeze(`${owner} ${position} ${text}`))?.shift();
      if (index === undefined) {
        unknown.push(`${owner} ${position} ${text}`);
      } else {
        found.push(index);
      }
    };
    for (const line of lines.slice(at + 1, end)) {
      const single = /^ {2}(\d+[:,]\d+) (.*)$/.exec(line);
      const list = /^ {2}(\S.*?)((?: \d+[:,]\d+)+)$/.exec(line);
      if (line.startsWith("    ")) {
        unknown.push(line.slice(4));
      } else if (message !== undefined && list !== null) {
        for (const position of (list[2] ?? "").trim().split(" ")) {
          add(directory + (list[1] ?? ""), position, message);
        }
      } else if (single !== null) {
        add(path, single[1] ?? "", single[2] ?? "");
      } else {
        message = /^(?:error|warning)\s/.test(line) ? line : undefined;
        path = directory + line;
      }
    }
    // Headings and blank lines between findings belong to the layout of the original.
    const first = Math.min(...found);
    const last = Math.max(...found);
    const covered = new Set(found);
    const from = original.lines[first - 1] !== undefined && first > 0 ? first - 1 : first;
    original.lines.slice(from, last + 1).forEach((line, offset) => {
      const index = from + offset;
      const isFinding = /^\s+\d+:\d+\s|^\S.*?\(\d+,\d+\): /.test(line);
      const isHeading = index < last && covered.has(index + 1) && /^\S/.test(line);
      if (covered.has(index) || (!isFinding && (line === "" || isHeading))) {
        out.push(line);
      }
    });
    out.push(...unknown.filter((line) => !original.known.has(line.trimEnd())));
    if (count !== Number(header[1])) {
      out.push(`${String(count)} findings instead of ${header[1] ?? ""}`);
    }
    at = end;
  }
  return out;
}

/** The text with every notation of the strategies written out. */
export function readNotations(text: string, original: Original): string {
  let lines = text.split(/\r?\n/);
  if (lines.some((line) => LEGEND.test(line))) {
    lines = readSparseNumbers(lines);
  }
  if (lines.some((line) => FINDINGS.test(line))) {
    lines = readFindings(lines, original);
  }
  return readHeadings(lines, original).join("\n");
}

const SAME_LINES =
  /^\[skimroom: (\d+) lines omitted, same as output lines (\d+)-(\d+) of the earlier call `([^`]+)`/;
const SAME_CODE =
  /^\[skimroom: lines (\d+)-(\d+) omitted, same code as lines (\d+)-(\d+) in the earlier call `([^`]+)`/;
const NUMBERED = /^( *\d+)([\t→])(.*)$/;

export const hasRepeatMarkers = (text: string): boolean =>
  text.split("\n").some((line) => SAME_LINES.test(line) || SAME_CODE.test(line));

/**
 * Follows every marker for repeated lines to the earlier output it names, as that was
 * delivered, and puts the lines found there in its place. A marker that leads nowhere
 * stays, so the result then differs from the original.
 */
export function followRepeats(
  text: string,
  earlier: (call: string) => readonly string[],
): string {
  const lines = text.split("\n");
  const width = lines.map((line) => NUMBERED.exec(line)?.[1]?.length).find(Boolean) ?? 0;
  return lines
    .flatMap((line) => {
      const same = SAME_LINES.exec(line);
      if (same !== null) {
        const [, count, first, last, call = ""] = same;
        const outputs = earlier(call).map((output) =>
          output.split("\n").slice(Number(first) - 1, Number(last)),
        );
        return outputs.find((found) => found.length === Number(count)) ?? [line];
      }
      const code = SAME_CODE.exec(line);
      if (code !== null) {
        const [here, hereEnd, there, thereEnd] = code.slice(1, 5).map(Number);
        const wanted = Number(thereEnd) - Number(there) + 1;
        for (const output of earlier(code[5] ?? "")) {
          const found = readSparseNumbers(output.split("\n")).flatMap((candidate) => {
            const [, number, separator, rest] = NUMBERED.exec(candidate) ?? [];
            const value = Number(number);
            return number !== undefined &&
              value >= Number(there) &&
              value <= Number(thereEnd)
              ? [
                  `${String(value - Number(there) + Number(here)).padStart(width)}${separator ?? ""}${rest ?? ""}`,
                ]
              : [];
          });
          if (found.length === wanted && Number(hereEnd) - Number(here) + 1 === wanted) {
            return found;
          }
        }
      }
      return [line];
    })
    .join("\n");
}
