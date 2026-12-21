/**
 * OpenAI Responses API request transformer for live function-call-output
 * optimization.
 *
 * This module owns the Responses-API-specific request semantics:
 *
 * - Only requests whose top-level `input` is an *array* of typed items are
 *   inspected. A string `input` is left completely unchanged.
 * - Only items with `type === "function_call_output"` are candidates. A
 *   `function_call` (the model's own tool invocation) is never confused with
 *   the output returned by executing that call.
 * - Only a plain string `output` is eligible. An array-valued `output`
 *   (image/file/other content items), a missing `output`, or any other shape
 *   is never modified.
 * - Only the eligible `output` field is replaced. `call_id`, `id`, `type`,
 *   `status`, every other known or unknown field, item ordering, and every
 *   unrelated top-level request property (`previous_response_id`,
 *   `conversation`, `instructions`, `tools`, `metadata`, cache-related
 *   configuration, and anything not yet defined by the API) are preserved
 *   exactly.
 * - When nothing is transformed, the exact original body bytes are returned.
 * - If the parsed request contains a number that `JSON.stringify` cannot
 *   round-trip exactly (integers beyond `Number.MAX_SAFE_INTEGER`,
 *   non-finite values, or `-0`), the request is left byte-for-byte unchanged
 *   so unrelated fields are never altered by re-serialization.
 *
 * The generic optimization strategies, classification, and the Skimroom
 * Context Notice are never reimplemented here; this module classifies and
 * evaluates eligible strings through `../proxy/transformation.js`, exactly as
 * the Anthropic tool-result transformer does. Only `function_call_output`
 * items present in the current request body are considered; provider-managed
 * conversation state referenced by `previous_response_id` or `conversation`
 * is never read or altered, because it is not present in the request.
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
  FunctionOutputOutcomeRecord,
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

function buildRecord(
  examined: number,
  ineligible: IneligibleFunctionOutputCounts,
  outcomes: FunctionOutputOutcomeRecord[],
  bytesSaved: number,
  requestBytesAfter: number | undefined,
  durationMs: number,
): FunctionOutputsRecord {
  const optimized = outcomes.filter((outcome) => outcome.status === "optimized").length;
  return {
    kind: "function-outputs",
    examinedFunctionOutputs: examined,
    ineligibleFunctionOutputs: ineligible,
    eligibleFunctionOutputs: outcomes.length,
    optimizedFunctionOutputs: optimized,
    outcomes: outcomes.slice(0, MAX_RECORDED_FUNCTION_OUTPUT_OUTCOMES),
    outcomesTruncated: outcomes.length > MAX_RECORDED_FUNCTION_OUTPUT_OUTCOMES,
    durationMs,
    ...(requestBytesAfter === undefined ? {} : { requestBytesAfter }),
    ...(optimized > 0 ? { bytesSaved } : {}),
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
  readonly outcomes: FunctionOutputOutcomeRecord[];
  readonly bytesSaved: number;
}

async function analyzeAndTransform(
  parsed: Record<string, unknown>,
  input: unknown[],
  config: ResolvedToolResultConfig,
  signal: AbortSignal,
): Promise<AnalysisResult> {
  const ineligible = emptyIneligible();
  const outcomes: FunctionOutputOutcomeRecord[] = [];
  let examined = 0;
  let mutated = false;
  let bytesSaved = 0;

  for (let itemIndex = 0; itemIndex < input.length; itemIndex += 1) {
    if (isAborted(signal)) {
      break;
    }
    const item: unknown = input[itemIndex];
    if (!isPlainObject(item) || item["type"] !== "function_call_output") {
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
