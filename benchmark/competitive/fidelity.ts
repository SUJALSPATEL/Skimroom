/**
 * Compares one delivered tool output with its original, by observation only: the
 * same checks run on every tool's output, whatever that tool claims.
 *
 * - `lossless`: no retrieval reference, and no distinct word of the original is gone.
 *   (A check of the text, not a proof that repeat counts survived.)
 *   Line numbers of a consecutive listing may be thinned out: they can be counted.
 * - `reversible`: the output names a stored original, or the earlier output in the
 *   same request that it repeats.
 * - `lossy`: words are gone and nothing says where to find them, or an
 *   aggressive Skimroom strategy produced the output.
 */
import { AGGRESSIVE_STRATEGIES } from "./modes.js";
import { tokens } from "./request-view.js";

export type FidelityClass = "lossless" | "reversible" | "lossy";
export const FIDELITY_CLASSES: readonly FidelityClass[] = [
  "lossless",
  "reversible",
  "lossy",
];

export interface Comparison {
  readonly fidelity: FidelityClass;
  readonly before: number;
  readonly after: number;
  /** Share of distinct words of the original that no longer occur, 0 to 1. */
  readonly missingWords: number;
  /**
   * Distinct lines that report a problem, and how many are still readable: as a line, or
   * at least with every word somewhere in the output, since a tool may regroup lines.
   */
  readonly diagnosticLines: number;
  readonly diagnosticLinesKept: number;
  readonly noticeTokens: number;
  /** Little is left but the reference to the stored original. */
  readonly markerOnly: boolean;
}

const REFERENCE =
  /skimroom:\/\/v1\/[0-9a-f]{64}|Retrieve (?:more|original|full)[^\n]*hash=|<<ccr:|headroom_retrieve/i;
/** Points at an earlier output of the same request. */
const REPEAT = /same as msg \d+|\[(?:Skimroom Context Notice\]|skimroom:)[^\n]*earlier/i;
const NOTICE_LINE =
  /^\[Skimroom Context Notice\]|^This tool output was optimized|^Original content is preserved\. Reference|^Use the Skimroom MCP tool|\[skimroom:|Retrieve (?:more|original|full)[^\n]*hash=|<<ccr:|same as msg \d+/i;
function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}
const DIAGNOSTIC =
  /\b(?:error|errors|fail|failed|failure|fatal|panic|panicked|exception|warn|warning|traceback)\b|✕|●/i;
// eslint-disable-next-line no-control-regex -- terminal colour codes
const ANSI = new RegExp("\u001b\\[[0-9;]*m", "g");

/** Turns escapes such as `\\n` inside JSON text into the characters they stand for. */
const unescape = (text: string): string =>
  text
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, code: string) =>
      String.fromCharCode(parseInt(code, 16)),
    )
    .replace(/\\[nrtbf"\\/]/g, " ");
const words = (text: string): string[] =>
  text.replace(ANSI, "").match(/[\p{L}\p{N}_]+/gu) ?? [];
const squeeze = (text: string): string =>
  text.replace(ANSI, "").replace(/\s+/g, " ").trim();

/** The text of a listing whose lines are numbered one by one, without the numbers. */
function withoutLineNumbers(text: string): string {
  const lines = text.split("\n").map((line) => /^\s*(\d+)\t(.*)$/.exec(line));
  const first = Number(lines[0]?.[1]);
  const consecutive = lines.every((line, index) => Number(line?.[1]) === first + index);
  return consecutive ? lines.map((line) => line?.[2] ?? "").join("\n") : text;
}

export function compareOutputs(
  original: string,
  delivered: string,
  strategy?: string,
  /** Outputs delivered before this one; read only when `delivered` points at them. */
  earlier = "",
): Comparison {
  // A table inside a JSON string is escaped once more, so both readings count.
  const repeats = REPEAT.test(delivered) && !REPEAT.test(original);
  const readable = repeats ? `${earlier}\n${delivered}` : delivered;
  const kept = new Set([
    ...words(readable),
    ...words(unescape(readable)),
    ...words(unescape(unescape(readable))),
  ]);
  const json = isJson(original);
  const all = [
    ...new Set(words(json ? unescape(original) : withoutLineNumbers(original))),
  ];
  const missing = all.filter((word) => !kept.has(word)).length;
  const referenced = repeats || (REFERENCE.test(delivered) && !REFERENCE.test(original));
  const lossy = strategy !== undefined && AGGRESSIVE_STRATEGIES.includes(strategy);
  const flat = squeeze(readable);
  // Lines carry no meaning in JSON, so only other text is checked line by line.
  const diagnostics = (
    json ? [] : [...new Set(withoutLineNumbers(original).split("\n").map(squeeze))]
  ).filter((line) => line.length > 0 && line.length < 400 && DIAGNOSTIC.test(line));
  const notice = delivered.split("\n").filter((line) => NOTICE_LINE.test(line));
  const noticeTokens = referenced ? tokens(notice.join("\n")) : 0;
  const after = tokens(delivered);
  const before = tokens(original);
  return {
    fidelity: lossy
      ? "lossy"
      : referenced
        ? "reversible"
        : missing === 0
          ? "lossless"
          : "lossy",
    before,
    after,
    missingWords: all.length === 0 ? 0 : missing / all.length,
    diagnosticLines: diagnostics.length,
    diagnosticLinesKept: diagnostics.filter(
      (line) => flat.includes(line) || words(line).every((word) => kept.has(word)),
    ).length,
    noticeTokens,
    markerOnly: referenced && after - noticeTokens < before * 0.05,
  };
}
