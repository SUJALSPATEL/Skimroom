import { randomBytes } from "node:crypto";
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
import { hostname } from "node:os";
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
   * How long a lock file may go without a heartbeat before it is considered
   * abandoned by a crashed process and may be reclaimed. Defaults to 30,000 ms.
   */
  readonly staleLockMs?: number;
}

/** Options for an explicit maintenance pass. */
export interface PruneOptions {
  /**
   * Also delete index entries whose content blob is missing from disk.
   * Defaults to `false`, so a temporarily unreadable blob is not mistaken for
   * a deleted one. Orphaned blob files and temporary files are always removed.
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
  readonly corrupt: boolean;
}

/** On-disk lock record, written when the lock is acquired and on heartbeat. */
interface LockRecord {
  readonly pid: number;
  readonly host: string;
  readonly token: string;
  /** Epoch milliseconds of the last heartbeat; used for stale detection. */
  readonly heartbeatAt: number;
}

interface HeldLock {
  readonly path: string;
  readonly token: string;
  lastHeartbeatWriteAt: number;
}

const DEFAULT_MAX_ENTRIES = 1_000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_STALE_LOCK_MS = 30_000;
/** Rewrite the lock heartbeat at most this often during long operations. */
const LOCK_HEARTBEAT_INTERVAL_MS = 5_000;
const INITIAL_LOCK_POLL_MS = 5;
const MAX_LOCK_POLL_MS = 50;
const INDEX_FILE = "index.json";
const LOCK_FILE = "store.lock";
const REFERENCE_PREFIX_LENGTH = "skimroom://v1/".length;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms);
    // Do not keep the event loop alive just for a backoff pause.
    timer.unref();
  });
}

function errorCode(error: unknown): string | undefined {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function randomToken(): string {
  return randomBytes(16).toString("hex");
}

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
 * - `store.lock`: cross-process lock held only during mutations.
 *
 * Correctness properties:
 * - Blobs and the index are written to a temporary file, synced, and published
 *   with an atomic rename, so a crash leaves either the old file or the new
 *   one, never a partial write. Every read re-verifies the SHA-256 digest.
 * - Every mutating operation, and every read that repairs or refreshes state,
 *   runs under a lock file created with `O_EXCL`, refreshed by a heartbeat, and
 *   reclaimed when stale. Operations inside one process are additionally
 *   serialized by a promise queue.
 * - The only caller-controlled path component is a validated 64-character
 *   lowercase hex digest, so references cannot traverse outside the store.
 *   Symlinks planted inside the store are refused rather than followed; the
 *   storage directory itself may be a symlink or junction to a real directory.
 * - Missing blobs raise `ContentNotFoundError`; corrupt blobs raise
 *   `ContentIntegrityError` and are removed with their index entry.
 * - The directory is created on first use. Nothing is written outside it.
 */
export class DurableContentStore implements ContentStore {
  private readonly root: string;
  private readonly blobsDirectory: string;
  private readonly tmpDirectory: string;
  private readonly indexPath: string;
  private readonly lockPath: string;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly maxEntryBytes: number;
  private readonly defaultTtlMs: number;
  private readonly now: () => number;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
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
    this.lockPath = join(this.root, LOCK_FILE);
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
    this.defaultTtlMs = options.defaultTtlMs ?? 0;
    this.now = options.now ?? Date.now;
    this.lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
    this.sleepFn = defaultSleep;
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
    if (!Number.isFinite(this.staleLockMs) || this.staleLockMs <= 0) {
      throw new ContentStoreConfigurationError(
        "staleLockMs must be a finite positive number",
      );
    }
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
   * eagerly instead of on first write. A corrupt index is reported as unusable
   * on the next write, which rebuilds it, rather than failing initialization.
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
      const state = await this.readIndex();
      const index = state.index;
      const existing = index.get(digest);
      const now = this.now();

      if (existing !== undefined && isLiveIndexEntry(existing, now)) {
        const present = await this.blobIsPresent(digest);
        if (present === "unsafe") {
          throw new ContentStorageError(`Blob path for ${digest} is not a regular file`);
        }
        if (present === "file") {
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
        // The index claims the entry but the blob is gone: re-store it below.
      }

      // Publish the blob before the index can reference it.
      await this.writeBlob(digest, content, lock);

      const storedAt = now;
      const expiresAt = this.expiryFor(storedAt, options.ttlMs);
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
        await this.removeBlobIfPresent(victim);
      }
      return { reference, bytes, digest, deduplicated: false };
    });
  }

  async get(reference: ContentReference): Promise<StoredContent> {
    const digest = this.digestFromReference(reference);
    const state = await this.readIndex();
    const entry = state.index.get(digest);
    if (entry === undefined) {
      throw new ContentNotFoundError(reference);
    }
    const now = this.now();
    if (!isLiveIndexEntry(entry, now)) {
      await this.withLock(async (lock) => {
        const fresh = await this.readIndex();
        if (fresh.index.has(digest)) {
          fresh.index.delete(digest);
          await this.writeIndex(lock, fresh.index);
          await this.removeBlobIfPresent(digest);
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
        const fresh = await this.readIndex();
        if (fresh.index.has(digest)) {
          fresh.index.delete(digest);
          await this.writeIndex(lock, fresh.index);
        }
        await this.removeBlobIfPresent(digest);
      });
      throw new ContentIntegrityError(reference);
    }
    const content = blob.toString("utf8");
    if (!isWellFormedUnicode(content)) {
      throw new ContentIntegrityError(reference);
    }

    // Touch recency so LRU order survives restarts. A failed touch must not
    // fail an otherwise successful read.
    if (entry.lastAccessedAt !== now) {
      try {
        await this.withLock(async (lock) => {
          const fresh = await this.readIndex();
          const freshEntry = fresh.index.get(digest);
          if (freshEntry === undefined || !isLiveIndexEntry(freshEntry, this.now())) {
            return;
          }
          fresh.index.set(digest, { ...freshEntry, lastAccessedAt: now });
          await this.writeIndex(lock, fresh.index);
        });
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
    let state: IndexState;
    try {
      state = await this.readIndex();
    } catch {
      return false;
    }
    const entry = state.index.get(digest);
    if (entry === undefined || !isLiveIndexEntry(entry, this.now())) {
      return false;
    }
    try {
      return (await this.blobIsPresent(digest)) === "file";
    } catch {
      return false;
    }
  }

  async delete(reference: ContentReference): Promise<boolean> {
    const digest = this.digestFromReference(reference);
    return this.withLock(async (lock) => {
      const state = await this.readIndex();
      const indexed = state.index.has(digest);
      const removal = await this.removeBlobIfPresent(digest);
      if (indexed) {
        state.index.delete(digest);
        await this.writeIndex(lock, state.index);
      }
      return indexed || removal === "removed";
    });
  }

  async clear(): Promise<void> {
    await this.withLock(async (lock) => {
      for (const digest of await this.listBlobFiles()) {
        await this.removeBlobIfPresent(digest);
      }
      await this.writeIndex(lock, new Map());
      await this.removeTemporaryFiles();
    });
  }

  /**
   * Removes expired index entries, orphaned blob files (blobs with no live
   * index entry), and abandoned temporary files. Normal reads and writes clean
   * up expired entries they touch; this pass sweeps the rest.
   */
  async prune(options: PruneOptions = {}): Promise<PruneReport> {
    return this.withLock(async (lock) => {
      const state = await this.readIndex();
      const now = this.now();
      let removedEntries = 0;
      for (const [digest, entry] of [...state.index]) {
        if (isLiveIndexEntry(entry, now)) {
          continue;
        }
        state.index.delete(digest);
        removedEntries += 1;
        await this.removeBlobIfPresent(digest);
      }
      if (options.removeMissing === true) {
        for (const digest of [...state.index.keys()]) {
          if ((await this.blobIsPresent(digest)) === "missing") {
            state.index.delete(digest);
            removedEntries += 1;
          }
        }
      }
      // Orphan blobs: on disk but not referenced by any live index entry.
      let removedOrphanBlobs = 0;
      for (const digest of await this.listBlobFiles()) {
        const entry = state.index.get(digest);
        if (entry === undefined || !isLiveIndexEntry(entry, now)) {
          const removal = await this.removeBlobIfPresent(digest);
          if (removal === "removed") {
            removedOrphanBlobs += 1;
          }
        }
      }
      await this.writeIndex(lock, state.index);
      const removedTemporaryFiles = await this.removeTemporaryFiles();
      return { removedEntries, removedOrphanBlobs, removedTemporaryFiles };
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

  /** Digests to evict, least recently used first, until the new entry fits. */
  private selectEvictions(
    index: Map<string, IndexEntry>,
    protectedDigest: string,
    now: number,
  ): string[] {
    for (const [digest, entry] of [...index]) {
      if (digest !== protectedDigest && !isLiveIndexEntry(entry, now)) {
        index.delete(digest);
      }
    }
    let totalBytes = 0;
    for (const entry of index.values()) {
      totalBytes += entry.bytes;
    }
    const fits = (count: number, bytes: number): boolean =>
      count <= this.maxEntries && (this.maxBytes === 0 || bytes <= this.maxBytes);
    if (fits(index.size, totalBytes)) {
      return [];
    }
    const candidates = [...index.values()]
      .filter((entry) => entry.digest !== protectedDigest)
      .sort(
        (a, b) => a.lastAccessedAt - b.lastAccessedAt || (a.digest < b.digest ? -1 : 1),
      );
    const evicted: string[] = [];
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
  ): Promise<"removed" | "missing" | "unsafe"> {
    const path = this.blobPath(digest);
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isFile()) {
        // Never unlink a symlink or directory planted at a managed path.
        return "unsafe";
      }
      await unlink(path);
      return "removed";
    } catch (error) {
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
    const temp = this.newTempPath();
    try {
      await this.writeSyncedTemporary(temp, content, lock);
      // Refuse to rename over a symlink or directory planted at the target.
      const existing = await this.safeLstat(target);
      if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) {
        throw new ContentStorageError(`Blob path for ${digest} is not a regular file`);
      }
      await this.renameWithRetry(temp, target);
      await this.touchHeartbeat(lock);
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
    const temp = this.newTempPath();
    try {
      await this.writeSyncedTemporary(temp, JSON.stringify(payload), lock);
      const existing = await this.safeLstat(this.indexPath);
      if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) {
        throw new ContentStorageError(
          "Storage index is not a regular file (symlinks are not allowed)",
        );
      }
      await this.renameWithRetry(temp, this.indexPath);
      await this.touchHeartbeat(lock);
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

  private newTempPath(): string {
    return join(this.tmpDirectory, `${String(process.pid)}-${randomToken()}`);
  }

  private async writeSyncedTemporary(
    temp: string,
    content: string,
    lock: HeldLock,
  ): Promise<void> {
    try {
      const handle = await open(temp, "wx", 0o600);
      try {
        await handle.writeFile(content, "utf8");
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
    await this.touchHeartbeat(lock);
  }
  private async removeTempQuietly(temp: string): Promise<void> {
    try {
      await unlink(temp);
    } catch {
      // Best effort: orphaned temp files are swept by prune().
    }
  }

  private async renameWithRetry(from: string, to: string): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await rename(from, to);
        return;
      } catch (error) {
        lastError = error;
        const code = errorCode(error);
        // Windows can reject a rename while another process has the target
        // open; retry briefly before surfacing the failure.
        if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") {
          throw error;
        }
        await this.sleepFn(10 * (attempt + 1));
      }
    }
    throw lastError;
  }

  private async readIndex(): Promise<IndexState> {
    await this.ensureLayout();
    let raw: string;
    try {
      const info = await lstat(this.indexPath);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new ContentStorageError(
          "Storage index is not a regular file (symlinks are not allowed)",
        );
      }
      raw = await readFile(this.indexPath, "utf8");
    } catch (error) {
      if (error instanceof ContentStorageError) {
        throw error;
      }
      if (errorCode(error) === "ENOENT") {
        return { index: new Map(), corrupt: false };
      }
      throw new ContentStorageError(
        `Cannot read storage index: ${errorMessage(error)}`,
        error,
      );
    }
    const parsed = parseIndex(raw);
    if (parsed === "corrupt") {
      // Recovery: treat an unreadable index as empty so the next mutation
      // rebuilds it; unreferenced blobs are then reclaimed as orphans.
      return { index: new Map(), corrupt: true };
    }
    return { index: parsed, corrupt: false };
  }

  /** Runs an operation under the in-process queue and the on-disk lock. */
  private async withLock<T>(operation: (lock: HeldLock) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      await this.ensureLayout();
      const lock = await this.acquireLock();
      try {
        return await operation(lock);
      } finally {
        await this.releaseLock(lock);
      }
    };
    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async acquireLock(): Promise<HeldLock> {
    const token = randomToken();
    const startedAt = Date.now();
    let delay = INITIAL_LOCK_POLL_MS;
    for (;;) {
      try {
        // `wx` is O_CREAT | O_EXCL: exactly one process creates the lock.
        const handle = await open(this.lockPath, "wx", 0o600);
        try {
          await handle.writeFile(this.lockRecord(token), "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        return { path: this.lockPath, token, lastHeartbeatWriteAt: Date.now() };
      } catch (error) {
        if (errorCode(error) !== "EEXIST") {
          throw new ContentStorageError(
            `Cannot create storage lock: ${errorMessage(error)}`,
            error,
          );
        }
      }
      if (await this.tryClearStaleLock()) {
        continue;
      }
      if (Date.now() - startedAt >= this.lockTimeoutMs) {
        throw new ContentStorageError(
          `Timed out after ${String(this.lockTimeoutMs)} ms waiting for the storage lock`,
        );
      }
      await this.sleepFn(delay);
      delay = Math.min(delay * 2, MAX_LOCK_POLL_MS);
    }
  }

  private lockRecord(token: string): string {
    const record: LockRecord = {
      pid: process.pid,
      host: hostname(),
      token,
      heartbeatAt: Date.now(),
    };
    return JSON.stringify(record);
  }

  /**
   * Removes the lock file when it is clearly abandoned (no heartbeat for
   * `staleLockMs`, or the holding process is gone). Returns true when the
   * caller should retry immediately.
   */
  private async tryClearStaleLock(): Promise<boolean> {
    let raw: string;
    try {
      const info = await lstat(this.lockPath);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new ContentStorageError(
          "Storage lock path is not a regular file (symlinks are not allowed)",
        );
      }
      raw = await readFile(this.lockPath, "utf8");
    } catch (error) {
      if (error instanceof ContentStorageError) {
        throw error;
      }
      if (errorCode(error) === "ENOENT") {
        return true;
      }
      throw new ContentStorageError(
        `Cannot inspect storage lock: ${errorMessage(error)}`,
        error,
      );
    }

    const record = parseLockRecord(raw);
    if (record !== undefined) {
      const age = Date.now() - record.heartbeatAt;
      if (age > this.staleLockMs) {
        await this.removeLockQuietly();
        return true;
      }
      if (record.host === hostname() && record.pid !== process.pid) {
        if (!isProcessAlive(record.pid)) {
          await this.removeLockQuietly();
          return true;
        }
      }
      return false;
    }

    // Unparseable lock: a creator may be mid-write; rely on file age so a
    // crashed creator is still recovered.
    const info = await this.safeLstat(this.lockPath);
    if (info === undefined) {
      return true;
    }
    if (Date.now() - info.mtimeMs > this.staleLockMs) {
      await this.removeLockQuietly();
      return true;
    }
    return false;
  }

  private async removeLockQuietly(): Promise<void> {
    try {
      const info = await lstat(this.lockPath);
      if (info.isSymbolicLink() || !info.isFile()) {
        return;
      }
      await unlink(this.lockPath);
    } catch {
      // Another holder may have released it first; the caller retries acquisition.
    }
  }

  private async releaseLock(lock: HeldLock): Promise<void> {
    try {
      const info = await lstat(lock.path);
      if (info.isSymbolicLink() || !info.isFile()) {
        return;
      }
      const record = parseLockRecord(await readFile(lock.path, "utf8"));
      // Only delete our own lock. If another process reclaimed it after a
      // false stale detection, its lock must be left alone.
      if (record !== undefined && record.token !== lock.token) {
        return;
      }
      await unlink(lock.path);
    } catch {
      // Best effort: an unreleased lock becomes stale and is reclaimed.
    }
  }

  private async touchHeartbeat(lock: HeldLock): Promise<void> {
    const now = Date.now();
    if (now - lock.lastHeartbeatWriteAt < LOCK_HEARTBEAT_INTERVAL_MS) {
      return;
    }
    lock.lastHeartbeatWriteAt = now;
    try {
      // Replace the lock atomically so a reader never sees a partial record.
      const temp = this.newTempPath();
      const handle = await open(temp, "wx", 0o600);
      try {
        await handle.writeFile(this.lockRecord(lock.token), "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await this.renameWithRetry(temp, lock.path);
    } catch {
      // Advisory: if heartbeats keep failing the lock is reclaimed as stale.
    }
  }
}

function parseIndex(raw: string): Map<string, IndexEntry> | "corrupt" {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "corrupt";
  }
  if (typeof parsed !== "object" || parsed === null) {
    return "corrupt";
  }
  const record = parsed as { version?: unknown; entries?: unknown };
  if (
    record.version !== 1 ||
    typeof record.entries !== "object" ||
    record.entries === null
  ) {
    return "corrupt";
  }
  const entries = new Map<string, IndexEntry>();
  for (const [digest, value] of Object.entries(record.entries)) {
    if (!isSha256Hex(digest)) {
      return "corrupt";
    }
    const entry = parseIndexEntry(digest, value);
    if (entry === undefined) {
      return "corrupt";
    }
    entries.set(digest, entry);
  }
  return entries;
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

function parseLockRecord(raw: string): LockRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.pid !== "number" ||
    !Number.isInteger(record.pid) ||
    typeof record.host !== "string" ||
    typeof record.token !== "string" ||
    typeof record.heartbeatAt !== "number" ||
    !Number.isFinite(record.heartbeatAt)
  ) {
    return undefined;
  }
  return {
    pid: record.pid,
    host: record.host,
    token: record.token,
    heartbeatAt: record.heartbeatAt,
  };
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return errorCode(error) === "EPERM";
  }
}
