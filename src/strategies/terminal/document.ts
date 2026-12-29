/**
 * A document as lines, and the edits a format parser may ask for.
 *
 * Parsers never touch text. They return claims that point at line numbers, and
 * `render` copies every line nobody claimed exactly as it was written.
 */

/** One line of the input. `raw + eol` of all lines, joined, is the input. */
export interface Line {
  readonly raw: string;
  /** `"\n"`, `"\r\n"`, or `""` for a last line without a line end. */
  readonly eol: string;
  /** `raw` without colour codes; what the grammars are matched against. */
  readonly plain: string;
}

/** Lines that are left out together and replaced by one line saying so. */
export interface OmittedGroup {
  readonly lines: readonly number[];
  /** Replacement, placed where the first omitted line was. */
  readonly marker: string;
}

/** One line replaced by a shorter form of itself. */
export interface Rewrite {
  readonly line: number;
  readonly text: string;
}

/** Findings that are listed in another order, with each of them still present. */
export interface RegroupedBlock {
  readonly kind: "eslint" | "tsc";
  /** First and last input line, both inclusive. */
  readonly start: number;
  readonly end: number;
  /** Replacement lines. */
  readonly output: readonly string[];
}

/** Everything one parser proved about one part of a document. */
export interface Claim {
  readonly format: string;
  readonly groups?: readonly OmittedGroup[];
  readonly rewrites?: readonly Rewrite[];
  readonly blocks?: readonly RegroupedBlock[];
  /** Inclusive line range in which colour codes only decorate the text. */
  readonly colour?: { readonly start: number; readonly end: number };
  /** Changes without a marker of their own, named once at the end of the output. */
  readonly remarks?: readonly string[];
}

/** A document that looks like a known format but does not add up. */
export class Mismatch extends Error {
  override readonly name = "Mismatch";
}

const ESC = String.fromCharCode(27);
/** "Select graphic rendition": colour, weight and underline, nothing else. */
const COLOUR = new RegExp(`${ESC}\\[[0-9;:]*m`, "g");
/** Longer lines are never matched against a grammar, which bounds the work per line. */
const MAX_GRAMMAR_LINE = 1000;
const OVERSIZED = "\u0000";

export function stripColour(text: string): string {
  return text.includes(ESC) ? text.replace(COLOUR, "") : text;
}

export function parseLines(content: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  while (start < content.length) {
    const newline = content.indexOf("\n", start);
    const end = newline === -1 ? content.length : newline;
    const crlf = newline !== -1 && end > start && content[end - 1] === "\r";
    const raw = content.slice(start, crlf ? end - 1 : end);
    const plain = stripColour(raw);
    lines.push({
      raw,
      eol: newline === -1 ? "" : crlf ? "\r\n" : "\n",
      plain: plain.length > MAX_GRAMMAR_LINE ? OVERSIZED : plain,
    });
    start = end + 1;
  }
  return lines;
}

/** Text of a line for the grammars; empty outside the document. */
export function textAt(lines: readonly Line[], index: number): string {
  return lines[index]?.plain ?? "";
}

export interface Rendered {
  readonly content: string;
  readonly omittedLines: number;
}

/**
 * Applies claims. Two claims on one line contradict each other, so that throws
 * a `Mismatch` and the document stays as it is.
 */
export function render(lines: readonly Line[], claims: readonly Claim[]): Rendered {
  /** Replacement lines per input line; an empty array removes the line. */
  const replaced = new Map<number, readonly string[]>();
  const claim = (line: number, output: readonly string[]): void => {
    if (replaced.has(line) || lines[line] === undefined) {
      throw new Mismatch("Two formats claim the same line");
    }
    replaced.set(line, output);
  };

  const remarks = new Set<string>();
  const plainLines = new Set<number>();
  let omittedLines = 0;

  for (const { groups, rewrites, blocks, colour, remarks: named } of claims) {
    for (const { lines: omitted, marker } of groups ?? []) {
      const size = omitted.reduce((sum, at) => sum + textAt(lines, at).length + 1, 0);
      if (size <= marker.length + 1) {
        continue; // Saying it would be longer than showing it.
      }
      omitted.forEach((at, position) => {
        claim(at, position === 0 ? [marker] : []);
      });
      omittedLines += omitted.length;
    }
    for (const { line, text } of rewrites ?? []) {
      claim(line, [text]);
    }
    for (const { start, end, output } of blocks ?? []) {
      for (let at = start; at <= end; at += 1) {
        claim(at, at === start ? output : []);
      }
    }
    for (const remark of named ?? []) {
      remarks.add(remark);
    }
    if (colour !== undefined) {
      for (let at = colour.start; at <= colour.end; at += 1) {
        const line = lines[at];
        if (line !== undefined && line.raw.includes(ESC)) {
          plainLines.add(at);
        }
      }
    }
  }

  if (plainLines.size > 0) {
    remarks.add("colour codes");
  }

  const out: string[] = [];
  lines.forEach((line, at) => {
    const output = replaced.get(at);
    if (output === undefined) {
      out.push(plainLines.has(at) ? stripColour(line.raw) : line.raw, line.eol);
      return;
    }
    output.forEach((text, position) => {
      const last = position === output.length - 1;
      out.push(text, last ? line.eol : line.eol || "\n");
    });
  });

  // The new last line ends like the old one, without a line end if that had none.
  if (lines.at(-1)?.eol === "" && replaced.get(lines.length - 1)?.length === 0) {
    out.splice(
      out.findLastIndex((part) => part !== ""),
      1,
    );
  }

  if (remarks.size > 0) {
    const last = lines.at(-1)?.eol ?? "";
    const eol = lines[0]?.eol || "\n";
    const remark = `[... also omitted: ${[...remarks].join(", ")}]`;
    out.push(last === "" ? `${eol}${remark}` : `${remark}${last}`);
  }
  return { content: out.join(""), omittedLines };
}
