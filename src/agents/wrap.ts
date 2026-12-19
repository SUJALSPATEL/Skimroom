/**
 * Claude Code wrapping orchestration (`skimroom wrap claude`).
 *
 * Lifecycle: validate arguments and authentication -> initialize durable
 * storage when optimization is enabled -> start the local proxy on a loopback
 * ephemeral (or explicitly selected) port -> write session-scoped temporary
 * settings and MCP config -> launch Claude Code interactively -> keep the
 * proxy alive until Claude exits -> stop the proxy -> remove temporary files
 * -> propagate the child's exit status.
 *
 * Any initialization failure stops before Claude Code is launched. The parent
 * never exits while the child is still running unless explicitly terminated.
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

import {
  classifyGatewayAuth,
  detectEnvironmentConflicts,
  inspectManagedSettings,
  inspectUserSettings,
  type RoutingConflict,
  type RoutingNote,
} from "./auth.js";
import {
  buildClaudeSpawnCommand,
  findClaudeExecutable,
  probeClaudeCommand,
  readClaudeAuthStatus,
  sanitizeVersionLine,
  type ClaudeExecutable,
} from "./claude.js";
import {
  buildSkimroomMcpServerEntry,
  createSessionTempFiles,
  type SessionTempFiles,
} from "./session.js";
import { SKIMROOM_STORAGE_DIR_ENV } from "../mcp/config.js";
import { ProxyConfigurationError, ProxyStartupError } from "../proxy/errors.js";
import { LocalProxy } from "../proxy/local-proxy.js";
import { isToolResultStrategyName } from "../proxy/transformation.js";
import type {
  ProxyTransformationOptions,
  ToolResultStrategyName,
} from "../proxy/transformation-types.js";
import { DurableContentStore } from "../storage/durable-content-store.js";

/** Minimal command IO surface used by the wrapper and doctor. */
export interface WrapIO {
  readonly write: (message: string) => void;
  readonly writeError: (message: string) => void;
  /** Whether the parent's STDIN is a TTY, used for interactive hints only. */
  readonly isTTY?: boolean | undefined;
}

/** Test and embedding hooks for {@link runWrapClaude}. */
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

/** Parsed options for `skimroom wrap claude`. */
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
  /** Arguments forwarded verbatim to Claude Code after `--`. */
  readonly claudeArgs: readonly string[];
}

/** Extra routing text appended after `--storage-dir` in wrap usage. */
export const WRAP_USAGE = `Usage:
  skimroom wrap claude [options] [-- <claude arguments>]

Runs Claude Code for one session behind a programmatically managed Skimroom
local proxy. The proxy, routing settings, and MCP registration exist only for
the lifetime of the wrapped session; no Claude Code configuration file is
modified.

Options:
  --optimize-tool-results Enable opt-in live optimization of eligible Anthropic
                          tool-result content before forwarding
  --storage-dir <path>    Durable directory shared by the proxy and the
                          Skimroom MCP server; required for reversible log
                          compaction (relative paths resolve from the current
                          directory)
  --tool-result-strategies <list>
                          Comma-separated: json-compaction,log-compaction
                          (default both)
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
                          already configure another custom endpoint
  --help, -h              Show this help

Claude Code arguments:
  Everything after \`--\` is forwarded verbatim to Claude Code, for example
  \`skimroom wrap claude -- --continue\` or \`-- --resume <session-id>\`.
  Claude options that conflict with Skimroom's session settings flags
  (--settings, --mcp-config) are composed when safe and refused otherwise.

Authentication:
  A custom base URL does not replace a Claude subscription login. Wrapped
  sessions require a gateway credential the local proxy can forward:
  ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY, or a Claude Code apiKeyHelper.
  Skimroom never prints, copies, generates, or switches credentials and never
  runs Claude login or logout commands.

Verifying routing:
  After Claude Code starts, run /status inside it and check that the
  "Anthropic base URL" line shows this session's local proxy address, and that
  the auth line names Auth token, API key, or apiKeyHelper rather than a
  subscription Login method. Skimroom does not claim the proxy is in use
  merely because the session started.

Environment:
  ${SKIMROOM_STORAGE_DIR_ENV}  Durable storage directory used when
                        --storage-dir is omitted with --optimize-tool-results.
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
            error: `Unknown tool-result strategy "${entry}". Supported: json-compaction, log-compaction`,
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
      if (value === undefined || value.includes("\0") || value.trim().length === 0) {
        return { ok: false, error: "--storage-dir requires a directory path" };
      }
      if (isFlagLikeValue(value)) {
        return {
          ok: false,
          error: `--storage-dir requires a directory path (received option-like "${value}")`,
        };
      }
      storageDir = value;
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
      claudeArgs,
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

interface UserSettingsComposition {
  readonly ok: true;
  readonly document: Readonly<Record<string, unknown>>;
  /** Names of credential-bearing `env` keys that were not copied. */
  readonly strippedCredentialKeys: readonly string[];
}
interface UserSettingsError {
  readonly ok: false;
  readonly error: string;
}

/** Env key name patterns whose values are credentials and never copied. */
const CREDENTIAL_KEY_PATTERN =
  /(?:API_KEY|AUTH_TOKEN|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|_KEY$|PRIVATE_KEY)/i;

function isCredentialSettingKey(name: string): boolean {
  return CREDENTIAL_KEY_PATTERN.test(name);
}

/**
 * Merges the user's own inline `--settings` arguments and `--settings <file>`
 * documents with the session routing override. The session `env` object is
 * layered over every user `env` object so `ANTHROPIC_BASE_URL` always points
 * at this session's local proxy.
 *
 * Credential-bearing `env` keys in user settings (for example
 * `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`) are deliberately not copied
 * into the temporary session file. The wrapped child inherits the parent's
 * environment, so credentials already set there remain available unchanged;
 * refusing to duplicate them keeps the promise that temporary configuration
 * contains no credentials.
 */
function composeUserSettings(
  claudeArgs: readonly string[],
  sessionBaseUrl: string,
): UserSettingsComposition | UserSettingsError {
  const parts: Record<string, unknown>[] = [];
  for (let index = 0; index < claudeArgs.length; index += 1) {
    const argument = claudeArgs[index];
    if (
      argument !== "--settings" &&
      argument !== "--settings=" &&
      !argument?.startsWith("--settings=")
    ) {
      continue;
    }
    let raw: string | undefined;
    if (argument === "--settings") {
      raw = claudeArgs[index + 1];
      index += 1;
    } else if (argument.startsWith("--settings=")) {
      raw = argument.slice("--settings=".length);
    }
    if (raw === undefined || raw.trim().length === 0) {
      return {
        ok: false,
        error: "the user --settings argument is missing its value",
      };
    }
    const trimmed = raw.trim();
    let text: string;
    let sourceLabel: string;
    if (trimmed.startsWith("{")) {
      text = trimmed;
      sourceLabel = "inline --settings JSON";
    } else {
      try {
        text = readFileSync(raw, "utf8");
      } catch {
        return {
          ok: false,
          error: `the user --settings file "${raw}" could not be read`,
        };
      }
      sourceLabel = `--settings file "${raw}"`;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return {
        ok: false,
        error: `the user ${sourceLabel} is not valid JSON`,
      };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {
        ok: false,
        error: `the user ${sourceLabel} must contain a JSON object`,
      };
    }
    parts.push(parsed as Record<string, unknown>);
  }

  const merged: Record<string, unknown> = {};
  const mergedEnv: Record<string, unknown> = {};
  const strippedCredentials = new Set<string>();
  for (const part of parts) {
    for (const [key, value] of Object.entries(part)) {
      if (key === "env") {
        if (typeof value === "object" && value !== null && !Array.isArray(value)) {
          for (const [envKey, envValue] of Object.entries(
            value as Record<string, unknown>,
          )) {
            if (isCredentialSettingKey(envKey)) {
              strippedCredentials.add(envKey);
              continue;
            }
            mergedEnv[envKey] = envValue;
          }
        }
        continue;
      }
      merged[key] = value;
    }
  }
  mergedEnv["ANTHROPIC_BASE_URL"] = sessionBaseUrl;
  merged["env"] = mergedEnv;
  return {
    ok: true,
    document: merged,
    strippedCredentialKeys: [...strippedCredentials].sort(),
  };
}

interface ClaudeInvocation {
  /** Claude arguments with user `--settings`/`--mcp-config` entries removed. */
  readonly remainingArgs: readonly string[];
  /** User-provided `--mcp-config` values, in original order. */
  readonly userMcpConfigs: readonly string[];
}

/**
 * Extracts the user's `--settings` and `--mcp-config` arguments so Skimroom
 * can compose them into its single session values. All other Claude arguments
 * are left untouched and in order. Flags stop value collection for
 * `--mcp-config`; a magnetic positional argument right after `--mcp-config`
 * is treated as an MCP source only when it looks like a file path or inline
 * JSON, so a prompt is never misclassified.
 */
function splitClaudeInvocation(
  claudeArgs: readonly string[],
):
  | { readonly ok: true; readonly invocation: ClaudeInvocation }
  | { readonly ok: false; readonly error: string } {
  const remaining: string[] = [];
  const mcpConfigs: string[] = [];
  let sawSettings = false;
  for (let index = 0; index < claudeArgs.length; index += 1) {
    const argument = claudeArgs[index];
    if (argument === "--settings") {
      const value = claudeArgs[index + 1];
      if (value === undefined) {
        return { ok: false, error: "--settings requires a value" };
      }
      if (sawSettings) {
        return {
          ok: false,
          error:
            "multiple user --settings arguments were supplied; pass a single settings file or inline JSON object so Skimroom can compose it safely",
        };
      }
      sawSettings = true;
      index += 1;
    } else if (argument?.startsWith("--settings=")) {
      if (sawSettings) {
        return {
          ok: false,
          error:
            "multiple user --settings arguments were supplied; pass a single settings file or inline JSON object so Skimroom can compose it safely",
        };
      }
      sawSettings = true;
    } else if (argument === "--mcp-config") {
      const start = index + 1;
      let cursor = start;
      let added = 0;
      while (cursor < claudeArgs.length) {
        const value = claudeArgs[cursor];
        if (value === undefined || value.startsWith("-")) {
          break;
        }
        if (!looksLikeMcpSource(value)) {
          return {
            ok: false,
            error: `the value "${value}" after --mcp-config does not look like an MCP config file or inline JSON; Skimroom cannot compose it safely with the session MCP registration`,
          };
        }
        mcpConfigs.push(value);
        added += 1;
        cursor += 1;
        continue;
      }
      if (added === 0) {
        return { ok: false, error: "--mcp-config requires at least one value" };
      }
      index = cursor - 1;
    } else if (argument === "--mcp-config=" || argument?.startsWith("--mcp-config=")) {
      const value = argument.slice("--mcp-config=".length);
      if (value.length === 0) {
        return { ok: false, error: "--mcp-config requires a value" };
      }
      mcpConfigs.push(value);
    } else {
      remaining.push(argument ?? "");
    }
  }
  return {
    ok: true,
    invocation: { remainingArgs: remaining, userMcpConfigs: mcpConfigs },
  };
}

function looksLikeMcpSource(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.startsWith("{")) {
    return true;
  }
  return /\.json$/i.test(trimmed) || value.includes("/") || value.includes("\\");
}

/**
 * Builds the final Claude Code argument list: Skimroom's single session
 * `--settings` and (when available) `--mcp-config` values come first, then
 * the user's remaining arguments unchanged and in order. User-supplied
 * `--mcp-config` values are listed after Skimroom's session file in the same
 * `--mcp-config` flag. `--strict-mcp-config` is never added.
 */
export function buildClaudeSessionArgs(input: {
  readonly sessionSettingsPath: string;
  readonly sessionMcpConfigPath?: string | undefined;
  readonly userMcpConfigs: readonly string[];
  readonly remainingArgs: readonly string[];
}): readonly string[] {
  const mcpValues = [
    ...(input.sessionMcpConfigPath === undefined ? [] : [input.sessionMcpConfigPath]),
    ...input.userMcpConfigs,
  ];
  return [
    "--settings",
    input.sessionSettingsPath,
    ...(mcpValues.length === 0 ? [] : ["--mcp-config", ...mcpValues]),
    ...input.remainingArgs,
  ];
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

function sanitizeClaudeVersion(output: string): string | undefined {
  return sanitizeVersionLine(output);
}

function reportConflict(io: WrapIO, conflict: RoutingConflict): void {
  io.writeError(`  - ${conflict.message}\n`);
  for (const line of conflict.guidance) {
    io.writeError(`    ${line}\n`);
  }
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
  const env = runtime.env ?? process.env;
  const cwd = runtime.cwd ?? process.cwd();
  const platform = runtime.platform ?? process.platform;

  const parsed = parseWrapArguments(args);
  if (!parsed.ok) {
    io.writeError(`skimroom: ${parsed.error}\n`);
    io.writeError(WRAP_USAGE);
    return 1;
  }
  const options = parsed.options;

  // ---- Step 1: Claude Code discovery ------------------------------------
  const executable: ClaudeExecutable | undefined = findClaudeExecutable({
    env,
    platform,
  });
  if (executable === undefined) {
    io.writeError(
      "skimroom: Claude Code CLI (`claude`) was not found on PATH. Install Claude Code and make sure `claude` runs in this terminal, then try again. Claude Code was not launched.\n",
    );
    return 1;
  }
  const versionProbe = await probeClaudeCommand(executable, ["--version"], env, 5_000);
  if (versionProbe.kind !== "ok") {
    io.writeError(
      `skimroom: Claude Code was found at ${executable.path} but could not be started (${versionProbe.reason}). Check the installation, then try again. Claude Code was not launched.\n`,
    );
    return 1;
  }
  const version = sanitizeClaudeVersion(versionProbe.stdout);

  // ---- Step 2: authentication compatibility ------------------------------
  const authStatus = await readClaudeAuthStatus(executable, env, 10_000);
  const auth = classifyGatewayAuth(env, authStatus);
  if (auth.kind === "incompatible") {
    io.writeError("skimroom: authentication is not compatible with gateway routing.\n");
    io.writeError(`${auth.summary}\n`);
    for (const line of auth.guidance) {
      io.writeError(`  - ${line}\n`);
    }
    io.writeError("Claude Code was not launched.\n");
    return 1;
  }

  // ---- Step 3: routing conflicts -----------------------------------------
  const envConflicts = detectEnvironmentConflicts(env);
  const managed = inspectManagedSettings(env, platform);
  const userSettings = inspectUserSettings(env, cwd);
  const allConflicts: RoutingConflict[] = [
    ...envConflicts,
    ...managed.conflicts,
    ...userSettings.conflicts,
  ];
  const allNotes: RoutingNote[] = [...managed.notes, ...userSettings.notes];
  const unresolved = allConflicts.filter(
    (conflict) => !(conflict.overridable && options.overrideBaseUrl),
  );
  if (unresolved.length > 0) {
    io.writeError(
      "skimroom: Claude Code routing configuration conflicts with this wrapper:\n",
    );
    for (const conflict of unresolved) {
      reportConflict(io, conflict);
    }
    io.writeError("Claude Code was not launched.\n");
    return 1;
  }
  const overridden = allConflicts.filter(
    (conflict) => conflict.overridable && options.overrideBaseUrl,
  );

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
  let transformation: ProxyTransformationOptions | undefined;
  if (options.optimizeToolResults) {
    const strategies = options.strategies;
    const includesReversible =
      strategies === undefined || strategies.includes("log-compaction");
    if (includesReversible && storageDirectory === undefined) {
      io.writeError(
        "skimroom: reversible log compaction requires durable storage. Pass --storage-dir <directory> (or set " +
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
    } catch {
      io.writeError(
        `skimroom: durable storage at ${storageDirectory ?? ""} could not be initialized. ` +
          "Check that the directory is accessible and writable, then try again. Claude Code was not launched.\n",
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
        "skimroom: cannot resolve the installed Skimroom CLI entrypoint, so the Skimroom MCP server cannot be registered for this session. Reinstall skimroom and try again. Claude Code was not launched.\n",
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
      io.writeError(`skimroom: ${entry.error}. Claude Code was not launched.\n`);
      return 1;
    }
    mcpServer = entry.server;
  }

  // ---- Step 6: start the local proxy ------------------------------------
  let proxy: LocalProxy;
  try {
    proxy = new LocalProxy({
      host: options.host ?? "127.0.0.1",
      port: options.port ?? 0,
      ...(options.upstreamBaseUrl === undefined
        ? {}
        : { upstreamBaseUrl: options.upstreamBaseUrl }),
      ...(transformation === undefined ? {} : { transformation }),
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
      io.writeError("Claude Code was not launched.\n");
      return 1;
    }
    throw error;
  }
  const address = proxy.address;
  if (address === undefined) {
    await stopProxy();
    io.writeError(
      "skimroom: local proxy failed to report its listening address. Claude Code was not launched.\n",
    );
    return 1;
  }
  if (store !== undefined) {
    // The proxy initializes its store fail-open (lossy strategies are skipped
    // if storage fails). Wrap must never silently fall back to a run without
    // the promised reversible retrieval, so re-verify the shared store from
    // this process before launching Claude.
    try {
      await store.initialize();
    } catch {
      await stopProxy();
      io.writeError(
        "skimroom: durable storage became unavailable during proxy startup. Claude Code was not launched.\n",
      );
      return 1;
    }
  }

  // ---- Step 7: temporary session config ---------------------------------
  const split = splitClaudeInvocation(options.claudeArgs);
  if (!split.ok) {
    await stopProxy();
    io.writeError(`skimroom: ${split.error}. Claude Code was not launched.\n`);
    return 1;
  }
  const settingsComposition = composeUserSettings(options.claudeArgs, address.url);
  if (!settingsComposition.ok) {
    await stopProxy();
    io.writeError(
      `skimroom: ${settingsComposition.error}. Claude Code was not launched.\n`,
    );
    return 1;
  }
  const created = createSessionTempFiles({
    proxyBaseUrl: address.url,
    settingsDocument: settingsComposition.document,
    ...(mcpServer === undefined ? {} : { mcpServer }),
    ...(runtime.tempRoot === undefined
      ? {}
      : { options: { tempRoot: runtime.tempRoot } }),
  });
  if (!created.ok) {
    await stopProxy();
    io.writeError(`skimroom: ${created.error}. Claude Code was not launched.\n`);
    return 1;
  }
  const tempFiles: SessionTempFiles = created.files;
  const claudeArgs = buildClaudeSessionArgs({
    sessionSettingsPath: tempFiles.settingsPath,
    ...(tempFiles.mcpConfigPath === undefined
      ? {}
      : { sessionMcpConfigPath: tempFiles.mcpConfigPath }),
    userMcpConfigs: split.invocation.userMcpConfigs,
    remainingArgs: split.invocation.remainingArgs,
  });

  // ---- Step 8: build the child process invocation ------------------------
  const childEnv: Record<string, string | undefined> = { ...env };
  childEnv["ANTHROPIC_BASE_URL"] = address.url;
  const spawnCommand = buildClaudeSpawnCommand(executable, claudeArgs, childEnv);
  if (spawnCommand === undefined) {
    tempFiles.cleanup();
    await stopProxy();
    io.writeError(
      `skimroom: Claude Code at ${executable.path} is a Windows command shim and the session arguments cannot be passed through it safely. Install the native Claude Code executable so a native claude.exe is on PATH. Claude Code was not launched.\n`,
    );
    return 1;
  }

  // ---- Step 9: status output --------------------------------------------
  const modeLabel = options.optimizeToolResults
    ? "Tool-result optimization (live)"
    : "Observe-only (no transformations)";
  io.write("✓ Environment validated\n");
  io.write(`✓ Claude Code detected${version === undefined ? "" : ` (${version})`}\n`);
  io.write(`✓ Authentication compatible (${auth.label})\n`);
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
  io.write(`Mode: ${modeLabel}\n`);
  io.write("Provider: Anthropic\n");
  io.write(`Proxy: ${address.url}\n`);
  for (const note of auth.notes) {
    io.write(`Note: ${note}\n`);
  }
  for (const note of allNotes) {
    io.write(`Note: ${note.message}\n`);
  }
  if (settingsComposition.strippedCredentialKeys.length > 0) {
    io.write(
      `Note: credential settings (${settingsComposition.strippedCredentialKeys.join(", ")}) from the user --settings were not copied into the temporary session settings file; credentials already in the environment are inherited unchanged.\n`,
    );
  }
  for (const conflict of overridden) {
    io.write(`Override: ${conflict.message}\n`);
  }
  io.write(
    'Verify routing inside Claude Code with /status: the "Anthropic base URL" line should show ' +
      "the proxy address above, and the auth line should name Auth token, API key, or " +
      "apiKeyHelper rather than a subscription Login method. Skimroom cannot claim the proxy " +
      "is in use without that check.\n",
  );
  if (io.isTTY === false) {
    io.write(
      "Note: this terminal's input is not a TTY, so Claude Code's interactive features may be limited.\n",
    );
  }
  io.write("Starting Claude Code...\n");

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
    tempFiles.cleanup();
    await stopProxy();
    io.writeError(
      "skimroom: failed to launch Claude Code. The local proxy was stopped and temporary session files were removed.\n",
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
    tempFiles.cleanup();
    await stopProxy();
    io.writeError(
      "skimroom: failed to launch Claude Code. The local proxy was stopped and temporary session files were removed.\n",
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
      // The terminal delivers Ctrl+C to Claude Code too. An interrupt may
      // only cancel Claude Code's current operation, so the parent must not
      // kill the child or exit; it waits for the child's real exit status.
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
        try {
          child.kill("SIGKILL");
        } catch {
          // The child may already have exited.
        }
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

  tempFiles.cleanup();
  const stoppedCleanly = await stopProxy();
  if (!stoppedCleanly) {
    io.writeError("skimroom: the local proxy did not shut down cleanly.\n");
  }
  if (exitResult.spawnError) {
    io.writeError(
      "skimroom: failed to launch Claude Code. Temporary session files were removed and the local proxy was stopped.\n",
    );
    return 1;
  }
  io.write("Claude Code exited; Skimroom Local Proxy stopped.\n");
  if (exitResult.signal !== null) {
    const signalNumber = SIGNAL_NUMBERS[exitResult.signal];
    return signalNumber === undefined ? 1 : 128 + signalNumber;
  }
  return exitResult.code ?? 1;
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
 * CLI entrypoint for `skimroom wrap ...`. Supports only the `claude` target,
 * `--help`/`-h` before `--` (and for the target itself), and rejects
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
  if (target !== "claude") {
    io.writeError(`skimroom: unsupported wrap target "${target}"\n`);
    io.writeError(
      'Only "claude" is supported in this release: skimroom wrap claude [options] [-- <claude args>]\n',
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
  return runWrapClaude(rest, io, fullRuntime);
}
