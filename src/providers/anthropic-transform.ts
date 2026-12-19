/**
 * Anthropic Messages API request transformer for live tool-result
 * optimization.
 *
 * This module owns the Anthropic-specific request semantics:
 *
 * - Only `tool_result` content blocks inside `user` messages are inspected.
 * - Only a plain string `content` on a successful result (`is_error !== true`)
 *   is eligible. Array content (text, image, document, mixed multimodal),
 *   missing content, failed results, user-authored text, assistant messages,
 *   `tool_use` blocks, system instructions, tool definitions, and thinking
 *   blocks are never modified.
 * - Only the eligible tool-result `content` field is replaced. Messages,
 *   blocks, roles, ordering, `tool_use_id`, `is_error`, `cache_control`,
 *   unknown fields, and top-level request configuration are preserved.
 * - When nothing is transformed, the exact original body bytes are returned.
 * - If the parsed request contains a number that `JSON.stringify` cannot
 *   round-trip exactly (integers beyond `Number.MAX_SAFE_INTEGER`, non-finite
 *   values, or `-0`), the request is left byte-for-byte unchanged so unrelated
 *   fields are never altered by re-serialization.
 *
 * The generic optimization strategies are never reimplemented here; this
 * module classifies and evaluates eligible strings through
 * `../proxy/transformation.js`.
 *
 * `POST /v1/messages/count_tokens` accepts the same message structure and is
 * transformed through this same transformer, so a token count describes the
 * request that would actually be forwarded to the Messages API.
 */
import {
  classifyToolResult,
  containsSkimroomMarker,
  evaluateToolResult,
} from "../proxy/transformation.js";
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

/**
 * Returns true when the parsed request contains a number that JavaScript can
 * parse but not re-serialize exactly: integers beyond `Number.MAX_SAFE_INTEGER`,
 * non-finite values, or `-0`. Rewriting the body uses `JSON.stringify`, which
 * would silently change those values in fields outside the replaced tool
 * result, so such requests are left byte-for-byte unchanged instead.
 */
function hasInexactNumber(node: unknown, seen: Set<unknown> = new Set()): boolean {
  if (typeof node === "number") {
    return (
      !Number.isFinite(node) ||
      (Number.isInteger(node) && !Number.isSafeInteger(node)) ||
      Object.is(node, -0)
    );
  }
  if (typeof node !== "object" || node === null) {
    return false;
  }
  if (seen.has(node)) {
    return false;
  }
  seen.add(node);
  if (Array.isArray(node)) {
    for (const child of node) {
      if (hasInexactNumber(child, seen)) {
        return true;
      }
    }
    return false;
  }
  for (const child of Object.values(node)) {
    if (hasInexactNumber(child, seen)) {
      return true;
    }
  }
  return false;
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
): ProxyTransformationRecord {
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

function unchangedOutcome(body: Buffer, elapsed: number): TransformationOutcome {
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

async function analyzeAndTransform(
  rawBody: Buffer,
  parsed: Record<string, unknown>,
  messages: readonly unknown[],
  config: ResolvedToolResultConfig,
  signal: AbortSignal,
): Promise<AnalysisResult> {
  const ineligible = emptyIneligible();
  const outcomes: ToolResultOutcomeRecord[] = [];
  let examined = 0;
  let mutated = false;
  let bytesSaved = 0;

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    if (isAborted(signal)) {
      break;
    }
    const message = messages[messageIndex];
    if (!isPlainObject(message) || message["role"] !== "user") {
      continue;
    }
    const content = message["content"];
    if (!Array.isArray(content)) {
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
      const rawContent = block["content"];
      if (typeof rawContent !== "string") {
        if (rawContent === undefined || Array.isArray(rawContent)) {
          ineligible.nonStringContent += 1;
        } else {
          ineligible.unsupported += 1;
        }
        continue;
      }
      if (rawContent.length === 0) {
        ineligible.nonStringContent += 1;
        continue;
      }
      if (containsSkimroomMarker(rawContent)) {
        ineligible.alreadyOptimized += 1;
        continue;
      }
      const originalBytes = utf8Bytes(rawContent);
      if (originalBytes < config.minInputBytes) {
        ineligible.belowMinInputBytes += 1;
        continue;
      }

      const classification = classifyToolResult(rawContent);
      if ("kind" in classification) {
        ineligible.unsupported += 1;
        continue;
      }

      const evaluation = await evaluateToolResult(
        rawContent,
        classification,
        config,
        signal,
      );
      if (evaluation.status === "skipped") {
        outcomes.push({
          messageIndex,
          blockIndex,
          status: "skipped",
          strategy: evaluation.strategy,
          originalBytes: evaluation.originalBytes,
          skipReason: evaluation.skipReason,
        });
        continue;
      }

      // Replace only the `content` field of this block. All other block
      // fields, including tool_use_id, is_error, cache_control, and unknown
      // provider fields, are left exactly as parsed.
      const replacement: Record<string, unknown> = {
        ...block,
        content: evaluation.deliveredContent,
      };
      content[blockIndex] = replacement;
      mutated = true;
      bytesSaved += evaluation.bytesSaved;
      outcomes.push({
        messageIndex,
        blockIndex,
        status: "optimized",
        strategy: evaluation.strategy,
        originalBytes: evaluation.originalBytes,
        optimizedBytes: evaluation.deliveredBytes,
        bytesSaved: evaluation.bytesSaved,
        originalRetained: evaluation.originalRetained,
        retrievalReferenceAvailable: evaluation.retrievalReferenceAvailable,
      });
    }
  }

  const body = mutated ? Buffer.from(JSON.stringify(parsed), "utf8") : rawBody;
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
): ProviderRequestTransformer {
  return {
    id: "anthropic-tool-results",
    supportsRoute(routeId: string): boolean {
      return SUPPORTED_ROUTE_IDS.has(routeId);
    },
    async transform(
      body: Buffer,
      request: TransformationRequest,
    ): Promise<TransformationOutcome> {
      const started = performance.now();

      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString("utf8"));
      } catch {
        return unchangedOutcome(body, Math.max(0, performance.now() - started));
      }
      if (!isPlainObject(parsed) || !Array.isArray(parsed["messages"])) {
        return unchangedOutcome(body, Math.max(0, performance.now() - started));
      }
      if (hasInexactNumber(parsed)) {
        // A rewrite would re-serialize unrelated fields through JSON.stringify
        // and silently alter numbers the parser cannot represent exactly.
        return unchangedOutcome(body, Math.max(0, performance.now() - started));
      }

      let result: AnalysisResult;
      try {
        result = await analyzeAndTransform(
          body,
          parsed,
          parsed["messages"],
          config,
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
