import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import fsPromises, { readFile, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  StoreLock,
  StoreLockLostError,
  type OwnerState,
  type StoreLockOptions,
} from "../src/storage/store-lock.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const roots: string[] = [];
/** Runs instead of deleting the given path. */
const onUnlink = new Map<string, () => Promise<void>>();
const realUnlink = fsPromises.unlink;

beforeAll(() => {
  fsPromises.unlink = (path) => onUnlink.get(String(path))?.() ?? realUnlink(path);
  syncBuiltinESMExports();
});

// Tests run concurrently: most of them wait for a silent owner to be confirmed.
const CONCURRENT = { concurrent: true, timeout: 40_000 };

afterAll(() => {
  fsPromises.unlink = realUnlink;
  syncBuiltinESMExports();
  expect(unexpectedInspections).toEqual([]);
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

const unexpectedInspections: number[] = [];

/** Pass `realInspection` to use the store's own way of inspecting a PID. */
function setup(options: Partial<StoreLockOptions> = {}, realInspection = false) {
  const root = options.root ?? mkdtempSync(join(tmpdir(), "skimroom-lock-"));
  roots.push(root);
  const stagingDirectory = join(root, "staging");
  mkdirSync(stagingDirectory, { recursive: true });
  const legacyDirectory = join(root, "tmp");
  mkdirSync(legacyDirectory, { recursive: true });
  const path = join(root, "store.lock");
  const lock = new StoreLock({
    root,
    stagingDirectory,
    legacyDirectory,
    timeoutMs: 20_000,
    staleMs: MINUTE,
    ...(realInspection
      ? {}
      : {
          inspectOwner: (pid: number) => {
            unexpectedInspections.push(pid);
            return Promise.resolve("unknown" as const);
          },
        }),
    ...options,
  });
  return { path, stagingDirectory, legacyDirectory, lock };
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

function guardPath(stagingDirectory: string, token: string, generation: number): string {
  const key = createHash("sha256").update(`token:${token}`).digest("hex").slice(0, 32);
  return join(stagingDirectory, `reclaim-${key}-${String(generation)}`);
}

async function expectTakenOver({
  path,
  stagingDirectory,
  lock,
}: ReturnType<typeof setup>) {
  const held = await lock.acquire();
  expect(await readFile(path, "utf8")).not.toContain("previous-owner");
  await held.release();
  await expect(stat(path)).rejects.toThrow();
  expect(await readdir(stagingDirectory)).toEqual([]);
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
        guardPath(context.stagingDirectory, "previous-owner", generation),
        record({ pid: dead, token: `guard-${String(generation)}` }),
      );
    }
    await expectTakenOver(context);
  });

  it("leaves the takeover to a live process that already started it", async () => {
    const context = setup();
    await writeFile(context.path, record({ pid: deadPid() }));
    await writeFile(
      guardPath(context.stagingDirectory, "previous-owner", 0),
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
    const { stagingDirectory, legacyDirectory, lock } = setup();
    await writeFile(join(legacyDirectory, `12-${"a".repeat(32)}`), "");
    await writeFile(join(stagingDirectory, `12-${"b".repeat(32)}-${"c".repeat(16)}`), "");
    await writeFile(join(stagingDirectory, "unrelated"), "");
    const held = await lock.acquire();
    expect(held.sweptFiles).toBe(2);
    expect(await readdir(legacyDirectory)).toEqual([]);
    expect(await readdir(stagingDirectory)).toEqual(["unrelated"]);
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

describe("store lock: releasing a lock that cannot be deleted", CONCURRENT, () => {
  function undeletable(path: string): void {
    onUnlink.set(path, () =>
      Promise.reject(Object.assign(new Error("EBUSY: injected"), { code: "EBUSY" })),
    );
  }

  it("marks it so that every version reads it as abandoned", async () => {
    const context = setup();
    const held = await context.lock.acquire();
    const before = await readFile(context.path, "utf8");
    undeletable(context.path);
    await held.release();

    const marked = await readFile(context.path, "utf8");
    expect(marked).toHaveLength(before.length);
    // alpha.1 parses the same fields and compares the heartbeat with the clock.
    expect(JSON.parse(marked)).toEqual({
      ...(JSON.parse(before) as object),
      heartbeatAt: 0,
    });
    await expect(held.assertOwned()).rejects.toThrow(StoreLockLostError);

    onUnlink.delete(context.path);
    const other = setup({ root: join(context.path, "..") });
    await (await other.lock.acquire({ timeoutMs: 0 })).release();
  });

  it("never marks the lock of a process that took over in the meantime", async () => {
    const { path, lock } = setup();
    const held = await lock.acquire();
    const successor = record({ token: "successor" });
    // Between the ownership check and the failing delete, the lock changes hands.
    onUnlink.set(path, async () => {
      await writeFile(path, successor);
      throw Object.assign(new Error("EBUSY: injected"), { code: "EBUSY" });
    });
    await held.release();
    expect(await readFile(path, "utf8")).toBe(successor);
  });

  it("waits until a record torn while marking it is old", async () => {
    const context = setup();
    const torn = record().replace(/"heartbeatAt":\d{4}/, '"heartbeatAt":0   ');
    expect(() => JSON.parse(torn) as unknown).toThrow();
    await writeFile(context.path, torn);
    await expectKept(context);
    const old = new Date(Date.now() - 2 * MINUTE);
    await utimes(context.path, old, old);
    await expectTakenOver(context);
  });
});

describe("store lock: one deadline for everything", CONCURRENT, () => {
  it("does not wait for a slow inspection, but uses its answer later", async () => {
    let answer: (state: OwnerState) => void = () => undefined;
    // Not a mock: those are shared state, and these tests run concurrently.
    let inspections = 0;
    const inspectOwner = () => {
      inspections += 1;
      return new Promise<OwnerState>((resolve) => (answer = resolve));
    };
    const context = setup({ inspectOwner });
    await writeFile(context.path, record({ heartbeatAt: Date.now() - 2 * MINUTE }));

    // Together these waits confirm that the owner is silent, but each one is too
    // short for the inspection. That is no reason to take the lock.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const startedAt = performance.now();
      const waiting = context.lock.acquire({ timeoutMs: 400 });
      await expect(waiting).rejects.toThrow(/Timed out after 400 ms/);
      expect(performance.now() - startedAt).toBeLessThan(5_000);
    }
    expect(inspections).toBe(1);

    answer("gone");
    const held = await context.lock.acquire({ timeoutMs: 400 });
    await held.release();
    expect(inspections).toBe(1);
  });

  it("does not remember an inspection that ran out of time", async () => {
    let inspections = 0;
    const inspectOwner = () => {
      inspections += 1;
      return inspections === 1
        ? Promise.reject<OwnerState>(new Error("out of time"))
        : Promise.resolve<OwnerState>("gone");
    };
    const context = setup({ inspectOwner });
    await writeFile(context.path, record({ heartbeatAt: Date.now() - 2 * MINUTE }));
    await expectTakenOver(context);
    expect(inspections).toBe(2);
  });
});
