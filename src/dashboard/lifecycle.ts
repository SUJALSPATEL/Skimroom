/**
 * Background-daemon lifecycle for `skimroom dashboard start/status/stop`.
 *
 * Tracks at most one running dashboard via a single well-known lock file
 * under the OS temp directory (the same `os.tmpdir()` convention already
 * used for wrapped-session temp files in `agents/session.ts`/`gemini-session.ts`;
 * this is not new persistent application data, only a liveness marker).
 * Stale lock files (process no longer running) are detected and cleared
 * automatically rather than blocking a fresh start.
 */
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Contents of the dashboard lock file. */
export interface DashboardLockInfo {
  readonly pid: number;
  readonly host: string;
  readonly port: number;
  readonly startedAt: string;
}

/** Resolves the lock file path. Overridable for tests via `directory`. */
export function lockFilePath(directory: string = tmpdir()): string {
  return join(directory, "skimroom-dashboard.lock.json");
}

function isDashboardLockInfo(value: unknown): value is DashboardLockInfo {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record["pid"] === "number" &&
    typeof record["host"] === "string" &&
    typeof record["port"] === "number" &&
    typeof record["startedAt"] === "string"
  );
}

/** Reads and validates the lock file, or `undefined` if absent/corrupt. */
export async function readLock(path: string): Promise<DashboardLockInfo | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return isDashboardLockInfo(parsed) ? parsed : undefined;
}

/** Writes the lock file, creating or replacing it. */
export async function writeLock(path: string, info: DashboardLockInfo): Promise<void> {
  await writeFile(path, JSON.stringify(info), { encoding: "utf8", mode: 0o600 });
}

/** Removes the lock file. Idempotent; never throws for a missing file. */
export async function removeLock(path: string): Promise<void> {
  try {
    await rm(path, { force: true });
  } catch {
    // Best effort.
  }
}

/**
 * Whether a process with `pid` is currently running. Uses signal `0`, which
 * on every platform Node supports checks liveness without sending a real
 * signal. `EPERM` means the process exists but is owned by another user,
 * which still counts as "running" for our purposes.
 *
 * Known limitation: the lock file records only a pid (plus host/port/
 * startedAt), not a fingerprint beyond that. If the dashboard process dies
 * without cleaning up its lock (for example `kill -9`) and the OS later
 * recycles that pid for an unrelated process, `checkLock` will report
 * "running" and `dashboard stop` will send a signal to that unrelated
 * process. This is accepted rather than engineered around: it requires an
 * unclean exit followed by pid reuse before the user next runs `stop`, a
 * narrow window, and is consistent with how other local dev tools track a
 * single background process.
 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Result of checking the lock file against actual process liveness. */
export type LockStatus =
  | { readonly kind: "not-running" }
  | { readonly kind: "running"; readonly info: DashboardLockInfo }
  | { readonly kind: "stale"; readonly info: DashboardLockInfo };

/** Reads the lock and classifies it against real process liveness. */
export async function checkLock(path: string): Promise<LockStatus> {
  const info = await readLock(path);
  if (info === undefined) {
    return { kind: "not-running" };
  }
  if (!isProcessAlive(info.pid)) {
    return { kind: "stale", info };
  }
  return { kind: "running", info };
}
