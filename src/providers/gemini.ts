/**
 * Gemini API adapter.
 *
 * Supports the generation endpoints the Gemini CLI actually sends traffic to:
 * - `POST /{version}/models/{model}:generateContent`
 * - `POST /{version}/models/{model}:streamGenerateContent`
 *
 * `{version}` (for example `v1beta`) and `{model}` are parsed from the
 * request path itself, never hardcoded, since the CLI's configured model and
 * API version both vary. Streaming requests additionally carry `?alt=sse` in
 * the query string; the query string is forwarded unchanged and is never
 * required to equal a fixed value.
 *
 * The request body is forwarded byte-for-byte: `contents`, `tools`,
 * `toolConfig`, `systemInstruction`, `generationConfig`, `safetySettings`,
 * and every other field are untouched. No Gemini <-> Anthropic/OpenAI
 * translation happens here, and SSE response streaming is forwarded
 * transparently by the proxy transport with no buffering or rewriting.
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

export const GEMINI_PROVIDER_ID = "gemini";
export const GEMINI_DISPLAY_NAME = "Gemini";
export const GEMINI_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com";

export const GEMINI_GENERATE_CONTENT_ROUTE: ProviderRoute = {
  id: "generateContent",
  kind: "generate-content",
  method: "POST",
  path: "/{version}/models/{model}:generateContent",
};

export const GEMINI_STREAM_GENERATE_CONTENT_ROUTE: ProviderRoute = {
  id: "streamGenerateContent",
  kind: "generate-content",
  method: "POST",
  path: "/{version}/models/{model}:streamGenerateContent",
};

const ROUTES: readonly ProviderRoute[] = [
  GEMINI_GENERATE_CONTENT_ROUTE,
  GEMINI_STREAM_GENERATE_CONTENT_ROUTE,
];

/** Matches `/{version}/models/{model}:{action}`, for example `/v1beta/models/gemini-2.0-flash:generateContent`. */
const PATH_PATTERN =
  /^\/([^/]+)\/models\/([^/:]+):(generateContent|streamGenerateContent)$/;

/** Parsed `{version}`/`{model}` segments from a matched Gemini request path. */
export interface GeminiPathInfo {
  readonly version: string;
  readonly model: string;
  readonly action: "generateContent" | "streamGenerateContent";
}

/** Parses the API version and model id out of a Gemini request path, or `undefined` if unmatched. */
export function parseGeminiPath(pathname: string): GeminiPathInfo | undefined {
  const match = PATH_PATTERN.exec(pathname);
  if (match === null) {
    return undefined;
  }
  const [, version, model, action] = match;
  if (version === undefined || model === undefined || action === undefined) {
    return undefined;
  }
  if (action !== "generateContent" && action !== "streamGenerateContent") {
    return undefined;
  }
  return { version, model, action };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function createErrorResponse(parameters: ProviderErrorParameters): ProviderErrorResponse {
  const body = JSON.stringify({
    error: {
      code: parameters.statusCode,
      message: parameters.message,
      status: parameters.errorType,
    },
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

function extractMetadata(
  value: Record<string, unknown>,
  model: string,
  streaming: boolean,
): ProviderRequestMetadata {
  const contents = value["contents"];
  let messageCount = 0;
  if (Array.isArray(contents)) {
    messageCount = contents.length;
  } else if (isPlainObject(contents) || typeof contents === "string") {
    messageCount = 1;
  }

  const hasSystem =
    value["systemInstruction"] !== undefined && value["systemInstruction"] !== null;

  const tools = value["tools"];
  let toolCount = 0;
  if (Array.isArray(tools)) {
    for (const tool of tools) {
      if (isPlainObject(tool) && Array.isArray(tool["functionDeclarations"])) {
        toolCount += tool["functionDeclarations"].length;
      }
    }
  }

  return { model, streaming, messageCount, hasSystem, toolCount };
}

function validateRequest(request: ProviderRequest): ProviderRequestValidation {
  const { route, pathname, headers, body, requestId } = request;

  const pathInfo = parseGeminiPath(pathname);
  if (pathInfo === undefined) {
    return error(404, "NOT_FOUND", "Unsupported Gemini endpoint", requestId);
  }

  if (!isJsonContentType(headers)) {
    return error(
      400,
      "INVALID_ARGUMENT",
      "Content-Type must be application/json",
      requestId,
    );
  }

  // The Gemini CLI (API-key auth mode) authenticates with `x-goog-api-key`;
  // some clients instead use the `?key=` query parameter. Both are forwarded
  // verbatim upstream; neither is ever logged.
  const hasQueryKey = /(?:^|[?&])key=[^&]/.test(request.search);
  if (!hasHeader(headers, "x-goog-api-key") && !hasQueryKey) {
    return error(
      401,
      "UNAUTHENTICATED",
      "Missing Gemini authentication (x-goog-api-key header or key query parameter)",
      requestId,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8")) as unknown;
  } catch {
    return error(400, "INVALID_ARGUMENT", "Request body is not valid JSON", requestId);
  }

  if (!isPlainObject(parsed)) {
    return error(
      400,
      "INVALID_ARGUMENT",
      "Request body must be a JSON object",
      requestId,
    );
  }

  const streaming = pathInfo.action === "streamGenerateContent";
  const metadata = extractMetadata(parsed, pathInfo.model, streaming);

  const validated: ValidatedProviderRequest = {
    route,
    metadata,
    upstreamPath: `${pathname}${request.search}`,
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

/** Creates the Gemini API provider adapter. */
export function createGeminiAdapter(): ProviderAdapter {
  return {
    id: GEMINI_PROVIDER_ID,
    displayName: GEMINI_DISPLAY_NAME,
    defaultBaseUrl: GEMINI_DEFAULT_BASE_URL,
    routes: ROUTES,
    matchRoute(method: string, pathname: string): ProviderRoute | undefined {
      if (method.toUpperCase() !== "POST") {
        return undefined;
      }
      const pathInfo = parseGeminiPath(pathname);
      if (pathInfo === undefined) {
        return undefined;
      }
      return pathInfo.action === "generateContent"
        ? GEMINI_GENERATE_CONTENT_ROUTE
        : GEMINI_STREAM_GENERATE_CONTENT_ROUTE;
    },
    validateRequest,
    createErrorResponse,
    errorCategory,
  };
}

/** Shared stateless Gemini adapter instance. */
export const geminiAdapter: ProviderAdapter = createGeminiAdapter();
