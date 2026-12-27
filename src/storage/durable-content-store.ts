import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

import { effectiveEntryLimit, validateCapacityOptions } from "./capacity.js";
import {
  ContentEncodingError,
  ContentExpiredError,
  ContentIntegrityError,
  ContentLimitError,
  ContentNotFoundError,
  ContentStorageError,
  ContentStoreConfigurationError,
  contentReferenceFromDigest,
  type ContentReference,
  type ContentReferencePage,
  type ContentReferenceSummary,
  type ContentStore,
  type ContentStoreStatistics,
  type ListReferencesOptions,
  type RetainOptions,
  type RetainedContent,
  type StoredContent,
} from "./content-store.js";
import {
  isSha256Hex,
  isWellFormedUnicode,
  sha256Hex,
  utf8ByteLength,
} from "./encoding.js";
import {
  StoreLock,
  StoreLockLostError,
  errorCode,
  errorMessage,
  retryTransient,
  type HeldLock,
} from "./store-lock.js";

/** Configuration for {@link DurableContentStore}. */
export interface DurableContentStoreOptions {
  /**
   * Directory where content blobs and the index live. Created on first use if
   * it does not exist. Use an explicit, dedicated directory you are willing to
   * let Skimroom write to; original content may be sensitive.
   */
  readonly directory: string;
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
  /** Clock used for entry timestamps and expiry. Defaults to `Date.now`. */
  readonly now?: () => number;
  /**
   * How long a mutating operation waits for another holder of the store lock
   * before failing with `ContentStorageError`. Defaults to 5,000 ms.
   */
  readonly lockTimeoutMs?: number;
  /**
   * How long a lock may go without a heartbeat before its holder is suspected to
   * have crashed. A holder that is provably alive on this host keeps the lock
   * anyway, and one that is provably dead loses it immediately. Defaults to
   * 30,000 ms.
   */
  readonly staleLockMs?: number;
}

/** Options for an explicit maintenance pass. */
export interface PruneOptions {
  /**
   * Also delete index entries whose content blob is missing from disk.
   * Defaults to `false`, so a temporarily unreadable blob is not mistaken for
   * a deleted one. Temporary files are always removed, and so are orphaned blob
   * files unless {@link PruneReport.preservedBlobs} applies.
   */
  readonly removeMissing?: boolean;
}

/** Summary of a {@link DurableContentStore.prune} pass. */
export interface PruneReport {
  /** Index entries removed because they were expired (or missing, if requested). */
  readonly removedEntries: number;
  /** Blob files removed because no live index entry referenced them. */
  readonly removedOrphanBlobs: number;
  /** Abandoned temporary files removed. */
  readonly removedTemporaryFiles: number;
  /**
   * Blob files kept although no index entry references them, because a damaged
   * index was found and they may be originals it listed. Present only then. They
   * become removable once the `index.damaged-*.json` files are deleted.
   */
  readonly preservedBlobs?: number;
}

interface IndexEntry {
  readonly digest: string;
  readonly bytes: number;
  readonly storedAt: number;
  readonly lastAccessedAt: number;
  readonly expiresAt?: number;
}

interface IndexFile {
  readonly version: 1;
  readonly entries: Record<string, IndexEntry>;
}

interface IndexState {
  readonly index: Map<string, IndexEntry>;
  /** Exact content of an index that could not be read completely. */
  readonly damaged?: Buffer;
}

const DEFAULT_MAX_ENTRIES = 1_000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_STALE_LOCK_MS = 30_000;
/** A read waits only this long to record recency; it already has its content. */
const RECENCY_LOCK_TIMEOUT_MS = 250;
/** How often an operation starts over after its lock was taken over. */
const MAX_LOCK_LOSSES = 5;
const INDEX_FILE = "index.json";
const DAMAGED_INDEX_FILE = /^index\.damaged-[0-9a-f]{16}\.json$/;
const REFERENCE_PREFIX_LENGTH = "skimroom://v1/".length;

function isLiveIndexEntry(entry: IndexEntry, now: number): boolean {
  return entry.expiresAt === undefined || now < entry.expiresAt;
}

/**
 * Durable, filesystem-backed, content-addressed store for original content.
 *
 * Layout under the configured directory:
 * - `blobs/<aa>/<sha256>`: one file per distinct content, keyed by digest;
 * - `index.json`: entry metadata (bytes, timestamps, expiry, LRU recency);
 * - `tmp/`: temporary files awaiting atomic rename;
 * - `store.lock`: cross-process lock held only during mutations;
 * - `index.damaged-<hash>.json`: exact copy of an index that was found damaged.
 *
 * Correctness properties:
 * - Blobs and the index are written to a temporary file, synced, and published
 *   with an atomic rename, so a crash leaves either the old file or the new
 *   one, never a partial write. Every read re-verifies the SHA-256 digest.
 * - Every mutating operation, and every read that repairs or refreshes state,
 *   runs under a lock file that is taken over when its holder has crashed; see
 *   `store-lock.ts` for the protocol. Operations inside one process are
 *   additionally serialized by a promise queue.
 * - The only caller-controlled path component is a validated 64-character
 *   lowercase hex digest, so references cannot traverse outside the store.
 *   Symlinks planted inside the store are refused rather than followed; the
 *   storage directory itself may be a symlink or junction to a real directory.
 * - Missing blobs raise `ContentNotFoundError`; corrupt blobs raise
 *   `ContentIntegrityError` and are removed with their index entry.
 * - A damaged index loses only the entries that are themselves unreadable. It is
 *   copied aside before it is replaced, and from then on blobs that no entry
 *   lists are kept and stay retrievable by reference instead of being orphans.
 * - The directory is created on first use. Nothing is written outside it.
 */
export class DurableContentStore implements ContentStore {
  private readonly root: string;
  private readonly blobsDirectory: string;
  private readonly tmpDirectory: string;
  private readonly indexPath: string;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly maxEntryBytes: number;
  private readonly defaultTtlMs: number;
  private readonly now: () => number;
  private readonly lockTimeoutMs: number;
  private readonly lock: StoreLock;
  private rootValidated = false;
  /** In-process mutex tail: each locked operation chains onto the previous. */
  private queue: Promise<void> = Promise.resolve();

  constructor(options: DurableContentStoreOptions) {
    if (typeof options.directory !== "string" || options.directory.trim().length === 0) {
      throw new ContentStoreConfigurationError(
        "directory must be a non-empty path to a dedicated storage directory",
      );
    }
    this.root = resolve(options.directory);
    this.blobsDirectory = join(this.root, "blobs");
    this.tmpDirectory = join(this.root, "tmp");
    this.indexPath = join(this.root, INDEX_FILE);
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
    this.defaultTtlMs = options.defaultTtlMs ?? 0;
    this.now = options.now ?? Date.now;
    this.lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    const staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
    validateCapacityOptions({
      maxEntries: this.maxEntries,
      maxBytes: this.maxBytes,
      maxEntryBytes: this.maxEntryBytes,
      maxEntryBytesExplicit: options.maxEntryBytes !== undefined,
      defaultTtlMs: this.defaultTtlMs,
    });
    if (!Number.isFinite(this.lockTimeoutMs) || this.lockTimeoutMs < 0) {
      throw new ContentStoreConfigurationError(
        "lockTimeoutMs must be a finite non-negative number",
      );
    }
    if (!Number.isFinite(staleLockMs) || staleLockMs <= 0) {
      throw new ContentStoreConfigurationError(
        "staleLockMs must be a finite positive number",
      );
    }
    this.lock = new StoreLock({
      root: this.root,
      tmpDirectory: this.tmpDirectory,
      timeoutMs: this.lockTimeoutMs,
      staleMs: staleLockMs,
    });
  }

  /** The absolute storage directory this store owns. */
  get directory(): string {
    return this.root;
  }

  /**
   * Validates the storage directory and layout without writing content.
   *
   * Constructing a store performs no I/O; calling `initialize()` surfaces an
   * invalid or unsafe path (a regular file, a symlinked managed directory)
   * eagerly instead of on first write. A damaged index does not fail
   * initialization; the next write preserves and repairs it.
   */
  async initialize(): Promise<void> {
    await this.ensureLayout();
    await this.readIndex();
  }

  async put(content: string, options: RetainOptions = {}): Promise<RetainedContent> {
    if (!isWellFormedUnicode(content)) {
      throw new ContentEncodingError();
    }
    const bytes = utf8ByteLength(content);
    const limit = effectiveEntryLimit(this.maxBytes, this.maxEntryBytes);
    if (bytes > limit) {
      throw new ContentLimitError(bytes, limit);
    }
    const digest = sha256Hex(content);
    const reference = contentReferenceFromDigest(digest);

    return this.withLock(async (lock) => {
      const index = await this.readIndexForUpdate(lock);
      const existing = index.get(digest);
      const now = this.now();

      if (existing !== undefined && isLiveIndexEntry(existing, now)) {
        // The blob may be missing or corrupt, and answering "already stored" would
        // then lose the good copy in our hands.
        if (await this.holdsOriginal(digest)) {
          const expiresAt =
            options.ttlMs === undefined
              ? existing.expiresAt
              : this.expiryFor(now, options.ttlMs);
          index.set(digest, {
            digest,
            bytes: existing.bytes,
            storedAt: existing.storedAt,
            lastAccessedAt: now,
            ...(expiresAt === undefined ? {} : { expiresAt }),
          });
          await this.writeIndex(lock, index);
          return { reference, bytes: existing.bytes, digest, deduplicated: true };
        }
        // The index claims the entry but its blob is unusable: replace it below.
      }

      // Publish the blob before the index can reference it. `digest` was computed
      // from this very content, so it also replaces a corrupt blob correctly.
      await this.writeBlob(digest, content, lock);

      const storedAt = now;
      // Replacing an unusable blob must not drop the expiry that applies.
      const expiresAt =
        existing !== undefined &&
        isLiveIndexEntry(existing, now) &&
        options.ttlMs === undefined
          ? existing.expiresAt
          : this.expiryFor(storedAt, options.ttlMs);
      index.set(digest, {
        digest,
        bytes,
        storedAt,
        lastAccessedAt: storedAt,
        ...(expiresAt === undefined ? {} : { expiresAt }),
      });
      const evicted = this.selectEvictions(index, digest, now);
      // Publish the index first: a lingering orphan blob is harmless, while an
      // index entry whose blob was already deleted would not be.
      await this.writeIndex(lock, index);
      for (const victim of evicted) {
        await this.removeBlobIfPresent(victim, lock);
      }
      return { reference, bytes, digest, deduplicated: false };
    });
  }

  async get(reference: ContentReference): Promise<StoredContent> {
    const digest = this.digestFromReference(reference);
    const state = await this.readIndex();
    const entry = state.index.get(digest) ?? (await this.unlistedEntry(digest, state));
    if (entry === undefined) {
      throw new ContentNotFoundError(reference);
    }
    const now = this.now();
    if (!isLiveIndexEntry(entry, now)) {
      await this.withLock(async (lock) => {
        const index = await this.readIndexForUpdate(lock);
        const fresh = index.get(digest);
        // Another process may have stored it again since the index was read.
        if (fresh !== undefined && !isLiveIndexEntry(fresh, this.now())) {
          index.delete(digest);
          await this.writeIndex(lock, index);
          await this.removeBlobIfPresent(digest, lock);
        }
      });
      throw new ContentExpiredError(reference);
    }

    const blob = await this.readBlob(this.blobPath(digest));
    if (blob === "missing") {
      throw new ContentNotFoundError(reference);
    }
    if (blob === "unsafe") {
      throw new ContentStorageError(`Blob path for ${digest} is not a regular file`);
    }
    if (sha256Hex(blob) !== digest) {
      // Never serve corrupt content: remove it and forget the index entry.
      await this.withLock(async (lock) => {
        const index = await this.readIndexForUpdate(lock);
        const current = await this.readBlob(this.blobPath(digest));
        // Another process may have replaced the corrupt blob in the meantime.
        if (Buffer.isBuffer(current) && sha256Hex(current) === digest) {
          return;
        }
        if (index.delete(digest)) {
          await this.writeIndex(lock, index);
        }
        await this.removeBlobIfPresent(digest, lock);
      });
      throw new ContentIntegrityError(reference);
    }
    const content = blob.toString("utf8");
    if (!isWellFormedUnicode(content)) {
      throw new ContentIntegrityError(reference);
    }

    // Touch recency so LRU order survives restarts. A failed touch must not
    // fail an otherwise successful read.
    const listed = state.index.has(digest);
    if (!listed || entry.lastAccessedAt !== now) {
      try {
        await this.withLock(
          async (lock) => {
            const index = await this.readIndexForUpdate(lock);
            // An original that a damaged index no longer lists is listed again.
            const fresh =
              index.get(digest) ??
              (!listed && (await this.blobIsPresent(digest)) === "file"
                ? entry
                : undefined);
            if (fresh === undefined || !isLiveIndexEntry(fresh, this.now())) {
              return;
            }
            index.set(digest, { ...fresh, lastAccessedAt: now });
            await this.writeIndex(lock, index);
          },
          Math.min(this.lockTimeoutMs, RECENCY_LOCK_TIMEOUT_MS),
        );
      } catch {
        // Recency is best-effort metadata for reads.
      }
    }

    return {
      reference,
      content,
      bytes: entry.bytes,
      digest,
      storedAt: entry.storedAt,
      ...(entry.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt }),
    };
  }

  async has(reference: ContentReference): Promise<boolean> {
    const digest = this.digestFromReference(reference);
    try {
      const state = await this.readIndex();
      const entry = state.index.get(digest) ?? (await this.unlistedEntry(digest, state));
      if (entry === undefined || !isLiveIndexEntry(entry, this.now())) {
        return false;
      }
      return (await this.blobIsPresent(digest)) === "file";
    } catch {
      return false;
    }
  }

  async delete(reference: ContentReference): Promise<boolean> {
    const digest = this.digestFromReference(reference);
    return this.withLock(async (lock) => {
      const index = await this.readIndexForUpdate(lock);
      const removal = await this.removeBlobIfPresent(digest, lock);
      const indexed = index.delete(digest);
      if (indexed) {
        await this.writeIndex(lock, index);
      }
      return indexed || removal === "removed";
    });
  }

  async clear(): Promise<void> {
    await this.withLock(async (lock) => {
      for (const digest of await this.listBlobFiles()) {
        await this.removeBlobIfPresent(digest, lock);
      }
      await this.writeIndex(lock, new Map());
      await this.removeTemporaryFiles();
      for (const name of await this.listDamagedIndexes()) {
        await lock.assertOwned();
        await unlink(join(this.root, name));
      }
    });
  }

  /**
   * Removes expired index entries, orphaned blob files (blobs with no live
   * index entry), and abandoned temporary files. Normal reads and writes clean
   * up expired entries they touch; this pass sweeps the rest.
   */
  async prune(options: PruneOptions = {}): Promise<PruneReport> {
    return this.withLock(async (lock) => {
      const index = await this.readIndexForUpdate(lock);
      const now = this.now();
      let removedEntries = 0;
      for (const [digest, entry] of [...index]) {
        if (isLiveIndexEntry(entry, now)) {
          continue;
        }
        index.delete(digest);
        removedEntries += 1;
        await this.removeBlobIfPresent(digest, lock);
      }
      if (options.removeMissing === true) {
        for (const digest of [...index.keys()]) {
          if ((await this.blobIsPresent(digest)) === "missing") {
            index.delete(digest);
            removedEntries += 1;
          }
        }
      }
      // Orphan blobs: on disk but not referenced by any live index entry. After
      // index damage they may be originals whose entry was lost, so keep them.
      const keepUnlisted = (await this.listDamagedIndexes()).length > 0;
      let removedOrphanBlobs = 0;
      let preservedBlobs = 0;
      for (const digest of await this.listBlobFiles()) {
        if (index.has(digest)) {
          continue;
        }
        if (keepUnlisted) {
          preservedBlobs += 1;
        } else if ((await this.removeBlobIfPresent(digest, lock)) === "removed") {
          removedOrphanBlobs += 1;
        }
      }
      await this.writeIndex(lock, index);
      const removedTemporaryFiles = lock.sweptFiles + (await this.removeTemporaryFiles());
      return {
        removedEntries,
        removedOrphanBlobs,
        removedTemporaryFiles,
        ...(keepUnlisted ? { preservedBlobs } : {}),
      };
    });
  }

  /**
   * Read-only live entry count and total UTF-8 bytes, computed from the same
   * index snapshot. Expired entries are excluded but not pruned.
   */
  async statistics(): Promise<ContentStoreStatistics> {
    const state = await this.readIndex();
    const now = this.now();
    let entries = 0;
    let bytes = 0;
    for (const entry of state.index.values()) {
      if (isLiveIndexEntry(entry, now)) {
        entries += 1;
        bytes += entry.bytes;
      }
    }
    return { entries, bytes };
  }

  /**
   * Bounded, content-free page of entry metadata, newest-stored first. Never
   * reads or returns retained content; only index metadata (digest, byte
   * length, timestamps). Expired entries are excluded but not pruned.
   */
  async listReferences(
    options: ListReferencesOptions = {},
  ): Promise<ContentReferencePage> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
    const offset = Math.max(options.offset ?? 0, 0);
    const state = await this.readIndex();
    const now = this.now();
    const live: { readonly digest: string; readonly entry: IndexEntry }[] = [];
    for (const [digest, entry] of state.index) {
      if (isLiveIndexEntry(entry, now)) {
        live.push({ digest, entry });
      }
    }
    live.sort((a, b) => b.entry.storedAt - a.entry.storedAt);
    const page = live.slice(offset, offset + limit);
    const entries: ContentReferenceSummary[] = page.map(({ digest, entry }) => ({
      reference: contentReferenceFromDigest(digest),
      bytes: entry.bytes,
      storedAt: entry.storedAt,
      lastAccessedAt: entry.lastAccessedAt,
      ...(entry.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt }),
    }));
    return { entries, hasMore: offset + limit < live.length };
  }

  /** Number of live index entries (expired entries excluded, not pruned). */
  async size(): Promise<number> {
    return (await this.statistics()).entries;
  }

  /** Total UTF-8 bytes across live entries (expired entries excluded). */
  async bytes(): Promise<number> {
    return (await this.statistics()).bytes;
  }

  // --- internals ---------------------------------------------------------

  private digestFromReference(reference: ContentReference): string {
    if (reference.startsWith("skimroom://v1/")) {
      const digest = reference.slice(REFERENCE_PREFIX_LENGTH);
      if (isSha256Hex(digest)) {
        return digest;
      }
    }
    throw new ContentNotFoundError(reference);
  }

  private blobPath(digest: string): string {
    // `digest` is always validated 64-char lowercase hex, so no separator or
    // traversal segment can reach the filesystem. The containment check is
    // defensive and keeps that property explicit.
    if (!isSha256Hex(digest)) {
      throw new ContentStorageError("Refusing to resolve a path for an invalid digest");
    }
    const path = join(this.blobsDirectory, digest.slice(0, 2), digest);
    const rel = relative(this.blobsDirectory, path);
    if (rel.length === 0 || rel.startsWith("..") || rel.includes(":")) {
      throw new ContentStorageError("Refusing to resolve a path outside the store");
    }
    return path;
  }

  private expiryFor(storedAt: number, ttlMs: number | undefined): number | undefined {
    const ttl = ttlMs ?? this.defaultTtlMs;
    return ttl > 0 ? storedAt + ttl : undefined;
  }

  /** Digests to evict: all expired ones, then least recently used until it fits. */
  private selectEvictions(
    index: Map<string, IndexEntry>,
    protectedDigest: string,
    now: number,
  ): string[] {
    const evicted: string[] = [];
    for (const [digest, entry] of [...index]) {
      if (digest !== protectedDigest && !isLiveIndexEntry(entry, now)) {
        index.delete(digest);
        evicted.push(digest);
      }
    }
    let totalBytes = 0;
    for (const entry of index.values()) {
      totalBytes += entry.bytes;
    }
    const fits = (count: number, bytes: number): boolean =>
      count <= this.maxEntries && (this.maxBytes === 0 || bytes <= this.maxBytes);
    if (fits(index.size, totalBytes)) {
      return evicted;
    }
    const candidates = [...index.values()]
      .filter((entry) => entry.digest !== protectedDigest)
      .sort(
        (a, b) => a.lastAccessedAt - b.lastAccessedAt || (a.digest < b.digest ? -1 : 1),
      );
    let count = index.size;
    let remainingBytes = totalBytes;
    for (const victim of candidates) {
      if (fits(count, remainingBytes)) {
        break;
      }
      index.delete(victim.digest);
      count -= 1;
      remainingBytes -= victim.bytes;
      evicted.push(victim.digest);
    }
    return evicted;
  }

  private async ensureLayout(): Promise<void> {
    if (!this.rootValidated) {
      await this.validateRoot();
    }
    try {
      await mkdir(this.root, { recursive: true });
      await this.ensureManagedDirectory(this.blobsDirectory);
      await this.ensureManagedDirectory(this.tmpDirectory);
    } catch (error) {
      if (error instanceof ContentStorageError) {
        throw error;
      }
      throw new ContentStorageError(
        `Cannot initialize storage directory ${this.root}: ${errorMessage(error)}`,
        error,
      );
    }
  }

  private async validateRoot(): Promise<void> {
    let info;
    try {
      info = await lstat(this.root);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        // The root does not exist yet. `mkdir` in ensureLayout creates it and
        // fails cleanly if an ancestor is a regular file.
        this.rootValidated = true;
        return;
      }
      throw new ContentStorageError(
        `Cannot inspect storage root ${this.root}: ${errorMessage(error)}`,
        error,
      );
    }
    if (info.isSymbolicLink()) {
      // A symlinked (or junctioned) root is allowed only when it resolves to
      // a real directory.
      let target;
      try {
        target = await stat(this.root);
      } catch (error) {
        throw new ContentStorageError(
          `Storage root ${this.root} is a symlink that cannot be resolved: ${errorMessage(error)}`,
          error,
        );
      }
      if (!target.isDirectory()) {
        throw new ContentStorageError(
          `Storage root ${this.root} is a symlink that does not resolve to a directory`,
        );
      }
    } else if (!info.isDirectory()) {
      throw new ContentStorageError(
        `Storage root ${this.root} exists and is not a directory`,
      );
    }
    this.rootValidated = true;
  }

  /** Ensures a path inside the root is a real directory, not a symlink. */
  private async ensureManagedDirectory(path: string): Promise<void> {
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink()) {
        throw new ContentStorageError(
          `Refusing to use ${path}: it is a symbolic link inside the storage directory`,
        );
      }
      if (!info.isDirectory()) {
        throw new ContentStorageError(`Refusing to use ${path}: it is not a directory`);
      }
      return;
    } catch (error) {
      if (error instanceof ContentStorageError) {
        throw error;
      }
      if (errorCode(error) !== "ENOENT") {
        throw new ContentStorageError(
          `Cannot inspect ${path}: ${errorMessage(error)}`,
          error,
        );
      }
    }
    try {
      await mkdir(path);
    } catch (error) {
      // A concurrent initialization may have won the race; re-check type.
      if (errorCode(error) === "EEXIST") {
        await this.ensureManagedDirectory(path);
        return;
      }
      throw new ContentStorageError(
        `Cannot create ${path}: ${errorMessage(error)}`,
        error,
      );
    }
  }

  private async ensureBlobShard(digest: string): Promise<void> {
    await this.ensureManagedDirectory(join(this.blobsDirectory, digest.slice(0, 2)));
  }

  private async blobIsPresent(digest: string): Promise<"file" | "missing" | "unsafe"> {
    const path = this.blobPath(digest);
    try {
      const shardInfo = await lstat(dirname(path));
      if (shardInfo.isSymbolicLink() || !shardInfo.isDirectory()) {
        return "unsafe";
      }
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isFile()) {
        return "unsafe";
      }
      return "file";
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return "missing";
      }
      throw new ContentStorageError(
        `Cannot inspect blob for ${digest}: ${errorMessage(error)}`,
        error,
      );
    }
  }

  /** Whether the blob exists and still has the content its digest promises. */
  private async holdsOriginal(digest: string): Promise<boolean> {
    // A blob that cannot be read throws: that says nothing about its content.
    const blob = await this.readBlob(this.blobPath(digest));
    if (blob === "unsafe") {
      throw new ContentStorageError(`Blob path for ${digest} is not a regular file`);
    }
    return blob !== "missing" && sha256Hex(blob) === digest;
  }

  /** Reads a blob, refusing symlinks and non-regular files inside the store. */
  private async readBlob(path: string): Promise<Buffer | "missing" | "unsafe"> {
    try {
      const shardInfo = await lstat(dirname(path));
      if (shardInfo.isSymbolicLink() || !shardInfo.isDirectory()) {
        return "unsafe";
      }
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isFile()) {
        return "unsafe";
      }
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return "missing";
      }
      throw new ContentStorageError(`Cannot inspect blob: ${errorMessage(error)}`, error);
    }
    try {
      // O_NOFOLLOW, where the platform supports it, closes the check-then-open
      // race against a symlink swapped in after the lstat above.
      const flags =
        fsConstants.O_RDONLY | ((fsConstants.O_NOFOLLOW as number | undefined) ?? 0);
      const handle = await open(path, flags);
      try {
        const info = await handle.stat();
        if (!info.isFile()) {
          return "unsafe";
        }
        return await handle.readFile();
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return "missing";
      }
      if (errorCode(error) === "ELOOP" || errorCode(error) === "EISDIR") {
        return "unsafe";
      }
      throw new ContentStorageError(`Cannot read blob: ${errorMessage(error)}`, error);
    }
  }

  private async listBlobFiles(): Promise<string[]> {
    const digests: string[] = [];
    let shards: string[];
    try {
      shards = await readdir(this.blobsDirectory);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return digests;
      }
      throw new ContentStorageError(`Cannot list blobs: ${errorMessage(error)}`, error);
    }
    for (const shard of shards) {
      if (!/^[0-9a-f]{2}$/.test(shard)) {
        continue;
      }
      const shardPath = join(this.blobsDirectory, shard);
      try {
        const info = await lstat(shardPath);
        if (info.isSymbolicLink() || !info.isDirectory()) {
          continue;
        }
        for (const name of await readdir(shardPath)) {
          if (isSha256Hex(name) && name.startsWith(shard)) {
            digests.push(name);
          }
        }
      } catch (error) {
        if (errorCode(error) !== "ENOENT") {
          throw new ContentStorageError(
            `Cannot list blob shard ${shard}: ${errorMessage(error)}`,
            error,
          );
        }
      }
    }
    return digests;
  }

  private async removeBlobIfPresent(
    digest: string,
    lock: HeldLock,
  ): Promise<"removed" | "missing" | "unsafe"> {
    const path = this.blobPath(digest);
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isFile()) {
        // Never unlink a symlink or directory planted at a managed path.
        return "unsafe";
      }
      await lock.assertOwned();
      await retryTransient(() => unlink(path));
      return "removed";
    } catch (error) {
      if (error instanceof ContentStorageError) {
        throw error;
      }
      if (errorCode(error) === "ENOENT") {
        return "missing";
      }
      throw new ContentStorageError(
        `Cannot remove blob for ${digest}: ${errorMessage(error)}`,
        error,
      );
    }
  }

  private async removeTemporaryFiles(): Promise<number> {
    let names: string[];
    try {
      names = await readdir(this.tmpDirectory);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return 0;
      }
      throw new ContentStorageError(
        `Cannot list temporary files: ${errorMessage(error)}`,
        error,
      );
    }
    let removed = 0;
    for (const name of names) {
      if (name.startsWith("reclaim-")) {
        // Guards of a lock takeover are managed by the lock itself.
        continue;
      }
      const info = await this.safeLstat(join(this.tmpDirectory, name));
      if (info === undefined || info.isSymbolicLink() || !info.isFile()) {
        continue;
      }
      try {
        await unlink(join(this.tmpDirectory, name));
        removed += 1;
      } catch (error) {
        if (errorCode(error) !== "ENOENT") {
          throw new ContentStorageError(
            `Cannot remove temporary file ${name}: ${errorMessage(error)}`,
            error,
          );
        }
      }
    }
    return removed;
  }

  private async safeLstat(path: string) {
    try {
      return await lstat(path);
    } catch {
      return undefined;
    }
  }

  private async writeBlob(
    digest: string,
    content: string,
    lock: HeldLock,
  ): Promise<void> {
    await this.ensureBlobShard(digest);
    const target = this.blobPath(digest);
    const temp = lock.stagingPath();
    try {
      await this.writeSyncedTemporary(temp, content);
      // Refuse to rename over a symlink or directory planted at the target.
      const existing = await this.safeLstat(target);
      if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) {
        throw new ContentStorageError(`Blob path for ${digest} is not a regular file`);
      }
      await this.publish(temp, target, lock);
    } catch (error) {
      await this.removeTempQuietly(temp);
      if (error instanceof ContentStorageError) {
        throw error;
      }
      throw new ContentStorageError(
        `Cannot write blob for ${digest}: ${errorMessage(error)}`,
        error,
      );
    }
  }

  private async writeIndex(
    lock: HeldLock,
    index: Map<string, IndexEntry>,
  ): Promise<void> {
    const payload: IndexFile = { version: 1, entries: Object.fromEntries(index) };
    const temp = lock.stagingPath();
    try {
      await this.writeSyncedTemporary(temp, JSON.stringify(payload));
      const existing = await this.safeLstat(this.indexPath);
      if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) {
        throw new ContentStorageError(
          "Storage index is not a regular file (symlinks are not allowed)",
        );
      }
      await this.publish(temp, this.indexPath, lock);
    } catch (error) {
      await this.removeTempQuietly(temp);
      if (error instanceof ContentStorageError) {
        throw error;
      }
      throw new ContentStorageError(
        `Cannot write storage index: ${errorMessage(error)}`,
        error,
      );
    }
  }

  private async writeSyncedTemporary(
    temp: string,
    content: string | Buffer,
  ): Promise<void> {
    try {
      const handle = await open(temp, "wx", 0o600);
      try {
        await handle.writeFile(content);
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      throw new ContentStorageError(
        `Cannot write temporary file in ${this.tmpDirectory}: ${errorMessage(error)}`,
        error,
      );
    }
  }

  private async removeTempQuietly(temp: string): Promise<void> {
    try {
      await unlink(temp);
    } catch {
      // Best effort: orphaned temp files are swept by prune().
    }
  }

  /**
   * Commits a staged file. The order of staging, checking ownership and renaming
   * is what keeps a former lock holder from overwriting newer state.
   */
  private async publish(staged: string, target: string, lock: HeldLock): Promise<void> {
    await lock.assertOwned();
    try {
      await retryTransient(() => rename(staged, target));
    } catch (error) {
      // A new holder deletes our staged files: report that as a lost lock.
      await lock.assertOwned();
      throw error;
    }
  }

  /** Reads the index for a mutation, keeping a copy of it if it is damaged. */
  private async readIndexForUpdate(lock: HeldLock): Promise<Map<string, IndexEntry>> {
    const { index, damaged } = await this.readIndex();
    if (damaged !== undefined) {
      const name = `index.damaged-${sha256Hex(damaged).slice(0, 16)}.json`;
      const staged = lock.stagingPath();
      try {
        await this.writeSyncedTemporary(staged, damaged);
        await this.publish(staged, join(this.root, name), lock);
      } catch (error) {
        await this.removeTempQuietly(staged);
        if (error instanceof ContentStorageError) {
          throw error;
        }
        throw new ContentStorageError(
          `Cannot preserve the damaged storage index: ${errorMessage(error)}`,
          error,
        );
      }
    }
    return index;
  }

  private async listDamagedIndexes(): Promise<string[]> {
    return (await readdir(this.root)).filter((name) => DAMAGED_INDEX_FILE.test(name));
  }

  /**
   * Entry for a blob that no index entry lists, if index damage may be the
   * reason. Its original expiry is unknown, so the default applies.
   */
  private async unlistedEntry(
    digest: string,
    state: IndexState,
  ): Promise<IndexEntry | undefined> {
    if (state.damaged === undefined && (await this.listDamagedIndexes()).length === 0) {
      return undefined;
    }
    if ((await this.blobIsPresent(digest)) !== "file") {
      return undefined;
    }
    const info = await this.safeLstat(this.blobPath(digest));
    if (info === undefined) {
      return undefined;
    }
    const storedAt = Math.round(info.mtimeMs);
    const expiresAt = this.expiryFor(storedAt, undefined);
    return {
      digest,
      bytes: info.size,
      storedAt,
      lastAccessedAt: storedAt,
      ...(expiresAt === undefined ? {} : { expiresAt }),
    };
  }

  private async readIndex(): Promise<IndexState> {
    await this.ensureLayout();
    let raw: Buffer;
    try {
      const info = await retryTransient(() => lstat(this.indexPath));
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new ContentStorageError(
          "Storage index is not a regular file (symlinks are not allowed)",
        );
      }
      raw = await retryTransient(() => readFile(this.indexPath));
    } catch (error) {
      if (error instanceof ContentStorageError) {
        throw error;
      }
      if (errorCode(error) === "ENOENT") {
        return { index: new Map() };
      }
      throw new ContentStorageError(
        `Cannot read storage index: ${errorMessage(error)}`,
        error,
      );
    }
    const { index, complete } = parseIndex(raw.toString("utf8"));
    return complete ? { index } : { index, damaged: raw };
  }

  /**
   * Runs an operation under the in-process queue and the on-disk lock. It starts
   * over when the lock is taken over, so it must derive everything it writes from
   * state it reads itself.
   */
  private async withLock<T>(
    operation: (lock: HeldLock) => Promise<T>,
    timeoutMs?: number,
  ): Promise<T> {
    const requestedAt = performance.now();
    const run = async (): Promise<T> => {
      for (let losses = 1; ; losses += 1) {
        await this.ensureLayout();
        const lock = await this.lock.acquire({
          requestedAt,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        });
        try {
          return await operation(lock);
        } catch (error) {
          if (!(error instanceof StoreLockLostError) || losses >= MAX_LOCK_LOSSES) {
            throw error;
          }
        } finally {
          await lock.release();
        }
      }
    };
    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

/** One entry exactly as this store serializes it. */
const SERIALIZED_ENTRY = /"([0-9a-f]{64})":(\{[^{}]*\})/g;

/** Reads every valid entry; `complete` is false if anything had to be skipped. */
function parseIndex(raw: string): {
  readonly index: Map<string, IndexEntry>;
  readonly complete: boolean;
} {
  const index = new Map<string, IndexEntry>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Truncated or overwritten in places: entries that are intact still count.
    for (const [, digest = "", text = ""] of raw.matchAll(SERIALIZED_ENTRY)) {
      try {
        const entry = parseIndexEntry(digest, JSON.parse(text));
        if (entry !== undefined) index.set(digest, entry);
      } catch {
        // This entry is part of the damage.
      }
    }
    return { index, complete: false };
  }
  const { version, entries } = (parsed ?? {}) as { version?: unknown; entries?: unknown };
  if (version !== 1 || typeof entries !== "object" || entries === null) {
    return { index, complete: false };
  }
  let complete = !Array.isArray(entries);
  for (const [digest, value] of Object.entries(entries)) {
    const entry = isSha256Hex(digest) ? parseIndexEntry(digest, value) : undefined;
    if (entry === undefined) complete = false;
    else index.set(digest, entry);
  }
  return { index, complete };
}

function parseIndexEntry(digest: string, value: unknown): IndexEntry | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const raw = value as Record<string, unknown>;
  if (
    raw.digest !== digest ||
    typeof raw.bytes !== "number" ||
    !Number.isSafeInteger(raw.bytes) ||
    raw.bytes < 0 ||
    typeof raw.storedAt !== "number" ||
    !Number.isFinite(raw.storedAt) ||
    typeof raw.lastAccessedAt !== "number" ||
    !Number.isFinite(raw.lastAccessedAt)
  ) {
    return undefined;
  }
  const expiresAt = raw.expiresAt;
  if (
    expiresAt !== undefined &&
    (typeof expiresAt !== "number" || !Number.isFinite(expiresAt))
  ) {
    return undefined;
  }
  return {
    digest,
    bytes: raw.bytes,
    storedAt: raw.storedAt,
    lastAccessedAt: raw.lastAccessedAt,
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}
