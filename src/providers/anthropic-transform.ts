/**
 * Anthropic Messages API request transformer for live tool-result
 * optimization.
 *
 * This module owns the Anthropic-specific request semantics:
 *
 * - Only `tool_result` content blocks inside `user` messages are inspected.
 * - On a successful result (`is_error !== true`), a plain string `content` is
 *   eligible, and so is the `text` of each `text` block of an array `content`.
 *   Every text block is judged on its own; image, document, search-result and
 *   tool-reference blocks are left alone and do not stop the text next to them.
 *   An array with a block this module cannot interpret is skipped entirely,
 *   and so is a result that Skimroom itself produced or retrieved.
 * - Missing content, failed results, user-authored text, assistant messages,
 *   `tool_use` blocks, system instructions, tool definitions, and thinking
 *   blocks are never modified.
 * - Only the eligible string is replaced. Block count and order, messages,
 *   blocks, roles, ordering, `tool_use_id`, `is_error`, `cache_control`,
 *   unknown fields, and top-level request configuration are preserved: the
 *   replacement is spliced into the original bytes, so everything outside the
 *   replaced string (number spellings, duplicate keys, whitespace) is forwarded
 *   byte-for-byte.
 * - When nothing is transformed, the exact original body bytes are returned.
 *
 * The generic optimization strategies are never reimplemented here; this
 * module passes eligible strings to `../proxy/repeat-reference.js`, which
 * evaluates them through `../proxy/transformation.js`.
 *
 * `POST /v1/messages/count_tokens` accepts the same message structure and is
 * transformed through this same transformer, so a token count describes the
 * request that would actually be forwarded to the Messages API.
 */
import {
  parseRequestBody,
  replaceJsonStrings,
  type JsonStringEdit,
} from "../proxy/request-body.js";
import {
  isSkimroomOutput,
  RepeatTracker,
  type ToolCallIdentity,
} from "../proxy/repeat-reference.js";
import type {
  ProviderRequestTransformer,
  TransformationOutcome,
  TransformationRequest,
} from "../proxy/transformation-types.js";
import type {
  IneligibleToolResultCounts,
  ToolResultOutcomeRecord,
  ProxyTransformationRecord,
} from "../proxy/types.js";
import type { ResolvedToolResultConfig } from "../proxy/transformation-types.js";
import { ANTHROPIC_COUNT_TOKENS_ROUTE, ANTHROPIC_MESSAGES_ROUTE } from "./anthropic.js";

/** Route ids this transformer can process. */
const SUPPORTED_ROUTE_IDS: ReadonlySet<string> = new Set([
  ANTHROPIC_MESSAGES_ROUTE.id,
  ANTHROPIC_COUNT_TOKENS_ROUTE.id,
]);

/** This transformer's narrowed record shape. */
type ToolResultsRecord = Extract<
  ProxyTransformationRecord,
  { readonly kind: "tool-results" }
>;

/** Maximum number of per-result outcomes recorded for observability. */
export const MAX_RECORDED_TOOL_RESULT_OUTCOMES = 64;

interface MutableIneligibleCounts {
  failed: number;
  nonStringContent: number;
  unsupported: number;
  belowMinInputBytes: number;
  alreadyOptimized: number;
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/** Re-reads abort state through a helper so flow analysis cannot narrow it. */
function isAborted(signal: AbortSignal): boolean {
  const current: AbortSignal = signal;
  return current.aborted;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function emptyIneligible(): MutableIneligibleCounts {
  return {
    failed: 0,
    nonStringContent: 0,
    unsupported: 0,
    belowMinInputBytes: 0,
    alreadyOptimized: 0,
  };
}

function finalizeCounts(counts: MutableIneligibleCounts): IneligibleToolResultCounts {
  return {
    failed: counts.failed,
    nonStringContent: counts.nonStringContent,
    unsupported: counts.unsupported,
    belowMinInputBytes: counts.belowMinInputBytes,
    alreadyOptimized: counts.alreadyOptimized,
  };
}

function examinedCount(ineligible: IneligibleToolResultCounts): number {
  return (
    ineligible.failed +
    ineligible.nonStringContent +
    ineligible.unsupported +
    ineligible.belowMinInputBytes +
    ineligible.alreadyOptimized
  );
}

function buildRecord(
  examined: number,
  ineligible: IneligibleToolResultCounts,
  outcomes: ToolResultOutcomeRecord[],
  bytesSaved: number,
  requestBytesAfter: number | undefined,
  durationMs: number,
): ToolResultsRecord {
  const optimized = outcomes.filter((outcome) => outcome.status === "optimized").length;
  return {
    kind: "tool-results",
    examinedToolResults: examined,
    ineligibleToolResults: ineligible,
    eligibleToolResults: outcomes.length,
    optimizedToolResults: optimized,
    outcomes: outcomes.slice(0, MAX_RECORDED_TOOL_RESULT_OUTCOMES),
    outcomesTruncated: outcomes.length > MAX_RECORDED_TOOL_RESULT_OUTCOMES,
    durationMs,
    ...(requestBytesAfter === undefined ? {} : { requestBytesAfter }),
    ...(optimized > 0 ? { bytesSaved } : {}),
  };
}

function unchangedOutcome(
  body: Buffer,
  elapsed: number,
): TransformationOutcome<ToolResultsRecord> {
  const ineligible = finalizeCounts(emptyIneligible());
  return {
    kind: "unchanged",
    record: buildRecord(0, ineligible, [], 0, undefined, elapsed),
  };
}

interface AnalysisResult {
  readonly body: Buffer;
  readonly mutated: boolean;
  readonly examined: number;
  readonly ineligible: IneligibleToolResultCounts;
  readonly outcomes: ToolResultOutcomeRecord[];
  readonly bytesSaved: number;
}

/** Documented non-text blocks of a `tool_result`: kept as they are. */
const NON_TEXT_BLOCK_TYPES: ReadonlySet<unknown> = new Set([
  "image",
  "document",
  "search_result",
  "tool_reference",
]);

/**
 * Fields a text block may carry and still be optimized.
 *
 * `cache_control` is one of them. It marks a position in the prompt and says
 * nothing about the text, so its bytes are kept and the cached prefix is the
 * optimized one, which is the same on every request. Skipping such blocks would
 * do harm: clients move the breakpoint forward each turn, so a block would
 * change between its original and optimized form and invalidate the cache.
 */
const TEXT_BLOCK_FIELDS: ReadonlySet<string> = new Set([
  "type",
  "text",
  "cache_control",
  "citations",
]);

/**
 * Whether nothing else in a text block can depend on its exact text. Citations
 * point at text offsets, and an unknown field might, so neither is risked.
 */
function isTextReplaceable(block: Record<string, unknown>): boolean {
  return (
    (block["citations"] === undefined || block["citations"] === null) &&
    Object.keys(block).every((key) => TEXT_BLOCK_FIELDS.has(key))
  );
}

/** Whether every block of an array `content` has a shape this module knows. */
function isKnownContentArray(
  content: readonly unknown[],
): content is readonly Record<string, unknown>[] {
  return content.every(
    (block) =>
      isPlainObject(block) &&
      (block["type"] === "text"
        ? typeof block["text"] === "string"
        : NON_TEXT_BLOCK_TYPES.has(block["type"])),
  );
}

/**
 * Whether the provider shows the model all of `messages`. Context management can
 * clear earlier tool results or compact them; clearing thinking does not.
 */
function isHistoryKept(request: Record<string, unknown>): boolean {
  const management = request["context_management"];
  if (management === undefined || management === null) {
    return true;
  }
  const edits = isPlainObject(management) ? management["edits"] : undefined;
  return (
    Array.isArray(edits) &&
    edits.every((edit: unknown) => {
      const type = isPlainObject(edit) ? edit["type"] : undefined;
      return typeof type === "string" && type.startsWith("clear_thinking");
    })
  );
}

/** Position of one tool-result string; `contentIndex` only for array content. */
interface TextPosition {
  readonly messageIndex: number;
  readonly blockIndex: number;
  readonly contentIndex?: number;
}

async function analyzeAndTransform(
  rawBody: Buffer,
  messages: readonly unknown[],
  config: ResolvedToolResultConfig,
  repeats: RepeatTracker,
  signal: AbortSignal,
): Promise<AnalysisResult> {
  const ineligible = emptyIneligible();
  const outcomes: ToolResultOutcomeRecord[] = [];
  let examined = 0;
  const edits: JsonStringEdit[] = [];
  let bytesSaved = 0;
  const toolNames = new Map<unknown, unknown>();

  const optimizeText = async (
    text: string,
    call: ToolCallIdentity,
    position: TextPosition,
  ): Promise<void> => {
    if (utf8Bytes(text) < config.minInputBytes) {
      ineligible.belowMinInputBytes += 1;
      return;
    }
    const evaluation = await repeats.evaluate(text, call, signal);
    if (evaluation === undefined) {
      ineligible.unsupported += 1;
      return;
    }
    if (evaluation.status === "skipped") {
      outcomes.push({
        ...position,
        status: "skipped",
        strategy: evaluation.strategy,
        originalBytes: evaluation.originalBytes,
        skipReason: evaluation.skipReason,
      });
      return;
    }

    // Replace only this string. All other block fields, including tool_use_id,
    // is_error, cache_control, and unknown provider fields, keep their bytes.
    const { messageIndex, blockIndex, contentIndex } = position;
    edits.push({
      path: [
        "messages",
        messageIndex,
        "content",
        blockIndex,
        "content",
        ...(contentIndex === undefined ? [] : [contentIndex, "text"]),
      ],
      value: evaluation.deliveredContent,
    });
    bytesSaved += evaluation.bytesSaved;
    outcomes.push({
      ...position,
      status: "optimized",
      strategy: evaluation.strategy,
      originalBytes: evaluation.originalBytes,
      optimizedBytes: evaluation.deliveredBytes,
      bytesSaved: evaluation.bytesSaved,
      originalRetained: evaluation.originalRetained,
      retrievalReferenceAvailable: evaluation.retrievalReferenceAvailable,
    });
  };

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    if (isAborted(signal)) {
      break;
    }
    const message = messages[messageIndex];
    if (!isPlainObject(message)) {
      continue;
    }
    const content = message["content"];
    if (!Array.isArray(content)) {
      continue;
    }
    if (message["role"] === "assistant") {
      for (const block of content as readonly unknown[]) {
        if (isPlainObject(block) && block["type"] === "tool_use") {
          toolNames.set(block["id"], block["name"]);
        } else if (isPlainObject(block) && block["type"] === "compaction") {
          // The API ignores everything before a compaction block.
          repeats.reset();
        }
      }
      continue;
    }
    if (message["role"] !== "user") {
      continue;
    }
    for (let blockIndex = 0; blockIndex < content.length; blockIndex += 1) {
      if (isAborted(signal)) {
        break;
      }
      const block: unknown = content[blockIndex];
      if (!isPlainObject(block) || block["type"] !== "tool_result") {
        continue;
      }
      examined += 1;

      if (block["is_error"] === true) {
        ineligible.failed += 1;
        continue;
      }
      if (block["is_error"] !== undefined && typeof block["is_error"] !== "boolean") {
        ineligible.unsupported += 1;
        continue;
      }
      const callId = block["tool_use_id"];
      const call = { id: callId, name: toolNames.get(callId) };
      const rawContent: unknown = block["content"];
      const texts = Array.isArray(rawContent)
        ? rawContent.map((inner: unknown) =>
            isPlainObject(inner) ? inner["text"] : undefined,
          )
        : [rawContent];
      if (isSkimroomOutput(call.name, texts)) {
        ineligible.alreadyOptimized += 1;
        continue;
      }
      if (typeof rawContent === "string" && rawContent.length > 0) {
        await optimizeText(rawContent, call, { messageIndex, blockIndex });
        continue;
      }
      if (rawContent === undefined || rawContent === "") {
        ineligible.nonStringContent += 1;
        continue;
      }
      const blocks: readonly unknown[] = Array.isArray(rawContent) ? rawContent : [null];
      if (!isKnownContentArray(blocks)) {
        ineligible.unsupported += 1;
        continue;
      }
      if (!blocks.some((inner) => inner["type"] === "text")) {
        ineligible.nonStringContent += 1;
        continue;
      }
      for (const [contentIndex, inner] of blocks.entries()) {
        if (isAborted(signal)) {
          break;
        }
        const text = inner["text"];
        if (inner["type"] !== "text" || typeof text !== "string") {
          continue;
        }
        if (!isTextReplaceable(inner)) {
          ineligible.unsupported += 1;
          continue;
        }
        const source = blocks.length > 1 ? { ...call, block: contentIndex + 1 } : call;
        await optimizeText(text, source, { messageIndex, blockIndex, contentIndex });
      }
    }
  }

  const mutated = edits.length > 0;
  const body = mutated ? replaceJsonStrings(rawBody, edits) : rawBody;
  return {
    body,
    mutated,
    examined,
    ineligible: finalizeCounts(ineligible),
    outcomes,
    bytesSaved,
  };
}

/** Creates the Anthropic request transformer bound to resolved configuration. */
export function createAnthropicToolResultTransformer(
  config: ResolvedToolResultConfig,
): ProviderRequestTransformer<ToolResultsRecord> {
  return {
    id: "anthropic-tool-results",
    supportsRoute(routeId: string): boolean {
      return SUPPORTED_ROUTE_IDS.has(routeId);
    },
    emptyRecord(durationMs: number): ToolResultsRecord {
      return buildRecord(
        0,
        finalizeCounts(emptyIneligible()),
        [],
        0,
        undefined,
        durationMs,
      );
    },
    async transform(
      body: Buffer,
      request: TransformationRequest,
    ): Promise<TransformationOutcome<ToolResultsRecord>> {
      const started = performance.now();

      let parsed: unknown;
      try {
        parsed = parseRequestBody(body);
      } catch {
        return unchangedOutcome(body, Math.max(0, performance.now() - started));
      }
      if (!isPlainObject(parsed) || !Array.isArray(parsed["messages"])) {
        return unchangedOutcome(body, Math.max(0, performance.now() - started));
      }

      let result: AnalysisResult;
      try {
        result = await analyzeAndTransform(
          body,
          parsed["messages"],
          config,
          new RepeatTracker(config, isHistoryKept(parsed)),
          request.signal,
        );
      } catch {
        // Fail open: any unexpected error preserves the original bytes.
        return unchangedOutcome(body, Math.max(0, performance.now() - started));
      }

      const durationMs = Math.max(0, performance.now() - started);
      if (!result.mutated) {
        return {
          kind: "unchanged",
          record: buildRecord(
            result.examined,
            result.ineligible,
            result.outcomes,
            0,
            undefined,
            durationMs,
          ),
        };
      }

      return {
        kind: "transformed",
        body: result.body,
        record: buildRecord(
          result.examined,
          result.ineligible,
          result.outcomes,
          result.bytesSaved,
          result.body.length,
          durationMs,
        ),
      };
    },
  };
}

export { examinedCount };
