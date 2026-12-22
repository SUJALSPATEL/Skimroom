/**
 * Shared agent-integration abstraction for `skimroom wrap <agent>`.
 *
 * The wrapper orchestrator owns the lifecycle every wrapped agent shares:
 * preflight checks, durable storage initialization, loopback proxy startup,
 * MCP registration with the shared store, child-process spawning, signal
 * forwarding, cleanup, and exit-status propagation. Agent adapters own only
 * the parts that genuinely differ between agents: executable discovery,
 * authentication diagnostics, configuration conflicts, and the session-scoped
 * configuration handed to the child process.
 *
 * This module also holds the platform helpers shared by all adapters:
 * PATH discovery, safe Windows `.cmd`/`.bat` argument quoting, spawn-command
 * construction, and bounded read-only CLI probes.
 */
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

import type { ProviderAdapter } from "../providers/provider.js";

/** A located agent launcher. */
export interface AgentExecutable {
  /** Absolute path of the discovered launcher. */
  readonly path: string;
  /**
   * `native` runs directly; `cmd-shim` runs through `cmd.exe` on Windows and
   * requires every argument to be safely quotable.
   */
  readonly kind: "native" | "cmd-shim";
}

/** Inputs for {@link findExecutableOnPath}. */
export interface FindExecutableOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

/** Description of how to launch an agent child process safely. */
export interface AgentSpawnCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments: boolean;
}

/** Result of running a short, bounded agent CLI probe. */
export type CommandProbeResult =
  | { readonly kind: "ok"; readonly stdout: string }
  | {
      readonly kind: "failed";
      readonly reason: "spawn-failed" | "timeout" | "exit" | "too-large";
    };

const PROBE_MAX_OUTPUT_BYTES = 64 * 1024;
const CMD_UNSAFE_ARGUMENT = /[\0\r\n%]/;
const CMD_NEEDS_QUOTING = /[\s"&|<>^()]/;

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) {
      return false;
    }
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function splitSearchPath(
  environment: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): string[] {
  const raw = environment["PATH"] ?? environment["Path"] ?? "";
  const separator = platform === "win32" ? ";" : delimiter;
  return raw
    .split(separator)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter((entry) => entry.length > 0);
}

/**
 * Searches `PATH` for an agent CLI. On Windows a native `.exe`/`.com` is
 * preferred over npm's `.cmd`/`.bat` shim because it can be spawned without a
 * shell; shims are accepted as a fallback. `.ps1` shims are ignored.
 */
export function findExecutableOnPath(
  commandName: string,
  options: FindExecutableOptions = {},
): AgentExecutable | undefined {
  const environment = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const directories = splitSearchPath(environment, platform);

  if (platform === "win32") {
    for (const directory of directories) {
      for (const suffix of [".exe", ".com"]) {
        const candidate = join(directory, `${commandName}${suffix}`);
        if (isAbsolute(candidate) && isRegularFile(candidate)) {
          return { path: candidate, kind: "native" };
        }
      }
    }
    for (const directory of directories) {
      for (const suffix of [".cmd", ".bat"]) {
        const candidate = join(directory, `${commandName}${suffix}`);
        if (isAbsolute(candidate) && isRegularFile(candidate)) {
          return { path: candidate, kind: "cmd-shim" };
        }
      }
    }
    return undefined;
  }

  for (const directory of directories) {
    const candidate = join(directory, commandName);
    if (isAbsolute(candidate) && isExecutableFile(candidate)) {
      return { path: candidate, kind: "native" };
    }
  }
  return undefined;
}

/**
 * Escapes one argument for `cmd.exe` using the same quoting rules as the
 * widely used `cross-spawn` package. Arguments containing NUL, newlines, or
 * `%` are rejected because `%` cannot be escaped reliably inside a batch
 * shim and would allow unsafe expansion.
 */
export function quoteCmdArgument(argument: string): string | undefined {
  if (CMD_UNSAFE_ARGUMENT.test(argument)) {
    return undefined;
  }
  if (argument.length === 0) {
    return '""';
  }
  if (!CMD_NEEDS_QUOTING.test(argument)) {
    return argument;
  }
  let escaped = "";
  let backslashes = 0;
  for (const character of argument) {
    if (character === "\\") {
      backslashes += 1;
      continue;
    }
    if (character === '"') {
      escaped += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
      continue;
    }
    escaped += "\\".repeat(backslashes) + character;
    backslashes = 0;
  }
  escaped += "\\".repeat(backslashes * 2);
  return `"${escaped}"`;
}

/**
 * Builds the spawn command for a discovered agent executable.
 *
 * Returns `undefined` when an argument cannot be passed safely to a Windows
 * `.cmd` shim; callers must then refuse to launch instead of falling back to
 * a shell with unsafe interpolation.
 */
export function buildAgentSpawnCommand(
  executable: AgentExecutable,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): AgentSpawnCommand | undefined {
  if (executable.kind === "native") {
    return {
      command: executable.path,
      args: [...args],
      windowsVerbatimArguments: false,
    };
  }
  if (executable.path.includes('"') || CMD_UNSAFE_ARGUMENT.test(executable.path)) {
    return undefined;
  }
  const quoted: string[] = [];
  for (const argument of args) {
    const escaped = quoteCmdArgument(argument);
    if (escaped === undefined) {
      return undefined;
    }
    quoted.push(escaped);
  }
  const comspecRaw = env["ComSpec"] ?? env["COMSPEC"];
  const comspec =
    comspecRaw !== undefined && comspecRaw.trim().length > 0 ? comspecRaw : "cmd.exe";
  const line = `"${[`"${executable.path}"`, ...quoted].join(" ")}"`;
  return {
    command: comspec,
    args: ["/d", "/s", "/c", line],
    windowsVerbatimArguments: true,
  };
}

/**
 * Runs an agent CLI command with captured STDOUT/STDERR and a bounded
 * timeout. STDERR is discarded without being read into memory beyond a cap.
 */
export function probeAgentCommand(
  executable: AgentExecutable,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs: number,
): Promise<CommandProbeResult> {
  const command = buildAgentSpawnCommand(executable, args, env);
  if (command === undefined) {
    return Promise.resolve({ kind: "failed", reason: "spawn-failed" });
  }
  return new Promise<CommandProbeResult>((resolvePromise) => {
    let settled = false;
    const finish = (result: CommandProbeResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command.command, [...command.args], {
        env: { ...env },
        stdio: ["ignore", "pipe", "ignore"],
        windowsVerbatimArguments: command.windowsVerbatimArguments,
      });
    } catch {
      settled = true;
      resolvePromise({ kind: "failed", reason: "spawn-failed" });
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    // Declared after spawn succeeds so `finish` always has a live timer to
    // clear; child events are asynchronous, so the binding is initialised
    // before any handler can call `finish`.
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // The process may already have exited.
      }
      finish({ kind: "failed", reason: "timeout" });
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > PROBE_MAX_OUTPUT_BYTES) {
        try {
          child.kill();
        } catch {
          // The process may already have exited.
        }
        finish({ kind: "failed", reason: "too-large" });
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", () => {
      finish({ kind: "failed", reason: "spawn-failed" });
    });
    child.on("close", (code) => {
      if (code === 0) {
        finish({ kind: "ok", stdout: Buffer.concat(chunks).toString("utf8") });
      } else {
        finish({ kind: "failed", reason: "exit" });
      }
    });
  });
}

/**
 * Reduces `--version` output to a single printable version identifier, or
 * `undefined` when the line is empty, too long, or contains control
 * characters. Keeps untrusted child output out of terminal status lines.
 */
export function sanitizeVersionLine(output: string): string | undefined {
  const firstLine = (output.split(/\r?\n/, 1)[0] ?? "").trim();
  if (firstLine.length === 0 || firstLine.length > 120) {
    return undefined;
  }
  // Keep only a printable single-line version identifier.
  if (/[^ -~]/.test(firstLine)) {
    return undefined;
  }
  return firstLine;
}

/** Registered Skimroom MCP server launch command shared by all adapters. */
export interface AgentMcpServer {
  readonly command: string;
  readonly args: readonly string[];
}

/** Context for step 1-3 preflight checks (before storage or proxy startup). */
export interface AgentPreflightContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly platform: NodeJS.Platform;
  readonly overrideBaseUrl: boolean;
  readonly overrideProvider: boolean;
  readonly forwardedArgs: readonly string[];
  /** True when durable storage was requested for this session. */
  readonly storageRequested: boolean;
}

/** Result of adapter preflight checks. */
export type AgentPreflightResult =
  | {
      readonly ok: true;
      readonly executable: AgentExecutable;
      readonly version: string | undefined;
      /** Short description of the compatible credential mode. */
      readonly authLabel: string;
      /** The provider is expected to reject this credential, so say so. */
      readonly authLikelyRejected?: boolean;
      /** Auth notes printed as `Note: ...` lines. */
      readonly notes: readonly string[];
      /** Environment/config notes printed as `Note: ...` lines. */
      readonly conflictNotes: readonly string[];
      /** Messages of conflicts the user explicitly overrode. */
      readonly overrides: readonly string[];
      /**
       * Adapter-private state carried from preflight to session preparation
       * (for example a classified auth plan) without re-running probes.
       */
      readonly sessionState?: unknown;
    }
  | {
      readonly ok: false;
      /** Complete error lines (each newline-terminated) to write to STDERR. */
      readonly errorLines: readonly string[];
    };

/** Context for step 7 session-scoped configuration. */
export interface AgentSessionContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly platform: NodeJS.Platform;
  readonly proxyUrl: string;
  readonly storageDirectory?: string | undefined;
  readonly mcpServer?: AgentMcpServer | undefined;
  readonly forwardedArgs: readonly string[];
  readonly tempRoot?: string | undefined;
  readonly optimizeToolResults: boolean;
  /** Adapter-private state produced by preflight, when provided. */
  readonly sessionState?: unknown;
}

/** Result of adapter session-scoped configuration. */
export type AgentSessionResult =
  | {
      readonly ok: true;
      /** Complete argument list for the child process. */
      readonly args: readonly string[];
      /** Environment entries layered on a copy of the parent environment. */
      readonly envOverrides?: Readonly<Record<string, string>>;
      /** Idempotent cleanup for session temp files (no-op when none). */
      readonly cleanup: () => void;
      /** Mode label shown in status output. */
      readonly modeLabel: string;
      /** Extra `Note: ...` lines printed before routing guidance. */
      readonly preLaunchNotes: readonly string[];
      /** Routing-verification guidance printed before launch. */
      readonly routingLines: readonly string[];
    }
  | { readonly ok: false; readonly error: string };

/** Agent-specific behavior consumed by the shared wrap orchestrator. */
export interface AgentAdapter {
  /** Stable identifier, for example `claude` or `codex`. */
  readonly id: string;
  /** Human-readable agent name, for example `Claude Code`. */
  readonly displayName: string;
  /** Human-readable provider name, for example `Anthropic`. */
  readonly providerName: string;
  /** Provider adapter used by the session local proxy. */
  readonly provider: ProviderAdapter;
  /** Whether live Anthropic tool-result optimization applies to this agent. */
  readonly supportsToolResultOptimization: boolean;
  /** Runs discovery, version probe, auth diagnostics, and conflict checks. */
  preflight(context: AgentPreflightContext): Promise<AgentPreflightResult>;
  /** Builds session-scoped configuration and child arguments. */
  session(context: AgentSessionContext): AgentSessionResult;
  /** Refusal message when a Windows command shim cannot pass session args. */
  unsafeShimMessage(executablePath: string): string;
}
