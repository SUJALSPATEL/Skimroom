/**
 * Provider-independent HTTP header helpers.
 *
 * Header maps are kept transport-neutral: keys may arrive in any case and
 * values are strings or string arrays, matching Node's incoming headers.
 */

export type HeaderValue = string | readonly string[];
export type HeaderMap = Readonly<Record<string, HeaderValue | undefined>>;
export type OutgoingHeaders = Record<string, string | string[]>;

/** RFC 9110 hop-by-hop headers that must not be forwarded by a proxy. */
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/**
 * Headers that describe the client-facing connection or proxy chain. A local
 * proxy must never let these influence where the upstream request goes.
 */
const UNTRUSTED_FORWARDING_HEADERS = new Set([
  "host",
  "forwarded",
  "via",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-forwarded-prefix",
  "x-original-host",
  "x-host",
  "x-rewrite-url",
  "x-real-ip",
  "true-client-ip",
]);

/** Lowercases header names and drops undefined entries. */
export function normalizeHeaders(headers: HeaderMap): OutgoingHeaders {
  const normalized: OutgoingHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) {
      normalized[name.toLowerCase()] = typeof value === "string" ? value : [...value];
    }
  }
  return normalized;
}

/** Reads a single header value case-insensitively. */
export function getHeader(headers: HeaderMap, name: string): string | undefined {
  const normalized = normalizeHeaders(headers);
  const value = normalized[name.toLowerCase()];
  if (value === undefined) {
    return undefined;
  }
  return Array.isArray(value) ? value.join(", ") : value;
}

/** True when the header is present with a non-empty value. */
export function hasHeader(headers: HeaderMap, name: string): boolean {
  const value = getHeader(headers, name);
  return value !== undefined && value.trim().length > 0;
}

/** Header names listed in `Connection` are hop-by-hop as well. */
function connectionListedHeaders(headers: OutgoingHeaders): Set<string> {
  const listed = new Set<string>();
  const connection = headers["connection"];
  const value = Array.isArray(connection) ? connection.join(",") : connection;
  if (value === undefined) {
    return listed;
  }
  for (const token of value.split(",")) {
    const name = token.trim().toLowerCase();
    if (name.length > 0) {
      listed.add(name);
    }
  }
  return listed;
}

function stripHeaders(
  incoming: HeaderMap,
  additionalStripped: ReadonlySet<string>,
): OutgoingHeaders {
  const normalized = normalizeHeaders(incoming);
  const connectionListed = connectionListedHeaders(normalized);
  const result: OutgoingHeaders = {};
  for (const [name, value] of Object.entries(normalized)) {
    if (
      HOP_BY_HOP_HEADERS.has(name) ||
      additionalStripped.has(name) ||
      connectionListed.has(name)
    ) {
      continue;
    }
    result[name] = value;
  }
  return result;
}

/**
 * Builds the headers forwarded to the trusted upstream provider.
 *
 * Provider credentials and protocol headers are preserved verbatim. Hop-by-hop
 * headers, client-controlled destination headers, `Content-Length` and
 * `Expect` are removed; the transport recomputes `Content-Length` from the
 * exact forwarded body bytes.
 */
export function sanitizeUpstreamRequestHeaders(incoming: HeaderMap): OutgoingHeaders {
  const stripped = new Set([...UNTRUSTED_FORWARDING_HEADERS, "content-length", "expect"]);
  return stripHeaders(incoming, stripped);
}

/**
 * Builds the headers forwarded back to the local client.
 *
 * End-to-end provider headers (request ids, rate limits, content type,
 * encoding, retry hints) are preserved; hop-by-hop headers are removed and
 * Node recomputes framing for the downstream connection.
 */
export function sanitizeDownstreamResponseHeaders(incoming: HeaderMap): OutgoingHeaders {
  return stripHeaders(incoming, new Set());
}
