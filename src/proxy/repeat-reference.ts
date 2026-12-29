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
 *   delivered with every line in place: the model can read all that is omitted
 *   further up. Only unmodified output and thinned line numbers qualify.
 * - The original is retained first; if that fails, nothing is replaced.
 * - It competes with the text strategies: the smaller delivered result is used.
 *
 * Provider adapters decide which text is eligible (plain text of successful tool
 * results only, and nothing `isSkimroomOutput` recognizes) and pass every eligible
 * text through one tracker in request order.
 */
import {
  contentReferenceFromDigest,
  parseContentReference,
  type ContentReference,
} from "../storage/content-store.js";
import {
  findNumberedListing,
  MIN_RUN_LINES,
  RepeatedLineIndex,
  type NumberedListing,
  type RepeatedRun,
} from "./repeated-lines.js";
import { retainingStore } from "./retention.js";
import {
  classifyToolResult,
  composeOptimizedContent,
  containsSkimroomMarker,
  evaluateToolResult,
  formatContextNotice,
  RETRIEVAL_TOOL_NAME,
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
  /** One-based position of the text, when the output has several content blocks. */
  readonly block?: number;
}

interface EarlierCall {
  readonly id: string;
  readonly name?: string;
  readonly block?: number;
}

/** Ids and names that can be quoted in one line without being misread. */
const QUOTABLE = /^[\w.:/-]{1,128}$/;
/** Stands in for a reference, so the notice can be sized before anything is stored. */
const PLACEHOLDER_REFERENCE = contentReferenceFromDigest("0".repeat(64));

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

function nameCall(id: string, { name, block }: ToolCallIdentity): EarlierCall {
  return {
    id,
    ...(quotable(name) ? { name } : {}),
    ...(block === undefined ? {} : { block }),
  };
}

/**
 * The call as notices and markers quote it: its id, its name if known, and the
 * content block if there are several, because line numbers count within one block.
 */
function formatCall(call: EarlierCall): string {
  const name = call.name === undefined ? "" : ` (\`${call.name}\`)`;
  const block = call.block === undefined ? "" : `, content block ${String(call.block)}`;
  return `\`${call.id}\`${name}${block}`;
}

function formatNotice(explanation: string, reference: ContentReference): string {
  return formatContextNotice({ reference, referenceEmbedded: false, explanation });
}

function formatFullRepeat(call: EarlierCall, reference: ContentReference): string {
  return formatNotice(
    `This output is byte-for-byte identical to text returned by the earlier tool call ${formatCall(call)} above, which may be shortened too.`,
    reference,
  );
}

const LINE_MARKER_PREFIX = "[skimroom:";
const REPEATED_LINES_EXPLANATION = `Lines that already stand in an earlier tool output above are omitted; each \`${LINE_MARKER_PREFIX} ... omitted\` line says where to find them.`;
const REPEATED_CODE_EXPLANATION = `File lines whose code already stands in an earlier tool output above are omitted; each \`${LINE_MARKER_PREFIX} ... omitted\` line gives their numbers here and there.`;

/** A listing the model can read further up, and the call that returned it. */
interface VisibleListing {
  readonly call: EarlierCall;
  readonly firstNumber: number;
}

/** Lines `start` to `end` (exclusive) of a text that `marker` stands for. */
interface Omission {
  readonly start: number;
  readonly end: number;
  readonly marker: string;
}

function formatRange(first: number, count: number): string {
  return `${String(first)}-${String(first + count - 1)}`;
}

/**
 * Omits the inside of a repeated run. The run's own first and last line stay in
 * place around the marker, so both ends can be found in the earlier output.
 */
function omitLines(run: RepeatedRun<EarlierCall>): Omission {
  const count = run.length - 2;
  return {
    start: run.start + 1,
    end: run.start + run.length - 1,
    // One-based positions in the earlier output.
    marker: `${LINE_MARKER_PREFIX} ${String(count)} lines omitted, same as output lines ${formatRange(run.sourceStart + 2, count)} of the earlier call ${formatCall(run.source)}]`,
  };
}

/**
 * The same for a run of code lines in two file listings. An edit further up shifts
 * the numbers, so the marker gives both ranges; the earlier one uses the numbers
 * printed there, which can also be found when only every tenth is.
 */
function omitListingLines(
  run: RepeatedRun<VisibleListing>,
  listing: NumberedListing,
): Omission {
  const count = run.length - 2;
  const start = listing.start + run.start + 1;
  const here = formatRange(listing.firstNumber + run.start + 1, count);
  const there = formatRange(run.source.firstNumber + run.sourceStart + 1, count);
  return {
    start,
    end: start + count,
    marker: `${LINE_MARKER_PREFIX} lines ${here} omitted, same code as lines ${there} in the earlier call ${formatCall(run.source.call)}]`,
  };
}

/** Deliberately broad: a false match only keeps lines that could be omitted. */
const DIAGNOSTIC =
  /error|warn|fail|exception|panic|fatal|critical|traceback|assert|caused by|\bexit|\bnot ok\b|[\u2715-\u2718\u00d7\u274c]|^\s*at\s|^\s*File "|status\w{0,20}["']?\s{0,3}[:=]\s{0,3}["']?[45]\d\d/i;
/** Lines kept on both sides of a diagnostic. */
const DIAGNOSTIC_CONTEXT = 3;

/**
 * Cuts runs around diagnostics, which stay in place with a few lines of context.
 *
 * Every omitted line can be read in the earlier output in any case, so nothing is
 * hidden by omitting one. But in command output, a diagnostic that appears again
 * is news: it says that the problem is still there, and the model should not have
 * to follow a reference to notice. This also keeps some lines of unnumbered source
 * code that merely contain such a word. A numbered file listing reports no outcome,
 * so its runs are not cut.
 */
function cutAtDiagnostics(
  lines: readonly string[],
  runs: readonly RepeatedRun<EarlierCall>[],
): RepeatedRun<EarlierCall>[] {
  const parts: RepeatedRun<EarlierCall>[] = [];
  if (runs.length === 0) {
    return parts;
  }
  // The whole text counts: context can reach into a run from outside.
  const diagnostics = lines.flatMap((line, index) =>
    DIAGNOSTIC.test(line) ? [index] : [],
  );
  let next = 0;
  for (const run of runs) {
    const runEnd = run.start + run.length;
    let start = run.start;
    const addPart = (end: number): void => {
      if (end - start >= MIN_RUN_LINES) {
        const sourceStart = run.sourceStart + start - run.start;
        parts.push({ ...run, start, length: end - start, sourceStart });
      }
    };
    while ((diagnostics[next] ?? Infinity) + DIAGNOSTIC_CONTEXT < run.start) {
      next += 1;
    }
    for (let at = next; at < diagnostics.length; at += 1) {
      const diagnostic = diagnostics[at] ?? 0;
      if (diagnostic - DIAGNOSTIC_CONTEXT >= runEnd) {
        break;
      }
      addPart(diagnostic - DIAGNOSTIC_CONTEXT);
      start = Math.max(start, diagnostic + DIAGNOSTIC_CONTEXT + 1);
    }
    addPart(runEnd);
  }
  return parts;
}

/** Builds the delivered text once the original has a reference. */
type Rendering = (reference: ContentReference) => string;

/** Puts markers in place of every omission that is longer than its marker. */
function renderOmissions(
  lines: readonly string[],
  omissions: readonly Omission[],
  explanation: string,
): Rendering | undefined {
  const kept: string[] = [];
  let copiedTo = 0;
  for (const { start, end, marker } of omissions) {
    const omitted = lines.slice(start, end).join("\n");
    if (Buffer.byteLength(omitted, "utf8") <= marker.length) {
      continue;
    }
    for (const line of lines.slice(copiedTo, start)) {
      kept.push(line);
    }
    kept.push(marker);
    copiedTo = end;
  }
  if (copiedTo === 0) {
    return undefined;
  }
  const content = [...kept, ...lines.slice(copiedTo)].join("\n");
  return (reference) =>
    composeOptimizedContent(formatNotice(explanation, reference), content);
}

/** Evaluates the eligible tool-output texts of one request, in request order. */
export class RepeatTracker {
  readonly #config: ResolvedToolResultConfig;
  readonly #enabled: boolean;
  /** First call that returned each text; `undefined` when it cannot be named. */
  readonly #firstCalls = new Map<string, EarlierCall | undefined>();
  /** Lines of the texts that were delivered unmodified. */
  readonly #visibleLines = new RepeatedLineIndex<EarlierCall>();
  /** Code lines of the file listings that were delivered in full. */
  readonly #visibleListings = new RepeatedLineIndex<VisibleListing>();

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
    this.#visibleListings.clear();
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
    const listing = isJson ? undefined : findNumberedListing(lines);
    const rendering = this.#findRepeat(text, isJson ? [] : lines, listing, call);
    const repeat =
      rendering === undefined
        ? undefined
        : await this.#deliver(text, rendering, own, signal);
    // A failed repeat is reported only when nothing else helped.
    const result =
      repeat?.status === "optimized" || own?.status !== "optimized"
        ? (repeat ?? own)
        : own;
    if (this.#config.storage !== undefined && quotable(call.id)) {
      const source = nameCall(call.id, call);
      const isUnmodified = result?.status !== "optimized";
      if (listing === undefined) {
        if (isUnmodified) {
          this.#visibleLines.add(lines, source);
        }
      } else if (isUnmodified || result.strategy === "line-numbers") {
        // Thinned line numbers leave every code line in place.
        const { code, firstNumber } = listing;
        this.#visibleListings.add(code, { call: source, firstNumber });
      }
    }
    return result;
  }

  /** Remembers `text` and finds what it repeats: all of it, or runs of `lines`. */
  #findRepeat(
    text: string,
    lines: readonly string[],
    listing: NumberedListing | undefined,
    call: ToolCallIdentity,
  ): Rendering | undefined {
    const earlier = this.#firstCalls.get(text);
    if (!this.#firstCalls.has(text)) {
      this.#firstCalls.set(text, quotable(call.id) ? nameCall(call.id, call) : undefined);
    }
    // Another block of the same call is not an "earlier call".
    if (earlier !== undefined && earlier.id !== call.id) {
      return (reference) => formatFullRepeat(earlier, reference);
    }
    // A marker-like line of the text itself could be mistaken for a real one.
    if (text.includes(LINE_MARKER_PREFIX)) {
      return undefined;
    }
    if (listing !== undefined) {
      const runs = this.#visibleListings.find(
        listing.code,
        (source) => source.call.id !== call.id,
      );
      return renderOmissions(
        lines,
        runs.map((run) => omitListingLines(run, listing)),
        REPEATED_CODE_EXPLANATION,
      );
    }
    const runs = this.#visibleLines.find(lines, (source) => source.id !== call.id);
    return renderOmissions(
      lines,
      cutAtDiagnostics(lines, runs).map(omitLines),
      REPEATED_LINES_EXPLANATION,
    );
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
    const deliveredBytes = Buffer.byteLength(render(PLACEHOLDER_REFERENCE), "utf8");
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
