/**
 * OpenAI Responses API adapter.
 *
 * Supports the generation endpoint Codex actually sends traffic to:
 * - `POST /v1/responses`
 *
 * Retrieval (`GET /v1/responses/{id}`), model discovery, and other endpoints
 * are intentionally not declared because wrapped Codex traffic in this
 * integration does not use them; the proxy answers 404/405 for them rather
 * than guessing.
 *
 * The adapter validates only what the proxy needs to route safely and build
 * observability metadata. The request body is forwarded byte-for-byte:
 * model ids, input items, instructions, tool definitions, reasoning config,
 * structured-output settings, `previous_response_id`, metadata, multimodal
 * inputs, query strings, and every authorization header are untouched. No
 * Responses <-> Chat Completions or Anthropic translation happens here.
 */
import { getHeader, hasHeader, sanitizeUpstreamRequestHeaders } from "./headers.js";
import type {
  ProviderAdapter,
  ProviderErrorCategory,
  ProviderErrorParameters,
  ProviderErrorResponse,
  ProviderRequest,
  ProviderRequestMetadata,
  ProviderRequestValidation,
  ProviderRoute,
  ValidatedProviderRequest,
} from "./provider.js";

export const OPENAI_PROVIDER_ID = "openai";
export const OPENAI_DISPLAY_NAME = "OpenAI";
export const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com";

export const OPENAI_RESPONSES_ROUTE: ProviderRoute = {
  id: "responses",
  kind: "responses",
  method: "POST",
  path: "/v1/responses",
};

const ROUTES: readonly ProviderRoute[] = [OPENAI_RESPONSES_ROUTE];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function createErrorResponse(parameters: ProviderErrorParameters): ProviderErrorResponse {
  const body = JSON.stringify({
    error: {
      message: parameters.message,
      type: parameters.errorType,
      param: null,
      code: null,
    },
    request_id: parameters.requestId,
  });
  return {
    statusCode: parameters.statusCode,
    headers: {
      "content-type": "application/json",
      "x-request-id": parameters.requestId,
      ...parameters.headers,
    },
    body,
  };
}

function error(
  statusCode: number,
  errorType: string,
  message: string,
  requestId: string,
  headers?: Readonly<Record<string, string>>,
): { readonly ok: false; readonly response: ProviderErrorResponse } {
  return {
    ok: false,
    response: createErrorResponse({
      statusCode,
      errorType,
      message,
      requestId,
      ...(headers === undefined ? {} : { headers }),
    }),
  };
}

function isJsonContentType(headers: ProviderRequest["headers"]): boolean {
  const contentType = getHeader(headers, "content-type");
  if (contentType === undefined) {
    return false;
  }
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

interface InputSummary {
  readonly messageCount: number;
  readonly hasSystem: boolean;
}

function summarizeInput(input: unknown, instructions: unknown): InputSummary {
  let messageCount = 0;
  let hasSystem = typeof instructions === "string" && instructions.trim().length > 0;
  if (typeof input === "string") {
    messageCount = 1;
  } else if (Array.isArray(input)) {
    messageCount = input.length;
    for (const item of input) {
      if (!isPlainObject(item)) {
        continue;
      }
      const role = item["role"];
      const type = item["type"];
      if (
        role === "system" ||
        role === "developer" ||
        type === "system" ||
        type === "developer"
      ) {
        hasSystem = true;
      }
    }
  }
  return { messageCount, hasSystem };
}

function extractMetadata(value: Record<string, unknown>): {
  readonly model: string;
  readonly metadata: ProviderRequestMetadata;
} {
  const model = value["model"];
  if (typeof model !== "string" || model.trim().length === 0) {
    throw new TypeError("model: field required");
  }

  const input = value["input"];
  if (input !== undefined && typeof input !== "string" && !Array.isArray(input)) {
    throw new TypeError("input: must be a string or an array");
  }

  const stream = value["stream"];
  if (stream !== undefined && typeof stream !== "boolean") {
    throw new TypeError("stream: must be a boolean");
  }

  const tools = value["tools"];
  const summary = summarizeInput(input, value["instructions"]);

  return {
    model,
    metadata: {
      model,
      streaming: stream === true,
      messageCount: summary.messageCount,
      hasSystem: summary.hasSystem,
      toolCount: Array.isArray(tools) ? tools.length : 0,
    },
  };
}

function validateRequest(request: ProviderRequest): ProviderRequestValidation {
  const { route, headers, body, requestId } = request;

  if (!isJsonContentType(headers)) {
    return error(
      400,
      "invalid_request_error",
      "Content-Type must be application/json",
      requestId,
    );
  }

  // Codex authenticates with `Authorization: Bearer ...`; Azure-style
  // deployments use `api-key`. Both are forwarded verbatim upstream.
  if (!hasHeader(headers, "authorization") && !hasHeader(headers, "api-key")) {
    return error(
      401,
      "authentication_error",
      "Missing OpenAI authentication header (Authorization or api-key)",
      requestId,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8")) as unknown;
  } catch {
    return error(
      400,
      "invalid_request_error",
      "Request body is not valid JSON",
      requestId,
    );
  }

  if (!isPlainObject(parsed)) {
    return error(
      400,
      "invalid_request_error",
      "Request body must be a JSON object",
      requestId,
    );
  }

  let extracted: ReturnType<typeof extractMetadata>;
  try {
    extracted = extractMetadata(parsed);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "Invalid request body";
    return error(400, "invalid_request_error", message, requestId);
  }

  const validated: ValidatedProviderRequest = {
    route,
    metadata: extracted.metadata,
    upstreamPath: `${route.path}${request.search}`,
    headers: sanitizeUpstreamRequestHeaders(headers),
    body,
  };
  return { ok: true, request: validated };
}

function errorCategory(statusCode: number): ProviderErrorCategory {
  switch (statusCode) {
    case 400:
      return "invalid-request";
    case 401:
      return "authentication";
    case 403:
      return "permission";
    case 404:
      return "not-found";
    case 413:
      return "request-too-large";
    case 429:
      return "rate-limit";
    default:
      return "provider-error";
  }
}

/** Creates the OpenAI Responses API provider adapter. */
export function createOpenAiAdapter(): ProviderAdapter {
  return {
    id: OPENAI_PROVIDER_ID,
    displayName: OPENAI_DISPLAY_NAME,
    defaultBaseUrl: OPENAI_DEFAULT_BASE_URL,
    routes: ROUTES,
    matchRoute(method: string, pathname: string): ProviderRoute | undefined {
      return ROUTES.find(
        (route) => route.method === method.toUpperCase() && route.path === pathname,
      );
    },
    validateRequest,
    createErrorResponse,
    errorCategory,
  };
}

/** Shared stateless OpenAI Responses adapter instance. */
export const openAiAdapter: ProviderAdapter = createOpenAiAdapter();
