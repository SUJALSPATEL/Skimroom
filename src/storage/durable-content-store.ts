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
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

import {
  effectiveEntryLimit,
  expiryAfter,
  validateCapacityOptions,
  validateTtl,
} from "./capacity.js";
import {
  ContentEncodingError,
  ContentExpiredError,
  ContentExpiryUnknownError,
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
   * Blob files kept although no index entry references them, because the index was
   * once damaged or missing and they may be originals it listed. Present only
   * then. They become removable once the `index.damaged-*.json` files are deleted.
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
  /** Only in the backup: see `sealLegacyWrites`. */
  readonly seal?: string;
  readonly entries: Record<string, IndexEntry>;
}

interface IndexState {
  readonly index: Map<string, IndexEntry>;
  /**
   * Exact content of an index that could not be read completely; empty if the
   * index was missing although there are blobs.
   */
  readonly damaged?: Buffer;
  /** Neither an index nor a blob exists yet. */
  readonly isNew?: boolean;
  /** Has no checksum, as alpha.1 writes it. */
  readonly isLegacy?: boolean;
}

/** The second copy of the index, which outlives damage to the first. */
interface IndexBackup {
  readonly raw: Buffer;
  readonly index: ReadonlyMap<string, IndexEntry>;
  readonly seal: string;
  /** No alpha.1 process has written since, so the expiries are the current ones. */
  readonly isCurrent: boolean;
}

/** An index that a mutation is about to change and write back. */
interface IndexDraft {
  readonly index: Map<string, IndexEntry>;
  readonly backup?: IndexBackup | undefined;
  readonly isNew?: boolean;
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
const BACKUP_FILE = "index.backup.json";
/** Far enough back that no clock resolution can confuse it with a new write. */
const SEAL_AGE_MS = 60 * 60 * 1_000;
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
 * - `index.backup.json`: copy of the index, written before it;
 * - `staging/`: temporary files awaiting atomic rename;
 * - `tmp/`: where 0.1.0-alpha.1 stages files; this version only watches it;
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
 * - The index and its backup each end with a checksum of all their other bytes, so
 *   damage that is still valid JSON is noticed too. Only alpha.1 writes an index
 *   without one, and then a change that keeps an entry valid cannot be noticed.
 * - A damaged or missing index is completed from its backup, unless an alpha.1
 *   process may have changed an expiry since the backup was written. An original
 *   whose expiry cannot be established is refused with
 *   `ContentExpiryUnknownError`, and its blob is kept. The damaged index is copied
 *   aside, and from then on `prune()` removes no blob just because it is unlisted.
 * - The directory is created on first use. Nothing is written outside it.
 */
export class DurableContentStore implements ContentStore {
  private readonly root: string;
  private readonly blobsDirectory: string;
  private readonly tmpDirectory: string;
  private readonly stagingDirectory: string;
  private readonly indexPath: string;
  private readonly backupPath: string;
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
    this.stagingDirectory = join(this.root, "staging");
    this.indexPath = join(this.root, INDEX_FILE);
    this.backupPath = join(this.root, BACKUP_FILE);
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
      stagingDirectory: this.stagingDirectory,
      legacyDirectory: this.tmpDirectory,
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
    validateTtl(options.ttlMs);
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
      const draft = await this.readIndexForUpdate(lock);
      const { index } = draft;
      if (draft.isNew === true) {
        // From now on a missing index means damage, not a crash during this write.
        await this.writeIndex(lock, draft);
      }
      const now = this.now();
      const existing = index.get(digest);
      const retained =
        existing !== undefined && isLiveIndexEntry(existing, now) ? existing : undefined;

      // An entry alone proves nothing: its blob may be missing or corrupt, and
      // answering "already stored" would then lose the good copy in our hands.
      const intact = retained !== undefined && (await this.holdsOriginal(digest));
      // An unlisted blob may have an expiry that index damage made unknown.
      const isUnlisted =
        existing === undefined && (await this.blobIsPresent(digest)) !== "missing";
      if (!intact) {
        // Publish the blob before the index can reference it. `digest` was computed
        // from this very content, so it also replaces a corrupt blob correctly.
        await this.writeBlob(digest, content, lock);
      }

      // Without a TTL of its own, a repeated write keeps the expiry that applies.
      const expiresAt =
        retained !== undefined && options.ttlMs === undefined
          ? retained.expiresAt
          : this.expiryFor(now, options.ttlMs);
      index.set(digest, {
        digest,
        bytes,
        storedAt: retained?.storedAt ?? now,
        lastAccessedAt: now,
        ...(expiresAt === undefined ? {} : { expiresAt }),
      });
      const evicted =
        retained === undefined ? this.selectEvictions(index, digest, now) : [];
      // Publish the index first: a lingering orphan blob is harmless, while an
      // index entry whose blob was already deleted would not be.
      await this.writeIndex(lock, draft, isUnlisted ? digest : existing);
      for (const victim of evicted) {
        await this.removeBlobIfPresent(victim, lock);
      }
      return { reference, bytes, digest, deduplicated: intact };
    });
  }

  async get(reference: ContentReference): Promise<StoredContent> {
    const digest = this.digestFromReference(reference);
    const state = await this.readIndex();
    const entry = state.index.get(digest);
    if (entry === undefined) {
      if (await this.isUnlistedOriginal(digest, state)) {
        throw new ContentExpiryUnknownError(reference);
      }
      throw new ContentNotFoundError(reference);
    }
    const now = this.now();
    if (!isLiveIndexEntry(entry, now)) {
      await this.withLock(async (lock) => {
        const draft = await this.readIndexForUpdate(lock);
        const fresh = draft.index.get(digest);
        // Another process may have stored it again since the index was read.
        if (fresh !== undefined && !isLiveIndexEntry(fresh, this.now())) {
          draft.index.delete(digest);
          await this.writeIndex(lock, draft);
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
        const draft = await this.readIndexForUpdate(lock);
        // Another process may have replaced the corrupt blob in the meantime.
        if (await this.holdsOriginal(digest)) {
          return;
        }
        if (draft.index.delete(digest)) {
          await this.writeIndex(lock, draft);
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
    if (entry.lastAccessedAt !== now) {
      try {
        await this.withLock(
          async (lock) => {
            const draft = await this.readIndexForUpdate(lock);
            const fresh = draft.index.get(digest);
            if (fresh === undefined || !isLiveIndexEntry(fresh, this.now())) {
              return;
            }
            draft.index.set(digest, { ...fresh, lastAccessedAt: now });
            await this.writeIndex(lock, draft);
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
      const entry = state.index.get(digest);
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
      const draft = await this.readIndexForUpdate(lock);
      const removal = await this.removeBlobIfPresent(digest, lock);
      const indexed = draft.index.delete(digest);
      if (indexed) {
        await this.writeIndex(lock, draft);
      }
      return indexed || removal === "removed";
    });
  }

  async clear(): Promise<void> {
    await this.withLock(async (lock) => {
      for (const digest of await this.listBlobFiles()) {
        await this.removeBlobIfPresent(digest, lock);
      }
      await this.removeTemporaryFiles();
      await this.writeIndex(lock, { index: new Map() });
      for (const name of await this.listDamagedIndexes()) {
        await lock.assertOwned();
        await unlink(join(this.root, name));
      }
    });
  }

  /**
   * Removes expired index entries, orphaned blob files (blobs with no live
   * index entry), and abandoned temporary files. After the index was damaged or
   * missing, unlisted blobs are kept and counted instead. Normal reads and writes clean
   * up expired entries they touch; this pass sweeps the rest.
   */
  async prune(options: PruneOptions = {}): Promise<PruneReport> {
    return this.withLock(async (lock) => {
      const draft = await this.readIndexForUpdate(lock);
      const { index } = draft;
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
      // Orphan blobs: on disk but not referenced by any live index entry. Once the
      // index was damaged or missing, they may be originals, so keep them.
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
      const removedTemporaryFiles = lock.sweptFiles + (await this.removeTemporaryFiles());
      // Removing files from `tmp/` breaks the seal, so the backup needs a new one.
      await this.writeIndex(lock, removedTemporaryFiles === 0 ? draft : { index });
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
    return expiryAfter(storedAt, ttlMs ?? this.defaultTtlMs);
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
      await this.ensureManagedDirectory(this.stagingDirectory);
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

  /** Must precede `writeIndex`, which records the state of `tmp/`. */
  private async removeTemporaryFiles(): Promise<number> {
    return (
      (await this.removeTemporaryFilesIn(this.stagingDirectory)) +
      (await this.removeTemporaryFilesIn(this.tmpDirectory))
    );
  }

  private async removeTemporaryFilesIn(directory: string): Promise<number> {
    let names: string[];
    try {
      names = await readdir(directory);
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
      const info = await this.safeLstat(join(directory, name));
      if (info === undefined || info.isSymbolicLink() || !info.isFile()) {
        continue;
      }
      try {
        await unlink(join(directory, name));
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

  /**
   * Commits an index, keeping its backup ahead of it.
   *
   * After damage the backup alone tells when an original expires, so it must never
   * promise more than was committed: it is written first, and while `replaced` had
   * an earlier expiry than its new entry, the backup keeps the earlier one until
   * the index is in place. If its expiry was unknown (`replaced` is only a digest),
   * the backup omits it until then. A crash in between can only make an expiry
   * earlier or leave it unknown.
   */
  private async writeIndex(
    lock: HeldLock,
    { index, backup }: IndexDraft,
    replaced?: IndexEntry | string,
  ): Promise<void> {
    const cautious = new Map(index);
    if (typeof replaced === "string") {
      cautious.delete(replaced);
    } else if (replaced?.expiresAt !== undefined) {
      const next = index.get(replaced.digest);
      if (
        next !== undefined &&
        (next.expiresAt === undefined || next.expiresAt > replaced.expiresAt)
      ) {
        cautious.set(next.digest, { ...next, expiresAt: replaced.expiresAt });
      }
    }

    const seal = backup?.isCurrent === true ? backup.seal : await this.sealLegacyWrites();
    // Recency alone is not worth a second write.
    const isBackedUp =
      backup?.isCurrent === true && hasSameExpiries(backup.index, cautious);
    if (seal !== undefined && !isBackedUp) {
      await this.commitIndexFile(lock, this.backupPath, cautious, seal);
    }
    await this.commitIndexFile(lock, this.indexPath, index);
    if (seal !== undefined && !hasSameExpiries(index, cautious)) {
      await this.commitIndexFile(lock, this.backupPath, index, seal);
    }
  }

  private async commitIndexFile(
    lock: HeldLock,
    path: string,
    index: ReadonlyMap<string, IndexEntry>,
    seal?: string,
  ): Promise<void> {
    const temp = lock.stagingPath();
    try {
      await this.writeSyncedTemporary(temp, serializeIndex(index, seal));
      const existing = await this.safeLstat(path);
      if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) {
        throw new ContentStorageError(
          "Storage index is not a regular file (symlinks are not allowed)",
        );
      }
      await this.publish(temp, path, lock);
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

  /**
   * Gives `tmp/` a known modification time and returns it, so that a later write
   * by alpha.1 can be told: that version stages every index in `tmp/`, which
   * changes the time, while this one leaves the directory alone. Returns undefined
   * where the filesystem does not record such changes; the backup is useless then.
   */
  private async sealLegacyWrites(): Promise<string | undefined> {
    const past = new Date(Date.now() - SEAL_AGE_MS);
    const probe = join(this.tmpDirectory, `seal-${randomBytes(8).toString("hex")}`);
    try {
      await utimes(this.tmpDirectory, past, past);
      const before = await this.legacyWriteTime();
      await writeFile(probe, "", { flag: "wx" });
      await unlink(probe);
      if ((await this.legacyWriteTime()) === before) {
        return undefined;
      }
      await utimes(this.tmpDirectory, past, past);
      return await this.legacyWriteTime();
    } catch {
      return undefined;
    }
  }

  private async legacyWriteTime(): Promise<string> {
    return String((await lstat(this.tmpDirectory, { bigint: true })).mtimeNs);
  }

  private async readBackup(): Promise<IndexBackup | undefined> {
    let raw: Buffer;
    try {
      const info = await lstat(this.backupPath);
      if (info.isSymbolicLink() || !info.isFile()) {
        return undefined;
      }
      raw = await retryTransient(() => readFile(this.backupPath));
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return undefined;
      }
      throw new ContentStorageError(
        `Cannot read the storage index backup: ${errorMessage(error)}`,
        error,
      );
    }
    const { index, state, seal } = parseIndex(raw.toString("utf8"));
    if (state !== "verified" || seal === undefined) {
      return undefined;
    }
    return { raw, index, seal, isCurrent: seal === (await this.legacyWriteTime()) };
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
        `Cannot write temporary file in ${this.stagingDirectory}: ${errorMessage(error)}`,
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

  /** Reads the index for a mutation, preserving what the mutation would lose. */
  private async readIndexForUpdate(lock: HeldLock): Promise<IndexDraft> {
    const { index, damaged, isNew, isLegacy } = await this.readIndex();
    const backup = await this.readBackup();
    if (isLegacy === true) {
      // Before a backup becomes current, so that an index without a checksum next
      // to a current backup always means damage, never an interrupted write.
      await this.commitIndexFile(lock, this.indexPath, index);
    }
    if (damaged !== undefined) {
      await this.preserveDamagedIndex(damaged, lock);
    }
    if (backup?.isCurrent === false && (await this.hasLostEntries(backup.index, index))) {
      // alpha.1 replaces a damaged index with an empty one, without a trace.
      await this.preserveDamagedIndex(backup.raw, lock);
    }
    return { index, backup, ...(isNew === undefined ? {} : { isNew }) };
  }

  /** Whether alpha.1 lost entries although their blobs are still there. */
  private async hasLostEntries(
    before: ReadonlyMap<string, IndexEntry>,
    index: ReadonlyMap<string, IndexEntry>,
  ): Promise<boolean> {
    for (const digest of lostDigests(before, index, this.now())) {
      if ((await this.blobIsPresent(digest)) !== "missing") {
        return true;
      }
    }
    return false;
  }

  /** Its presence also tells that unlisted blobs may be originals. */
  private async preserveDamagedIndex(content: Buffer, lock: HeldLock): Promise<void> {
    const name = `index.damaged-${sha256Hex(content).slice(0, 16)}.json`;
    const staged = lock.stagingPath();
    try {
      await this.writeSyncedTemporary(staged, content);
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

  private async listDamagedIndexes(): Promise<string[]> {
    return (await readdir(this.root)).filter((name) => DAMAGED_INDEX_FILE.test(name));
  }

  /** Whether a blob without an entry may be an original that lost it to damage. */
  private async isUnlistedOriginal(digest: string, state: IndexState): Promise<boolean> {
    if ((await this.blobIsPresent(digest)) !== "file") {
      return false;
    }
    if (state.damaged !== undefined || (await this.listDamagedIndexes()).length > 0) {
      return true;
    }
    // alpha.1 replaces a damaged index with an empty one, without a trace.
    const backup = await this.readBackup();
    return (
      backup?.isCurrent === false &&
      lostDigests(backup.index, state.index, this.now()).includes(digest)
    );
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
        return (await this.listBlobFiles()).length === 0
          ? { index: new Map(), isNew: true }
          : this.recoverIndex(new Map(), Buffer.alloc(0));
      }
      throw new ContentStorageError(
        `Cannot read storage index: ${errorMessage(error)}`,
        error,
      );
    }
    const { index, state } = parseIndex(raw.toString("utf8"));
    if (state === "verified") {
      return { index };
    }
    if (state === "legacy" && (await this.readBackup())?.isCurrent !== true) {
      return { index, isLegacy: true };
    }
    return this.recoverIndex(index, raw);
  }

  /**
   * Replaces a damaged index with its backup, if that is current. What can still be
   * read of the index is used only without one: the backup lists every original
   * that was acknowledged, and an entry it lacks was being removed.
   */
  private async recoverIndex(
    salvaged: Map<string, IndexEntry>,
    damaged: Buffer,
  ): Promise<IndexState> {
    const backup = await this.readBackup();
    if (backup?.isCurrent !== true) {
      const isUsable = canSalvage(damaged.toString("utf8"));
      return { index: isUsable ? salvaged : new Map<string, IndexEntry>(), damaged };
    }
    const index = new Map(backup.index);
    for (const [digest, { lastAccessedAt }] of salvaged) {
      const entry = index.get(digest);
      if (entry !== undefined) {
        // Only recency may be newer in the index than in its backup.
        index.set(digest, { ...entry, lastAccessedAt });
      }
    }
    return { index, damaged };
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

const ENTRY_FIELDS = new Set([
  "digest",
  "bytes",
  "storedAt",
  "lastAccessedAt",
  "expiresAt",
]);

const CHECKSUM_SUFFIX = /,"checksum":"([0-9a-f]{64})"\}$/;

/** Ends with a checksum of the same JSON without it. */
function serializeIndex(index: ReadonlyMap<string, IndexEntry>, seal?: string): string {
  const file: IndexFile = {
    version: 1,
    ...(seal === undefined ? {} : { seal }),
    entries: Object.fromEntries(index),
  };
  const text = JSON.stringify(file);
  return `${text.slice(0, -1)},"checksum":"${sha256Hex(text)}"}`;
}

/** The end of an index that was cut off before its checksum was complete. */
const CUT_OFF_CHECKSUM = /,"checksum"(?::(?:"[0-9a-f]{0,63})?)?$/;

/**
 * Whether the entries that can still be read of a damaged index can be believed. A
 * checksum that does not match tells of damage, but not where. Without one the file
 * was cut off, or is alpha.1's, and then entries that look intact count.
 */
function canSalvage(raw: string): boolean {
  try {
    const file = (JSON.parse(raw) ?? {}) as object;
    return Object.keys(file).every((name) => name === "version" || name === "entries");
  } catch {
    return (
      !raw.includes('"checksum"') ||
      CUT_OFF_CHECKSUM.test(raw) ||
      hasValidChecksum(`${raw}}`) ||
      hasValidChecksum(`${raw}"}`)
    );
  }
}

function hasValidChecksum(raw: string): boolean {
  const suffix = CHECKSUM_SUFFIX.exec(raw);
  return suffix !== null && sha256Hex(`${raw.slice(0, suffix.index)}}`) === suffix[1];
}

/**
 * What a backup lists and an index that alpha.1 has written since does not, unless
 * alpha.1 dropped it because it had expired; that leaves its blob behind. Expired
 * entries count only if no entry survived: alpha.1 replaces a damaged index with an
 * empty one, and may have extended them before.
 */
function lostDigests(
  before: ReadonlyMap<string, IndexEntry>,
  index: ReadonlyMap<string, IndexEntry>,
  now: number,
): string[] {
  const entries = [...before.values()];
  const wasReplaced = !entries.some(
    ({ digest, storedAt }) => index.get(digest)?.storedAt === storedAt,
  );
  return entries
    .filter((entry) => !index.has(entry.digest))
    .filter((entry) => wasReplaced || isLiveIndexEntry(entry, now))
    .map(({ digest }) => digest);
}

function hasSameExpiries(
  a: ReadonlyMap<string, IndexEntry>,
  b: ReadonlyMap<string, IndexEntry>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [digest, entry] of a) {
    const other = b.get(digest);
    if (other === undefined || other.expiresAt !== entry.expiresAt) return false;
  }
  return true;
}

/**
 * Reads every valid entry of an index or its backup.
 *
 * - `verified`: the checksum matches, so nothing changed since it was written;
 * - `legacy`: valid, and exactly what alpha.1 writes, which has no checksum;
 * - `damaged`: anything else.
 */
function parseIndex(content: string): {
  readonly index: Map<string, IndexEntry>;
  readonly state: "verified" | "legacy" | "damaged";
  /** Only in a backup. */
  readonly seal?: string;
} {
  // An editor may add a line break or a byte order mark, which changes nothing.
  const raw = content.trim();
  const index = new Map<string, IndexEntry>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Truncated or overwritten in places: entries that are intact still count.
    for (const [, digest = "", text = ""] of raw.matchAll(SERIALIZED_ENTRY)) {
      try {
        const entry = parseUnverifiedEntry(digest, JSON.parse(text));
        if (entry !== undefined) index.set(digest, entry);
      } catch {
        // This entry is part of the damage.
      }
    }
    return { index, state: "damaged" };
  }
  const file = (parsed ?? {}) as { version?: unknown; entries?: unknown; seal?: unknown };
  const { version, entries, seal } = file;
  if (
    version !== 1 ||
    typeof entries !== "object" ||
    entries === null ||
    Array.isArray(entries)
  ) {
    return { index, state: "damaged" };
  }
  // A later version may add fields, which the checksum tells from damage.
  const isVerified = hasValidChecksum(raw);
  const parseEntry = isVerified ? parseIndexEntry : parseUnverifiedEntry;
  let isComplete = true;
  for (const [digest, value] of Object.entries(entries)) {
    const entry = isSha256Hex(digest) ? parseEntry(digest, value) : undefined;
    if (entry === undefined) isComplete = false;
    else index.set(digest, entry);
  }
  if (isComplete && isVerified) {
    return { index, state: "verified", ...(typeof seal === "string" ? { seal } : {}) };
  }
  const isLegacy = isComplete && Object.keys(file).length === 2;
  return { index, state: isLegacy ? "legacy" : "damaged" };
}

/** Refuses a field we do not know, which could be a damaged `expiresAt`. */
function parseUnverifiedEntry(digest: string, value: unknown): IndexEntry | undefined {
  const entry = parseIndexEntry(digest, value);
  return entry !== undefined &&
    Object.keys(value as object).every((name) => ENTRY_FIELDS.has(name))
    ? entry
    : undefined;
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
