# ADR 0003: Durable content storage

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

[ADR 0002](0002-reversible-optimization.md) defined a content-addressed `ContentStore` interface
and shipped `InMemoryContentStore`. The in-memory store is process-local: originals retained for
reversible strategies disappear on exit, so a `skimroom://v1/<sha256>` reference embedded in
previous output stops resolving as soon as the process ends. Reversible optimization is only
trustworthy across restarts if references keep resolving across restarts.

Requirements for a durable adapter:

- Persistent original-content storage, content-addressed deduplication, stable references.
- Integrity verification on read; typed errors for missing, expired, and corrupt content.
- Persistent metadata for TTL and LRU recency; configurable count and byte limits with LRU
  eviction; safe cleanup of expired entries.
- Crash safety: a partial write must never be visible as a valid entry.
- Safe concurrent access, including across processes sharing one directory.
- Safe filesystem handling: no path traversal from references, refuse symlinks planted inside
  the store, explicit storage location, no writes outside the configured directory.
- Works identically on Windows and Linux, on Node.js 22 and 24, with minimal runtime
  dependencies.
- Retrieval references stable consistent with the existing `ContentStore` semantics so the engine and SDK
  need no new concepts.

## Options considered

### 1. Filesystem content-addressed store (chosen)

Blobs at `<dir>/blobs/<aa>/<sha256>`, metadata in `<dir>/index.json`, temporary files in
`<dir>/tmp/`, and a lock file at `<dir>/store.lock`. Everything uses `node:fs/promises`,
`node:path`, `node:crypto`, and `node:os`.

### 2. SQLite

Better transactional guarantees and indexed queries out of the box, but:

- `node:sqlite` is still experimental in Node 22 and 24, emits an experimental warning, and its
  availability and API have shifted across releases; a runtime dependency on it would raise the
  supported Node floor or make behaviour version-dependent.
- `better-sqlite3` is a native addon requiring prebuilt binaries or a compiler toolchain. That
  breaks the "install and run anywhere" property on Windows and in CI on both LTS lines, and
  adds a runtime dependency to a package that currently has none.
- A blob-in-SQLite schema can accidentally store large payloads inline, duplicating bytes in
  WAL files and complicating byte accounting; a row-per-blob schema re-implements filesystem
  mechanics behind SQL anyway.

### 3. Third-party key–value stores (LMDB, RocksDB, LevelDB wrappers)

Native or large dependencies for a workload (write-once blobs, small metadata) that does not
need an embedded database engine. Rejected on the same dependency and portability grounds.

## Decision

Implement `DurableContentStore` on the filesystem, using only Node.js built-ins, with these
invariants:

### Layout and content addressing

- The reference format is unchanged: `skimroom://v1/<sha256>`. The store derives paths only from
  a validated 64-character lowercase hex digest, so no reference can contain a path separator,
  drive letter, or `..` segment; a defensive containment check backs this up.
- Each distinct content is stored once. Re-`put` of live content updates recency (and expiry if
  a TTL is supplied) and reports `deduplicated: true`. No manifest or reference indirection is
  needed: the digest is the address.

### Crash consistency and atomic writes

- Blob and index writes go to a fresh file in `tmp/` (created with `wx`, mode `0600`), are
  `fsync`ed, then published with `rename`, which is atomic on both NTFS and POSIX filesystems.
  A crash leaves either the old file or the complete new one, never a partial write.
- Blobs are published before the index references them. Orphaned blobs are harmless and are
  reclaimed by `prune()`; an index entry pointing at a missing blob would be a broken reference.
- On eviction the index is written before the evicted blobs are unlinked, so an eviction that
  races a crash leaves an orphan, not a dangling reference.
- Every read re-hashes the stored bytes and compares against the reference digest. Corrupt
  blobs raise `ContentIntegrityError` and are deleted with their index entry; they are never
  served.
- An unreadable or malformed index is treated as corrupt: reads report empty state, and the next
  mutation writes a fresh index. Previously written blobs become orphans and are reclaimable.

### Metadata, TTL, and LRU eviction

- `index.json` records `{ digest, bytes, storedAt, lastAccessedAt, expiresAt? }` per entry, plus
  a schema version. Format versions other than 1 are treated as corrupt rather than guessed.
- Expired entries are reported as `ContentExpiredError` by `get`, excluded from `has`, `size`,
  and `bytes`, and physically removed when `get` observes them or when `prune()` runs.
- Recency (`lastAccessedAt`) is persisted on read so LRU order survives restarts. The write is
  best-effort on reads: a failed touch never fails a successful retrieval.
- `maxEntries`, `maxBytes`, `maxEntryBytes`, and `defaultTtlMs` have the same meaning and
  validation as `InMemoryContentStore` (shared validation in `storage/capacity.ts`). A `put`
  that would exceed the aggregate byte cap evicts least-recently-used entries until the new
  entry fits; an entry that cannot fit even alone is rejected with `ContentLimitError` before
  any mutation.

### Concurrency

- One lock file per store directory, acquired with `open(..., "wx")` (atomic `O_CREAT|O_EXCL`).
  All mutations, and the read-path repairs/touches, hold it. Operations within one process
  also chain on a promise queue, so they never contend with themselves.
- The lock carries `{ pid, host, token, heartbeatAt }`. Long operations refresh
  `heartbeatAt` atomically. A waiter reclaims a lock with no heartbeat for `staleLockMs`, or one
  whose owning process on the same host is gone, and a holder only deletes its own token.
- Readers (`get`, `has`) do not take the lock, so reads scale independently; they rely on
  atomic renames for consistency and repair corruption under the lock afterwards.
- Lock waits time out with a typed `ContentStorageError`.

### Storage isolation and safety

- The directory is explicit and nothing is written outside it. It is created on first use;
  `initialize()` validates the path eagerly. Construction performs no I/O.
- Inside the store, a symlink at any managed path (`blobs/`, `blobs/<aa>/`, a blob, `index.json`,
  `store.lock`, `tmp/`) is refused rather than followed; on POSIX, blob reads additionally use
  `O_NOFOLLOW`. A symlinked or junctioned storage root itself is allowed when it resolves to a
  directory, so users can place the store on another volume.
- Refusing to operate on a non-regular blob path means a planted link or directory is never
  unlinked or overwritten.
- Files are created with owner-only permissions (`0600`) on POSIX; Windows inherits the user
  profile's ACLs. Original content may be sensitive, so README and option docs recommend a
  dedicated directory and describe retention limits and cleanup.

### Public interface

- `DurableContentStore` implements the existing `ContentStore` interface unchanged. No engine
  change was required. Construction takes `{ directory, maxEntries?, maxBytes?, maxEntryBytes?,
defaultTtlMs?, now?, lockTimeoutMs?, staleLockMs? }`.
- New typed error `ContentStorageError` (`code: "storage-failure"`) carries the underlying cause;
  `retrieveOriginal` maps it to `OriginalRetrievalError` with code `storage-failure`.
- Persistence is never implicit: the default SDK configuration still has no store, and durable
  persistence happens only when the caller passes a store configured with an explicit directory
  to `createSkimroom` / `createOptimizer`.
- Extra store-specific operations beyond the interface: `initialize()`, `prune()`, `size()`,
  `bytes()`, and a `directory` getter.

## Consequences

- **Positive:** zero new runtime dependencies and no native build step; identical behaviour on
  Node 22 and 24, Windows and Linux. Reversible strategies stay reversible across process
  restarts when configured with a durable store.
- **Cost:** `index.json` is rewritten in full on each mutation, so write cost grows with the
  entry count (default cap 1,000 entries means a small JSON document; typically well under a
  millisecond). If entry counts grow large, an append-only journal or a segmented index can
  replace it without changing the public contract.
- **Cost:** each mutation fsyncs a blob and an index, so durable writes are slower than the
  in-memory store by design. Benchmarks report both so the trade-off is visible.
- **Cost:** readers rely on atomic rename and best-effort repair rather than locking; a reader
  racing an eviction can see a missing blob and receive `ContentNotFoundError`, which is a
  correct outcome for an evicted entry.
- **Limitation:** the store is single-writer and local-filesystem only; network filesystems
  with weak rename/locking semantics are not supported. `prune()` after an index corruption
  reclaims orphaned blobs, but references issued before the corruption are lost.

## Addendum: measured index scalability (2026-12-17)

`benchmark/storage-scalability.bench.ts` measured the single-index design at 100, 1,000, and
10,000 entries (2,400-byte deterministic payloads, default durability, Node 24 on Windows 11;
full numbers in [docs/benchmarks.md](../benchmarks.md)). Summary:

| Entries | Unique put ms/op | Dup put ms/op | Get ms/op | Has ms/op | Open ms | Reopen get ms | Index KB | Index B/entry |
| ------: | ---------------: | ------------: | --------: | --------: | ------: | ------------: | -------: | ------------: |
|     100 |             16.5 |          13.1 |      19.0 |       3.2 |     4.9 |          20.6 |     20.9 |         214.3 |
|   1,000 |             21.1 |          20.8 |      32.2 |       8.1 |     9.4 |          36.6 |    209.0 |         214.0 |
|  10,000 |             56.0 |          89.0 |     135.0 |      48.2 |    40.1 |         140.9 |  2,089.9 |         214.0 |

The full index rewrite is the dominant cost, and it becomes clearly noticeable at 10,000
entries (tens to ~140 ms per operation). At the default `maxEntries` cap of 1,000 entries the
costs are modest (9–37 ms per operation, comparable to the blob `fsync` and rename already on
the write path), and the index stays ~214 bytes per entry with linear growth.

**Recommendation:** keep the single `index.json` design. A segmented or log-structured index is
not justified by these measurements at the supported default scale; it remains an internal
option behind the unchanged `ContentStore` interface if a concrete use case ever requires
durable stores with tens of thousands of live entries and low write/read latency.

## Amendment (0.1.0-alpha.2): crash recovery and index damage

This replaces the lock takeover and corrupt-index behaviour described above.

- **Takeover.** Deleting a stale lock could delete the lock another process had just taken, so two
  writers ran at once and overwrote each other's index. An abandoned lock is now replaced only under
  an exclusive guard, and every commit fails if its writer has lost the lock, so it starts over. The
  protocol and its remaining window are documented in `src/storage/store-lock.ts`.
- **Who counts as abandoned.** A holder on this host must be proven dead: its PID is gone, or was
  given to a newer process. Only holders that cannot be checked are judged by their heartbeat.
- **Release that cannot delete the lock.** `heartbeatAt: 0`, written in place after checking the
  token, marks a lock that was released but could not be deleted, so any process may take it over.
- **Index damage.** `index.backup.json` is written before the index and never records a later expiry
  than was committed. It replaces a damaged index. A missing index with blobs present counts as damage.
  The damaged file is copied to `index.damaged-<hash>.json`, and unlisted originals are not pruned.
- **Checksums.** The index and its backup end with a SHA-256 of their other bytes. Without it, damage
  that is still valid JSON, such as a changed digit in an expiry, was trusted and could bring expired
  content back. Nothing is taken from a file whose checksum does not match or is missing, not even
  entries that look intact, because a mismatch does not tell where the damage is. Checksums detect
  damage, not deliberate edits, and an older copy of a single file is still valid.
- **Expiry is a guarantee.** An original whose expiry cannot be established is refused with
  `ContentExpiryUnknownError` and kept on disk. When both index files are unusable, that means every
  original, including those without an expiry: which ones had none is unknown too.
- **One version per store.** 0.1.0-alpha.1 follows none of this: it could lose acknowledged writes, and
  replaces an index it cannot read with an empty one, so a higher index version would not have stopped
  it. It does check before every operation, and again under the lock, that `tmp` is a directory. The
  first locked operation of this version therefore writes the checksum and the backup, moves `tmp/`
  away, and puts a file there that states the store format (`src/storage/store-format.ts`). In that
  order, an index without a checksum always means damage once the file exists. A format or index
  version above the known one is refused without changing anything, so later versions can lock out this
  one in the same way. One gap is left: if an alpha.1 process deletes our lock during the upgrade, in
  the moment between our last ownership check and the rename, a write that it acknowledges right then
  is lost. That is why the upgrade instructions still say to close alpha.1 first.
- **Bounded retries.** Windows refuses to replace a file that another process has open. All commits of
  one operation share 2 seconds of retries. An operation that used them up fails, and later ones get
  0.03 seconds until one succeeds again, so a store that stays blocked does not delay every request.
  Recording that an original was read gets that short time too.
  A failed `put` keeps a log from being shortened; it never leads to a reference without an original.
