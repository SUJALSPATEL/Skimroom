/**
 * OpenAI Responses API request transformer for live function-call-output and
 * custom-tool-call-output optimization.
 *
 * This module owns the Responses-API-specific request semantics:
 *
 * - Only requests whose top-level `input` is an *array* of typed items are
 *   inspected. A string `input` is left completely unchanged.
 * - Items with `type === "function_call_output"` are candidates whose plain
 *   string `output` may be optimized. A `function_call` (the model's own
 *   tool invocation) is never confused with the output returned by
 *   executing that call. An array-valued `output` (image/file/other content
 *   items), a missing `output`, or any other shape is never modified.
 * - Items with `type === "custom_tool_call_output"` -- real Codex's default
 *   Code-Mode shell/MCP execution path (see ADR 0011) -- are candidates
 *   whose `output` is always an array of typed blocks. Only well-formed
 *   `{ type: "input_text", text: string }` blocks are eligible; if the array
 *   contains any other block shape (multimodal, malformed, or an unknown
 *   type), the entire item is left unchanged rather than guessing at partial
 *   semantics. Eligible blocks are optimized independently: block count,
 *   order, and every other block's content are always preserved exactly.
 * - Only the eligible `output` field (or block's `text` field) is replaced.
 *   `call_id`, `id`, `type`, `status`, every other known or unknown field,
 *   item ordering, and every unrelated top-level request property
 *   (`previous_response_id`, `conversation`, `instructions`, `tools`,
 *   `metadata`, cache-related configuration, and anything not yet defined by
 *   the API) are preserved exactly.
 * - When nothing is transformed, the exact original body bytes are returned.
 * - If the parsed request contains a number that `JSON.stringify` cannot
 *   round-trip exactly (integers beyond `Number.MAX_SAFE_INTEGER`,
 *   non-finite values, or `-0`), the request is left byte-for-byte unchanged
 *   so unrelated fields are never altered by re-serialization.
 *
 * The generic optimization strategies, classification, and the Skimroom
 * Context Notice are never reimplemented here; this module classifies and
 * evaluates eligible strings through `../proxy/transformation.js`, exactly as
 * the Anthropic tool-result transformer does. Only items present in the
 * current request body are considered; provider-managed conversation state
 * referenced by `previous_response_id` or `conversation` is never read or
 * altered, because it is not present in the request.
 */
import {
  classifyToolResult,
  containsSkimroomMarker,
  evaluateToolResult,
  hasInexactNumber,
} from "../proxy/transformation.js";
import type {
  ProviderRequestTransformer,
  TransformationOutcome,
  TransformationRequest,
} from "../proxy/transformation-types.js";
import type {
  CustomToolOutputOutcomeRecord,
  FunctionOutputOutcomeRecord,
  IneligibleCustomToolOutputCounts,
  IneligibleFunctionOutputCounts,
  ProxyTransformationRecord,
} from "../proxy/types.js";
import type { ResolvedToolResultConfig } from "../proxy/transformation-types.js";
import { OPENAI_RESPONSES_ROUTE } from "./openai.js";

/** Route ids this transformer can process. */
const SUPPORTED_ROUTE_IDS: ReadonlySet<string> = new Set([OPENAI_RESPONSES_ROUTE.id]);

/** This transformer's narrowed record shape. */
type FunctionOutputsRecord = Extract<
  ProxyTransformationRecord,
  { readonly kind: "function-outputs" }
>;

/** Maximum number of per-item outcomes recorded for observability. */
export const MAX_RECORDED_FUNCTION_OUTPUT_OUTCOMES = 64;

interface MutableIneligibleCounts {
  arrayOutput: number;
  missingOutput: number;
  nonStringOutput: number;
  unsupported: number;
  belowMinInputBytes: number;
  alreadyOptimized: number;
}

interface MutableCustomIneligibleCounts {
  missingOutput: number;
  nonArrayOutput: number;
  malformedBlocks: number;
  belowMinInputBytes: number;
  alreadyOptimized: number;
  unsupported: number;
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
    arrayOutput: 0,
    missingOutput: 0,
    nonStringOutput: 0,
    unsupported: 0,
    belowMinInputBytes: 0,
    alreadyOptimized: 0,
  };
}

function finalizeCounts(counts: MutableIneligibleCounts): IneligibleFunctionOutputCounts {
  return {
    arrayOutput: counts.arrayOutput,
    missingOutput: counts.missingOutput,
    nonStringOutput: counts.nonStringOutput,
    unsupported: counts.unsupported,
    belowMinInputBytes: counts.belowMinInputBytes,
    alreadyOptimized: counts.alreadyOptimized,
  };
}

function emptyCustomIneligible(): MutableCustomIneligibleCounts {
  return {
    missingOutput: 0,
    nonArrayOutput: 0,
    malformedBlocks: 0,
    belowMinInputBytes: 0,
    alreadyOptimized: 0,
    unsupported: 0,
  };
}

function finalizeCustomCounts(
  counts: MutableCustomIneligibleCounts,
): IneligibleCustomToolOutputCounts {
  return {
    missingOutput: counts.missingOutput,
    nonArrayOutput: counts.nonArrayOutput,
    malformedBlocks: counts.malformedBlocks,
    belowMinInputBytes: counts.belowMinInputBytes,
    alreadyOptimized: counts.alreadyOptimized,
    unsupported: counts.unsupported,
  };
}

function buildRecord(
  examined: number,
  ineligible: IneligibleFunctionOutputCounts,
  outcomes: (FunctionOutputOutcomeRecord | CustomToolOutputOutcomeRecord)[],
  bytesSaved: number,
  requestBytesAfter: number | undefined,
  durationMs: number,
  custom?: {
    readonly examined: number;
    readonly ineligible: IneligibleCustomToolOutputCounts;
    readonly eligible: number;
    readonly optimized: number;
  },
): FunctionOutputsRecord {
  const functionOutcomes = outcomes.filter((outcome) => !("blockIndex" in outcome));
  const optimized = functionOutcomes.filter(
    (outcome) => outcome.status === "optimized",
  ).length;
  return {
    kind: "function-outputs",
    examinedFunctionOutputs: examined,
    ineligibleFunctionOutputs: ineligible,
    eligibleFunctionOutputs: functionOutcomes.length,
    optimizedFunctionOutputs: optimized,
    outcomes: outcomes.slice(0, MAX_RECORDED_FUNCTION_OUTPUT_OUTCOMES),
    outcomesTruncated: outcomes.length > MAX_RECORDED_FUNCTION_OUTPUT_OUTCOMES,
    durationMs,
    ...(requestBytesAfter === undefined ? {} : { requestBytesAfter }),
    ...(optimized > 0 || custom?.optimized ? { bytesSaved } : {}),
    ...(custom === undefined
      ? {}
      : {
          examinedCustomToolOutputs: custom.examined,
          ineligibleCustomToolOutputs: custom.ineligible,
          eligibleCustomToolOutputs: custom.eligible,
          optimizedCustomToolOutputs: custom.optimized,
        }),
  };
}

function unchangedOutcome(
  durationMs: number,
): TransformationOutcome<FunctionOutputsRecord> {
  return {
    kind: "unchanged",
    record: buildRecord(
      0,
      finalizeCounts(emptyIneligible()),
      [],
      0,
      undefined,
      durationMs,
    ),
  };
}

interface AnalysisResult {
  readonly body: Buffer;
  readonly mutated: boolean;
  readonly examined: number;
  readonly ineligible: IneligibleFunctionOutputCounts;
  readonly outcomes: (FunctionOutputOutcomeRecord | CustomToolOutputOutcomeRecord)[];
  readonly bytesSaved: number;
  readonly customExamined: number;
  readonly customIneligible: IneligibleCustomToolOutputCounts;
  readonly customOptimizedCount: number;
}

/** Whether `block` is a well-formed `{ type: "input_text", text: string }` block. */
function isWellFormedInputTextBlock(
  block: unknown,
): block is { readonly type: "input_text"; readonly text: string } {
  return (
    isPlainObject(block) &&
    block["type"] === "input_text" &&
    typeof block["text"] === "string"
  );
}

async function analyzeAndTransform(
  parsed: Record<string, unknown>,
  input: unknown[],
  config: ResolvedToolResultConfig,
  signal: AbortSignal,
): Promise<AnalysisResult> {
  const ineligible = emptyIneligible();
  const customIneligible = emptyCustomIneligible();
  const outcomes: (FunctionOutputOutcomeRecord | CustomToolOutputOutcomeRecord)[] = [];
  let examined = 0;
  let customExamined = 0;
  let customOptimizedCount = 0;
  let mutated = false;
  let bytesSaved = 0;

  for (let itemIndex = 0; itemIndex < input.length; itemIndex += 1) {
    if (isAborted(signal)) {
      break;
    }
    const item: unknown = input[itemIndex];
    if (!isPlainObject(item)) {
      continue;
    }
    if (item["type"] === "custom_tool_call_output") {
      customExamined += 1;
      const rawOutput = item["output"];
      if (rawOutput === undefined) {
        customIneligible.missingOutput += 1;
        continue;
      }
      if (!Array.isArray(rawOutput)) {
        customIneligible.nonArrayOutput += 1;
        continue;
      }
      if (!rawOutput.every((block) => isWellFormedInputTextBlock(block))) {
        // At least one block is not a well-formed input_text block (for
        // example a multimodal/image block, or malformed JSON): the entire
        // item is left unchanged rather than guessing at partial semantics.
        customIneligible.malformedBlocks += 1;
        continue;
      }
      const blocks = rawOutput as {
        readonly type: "input_text";
        readonly text: string;
      }[];
      let itemMutated = false;
      const replacementBlocks: unknown[] = [...blocks];
      for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
        if (isAborted(signal)) {
          break;
        }
        const text = blocks[blockIndex]?.text ?? "";
        if (containsSkimroomMarker(text)) {
          customIneligible.alreadyOptimized += 1;
          continue;
        }
        const originalBytes = utf8Bytes(text);
        if (originalBytes < config.minInputBytes) {
          customIneligible.belowMinInputBytes += 1;
          continue;
        }
        const classification = classifyToolResult(text);
        if ("kind" in classification) {
          customIneligible.unsupported += 1;
          continue;
        }
        const evaluation = await evaluateToolResult(text, classification, config, signal);
        if (evaluation.status === "skipped") {
          outcomes.push({
            itemIndex,
            blockIndex,
            status: "skipped",
            strategy: evaluation.strategy,
            originalBytes: evaluation.originalBytes,
            skipReason: evaluation.skipReason,
          });
          continue;
        }
        replacementBlocks[blockIndex] = {
          ...blocks[blockIndex],
          text: evaluation.deliveredContent,
        };
        itemMutated = true;
        customOptimizedCount += 1;
        bytesSaved += evaluation.bytesSaved;
        outcomes.push({
          itemIndex,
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
      if (itemMutated) {
        // Only the `output` array is rebuilt, block-for-block; `call_id`,
        // `id`, `type`, `status`, and every unknown field are left exactly
        // as parsed, and every non-optimized block keeps its original
        // object reference.
        input[itemIndex] = { ...item, output: replacementBlocks };
        mutated = true;
      }
      continue;
    }
    if (item["type"] !== "function_call_output") {
      // Not a function-call output: includes `function_call` items (the
      // model's own tool invocation), messages, reasoning items, and every
      // other item type. None of those are ever examined or modified here.
      continue;
    }
    examined += 1;

    const rawOutput = item["output"];
    if (rawOutput === undefined) {
      ineligible.missingOutput += 1;
      continue;
    }
    if (Array.isArray(rawOutput)) {
      // Image/file/multimodal function-call output: never modified.
      ineligible.arrayOutput += 1;
      continue;
    }
    if (typeof rawOutput !== "string") {
      ineligible.nonStringOutput += 1;
      continue;
    }
    if (rawOutput.length === 0) {
      ineligible.nonStringOutput += 1;
      continue;
    }
    if (containsSkimroomMarker(rawOutput)) {
      ineligible.alreadyOptimized += 1;
      continue;
    }
    const originalBytes = utf8Bytes(rawOutput);
    if (originalBytes < config.minInputBytes) {
      ineligible.belowMinInputBytes += 1;
      continue;
    }

    const classification = classifyToolResult(rawOutput);
    if ("kind" in classification) {
      ineligible.unsupported += 1;
      continue;
    }

    const evaluation = await evaluateToolResult(
      rawOutput,
      classification,
      config,
      signal,
    );
    if (evaluation.status === "skipped") {
      outcomes.push({
        itemIndex,
        status: "skipped",
        strategy: evaluation.strategy,
        originalBytes: evaluation.originalBytes,
        skipReason: evaluation.skipReason,
      });
      continue;
    }

    // Replace only the `output` field of this item. `call_id`, `id`, `type`,
    // `status`, and every unknown field are left exactly as parsed.
    const replacement: Record<string, unknown> = {
      ...item,
      output: evaluation.deliveredContent,
    };
    input[itemIndex] = replacement;
    mutated = true;
    bytesSaved += evaluation.bytesSaved;
    outcomes.push({
      itemIndex,
      status: "optimized",
      strategy: evaluation.strategy,
      originalBytes: evaluation.originalBytes,
      optimizedBytes: evaluation.deliveredBytes,
      bytesSaved: evaluation.bytesSaved,
      originalRetained: evaluation.originalRetained,
      retrievalReferenceAvailable: evaluation.retrievalReferenceAvailable,
    });
  }

  const body = mutated ? Buffer.from(JSON.stringify(parsed), "utf8") : Buffer.alloc(0);
  return {
    body,
    mutated,
    examined,
    ineligible: finalizeCounts(ineligible),
    outcomes,
    bytesSaved,
    customExamined,
    customIneligible: finalizeCustomCounts(customIneligible),
    customOptimizedCount,
  };
}

/** Creates the OpenAI Responses API function-call-output transformer. */
export function createOpenAiFunctionOutputTransformer(
  config: ResolvedToolResultConfig,
): ProviderRequestTransformer<FunctionOutputsRecord> {
  return {
    id: "openai-function-outputs",
    supportsRoute(routeId: string): boolean {
      return SUPPORTED_ROUTE_IDS.has(routeId);
    },
    emptyRecord(durationMs: number): FunctionOutputsRecord {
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
    ): Promise<TransformationOutcome<FunctionOutputsRecord>> {
      const started = performance.now();

      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString("utf8"));
      } catch {
        return unchangedOutcome(Math.max(0, performance.now() - started));
      }
      if (!isPlainObject(parsed)) {
        return unchangedOutcome(Math.max(0, performance.now() - started));
      }
      // `input` as a string is left completely unchanged: there are no
      // typed items to inspect, by the Responses API's own contract.
      const input = parsed["input"];
      if (!Array.isArray(input)) {
        return unchangedOutcome(Math.max(0, performance.now() - started));
      }
      if (hasInexactNumber(parsed)) {
        // A rewrite would re-serialize unrelated fields through
        // JSON.stringify and silently alter numbers the parser cannot
        // represent exactly.
        return unchangedOutcome(Math.max(0, performance.now() - started));
      }

      let result: AnalysisResult;
      try {
        result = await analyzeAndTransform(parsed, input, config, request.signal);
      } catch {
        // Fail open: any unexpected error preserves the original bytes.
        return unchangedOutcome(Math.max(0, performance.now() - started));
      }

      const durationMs = Math.max(0, performance.now() - started);
      const customFields =
        result.customExamined === 0
          ? undefined
          : {
              examined: result.customExamined,
              ineligible: result.customIneligible,
              eligible: result.outcomes.filter((outcome) => "blockIndex" in outcome)
                .length,
              optimized: result.customOptimizedCount,
            };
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
            customFields,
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
          customFields,
        ),
      };
    },
  };
}
