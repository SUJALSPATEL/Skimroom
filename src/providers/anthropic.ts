/**
 * Anthropic Messages API adapter.
 *
 * Supports the two request-bearing Messages endpoints:
 * - `POST /v1/messages`
 * - `POST /v1/messages/count_tokens`
 *
 * The adapter validates only what the proxy needs to route safely and build
 * observability metadata. Everything else is forwarded byte-for-byte to the
 * provider, including model IDs, system instructions, tools, tool calls,
 * thinking blocks, multimodal content, beta headers, and credentials.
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

export const ANTHROPIC_PROVIDER_ID = "anthropic";
export const ANTHROPIC_DISPLAY_NAME = "Anthropic";
export const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com";

export const ANTHROPIC_MESSAGES_ROUTE: ProviderRoute = {
  id: "messages",
  kind: "messages",
  method: "POST",
  path: "/v1/messages",
};

export const ANTHROPIC_COUNT_TOKENS_ROUTE: ProviderRoute = {
  id: "count-tokens",
  kind: "token-count",
  method: "POST",
  path: "/v1/messages/count_tokens",
};

const ROUTES: readonly ProviderRoute[] = [
  ANTHROPIC_MESSAGES_ROUTE,
  ANTHROPIC_COUNT_TOKENS_ROUTE,
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function createErrorResponse(parameters: ProviderErrorParameters): ProviderErrorResponse {
  const body = JSON.stringify({
    type: "error",
    error: {
      type: parameters.errorType,
      message: parameters.message,
    },
    request_id: parameters.requestId,
  });
  return {
    statusCode: parameters.statusCode,
    headers: {
      "content-type": "application/json",
      "request-id": parameters.requestId,
      ...parameters.headers,
    },
    body,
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

function extractMetadata(value: Record<string, unknown>): {
  readonly model: string;
  readonly metadata: ProviderRequestMetadata;
} {
  const model = value["model"];
  if (typeof model !== "string" || model.trim().length === 0) {
    throw new TypeError("model: field required");
  }

  const messages = value["messages"];
  if (!Array.isArray(messages)) {
    throw new TypeError("messages: field required");
  }

  const stream = value["stream"];
  if (stream !== undefined && typeof stream !== "boolean") {
    throw new TypeError("stream: must be a boolean");
  }

  const system = value["system"];
  const hasSystem =
    (typeof system === "string" && system.length > 0) ||
    (Array.isArray(system) && system.length > 0);
  const tools = value["tools"];

  return {
    model,
    metadata: {
      model,
      streaming: stream === true,
      messageCount: messages.length,
      hasSystem,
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

  if (!hasHeader(headers, "x-api-key") && !hasHeader(headers, "authorization")) {
    return error(
      401,
      "authentication_error",
      "Missing Anthropic authentication header (x-api-key or Authorization)",
      requestId,
    );
  }

  if (!hasHeader(headers, "anthropic-version")) {
    return error(
      400,
      "invalid_request_error",
      "Missing required header: anthropic-version",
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
    case 529:
      return "overloaded";
    default:
      return "provider-error";
  }
}

/** Creates the Anthropic Messages API provider adapter. */
export function createAnthropicAdapter(): ProviderAdapter {
  return {
    id: ANTHROPIC_PROVIDER_ID,
    displayName: ANTHROPIC_DISPLAY_NAME,
    defaultBaseUrl: ANTHROPIC_DEFAULT_BASE_URL,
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

/** Shared stateless Anthropic adapter instance. */
export const anthropicAdapter: ProviderAdapter = createAnthropicAdapter();
