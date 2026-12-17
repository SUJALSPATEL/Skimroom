import { createHash } from "node:crypto";

import {
  ContentEncodingError,
  ContentExpiredError,
  ContentIntegrityError,
  ContentLimitError,
  ContentNotFoundError,
  ContentStoreConfigurationError,
  contentReferenceFromDigest,
  type ContentReference,
  type ContentStore,
  type RetainOptions,
  type RetainedContent,
  type StoredContent,
} from "./content-store.js";

/** Configuration for {@link InMemoryContentStore}. */
export interface InMemoryContentStoreOptions {
  /**
   * Maximum number of entries to retain. When exceeded, the least-recently
   * used entry is evicted. Defaults to 1,000.
   */
  readonly maxEntries?: number;
  /**
   * Maximum total UTF-8 bytes retained across all entries. When exceeded,
   * least-recently used entries are evicted until the total fits. `0` disables
   * the byte cap. Defaults to 64 MiB.
   */
  readonly maxBytes?: number;
  /**
   * Maximum UTF-8 bytes for a single retained value. Larger values are
   * rejected with {@link ContentLimitError} rather than silently truncated.
   * Must not exceed `maxBytes` when the aggregate cap is enabled. Defaults to
   * 16 MiB.
   */
  readonly maxEntryBytes?: number;
  /**
   * Default entry time-to-live in milliseconds. `0` means entries do not
   * expire on their own. Defaults to `0`.
   */
  readonly defaultTtlMs?: number;
  /** Clock used for timestamps and expiry. Defaults to `Date.now`. */
  readonly now?: () => number;
}

interface Entry {
  readonly content: string;
  readonly digest: string;
  readonly bytes: number;
  readonly storedAt: number;
  readonly expiresAt: number | undefined;
}

const DEFAULT_MAX_ENTRIES = 1_000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_BYTES = 16 * 1024 * 1024;

interface CapacityOptions {
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly maxEntryBytes: number;
  readonly maxEntryBytesExplicit: boolean;
  readonly defaultTtlMs: number;
}

function isNonNegativeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validateOptions(options: CapacityOptions): void {
  if (!isNonNegativeInteger(options.maxEntries) || options.maxEntries === 0) {
    throw new ContentStoreConfigurationError("maxEntries must be a positive integer");
  }
  if (!isNonNegativeInteger(options.maxBytes)) {
    throw new ContentStoreConfigurationError(
      "maxBytes must be a non-negative integer (0 disables the byte cap)",
    );
  }
  if (!isNonNegativeInteger(options.maxEntryBytes) || options.maxEntryBytes === 0) {
    throw new ContentStoreConfigurationError("maxEntryBytes must be a positive integer");
  }
  if (!Number.isFinite(options.defaultTtlMs) || options.defaultTtlMs < 0) {
    throw new ContentStoreConfigurationError(
      "defaultTtlMs must be a finite non-negative number",
    );
  }
  if (
    options.maxBytes !== 0 &&
    options.maxEntryBytesExplicit &&
    options.maxEntryBytes > options.maxBytes
  ) {
    throw new ContentStoreConfigurationError(
      "maxEntryBytes must not exceed maxBytes; an entry larger than the aggregate limit could never be stored",
    );
  }
}

function digestOf(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * Whether every UTF-16 code unit forms valid Unicode.
 *
 * Buffer-based UTF-8 encoding replaces lone surrogates with U+FFFD, so two
 * distinct strings would otherwise hash to the same reference and bytes.
 */
function isWellFormed(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return false;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * In-memory, content-addressed store for original content.
 *
 * Identical content maps to the same reference and is stored once. Entries are
 * bounded by count and total bytes with least-recently-used eviction, and may
 * expire by TTL. Content is verified against its reference digest on read.
 *
 * This store is process-local and non-persistent: it is the in-memory
 * default. The {@link ContentStore} contract is what the engine depends on.
 */
export class InMemoryContentStore implements ContentStore {
  private readonly entries = new Map<ContentReference, Entry>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly maxEntryBytes: number;
  private readonly defaultTtlMs: number;
  private readonly now: () => number;
  private totalBytes = 0;

  constructor(options: InMemoryContentStoreOptions = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
    this.defaultTtlMs = options.defaultTtlMs ?? 0;
    this.now = options.now ?? Date.now;
    validateOptions({
      maxEntries: this.maxEntries,
      maxBytes: this.maxBytes,
      maxEntryBytes: this.maxEntryBytes,
      maxEntryBytesExplicit: options.maxEntryBytes !== undefined,
      defaultTtlMs: this.defaultTtlMs,
    });
  }

  put(content: string, options: RetainOptions = {}): RetainedContent {
    if (!isWellFormed(content)) {
      throw new ContentEncodingError();
    }
    const bytes = Buffer.byteLength(content, "utf8");
    const effectiveEntryLimit =
      this.maxBytes === 0
        ? this.maxEntryBytes
        : Math.min(this.maxEntryBytes, this.maxBytes);
    if (bytes > effectiveEntryLimit) {
      throw new ContentLimitError(bytes, effectiveEntryLimit);
    }

    const digest = digestOf(content);
    const reference = contentReferenceFromDigest(digest);

    const existing = this.entries.get(reference);
    if (existing !== undefined && !this.isExpired(existing)) {
      // Refresh recency and, when requested, expiry.
      this.entries.delete(reference);
      const refreshed = this.withExpiry(existing, options.ttlMs);
      this.entries.set(reference, refreshed);
      return { reference, bytes: existing.bytes, digest, deduplicated: true };
    }
    if (existing !== undefined) {
      this.removeEntry(reference);
    }

    const storedAt = this.now();
    const entry: Entry = {
      content,
      digest,
      bytes,
      storedAt,
      expiresAt: this.expiryFor(storedAt, options.ttlMs),
    };

    this.entries.set(reference, entry);
    this.totalBytes += bytes;
    this.evictToFit(reference);

    return { reference, bytes, digest, deduplicated: false };
  }

  get(reference: ContentReference): StoredContent {
    const entry = this.lookup(reference);

    if (digestOf(entry.content) !== entry.digest) {
      // Treat corrupt state as unrecoverable: drop it so callers cannot read it.
      this.removeEntry(reference);
      throw new ContentIntegrityError(reference);
    }

    return {
      reference,
      content: entry.content,
      bytes: entry.bytes,
      digest: entry.digest,
      storedAt: entry.storedAt,
      ...(entry.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt }),
    };
  }

  has(reference: ContentReference): boolean {
    // Deliberately non-mutating: expired entries stay in place until they are
    // read, so get() can report expiry rather than a plain miss.
    const entry = this.entries.get(reference);
    return entry !== undefined && !this.isExpired(entry);
  }

  delete(reference: ContentReference): boolean {
    if (!this.entries.has(reference)) {
      return false;
    }
    this.removeEntry(reference);
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  /** Number of live entries. Exposed for tests and diagnostics. */
  get size(): number {
    this.pruneExpired();
    return this.entries.size;
  }

  /** Total bytes currently retained. Exposed for tests and diagnostics. */
  get bytes(): number {
    this.pruneExpired();
    return this.totalBytes;
  }

  private lookup(reference: ContentReference): Entry {
    const entry = this.entries.get(reference);
    if (entry === undefined) {
      throw new ContentNotFoundError(reference);
    }
    if (this.isExpired(entry)) {
      this.removeEntry(reference);
      throw new ContentExpiredError(reference);
    }
    // Refresh recency: Map preserves insertion order, so re-inserting moves the
    // entry to the most-recently-used position.
    this.entries.delete(reference);
    this.entries.set(reference, entry);
    return entry;
  }

  private isExpired(entry: Entry): boolean {
    return entry.expiresAt !== undefined && this.now() >= entry.expiresAt;
  }

  private expiryFor(storedAt: number, ttlMs: number | undefined): number | undefined {
    const ttl = ttlMs ?? this.defaultTtlMs;
    return ttl > 0 ? storedAt + ttl : undefined;
  }

  private withExpiry(entry: Entry, ttlMs: number | undefined): Entry {
    if (ttlMs === undefined) {
      return entry;
    }
    return {
      content: entry.content,
      digest: entry.digest,
      bytes: entry.bytes,
      storedAt: entry.storedAt,
      expiresAt: this.expiryFor(this.now(), ttlMs),
    };
  }

  private pruneExpired(): void {
    for (const [reference, entry] of this.entries) {
      if (this.isExpired(entry)) {
        this.removeEntry(reference);
      }
    }
  }

  private evictToFit(protectedReference: ContentReference): void {
    this.pruneExpired();

    // Always evict from the least-recently-used end. Map iteration is
    // insertion order, and reads re-insert entries at the end.
    for (const reference of this.entries.keys()) {
      if (this.withinLimits()) {
        return;
      }
      if (reference === protectedReference) {
        continue;
      }
      this.removeEntry(reference);
    }

    if (!this.withinLimits()) {
      // Defensive: validateOptions and the capacity check in put() make this
      // unreachable, but never leave accounting above the configured limits.
      const overflow = this.totalBytes;
      const limit = this.maxBytes;
      this.removeEntry(protectedReference);
      throw new ContentLimitError(overflow, limit);
    }
  }

  private withinLimits(): boolean {
    const withinCount = this.entries.size <= this.maxEntries;
    const withinBytes = this.maxBytes === 0 || this.totalBytes <= this.maxBytes;
    return withinCount && withinBytes;
  }

  private removeEntry(reference: ContentReference): void {
    const entry = this.entries.get(reference);
    if (entry === undefined) {
      return;
    }
    this.entries.delete(reference);
    this.totalBytes -= entry.bytes;
  }
}
