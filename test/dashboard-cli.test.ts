import type { spawn as spawnType } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runDashboardCommand, type DashboardIO } from "../src/dashboard/cli.js";
import {
  checkLock,
  lockFilePath,
  readLock,
  writeLock,
} from "../src/dashboard/lifecycle.js";

const directories: string[] = [];

function makeLockDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "skimroom-dashboard-cli-"));
  directories.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function capture(): { io: DashboardIO; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      write: (message) => stdout.push(message),
      writeError: (message) => stderr.push(message),
    },
    stdout,
    stderr,
  };
}

describe("runDashboardCommand: argument validation", () => {
  it("shows usage on --help", async () => {
    const { io, stdout } = capture();
    const code = await runDashboardCommand(["--help"], io, {});
    expect(code).toBe(0);
    expect(stdout.join("")).toContain("skimroom dashboard");
  });

  it("rejects a non-loopback --host for the bare form", async () => {
    const { io, stderr } = capture();
    const code = await runDashboardCommand(["--host", "0.0.0.0"], io, {});
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("must be a loopback address");
  });

  it("rejects an invalid --port value", async () => {
    const { io, stderr } = capture();
    const code = await runDashboardCommand(["--port", "not-a-number"], io, {});
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("--port must be an integer");
  });

  it("rejects an unknown option", async () => {
    const { io, stderr } = capture();
    const code = await runDashboardCommand(["--nonsense"], io, {});
    expect(code).toBe(1);
    expect(stderr.join("")).toContain('Unknown option "--nonsense"');
  });
});

describe("runDashboardCommand: status/stop without a running dashboard", () => {
  it("status reports not running when no lock file exists", async () => {
    const lockDir = makeLockDir();
    const { io, stdout } = capture();
    const code = await runDashboardCommand(["status"], io, { lockDirectory: lockDir });
    expect(code).toBe(1);
    expect(stdout.join("")).toContain("not running");
  });

  it("stop is a no-op (exit 0) when no lock file exists", async () => {
    const lockDir = makeLockDir();
    const { io, stdout } = capture();
    const code = await runDashboardCommand(["stop"], io, { lockDirectory: lockDir });
    expect(code).toBe(0);
    expect(stdout.join("")).toContain("not running");
  });

  it("status clears and reports a stale lock file (dead pid) rather than claiming it's running", async () => {
    const lockDir = makeLockDir();
    await writeLock(lockFilePath(lockDir), {
      pid: 999_999,
      host: "127.0.0.1",
      port: 7878,
      startedAt: new Date().toISOString(),
    });
    const { io, stdout } = capture();
    const code = await runDashboardCommand(["status"], io, { lockDirectory: lockDir });
    expect(code).toBe(1);
    expect(stdout.join("")).toContain("stale lock file was cleared");
    const status = await checkLock(lockFilePath(lockDir));
    expect(status.kind).toBe("not-running");
  });

  it("stop clears a stale lock file without attempting to kill a live process", async () => {
    const lockDir = makeLockDir();
    await writeLock(lockFilePath(lockDir), {
      pid: 999_999,
      host: "127.0.0.1",
      port: 7878,
      startedAt: new Date().toISOString(),
    });
    const { io, stdout } = capture();
    const code = await runDashboardCommand(["stop"], io, { lockDirectory: lockDir });
    expect(code).toBe(0);
    expect(stdout.join("")).toContain("stale lock file was cleared");
  });
});

describe("runDashboardCommand: start detects an already-running dashboard", () => {
  it("reports already running instead of spawning a second instance", async () => {
    const lockDir = makeLockDir();
    await writeLock(lockFilePath(lockDir), {
      pid: process.pid,
      host: "127.0.0.1",
      port: 7878,
      startedAt: new Date().toISOString(),
    });
    const { io, stdout } = capture();
    let spawnCalled = false;
    const code = await runDashboardCommand(["start"], io, {
      lockDirectory: lockDir,
      spawnChild: ((): never => {
        spawnCalled = true;
        throw new Error("should not spawn when already running");
      }) as unknown as typeof spawnType,
    });
    expect(code).toBe(0);
    expect(stdout.join("")).toContain("already running");
    expect(spawnCalled).toBe(false);
  });

  it("never deletes a lock another process already overwrote with its own pid", async () => {
    // Regression test: a near-simultaneous second "start" could lose the
    // port race and time out waiting for health, but it must never delete
    // the lock a different (winning) process already wrote for itself.
    const lockDir = makeLockDir();
    const path = lockFilePath(lockDir);
    let killed = 0;
    const fakeChild = {
      pid: 424_242,
      unref: () => undefined,
      kill: () => (killed += 1),
    } as unknown as ReturnType<typeof spawnType>;
    const spawnChild = (() => fakeChild) as unknown as typeof spawnType;
    const otherPid = 515_151;
    setTimeout(() => {
      void writeLock(path, {
        pid: otherPid,
        host: "127.0.0.1",
        port: 7878,
        startedAt: new Date().toISOString(),
      });
    }, 50);
    const { io, stderr } = capture();
    const code = await runDashboardCommand(["start", "--port", "0"], io, {
      lockDirectory: lockDir,
      spawnChild,
    });
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("did not become ready");
    // The child that never became ready is stopped, not left untracked.
    expect(killed).toBe(1);
    const finalLock = await readLock(path);
    expect(finalLock?.pid).toBe(otherPid);
  }, 10_000);
});

function getJson(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(url, { method: "GET" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolvePromise({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.on("error", rejectPromise);
    req.end();
  });
}

describe("runDashboardCommand: bare foreground form", () => {
  it("starts on an ephemeral port, serves health, and stops cleanly on signal", async () => {
    const { io, stdout } = capture();
    let triggerShutdown: (() => void) | undefined;
    const runPromise = runDashboardCommand(["--port", "0"], io, {
      onSignal: (handler) => {
        triggerShutdown = handler;
        return () => {
          triggerShutdown = undefined;
        };
      },
    });
    const deadline = Date.now() + 3000;
    while (stdout.join("").length === 0 && Date.now() < deadline) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
    const started = stdout.join("");
    expect(started).toContain("Skimroom Dashboard running at http://127.0.0.1:");
    const url = /http:\/\/127\.0\.0\.1:\d+/.exec(started)?.[0];
    expect(url).toBeDefined();
    if (url !== undefined) {
      const health = await getJson(`${url}/api/v1/health`);
      expect(health.status).toBe(200);
    }
    expect(triggerShutdown).toBeDefined();
    triggerShutdown?.();
    const code = await runPromise;
    expect(code).toBe(0);
    expect(stdout.join("")).toContain("Skimroom Dashboard stopped.");
  });
});
