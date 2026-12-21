/**
 * Provider adapter contract.
 *
 * The proxy transport knows nothing about Anthropic, OpenAI, or Google. Each
 * provider is a module implementing this interface: it declares the routes it
 * supports, validates provider-specific requests, builds upstream headers, and
 * shapes provider-compatible errors. Adding another provider must not require
 * changes to the proxy server.
 */
import type { HeaderMap, OutgoingHeaders } from "./headers.js";

/** Stable identifier for a supported provider endpoint. */
export type ProviderRouteKind =
  | "messages"
  | "token-count"
  | "responses"
  | "generate-content";

/** A provider endpoint the adapter is willing to forward. */
export interface ProviderRoute {
  /** Stable identifier for the route within the provider. */
  readonly id: string;
  readonly kind: ProviderRouteKind;
  readonly method: "POST";
  /** Exact client-facing path, for example `/v1/messages`. */
  readonly path: string;
}

/**
 * Safe, content-free request metadata extracted by the adapter for
 * observability and future optimization planning. It never contains prompt
 * text, tool definitions, or credentials.
 */
export interface ProviderRequestMetadata {
  readonly model?: string;
  readonly streaming: boolean;
  readonly messageCount: number;
  readonly hasSystem: boolean;
  readonly toolCount: number;
}

/** Input passed to an adapter for validation and header construction. */
export interface ProviderRequest {
  readonly route: ProviderRoute;
  readonly method: string;
  readonly pathname: string;
  /** Raw query string including the leading `?`, or an empty string. */
  readonly search: string;
  readonly headers: HeaderMap;
  /** Exact request body bytes as received from the client. */
  readonly body: Buffer;
  /** Proxy-generated request id used for local diagnostics and errors. */
  readonly requestId: string;
}

/** A provider-compatible error response produced by the proxy or upstream. */
export interface ProviderErrorResponse {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** A request that passed provider-specific validation. */
export interface ValidatedProviderRequest {
  readonly route: ProviderRoute;
  /** Safe metadata for observability; never includes request content. */
  readonly metadata: ProviderRequestMetadata;
  /** Path to request from the trusted upstream base URL (includes query). */
  readonly upstreamPath: string;
  /** Sanitized end-to-end headers to send upstream. */
  readonly headers: OutgoingHeaders;
  /** Original request body bytes, never modified. */
  readonly body: Buffer;
}

export type ProviderRequestValidation =
  | { readonly ok: true; readonly request: ValidatedProviderRequest }
  | { readonly ok: false; readonly response: ProviderErrorResponse };

/** Error category subset produced by provider adapters. */
export type ProviderErrorCategory =
  | "invalid-request"
  | "authentication"
  | "permission"
  | "not-found"
  | "request-too-large"
  | "rate-limit"
  | "overloaded"
  | "provider-error";

/** Parameters for building a provider-compatible local error response. */
export interface ProviderErrorParameters {
  readonly statusCode: number;
  /** Provider error type, for example `invalid_request_error`. */
  readonly errorType: string;
  readonly message: string;
  readonly requestId: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** A provider integration consumed by the local proxy. */
export interface ProviderAdapter {
  /** Stable identifier, for example `anthropic`. */
  readonly id: string;
  /** Human-readable provider name for diagnostics. */
  readonly displayName: string;
  /** Trusted default upstream origin for this provider. */
  readonly defaultBaseUrl: string;
  /** Every route the adapter supports. */
  readonly routes: readonly ProviderRoute[];
  /**
   * Matches a method and pathname to a supported route. Returns `undefined`
   * for unsupported routes and methods; the proxy never guesses.
   */
  matchRoute(method: string, pathname: string): ProviderRoute | undefined;
  /**
   * Validates a request and prepares the exact headers and body to forward.
   * Validation failures return a provider-compatible error response.
   */
  validateRequest(request: ProviderRequest): ProviderRequestValidation;
  /** Builds a provider-compatible error response for local proxy errors. */
  createErrorResponse(parameters: ProviderErrorParameters): ProviderErrorResponse;
  /** Maps an upstream HTTP error status to an observability category. */
  errorCategory(statusCode: number): ProviderErrorCategory;
}
