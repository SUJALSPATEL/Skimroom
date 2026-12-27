import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { readFile, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import {
  StoreLock,
  StoreLockLostError,
  type StoreLockOptions,
} from "../src/storage/store-lock.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const roots: string[] = [];

// Tests run concurrently: most of them wait for a silent owner to be confirmed.
const CONCURRENT = { concurrent: true, timeout: 40_000 };

afterAll(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

/** Pass `realInspection` to use the store's own way of inspecting a PID. */
function setup(options: Partial<StoreLockOptions> = {}, realInspection = false) {
  const root = mkdtempSync(join(tmpdir(), "skimroom-lock-"));
  roots.push(root);
  const tmpDirectory = join(root, "tmp");
  mkdirSync(tmpDirectory);
  const path = join(root, "store.lock");
  const lock = new StoreLock({
    root,
    tmpDirectory,
    timeoutMs: 20_000,
    staleMs: MINUTE,
    ...(realInspection
      ? {}
      : { inspectOwner: () => Promise.reject(new Error("unexpected inspection")) }),
    ...options,
  });
  return { path, tmpDirectory, lock };
}

/** A record as 0.1.0-alpha.1 writes it; `scope` was added later. */
function record(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    pid: process.pid,
    host: hostname(),
    token: "previous-owner",
    heartbeatAt: Date.now(),
    ...overrides,
  });
}

/** A PID that belonged to a real process which has exited. */
function deadPid(): number {
  return spawnSync(process.execPath, ["-e", "0"]).pid;
}

function guardPath(tmpDirectory: string, token: string, generation: number): string {
  const key = createHash("sha256").update(`token:${token}`).digest("hex").slice(0, 32);
  return join(tmpDirectory, `reclaim-${key}-${String(generation)}`);
}

async function expectTakenOver({ path, tmpDirectory, lock }: ReturnType<typeof setup>) {
  const held = await lock.acquire();
  expect(await readFile(path, "utf8")).not.toContain("previous-owner");
  await held.release();
  await expect(stat(path)).rejects.toThrow();
  expect(await readdir(tmpDirectory)).toEqual([]);
}

async function expectKept({ path, lock }: ReturnType<typeof setup>) {
  const before = await readFile(path, "utf8");
  // Longer than the pause that confirms a silent owner, to give it a chance.
  await expect(lock.acquire({ timeoutMs: 1_300 })).rejects.toThrow(/Timed out/);
  expect(await readFile(path, "utf8")).toBe(before);
}

describe("store lock: owners on this host", CONCURRENT, () => {
  it("takes over from a dead process without waiting for its heartbeat", async () => {
    const context = setup();
    await writeFile(context.path, record({ pid: deadPid() }));
    await expectTakenOver(context);
  });

  it("never takes over from a live process, however old its heartbeat", async () => {
    const context = setup({ inspectOwner: () => Promise.resolve("running") });
    await writeFile(context.path, record({ heartbeatAt: Date.now() - 24 * HOUR }));
    await expectKept(context);
  });

  it("takes over when the PID now belongs to another process", async () => {
    const context = setup({ inspectOwner: () => Promise.resolve("gone") });
    await writeFile(context.path, record({ heartbeatAt: Date.now() - 2 * MINUTE }));
    await expectTakenOver(context);
  });

  it("waits much longer when the owner cannot be inspected", async () => {
    const context = setup({ inspectOwner: () => Promise.resolve("unknown") });
    await writeFile(context.path, record({ heartbeatAt: Date.now() - 5 * MINUTE }));
    await expectKept(context);
    await writeFile(context.path, record({ heartbeatAt: Date.now() - 11 * MINUTE }));
    await expectTakenOver(context);
  });

  it("recognizes a reused PID with the inspection of this platform", async () => {
    // Two hours ago this process did not exist. If the inspection did not work,
    // the lock would only be taken over after ten hours.
    const context = setup({ staleMs: HOUR }, true);
    await writeFile(context.path, record({ heartbeatAt: Date.now() - 2 * HOUR }));
    await expectTakenOver(context);
  });

  it("recognizes a silent live process with the inspection of this platform", async () => {
    const context = setup({ staleMs: 1_000 }, true);
    await writeFile(context.path, record({ heartbeatAt: Date.now() - 2_000 }));
    await expectKept(context);
  });
});

describe("store lock: owners that cannot be checked", CONCURRENT, () => {
  it("keeps a foreign lock with a recent heartbeat", async () => {
    const context = setup();
    await writeFile(context.path, record({ host: "elsewhere", pid: deadPid() }));
    await expectKept(context);
  });

  it("does not trust a PID from another container or subsystem", async () => {
    const context = setup();
    await writeFile(context.path, record({ scope: "other-namespace", pid: deadPid() }));
    await expectKept(context);
  });

  it("takes over a foreign lock whose heartbeat stopped", async () => {
    const context = setup();
    const heartbeatAt = Date.now() - 2 * MINUTE;
    await writeFile(context.path, record({ host: "elsewhere", heartbeatAt }));
    await expectTakenOver(context);
  });

  it("takes over a silent foreign lock although its clock was ahead", async () => {
    const context = setup({ staleMs: 100 });
    const heartbeatAt = Date.now() + HOUR;
    await writeFile(context.path, record({ host: "elsewhere", heartbeatAt }));
    await expectTakenOver(context);
  });

  it.each([
    ["empty", ""],
    ["partially written", record().slice(0, 40)],
    ["invalid", JSON.stringify({ pid: "1", token: 7 })],
  ])("takes over an %s lock file only once it is old", async (_name, content) => {
    const context = setup();
    await writeFile(context.path, content);
    await expectKept(context);
    const old = new Date(Date.now() - 2 * MINUTE);
    await utimes(context.path, old, old);
    await expectTakenOver(context);
  });
});

describe("store lock: takeover and ownership", CONCURRENT, () => {
  it("continues after recoverers that crashed while taking over", async () => {
    const context = setup();
    const dead = deadPid();
    await writeFile(context.path, record({ pid: dead }));
    for (const generation of [0, 1]) {
      await writeFile(
        guardPath(context.tmpDirectory, "previous-owner", generation),
        record({ pid: dead, token: `guard-${String(generation)}` }),
      );
    }
    await expectTakenOver(context);
  });

  it("leaves the takeover to a live process that already started it", async () => {
    const context = setup();
    await writeFile(context.path, record({ pid: deadPid() }));
    await writeFile(
      guardPath(context.tmpDirectory, "previous-owner", 0),
      record({ token: "guard" }),
    );
    await expectKept(context);
  });

  it("refreshes the heartbeat while the lock is held, however slow the work", async () => {
    const { path, lock } = setup({ staleMs: 60 });
    const held = await lock.acquire();
    const first = await readFile(path, "utf8");
    await vi.waitFor(
      async () => {
        expect(await readFile(path, "utf8")).not.toBe(first);
      },
      { timeout: 10_000 },
    );
    await held.assertOwned();
    await held.release();
  });

  it("detects a lost lock and leaves the new owner's lock alone", async () => {
    const { path, lock } = setup({ staleMs: 60 });
    const held = await lock.acquire();
    const successor = record({ token: "successor" });
    await writeFile(path, successor);
    await expect(held.assertOwned()).rejects.toThrow(StoreLockLostError);
    await held.release();
    expect(await readFile(path, "utf8")).toBe(successor);
  });

  it("removes files staged by former owners before the new owner continues", async () => {
    const { tmpDirectory, lock } = setup();
    const staged = [`12-${"a".repeat(32)}`, `12-${"b".repeat(32)}-${"c".repeat(16)}`];
    for (const name of [...staged, "unrelated"]) {
      await writeFile(join(tmpDirectory, name), "");
    }
    const held = await lock.acquire();
    expect(held.sweptFiles).toBe(2);
    expect(await readdir(tmpDirectory)).toEqual(["unrelated"]);
    await held.release();
  });

  it("writes records that 0.1.0-alpha.1 accepts", async () => {
    const { path, lock } = setup();
    const held = await lock.acquire();
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      pid: process.pid,
      host: hostname(),
      token: expect.stringMatching(/^[0-9a-f]{32}$/) as string,
      heartbeatAt: expect.any(Number) as number,
    });
    await held.release();
  });
});
