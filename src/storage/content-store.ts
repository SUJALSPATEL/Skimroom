/**
 * Storage contracts for reversible optimization.
 *
 * The engine never depends on a concrete store. Strategies that discard
 * information retain the original here and embed an opaque reference in their
 * output; callers can later retrieve the original through that reference.
 */

declare const contentReferenceBrand: unique symbol;

/**
 * Opaque, stable reference to retained content.
 *
 * Callers treat this as a token: pass it back to `retrieveOriginal` and do not
 * parse or construct it. Use `parseContentReference` when you must validate a
 * reference that came from outside the process.
 */
export type ContentReference = string & {
  readonly [contentReferenceBrand]: "ContentReference";
};

/** Text form prefix for references, e.g. `skimroom://v1/<sha256>`. */
export const CONTENT_REFERENCE_PREFIX = "skimroom://v1/";

/** Matches a well-formed reference and captures the content digest. */
const CONTENT_REFERENCE_PATTERN = /^skimroom:\/\/v1\/([a-f0-9]{64})$/;

/**
 * Validates and converts a string into a `ContentReference`.
 *
 * @returns The branded reference, or `undefined` if the string is not a
 * well-formed Skimroom reference.
 */
export function parseContentReference(value: string): ContentReference | undefined {
  return CONTENT_REFERENCE_PATTERN.test(value) ? (value as ContentReference) : undefined;
}

/** Builds a reference from a SHA-256 hex digest. Internal to stores. */
export function contentReferenceFromDigest(digest: string): ContentReference {
  if (!/^[a-f0-9]{64}$/.test(digest)) {
    throw new Error(`Invalid content digest: ${digest}`);
  }
  return `${CONTENT_REFERENCE_PREFIX}${digest}` as ContentReference;
}

/** Options accepted when retaining content. */
export interface RetainOptions {
  /**
   * Time-to-live in milliseconds for this entry. Overrides the store default.
   * `0`, a negative value, or `Infinity` means the entry does not expire on its
   * own. Anything that is not a number is rejected.
   */
  readonly ttlMs?: number;
  /** Free-form label for diagnostics; stores may ignore it. */
  readonly label?: string;
}

/** Content returned from a store, with integrity metadata. */
export interface StoredContent {
  readonly reference: ContentReference;
  readonly content: string;
  /** UTF-8 byte length of the stored content. */
  readonly bytes: number;
  /** SHA-256 hex digest of the stored content. */
  readonly digest: string;
  /** Epoch milliseconds when the entry was stored. */
  readonly storedAt: number;
  /** Epoch milliseconds when the entry expires, if it does. */
  readonly expiresAt?: number;
}

/** Result of retaining content. */
export interface RetainedContent {
  readonly reference: ContentReference;
  /** UTF-8 byte length of the retained content. */
  readonly bytes: number;
  readonly digest: string;
  /**
   * True when identical content was already stored and retrievable, so nothing
   * was written. False also when a missing or corrupt copy was replaced.
   */
  readonly deduplicated: boolean;
}

/** A value a store may return directly or through a promise. */
export type MaybePromise<T> = T | Promise<T>;

/** Read-only aggregate statistics for a content store. */
export interface ContentStoreStatistics {
  /** Number of live entries currently retained. */
  readonly entries: number;
  /** Total UTF-8 bytes across live entries. */
  readonly bytes: number;
}

/**
 * Metadata-only summary of one retained entry. Never includes the content
 * itself; intended for operational inspection (for example the dashboard's
 * storage explorer), not for reconstructing original text.
 */
export interface ContentReferenceSummary {
  readonly reference: ContentReference;
  /** UTF-8 byte length of the retained content. */
  readonly bytes: number;
  /** Epoch milliseconds when the entry was stored. */
  readonly storedAt: number;
  /** Epoch milliseconds when the entry was last accessed, if tracked. */
  readonly lastAccessedAt?: number;
  /** Epoch milliseconds when the entry expires, if it does. */
  readonly expiresAt?: number;
}

/** A single page of {@link ContentReferenceSummary} results. */
export interface ContentReferencePage {
  readonly entries: readonly ContentReferenceSummary[];
  /** True when more entries exist past this page. */
  readonly hasMore: boolean;
}

/** Options for listing reference summaries. */
export interface ListReferencesOptions {
  /** Maximum entries to return. Implementations must enforce a hard cap. */
  readonly limit?: number;
  /** Skips this many entries (ordered newest-stored-first) before collecting. */
  readonly offset?: number;
}

/**
 * Storage abstraction for original content.
 *
 * Implementations must:
 * - derive references from content (content-addressed) so identical content
 *   always maps to the same reference;
 * - verify integrity on read and throw `ContentIntegrityError` when the stored
 *   bytes no longer match the reference;
 * - throw `ContentNotFoundError` for missing or expired references;
 * - never return content for a reference it did not issue in a valid form.
 *
 * Methods may return values directly or as promises. The engine awaits them,
 * so synchronous in-memory stores stay cheap while future filesystem or SQLite
 * adapters can be asynchronous.
 */
export interface ContentStore {
  /** Retain content and return a reference to it. */
  put(content: string, options?: RetainOptions): MaybePromise<RetainedContent>;
  /** Retrieve retained content, or throw a storage error. */
  get(reference: ContentReference): MaybePromise<StoredContent>;
  /** Whether a reference is currently retrievable. */
  has(reference: ContentReference): MaybePromise<boolean>;
  /** Remove an entry. Returns true when an entry was removed. */
  delete(reference: ContentReference): MaybePromise<boolean>;
  /** Release all entries and resources. */
  clear(): MaybePromise<void>;
  /**
   * Return read-only aggregate statistics for live entries.
   *
   * Optional so existing custom stores remain compatible. Stores that can
   * report their live entry count and total bytes consistently should
   * implement it.
   */
  statistics?(): MaybePromise<ContentStoreStatistics>;
  /**
   * Returns a bounded, content-free page of entry metadata, newest-stored
   * first. Optional for the same reason as `statistics`; stores that cannot
   * list entries cheaply may omit it.
   */
  listReferences?(options?: ListReferencesOptions): MaybePromise<ContentReferencePage>;
}

/** Base class for storage failures, carrying a stable code. */
export class ContentStoreError extends Error {
  override readonly name: string = "ContentStoreError";
  readonly code: ContentStoreErrorCode;

  constructor(code: ContentStoreErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type ContentStoreErrorCode =
  | "invalid-reference"
  | "invalid-encoding"
  | "not-found"
  | "expired"
  | "integrity"
  | "limit-exceeded"
  | "invalid-configuration"
  | "storage-failure";

/** No valid entry exists for the reference. */
export class ContentNotFoundError extends ContentStoreError {
  override readonly name = "ContentNotFoundError";

  constructor(readonly reference: string) {
    super("not-found", `No retained content for reference ${reference}`);
  }
}

/** An entry existed but has passed its expiry time. */
export class ContentExpiredError extends ContentStoreError {
  override readonly name = "ContentExpiredError";

  constructor(readonly reference: string) {
    super("expired", `Retained content for ${reference} has expired`);
  }
}

/** Stored bytes no longer match their reference digest. */
export class ContentIntegrityError extends ContentStoreError {
  override readonly name = "ContentIntegrityError";

  constructor(readonly reference: string) {
    super("integrity", `Stored content for ${reference} failed integrity verification`);
  }
}

/** A reference string was not a well-formed Skimroom reference. */
export class InvalidContentReferenceError extends ContentStoreError {
  override readonly name = "InvalidContentReferenceError";

  constructor(readonly reference: string) {
    super("invalid-reference", `Not a valid content reference: ${reference}`);
  }
}

/**
 * Content was too large to retain under the store's configured limits.
 *
 * `limit` is the most specific limit that rejected the content: either the
 * per-entry limit or the aggregate byte capacity.
 */
export class ContentLimitError extends ContentStoreError {
  override readonly name: string = "ContentLimitError";

  constructor(
    readonly bytes: number,
    readonly limit: number,
  ) {
    super(
      "limit-exceeded",
      `Content of ${String(bytes)} bytes exceeds the store limit of ${String(limit)} bytes`,
    );
  }
}

/** Store configuration is invalid or internally inconsistent. */
export class ContentStoreConfigurationError extends ContentStoreError {
  override readonly name = "ContentStoreConfigurationError";

  constructor(message: string) {
    super("invalid-configuration", message);
  }
}

/**
 * Content was not well-formed Unicode (it contains a lone surrogate).
 *
 * UTF-8 encoding replaces lone surrogates with U+FFFD, so accepting such
 * strings would let distinct values collapse onto the same content reference.
 */
export class ContentEncodingError extends ContentStoreError {
  override readonly name = "ContentEncodingError";

  constructor() {
    super(
      "invalid-encoding",
      "Content is not well-formed Unicode (lone surrogate) and cannot be content-addressed",
    );
  }
}

/**
 * A storage backend operation failed (I/O error, lock timeout, or unsafe
 * filesystem state). The original error is available as `cause`.
 */
export class ContentStorageError extends ContentStoreError {
  override readonly name: string = "ContentStorageError";

  constructor(message: string, cause?: unknown) {
    super("storage-failure", message);
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

/**
 * The original is still on disk, but damage to the store's index lost the record
 * of when it expires, so serving it could reveal expired content. Storing the
 * same content again makes it retrievable; deleting the reference removes it.
 */
export class ContentExpiryUnknownError extends ContentStorageError {
  override readonly name = "ContentExpiryUnknownError";

  constructor(readonly reference: string) {
    super(
      `Retained content for ${reference} is on disk, but index damage lost its expiry; store it again to make it retrievable`,
    );
  }
}
