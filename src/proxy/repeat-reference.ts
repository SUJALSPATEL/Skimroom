/**
 * `repeat-reference`: replaces a tool output that repeats an earlier one.
 *
 * Agents often run the same command or read the same file twice, and the request
 * then carries the same text twice. The later copy can be a short notice that
 * names the earlier tool call and the retained original.
 *
 * This is a reversible rule and it compares outputs across one request, so it
 * lives beside the text strategies rather than among them. Its guarantees:
 *
 * - The first occurrence is never touched here, and a decision depends only on
 *   what precedes the text in the same request. Appending to a conversation
 *   therefore never changes what was sent before, which keeps prompt caches valid.
 * - Original texts are compared, so an earlier output still counts when another
 *   strategy shortened it. The notice is worded to stay true in that case.
 * - The original is retained first; if that fails, no notice is delivered.
 *
 * Provider adapters decide which text is eligible (plain text of successful tool
 * results only, and nothing `isSkimroomOutput` recognizes) and pass every eligible text through one tracker in request order.
 */
import {
  CONTENT_REFERENCE_PREFIX,
  parseContentReference,
  type ContentReference,
} from "../storage/content-store.js";
import {
  classifyToolResult,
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

function formatRepeatNotice(call: EarlierCall, reference: string): string {
  const name = call.name === undefined ? "" : ` (\`${call.name}\`)`;
  return [
    SKIMROOM_NOTICE_MARKER,
    `This tool output is byte-for-byte identical to text returned by the earlier tool call \`${call.id}\`${name}, so it is not repeated. See that call's output above; it may have been optimized too.`,
    `Original content is preserved. Reference: ${reference}`,
    `Use the Skimroom MCP tool \`${RETRIEVAL_TOOL_NAME}\` if the exact text is required.`,
  ].join("\n");
}

/** Evaluates the eligible tool-output texts of one request, in request order. */
export class RepeatTracker {
  readonly #config: ResolvedToolResultConfig;
  readonly #enabled: boolean;
  /** First call that returned each text; `undefined` when it cannot be named. */
  readonly #firstCalls = new Map<string, EarlierCall | undefined>();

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
  }

  /**
   * Result for one eligible text: a repeat notice when it repeats an earlier
   * output, otherwise whatever the text strategies produce. `undefined` means
   * the content is of no supported type.
   */
  async evaluate(
    text: string,
    call: ToolCallIdentity,
    signal: AbortSignal,
  ): Promise<ToolResultEvaluation | undefined> {
    const repeat = await this.#evaluateRepeat(text, call, signal);
    if (repeat?.status === "optimized") {
      return repeat;
    }
    const classification = classifyToolResult(text);
    const own =
      "kind" in classification
        ? undefined
        : await evaluateToolResult(text, classification, this.#config, signal);
    // A failed repeat is reported only when nothing else helped.
    return own?.status === "optimized" ? own : (repeat ?? own);
  }

  async #evaluateRepeat(
    text: string,
    call: ToolCallIdentity,
    signal: AbortSignal,
  ): Promise<ToolResultEvaluation | undefined> {
    if (!this.#enabled) {
      return undefined;
    }
    if (!this.#firstCalls.has(text)) {
      this.#firstCalls.set(
        text,
        quotable(call.id)
          ? { id: call.id, ...(quotable(call.name) ? { name: call.name } : {}) }
          : undefined,
      );
      return undefined;
    }
    const earlier = this.#firstCalls.get(text);
    if (earlier === undefined || earlier.id === call.id) {
      // Not nameable, or another block of the same call: "earlier call" is wrong.
      return undefined;
    }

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
    // Every part of the notice is ASCII, so its length is its size in bytes.
    const deliveredBytes = formatRepeatNotice(
      earlier,
      "x".repeat(REFERENCE_LENGTH),
    ).length;
    const bytesSaved = originalBytes - deliveredBytes;
    if (
      bytesSaved <= 0 ||
      bytesSaved < minSavingsBytes ||
      bytesSaved / originalBytes < minSavingsRatio
    ) {
      return skipped("below-savings-threshold");
    }
    if (signal.aborted) {
      return skipped("cancelled");
    }

    let reference: ContentReference | undefined;
    try {
      const retained = await storage.put(text);
      reference = parseContentReference(retained.reference);
      if (reference === undefined || !(await storage.has(reference))) {
        return skipped("retention-failed");
      }
    } catch {
      return skipped("retention-failed");
    }
    const deliveredContent = formatRepeatNotice(earlier, reference);
    return {
      status: "optimized",
      strategy: REPEAT_REFERENCE_STRATEGY_NAME,
      // The pipeline's name for any text that is not JSON; the notice is one.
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
