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
import { hostname } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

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
 * 1. Create the guard `tmp/reclaim-<T>-0` exclusively. Only the guard's owner may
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
 * What counts as abandoned
 * ------------------------
 * On this host the owner must be proven dead: its PID is gone, is a zombie, or
 * belongs to a process created after the last heartbeat (PID reuse). A process
 * that is alive keeps its lock however slow it is. Only when nothing can be
 * proven (another host or container, an unreadable record, a PID that cannot be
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
 * - Deleting a blob cannot be staged. A former owner that was wrongly presumed
 *   dead (never one on this host whose PID can be inspected) and that was
 *   suspended exactly between its ownership check and the `unlink` can still
 *   delete one blob that was stored again in the meantime.
 * - Skimroom 0.1.0-alpha.1 follows none of this. It can still delete a lock that
 *   was just taken over, and it commits without checking. This version notices
 *   that it lost the lock and starts over, but the moment between the check and
 *   the rename stays open while an alpha.1 process uses the same store.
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

export interface StoreLockOptions {
  readonly root: string;
  readonly tmpDirectory: string;
  readonly timeoutMs: number;
  readonly staleMs: number;
  /** Overrides how a PID in use is inspected. For tests. */
  readonly inspectOwner?: (pid: number, heartbeatAt: number) => Promise<OwnerState>;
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
/** Temporary files that only a lock owner creates, in this version and alpha.1. */
const STAGED_FILE = /^\d+-([0-9a-f]{32})(?:-[0-9a-f]{16})?$/;
const GUARD_FILE = /^reclaim-([0-9a-f]{32})-\d+$/;

/** Tokens this process failed to release: abandoned although we are alive. */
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
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Windows reports these for a moment while another process, or a virus scanner,
 * has the file open, or while a deleted file still has open handles.
 */
function isTransient(error: unknown): boolean {
  const code = errorCode(error);
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

/** Runs a filesystem call again when it fails for a transient reason. */
export async function retryTransient<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isTransient(error) || attempt >= TRANSIENT_ATTEMPTS) throw error;
      await pause(10 * attempt);
    }
  }
}

async function unlinkIfPresent(path: string): Promise<boolean> {
  try {
    await retryTransient(() => unlink(path));
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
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
    private readonly tmpDirectory: string,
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
    return join(this.tmpDirectory, `${String(process.pid)}-${this.token}-${suffix}`);
  }

  /** Must directly precede every destructive step; see the protocol above. */
  async assertOwned(): Promise<void> {
    let raw: string;
    try {
      raw = await retryTransient(() => readFile(this.path, "utf8"));
    } catch (error) {
      if (errorCode(error) === "ENOENT") throw new StoreLockLostError();
      throw new ContentStorageError(
        `Cannot verify the storage lock: ${errorMessage(error)}`,
        error,
      );
    }
    if (parseLockRecord(raw)?.token !== this.token) throw new StoreLockLostError();
  }

  async release(): Promise<void> {
    clearInterval(this.heartbeat);
    await this.beating;
    try {
      await this.assertOwned();
      await unlinkIfPresent(this.path);
    } catch (error) {
      // Our next attempt to lock this store clears it; other processes can do so
      // once this one has exited.
      if (!(error instanceof StoreLockLostError)) unreleasedTokens.add(this.token);
    }
  }

  private async beat(): Promise<void> {
    try {
      const handle = await open(this.path, "r+");
      try {
        // The handle stays bound to the file whose token was checked. Replacing
        // the path instead could overwrite the lock of a process that took over.
        const current = await handle.readFile("utf8");
        const next = lockRecord(this.token, this.scope);
        if (
          parseLockRecord(current)?.token === this.token &&
          current.length === next.length
        ) {
          await handle.write(next, 0, "utf8");
        }
      } finally {
        await handle.close();
      }
    } catch {
      // The next beat tries again.
    }
  }
}

/** Acquires, and when necessary takes over, the lock of one store directory. */
export class StoreLock {
  private readonly path: string;
  private readonly inspectOwner: (
    pid: number,
    heartbeatAt: number,
  ) => Promise<OwnerState>;
  private readonly unchangedSince = new Map<
    string,
    { readonly fingerprint: string; readonly since: number }
  >();
  /** The last wait that ended in a timeout. */
  private timedOut: { readonly from: number; readonly to: number } | undefined;

  constructor(private readonly options: StoreLockOptions) {
    this.path = join(options.root, LOCK_FILE);
    this.inspectOwner = options.inspectOwner ?? inspectOwner;
  }

  async acquire(options: AcquireOptions = {}): Promise<HeldLock> {
    const timeoutMs = options.timeoutMs ?? this.options.timeoutMs;
    const startedAt = this.waitingSince(options.requestedAt);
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
            : (await this.isAbandoned(seen, scope)) &&
              (await this.takeOver(seen, token, scope));
        if (acquired) return await this.enter(token, scope);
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
      if (now - startedAt >= timeoutMs) {
        if (options.timeoutMs === undefined) {
          this.timedOut = { from: startedAt, to: now };
        }
        const reason = blockedBy === undefined ? "" : `: ${errorMessage(blockedBy)}`;
        throw new ContentStorageError(
          `Timed out after ${String(timeoutMs)} ms waiting for the storage lock ${this.path}${reason}`,
          blockedBy,
        );
      }
      await pause(delay);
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
  private async enter(token: string, scope: string): Promise<HeldLock> {
    this.unchangedSince.clear();
    let swept = 0;
    let failure: unknown;
    try {
      swept = await this.sweepFormerOwners(token);
    } catch (error) {
      failure = error;
    }
    const interval = Math.min(
      HEARTBEAT_INTERVAL_MS,
      Math.max(10, this.options.staleMs / 3),
    );
    const lock = new HeldLock(
      this.path,
      this.options.tmpDirectory,
      token,
      scope,
      swept,
      interval,
    );
    if (failure !== undefined) {
      await lock.release();
      throw new ContentStorageError(
        `Cannot clear interrupted writes in ${this.options.tmpDirectory}: ${errorMessage(failure)}`,
        failure,
      );
    }
    return lock;
  }

  /** Must complete before the new owner reads any state; see the protocol above. */
  private async sweepFormerOwners(token: string): Promise<number> {
    let swept = 0;
    for (const name of await readdir(this.options.tmpDirectory)) {
      const path = join(this.options.tmpDirectory, name);
      const stagedBy = STAGED_FILE.exec(name)?.[1];
      if (stagedBy !== undefined && stagedBy !== token) {
        const info = await lstat(path).catch(() => undefined);
        if (info?.isFile() === true && (await unlinkIfPresent(path))) swept += 1;
      }
      const guardFor = GUARD_FILE.exec(name)?.[1];
      if (guardFor !== undefined && guardFor !== tokenKey(token)) {
        await unlinkIfPresent(path).catch(() => undefined);
      }
    }
    return swept;
  }

  /** Replaces the abandoned lock `seen`. False when somebody else is on it. */
  private async takeOver(
    seen: Observation,
    token: string,
    scope: string,
  ): Promise<boolean> {
    const guard = await this.claimGuard(seen.key, scope);
    if (guard === undefined) return false;
    const replacement = join(this.options.tmpDirectory, `lock-${token}`);
    try {
      await writeFile(replacement, lockRecord(token, scope), { flag: "wx", mode: 0o600 });
      return await retryTransient(async () => {
        if ((await this.observe(this.path))?.key !== seen.key) return false;
        await rename(replacement, this.path);
        return true;
      });
    } finally {
      await unlinkIfPresent(replacement).catch(() => undefined);
      await unlinkIfPresent(guard).catch(() => undefined);
    }
  }

  /** The sole right to replace the lock identified by `key`, or undefined. */
  private async claimGuard(key: string, scope: string): Promise<string | undefined> {
    for (let generation = 0; ; generation += 1) {
      const path = join(
        this.options.tmpDirectory,
        `reclaim-${key}-${String(generation)}`,
      );
      const record = lockRecord(randomBytes(16).toString("hex"), scope);
      if (await this.createExclusively(path, record)) return path;
      const holder = await this.observe(path);
      // Never step over a guard whose owner may still act.
      if (holder === undefined || !(await this.isAbandoned(holder, scope))) {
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
      this.options.tmpDirectory,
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

  private async isAbandoned(seen: Observation, scope: string): Promise<boolean> {
    const { record } = seen;
    const silentFor = this.unchangedFor(seen);
    const age = Date.now() - (record?.heartbeatAt ?? seen.modifiedAt);
    // Watching it ourselves also covers timestamps from a clock that is ahead.
    const isSilent = (limit: number): boolean =>
      silentFor > limit ||
      (age > limit && silentFor >= Math.min(CONFIRM_STALE_MS, this.options.staleMs));

    if (record !== undefined) {
      if (unreleasedTokens.has(record.token)) return true;
      // Records without a scope come from alpha.1, which compared only the host.
      if (record.host === hostname() && (record.scope ?? scope) === scope) {
        if (!isProcessAlive(record.pid)) return true;
        if (!isSilent(this.options.staleMs)) return false;
        const owner = await this.inspectOwner(record.pid, record.heartbeatAt);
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

function lockRecord(token: string, scope: string): string {
  const record: LockRecord = {
    pid: process.pid,
    host: hostname(),
    token,
    heartbeatAt: Date.now(),
    scope,
  };
  return JSON.stringify(record);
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

const ownerCache = new Map<string, { readonly state: OwnerState; readonly at: number }>();

/**
 * Tells a silent owner from an unrelated process that was given its PID. The
 * owner existed when it wrote its last heartbeat, and its PID could only be
 * reused after that, so comparing with the creation time decides it.
 */
async function inspectOwner(pid: number, heartbeatAt: number): Promise<OwnerState> {
  const key = `${String(pid)}:${String(heartbeatAt)}`;
  const known = ownerCache.get(key);
  if (known !== undefined && performance.now() - known.at < OWNER_CACHE_MS) {
    return known.state;
  }
  let state: OwnerState = "unknown";
  try {
    const createdAt = await processCreatedAt(pid);
    if (createdAt === "exited" || createdAt > heartbeatAt + CREATION_TOLERANCE_MS) {
      state = "gone";
    } else if (createdAt <= heartbeatAt) {
      state = "running";
    }
  } catch {
    // Inspection is not possible here.
  }
  ownerCache.clear();
  ownerCache.set(key, { state, at: performance.now() });
  return state;
}

const execFileAsync = promisify(execFile);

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
    const { stdout } = await execFileAsync(
      powershell,
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { timeout: OWNER_QUERY_TIMEOUT_MS, windowsHide: true },
    );
    return stdout.trim() === "" ? Number.NaN : Number(stdout);
  }
  const { stdout } = await execFileAsync("ps", ["-o", "stat=,lstart=", "-p", id], {
    timeout: OWNER_QUERY_TIMEOUT_MS,
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  });
  const [, state = "", createdAt = ""] = /^\s*(\S+)\s+(.+?)\s*$/.exec(stdout) ?? [];
  if (state.startsWith("Z")) return "exited";
  return Date.parse(`${createdAt} UTC`);
}
