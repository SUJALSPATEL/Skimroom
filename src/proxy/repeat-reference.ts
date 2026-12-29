/**
 * `repeat-reference`: replaces tool output that repeats an earlier tool output.
 *
 * Agents often run the same command or read the same file twice, and the request
 * then carries the same text twice. A later copy can be a short notice that names
 * the earlier tool call and the retained original. When only runs of lines repeat
 * (a file read again after an edit), each run can be one marker line instead.
 *
 * This is a reversible rule and it compares outputs across one request, so it
 * lives beside the text strategies rather than among them. Its guarantees:
 *
 * - A decision depends only on what precedes the text in the same request.
 *   Appending to a conversation therefore never changes what was sent before,
 *   which keeps prompt caches valid.
 * - For a full repeat, original texts are compared, so an earlier output still
 *   counts when another strategy shortened it, and the notice is worded to stay
 *   true in that case. For repeated lines, the earlier output must have been
 *   delivered unmodified: the model can read every omitted line further up.
 * - The original is retained first; if that fails, nothing is replaced.
 * - It competes with the text strategies: the smaller delivered result is used.
 *
 * Provider adapters decide which text is eligible (plain text of successful tool
 * results only, and nothing `isSkimroomOutput` recognizes) and pass every eligible
 * text through one tracker in request order.
 */
import {
  CONTENT_REFERENCE_PREFIX,
  parseContentReference,
  type ContentReference,
} from "../storage/content-store.js";
import { RepeatedLineIndex, type RepeatedRun } from "./repeated-lines.js";
import { retainingStore } from "./retention.js";
import {
  classifyToolResult,
  composeOptimizedContent,
  containsSkimroomMarker,
  evaluateToolResult,
  RETRIEVAL_TOOL_NAME,
  SKIMROOM_NOTICE_MARKER,
  type ToolResultEvaluation,
} from "./transformation.js";
import type { ResolvedToolResultConfig } from "./transformation-types.js";
import type { ToolResultSkipReason } from "./types.js";

/** Name that enables this rule in `toolResults.strategies`. */
export const REPEAT_REFERENCE_STRATEGY_NAME = "repeat-reference";

/** The tool call that produced a text, as the model sees it in the request. */
export interface ToolCallIdentity {
  /** Provider call id; `unknown` because it comes straight from the request. */
  readonly id: unknown;
  readonly name?: unknown;
}

interface EarlierCall {
  readonly id: string;
  readonly name?: string;
}

/** Ids and names that can be quoted in one line without being misread. */
const QUOTABLE = /^[\w.:/-]{1,128}$/;
/** Length of a reference, so the notice can be sized before anything is stored. */
const REFERENCE_LENGTH = CONTENT_REFERENCE_PREFIX.length + 64;

/** The retrieval tool's own name, or that name behind a client's prefix. */
const RETRIEVAL_TOOL = new RegExp(`(?:^|[^A-Za-z0-9])${RETRIEVAL_TOOL_NAME}$`);

/**
 * Whether a tool output is Skimroom's own: already optimized, or an original
 * that `retrieve_original` returned. Such an item must be left alone as a whole
 * and never reach a tracker, or the model could not read what it asked for.
 *
 * `texts` are all texts of the item, eligible or not. The retrieval tool answers
 * with a metadata block that has the reference and a second block that is the bare
 * original, so one marked text speaks for the others. The tool name covers
 * clients that drop the metadata.
 */
export function isSkimroomOutput(toolName: unknown, texts: readonly unknown[]): boolean {
  return (
    (typeof toolName === "string" && RETRIEVAL_TOOL.test(toolName)) ||
    texts.some((text) => typeof text === "string" && containsSkimroomMarker(text))
  );
}

function quotable(value: unknown): value is string {
  return typeof value === "string" && QUOTABLE.test(value);
}

function nameCall(id: string, name: unknown): EarlierCall {
  return { id, ...(quotable(name) ? { name } : {}) };
}

/** The call as notices and markers quote it: its id, and its name if known. */
function formatCall(call: EarlierCall): string {
  return `\`${call.id}\`${call.name === undefined ? "" : ` (\`${call.name}\`)`}`;
}

function formatNotice(explanation: string, reference: string): string {
  return [
    SKIMROOM_NOTICE_MARKER,
    explanation,
    `Original content is preserved. Reference: ${reference}`,
    `Use the Skimroom MCP tool \`${RETRIEVAL_TOOL_NAME}\` if the exact text is required.`,
  ].join("\n");
}

function formatFullRepeat(call: EarlierCall, reference: string): string {
  return formatNotice(
    `This tool output is byte-for-byte identical to text returned by the earlier tool call ${formatCall(call)}, so it is not repeated. See that call's output above; it may have been optimized too.`,
    reference,
  );
}

const LINE_MARKER_PREFIX = "[skimroom:";
const REPEATED_LINES_EXPLANATION = `Lines of this tool output that already stand in an earlier tool output above are omitted. Each \`${LINE_MARKER_PREFIX} ... lines omitted\` line says where they are; the lines around it are the ones around them there. Everything else is verbatim.`;

/**
 * Stands for the inside of a repeated run. The run's own first and last line stay
 * in place around the marker, so both ends can be found in the earlier output.
 */
function formatLineMarker(run: RepeatedRun<EarlierCall>): string {
  const omitted = run.length - 2;
  // One-based numbers of the first and last omitted line in the earlier output.
  const first = run.sourceStart + 2;
  return `${LINE_MARKER_PREFIX} ${String(omitted)} lines omitted, same as output lines ${String(first)}-${String(first + omitted - 1)} of the earlier call ${formatCall(run.source)}]`;
}

/** A line of a file listing: `cat -n` and the agents' own file readers. */
const NUMBERED_LINE = /^\s*(\d+)(?:\t|\u2192)/;
/** Deliberately broad: a false match only keeps lines that could be omitted. */
const DIAGNOSTIC =
  /error|warn|fail|exception|panic|fatal|critical|traceback|assert|caused by|\bexit|\bnot ok\b|[\u2715-\u2718\u00d7\u274c]|^\s*at\s|^\s*File "|status\w*["']?\s*[:=]\s*["']?[45]\d\d/i;

/** Whether lines are a file listing: numbered one after the other, or blank. */
function isFileListing(lines: readonly string[]): boolean {
  let previous: number | undefined;
  for (const line of lines) {
    const digits = NUMBERED_LINE.exec(line)?.[1];
    if (digits === undefined) {
      if (line.trim() !== "") {
        return false;
      }
      continue;
    }
    const number = Number(digits);
    if (previous !== undefined && number !== previous + 1) {
      return false;
    }
    previous = number;
  }
  return previous !== undefined;
}

/**
 * Whether a run may be omitted although the model sees the same lines above.
 *
 * In command output, a diagnostic that appears again is news: it says that the
 * problem is still there. Such a run is kept whole, because the lines around a
 * diagnostic (stack frames, expected and received values) belong to it. A numbered
 * file listing reports no outcome. Words like `error` are then part of the file,
 * which reads the same above, so they do not matter. Unnumbered source code cannot
 * be told from command output reliably and gets the strict treatment.
 */
function isOmittable(lines: readonly string[]): boolean {
  return isFileListing(lines) || !lines.some((line) => DIAGNOSTIC.test(line));
}

/** Builds the delivered text once the original has a reference. */
type Rendering = (reference: string) => string;

/** Replaces the inside of every run that is safe and worthwhile to omit. */
function renderRepeatedLines(
  lines: readonly string[],
  runs: readonly RepeatedRun<EarlierCall>[],
): Rendering | undefined {
  const kept: string[] = [];
  let copiedTo = 0;
  for (const run of runs) {
    const end = run.start + run.length;
    const omitted = lines.slice(run.start + 1, end - 1);
    const marker = formatLineMarker(run);
    if (
      !isOmittable(lines.slice(run.start, end)) ||
      Buffer.byteLength(omitted.join("\n"), "utf8") <= marker.length
    ) {
      continue;
    }
    for (const line of lines.slice(copiedTo, run.start + 1)) {
      kept.push(line);
    }
    kept.push(marker);
    copiedTo = end - 1;
  }
  if (copiedTo === 0) {
    return undefined;
  }
  const content = [...kept, ...lines.slice(copiedTo)].join("\n");
  return (reference) =>
    composeOptimizedContent(formatNotice(REPEATED_LINES_EXPLANATION, reference), content);
}

/** Evaluates the eligible tool-output texts of one request, in request order. */
export class RepeatTracker {
  readonly #config: ResolvedToolResultConfig;
  readonly #enabled: boolean;
  /** First call that returned each text; `undefined` when it cannot be named. */
  readonly #firstCalls = new Map<string, EarlierCall | undefined>();
  /** Lines of the texts that were delivered unmodified. */
  readonly #visibleLines = new RepeatedLineIndex<EarlierCall>();

  /**
   * `historyIsKept` is false when the request lets the provider drop earlier
   * items: the model might then never see the call a notice points to.
   */
  constructor(config: ResolvedToolResultConfig, historyIsKept: boolean) {
    this.#config = config;
    this.#enabled =
      historyIsKept && config.strategies.includes(REPEAT_REFERENCE_STRATEGY_NAME);
  }

  /** Forgets everything seen so far, for history the provider will not show. */
  reset(): void {
    this.#firstCalls.clear();
    this.#visibleLines.clear();
  }

  /**
   * Smallest result for one eligible text: a reference to earlier output or
   * what the text strategies produce. `undefined` means the content is of no
   * supported type.
   */
  async evaluate(
    text: string,
    call: ToolCallIdentity,
    signal: AbortSignal,
  ): Promise<ToolResultEvaluation | undefined> {
    const classification = classifyToolResult(text);
    const own =
      "kind" in classification
        ? undefined
        : await evaluateToolResult(text, classification, this.#config, signal);
    if (!this.#enabled) {
      return own;
    }

    const lines = text.split("\n");
    const isJson =
      "contentType" in classification && classification.contentType === "json";
    const rendering = this.#findRepeat(text, isJson ? [] : lines, call);
    const repeat =
      rendering === undefined
        ? undefined
        : await this.#deliver(text, rendering, own, signal);
    // A failed repeat is reported only when nothing else helped.
    const result =
      repeat?.status === "optimized" || own?.status !== "optimized"
        ? (repeat ?? own)
        : own;
    if (
      result?.status !== "optimized" &&
      this.#config.storage !== undefined &&
      quotable(call.id)
    ) {
      this.#visibleLines.add(lines, nameCall(call.id, call.name));
    }
    return result;
  }

  /** Remembers `text` and finds what it repeats: all of it, or runs of `lines`. */
  #findRepeat(
    text: string,
    lines: readonly string[],
    call: ToolCallIdentity,
  ): Rendering | undefined {
    const earlier = this.#firstCalls.get(text);
    if (!this.#firstCalls.has(text)) {
      this.#firstCalls.set(
        text,
        quotable(call.id) ? nameCall(call.id, call.name) : undefined,
      );
    }
    // Another block of the same call is not an "earlier call".
    if (earlier !== undefined && earlier.id !== call.id) {
      return (reference) => formatFullRepeat(earlier, reference);
    }
    // A marker-like line of the text itself could be mistaken for a real one.
    if (text.includes(LINE_MARKER_PREFIX)) {
      return undefined;
    }
    const runs = this.#visibleLines.find(lines, (source) => source.id !== call.id);
    return renderRepeatedLines(lines, runs);
  }

  /** Retains the original and builds the replacement, if it is worth it. */
  async #deliver(
    text: string,
    render: Rendering,
    own: ToolResultEvaluation | undefined,
    signal: AbortSignal,
  ): Promise<ToolResultEvaluation | undefined> {
    const { storage, minSavingsBytes, minSavingsRatio } = this.#config;
    const originalBytes = Buffer.byteLength(text, "utf8");
    const skipped = (skipReason: ToolResultSkipReason): ToolResultEvaluation => ({
      status: "skipped",
      strategy: REPEAT_REFERENCE_STRATEGY_NAME,
      skipReason,
      originalBytes,
    });
    if (storage === undefined) {
      return skipped("storage-unavailable");
    }
    const deliveredBytes = Buffer.byteLength(
      render("x".repeat(REFERENCE_LENGTH)),
      "utf8",
    );
    const bytesSaved = originalBytes - deliveredBytes;
    if (
      bytesSaved <= 0 ||
      bytesSaved < minSavingsBytes ||
      bytesSaved / originalBytes < minSavingsRatio
    ) {
      return skipped("below-savings-threshold");
    }
    if (own?.status === "optimized" && own.deliveredBytes <= deliveredBytes) {
      return own;
    }
    if (signal.aborted) {
      return skipped("cancelled");
    }

    let reference: ContentReference | undefined;
    try {
      const store = retainingStore(storage);
      const retained = await store.put(text);
      reference = parseContentReference(retained.reference);
      if (reference === undefined || !(await store.has(reference))) {
        return skipped("retention-failed");
      }
    } catch {
      return skipped("retention-failed");
    }
    const deliveredContent = render(reference);
    return {
      status: "optimized",
      strategy: REPEAT_REFERENCE_STRATEGY_NAME,
      // The pipeline's name for any text that is not JSON; the result is one.
      contentType: "log",
      deliveredContent,
      optimizedContent: deliveredContent,
      originalBytes,
      deliveredBytes,
      bytesSaved,
      originalRetained: true,
      retrievalReferenceAvailable: true,
      reference,
    };
  }
}
