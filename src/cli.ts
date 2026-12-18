#!/usr/bin/env node
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ProxyConfigurationError, ProxyStartupError } from "./proxy/errors.js";
import { isLoopbackHost, LocalProxy, PROXY_STATUS_PATH } from "./proxy/local-proxy.js";
import type { ProxyStatus } from "./proxy/types.js";
import { VERSION } from "./version.js";

export interface CommandIO {
  readonly write: (message: string) => void;
  readonly writeError: (message: string) => void;
}

/**
 * Injectable runtime hooks for CLI tests. Production callers use the
 * default implementations, which bind real process signals and perform a
 * real HTTP status probe.
 */
export interface CliRuntime {
  readonly onSignal?: (handler: () => void) => () => void;
  readonly probeStatus?: (statusUrl: string, timeoutMs: number) => Promise<unknown>;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

const processIO: CommandIO = {
  write: (message) => {
    process.stdout.write(message);
  },
  writeError: (message) => {
    process.stderr.write(message);
  },
};

const USAGE = `skimroom ${VERSION}

Usage: skimroom <command>

Commands:
  --version, -v   Print the installed version
  --help, -h      Print this help
  proxy start     Start the local Anthropic proxy in the foreground
  proxy status    Check a running local proxy
  mcp serve       Run the local MCP server over STDIO

Skimroom is a local-first agent context optimization runtime.
Run "skimroom proxy --help" or "skimroom mcp --help" for command options.
`;

const PROXY_USAGE = `Usage:
  skimroom proxy start [--host <loopback>] [--port <port>] [--upstream-url <url>]
  skimroom proxy status [--url <loopback-url>]

Commands:
  start    Start the local proxy in the foreground (observe-only mode)
  status   Probe a running local proxy's diagnostic endpoint

Options:
  --host <loopback>       Bind address for start (default 127.0.0.1)
  --port <port>           TCP port for start, 0 for ephemeral (default 8787)
  --upstream-url <url>    Trusted upstream origin override for start
  --url <loopback-url>    Proxy origin for status (default http://127.0.0.1:8787)
`;

const DEFAULT_STATUS_URL = "http://127.0.0.1:8787";
const STATUS_PROBE_TIMEOUT_MS = 2000;
const MAX_STATUS_BODY_BYTES = 64 * 1024;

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

function defaultProbeStatus(statusUrl: string, timeoutMs: number): Promise<unknown> {
  return new Promise((resolvePromise, rejectPromise) => {
    const target = new URL(statusUrl);
    const requestFn = target.protocol === "https:" ? httpsRequest : httpRequest;
    const req = requestFn(
      target,
      {
        method: "GET",
        agent: false,
        timeout: timeoutMs,
        headers: { accept: "application/json" },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_STATUS_BODY_BYTES) {
            res.destroy();
            rejectPromise(new Error("status response is too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (res.statusCode !== 200) {
            rejectPromise(new Error("status endpoint returned an error"));
            return;
          }
          try {
            resolvePromise(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
          } catch {
            rejectPromise(new Error("invalid status payload"));
          }
        });
        res.on("error", () => {
          rejectPromise(new Error("status response failed"));
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("status request timed out"));
    });
    req.on("error", () => {
      rejectPromise(new Error("status request failed"));
    });
    req.end();
  });
}

function resolveStatusProbeUrl(raw: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" || parsed.username !== "" || parsed.password !== "") {
    return undefined;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!isLoopbackHost(hostname)) {
    return undefined;
  }
  if (
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return undefined;
  }
  return new URL(PROXY_STATUS_PATH, parsed.origin).toString();
}

function parseProxyStatusPayload(value: unknown): ProxyStatus | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const version = record["version"];
  const provider = record["provider"];
  const providerName = record["providerName"];
  const address = record["address"];
  const uptimeMs = record["uptimeMs"];
  if (
    record["name"] !== "skimroom" ||
    record["status"] !== "running" ||
    record["mode"] !== "observe-only" ||
    record["optimization"] !== "none" ||
    typeof version !== "string" ||
    typeof provider !== "string" ||
    typeof providerName !== "string" ||
    typeof address !== "string" ||
    typeof uptimeMs !== "number"
  ) {
    return undefined;
  }
  return {
    name: "skimroom",
    version,
    status: "running",
    provider,
    providerName,
    address,
    mode: "observe-only",
    optimization: "none",
    uptimeMs,
  };
}

function formatProxyStatus(status: ProxyStatus): string {
  return [
    "Skimroom Local Proxy",
    "Status: Running",
    `Provider: ${status.providerName}`,
    `Address: ${status.address}`,
    "Mode: Observe-only",
    "Optimization: No request transformations",
    `Version: ${status.version}`,
    "",
  ].join("\n");
}

interface StartArguments {
  readonly host?: string;
  readonly port?: number;
  readonly upstreamBaseUrl?: string;
}

function parseStartArguments(
  args: readonly string[],
):
  | { readonly ok: true; readonly options: StartArguments }
  | { readonly ok: false; readonly error: string } {
  let host: string | undefined;
  let port: number | undefined;
  let upstreamBaseUrl: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    const value = args[index + 1];
    if (option === "--host") {
      if (value === undefined) {
        return { ok: false, error: "--host requires a value" };
      }
      host = value;
      index += 1;
    } else if (option === "--port") {
      if (value === undefined || !/^\d+$/.test(value)) {
        return { ok: false, error: "--port requires an integer port" };
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed > 65_535) {
        return { ok: false, error: `Invalid port "${value}"` };
      }
      port = parsed;
      index += 1;
    } else if (option === "--upstream-url") {
      if (value === undefined) {
        return { ok: false, error: "--upstream-url requires a value" };
      }
      upstreamBaseUrl = value;
      index += 1;
    } else {
      return { ok: false, error: `Unknown option "${option ?? ""}"` };
    }
  }
  return {
    ok: true,
    options: {
      ...(host === undefined ? {} : { host }),
      ...(port === undefined ? {} : { port }),
      ...(upstreamBaseUrl === undefined ? {} : { upstreamBaseUrl }),
    },
  };
}

function parseStatusArguments(
  args: readonly string[],
):
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly error: string } {
  let url: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    const value = args[index + 1];
    if (option === "--url") {
      if (value === undefined) {
        return { ok: false, error: "--url requires a value" };
      }
      url = value;
      index += 1;
    } else {
      return { ok: false, error: `Unknown option "${option ?? ""}"` };
    }
  }
  return { ok: true, url: url ?? DEFAULT_STATUS_URL };
}

async function runProxyStart(
  args: readonly string[],
  io: CommandIO,
  runtime: CliRuntime,
): Promise<number> {
  const parsed = parseStartArguments(args);
  if (!parsed.ok) {
    io.writeError(`skimroom: ${parsed.error}\n`);
    io.writeError(PROXY_USAGE);
    return 1;
  }
  let proxy: LocalProxy;
  try {
    proxy = new LocalProxy(parsed.options);
  } catch (error) {
    if (error instanceof ProxyConfigurationError) {
      io.writeError(`skimroom: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
  try {
    await proxy.start();
  } catch (error) {
    if (error instanceof ProxyStartupError) {
      io.writeError(`skimroom: ${error.message}\n`);
      return 1;
    }
    throw error;
  }

  const status = proxy.status();
  if (status === undefined) {
    await proxy.stop();
    io.writeError("skimroom: local proxy failed to report its listening address\n");
    return 1;
  }

  const onSignal = runtime.onSignal ?? defaultOnSignal;
  let cleanup = (): void => undefined;
  const shutdownRequested = new Promise<void>((resolveShutdown) => {
    cleanup = onSignal(() => {
      resolveShutdown();
    });
  });
  io.write(formatProxyStatus(status));
  await shutdownRequested;
  cleanup();
  await proxy.stop();
  io.write("Skimroom Local Proxy stopped.\n");
  return 0;
}

async function runProxyStatus(
  args: readonly string[],
  io: CommandIO,
  runtime: CliRuntime,
): Promise<number> {
  const parsed = parseStatusArguments(args);
  if (!parsed.ok) {
    io.writeError(`skimroom: ${parsed.error}\n`);
    io.writeError(PROXY_USAGE);
    return 1;
  }
  const probeUrl = resolveStatusProbeUrl(parsed.url);
  if (probeUrl === undefined) {
    io.writeError(
      "skimroom: --url must be a loopback http:// origin such as http://127.0.0.1:8787\n",
    );
    return 1;
  }
  const probeStatus = runtime.probeStatus ?? defaultProbeStatus;
  let payload: unknown;
  try {
    payload = await probeStatus(probeUrl, STATUS_PROBE_TIMEOUT_MS);
  } catch {
    io.writeError(`skimroom: no running Skimroom Local Proxy at ${parsed.url}\n`);
    return 1;
  }
  const status = parseProxyStatusPayload(payload);
  if (status === undefined) {
    io.writeError("skimroom: unexpected response from the local proxy status endpoint\n");
    return 1;
  }
  io.write(formatProxyStatus(status));
  return 0;
}

function runProxy(
  argv: readonly string[],
  io: CommandIO,
  runtime: CliRuntime,
): number | Promise<number> {
  const subcommand = argv[0];
  if (subcommand === undefined || subcommand === "--help" || subcommand === "-h") {
    io.write(PROXY_USAGE);
    return 0;
  }
  const args = argv.slice(1);
  if (args.includes("--help") || args.includes("-h")) {
    io.write(PROXY_USAGE);
    return 0;
  }
  if (subcommand === "start") {
    return runProxyStart(args, io, runtime);
  }
  if (subcommand === "status") {
    return runProxyStatus(args, io, runtime);
  }
  io.writeError(`skimroom: unknown proxy command "${subcommand}"\n`);
  io.writeError('Run "skimroom proxy --help" for usage.\n');
  return 1;
}

const defaultCliRuntime: CliRuntime = {};

/**
 * Runs the CLI and returns the process exit code, or a promise of the exit
 * code for foreground commands such as `proxy start`.
 *
 * IO and runtime hooks are injected so command behavior can be tested
 * without touching the real process streams or signals.
 */
export function run(
  argv: readonly string[],
  io: CommandIO = processIO,
  runtime: CliRuntime = defaultCliRuntime,
): number | Promise<number> {
  const command = argv[0];

  switch (command) {
    case "--version":
    case "-v":
      io.write(`${VERSION}\n`);
      return 0;
    case "--help":
    case "-h":
    case undefined:
      io.write(USAGE);
      return 0;
    case "proxy":
      return runProxy(argv.slice(1), io, runtime);
    case "mcp":
      return import("./mcp/cli.js").then((module) =>
        module.runMcpCommand(argv.slice(1), io, runtime),
      );
    default:
      io.writeError(`skimroom: unknown command "${command}"\n`);
      io.writeError('Run "skimroom --help" for usage.\n');
      return 1;
  }
}

const entry = process.argv[1];

if (entry !== undefined && resolve(entry) === fileURLToPath(import.meta.url)) {
  const outcome = run(process.argv.slice(2));
  if (typeof outcome === "number") {
    process.exitCode = outcome;
  } else {
    outcome
      .then((code) => {
        process.exitCode = code;
      })
      .catch(() => {
        process.stderr.write("skimroom: unexpected CLI failure\n");
        process.exitCode = 1;
      });
  }
}
