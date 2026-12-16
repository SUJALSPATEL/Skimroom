import {
  ContentStoreError,
  InvalidContentReferenceError,
  parseContentReference,
  type ContentReference,
  type ContentStore,
  type StoredContent,
} from "./content-store.js";

/** Result of retrieving original content. */
export interface RetrievedOriginal {
  readonly reference: ContentReference;
  readonly content: string;
  /** UTF-8 byte length of the retrieved content. */
  readonly bytes: number;
  /** SHA-256 hex digest the store verified the content against. */
  readonly digest: string;
}

/**
 * Raised when original content cannot be retrieved.
 *
 * Carries a stable `code` so callers can distinguish a bad reference from
 * missing, expired, or corrupt content without parsing messages.
 */
export class OriginalRetrievalError extends Error {
  override readonly name = "OriginalRetrievalError";

  constructor(
    readonly code: OriginalRetrievalErrorCode,
    readonly reference: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

export type OriginalRetrievalErrorCode =
  "invalid-reference" | "not-found" | "expired" | "integrity" | "storage-failure";

/**
 * Retrieve the original content behind a reference.
 *
 * Wraps the store so callers never see store internals. A malformed reference,
 * a missing or expired entry, a failed integrity check, and an unexpected store
 * failure each map to a distinct `OriginalRetrievalError.code`.
 *
 * @param store Store that holds the content.
 * @param reference Reference from `OptimizationResult.originalReference` or
 * `retainedOriginals`, or a raw string from outside the process.
 */
export async function retrieveOriginal(
  store: ContentStore,
  reference: ContentReference | string,
): Promise<RetrievedOriginal> {
  const parsed = parseContentReference(reference);
  if (parsed === undefined) {
    throw new OriginalRetrievalError(
      "invalid-reference",
      reference,
      `Not a valid content reference: ${reference}`,
    );
  }

  let stored: StoredContent;
  try {
    stored = await store.get(parsed);
  } catch (error) {
    if (error instanceof InvalidContentReferenceError) {
      throw new OriginalRetrievalError("invalid-reference", reference, error.message, {
        cause: error,
      });
    }
    if (error instanceof ContentStoreError) {
      // not-found, expired, and integrity pass through; anything else (such as
      // a limit error surfaced by an unusual adapter) is a storage failure.
      const code: OriginalRetrievalErrorCode =
        error.code === "invalid-reference" ||
        error.code === "not-found" ||
        error.code === "expired" ||
        error.code === "integrity"
          ? error.code
          : "storage-failure";
      throw new OriginalRetrievalError(code, reference, error.message, {
        cause: error,
      });
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new OriginalRetrievalError(
      "storage-failure",
      reference,
      `Content store failed while retrieving ${reference}: ${message}`,
      { cause: error },
    );
  }

  return {
    reference: stored.reference,
    content: stored.content,
    bytes: stored.bytes,
    digest: stored.digest,
  };
}

/** Whether a reference is currently retrievable. False for malformed refs. */
export async function hasOriginal(
  store: ContentStore,
  reference: ContentReference | string,
): Promise<boolean> {
  const parsed = parseContentReference(reference);
  if (parsed === undefined) {
    return false;
  }
  try {
    return await store.has(parsed);
  } catch {
    return false;
  }
}
