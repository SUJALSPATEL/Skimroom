import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  link,
  lstat,
  open,
  readFile,
  readdir,
  readlink,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import type { Socket } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";

import { ContentStorageError } from "./content-store.js";

/*
 * Cross-process lock for a durable store directory
 * =================================================
 *
 * `store.lock` exists while a process mutates the store and names its owner.
 * Node offers no lock that the operating system releases when a process dies, so
 * a killed owner leaves the file behind and somebody else has to take it over.
 * That takeover is the hard part: "read the lock, see that its owner is dead,
 * delete it" can delete the lock of a process that took over in between, because
 * the filesystem has no "delete only if it still contains X".
 *
 * Taking over an abandoned lock with token T
 * ------------------------------------------
 * 1. Create the guard `staging/reclaim-<T>-0` exclusively. Only the guard's owner may
 *    replace a lock that holds T.
 * 2. Read the lock again. If it no longer holds T, somebody finished the job.
 * 3. Rename a complete lock record of our own over it. The lock is never absent,
 *    so nobody can slip in between a delete and a create.
 *
 * Why step 3 cannot hit a live lock: the lock holds T after step 1. From then on
 * only T's owner (dead) or the guard's owner (us) could change it.
 *
 * The guard can be abandoned too. It is never deleted to be taken over, which
 * would only move the same race: the next process creates `reclaim-<T>-1`
 * exclusively, and so on. The right to act passes on by creating files, which is
 * atomic, and only from a dead process. Guards are deleted by their live owner
 * when it stops acting, or by a lock owner once the lock no longer holds T.
 * Tokens are never reused, so a process that wakes up late and wins an obsolete
 * guard fails step 2.
 *
 * Releasing
 * ---------
 * The owner deletes the lock. If that keeps failing, because another program has
 * the file open, the owner marks it as released through a handle on which it has
 * checked its token, and anybody may take the lock over at once. If marking fails
 * too, the owner tries again in the background until it works or it exits. Until
 * then the lock stays held, and others time out: that is the only safe answer.
 *
 * What counts as abandoned
 * ------------------------
 * A lock marked as released is. Otherwise an owner on this host must be proven
 * dead: its PID is gone, is a zombie, or belongs to a process created after the
 * last heartbeat (PID reuse). A process that is alive keeps its lock however slow
 * it is. Only when nothing can be proven (another host or container, an unreadable record, a PID that cannot be
 * inspected) does a missing heartbeat decide, and that can be wrong: the owner
 * may be suspended and come back.
 *
 * What protects the index even then
 * ---------------------------------
 * An owner stages every file under a name containing its token, then checks that
 * it still owns the lock, then renames the file into place. Every new owner
 * deletes the staged files of all other tokens before it reads anything. So when
 * a former owner's check succeeded, its staged file existed before the takeover:
 * either its rename also happened first and the new owner reads the result, or
 * the file is gone and the rename fails. The former owner then starts over with
 * the lock. No index update is lost, whoever was wrong about being abandoned.
 *
 * What is left
 * ------------
 * - Deleting a blob cannot be staged. A process that loses its lock exactly
 *   between its ownership check and the `unlink` can still delete one blob that
 *   was stored again in the meantime. An owner can lose its lock because it was
 *   wrongly presumed dead (never one on this host whose PID can be inspected),
 *   because of the gap in the next point, or to alpha.1 during the upgrade.
 * - `release()` checks its token and then deletes the lock file, with a gap in
 *   between. A former owner that was wrongly presumed dead and is suspended in
 *   that gap deletes the live lock of the new owner when it continues. A third
 *   process can then acquire the lock while the second still works. The index
 *   stays protected by staging, as described above. That the second owner, which
 *   was never presumed dead itself, can now hit the blob window of the previous
 *   point follows from reasoning; no test covers it. Marking a lock as released
 *   does not have this gap.
 * - Two machines with the same host name that share a store count as one host. A
 *   record of the other machine with a fresh heartbeat, whose PID does not exist
 *   on this one, is taken over at once. alpha.1 does the same.
 * - Skimroom 0.1.0-alpha.1 follows none of this: it can delete a lock that was just
 *   taken over, and it commits without checking. We notice before every attempt to
 *   commit that the lock is gone and start over, but the moment between that check
 *   and the rename stays open, because alpha.1 does not delete our staged files: a
 *   write that it acknowledged in that moment is lost. It can only do so until the
 *   store is upgraded; see `store-format.ts`.
 */

/** On-disk lock record. Readers ignore fields they do not know. */
interface LockRecord {
  readonly pid: number;
  readonly host: string;
  readonly token: string;
  /** Epoch milliseconds of the last heartbeat. */
  readonly heartbeatAt: number;
  /** Where `pid` is meaningful on `host`; absent in 0.1.0-alpha.1 records. */
  readonly scope?: string;
}

/** What a lock or guard file contained at one moment. */
interface Observation {
  readonly path: string;
  /** Identifies the ownership, not the heartbeat; safe in a file name. */
  readonly key: string;
  /** Changes with every heartbeat. */
  readonly fingerprint: string;
  readonly record: LockRecord | undefined;
  readonly modifiedAt: number;
}

/** Whether the process now using a PID is the one that wrote a lock record. */
export type OwnerState = "running" | "gone" | "unknown";

/** Resolves with an answer worth remembering; rejects if there was no time for one. */
export type InspectOwner = (pid: number, heartbeatAt: number) => Promise<OwnerState>;

export interface StoreLockOptions {
  readonly root: string;
  /** For files of this version: drafts, guards, and everything owners stage. */
  readonly stagingDirectory: string;
  /**
   * Where alpha.1 owners stage, in a store that is not upgraded yet; no directory
   * otherwise. Changed only to clear up after one that died.
   */
  readonly legacyDirectory: string;
  readonly timeoutMs: number;
  readonly staleMs: number;
  /** Overrides how a PID in use is inspected. For tests. */
  readonly inspectOwner?: InspectOwner;
}

export interface AcquireOptions {
  /** `performance.now()` when the caller asked for the lock. */
  readonly requestedAt?: number;
  /** Overrides the configured timeout. */
  readonly timeoutMs?: number;
}

/** The lock was taken over; nothing was committed and the caller may retry. */
export class StoreLockLostError extends ContentStorageError {
  override readonly name = "StoreLockLostError";

  constructor() {
    super("The storage lock was taken over by another process");
  }
}

const LOCK_FILE = "store.lock";
/**
 * Heartbeat of a lock whose owner is done but could not delete the file. Every
 * version reads it as abandoned; alpha.1 sees a heartbeat that is decades old.
 */
const RELEASED_HEARTBEAT = 0;
const MAX_RELEASE_RETRY_MS = 5_000;
const HEARTBEAT_INTERVAL_MS = 5_000;
const INITIAL_POLL_MS = 5;
const MAX_POLL_MS = 50;
/**
 * An old heartbeat must also stay unchanged this long while we watch. After a
 * suspend every heartbeat looks old until its owner's timer has fired again.
 */
const CONFIRM_STALE_MS = 1_000;
/** Without any way to identify the owner, wait this many times longer. */
const UNKNOWN_OWNER_FACTOR = 10;
/** Creation times this close after a heartbeat are too imprecise to decide. */
const CREATION_TOLERANCE_MS = 1_000;
const OWNER_CACHE_MS = 30_000;
const OWNER_QUERY_TIMEOUT_MS = 10_000;
const TRANSIENT_ATTEMPTS = 8;
const MAX_RETRY_DELAY_MS = 70;
/** Temporary files that only a lock owner creates, in this version and alpha.1. */
const STAGED_FILE = /^\d+-([0-9a-f]{32})(?:-[0-9a-f]{16})?$/;
const GUARD_FILE = /^reclaim-([0-9a-f]{32})-\d+$/;

/** Tokens this process gave up but could not mark as released yet. */
const unreleasedTokens = new Set<string>();

export function errorCode(error: unknown): string | undefined {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Keeps the event loop alive: somebody is awaiting the operation behind it. */
export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Windows reports these for a moment while another process, or a virus scanner,
 * has the file open, or while a deleted file still has open handles.
 */
export function isTransient(error: unknown): boolean {
  const code = errorCode(error);
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

/**
 * Runs a filesystem call again when it fails transiently, up to `maxAttempts` times
 * and until `deadline`. At least one of them must be finite.
 */
export async function retryTransient<T>(
  operation: () => Promise<T>,
  deadline = Number.POSITIVE_INFINITY,
  maxAttempts = TRANSIENT_ATTEMPTS,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const delay = Math.min(10 * attempt, MAX_RETRY_DELAY_MS);
      if (
        !isTransient(error) ||
        attempt >= maxAttempts ||
        performance.now() + delay > deadline
      ) {
        throw error;
      }
      await pause(delay);
    }
  }
}

async function unlinkIfPresent(path: string, deadline?: number): Promise<boolean> {
  try {
    await retryTransient(() => unlink(path), deadline);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

/** Empty if the path does not exist or is no directory. */
async function listDirectory(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
}

function shortHash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 32);
}

/** Tokens read from disk are untrusted, so only their hash becomes a file name. */
function tokenKey(token: string): string {
  return shortHash(`token:${token}`);
}

/** Ownership of the store lock, valid until `release()` or a takeover. */
export class HeldLock {
  private readonly heartbeat: NodeJS.Timeout;
  private beating: Promise<void> = Promise.resolve();

  constructor(
    private readonly path: string,
    private readonly stagingDirectory: string,
    private readonly token: string,
    private readonly scope: string,
    /** Files of interrupted writes removed when the lock was acquired. */
    readonly sweptFiles: number,
    heartbeatMs: number,
  ) {
    // A timer, not progress, drives the heartbeat: one slow write is not a crash.
    this.heartbeat = setInterval(() => {
      this.beating = this.beating.then(() => this.beat());
    }, heartbeatMs);
    this.heartbeat.unref();
  }

  /** Path for a file that will be renamed into place under this lock. */
  stagingPath(): string {
    const suffix = randomBytes(8).toString("hex");
    return join(this.stagingDirectory, `${String(process.pid)}-${this.token}-${suffix}`);
  }

  /** Must directly precede every destructive step; see the protocol above. */
  async assertOwned(): Promise<void> {
    let owned: boolean;
    try {
      owned = await retryTransient(() => this.isOwned());
    } catch (error) {
      throw new ContentStorageError(
        `Cannot verify the storage lock: ${errorMessage(error)}`,
        error,
      );
    }
    if (!owned) throw new StoreLockLostError();
  }

  async release(): Promise<void> {
    clearInterval(this.heartbeat);
    await this.beating;
    try {
      // Checked again before every attempt, to keep the gap between them short.
      await retryTransient(async () => {
        if (await this.isOwned()) await unlink(this.path);
      });
    } catch {
      await relinquish(this.path, this.token, this.scope);
    }
  }

  private async isOwned(): Promise<boolean> {
    try {
      const record = parseLockRecord(await readFile(this.path, "utf8"));
      return record?.token === this.token && record.heartbeatAt !== RELEASED_HEARTBEAT;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      throw error;
    }
  }

  private async beat(): Promise<void> {
    try {
      await rewriteOwnRecord(this.path, this.token, lockRecord(this.token, this.scope));
    } catch {
      // The next beat tries again.
    }
  }
}

/**
 * Replaces the content of a lock or guard file if it still holds `token`. The
 * handle stays bound to the file whose token was checked, so this never touches
 * the record of a process that has taken over: that one is a different file.
 */
async function rewriteOwnRecord(
  path: string,
  token: string,
  next: string,
): Promise<void> {
  const handle = await open(path, "r+");
  try {
    const current = await handle.readFile("utf8");
    if (parseLockRecord(current)?.token === token && current.length === next.length) {
      await handle.write(next, 0, "utf8");
    }
  } finally {
    await handle.close();
  }
}

/**
 * Gives up a file that could not be deleted, by marking it as released. Until
 * that works it is tried again in the background, for as long as this process
 * runs but without keeping it running; after its exit the PID is dead instead.
 * It never deletes the path: by then the file there may belong to somebody else.
 */
async function relinquish(
  path: string,
  token: string,
  scope: string,
  retryMs = 100,
): Promise<void> {
  try {
    await rewriteOwnRecord(path, token, lockRecord(token, scope, RELEASED_HEARTBEAT));
    unreleasedTokens.delete(token);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      unreleasedTokens.delete(token);
      return;
    }
    // This process may already take the file over; others have to wait.
    unreleasedTokens.add(token);
    const nextRetryMs = Math.min(retryMs * 2, MAX_RELEASE_RETRY_MS);
    setTimeout(() => {
      void relinquish(path, token, scope, nextRetryMs);
    }, retryMs).unref();
  }
}

/** Acquires, and when necessary takes over, the lock of one store directory. */
export class StoreLock {
  private readonly path: string;
  private readonly inspector: OwnerInspector;
  private readonly unchangedSince = new Map<
    string,
    { readonly fingerprint: string; readonly since: number }
  >();
  /** The last wait that ended in a timeout. */
  private timedOut: { readonly from: number; readonly to: number } | undefined;

  constructor(private readonly options: StoreLockOptions) {
    this.path = join(options.root, LOCK_FILE);
    this.inspector =
      options.inspectOwner === undefined
        ? sharedInspector
        : new OwnerInspector(options.inspectOwner);
  }

  /**
   * Waits at most the timeout for everything together: polling, inspecting an
   * owner and taking over. Single filesystem calls cannot be interrupted, and the
   * attempt under way at the deadline still cleans up after itself.
   */
  async acquire(options: AcquireOptions = {}): Promise<HeldLock> {
    const timeoutMs = options.timeoutMs ?? this.options.timeoutMs;
    const startedAt = this.waitingSince(options.requestedAt);
    const deadline = startedAt + timeoutMs;
    const token = randomBytes(16).toString("hex");
    const scope = await processScope();
    let delay = INITIAL_POLL_MS;
    for (;;) {
      let blockedBy: unknown;
      try {
        const seen = await this.observe(this.path);
        const acquired =
          seen === undefined
            ? await this.createExclusively(this.path, lockRecord(token, scope))
            : (await this.isAbandoned(seen, scope, deadline)) &&
              (await this.takeOver(seen, token, scope, deadline));
        if (acquired) return await this.enter(token, scope, deadline);
      } catch (error) {
        if (!isTransient(error)) {
          if (error instanceof ContentStorageError) throw error;
          throw new ContentStorageError(
            `Cannot acquire the storage lock: ${errorMessage(error)}`,
            error,
          );
        }
        blockedBy = error;
      }
      const now = performance.now();
      if (now >= deadline) {
        if (options.timeoutMs === undefined) {
          this.timedOut = { from: startedAt, to: now };
        }
        const reason = blockedBy === undefined ? "" : `: ${errorMessage(blockedBy)}`;
        throw new ContentStorageError(
          `Timed out after ${String(timeoutMs)} ms waiting for the storage lock ${this.path}${reason}`,
          blockedBy,
        );
      }
      await pause(Math.min(delay, deadline - now));
      delay = Math.min(delay * 2, MAX_POLL_MS);
    }
  }

  /**
   * Operations queued behind one that timed out have already waited for the same
   * lock. Counting that time makes a batch fail after one timeout, not one each.
   */
  private waitingSince(requestedAt: number | undefined): number {
    if (
      requestedAt !== undefined &&
      this.timedOut !== undefined &&
      requestedAt < this.timedOut.to
    ) {
      return Math.max(requestedAt, this.timedOut.from);
    }
    return performance.now();
  }

  /** Finishes an acquisition by cutting off every former owner. */
  private async enter(token: string, scope: string, deadline: number): Promise<HeldLock> {
    this.unchangedSince.clear();
    let swept = 0;
    let failure: unknown;
    try {
      swept = await this.sweepFormerOwners(token, deadline);
    } catch (error) {
      failure = error;
    }
    const interval = Math.min(
      HEARTBEAT_INTERVAL_MS,
      Math.max(10, this.options.staleMs / 3),
    );
    const lock = new HeldLock(
      this.path,
      this.options.stagingDirectory,
      token,
      scope,
      swept,
      interval,
    );
    if (failure !== undefined) {
      await lock.release();
      throw new ContentStorageError(
        `Cannot clear interrupted writes in ${this.options.stagingDirectory}: ${errorMessage(failure)}`,
        failure,
      );
    }
    return lock;
  }

  /** Must complete before the new owner reads any state; see the protocol above. */
  private async sweepFormerOwners(token: string, deadline: number): Promise<number> {
    let swept = 0;
    for (const directory of [
      this.options.stagingDirectory,
      this.options.legacyDirectory,
    ]) {
      for (const name of await listDirectory(directory)) {
        const path = join(directory, name);
        const stagedBy = STAGED_FILE.exec(name)?.[1];
        if (stagedBy !== undefined && stagedBy !== token) {
          const info = await lstat(path).catch(() => undefined);
          if (info?.isFile() === true && (await unlinkIfPresent(path, deadline))) {
            swept += 1;
          }
        }
        const guardFor = GUARD_FILE.exec(name)?.[1];
        if (guardFor !== undefined && guardFor !== tokenKey(token)) {
          await unlinkIfPresent(path, deadline).catch(() => undefined);
        }
      }
    }
    return swept;
  }

  /** Replaces the abandoned lock `seen`. False when somebody else is on it. */
  private async takeOver(
    seen: Observation,
    token: string,
    scope: string,
    deadline: number,
  ): Promise<boolean> {
    const guard = await this.claimGuard(seen.key, scope, deadline);
    if (guard === undefined) return false;
    const replacement = join(this.options.stagingDirectory, `lock-${token}`);
    try {
      await writeFile(replacement, lockRecord(token, scope), { flag: "wx", mode: 0o600 });
      return await retryTransient(async () => {
        if ((await this.observe(this.path))?.key !== seen.key) return false;
        await rename(replacement, this.path);
        return true;
      }, deadline);
    } finally {
      await unlinkIfPresent(replacement).catch(() => undefined);
      await unlinkIfPresent(guard.path).catch(() =>
        relinquish(guard.path, guard.token, scope),
      );
    }
  }

  /** The sole right to replace the lock identified by `key`, or undefined. */
  private async claimGuard(
    key: string,
    scope: string,
    deadline: number,
  ): Promise<{ readonly path: string; readonly token: string } | undefined> {
    for (let generation = 0; ; generation += 1) {
      const path = join(
        this.options.stagingDirectory,
        `reclaim-${key}-${String(generation)}`,
      );
      const token = randomBytes(16).toString("hex");
      if (await this.createExclusively(path, lockRecord(token, scope))) {
        return { path, token };
      }
      const holder = await this.observe(path);
      // Never step over a guard whose owner may still act.
      if (holder === undefined || !(await this.isAbandoned(holder, scope, deadline))) {
        return undefined;
      }
    }
  }

  /**
   * Creates `path` with its complete content, or returns false if it exists.
   * Linking a finished file means a crash cannot leave a partial record.
   */
  private async createExclusively(path: string, content: string): Promise<boolean> {
    const draft = join(
      this.options.stagingDirectory,
      `lock-${randomBytes(16).toString("hex")}`,
    );
    try {
      await writeFile(draft, content, { flag: "wx", mode: 0o600 });
      await link(draft, path);
      return true;
    } catch (error) {
      if (errorCode(error) === "EEXIST") return false;
      // No hard links here (FAT, some network and FUSE filesystems), or a
      // concurrent prune removed the draft: create the file in place instead.
    } finally {
      await unlinkIfPresent(draft).catch(() => undefined);
    }
    try {
      const handle = await open(path, "wx", 0o600);
      try {
        await handle.writeFile(content, "utf8");
      } catch (error) {
        await handle.close();
        await unlinkIfPresent(path);
        throw error;
      }
      await handle.close();
      return true;
    } catch (error) {
      if (errorCode(error) === "EEXIST") return false;
      throw error;
    }
  }

  private async observe(path: string): Promise<Observation | undefined> {
    try {
      const info = await lstat(path, { bigint: true });
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new ContentStorageError(
          "Storage lock path is not a regular file (symlinks are not allowed)",
        );
      }
      const raw = await readFile(path, "utf8");
      const record = parseLockRecord(raw);
      const identity = `file:${String(info.ino)}:${String(info.mtimeNs)}:${raw}`;
      return {
        path,
        key: record === undefined ? shortHash(identity) : tokenKey(record.token),
        fingerprint: record === undefined ? identity : raw,
        record,
        modifiedAt: Number(info.mtimeMs),
      };
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      throw error;
    }
  }

  private async isAbandoned(
    seen: Observation,
    scope: string,
    deadline: number,
  ): Promise<boolean> {
    const { record } = seen;
    const silentFor = this.unchangedFor(seen);
    const age = Date.now() - (record?.heartbeatAt ?? seen.modifiedAt);
    // Watching it ourselves also covers timestamps from a clock that is ahead.
    const isSilent = (limit: number): boolean =>
      silentFor > limit ||
      (age > limit && silentFor >= Math.min(CONFIRM_STALE_MS, this.options.staleMs));

    if (record !== undefined) {
      if (record.heartbeatAt === RELEASED_HEARTBEAT) return true;
      if (unreleasedTokens.has(record.token)) return true;
      // Records without a scope come from alpha.1, which compared only the host.
      if (record.host === hostname() && (record.scope ?? scope) === scope) {
        if (!isProcessAlive(record.pid)) return true;
        if (!isSilent(this.options.staleMs)) return false;
        const owner = await this.inspector.ask(record.pid, record.heartbeatAt, deadline);
        if (owner !== "unknown") return owner === "gone";
        return isSilent(this.options.staleMs * UNKNOWN_OWNER_FACTOR);
      }
    }
    return isSilent(this.options.staleMs);
  }

  /** Milliseconds on the monotonic clock that this instance saw no heartbeat. */
  private unchangedFor(seen: Observation): number {
    const now = performance.now();
    const known = this.unchangedSince.get(seen.path);
    if (known?.fingerprint === seen.fingerprint) return now - known.since;
    this.unchangedSince.set(seen.path, { fingerprint: seen.fingerprint, since: now });
    return 0;
  }
}

function lockRecord(token: string, scope: string, heartbeatAt = Date.now()): string {
  const record: LockRecord = {
    pid: process.pid,
    host: hostname(),
    token,
    heartbeatAt,
    scope,
  };
  // Padded with JSON whitespace, so rewriting a record never changes its length. A
  // record torn by a crash halfway is unreadable and handled like any other.
  const digits = String(heartbeatAt);
  return JSON.stringify(record).replace(
    `"heartbeatAt":${digits}`,
    `"heartbeatAt":${digits.padEnd(13)}`,
  );
}

function parseLockRecord(raw: string): LockRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { pid, host, token, heartbeatAt, scope } = parsed as Record<string, unknown>;
  if (
    typeof pid !== "number" ||
    !Number.isInteger(pid) ||
    typeof host !== "string" ||
    typeof token !== "string" ||
    typeof heartbeatAt !== "number" ||
    !Number.isFinite(heartbeatAt)
  ) {
    return undefined;
  }
  return {
    pid,
    host,
    token,
    heartbeatAt,
    ...(typeof scope === "string" ? { scope } : {}),
  };
}

let scopePromise: Promise<string> | undefined;

/**
 * Containers and WSL can share a host name with processes whose PIDs they cannot
 * see. A PID only proves something within the same namespace.
 */
function processScope(): Promise<string> {
  scopePromise ??=
    process.platform === "linux"
      ? readlink("/proc/self/ns/pid").then(
          (namespace) => `linux:${namespace}`,
          () => "linux",
        )
      : Promise.resolve(process.platform);
  return scopePromise;
}

function isProcessAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return errorCode(error) === "EPERM";
  }
}

/**
 * Asks about owners without making anybody wait past their deadline. An
 * inspection continues in the background after a caller gave up on it, so even
 * repeated short waits get an answer in the end.
 */
class OwnerInspector {
  private readonly pending = new Map<string, Promise<OwnerState>>();
  private answer:
    { readonly key: string; readonly state: OwnerState; readonly at: number } | undefined;

  constructor(private readonly inspect: InspectOwner) {}

  async ask(pid: number, heartbeatAt: number, deadline: number): Promise<OwnerState> {
    const key = `${String(pid)}:${String(heartbeatAt)}`;
    if (this.answer?.key === key && performance.now() - this.answer.at < OWNER_CACHE_MS) {
      return this.answer.state;
    }
    let inspection = this.pending.get(key);
    if (inspection === undefined) {
      inspection = this.start(key, pid, heartbeatAt);
      this.pending.set(key, inspection);
    }
    let timer: NodeJS.Timeout | undefined;
    const cutShort = new Promise<OwnerState>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, deadline - performance.now()), "unknown");
    });
    try {
      return await Promise.race([inspection, cutShort]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async start(
    key: string,
    pid: number,
    heartbeatAt: number,
  ): Promise<OwnerState> {
    try {
      const state = await this.inspect(pid, heartbeatAt);
      this.answer = { key, state, at: performance.now() };
      return state;
    } catch {
      // It ran out of time, which says nothing about the owner: ask again later.
      return "unknown";
    } finally {
      this.pending.delete(key);
    }
  }
}

/**
 * Tells a silent owner from an unrelated process that was given its PID. The
 * owner existed when it wrote its last heartbeat, and its PID could only be
 * reused after that, so comparing with the creation time decides it.
 */
async function inspectOwner(pid: number, heartbeatAt: number): Promise<OwnerState> {
  let createdAt: number | "exited";
  try {
    createdAt = await processCreatedAt(pid);
  } catch (error) {
    if (error instanceof QueryTimeoutError) throw error;
    // Inspection is not possible here.
    return "unknown";
  }
  if (createdAt === "exited" || createdAt > heartbeatAt + CREATION_TOLERANCE_MS) {
    return "gone";
  }
  return createdAt <= heartbeatAt ? "running" : "unknown";
}

const sharedInspector = new OwnerInspector(inspectOwner);

class QueryTimeoutError extends Error {}

/** Output of a system command that never keeps this process from exiting. */
function query(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { env, windowsHide: true }, (error, stdout) => {
      clearTimeout(timer);
      if (error === null) resolve(stdout);
      else reject(new Error(`${command} failed`, { cause: error }));
    });
    // Not the `timeout` option of execFile: its timer would delay our exit.
    const timer = setTimeout(() => {
      reject(new QueryTimeoutError());
      child.kill();
    }, OWNER_QUERY_TIMEOUT_MS);
    timer.unref();
    child.unref();
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      (stream as Partial<Socket> | null)?.unref?.();
    }
  });
}

/** State and creation time, in clock ticks since boot, from `/proc`. */
async function linuxProcessStat(id: string): Promise<[string | undefined, number]> {
  const stat = await readFile(`/proc/${id}/stat`, "utf8");
  // The command name is in parentheses and may itself contain anything.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return [fields[0], Number(fields[19])];
}

/** Creation time in epoch milliseconds, or `exited` for an unreaped zombie. */
async function processCreatedAt(pid: number): Promise<number | "exited"> {
  const id = String(pid);
  if (process.platform === "linux") {
    const [state, ticks] = await linuxProcessStat(id);
    if (state === "Z" || state === "X") return "exited";
    // Relative to this process, because containers may virtualize /proc/uptime.
    // Both estimates of our own creation can only be too late, never too early.
    const [, ownTicks] = await linuxProcessStat("self");
    const ownCreatedAt = Math.min(
      performance.timeOrigin,
      Date.now() - process.uptime() * 1_000,
    );
    // User space always sees 100 clock ticks per second.
    return ownCreatedAt + (ticks - ownTicks) * 10;
  }
  if (process.platform === "win32") {
    const powershell = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    // Get-Process is fast but may not read processes of other users.
    const script =
      `$t = (Get-Process -Id ${id} -ErrorAction Stop).StartTime; ` +
      `if (-not $t) { $t = (Get-CimInstance Win32_Process -Filter 'ProcessId=${id}').CreationDate }; ` +
      "([DateTimeOffset]$t).ToUnixTimeMilliseconds()";
    const stdout = await query(powershell, [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script,
    ]);
    return stdout.trim() === "" ? Number.NaN : Number(stdout);
  }
  const stdout = await query("ps", ["-o", "stat=,lstart=", "-p", id], {
    ...process.env,
    LC_ALL: "C",
    TZ: "UTC",
  });
  const [, state = "", createdAt = ""] = /^\s*(\S+)\s+(.+?)\s*$/.exec(stdout) ?? [];
  if (state.startsWith("Z")) return "exited";
  return Date.parse(`${createdAt} UTC`);
}
