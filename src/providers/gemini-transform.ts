/**
 * Gemini API request transformer for live function-response optimization.
 *
 * This module owns the Gemini-specific request semantics:
 *
 * - Only requests whose top-level `contents` is an array are inspected.
 * - Only `parts[].functionResponse.response.output` string values are
 *   candidates. `functionCall` parts (the model's own tool invocation),
 *   `text`/`inlineData`/`fileData` parts, `thought`/`thoughtSignature`
 *   fields, `systemInstruction`, `tools`, `toolConfig`, `generationConfig`,
 *   and `safetySettings` are never read or modified.
 * - Only a plain string `output` is eligible. A missing `output`, a
 *   structured/object `output`, or any other `response` shape is never
 *   modified.
 * - Only the eligible `output` string is replaced. `functionResponse.name`,
 *   `functionResponse.id`, every other field of `response`, part/content
 *   ordering, and every unrelated top-level request property are preserved
 *   exactly.
 * - When nothing is transformed, the exact original body bytes are returned.
 * - If the parsed request contains a number `JSON.stringify` cannot
 *   round-trip exactly, the request is left byte-for-byte unchanged.
 *
 * The generic optimization strategies, classification, and the Skimroom
 * Context Notice are never reimplemented here; this module classifies and
 * evaluates eligible strings through `../proxy/transformation.js`, exactly as
 * the Anthropic and OpenAI transformers do.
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
  FunctionResponseOutcomeRecord,
  IneligibleFunctionResponseCounts,
  ProxyTransformationRecord,
} from "../proxy/types.js";
import type { ResolvedToolResultConfig } from "../proxy/transformation-types.js";
import {
  GEMINI_GENERATE_CONTENT_ROUTE,
  GEMINI_STREAM_GENERATE_CONTENT_ROUTE,
} from "./gemini.js";

/** Route ids this transformer can process. */
const SUPPORTED_ROUTE_IDS: ReadonlySet<string> = new Set([
  GEMINI_GENERATE_CONTENT_ROUTE.id,
  GEMINI_STREAM_GENERATE_CONTENT_ROUTE.id,
]);

/** This transformer's narrowed record shape. */
type FunctionResponsesRecord = Extract<
  ProxyTransformationRecord,
  { readonly kind: "function-responses" }
>;

/** Maximum number of per-part outcomes recorded for observability. */
export const MAX_RECORDED_FUNCTION_RESPONSE_OUTCOMES = 64;

interface MutableIneligibleCounts {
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
    missingOutput: 0,
    nonStringOutput: 0,
    unsupported: 0,
    belowMinInputBytes: 0,
    alreadyOptimized: 0,
  };
}

function finalizeCounts(
  counts: MutableIneligibleCounts,
): IneligibleFunctionResponseCounts {
  return {
    missingOutput: counts.missingOutput,
    nonStringOutput: counts.nonStringOutput,
    unsupported: counts.unsupported,
    belowMinInputBytes: counts.belowMinInputBytes,
    alreadyOptimized: counts.alreadyOptimized,
  };
}

function buildRecord(
  examined: number,
  ineligible: IneligibleFunctionResponseCounts,
  outcomes: FunctionResponseOutcomeRecord[],
  bytesSaved: number,
  requestBytesAfter: number | undefined,
  durationMs: number,
): FunctionResponsesRecord {
  const optimized = outcomes.filter((outcome) => outcome.status === "optimized").length;
  return {
    kind: "function-responses",
    examinedFunctionResponses: examined,
    ineligibleFunctionResponses: ineligible,
    eligibleFunctionResponses: outcomes.length,
    optimizedFunctionResponses: optimized,
    outcomes: outcomes.slice(0, MAX_RECORDED_FUNCTION_RESPONSE_OUTCOMES),
    outcomesTruncated: outcomes.length > MAX_RECORDED_FUNCTION_RESPONSE_OUTCOMES,
    durationMs,
    ...(requestBytesAfter === undefined ? {} : { requestBytesAfter }),
    ...(optimized > 0 ? { bytesSaved } : {}),
  };
}

function unchangedOutcome(
  durationMs: number,
): TransformationOutcome<FunctionResponsesRecord> {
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
  readonly ineligible: IneligibleFunctionResponseCounts;
  readonly outcomes: FunctionResponseOutcomeRecord[];
  readonly bytesSaved: number;
}

async function analyzeAndTransform(
  parsed: Record<string, unknown>,
  contents: unknown[],
  config: ResolvedToolResultConfig,
  signal: AbortSignal,
): Promise<AnalysisResult> {
  const ineligible = emptyIneligible();
  const outcomes: FunctionResponseOutcomeRecord[] = [];
  let examined = 0;
  let mutated = false;
  let bytesSaved = 0;

  for (let contentIndex = 0; contentIndex < contents.length; contentIndex += 1) {
    if (isAborted(signal)) {
      break;
    }
    const content: unknown = contents[contentIndex];
    if (!isPlainObject(content) || !Array.isArray(content["parts"])) {
      continue;
    }
    const parts = content["parts"];
    for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
      if (isAborted(signal)) {
        break;
      }
      const part: unknown = parts[partIndex];
      if (!isPlainObject(part)) {
        continue;
      }
      const functionResponse = part["functionResponse"];
      if (!isPlainObject(functionResponse)) {
        // Not a function response: includes `functionCall`, `text`,
        // `inlineData`, `fileData`, `thought`/`thoughtSignature`, and every
        // other part shape. None of those are ever examined or modified.
        continue;
      }
      const response = functionResponse["response"];
      if (!isPlainObject(response)) {
        continue;
      }
      examined += 1;

      const rawOutput = response["output"];
      if (rawOutput === undefined) {
        ineligible.missingOutput += 1;
        continue;
      }
      if (typeof rawOutput !== "string") {
        // Structured/object output or other non-string shape: never modified.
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
          contentIndex,
          partIndex,
          status: "skipped",
          strategy: evaluation.strategy,
          originalBytes: evaluation.originalBytes,
          skipReason: evaluation.skipReason,
        });
        continue;
      }

      // Replace only `response.output`. `functionResponse.name`,
      // `functionResponse.id`, every other field of `response`, and every
      // unknown field are left exactly as parsed.
      const replacementResponse: Record<string, unknown> = {
        ...response,
        output: evaluation.deliveredContent,
      };
      const replacementFunctionResponse: Record<string, unknown> = {
        ...functionResponse,
        response: replacementResponse,
      };
      parts[partIndex] = { ...part, functionResponse: replacementFunctionResponse };
      mutated = true;
      bytesSaved += evaluation.bytesSaved;
      outcomes.push({
        contentIndex,
        partIndex,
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

/** Creates the Gemini API function-response transformer. */
export function createGeminiFunctionResponseTransformer(
  config: ResolvedToolResultConfig,
): ProviderRequestTransformer<FunctionResponsesRecord> {
  return {
    id: "gemini-function-responses",
    supportsRoute(routeId: string): boolean {
      return SUPPORTED_ROUTE_IDS.has(routeId);
    },
    emptyRecord(durationMs: number): FunctionResponsesRecord {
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
    ): Promise<TransformationOutcome<FunctionResponsesRecord>> {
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
      const contents = parsed["contents"];
      if (!Array.isArray(contents)) {
        return unchangedOutcome(Math.max(0, performance.now() - started));
      }

      let result: AnalysisResult;
      try {
        // `hasInexactNumber` recurses over the full parsed body; a
        // pathologically deep structure could exhaust the call stack. That
        // check is covered by the same fail-open guarantee as the rest of
        // the analysis, so it runs inside this try as well.
        if (hasInexactNumber(parsed)) {
          return unchangedOutcome(Math.max(0, performance.now() - started));
        }
        result = await analyzeAndTransform(parsed, contents, config, request.signal);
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
