/**
 * Byte-bounded, UTF-8-safe pagination for retrieved original content.
 *
 * Offsets are UTF-8 byte offsets into the exact stored string, so concatenating
 * chunks at the offsets returned here reconstructs the original without
 * splitting a character or skipping bytes.
 */

/** Smallest permitted response limit; a single UTF-8 code point is at most 4 bytes. */
export const MIN_RESPONSE_BYTES = 4;
/** Default chunk size for retrieve_original calls that omit maxBytes. */
export const DEFAULT_RESPONSE_BYTES = 16 * 1024;
/** Hard ceiling for any configured or requested chunk size. */
export const MAX_RESPONSE_BYTES = 64 * 1024;

/** Programmatic limits for the MCP retrieval tool. */
export interface McpRetrievalLimits {
  /**
   * Chunk size used when a call omits maxBytes. Defaults to 16 KiB, capped at
   * the configured maxResponseBytes.
   */
  readonly defaultResponseBytes?: number;
  /**
   * Largest maxBytes a caller may request. Must be between 4 bytes and
   * 64 KiB. Defaults to 64 KiB.
   */
  readonly maxResponseBytes?: number;
}

/** Validated retrieval limits. */
export interface ResolvedRetrievalLimits {
  readonly defaultResponseBytes: number;
  readonly maxResponseBytes: number;
}

/** Resolves and validates retrieval limits for server construction. */
export function resolveRetrievalLimits(
  options: McpRetrievalLimits = {},
): ResolvedRetrievalLimits {
  const maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  if (
    !Number.isSafeInteger(maxResponseBytes) ||
    maxResponseBytes < MIN_RESPONSE_BYTES ||
    maxResponseBytes > MAX_RESPONSE_BYTES
  ) {
    throw new RangeError(
      `maxResponseBytes must be an integer from ${String(MIN_RESPONSE_BYTES)} to ${String(MAX_RESPONSE_BYTES)}`,
    );
  }
  const defaultResponseBytes =
    options.defaultResponseBytes ?? Math.min(DEFAULT_RESPONSE_BYTES, maxResponseBytes);
  if (
    !Number.isSafeInteger(defaultResponseBytes) ||
    defaultResponseBytes < MIN_RESPONSE_BYTES ||
    defaultResponseBytes > maxResponseBytes
  ) {
    throw new RangeError(
      `defaultResponseBytes must be an integer from ${String(MIN_RESPONSE_BYTES)} to ${String(maxResponseBytes)}`,
    );
  }
  return { defaultResponseBytes, maxResponseBytes };
}

/** Stable error codes for invalid chunk requests. */
export type OriginalChunkErrorCode = "invalid-offset" | "invalid-limit";

/** Raised when a requested byte range cannot be served safely. */
export class OriginalChunkError extends Error {
  override readonly name = "OriginalChunkError";

  constructor(
    readonly code: OriginalChunkErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Parameters supplied by the retrieve_original tool call. */
export interface OriginalChunkRequest {
  readonly offsetBytes?: number | undefined;
  readonly maxBytes?: number | undefined;
}

/** One bounded, UTF-8-aligned chunk of original content. */
export interface OriginalChunk {
  /** Exact substring covering [offsetBytes, offsetBytes + returnedBytes). */
  readonly content: string;
  /** UTF-8 byte offset of this chunk within the original content. */
  readonly offsetBytes: number;
  /** UTF-8 byte length of `content`. */
  readonly returnedBytes: number;
  /** UTF-8 byte length of the full original content. */
  readonly totalBytes: number;
  /** True when more bytes remain after this chunk. */
  readonly hasMore: boolean;
  /** Byte offset of the next chunk when `hasMore` is true, otherwise null. */
  readonly nextOffsetBytes: number | null;
}

function isContinuationByte(value: number): boolean {
  return (value & 0xc0) === 0x80;
}

/**
 * Slices a bounded portion of original content without splitting UTF-8
 * characters. All offsets and sizes are bytes; the returned content is valid
 * Unicode and concatenating successive chunks reproduces the original exactly.
 */
export function readOriginalChunk(
  content: string,
  request: OriginalChunkRequest,
  limits: ResolvedRetrievalLimits,
): OriginalChunk {
  const buffer = Buffer.from(content, "utf8");
  const totalBytes = buffer.length;

  const maxBytes = request.maxBytes ?? limits.defaultResponseBytes;
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < MIN_RESPONSE_BYTES ||
    maxBytes > limits.maxResponseBytes
  ) {
    throw new OriginalChunkError(
      "invalid-limit",
      `maxBytes must be an integer from ${String(MIN_RESPONSE_BYTES)} to ${String(limits.maxResponseBytes)}`,
    );
  }

  const offsetBytes = request.offsetBytes ?? 0;
  if (!Number.isSafeInteger(offsetBytes) || offsetBytes < 0 || offsetBytes > totalBytes) {
    throw new OriginalChunkError(
      "invalid-offset",
      `offsetBytes must be an integer from 0 through ${String(totalBytes)}`,
    );
  }
  const offsetByte = buffer[offsetBytes];
  if (offsetByte !== undefined && isContinuationByte(offsetByte)) {
    throw new OriginalChunkError(
      "invalid-offset",
      "offsetBytes must fall on a UTF-8 character boundary",
    );
  }

  if (offsetBytes === totalBytes) {
    return {
      content: "",
      offsetBytes,
      returnedBytes: 0,
      totalBytes,
      hasMore: false,
      nextOffsetBytes: null,
    };
  }

  let end = Math.min(offsetBytes + maxBytes, totalBytes);
  // If the cut lands inside a multi-byte character, back up to that
  // character's start so the chunk ends on a UTF-8 boundary. Because maxBytes
  // is at least the longest code point, at least one character still fits.
  while (end < totalBytes) {
    const byte = buffer[end];
    if (byte === undefined || !isContinuationByte(byte)) {
      break;
    }
    end -= 1;
  }

  const chunk = buffer.subarray(offsetBytes, end).toString("utf8");
  const returnedBytes = end - offsetBytes;
  const hasMore = end < totalBytes;
  return {
    content: chunk,
    offsetBytes,
    returnedBytes,
    totalBytes,
    hasMore,
    nextOffsetBytes: hasMore ? end : null,
  };
}
