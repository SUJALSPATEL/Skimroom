import {
  effectiveEntryLimit,
  expiryAfter,
  validateCapacityOptions,
  validateTtl,
} from "./capacity.js";
import {
  ContentEncodingError,
  ContentExpiredError,
  ContentIntegrityError,
  ContentLimitError,
  ContentNotFoundError,
  contentReferenceFromDigest,
  type ContentReference,
  type ContentReferencePage,
  type ContentStore,
  type ContentStoreStatistics,
  type ListReferencesOptions,
  type RetainOptions,
  type RetainedContent,
  type StoredContent,
} from "./content-store.js";
import {
  isWellFormedUnicode,
  sha256Hex as digestOf,
  utf8ByteLength,
} from "./encoding.js";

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
    validateCapacityOptions({
      maxEntries: this.maxEntries,
      maxBytes: this.maxBytes,
      maxEntryBytes: this.maxEntryBytes,
      maxEntryBytesExplicit: options.maxEntryBytes !== undefined,
      defaultTtlMs: this.defaultTtlMs,
    });
  }

  put(content: string, options: RetainOptions = {}): RetainedContent {
    validateTtl(options.ttlMs);
    if (!isWellFormedUnicode(content)) {
      throw new ContentEncodingError();
    }
    const bytes = utf8ByteLength(content);
    const limit = effectiveEntryLimit(this.maxBytes, this.maxEntryBytes);
    if (bytes > limit) {
      throw new ContentLimitError(bytes, limit);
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

  /** Read-only live entry count and total UTF-8 bytes. Does not prune. */
  statistics(): ContentStoreStatistics {
    let entries = 0;
    let bytes = 0;
    for (const entry of this.entries.values()) {
      if (!this.isExpired(entry)) {
        entries += 1;
        bytes += entry.bytes;
      }
    }
    return { entries, bytes };
  }

  /** Bounded, content-free page of entry metadata, newest-stored first. */
  listReferences(options: ListReferencesOptions = {}): ContentReferencePage {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
    const offset = Math.max(options.offset ?? 0, 0);
    const live = [...this.entries.entries()].filter(
      ([, entry]) => !this.isExpired(entry),
    );
    live.sort((a, b) => b[1].storedAt - a[1].storedAt);
    const page = live.slice(offset, offset + limit);
    return {
      entries: page.map(([reference, entry]) => ({
        reference,
        bytes: entry.bytes,
        storedAt: entry.storedAt,
        ...(entry.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt }),
      })),
      hasMore: offset + limit < live.length,
    };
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
    return expiryAfter(storedAt, ttlMs ?? this.defaultTtlMs);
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
