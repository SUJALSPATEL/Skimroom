/**
 * `skimroom dashboard [start|status|stop]` lifecycle commands.
 *
 * `skimroom dashboard` (bare) runs the dashboard in the foreground, printing
 * its URL and blocking until Ctrl+C -- the same convention `skimroom proxy
 * start` already uses. `start` instead launches a detached background
 * process and returns immediately; `status`/`stop` operate on that
 * background process via the lock file in `lifecycle.ts`.
 */
import { spawn } from "node:child_process";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

import { request as httpRequest } from "node:http";

import { SKIMROOM_STORAGE_DIR_ENV } from "../mcp/config.js";
import { isLoopbackHost } from "../proxy/local-proxy.js";
import {
  checkLock,
  isProcessAlive,
  lockFilePath,
  readLock,
  removeLock,
  writeLock,
} from "./lifecycle.js";
import { DashboardConfigurationError, DashboardServer } from "./server.js";

export interface DashboardIO {
  readonly write: (message: string) => void;
  readonly writeError: (message: string) => void;
}

/** Injectable runtime hooks, mirroring the rest of the CLI's test seams. */
export interface DashboardRuntime {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly cwd?: string | undefined;
  readonly cliEntrypoint?: string | undefined;
  readonly onSignal?: ((handler: () => void) => () => void) | undefined;
  readonly lockDirectory?: string | undefined;
  readonly spawnChild?: typeof spawn | undefined;
}

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 7878;

export const DASHBOARD_USAGE = `Usage:
  skimroom dashboard [--host <loopback>] [--port <port>] [--open]
  skimroom dashboard start [--host <loopback>] [--port <port>] [--open]
  skimroom dashboard status
  skimroom dashboard stop

Starts a local, read-only, loopback-only dashboard that visualizes Skimroom's
existing proxy activity, optimization metrics, agent integration status, and
durable storage state. The bare form and "start" both accept the same
options; the bare form runs in the foreground (Ctrl+C to stop), "start" runs
detached in the background.

Options:
  --host <loopback>  Bind address (default 127.0.0.1; must be loopback)
  --port <port>       TCP port (default 7878)
  --open              Print the URL only (no browser is opened automatically
                      unless your terminal/OS handles it)
  --help, -h          Show this help

Data sources: the dashboard reads the content-free proxy activity journal
(written only when a wrapped session configures --storage-dir or
${SKIMROOM_STORAGE_DIR_ENV}) and the durable content store's own statistics.
It never reads prompts, responses, tool output, or credentials.
`;

interface ParsedOptions {
  readonly host: string;
  readonly port: number;
  readonly open: boolean;
}

function parseOptions(
  args: readonly string[],
):
  | { readonly ok: true; readonly options: ParsedOptions }
  | { readonly ok: false; readonly error: string } {
  let host = DEFAULT_HOST;
  let port = DEFAULT_PORT;
  let open = false;
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    if (option === "--host") {
      const value = args[index + 1];
      if (value === undefined) return { ok: false, error: "--host requires a value" };
      host = value;
      index += 1;
    } else if (option === "--port") {
      const value = args[index + 1];
      if (value === undefined) return { ok: false, error: "--port requires a value" };
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
        return { ok: false, error: "--port must be an integer in [0, 65535]" };
      }
      port = parsed;
      index += 1;
    } else if (option === "--open") {
      open = true;
    } else {
      return { ok: false, error: `Unknown option "${option ?? ""}"` };
    }
  }
  return { ok: true, options: { host, port, open } };
}

function resolveStorageDirectory(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const raw = env[SKIMROOM_STORAGE_DIR_ENV];
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  if (!isAbsolute(raw) || raw.includes("\0")) {
    return undefined;
  }
  return raw;
}

function resolveStaticDirectory(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "public");
}

function defaultOnSignal(handler: () => void): () => void {
  const onSigint = (): void => {
    handler();
  };
  const onSigterm = (): void => {
    handler();
  };
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  return () => {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  };
}

async function probeHealth(url: string, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const req = httpRequest(
      new URL("/api/v1/health", url),
      { method: "GET", timeout: timeoutMs },
      (res) => {
        res.resume();
        resolvePromise((res.statusCode ?? 0) === 200);
      },
    );
    req.on("error", () => {
      resolvePromise(false);
    });
    req.on("timeout", () => {
      req.destroy();
      resolvePromise(false);
    });
    req.end();
  });
}

async function runForeground(
  options: ParsedOptions,
  io: DashboardIO,
  runtime: DashboardRuntime,
): Promise<number> {
  const env = runtime.env ?? process.env;
  const storageDirectory = resolveStorageDirectory(env);
  let server: DashboardServer;
  try {
    server = new DashboardServer({
      host: options.host,
      port: options.port,
      staticDirectory: resolveStaticDirectory(),
      ...(storageDirectory === undefined ? {} : { storageDirectory }),
    });
  } catch (error) {
    if (error instanceof DashboardConfigurationError) {
      io.writeError(`skimroom: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
  let address: { readonly host: string; readonly port: number; readonly url: string };
  try {
    address = await server.start();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EADDRINUSE") {
      io.writeError(
        `skimroom: port ${String(options.port)} is already in use. Pass --port <n> for a different port, or run "skimroom dashboard status" to check for an existing dashboard.\n`,
      );
      return 1;
    }
    throw error;
  }
  io.write(`Skimroom Dashboard running at ${address.url}\n`);
  if (storageDirectory === undefined) {
    io.write(
      "No durable storage configured: activity from other processes will not be visible. Set " +
        `${SKIMROOM_STORAGE_DIR_ENV} to the same directory a wrapped session uses to enable it.\n`,
    );
  }
  const onSignal = runtime.onSignal ?? defaultOnSignal;
  const shutdownRequested = new Promise<void>((resolveShutdown) => {
    const cleanup = onSignal(() => {
      cleanup();
      resolveShutdown();
    });
  });
  await shutdownRequested;
  await server.stop();
  io.write("Skimroom Dashboard stopped.\n");
  return 0;
}

async function runStart(
  args: readonly string[],
  io: DashboardIO,
  runtime: DashboardRuntime,
): Promise<number> {
  const parsed = parseOptions(args);
  if (!parsed.ok) {
    io.writeError(`skimroom: ${parsed.error}\n`);
    io.writeError(DASHBOARD_USAGE);
    return 1;
  }
  if (!isLoopbackHost(parsed.options.host)) {
    io.writeError(
      `skimroom: --host must be a loopback address (127.0.0.1, ::1, or localhost); got "${parsed.options.host}"\n`,
    );
    return 1;
  }
  const path = lockFilePath(runtime.lockDirectory);
  const status = await checkLock(path);
  if (status.kind === "running") {
    io.write(
      `Skimroom Dashboard is already running at http://${status.info.host}:${String(status.info.port)}\n`,
    );
    return 0;
  }
  if (status.kind === "stale") {
    await removeLock(path);
  }

  const cliEntrypoint = runtime.cliEntrypoint ?? process.argv[1];
  if (cliEntrypoint === undefined) {
    io.writeError(
      "skimroom: could not resolve the Skimroom CLI entrypoint to start a background dashboard process.\n",
    );
    return 1;
  }
  const spawnFn = runtime.spawnChild ?? spawn;
  const child = spawnFn(
    process.execPath,
    [
      cliEntrypoint,
      "dashboard",
      "--host",
      parsed.options.host,
      "--port",
      String(parsed.options.port),
      "--foreground",
    ],
    {
      detached: true,
      stdio: "ignore",
      env: runtime.env ?? process.env,
      cwd: runtime.cwd ?? process.cwd(),
    },
  );
  child.unref();
  if (child.pid === undefined) {
    io.writeError("skimroom: failed to launch the background dashboard process.\n");
    return 1;
  }

  const url = `http://${parsed.options.host}:${String(parsed.options.port)}`;
  await writeLock(path, {
    pid: child.pid,
    host: parsed.options.host,
    port: parsed.options.port,
    startedAt: new Date().toISOString(),
  });

  const deadline = Date.now() + 5_000;
  let healthy = false;
  while (Date.now() < deadline) {
    if (await probeHealth(url)) {
      healthy = true;
      break;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
  }
  if (!healthy) {
    // Only clear the lock if it still names the process this invocation
    // spawned: a near-simultaneous second "start" could have already lost
    // the port race and be about to time out here too, while the first
    // invocation's dashboard is alive and holds the lock correctly.
    // Deleting that lock would orphan a working dashboard as untracked.
    const current = await readLock(path);
    if (current?.pid === child.pid) {
      await removeLock(path);
    }
    // Nothing tracks this process any more, so do not leave it running.
    child.kill();
    io.writeError(
      `skimroom: the dashboard process did not become ready at ${url} within 5 seconds.\n`,
    );
    return 1;
  }
  io.write(`Skimroom Dashboard running at ${url}\n`);
  return 0;
}

async function runStatus(io: DashboardIO, runtime: DashboardRuntime): Promise<number> {
  const path = lockFilePath(runtime.lockDirectory);
  const status = await checkLock(path);
  if (status.kind === "not-running") {
    io.write("Skimroom Dashboard is not running.\n");
    return 1;
  }
  if (status.kind === "stale") {
    await removeLock(path);
    io.write("Skimroom Dashboard is not running (a stale lock file was cleared).\n");
    return 1;
  }
  const url = `http://${status.info.host}:${String(status.info.port)}`;
  const healthy = await probeHealth(url);
  io.write(
    `Skimroom Dashboard is running at ${url} (pid ${String(status.info.pid)}, started ${status.info.startedAt})${
      healthy ? "" : " -- process is alive but not responding to health checks"
    }\n`,
  );
  return 0;
}

async function runStop(io: DashboardIO, runtime: DashboardRuntime): Promise<number> {
  const path = lockFilePath(runtime.lockDirectory);
  const status = await checkLock(path);
  if (status.kind === "not-running") {
    io.write("Skimroom Dashboard is not running.\n");
    return 0;
  }
  if (status.kind === "stale") {
    await removeLock(path);
    io.write("Skimroom Dashboard is not running (a stale lock file was cleared).\n");
    return 0;
  }
  try {
    process.kill(status.info.pid);
  } catch {
    // Already gone; fall through to cleanup.
  }
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && isProcessAlive(status.info.pid)) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  await removeLock(path);
  io.write("Skimroom Dashboard stopped.\n");
  return 0;
}

/** Runs `skimroom dashboard [start|status|stop]`. */
export async function runDashboardCommand(
  argv: readonly string[],
  io: DashboardIO,
  runtime: DashboardRuntime = {},
): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.write(DASHBOARD_USAGE);
    return 0;
  }
  const first = argv[0];
  if (first === "status") {
    return runStatus(io, runtime);
  }
  if (first === "stop") {
    return runStop(io, runtime);
  }
  const isStart = first === "start";
  const rest = isStart ? argv.slice(1) : argv;
  if (isStart) {
    return runStart(rest, io, runtime);
  }
  // Bare `skimroom dashboard [options]` or the internal `--foreground` relaunch.
  const foregroundIndex = rest.indexOf("--foreground");
  const withoutForeground =
    foregroundIndex === -1
      ? rest
      : [...rest.slice(0, foregroundIndex), ...rest.slice(foregroundIndex + 1)];
  const parsed = parseOptions(withoutForeground);
  if (!parsed.ok) {
    io.writeError(`skimroom: ${parsed.error}\n`);
    io.writeError(DASHBOARD_USAGE);
    return 1;
  }
  if (!isLoopbackHost(parsed.options.host)) {
    io.writeError(
      `skimroom: --host must be a loopback address (127.0.0.1, ::1, or localhost); got "${parsed.options.host}"\n`,
    );
    return 1;
  }
  return runForeground(parsed.options, io, runtime);
}
