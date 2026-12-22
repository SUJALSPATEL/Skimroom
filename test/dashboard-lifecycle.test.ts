import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  checkLock,
  isProcessAlive,
  lockFilePath,
  readLock,
  removeLock,
  writeLock,
} from "../src/dashboard/lifecycle.js";

const directories: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "skimroom-dashboard-lock-"));
  directories.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("isProcessAlive", () => {
  it("reports the current process as alive", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it("reports a very unlikely-to-exist pid as not alive", () => {
    expect(isProcessAlive(999_999)).toBe(false);
  });
});

describe("lock file read/write", () => {
  it("returns undefined for a missing lock file", async () => {
    const dir = makeDir();
    expect(await readLock(lockFilePath(dir))).toBeUndefined();
  });

  it("returns undefined for a corrupt lock file rather than throwing", async () => {
    const dir = makeDir();
    const path = lockFilePath(dir);
    writeFileSync(path, "{not json", "utf8");
    expect(await readLock(path)).toBeUndefined();
  });

  it("writes and reads back a well-formed lock", async () => {
    const dir = makeDir();
    const path = lockFilePath(dir);
    await writeLock(path, {
      pid: process.pid,
      host: "127.0.0.1",
      port: 7878,
      startedAt: new Date().toISOString(),
    });
    const info = await readLock(path);
    expect(info?.pid).toBe(process.pid);
    expect(info?.port).toBe(7878);
  });

  it("removeLock is idempotent on a missing file", async () => {
    const dir = makeDir();
    await expect(removeLock(lockFilePath(dir))).resolves.toBeUndefined();
  });
});

describe("checkLock", () => {
  it("reports not-running when no lock file exists", async () => {
    const dir = makeDir();
    const status = await checkLock(lockFilePath(dir));
    expect(status.kind).toBe("not-running");
  });

  it("reports running when the lock's pid is alive", async () => {
    const dir = makeDir();
    const path = lockFilePath(dir);
    await writeLock(path, {
      pid: process.pid,
      host: "127.0.0.1",
      port: 7878,
      startedAt: new Date().toISOString(),
    });
    const status = await checkLock(path);
    expect(status.kind).toBe("running");
  });

  it("reports stale when the lock's pid is not alive, and does not delete it itself", async () => {
    const dir = makeDir();
    const path = lockFilePath(dir);
    await writeLock(path, {
      pid: 999_999,
      host: "127.0.0.1",
      port: 7878,
      startedAt: new Date().toISOString(),
    });
    const status = await checkLock(path);
    expect(status.kind).toBe("stale");
    // checkLock only classifies; callers decide whether to clear it.
    expect(await readLock(path)).toBeDefined();
  });
});
