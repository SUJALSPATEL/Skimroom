/**
 * OpenAI Responses API request transformer for live function-call-output and
 * custom-tool-call-output optimization.
 *
 * This module owns the Responses-API-specific request semantics:
 *
 * - Only requests whose top-level `input` is an *array* of typed items are
 *   inspected. A string `input` is left completely unchanged.
 * - Items with `type === "function_call_output"` are candidates whose `output`
 *   is a plain string or an array of `input_text` blocks. A `function_call`
 *   (the model's own tool invocation) is never confused with the output
 *   returned by executing that call. A missing `output` or any other shape is
 *   never modified.
 * - Items with `type === "custom_tool_call_output"` -- real Codex's default
 *   Code-Mode shell/MCP execution path (see ADR 0011) -- are candidates whose
 *   `output` is an array of `input_text` blocks.
 * - Both item types treat arrays the same way: only well-formed
 *   `{ type: "input_text", text: string }` blocks are eligible, and if the
 *   array contains any other block shape (multimodal, malformed, or an unknown
 *   type), the entire item is left unchanged rather than guessing at partial
 *   semantics. Eligible blocks are optimized independently: block count,
 *   order, and every other block's content are always preserved exactly.
 * - An item that Skimroom itself produced or retrieved is skipped entirely.
 * - Only the eligible `output` field (or block's `text` field) is replaced.
 *   `call_id`, `id`, `type`, `status`, every other known or unknown field,
 *   item ordering, and every unrelated top-level request property
 *   (`previous_response_id`, `conversation`, `instructions`, `tools`,
 *   `metadata`, cache-related configuration, and anything not yet defined by
 *   the API) are preserved exactly: replacements are spliced into the
 *   original bytes, so everything outside the replaced strings (number
 *   spellings, duplicate keys, whitespace) is forwarded byte-for-byte.
 * - When nothing is transformed, the exact original body bytes are returned.
 *
 * The generic optimization strategies, classification, and the Skimroom
 * Context Notice are never reimplemented here; this module passes eligible
 * strings to `../proxy/repeat-reference.js`, exactly as the Anthropic
 * tool-result transformer does. Only items present in the
 * current request body are considered; provider-managed conversation state
 * referenced by `previous_response_id` or `conversation` is never read or
 * altered, because it is not present in the request.
 */
import {
  parseRequestBody,
  replaceJsonStrings,
  type JsonPath,
  type JsonStringEdit,
} from "../proxy/request-body.js";
import {
  isSkimroomOutput,
  RepeatTracker,
  type ToolCallIdentity,
} from "../proxy/repeat-reference.js";
import { RETRIEVAL_TOOL_NAME } from "../proxy/transformation.js";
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

interface InputTextBlock {
  readonly type: "input_text";
  readonly text: string;
}

/** Whether every block is a well-formed `{ type: "input_text", text: string }`. */
function isInputTextArray(blocks: readonly unknown[]): blocks is InputTextBlock[] {
  return blocks.every(
    (block) =>
      isPlainObject(block) &&
      block["type"] === "input_text" &&
      typeof block["text"] === "string",
  );
}

/**
 * Position of one output string. `blockIndex` marks a custom tool output and
 * `contentIndex` a block of an array-valued function-call output.
 */
type OutcomePosition =
  | { readonly itemIndex: number; readonly contentIndex?: number }
  | { readonly itemIndex: number; readonly blockIndex: number };

/** Text-level counters shared by both item families. */
interface TextIneligibleCounts {
  unsupported: number;
  belowMinInputBytes: number;
  alreadyOptimized: number;
}

/**
 * Whether the provider shows the model all of `input`: automatic truncation and
 * server-side context management can both drop earlier items.
 */
function isHistoryKept(request: Record<string, unknown>): boolean {
  const management = request["context_management"];
  return (
    request["truncation"] !== "auto" &&
    (management === undefined ||
      management === null ||
      (Array.isArray(management) && management.length === 0))
  );
}

async function analyzeAndTransform(
  rawBody: Buffer,
  input: readonly unknown[],
  config: ResolvedToolResultConfig,
  repeats: RepeatTracker,
  signal: AbortSignal,
): Promise<AnalysisResult> {
  const ineligible = emptyIneligible();
  const customIneligible = emptyCustomIneligible();
  const outcomes: (FunctionOutputOutcomeRecord | CustomToolOutputOutcomeRecord)[] = [];
  let examined = 0;
  let customExamined = 0;
  let customOptimizedCount = 0;
  const edits: JsonStringEdit[] = [];
  let bytesSaved = 0;

  const toolNames = new Map<unknown, unknown>();
  /** Code-Mode calls, named `exec`, whose script calls the retrieval tool. */
  const retrievalScripts = new Set<unknown>();

  /** Judges one string; returns whether it was replaced. */
  const optimizeText = async (
    text: string,
    call: ToolCallIdentity,
    path: JsonPath,
    position: OutcomePosition,
    counts: TextIneligibleCounts,
  ): Promise<boolean> => {
    if (utf8Bytes(text) < config.minInputBytes) {
      counts.belowMinInputBytes += 1;
      return false;
    }
    const evaluation = await repeats.evaluate(text, call, signal);
    if (evaluation === undefined) {
      counts.unsupported += 1;
      return false;
    }
    if (evaluation.status === "skipped") {
      outcomes.push({
        ...position,
        status: "skipped",
        strategy: evaluation.strategy,
        originalBytes: evaluation.originalBytes,
        skipReason: evaluation.skipReason,
      });
      return false;
    }
    // Only this string is replaced. `call_id`, `id`, `type`, `status`, unknown
    // fields, and every other block keep their original bytes.
    edits.push({ path, value: evaluation.deliveredContent });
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
    return true;
  };

  for (let itemIndex = 0; itemIndex < input.length; itemIndex += 1) {
    if (isAborted(signal)) {
      break;
    }
    const item: unknown = input[itemIndex];
    if (!isPlainObject(item)) {
      continue;
    }
    const callId = item["call_id"];
    const call = { id: callId, name: toolNames.get(callId) };
    const isSkimroomItem = (output: unknown): boolean =>
      retrievalScripts.has(callId) ||
      // A script that yields is continued by `wait`, whose output may be the original.
      (call.name === "wait" && retrievalScripts.size > 0) ||
      isSkimroomOutput(
        call.name,
        Array.isArray(output)
          ? output.map((block: unknown) =>
              isPlainObject(block) ? block["text"] : undefined,
            )
          : [output],
      );
    if (item["type"] === "custom_tool_call_output") {
      customExamined += 1;
      const rawOutput: unknown = item["output"];
      if (isSkimroomItem(rawOutput)) {
        customIneligible.alreadyOptimized += 1;
        continue;
      }
      if (rawOutput === undefined) {
        customIneligible.missingOutput += 1;
        continue;
      }
      if (!Array.isArray(rawOutput)) {
        customIneligible.nonArrayOutput += 1;
        continue;
      }
      if (!isInputTextArray(rawOutput)) {
        // At least one block is not a well-formed input_text block (for
        // example a multimodal/image block, or malformed JSON): the entire
        // item is left unchanged rather than guessing at partial semantics.
        customIneligible.malformedBlocks += 1;
        continue;
      }
      for (const [blockIndex, block] of rawOutput.entries()) {
        if (isAborted(signal)) {
          break;
        }
        const replaced = await optimizeText(
          block.text,
          rawOutput.length > 1 ? { ...call, block: blockIndex + 1 } : call,
          ["input", itemIndex, "output", blockIndex, "text"],
          { itemIndex, blockIndex },
          customIneligible,
        );
        customOptimizedCount += replaced ? 1 : 0;
      }
      continue;
    }
    if (item["type"] !== "function_call_output") {
      // Not a function-call output: includes `function_call` items (the
      // model's own tool invocation), messages, reasoning items, and every
      // other item type. None of those are ever modified here.
      if (item["type"] === "function_call" || item["type"] === "custom_tool_call") {
        toolNames.set(callId, item["name"]);
        const script = item["type"] === "custom_tool_call" ? item["input"] : undefined;
        if (typeof script === "string" && script.includes(RETRIEVAL_TOOL_NAME)) {
          retrievalScripts.add(callId);
        }
      } else if (
        typeof item["type"] === "string" &&
        item["type"].includes("compaction")
      ) {
        // A compaction item stands in for everything before it.
        repeats.reset();
      }
      continue;
    }
    examined += 1;

    const rawOutput: unknown = item["output"];
    if (isSkimroomItem(rawOutput)) {
      ineligible.alreadyOptimized += 1;
      continue;
    }
    if (rawOutput === undefined) {
      ineligible.missingOutput += 1;
      continue;
    }
    if (Array.isArray(rawOutput)) {
      if (rawOutput.length === 0 || !isInputTextArray(rawOutput)) {
        // Same rule as for custom tool outputs above.
        ineligible.arrayOutput += 1;
        continue;
      }
      for (const [contentIndex, block] of rawOutput.entries()) {
        if (isAborted(signal)) {
          break;
        }
        await optimizeText(
          block.text,
          rawOutput.length > 1 ? { ...call, block: contentIndex + 1 } : call,
          ["input", itemIndex, "output", contentIndex, "text"],
          { itemIndex, contentIndex },
          ineligible,
        );
      }
      continue;
    }
    if (typeof rawOutput !== "string" || rawOutput.length === 0) {
      ineligible.nonStringOutput += 1;
      continue;
    }
    await optimizeText(
      rawOutput,
      call,
      ["input", itemIndex, "output"],
      { itemIndex },
      ineligible,
    );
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
        parsed = parseRequestBody(body);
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

      let result: AnalysisResult;
      try {
        result = await analyzeAndTransform(
          body,
          input,
          config,
          new RepeatTracker(config, isHistoryKept(parsed)),
          request.signal,
        );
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
