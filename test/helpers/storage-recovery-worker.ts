/**
 * Child process for `storage-recovery.test.ts`.
 *
 *   node --import tsx storage-recovery-worker.ts <config JSON>
 *
 * The worker pauses at exact filesystem calls so a test can force one specific
 * interleaving instead of hoping for it. It does that by wrapping
 * `node:fs/promises` from the outside, so the store needs no test hooks and the
 * same worker can run against any version of it (`storeModule`).
 *
 * Messages to the parent: `ready`, `paused`, `inspected-lock`, `stored`, `failed`.
 * Messages from the parent: `go` (start) and `resume` (leave the pause).
 */
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";

import type { DurableContentStore } from "../../src/storage/durable-content-store.js";

export interface RecoveryWorkerConfig {
  readonly directory: string;
  readonly contents: readonly string[];
  /** Absolute path of the store module to load. */
  readonly storeModule: string;
  /**
   * Where to pause, once:
   * - `lock-read`: the lock file was read, nothing has been decided yet;
   * - `index-commit`: just before the new index replaces the old one.
   */
  readonly pauseAt?: "lock-read" | "index-commit";
  /** Every attempt to delete the lock fails, as if another program had it open. */
  readonly lockUndeletable?: boolean;
  /** So many attempts to write into the existing lock file fail as well. */
  readonly failedLockWrites?: number;
  /** Stay alive and idle after the last write until the test ends. */
  readonly stayAlive?: boolean;
  readonly lockTimeoutMs?: number;
  readonly staleLockMs?: number;
}

type AsyncFunction = (...args: unknown[]) => Promise<unknown>;

const config = JSON.parse(process.argv[2] ?? "{}") as RecoveryWorkerConfig;
let pausePending = config.pauseAt !== undefined;
let resume: () => void = () => undefined;
let go: () => void = () => undefined;
const started = new Promise<void>((resolve) => {
  go = resolve;
});

function send(message: Record<string, unknown>): void {
  process.send?.(message);
}

process.on("message", (message) => {
  if (message === "go") go();
  if (message === "resume") resume();
});
// Never outlive the test that started this process.
process.on("disconnect", () => process.exit(1));

async function pauseOnce(): Promise<void> {
  pausePending = false;
  const resumed = new Promise<void>((resolve) => {
    resume = resolve;
  });
  process.channel?.ref();
  send({ type: "paused" });
  await resumed;
  process.channel?.unref();
}

const patched = fsPromises as unknown as Record<string, AsyncFunction>;
const realReadFile = patched.readFile as AsyncFunction;
const realRename = patched.rename as AsyncFunction;
patched.readFile = async (path, ...rest) => {
  const result = await realReadFile(path, ...rest);
  if (basename(String(path)) === "store.lock") {
    send({ type: "inspected-lock" });
    if (pausePending && config.pauseAt === "lock-read") await pauseOnce();
  }
  return result;
};
patched.rename = async (from, to) => {
  if (
    pausePending &&
    config.pauseAt === "index-commit" &&
    basename(String(to)) === "index.json"
  ) {
    await pauseOnce();
  }
  return realRename(from, to);
};
const realUnlink = patched.unlink as AsyncFunction;
const realOpen = patched.open as AsyncFunction;
let failingWrites = config.failedLockWrites ?? 0;
function busy(): Error {
  return Object.assign(new Error("EBUSY: injected"), { code: "EBUSY" });
}
patched.unlink = async (path) => {
  if (config.lockUndeletable === true && basename(String(path)) === "store.lock") {
    throw busy();
  }
  return realUnlink(path);
};
patched.open = async (path, flags, ...rest) => {
  if (failingWrites > 0 && flags === "r+" && basename(String(path)) === "store.lock") {
    failingWrites -= 1;
    throw busy();
  }
  return realOpen(path, flags, ...rest);
};
syncBuiltinESMExports();

const { DurableContentStore: Store } = (await import(
  pathToFileURL(config.storeModule).href
)) as { DurableContentStore: typeof DurableContentStore };
const store = new Store({
  directory: config.directory,
  ...(config.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: config.lockTimeoutMs }),
  ...(config.staleLockMs === undefined ? {} : { staleLockMs: config.staleLockMs }),
});
send({ type: "ready" });
await started;
// From here on only the store keeps this process alive, as in a one-shot script.
process.channel?.unref();
for (const content of config.contents) {
  try {
    const { reference } = await store.put(content);
    send({ type: "stored", content, reference });
  } catch (error) {
    send({ type: "failed", content, message: String(error) });
  }
}
if (config.stayAlive === true) {
  process.channel?.ref();
} else {
  process.disconnect();
}
