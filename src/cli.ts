#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

import { SKIMROOM_STORAGE_DIR_ENV } from "./mcp/config.js";
import { ProxyConfigurationError, ProxyStartupError } from "./proxy/errors.js";
import { isLoopbackHost, LocalProxy, PROXY_STATUS_PATH } from "./proxy/local-proxy.js";
import {
  isToolResultStrategyName,
  transformationStrategyLabel,
} from "./proxy/transformation.js";
import {
  DEFAULT_TOOL_RESULT_STRATEGY_NAMES,
  OPT_IN_TOOL_RESULT_STRATEGY_NAMES,
  strategyRequiresStorage,
  TOOL_RESULT_STRATEGY_NAMES,
  type ResolvedToolResultConfig,
  type ToolResultStrategyName,
} from "./proxy/transformation-types.js";
import type { ProxyStatus } from "./proxy/types.js";
import { DurableContentStore } from "./storage/durable-content-store.js";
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
  wrap claude     Run Claude Code behind a session-scoped local proxy
  wrap codex      Run Codex behind a session-scoped local proxy
  wrap gemini     Run Gemini CLI behind a session-scoped local proxy
  doctor          Run read-only diagnostics for Claude Code, Codex, and Gemini CLI integration
  proxy start     Start the local Anthropic proxy in the foreground
  proxy status    Check a running local proxy
  mcp serve       Run the local MCP server over STDIO
  dashboard       Start a local, read-only activity/metrics dashboard

Skimroom is a local-first agent context optimization runtime (public alpha).
Wrapped sessions and the proxy are observe-only unless you pass
--optimize-tool-results.

Run "skimroom wrap --help", "skimroom proxy --help", or "skimroom mcp --help"
for command options.
`;

const PROXY_USAGE = `Usage:
  skimroom proxy start [--host <loopback>] [--port <port>] [--upstream-url <url>]
                       [--optimize-tool-results] [--tool-result-min-bytes <n>]
                       [--tool-result-min-savings-bytes <n>] [--tool-result-min-savings-ratio <r>]
                       [--tool-result-strategies <list>] [--storage-dir <absolute-path>]
  skimroom proxy status [--url <loopback-url>]

Commands:
  start    Start the local proxy in the foreground (observe-only by default)
  status   Probe a running local proxy's diagnostic endpoint

Options:
  --host <loopback>       Bind address for start (default 127.0.0.1)
  --port <port>           TCP port for start, 0 for ephemeral (default 8787)
  --upstream-url <url>    Trusted upstream origin override for start
  --optimize-tool-results Enable opt-in live optimization of eligible Anthropic
                          tool-result string content before forwarding
  --tool-result-strategies <list>
                          Comma-separated strategies to use. Default:
                          ${DEFAULT_TOOL_RESULT_STRATEGY_NAMES.join(",")}
                          Opt-in (experimental):
                          ${OPT_IN_TOOL_RESULT_STRATEGY_NAMES.join(",") || "(none)"}
  --tool-result-min-bytes <n>
                          Minimum tool-result size in bytes to consider
  --tool-result-min-savings-bytes <n>
                          Minimum bytes the delivered content must save
  --tool-result-min-savings-ratio <r>
                          Minimum fraction [0,1) of original bytes saved
  --storage-dir <absolute-path>
                          Durable content directory shared with the MCP server;
                          required for reversible strategies
  --url <loopback-url>    Proxy origin for status (default http://127.0.0.1:8787)

Environment:
  ${SKIMROOM_STORAGE_DIR_ENV}  Persistent storage directory used when --storage-dir
                        is omitted. There is no default storage directory.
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
  const mode = record["mode"];
  const optimization = record["optimization"];
  const validMode =
    (mode === "observe-only" && optimization === "none") ||
    (mode === "tool-results" && optimization === "tool-results");
  if (
    record["name"] !== "skimroom" ||
    record["status"] !== "running" ||
    !validMode ||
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
    mode,
    optimization,
    uptimeMs,
  };
}

function formatProxyStatus(status: ProxyStatus): string {
  const toolResults = status.mode === "tool-results";
  return [
    "Skimroom Local Proxy",
    "Status: Running",
    `Provider: ${status.providerName}`,
    `Address: ${status.address}`,
    `Mode: ${toolResults ? "Tool-result optimization" : "Observe-only"}`,
    `Optimization: ${toolResults ? "Live tool-result optimization" : "No request transformations"}`,
    `Version: ${status.version}`,
    "",
  ].join("\n");
}

interface StartArguments {
  readonly host?: string;
  readonly port?: number;
  readonly upstreamBaseUrl?: string;
  readonly transformation?: {
    readonly mode: "enabled";
    readonly toolResults: {
      readonly enabled: true;
      readonly strategies?: readonly ToolResultStrategyName[];
      readonly minInputBytes?: number;
      readonly minSavingsBytes?: number;
      readonly minSavingsRatio?: number;
      readonly storage?: DurableContentStore;
    };
  };
}

function parseStrategies(
  value: string,
):
  | { readonly ok: true; readonly strategies: readonly ToolResultStrategyName[] }
  | { readonly ok: false; readonly error: string } {
  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) {
    return {
      ok: false,
      error: "--tool-result-strategies requires at least one strategy name",
    };
  }
  const strategies: ToolResultStrategyName[] = [];
  for (const entry of entries) {
    if (!isToolResultStrategyName(entry)) {
      return {
        ok: false,
        error: `Unknown tool-result strategy "${entry}". Supported: ${TOOL_RESULT_STRATEGY_NAMES.join(", ")}`,
      };
    }
    if (!strategies.includes(entry)) {
      strategies.push(entry);
    }
  }
  return { ok: true, strategies };
}

function parseStartArguments(
  args: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
):
  | { readonly ok: true; readonly options: StartArguments }
  | { readonly ok: false; readonly error: string } {
  let host: string | undefined;
  let port: number | undefined;
  let upstreamBaseUrl: string | undefined;
  let optimizeToolResults = false;
  let strategies: readonly ToolResultStrategyName[] | undefined;
  let minInputBytes: number | undefined;
  let minSavingsBytes: number | undefined;
  let minSavingsRatio: number | undefined;
  let storageDir: string | undefined;

  const readInteger = (
    option: string,
    value: string | undefined,
    minimum: number,
  ):
    | { readonly ok: true; readonly value: number }
    | { readonly ok: false; readonly error: string } => {
    if (value === undefined || !/^\d+$/.test(value)) {
      return {
        ok: false,
        error: `${option} requires an integer greater than or equal to ${String(minimum)}`,
      };
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < minimum) {
      return {
        ok: false,
        error: `${option} requires an integer greater than or equal to ${String(minimum)}`,
      };
    }
    return { ok: true, value: parsed };
  };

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
    } else if (option === "--optimize-tool-results") {
      optimizeToolResults = true;
    } else if (option === "--tool-result-strategies") {
      if (value === undefined) {
        return { ok: false, error: "--tool-result-strategies requires a value" };
      }
      const parsed = parseStrategies(value);
      if (!parsed.ok) {
        return parsed;
      }
      strategies = parsed.strategies;
      index += 1;
    } else if (option === "--tool-result-min-bytes") {
      const parsed = readInteger(option, value, 1);
      if (!parsed.ok) {
        return parsed;
      }
      minInputBytes = parsed.value;
      index += 1;
    } else if (option === "--tool-result-min-savings-bytes") {
      const parsed = readInteger(option, value, 0);
      if (!parsed.ok) {
        return parsed;
      }
      minSavingsBytes = parsed.value;
      index += 1;
    } else if (option === "--tool-result-min-savings-ratio") {
      if (value === undefined || value.trim() === "") {
        return { ok: false, error: "--tool-result-min-savings-ratio requires a value" };
      }
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed >= 1) {
        return {
          ok: false,
          error: "--tool-result-min-savings-ratio must be a finite number in [0, 1)",
        };
      }
      minSavingsRatio = parsed;
      index += 1;
    } else if (option === "--storage-dir") {
      if (value === undefined) {
        return { ok: false, error: "--storage-dir requires an absolute path" };
      }
      if (value.includes("\0") || value.trim().length === 0 || !isAbsolute(value)) {
        return {
          ok: false,
          error: "--storage-dir must be an absolute path to a durable storage directory",
        };
      }
      storageDir = value;
      index += 1;
    } else {
      return { ok: false, error: `Unknown option "${option ?? ""}"` };
    }
  }

  const options: StartArguments = {
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port }),
    ...(upstreamBaseUrl === undefined ? {} : { upstreamBaseUrl }),
  };

  if (optimizeToolResults) {
    // Fall back to the same environment variable the MCP server uses so both
    // processes resolve the same durable store. There is no implicit default,
    // and an ambient variable has no effect on observe-only runs.
    if (storageDir === undefined) {
      const environmentValue = env?.[SKIMROOM_STORAGE_DIR_ENV];
      if (environmentValue !== undefined && environmentValue.trim().length > 0) {
        if (!isAbsolute(environmentValue) || environmentValue.includes("\0")) {
          return {
            ok: false,
            error: `${SKIMROOM_STORAGE_DIR_ENV} must be an absolute path to a durable storage directory`,
          };
        }
        storageDir = environmentValue;
      }
    }
    const store =
      storageDir === undefined
        ? undefined
        : new DurableContentStore({ directory: storageDir });
    const toolResults: NonNullable<StartArguments["transformation"]>["toolResults"] = {
      enabled: true,
      ...(strategies === undefined ? {} : { strategies }),
      ...(minInputBytes === undefined ? {} : { minInputBytes }),
      ...(minSavingsBytes === undefined ? {} : { minSavingsBytes }),
      ...(minSavingsRatio === undefined ? {} : { minSavingsRatio }),
      ...(store === undefined ? {} : { storage: store }),
    };
    return {
      ok: true,
      options: {
        ...options,
        transformation: { mode: "enabled", toolResults },
      },
    };
  } else if (
    storageDir !== undefined ||
    strategies !== undefined ||
    minInputBytes !== undefined ||
    minSavingsBytes !== undefined ||
    minSavingsRatio !== undefined
  ) {
    return {
      ok: false,
      error: "tool-result optimization options require --optimize-tool-results",
    };
  }

  return { ok: true, options };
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
  const parsed = parseStartArguments(args, runtime.env ?? process.env);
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

  const transformationConfig: ResolvedToolResultConfig | undefined =
    proxy.toolResultConfig;
  if (transformationConfig !== undefined) {
    io.writeError(
      `Skimroom live tool-result optimization: ${transformationStrategyLabel(transformationConfig)}\n`,
    );
    if (transformationConfig.storage !== undefined) {
      const storageDirectory =
        "directory" in transformationConfig.storage &&
        typeof (transformationConfig.storage as { directory?: unknown }).directory ===
          "string"
          ? ` at ${(transformationConfig.storage as { directory: string }).directory}`
          : "";
      if (transformationConfig.strategies.some(strategyRequiresStorage)) {
        io.writeError(
          `Reversible optimization retains originals in durable storage${storageDirectory}.\n` +
            "Retrieval requires the Skimroom MCP server to be registered with this same " +
            "storage directory (SKIMROOM_STORAGE_DIR or --storage-dir). The proxy cannot " +
            "verify whether your agent has the MCP server connected; if it is not connected, " +
            "original content will not be retrievable through retrieve_original.\n",
        );
      } else {
        io.writeError(
          `Durable storage configured${storageDirectory}; retrieval requires the Skimroom MCP ` +
            "server to be registered with the same storage directory.\n",
        );
      }
    } else if (transformationConfig.strategies.some(strategyRequiresStorage)) {
      io.writeError(
        "No durable storage directory configured: reversible optimization is skipped. " +
          "Pass --storage-dir <absolute-path> or set SKIMROOM_STORAGE_DIR to the same " +
          "directory used by the Skimroom MCP server.\n",
      );
    }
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
    case "wrap":
      return import("./agents/wrap.js").then((module) =>
        module.runWrapCommand(argv.slice(1), io, runtime),
      );
    case "doctor":
      return import("./doctor.js").then((module) =>
        module.runDoctor(argv.slice(1), io, runtime),
      );
    case "proxy":
      return runProxy(argv.slice(1), io, runtime);
    case "mcp":
      return import("./mcp/cli.js").then((module) =>
        module.runMcpCommand(argv.slice(1), io, runtime),
      );
    case "dashboard":
      return Promise.all([import("./dashboard/cli.js"), import("./agents/wrap.js")]).then(
        ([dashboardModule, wrapModule]) =>
          dashboardModule.runDashboardCommand(argv.slice(1), io, {
            env: runtime.env,
            cliEntrypoint: wrapModule.resolveInstalledCliEntrypoint(),
          }),
      );
    default:
      io.writeError(`skimroom: unknown command "${command}"\n`);
      io.writeError('Run "skimroom --help" for usage.\n');
      return 1;
  }
}

/**
 * Whether this module is the program being run. npm installs the command as a
 * symbolic link on Linux and macOS, so both sides are resolved to real paths.
 */
function isProgramEntry(entry: string | undefined): boolean {
  if (entry === undefined) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isProgramEntry(process.argv[1])) {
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
