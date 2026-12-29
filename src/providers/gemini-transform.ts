/**
 * Gemini API request transformer for live function-response optimization.
 *
 * This module owns the Gemini-specific request semantics:
 *
 * - Only requests whose top-level `contents` is an array are inspected.
 * - Only text inside `parts[].functionResponse` is a candidate. `functionCall`
 *   parts (the model's own tool invocation), `text`/`inlineData`/`fileData`
 *   parts, `thought`/`thoughtSignature` fields, `systemInstruction`, `tools`,
 *   `toolConfig`, `generationConfig`, and `safetySettings` are never modified.
 * - Three places can hold that text:
 *   - `response.output`, when it is a plain string (Gemini CLI's own shape);
 *   - `response.content[]`, when there is no `output`: an MCP call result
 *     passed on as the response, whose `{ type: "text", text }` blocks are
 *     judged one by one next to untouched image, audio and resource blocks;
 *   - `functionResponse.parts[]`, for parts that are exactly `{ text }`.
 * - A failed response (`response.error`, or MCP's `isError: true`), a
 *   structured `output`, a list with an entry this module cannot interpret, or
 *   any other `response` shape is never modified. Neither is a response that
 *   Skimroom itself produced or retrieved.
 * - Only the eligible string is replaced. `functionResponse.name`,
 *   `functionResponse.id`, every other field of `response`, part/content
 *   ordering, and every unrelated top-level request property are preserved
 *   exactly: the replacement is spliced into the original bytes, so everything
 *   outside the replaced string (number spellings, duplicate keys, whitespace)
 *   is forwarded byte-for-byte.
 * - When nothing is transformed, the exact original body bytes are returned.
 *
 * The generic optimization strategies, classification, and the Skimroom
 * Context Notice are never reimplemented here; this module passes eligible
 * strings to `../proxy/repeat-reference.js`, exactly as the Anthropic and OpenAI
 * transformers do.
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
  failed: number;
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
    failed: 0,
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
    ...(counts.failed === 0 ? {} : { failed: counts.failed }),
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

/** Non-text blocks of an MCP call result: kept as they are. */
const MCP_NON_TEXT_BLOCK_TYPES: ReadonlySet<unknown> = new Set([
  "image",
  "audio",
  "resource",
  "resource_link",
]);

/** Fields of an MCP text block; `annotations` holds audience and priority only. */
const MCP_TEXT_BLOCK_FIELDS: ReadonlySet<string> = new Set([
  "type",
  "text",
  "annotations",
  "_meta",
]);

/** One candidate string, addressed relative to its `functionResponse`. */
interface CandidateText {
  readonly text: string;
  readonly path: JsonPath;
  readonly blockList?: "content" | "parts";
  readonly blockIndex?: number;
}

type CandidateSearch =
  | { readonly texts: readonly CandidateText[]; readonly skippedBlocks: number }
  | { readonly reason: "failed" | "missingOutput" | "nonStringOutput" | "unsupported" };

/** Every text a function response carries, whether or not it is replaceable. */
function allTexts(
  functionResponse: Record<string, unknown>,
  response: Record<string, unknown>,
): readonly unknown[] {
  const inLists = [response["content"], functionResponse["parts"]].flatMap(
    (list: unknown) =>
      Array.isArray(list)
        ? list.map((block: unknown) => (isPlainObject(block) ? block["text"] : undefined))
        : [],
  );
  return [response["output"], ...inLists];
}

/** Finds the replaceable text of one function response without changing it. */
function findCandidates(
  functionResponse: Record<string, unknown>,
  response: Record<string, unknown>,
): CandidateSearch {
  const error = response["error"];
  const isError = response["isError"];
  if ((error !== undefined && error !== null) || isError === true) {
    return { reason: "failed" };
  }
  if (isError !== undefined && typeof isError !== "boolean") {
    return { reason: "unsupported" };
  }

  const texts: CandidateText[] = [];
  let skippedBlocks = 0;
  let missing: "missingOutput" | "nonStringOutput" = "missingOutput";
  const output = response["output"];
  const content = response["content"];
  if (typeof output === "string" && output.length > 0) {
    texts.push({ text: output, path: ["response", "output"] });
  } else if (output !== undefined) {
    // Structured/object output or other non-string shape: never modified.
    missing = "nonStringOutput";
  } else if (Array.isArray(content)) {
    missing = "nonStringOutput";
    for (const [blockIndex, block] of (content as readonly unknown[]).entries()) {
      if (!isPlainObject(block)) {
        return { reason: "unsupported" };
      }
      if (MCP_NON_TEXT_BLOCK_TYPES.has(block["type"])) {
        continue;
      }
      const text = block["text"];
      if (block["type"] !== "text" || typeof text !== "string") {
        return { reason: "unsupported" };
      }
      if (!Object.keys(block).every((key) => MCP_TEXT_BLOCK_FIELDS.has(key))) {
        // An unknown field might refer to the exact text.
        skippedBlocks += 1;
        continue;
      }
      texts.push({
        text,
        path: ["response", "content", blockIndex, "text"],
        blockList: "content",
        blockIndex,
      });
    }
  }

  const parts = functionResponse["parts"];
  // Parts normally carry media only; without text there is nothing to judge.
  if (
    Array.isArray(parts) &&
    parts.some((part) => isPlainObject(part) && "text" in part)
  ) {
    for (const [blockIndex, part] of (parts as readonly unknown[]).entries()) {
      if (!isPlainObject(part)) {
        return { reason: "unsupported" };
      }
      const text = part["text"];
      if (typeof text === "string" && Object.keys(part).length === 1) {
        texts.push({
          text,
          path: ["parts", blockIndex, "text"],
          blockList: "parts",
          blockIndex,
        });
      } else if ("text" in part || !("inlineData" in part || "fileData" in part)) {
        return { reason: "unsupported" };
      }
    }
  }
  return texts.length === 0 && skippedBlocks === 0
    ? { reason: missing }
    : { texts, skippedBlocks };
}

async function analyzeAndTransform(
  rawBody: Buffer,
  contents: readonly unknown[],
  config: ResolvedToolResultConfig,
  signal: AbortSignal,
): Promise<AnalysisResult> {
  const ineligible = emptyIneligible();
  const outcomes: FunctionResponseOutcomeRecord[] = [];
  let examined = 0;
  const edits: JsonStringEdit[] = [];
  let bytesSaved = 0;
  // Gemini has no request option that drops earlier contents.
  const repeats = new RepeatTracker(config, true);

  const optimizeText = async (
    candidate: CandidateText,
    call: ToolCallIdentity,
    contentIndex: number,
    partIndex: number,
  ): Promise<void> => {
    const { text, blockList, blockIndex } = candidate;
    if (utf8Bytes(text) < config.minInputBytes) {
      ineligible.belowMinInputBytes += 1;
      return;
    }
    const evaluation = await repeats.evaluate(text, call, signal);
    if (evaluation === undefined) {
      ineligible.unsupported += 1;
      return;
    }
    const position = {
      contentIndex,
      partIndex,
      ...(blockList === undefined ? {} : { blockList }),
      ...(blockIndex === undefined ? {} : { blockIndex }),
    };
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

    // Replace only this string. `functionResponse.name`, `functionResponse.id`,
    // every other field of `response`, and every unknown field keep their
    // original bytes.
    edits.push({
      path: [
        "contents",
        contentIndex,
        "parts",
        partIndex,
        "functionResponse",
        ...candidate.path,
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

      const call = { id: functionResponse["id"], name: functionResponse["name"] };
      if (isSkimroomOutput(call.name, allTexts(functionResponse, response))) {
        ineligible.alreadyOptimized += 1;
        continue;
      }
      const search = findCandidates(functionResponse, response);
      if ("reason" in search) {
        ineligible[search.reason] += 1;
        continue;
      }
      ineligible.unsupported += search.skippedBlocks;
      for (const candidate of search.texts) {
        if (isAborted(signal)) {
          break;
        }
        const source =
          search.texts.length > 1 && candidate.blockIndex !== undefined
            ? { ...call, block: candidate.blockIndex + 1 }
            : call;
        await optimizeText(candidate, source, contentIndex, partIndex);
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
        parsed = parseRequestBody(body);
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
        result = await analyzeAndTransform(body, contents, config, request.signal);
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
