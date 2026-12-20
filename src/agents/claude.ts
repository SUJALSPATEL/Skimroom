/**
 * Claude Code executable discovery and read-only capability probes.
 *
 * Nothing in this module modifies Claude Code's configuration or
 * credentials. It locates an installation and reads a minimal, typed subset
 * of `claude auth status --json`; raw auth output is never returned or
 * logged because it may contain account or credential metadata.
 *
 * The platform helpers (PATH discovery, safe `.cmd` shim quoting, spawn
 * construction, bounded probes) live in `adapter.ts` and are shared with
 * other agent integrations; the exported names here are kept for existing
 * callers and tests.
 */
import { spawn } from "node:child_process";

import {
  buildAgentSpawnCommand,
  findExecutableOnPath,
  probeAgentCommand,
  sanitizeVersionLine,
  type AgentExecutable,
  type AgentSpawnCommand,
  type CommandProbeResult,
  type FindExecutableOptions,
} from "./adapter.js";

export { quoteCmdArgument, sanitizeVersionLine } from "./adapter.js";
export type { CommandProbeResult } from "./adapter.js";

/** Kind of discovered Claude Code launcher. */
export type ClaudeExecutableKind = "native" | "cmd-shim";

/** A located Claude Code executable. */
export type ClaudeExecutable = AgentExecutable;

/** Inputs for {@link findClaudeExecutable}. */
export type FindClaudeOptions = FindExecutableOptions;

const CLAUDE_COMMAND = "claude";

/**
 * Searches `PATH` for the Claude Code CLI. On Windows a native `.exe` is
 * preferred over npm's `.cmd` shim because it can be spawned without a shell;
 * `.cmd`/`.bat` shims are accepted as a fallback. `.ps1` shims are ignored.
 */
export function findClaudeExecutable(
  options: FindClaudeOptions = {},
): ClaudeExecutable | undefined {
  return findExecutableOnPath(CLAUDE_COMMAND, options);
}

/** Description of how to launch a Claude Code child process safely. */
export type ClaudeSpawnCommand = AgentSpawnCommand;

/**
 * Builds the spawn command for a discovered Claude Code executable.
 *
 * Returns `undefined` when an argument cannot be passed safely to a Windows
 * `.cmd` shim; callers must then refuse to launch instead of falling back to
 * a shell with unsafe interpolation.
 */
export function buildClaudeSpawnCommand(
  executable: ClaudeExecutable,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): ClaudeSpawnCommand | undefined {
  return buildAgentSpawnCommand(executable, args, env);
}

/**
 * Runs a Claude Code CLI command with captured STDOUT/STDERR and a bounded
 * timeout. STDERR is discarded without being read into memory beyond a cap.
 */
export function probeClaudeCommand(
  executable: ClaudeExecutable,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs: number,
): Promise<CommandProbeResult> {
  return probeAgentCommand(executable, args, env, timeoutMs);
}

const PROBE_MAX_OUTPUT_BYTES = 64 * 1024;

/** Reads the installed Claude Code version string, or `undefined` if unavailable. */
export async function readClaudeVersion(
  executable: ClaudeExecutable,
  env: Readonly<Record<string, string | undefined>> = process.env,
  timeoutMs = 5_000,
): Promise<string | undefined> {
  const result = await probeClaudeCommand(executable, ["--version"], env, timeoutMs);
  if (result.kind !== "ok") {
    return undefined;
  }
  return sanitizeVersionLine(result.stdout);
}

const KNOWN_AUTH_METHODS = new Set([
  "none",
  "claude.ai",
  "oauth_token",
  "api_key",
  "api_key_helper",
  "third_party",
]);

/** Minimal, typed subset of `claude auth status --json` that Skimroom reads. */
export interface ClaudeAuthStatus {
  readonly loggedIn: boolean | undefined;
  /** One of the documented `authMethod` values, or `"unknown"`. */
  readonly authMethod: string;
  readonly apiProvider: string | undefined;
}

/** Result of reading Claude Code authentication status. */
export type ClaudeAuthStatusResult =
  | { readonly kind: "ok"; readonly status: ClaudeAuthStatus }
  | {
      readonly kind: "unavailable";
      readonly reason: "spawn-failed" | "timeout" | "invalid-output";
    };

function parseAuthStatusOutput(output: string): ClaudeAuthStatus | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output) as unknown;
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  const loggedIn = record["loggedIn"];
  const authMethodRaw = record["authMethod"];
  const apiProviderRaw = record["apiProvider"];
  if (loggedIn !== undefined && typeof loggedIn !== "boolean") {
    return undefined;
  }
  const authMethod =
    typeof authMethodRaw === "string" && KNOWN_AUTH_METHODS.has(authMethodRaw)
      ? authMethodRaw
      : "unknown";
  const apiProvider =
    typeof apiProviderRaw === "string" && apiProviderRaw.length <= 64
      ? apiProviderRaw
      : undefined;
  return {
    loggedIn: typeof loggedIn === "boolean" ? loggedIn : undefined,
    authMethod,
    apiProvider,
  };
}

/**
 * Runs `claude auth status --json` and returns only the required status
 * fields. Exit code 1 with valid JSON is treated as a status response
 * (documented as "not logged in"). The raw response is never exposed.
 */
export async function readClaudeAuthStatus(
  executable: ClaudeExecutable,
  env: Readonly<Record<string, string | undefined>> = process.env,
  timeoutMs = 10_000,
): Promise<ClaudeAuthStatusResult> {
  const command = buildClaudeSpawnCommand(executable, ["auth", "status", "--json"], env);
  if (command === undefined) {
    return { kind: "unavailable", reason: "spawn-failed" };
  }
  return new Promise<ClaudeAuthStatusResult>((resolvePromise) => {
    let settled = false;
    const finish = (result: ClaudeAuthStatusResult): void => {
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
      resolvePromise({ kind: "unavailable", reason: "spawn-failed" });
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let overflow = false;
    // Declared after spawn succeeds so `finish` always has a live timer to
    // clear; child events are asynchronous, so the binding is initialised
    // before any handler can call `finish`.
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // The process may already have exited.
      }
      finish({ kind: "unavailable", reason: "timeout" });
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (overflow) {
        return;
      }
      total += chunk.length;
      if (total > PROBE_MAX_OUTPUT_BYTES) {
        overflow = true;
        try {
          child.kill();
        } catch {
          // The process may already have exited.
        }
        finish({ kind: "unavailable", reason: "invalid-output" });
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", () => {
      finish({ kind: "unavailable", reason: "spawn-failed" });
    });
    child.on("close", (code) => {
      if (overflow) {
        return;
      }
      if (code !== 0 && code !== 1) {
        finish({ kind: "unavailable", reason: "invalid-output" });
        return;
      }
      const status = parseAuthStatusOutput(Buffer.concat(chunks).toString("utf8"));
      if (status === undefined) {
        finish({ kind: "unavailable", reason: "invalid-output" });
        return;
      }
      finish({ kind: "ok", status });
    });
  });
}
