import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import type { ContentReference } from "../src/storage/content-store.js";
import { DurableContentStore } from "../src/storage/durable-content-store.js";
import type { RecoveryWorkerConfig } from "./helpers/storage-recovery-worker.js";

const repositoryRoot = resolve(import.meta.dirname, "..");
const workerPath = join(repositoryRoot, "test", "helpers", "storage-recovery-worker.ts");
const tsxLoader = pathToFileURL(
  join(repositoryRoot, "node_modules", "tsx", "dist", "esm", "index.mjs"),
).href;
/** Set to another checkout's store module to run these scenarios against it. */
const storeModule =
  process.env.SKIMROOM_TEST_STORE_MODULE ??
  join(repositoryRoot, "src", "storage", "durable-content-store.ts");

/** Bounds a hung scenario; nothing here waits for a fixed amount of time. */
const PROCESS_TEST_TIMEOUT_MS = 60_000;
/** Slow CI disks must not turn ordinary waiting into a lock timeout. */
const PATIENT_LOCK_TIMEOUT_MS = 40_000;

interface WorkerMessage {
  readonly type: "ready" | "paused" | "inspected-lock" | "stored" | "failed";
  readonly content?: string;
  readonly reference?: ContentReference;
  readonly message?: string;
}

const directories: string[] = [];
const workers: Worker[] = [];

class Worker {
  readonly messages: WorkerMessage[] = [];
  readonly exited: Promise<void>;
  private readonly child: ChildProcess;
  private readonly listeners = new Set<() => void>();
  private ended = false;
  private stderr = "";

  constructor(config: Omit<RecoveryWorkerConfig, "storeModule">) {
    // One process, not the tsx CLI: that one runs the script in a grandchild,
    // which would survive `kill()` on Windows.
    this.child = spawn(
      process.execPath,
      ["--import", tsxLoader, workerPath, JSON.stringify({ storeModule, ...config })],
      { cwd: repositoryRoot, stdio: ["ignore", "ignore", "pipe", "ipc"] },
    );
    this.child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      this.stderr += chunk;
    });
    this.child.on("message", (message) => {
      this.messages.push(message as WorkerMessage);
      this.notify();
    });
    this.exited = new Promise((resolvePromise) => {
      this.child.once("close", () => {
        this.ended = true;
        this.notify();
        resolvePromise();
      });
    });
    workers.push(this);
  }

  send(message: "go" | "resume"): void {
    this.child.send(message);
  }

  async kill(): Promise<void> {
    if (!this.ended) this.child.kill("SIGKILL");
    await this.exited;
  }

  get isRunning(): boolean {
    return !this.ended;
  }

  count(type: WorkerMessage["type"]): number {
    return this.messages.filter((message) => message.type === type).length;
  }

  /** Resolves once `condition` holds; rejects if the worker ends before that. */
  async until(condition: () => boolean): Promise<void> {
    while (!condition()) {
      if (this.ended) throw new Error(`worker ended early: ${this.stderr}`);
      await new Promise<void>((resolvePromise) => {
        const listener = (): void => {
          this.listeners.delete(listener);
          resolvePromise();
        };
        this.listeners.add(listener);
      });
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

function makeDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "skimroom-recovery-"));
  directories.push(directory);
  return directory;
}

async function start(config: Omit<RecoveryWorkerConfig, "storeModule">): Promise<Worker> {
  const worker = new Worker(config);
  await worker.until(() => worker.count("ready") === 1);
  return worker;
}

/** Leaves the lock of a really killed process behind, with one stored original. */
async function crashHolder(directory: string): Promise<ContentReference> {
  const holder = await start({
    directory,
    contents: ["stored before the crash"],
  });
  holder.send("go");
  await holder.exited;
  const reference = holder.messages.find((m) => m.type === "stored")?.reference;
  if (reference === undefined) throw new Error("holder stored nothing");

  const crashing = await start({
    directory,
    contents: ["never acknowledged"],
    pauseAt: "index-commit",
  });
  crashing.send("go");
  await crashing.until(() => crashing.count("paused") === 1);
  await crashing.kill();
  await readFile(join(directory, "store.lock"));
  return reference;
}

async function expectStored(directory: string, contents: readonly string[]) {
  const store = new DurableContentStore({ directory });
  const listed = await store.listReferences({ limit: 500 });
  const found: string[] = [];
  for (const { reference } of listed.entries) {
    found.push((await store.get(reference)).content);
  }
  expect(found.sort()).toEqual([...contents].sort());
}

afterEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.kill()));
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("durable storage: recovery from a killed lock holder", () => {
  it(
    "does not let a slow recoverer remove the lock a faster one just took",
    async () => {
      const directory = makeDirectory();
      await crashHolder(directory);
      const slow = await start({ directory, contents: ["slow"], pauseAt: "lock-read" });
      const fast = await start({
        directory,
        contents: ["fast"],
        pauseAt: "index-commit",
      });

      // Both have seen the dead holder's lock; only `fast` gets to act on it.
      slow.send("go");
      await slow.until(() => slow.count("paused") === 1);
      fast.send("go");
      await fast.until(() => fast.count("paused") === 1);

      // `slow` acts on what it read while `fast` is inside its critical section.
      // Either it (wrongly) finishes its write, or it keeps waiting for the lock.
      const inspections = slow.count("inspected-lock");
      slow.send("resume");
      await slow.until(
        () =>
          slow.count("stored") === 1 || slow.count("inspected-lock") > inspections + 3,
      );
      fast.send("resume");
      await Promise.all([slow.exited, fast.exited]);

      expect(slow.count("stored") + fast.count("stored")).toBe(2);
      await expectStored(directory, ["stored before the crash", "slow", "fast"]);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "loses nothing when many processes recover at once",
    async () => {
      const directory = makeDirectory();
      const earlier = await crashHolder(directory);
      const recoverers = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          start({
            directory,
            contents: [`first of ${String(i)}`, `second of ${String(i)}`],
            lockTimeoutMs: PATIENT_LOCK_TIMEOUT_MS,
          }),
        ),
      );
      for (const recoverer of recoverers) recoverer.send("go");
      await Promise.all(recoverers.map((recoverer) => recoverer.exited));

      const messages = recoverers.flatMap((recoverer) => recoverer.messages);
      expect(messages.filter((message) => message.type === "failed")).toEqual([]);
      expect(messages.filter((message) => message.type === "stored")).toHaveLength(12);
      const store = new DurableContentStore({ directory });
      expect((await store.get(earlier)).content).toBe("stored before the crash");
      await expectStored(directory, [
        "stored before the crash",
        ...recoverers.flatMap((_, i) => [
          `first of ${String(i)}`,
          `second of ${String(i)}`,
        ]),
      ]);
      // Neither the lock, nor a guard, nor the crashed write stays behind.
      expect(await readdir(join(directory, "tmp"))).toEqual([]);
      expect(await readdir(join(directory, "staging"))).toEqual([]);
      expect(await readdir(directory)).not.toContain("store.lock");
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "starts over instead of overwriting the index after losing its lock",
    async () => {
      const directory = makeDirectory();
      const suspended = await start({
        directory,
        contents: ["suspended"],
        pauseAt: "index-commit",
      });
      suspended.send("go");
      await suspended.until(() => suspended.count("paused") === 1);

      // The worst case: its ownership check has passed and only the rename is
      // left when another process wrongly takes the lock and commits.
      await rm(join(directory, "store.lock"));
      await new DurableContentStore({ directory }).put("in between");
      suspended.send("resume");
      await suspended.exited;

      expect(suspended.count("stored")).toBe(1);
      await expectStored(directory, ["suspended", "in between"]);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "keeps a one-shot process alive while its write waits for the lock",
    async () => {
      const directory = makeDirectory();
      await new DurableContentStore({ directory }).initialize();
      const lock = join(directory, "store.lock");
      const held = { pid: process.pid, host: hostname(), token: "held" };
      await writeFile(lock, JSON.stringify({ ...held, heartbeatAt: Date.now() }));

      const waiting = await start({
        directory,
        contents: ["patient"],
        lockTimeoutMs: PATIENT_LOCK_TIMEOUT_MS,
      });
      waiting.send("go");
      await waiting.until(() => waiting.count("inspected-lock") >= 3);
      await rm(lock);
      await waiting.exited;

      expect(waiting.count("stored")).toBe(1);
      await expectStored(directory, ["patient"]);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it.each([
    ["marks the lock as released", 0],
    ["keeps trying to mark it in the background", 2],
  ])(
    "lets others continue when an idle process cannot delete its lock: %s",
    async (_name, failedLockWrites) => {
      const directory = makeDirectory();
      const idle = await start({
        directory,
        contents: ["from the idle process"],
        lockUndeletable: true,
        failedLockWrites,
        stayAlive: true,
      });
      idle.send("go");
      await idle.until(() => idle.count("stored") === 1);

      const other = await start({ directory, contents: ["from another process"] });
      other.send("go");
      await other.exited;
      expect(other.messages.filter((message) => message.type === "failed")).toEqual([]);
      expect(other.count("stored")).toBe(1);
      expect(idle.isRunning).toBe(true);
      await expectStored(directory, ["from the idle process", "from another process"]);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );

  it(
    "exits although it can neither delete nor mark its lock",
    async () => {
      const directory = makeDirectory();
      const worker = await start({
        directory,
        contents: ["stored"],
        lockUndeletable: true,
        failedLockWrites: Number.MAX_SAFE_INTEGER,
      });
      worker.send("go");
      await worker.exited;
      expect(await readdir(directory)).toContain("store.lock");
      await new DurableContentStore({ directory }).put("next");
      await expectStored(directory, ["stored", "next"]);
    },
    PROCESS_TEST_TIMEOUT_MS,
  );
});
