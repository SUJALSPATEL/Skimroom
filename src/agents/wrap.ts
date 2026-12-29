/**
 * Agent wrapping orchestration (`skimroom wrap <agent>`).
 *
 * Shared lifecycle for every wrapped agent:
 * validate arguments -> adapter preflight (discovery, version, auth,
 * conflicts) -> initialize durable storage when configured -> start the local
 * loopback proxy -> resolve the session MCP registration -> build
 * session-scoped agent configuration -> launch the child interactively -> keep
 * the proxy alive until the agent exits -> stop the proxy -> remove temporary
 * files -> propagate the child's exit status.
 *
 * Agent-specific behavior (Claude Code, Codex) lives in adapter modules; this
 * file owns option parsing, storage resolution, proxy and MCP lifecycle,
 * child-process supervision, signal forwarding, and cleanup.
 *
 * Any initialization failure stops before the agent is launched. The parent
 * never exits while the child is still running unless explicitly terminated.
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

import { buildAgentSpawnCommand, type AgentAdapter } from "./adapter.js";
import { buildClaudeSessionArgs, createClaudeAdapter } from "./claude-adapter.js";
import { createCodexAdapter } from "./codex-adapter.js";
import { createGeminiAgentAdapter } from "./gemini-adapter.js";
import { buildSkimroomMcpServerEntry } from "./session.js";
import { appendDashboardEvent, toDashboardEvent } from "../dashboard/events.js";
import { SKIMROOM_STORAGE_DIR_ENV } from "../mcp/config.js";
import { ProxyConfigurationError, ProxyStartupError } from "../proxy/errors.js";
import { LocalProxy } from "../proxy/local-proxy.js";
import { isToolResultStrategyName } from "../proxy/transformation.js";
import {
  DEFAULT_TOOL_RESULT_STRATEGY_NAMES,
  OPT_IN_TOOL_RESULT_STRATEGY_NAMES,
  strategyRequiresStorage,
  TOOL_RESULT_STRATEGY_NAMES,
  type ProxyTransformationOptions,
  type ToolResultStrategyName,
} from "../proxy/transformation-types.js";
import { DurableContentStore } from "../storage/durable-content-store.js";

export { buildClaudeSessionArgs };

/** Minimal command IO surface used by the wrapper and doctor. */
export interface WrapIO {
  readonly write: (message: string) => void;
  readonly writeError: (message: string) => void;
  /** Whether the parent's STDIN is a TTY, used for interactive hints only. */
  readonly isTTY?: boolean | undefined;
}

/** Test and embedding hooks for {@link runWrapClaude} and {@link runWrapCodex}. */
export interface WrapRuntime {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly cwd?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly tempRoot?: string | undefined;
  /** Absolute path of the installed Skimroom CLI entrypoint for MCP registration. */
  readonly cliEntrypoint?: string | undefined;
  readonly nodeExecutable?: string | undefined;
  /** Test hook: spawns a child process. Defaults to `child_process.spawn`. */
  readonly spawnChild?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => ChildProcess;
  /** Test hook: signal hub used to observe termination requests. */
  readonly signalHub?: SignalHub | undefined;
  /** Test hook: grace period before a signalled child is force-killed. */
  readonly signalGraceMs?: number | undefined;
}

/** Process-signal hook used while the wrapped child is running. */
export interface SignalHub {
  /** Registers listeners; returns a function that removes them. */
  readonly listen: (handler: (signal: NodeJS.Signals) => void) => () => void;
}

function defaultSignalHub(platform: NodeJS.Platform): SignalHub {
  return {
    listen: (handler) => {
      const signals: NodeJS.Signals[] =
        platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"];
      const listeners = new Map<NodeJS.Signals, () => void>();
      for (const signal of signals) {
        const listener = (): void => {
          handler(signal);
        };
        listeners.set(signal, listener);
        // `prependListener` runs before any runtime-installed handler so the
        // parent never exits before cleanup, while the child still receives
        // the same terminal signal through the shared console/process group.
        process.prependListener(signal, listener);
      }
      return () => {
        for (const [signal, listener] of listeners) {
          process.removeListener(signal, listener);
        }
      };
    },
  };
}

/**
 * Force-terminates a spawned agent process, including any process it
 * launched through an intermediate shell.
 *
 * On Windows, a `.cmd`/`.bat` agent shim is spawned through `cmd.exe`
 * (`buildAgentSpawnCommand`); `child.kill()` only terminates that `cmd.exe`
 * wrapper, leaving the real agent executable (for example `codex.exe`)
 * running as an orphan. `taskkill /T` terminates the whole process tree
 * rooted at the spawned PID instead. POSIX platforms have no such
 * intermediate shell for native/cmd-shim spawns, so a direct `SIGKILL` is
 * sufficient there.
 */
function directKill(child: ChildProcess): void {
  try {
    child.kill("SIGKILL");
  } catch {
    // The child may already have exited.
  }
}

function forceKillProcessTree(child: ChildProcess, platform: NodeJS.Platform): void {
  if (platform === "win32" && child.pid !== undefined) {
    try {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
      });
      // `spawn` can fail asynchronously (missing/unspawnable taskkill.exe on a
      // locked-down PATH or hardened runner) via an "error" event rather than
      // a synchronous throw. An EventEmitter with no "error" listener throws
      // on that event and would crash the process from inside this
      // setTimeout callback, so a listener is required even though the
      // fallback below already covers the failure.
      killer.on("error", () => {
        directKill(child);
      });
      return;
    } catch {
      // Fall through to a direct kill if taskkill itself could not be spawned.
    }
  }
  directKill(child);
}

/** Parsed options for `skimroom wrap <agent>`. */
export interface WrapArguments {
  readonly host?: string;
  readonly port?: number;
  readonly upstreamBaseUrl?: string;
  readonly optimizeToolResults: boolean;
  readonly strategies?: readonly ToolResultStrategyName[];
  readonly minInputBytes?: number;
  readonly minSavingsBytes?: number;
  readonly minSavingsRatio?: number;
  /** Raw storage directory value before wrap-specific resolution. */
  readonly storageDir?: string;
  readonly overrideBaseUrl: boolean;
  /** Explicitly allow overriding an existing custom provider configuration. */
  readonly overrideProvider: boolean;
  /**
   * Arguments forwarded verbatim to the wrapped agent after `--`. Kept under
   * the original `claudeArgs` name for compatibility with existing callers.
   */
  readonly claudeArgs: readonly string[];
}

/** Extra routing text appended after `--storage-dir` in wrap usage. */
export const WRAP_USAGE = `Usage:
  skimroom wrap claude [options] [-- <claude arguments>]
  skimroom wrap codex [options] [-- <codex arguments>]
  skimroom wrap gemini [options] [-- <gemini arguments>]

Runs Claude Code, Codex, or Gemini CLI for one session behind a
programmatically managed Skimroom local proxy. The proxy, routing settings,
and MCP registration exist only for the lifetime of the wrapped session; no
agent configuration file is modified.

Options:
  --optimize-tool-results Enable opt-in live optimization of eligible content
                          before forwarding: Anthropic tool_result strings on
                          Claude Code, OpenAI function_call_output strings and
                          custom_tool_call_output text on Codex, Gemini
                          functionResponse.response.output strings on Gemini
                          CLI. All default to observe-only.
  --storage-dir <path>    Durable directory shared by the proxy and the
                          Skimroom MCP server; required for reversible log
                          compaction (relative paths resolve from the current
                          directory)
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
  --host <loopback>       Bind address for the local proxy (default 127.0.0.1)
  --port <port>           TCP port for the local proxy, 0 for an ephemeral port
                          (default 0; an ephemeral port is preferred)
  --upstream-url <url>    Trusted upstream origin override for the local proxy
  --override-base-url     Explicitly allow routing this session through
                          Skimroom when ANTHROPIC_BASE_URL or Claude settings
                          already configure another custom endpoint (Claude
                          Code only)
  --override-provider     Explicitly allow Codex provider overrides when the
                          existing Codex configuration already selects a custom
                          model provider or base URL (Codex only)
  --help, -h              Show this help

Claude Code arguments:
  Everything after \`--\` is forwarded verbatim to Claude Code, for example
  \`skimroom wrap claude -- --continue\` or \`-- --resume <session-id>\`.
  Claude options that conflict with Skimroom's session settings flags
  (--settings, --mcp-config) are composed when safe and refused otherwise.

Codex arguments:
  Everything after \`--\` is forwarded verbatim to Codex, for example
  \`skimroom wrap codex -- resume --last\`, \`-- --model <model>\`, or
  \`-- --sandbox workspace-write\`.

Authentication:
  A custom base URL does not replace a Claude subscription login. Wrapped
  Claude sessions require a gateway credential the local proxy can forward:
  ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY, or a Claude Code apiKeyHelper.
  Wrapped Codex sessions keep the existing Codex authentication state (stored
  sign-in credentials in CODEX_HOME, or OPENAI_API_KEY / CODEX_API_KEY when no
  stored sign-in exists) and never read or copy auth.json. Skimroom never
  prints, copies, generates, or switches credentials and never runs login or
  logout commands.

Verifying routing:
  Claude Code: after it starts, run /status inside it and check that the
  "Anthropic base URL" line shows this session's local proxy address, and that
  the auth line names Auth token, API key, or apiKeyHelper rather than a
  subscription Login method. Codex: the startup banner or \`codex debug\`
  should show the session provider. Skimroom does not claim the proxy is in use
  merely because the session started.

Environment:
  ${SKIMROOM_STORAGE_DIR_ENV}  Durable storage directory used when
                        --storage-dir is omitted.
`;

interface ParseOk {
  readonly ok: true;
  readonly options: WrapArguments;
}
interface ParseError {
  readonly ok: false;
  readonly error: string;
}

function isFlagLikeValue(value: string): boolean {
  return value.startsWith("-") && value !== "-";
}

/** Returns an error when a path/URL option was given another option's name. */
function optionValueError(option: string, value: string | undefined): string | undefined {
  if (value === undefined) {
    return `${option} requires a value`;
  }
  if (isFlagLikeValue(value)) {
    return `${option} requires a value (received option-like "${value}")`;
  }
  return undefined;
}

function parseIntegerOption(
  option: string,
  value: string | undefined,
  minimum: number,
  maximum: number,
):
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly error: string } {
  if (value === undefined || !/^\d+$/.test(value)) {
    return {
      ok: false,
      error: `${option} requires an integer between ${String(minimum)} and ${String(maximum)}`,
    };
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    return {
      ok: false,
      error: `${option} requires an integer between ${String(minimum)} and ${String(maximum)}`,
    };
  }
  return { ok: true, value: parsed };
}

const STORAGE_DIR_ERROR = "--storage-dir requires a directory path";

function parseStorageDirOption(
  value: string | undefined,
): { readonly ok: true; readonly value: string } | ParseError {
  if (value === undefined || value.includes("\0") || value.trim().length === 0) {
    return { ok: false, error: STORAGE_DIR_ERROR };
  }
  if (isFlagLikeValue(value)) {
    return {
      ok: false,
      error: `${STORAGE_DIR_ERROR} (received option-like "${value}")`,
    };
  }
  return { ok: true, value };
}

/**
 * Parses `wrap claude` arguments. Skimroom options are recognized only before
 * `--`; everything after `--` is a Claude Code argument and is never
 * interpreted as a Skimroom option.
 */
export function parseWrapArguments(args: readonly string[]): ParseOk | ParseError {
  let host: string | undefined;
  let port: number | undefined;
  let upstreamBaseUrl: string | undefined;
  let optimizeToolResults = false;
  let strategies: readonly ToolResultStrategyName[] | undefined;
  let minInputBytes: number | undefined;
  let minSavingsBytes: number | undefined;
  let minSavingsRatio: number | undefined;
  let storageDir: string | undefined;
  let overrideBaseUrl = false;

  const separator = args.indexOf("--");
  const ownArgs = separator === -1 ? args : args.slice(0, separator);
  const claudeArgs = separator === -1 ? [] : args.slice(separator + 1);

  for (let index = 0; index < ownArgs.length; index += 1) {
    const option = ownArgs[index];
    const value = ownArgs[index + 1];
    if (option === "--host") {
      const error = optionValueError("--host", value);
      if (error !== undefined) {
        return { ok: false, error };
      }
      host = value;
      index += 1;
    } else if (option === "--port") {
      const parsed = parseIntegerOption("--port", value, 0, 65_535);
      if (!parsed.ok) {
        return parsed;
      }
      port = parsed.value;
      index += 1;
    } else if (option === "--upstream-url") {
      const error = optionValueError("--upstream-url", value);
      if (error !== undefined) {
        return { ok: false, error };
      }
      upstreamBaseUrl = value;
      index += 1;
    } else if (option === "--optimize-tool-results") {
      optimizeToolResults = true;
    } else if (option === "--override-base-url") {
      overrideBaseUrl = true;
    } else if (option === "--tool-result-strategies") {
      const error = optionValueError("--tool-result-strategies", value);
      if (error !== undefined || value === undefined) {
        return { ok: false, error: error ?? "--tool-result-strategies requires a value" };
      }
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
      const parsedStrategies: ToolResultStrategyName[] = [];
      for (const entry of entries) {
        if (!isToolResultStrategyName(entry)) {
          return {
            ok: false,
            error: `Unknown tool-result strategy "${entry}". Supported: ${TOOL_RESULT_STRATEGY_NAMES.join(", ")}`,
          };
        }
        if (!parsedStrategies.includes(entry)) {
          parsedStrategies.push(entry);
        }
      }
      strategies = parsedStrategies;
      index += 1;
    } else if (option === "--tool-result-min-bytes") {
      const parsed = parseIntegerOption(option, value, 1, Number.MAX_SAFE_INTEGER);
      if (!parsed.ok) {
        return parsed;
      }
      minInputBytes = parsed.value;
      index += 1;
    } else if (option === "--tool-result-min-savings-bytes") {
      const parsed = parseIntegerOption(option, value, 0, Number.MAX_SAFE_INTEGER);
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
      const parsed = parseStorageDirOption(value);
      if (!parsed.ok) {
        return parsed;
      }
      storageDir = parsed.value;
      index += 1;
    } else {
      return {
        ok: false,
        error:
          option === undefined
            ? "Missing option"
            : `Unknown option "${option}". Pass Claude Code arguments after \`--\`, for example: skimroom wrap claude -- --continue`,
      };
    }
  }

  if (
    !optimizeToolResults &&
    (storageDir !== undefined ||
      strategies !== undefined ||
      minInputBytes !== undefined ||
      minSavingsBytes !== undefined ||
      minSavingsRatio !== undefined)
  ) {
    return {
      ok: false,
      error: "tool-result optimization options require --optimize-tool-results",
    };
  }

  return {
    ok: true,
    options: {
      ...(host === undefined ? {} : { host }),
      ...(port === undefined ? {} : { port }),
      ...(upstreamBaseUrl === undefined ? {} : { upstreamBaseUrl }),
      optimizeToolResults,
      ...(strategies === undefined ? {} : { strategies }),
      ...(minInputBytes === undefined ? {} : { minInputBytes }),
      ...(minSavingsBytes === undefined ? {} : { minSavingsBytes }),
      ...(minSavingsRatio === undefined ? {} : { minSavingsRatio }),
      ...(storageDir === undefined ? {} : { storageDir }),
      overrideBaseUrl,
      overrideProvider: false,
      claudeArgs,
    },
  };
}

/**
 * Parses `wrap codex` arguments. `--optimize-tool-results` and its companion
 * flags opt into the OpenAI-native equivalent of the existing Anthropic
 * tool-result optimization: eligible `function_call_output` string outputs on
 * Responses API requests, using the same strategies, thresholds, and durable
 * storage requirement for reversible log compaction. `--override-base-url` is
 * Claude-specific (Codex uses `--override-provider` for provider conflicts)
 * and is rejected for Codex.
 */
export function parseCodexWrapArguments(args: readonly string[]): ParseOk | ParseError {
  let host: string | undefined;
  let port: number | undefined;
  let upstreamBaseUrl: string | undefined;
  let optimizeToolResults = false;
  let strategies: readonly ToolResultStrategyName[] | undefined;
  let minInputBytes: number | undefined;
  let minSavingsBytes: number | undefined;
  let minSavingsRatio: number | undefined;
  let storageDir: string | undefined;
  let overrideProvider = false;

  const separator = args.indexOf("--");
  const ownArgs = separator === -1 ? args : args.slice(0, separator);
  const codexArgs = separator === -1 ? [] : args.slice(separator + 1);

  for (let index = 0; index < ownArgs.length; index += 1) {
    const option = ownArgs[index];
    const value = ownArgs[index + 1];
    if (option === "--host") {
      const error = optionValueError("--host", value);
      if (error !== undefined) {
        return { ok: false, error };
      }
      host = value;
      index += 1;
    } else if (option === "--port") {
      const parsed = parseIntegerOption("--port", value, 0, 65_535);
      if (!parsed.ok) {
        return parsed;
      }
      port = parsed.value;
      index += 1;
    } else if (option === "--upstream-url") {
      const error = optionValueError("--upstream-url", value);
      if (error !== undefined) {
        return { ok: false, error };
      }
      upstreamBaseUrl = value;
      index += 1;
    } else if (option === "--optimize-tool-results") {
      optimizeToolResults = true;
    } else if (option === "--tool-result-strategies") {
      const error = optionValueError("--tool-result-strategies", value);
      if (error !== undefined || value === undefined) {
        return { ok: false, error: error ?? "--tool-result-strategies requires a value" };
      }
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
      const parsedStrategies: ToolResultStrategyName[] = [];
      for (const entry of entries) {
        if (!isToolResultStrategyName(entry)) {
          return {
            ok: false,
            error: `Unknown tool-result strategy "${entry}". Supported: ${TOOL_RESULT_STRATEGY_NAMES.join(", ")}`,
          };
        }
        if (!parsedStrategies.includes(entry)) {
          parsedStrategies.push(entry);
        }
      }
      strategies = parsedStrategies;
      index += 1;
    } else if (option === "--tool-result-min-bytes") {
      const parsed = parseIntegerOption(option, value, 1, Number.MAX_SAFE_INTEGER);
      if (!parsed.ok) {
        return parsed;
      }
      minInputBytes = parsed.value;
      index += 1;
    } else if (option === "--tool-result-min-savings-bytes") {
      const parsed = parseIntegerOption(option, value, 0, Number.MAX_SAFE_INTEGER);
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
      const parsed = parseStorageDirOption(value);
      if (!parsed.ok) {
        return parsed;
      }
      storageDir = parsed.value;
      index += 1;
    } else if (option === "--override-provider") {
      overrideProvider = true;
    } else if (option === "--override-base-url") {
      return {
        ok: false,
        error:
          "--override-base-url is specific to Claude Code; Codex provider conflicts use --override-provider instead",
      };
    } else {
      return {
        ok: false,
        error:
          option === undefined
            ? "Missing option"
            : `Unknown option "${option}". Pass Codex arguments after \`--\`, for example: skimroom wrap codex -- resume --last`,
      };
    }
  }

  if (
    !optimizeToolResults &&
    (strategies !== undefined ||
      minInputBytes !== undefined ||
      minSavingsBytes !== undefined ||
      minSavingsRatio !== undefined)
  ) {
    return {
      ok: false,
      error: "tool-result optimization options require --optimize-tool-results",
    };
  }

  return {
    ok: true,
    options: {
      ...(host === undefined ? {} : { host }),
      ...(port === undefined ? {} : { port }),
      ...(upstreamBaseUrl === undefined ? {} : { upstreamBaseUrl }),
      optimizeToolResults,
      ...(strategies === undefined ? {} : { strategies }),
      ...(minInputBytes === undefined ? {} : { minInputBytes }),
      ...(minSavingsBytes === undefined ? {} : { minSavingsBytes }),
      ...(minSavingsRatio === undefined ? {} : { minSavingsRatio }),
      ...(storageDir === undefined ? {} : { storageDir }),
      overrideBaseUrl: false,
      overrideProvider,
      claudeArgs: codexArgs,
    },
  };
}

export interface WrapStorageResolution {
  readonly directory?: string;
  readonly error?: string;
}

/**
 * Resolves the durable storage directory for a wrapped session. A relative
 * `--storage-dir` is resolved against the current directory so the proxy and
 * the MCP server share one resolved absolute directory. The environment
 * fallback must already be absolute (matching the MCP server's contract).
 */
export function resolveWrapStorageDirectory(
  options: Pick<WrapArguments, "storageDir" | "optimizeToolResults">,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): WrapStorageResolution {
  const requested = options.storageDir ?? env[SKIMROOM_STORAGE_DIR_ENV];
  if (requested === undefined || requested.trim().length === 0) {
    return {};
  }
  if (requested.includes("\0")) {
    return { error: "the storage directory path contains invalid characters" };
  }
  if (options.storageDir !== undefined) {
    return { directory: resolvePath(cwd, requested) };
  }
  if (
    requested !== requested.trim() ||
    !(
      /^[A-Za-z]:[\\/]/.test(requested) ||
      requested.startsWith("/") ||
      requested.startsWith("\\\\")
    )
  ) {
    return {
      error: `${SKIMROOM_STORAGE_DIR_ENV} must be an absolute path to a durable storage directory`,
    };
  }
  return { directory: requested };
}

/** Read-only path probe; never creates anything. */
export function inspectStoragePath(
  directory: string,
): "directory" | "file" | "missing" | "unreadable" {
  let stats;
  try {
    stats = statSync(directory);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT") {
      return "missing";
    }
    return "unreadable";
  }
  return stats.isDirectory() ? "directory" : "file";
}

const SIGNAL_NUMBERS: Partial<Record<NodeJS.Signals, number>> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGABRT: 6,
  SIGKILL: 9,
  SIGTERM: 15,
  SIGBREAK: 21,
};

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Runs the shared wrap lifecycle for an agent adapter and resolves with the
 * exit code to report to Skimroom's caller (the child's exit code, or
 * 128 + signal number when the child was terminated by a signal).
 */
export async function runWrapSession(
  adapter: AgentAdapter,
  options: WrapArguments,
  io: WrapIO,
  runtime: WrapRuntime,
): Promise<number> {
  const env = runtime.env ?? process.env;
  const cwd = runtime.cwd ?? process.cwd();
  const platform = runtime.platform ?? process.platform;
  const displayName = adapter.displayName;

  // ---- Steps 1-3: adapter preflight --------------------------------------
  const storageRequested =
    (options.storageDir ?? env[SKIMROOM_STORAGE_DIR_ENV] ?? "").trim().length > 0;
  const preflight = await adapter.preflight({
    env,
    cwd,
    platform,
    overrideBaseUrl: options.overrideBaseUrl,
    overrideProvider: options.overrideProvider,
    forwardedArgs: options.claudeArgs,
    storageRequested,
  });
  if (!preflight.ok) {
    for (const line of preflight.errorLines) {
      io.writeError(line);
    }
    return 1;
  }
  const {
    executable,
    version,
    authLabel,
    authLikelyRejected,
    notes,
    conflictNotes,
    overrides,
  } = preflight;

  // ---- Step 4: optimization configuration -------------------------------
  const storageResolution = resolveWrapStorageDirectory(options, env, cwd);
  if (storageResolution.error !== undefined) {
    io.writeError(`skimroom: ${storageResolution.error}\n`);
    return 1;
  }
  const storageDirectory = storageResolution.directory;
  // A configured durable directory is always initialized, including in
  // observe-only sessions, because the same store backs the session MCP
  // registration; "Durable storage ready" is only printed after this succeeds.
  const store: DurableContentStore | undefined =
    storageDirectory === undefined
      ? undefined
      : new DurableContentStore({ directory: storageDirectory });
  const optimizeToolResults =
    adapter.supportsToolResultOptimization && options.optimizeToolResults;
  let transformation: ProxyTransformationOptions | undefined;
  if (optimizeToolResults) {
    const strategies = options.strategies;
    const includesReversible =
      strategies === undefined || strategies.some(strategyRequiresStorage);
    if (includesReversible && storageDirectory === undefined) {
      io.writeError(
        "skimroom: reversible optimization requires durable storage. Pass --storage-dir <directory> (or set " +
          `${SKIMROOM_STORAGE_DIR_ENV}) so the proxy and the Skimroom MCP server share one store. ` +
          "To run without reversible references, pass --tool-result-strategies json-compaction.\n",
      );
      return 1;
    }
    transformation = {
      mode: "enabled",
      toolResults: {
        enabled: true,
        ...(strategies === undefined ? {} : { strategies }),
        ...(options.minInputBytes === undefined
          ? {}
          : { minInputBytes: options.minInputBytes }),
        ...(options.minSavingsBytes === undefined
          ? {}
          : { minSavingsBytes: options.minSavingsBytes }),
        ...(options.minSavingsRatio === undefined
          ? {}
          : { minSavingsRatio: options.minSavingsRatio }),
        ...(store === undefined ? {} : { storage: store }),
      },
    };
  }
  if (store !== undefined) {
    try {
      await store.initialize();
    } catch (error) {
      const reason = error instanceof Error ? `${error.message}. ` : "";
      io.writeError(
        `skimroom: durable storage at ${storageDirectory ?? ""} could not be initialized. ${reason}` +
          `Check that the directory is accessible and writable, then try again. ${displayName} was not launched.\n`,
      );
      return 1;
    }
  }

  // ---- Step 5: resolve the Skimroom CLI entrypoint for MCP -------------
  let mcpServer:
    { readonly command: string; readonly args: readonly string[] } | undefined;
  if (storageDirectory !== undefined) {
    const candidate = runtime.cliEntrypoint;
    if (candidate === undefined || !isRegularFile(candidate)) {
      io.writeError(
        `skimroom: cannot resolve the installed Skimroom CLI entrypoint, so the Skimroom MCP server cannot be registered for this session. Reinstall skimroom and try again. ${displayName} was not launched.\n`,
      );
      return 1;
    }
    const entry = buildSkimroomMcpServerEntry(storageDirectory, {
      cliEntrypoint: candidate,
      ...(runtime.nodeExecutable === undefined
        ? {}
        : { nodeExecutable: runtime.nodeExecutable }),
    });
    if (!entry.ok) {
      io.writeError(`skimroom: ${entry.error}. ${displayName} was not launched.\n`);
      return 1;
    }
    mcpServer = entry.server;
  }

  // ---- Step 6: start the local proxy ------------------------------------
  const dashboardSessionId = randomUUID();
  let proxy: LocalProxy;
  try {
    proxy = new LocalProxy({
      provider: adapter.provider,
      host: options.host ?? "127.0.0.1",
      port: options.port ?? 0,
      ...(options.upstreamBaseUrl === undefined
        ? {}
        : { upstreamBaseUrl: options.upstreamBaseUrl }),
      ...(transformation === undefined ? {} : { transformation }),
      ...(storageDirectory === undefined
        ? {}
        : {
            observability: {
              onRecord: (record) => {
                void appendDashboardEvent(
                  storageDirectory,
                  toDashboardEvent(record, {
                    agentId: adapter.id as "claude" | "codex" | "gemini",
                    sessionId: dashboardSessionId,
                  }),
                );
              },
            },
          }),
    });
  } catch (error) {
    if (error instanceof ProxyConfigurationError) {
      io.writeError(`skimroom: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
  let proxyStarted = false;
  let proxyStopped = false;
  const stopProxy = async (): Promise<boolean> => {
    if (!proxyStarted || proxyStopped) {
      return true;
    }
    proxyStopped = true;
    try {
      await proxy.stop();
      return true;
    } catch {
      return false;
    }
  };
  try {
    await proxy.start();
    proxyStarted = true;
  } catch (error) {
    if (error instanceof ProxyStartupError) {
      io.writeError(`skimroom: failed to start the local proxy: ${error.message}\n`);
      io.writeError(`${displayName} was not launched.\n`);
      return 1;
    }
    throw error;
  }
  const address = proxy.address;
  if (address === undefined) {
    await stopProxy();
    io.writeError(
      `skimroom: local proxy failed to report its listening address. ${displayName} was not launched.\n`,
    );
    return 1;
  }
  if (store !== undefined) {
    // The proxy initializes its store fail-open (lossy strategies are skipped
    // if storage fails). Wrap must never silently fall back to a run without
    // the promised reversible retrieval, so re-verify the shared store from
    // this process before launching the agent.
    try {
      await store.initialize();
    } catch {
      await stopProxy();
      io.writeError(
        `skimroom: durable storage became unavailable during proxy startup. ${displayName} was not launched.\n`,
      );
      return 1;
    }
  }

  // ---- Step 7: session-scoped agent configuration -----------------------
  const session = adapter.session({
    env,
    cwd,
    platform,
    proxyUrl: address.url,
    ...(storageDirectory === undefined ? {} : { storageDirectory }),
    ...(mcpServer === undefined ? {} : { mcpServer }),
    forwardedArgs: options.claudeArgs,
    ...(runtime.tempRoot === undefined ? {} : { tempRoot: runtime.tempRoot }),
    optimizeToolResults,
    ...(preflight.sessionState === undefined
      ? {}
      : { sessionState: preflight.sessionState }),
  });
  if (!session.ok) {
    await stopProxy();
    io.writeError(`skimroom: ${session.error}. ${displayName} was not launched.\n`);
    return 1;
  }
  const cleanupSession = session.cleanup;

  // ---- Step 8: build the child process invocation ------------------------
  const childEnv: Record<string, string | undefined> = { ...env };
  for (const [key, value] of Object.entries(session.envOverrides ?? {})) {
    childEnv[key] = value;
  }
  const spawnCommand = buildAgentSpawnCommand(executable, session.args, childEnv);
  if (spawnCommand === undefined) {
    cleanupSession();
    await stopProxy();
    io.writeError(adapter.unsafeShimMessage(executable.path));
    return 1;
  }

  // ---- Step 9: status output --------------------------------------------
  io.write("✓ Environment validated\n");
  io.write(`✓ ${displayName} detected${version === undefined ? "" : ` (${version})`}\n`);
  io.write(
    authLikelyRejected === true
      ? `! Authentication will probably be rejected (${authLabel})\n`
      : `✓ Authentication compatible (${authLabel})\n`,
  );
  io.write("✓ Local proxy started\n");
  if (storageDirectory !== undefined) {
    io.write(`✓ Durable storage ready (${storageDirectory})\n`);
  } else {
    io.write("✓ Durable storage not requested\n");
  }
  if (mcpServer !== undefined) {
    io.write("✓ Skimroom MCP configured for this session\n");
  } else {
    io.write(
      "• Skimroom MCP not registered: no durable storage configured, so retrieval is unavailable in this session\n",
    );
  }
  io.write(`Mode: ${session.modeLabel}\n`);
  io.write(`Provider: ${adapter.providerName}\n`);
  io.write(`Proxy: ${address.url}\n`);
  for (const note of notes) {
    io.write(`Note: ${note}\n`);
  }
  for (const note of conflictNotes) {
    io.write(`Note: ${note}\n`);
  }
  for (const note of session.preLaunchNotes) {
    io.write(`Note: ${note}\n`);
  }
  for (const conflict of overrides) {
    io.write(`Override: ${conflict}\n`);
  }
  for (const line of session.routingLines) {
    io.write(line);
  }
  if (io.isTTY === false) {
    io.write(
      "Note: this terminal's input is not a TTY, so interactive features may be limited.\n",
    );
  }
  io.write(`Starting ${displayName}...\n`);

  // ---- Step 10: launch and supervise ------------------------------------
  const spawnChild = runtime.spawnChild ?? spawn;
  let child: ChildProcess;
  try {
    child = spawnChild(spawnCommand.command, [...spawnCommand.args], {
      cwd,
      env: childEnv,
      stdio: "inherit",
      windowsVerbatimArguments: spawnCommand.windowsVerbatimArguments,
    });
  } catch {
    cleanupSession();
    await stopProxy();
    io.writeError(
      `skimroom: failed to launch ${displayName}. The local proxy was stopped and temporary session files were removed.\n`,
    );
    return 1;
  }
  if (child.pid === undefined) {
    await new Promise<void>((resolveWait) => {
      const timer = setTimeout(resolveWait, 500);
      child.once("error", () => {
        clearTimeout(timer);
        resolveWait();
      });
      child.once("exit", () => {
        clearTimeout(timer);
        resolveWait();
      });
    });
    cleanupSession();
    await stopProxy();
    io.writeError(
      `skimroom: failed to launch ${displayName}. The local proxy was stopped and temporary session files were removed.\n`,
    );
    return 1;
  }

  // While the child runs, the parent stays alive: it installs its own signal
  // listeners (which suppresses Node's default exit-on-SIGINT/SIGTERM) and
  // only reacts after the child has actually exited.
  const signalHub = runtime.signalHub ?? defaultSignalHub(platform);
  let forwardedSignal: NodeJS.Signals | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const unsubscribe = signalHub.listen((signal) => {
    if (signal === "SIGINT" || signal === "SIGBREAK") {
      // The terminal delivers Ctrl+C to the child too. An interrupt may only
      // cancel the child's current operation, so the parent must not kill the
      // child or exit; it waits for the child's real exit status.
      return;
    }
    if (forwardedSignal !== undefined) {
      return;
    }
    forwardedSignal = signal;
    try {
      child.kill(signal);
    } catch {
      // The child may already have exited.
    }
    if (runtime.signalGraceMs !== undefined && runtime.signalGraceMs > 0) {
      graceTimer = setTimeout(() => {
        forceKillProcessTree(child, platform);
      }, runtime.signalGraceMs);
    }
  });

  const exitResult = await new Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly spawnError: boolean;
  }>((resolveExit) => {
    let settled = false;
    const finish = (
      code: number | null,
      signal: NodeJS.Signals | null,
      spawnError: boolean,
    ): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolveExit({ code, signal, spawnError });
    };
    child.once("error", () => {
      finish(null, null, true);
    });
    child.once("exit", (code, signal) => {
      finish(code, signal, false);
    });
  }).finally(() => {
    unsubscribe();
    if (graceTimer !== undefined) {
      clearTimeout(graceTimer);
    }
  });

  cleanupSession();
  const stoppedCleanly = await stopProxy();
  if (!stoppedCleanly) {
    io.writeError("skimroom: the local proxy did not shut down cleanly.\n");
  }
  if (exitResult.spawnError) {
    io.writeError(
      `skimroom: failed to launch ${displayName}. Temporary session files were removed and the local proxy was stopped.\n`,
    );
    return 1;
  }
  io.write(`${displayName} exited; Skimroom Local Proxy stopped.\n`);
  if (exitResult.signal !== null) {
    const signalNumber = SIGNAL_NUMBERS[exitResult.signal];
    return signalNumber === undefined ? 1 : 128 + signalNumber;
  }
  return exitResult.code ?? 1;
}

/**
 * Runs `skimroom wrap claude` and resolves with the exit code to report to
 * Skimroom's caller (the child's exit code, or 128 + signal number when the
 * child was terminated by a signal).
 */
export async function runWrapClaude(
  args: readonly string[],
  io: WrapIO,
  runtime: WrapRuntime,
): Promise<number> {
  const parsed = parseWrapArguments(args);
  if (!parsed.ok) {
    io.writeError(`skimroom: ${parsed.error}\n`);
    io.writeError(WRAP_USAGE);
    return 1;
  }
  return runWrapSession(createClaudeAdapter(), parsed.options, io, runtime);
}

/**
 * Runs `skimroom wrap codex` and resolves with the exit code to report to
 * Skimroom's caller. Codex runs observe-only; OpenAI Responses API requests
 * are forwarded unchanged.
 */
export async function runWrapCodex(
  args: readonly string[],
  io: WrapIO,
  runtime: WrapRuntime,
): Promise<number> {
  const parsed = parseCodexWrapArguments(args);
  if (!parsed.ok) {
    io.writeError(`skimroom: ${parsed.error}\n`);
    io.writeError(WRAP_USAGE);
    return 1;
  }
  return runWrapSession(createCodexAdapter(), parsed.options, io, runtime);
}

/**
 * Runs `skimroom wrap gemini` and resolves with the exit code to report to
 * Skimroom's caller. Gemini CLI runs observe-only by default; Gemini API
 * requests are forwarded unchanged unless `--optimize-tool-results` is set.
 */
export async function runWrapGemini(
  args: readonly string[],
  io: WrapIO,
  runtime: WrapRuntime,
): Promise<number> {
  const parsed = parseWrapArguments(args);
  if (!parsed.ok) {
    io.writeError(`skimroom: ${parsed.error}\n`);
    io.writeError(WRAP_USAGE);
    return 1;
  }
  if (parsed.options.overrideBaseUrl) {
    io.writeError(
      "skimroom: --override-base-url is specific to Claude Code; Gemini CLI has no equivalent provider-conflict override.\n",
    );
    io.writeError(WRAP_USAGE);
    return 1;
  }
  return runWrapSession(createGeminiAgentAdapter(), parsed.options, io, runtime);
}

/** Runtime hooks accepted by the CLI when invoking `wrap` (superset of WrapRuntime). */
export interface WrapCliRuntime extends WrapRuntime {
  /** Test hook: override the resolved Skimroom CLI entrypoint used for MCP. */
  readonly resolveCliEntrypoint?: (() => string | undefined) | undefined;
}

/**
 * Default resolution of the installed Skimroom CLI entrypoint. In a published
 * install the entrypoint sits beside this module; in the TypeScript source
 * tree (tests, tsx) it is src/cli.ts.
 */
export function resolveInstalledCliEntrypoint(): string | undefined {
  return defaultResolveCliEntrypoint();
}

function defaultResolveCliEntrypoint(): string | undefined {
  try {
    const here = fileURLToPath(import.meta.url);
    const directory = dirname(here);
    const built = join(directory, "cli.js");
    if (isRegularFile(built)) {
      return built;
    }
    if (basename(directory) === "agents") {
      // Built layout: dist/agents/wrap.js beside dist/cli.js.
      // Source layout (tsx, tests): src/agents/wrap.ts beside src/cli.ts.
      const parent = dirname(directory);
      for (const candidate of [join(parent, "cli.js"), join(parent, "cli.ts")]) {
        if (isRegularFile(candidate)) {
          return candidate;
        }
      }
    }
  } catch {
    // Fall through to undefined; the caller reports an actionable error.
  }
  return undefined;
}

/**
 * CLI entrypoint for `skimroom wrap ...`. Supports the `claude` and `codex`
 * targets, `--help`/`-h` before `--` (and for the target itself), and rejects
 * unsupported targets without pretending they are supported.
 */
export function runWrapCommand(
  argv: readonly string[],
  io: WrapIO,
  runtime: WrapRuntime = {},
): number | Promise<number> {
  const target = argv[0];
  if (target === undefined || target === "--help" || target === "-h") {
    io.write(WRAP_USAGE);
    return 0;
  }
  const rest = argv.slice(1);
  const separator = rest.indexOf("--");
  const ownArgs = separator === -1 ? rest : rest.slice(0, separator);
  if (ownArgs.includes("--help") || ownArgs.includes("-h")) {
    io.write(WRAP_USAGE);
    return 0;
  }
  if (target !== "claude" && target !== "codex" && target !== "gemini") {
    io.writeError(`skimroom: unsupported wrap target "${target}"\n`);
    io.writeError(
      'Only "claude", "codex", and "gemini" are supported: skimroom wrap <claude|codex|gemini> [options] [-- <agent args>]\n',
    );
    return 1;
  }
  const fullRuntime: WrapRuntime = {
    ...runtime,
    cwd: runtime.cwd ?? process.cwd(),
    ...(runtime.cliEntrypoint === undefined
      ? (() => {
          const entry = defaultResolveCliEntrypoint();
          return entry === undefined ? {} : { cliEntrypoint: entry };
        })()
      : {}),
    ...(runtime.platform === undefined ? { platform: process.platform } : {}),
  };
  if (target === "claude") {
    return runWrapClaude(rest, io, fullRuntime);
  }
  if (target === "codex") {
    return runWrapCodex(rest, io, fullRuntime);
  }
  return runWrapGemini(rest, io, fullRuntime);
}
