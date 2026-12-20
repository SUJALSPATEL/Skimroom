/**
 * Codex CLI executable discovery and read-only capability probes.
 *
 * Nothing in this module modifies Codex configuration, CODEX_HOME, or
 * credentials, and auth.json is never read. Login status is obtained only
 * through `codex login status`; its raw output is classified into a small
 * enum and never returned or logged because Codex prints masked credential
 * fragments alongside the status line.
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

export type { CommandProbeResult } from "./adapter.js";

const CODEX_COMMAND = "codex";

/**
 * Minimum Codex CLI version accepted by the wrapper. The session-scoped
 * configuration relies on `-c`/`--config` TOML overrides, `wire_api =
 * "responses"`, and custom model provider fields; older releases are refused
 * rather than launched with configuration they may ignore.
 */
export const MINIMUM_CODEX_VERSION = { major: 0, minor: 20, patch: 0 } as const;

/** A located Codex CLI launcher. */
export type CodexExecutable = AgentExecutable;

/** Description of how to launch a Codex child process safely. */
export type CodexSpawnCommand = AgentSpawnCommand;

/** Inputs for {@link findCodexExecutable}. */
export type FindCodexOptions = FindExecutableOptions;

/**
 * Searches `PATH` for the Codex CLI. On Windows a native `.exe` is preferred
 * over npm's `.cmd` shim; `.cmd`/`.bat` shims are accepted as a fallback.
 */
export function findCodexExecutable(
  options: FindCodexOptions = {},
): CodexExecutable | undefined {
  return findExecutableOnPath(CODEX_COMMAND, options);
}

/**
 * Builds the spawn command for a discovered Codex executable.
 *
 * Returns `undefined` when an argument cannot be passed safely to a Windows
 * `.cmd` shim; callers must then refuse to launch instead of falling back to
 * a shell with unsafe interpolation.
 */
export function buildCodexSpawnCommand(
  executable: CodexExecutable,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): CodexSpawnCommand | undefined {
  return buildAgentSpawnCommand(executable, args, env);
}

/** Runs a Codex CLI command with captured STDOUT and a bounded timeout. */
export function probeCodexCommand(
  executable: CodexExecutable,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs: number,
): Promise<CommandProbeResult> {
  return probeAgentCommand(executable, args, env, timeoutMs);
}

/** Parsed Codex version from `codex --version`. */
export interface CodexVersion {
  /** Printable raw version line, for example `codex-cli 0.172.0`. */
  readonly label: string;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

/** Parses `codex --version` output (for example `codex-cli 0.172.0`). */
export function parseCodexVersion(output: string): CodexVersion | undefined {
  const label = sanitizeVersionLine(output);
  if (label === undefined) {
    return undefined;
  }
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(label);
  if (match === null) {
    return undefined;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return undefined;
  }
  return { label, major, minor, patch };
}

/** True when the parsed version is at least the supported minimum. */
export function isSupportedCodexVersion(version: CodexVersion): boolean {
  if (version.major !== MINIMUM_CODEX_VERSION.major) {
    return version.major > MINIMUM_CODEX_VERSION.major;
  }
  if (version.minor !== MINIMUM_CODEX_VERSION.minor) {
    return version.minor > MINIMUM_CODEX_VERSION.minor;
  }
  return version.patch >= MINIMUM_CODEX_VERSION.patch;
}

/** Printable minimum supported Codex version, for example `0.20.0`. */
export const MINIMUM_CODEX_VERSION_LABEL = `${String(MINIMUM_CODEX_VERSION.major)}.${String(MINIMUM_CODEX_VERSION.minor)}.${String(MINIMUM_CODEX_VERSION.patch)}`;

/** Reads the installed Codex version, or `undefined` if unavailable. */
export async function readCodexVersion(
  executable: CodexExecutable,
  env: Readonly<Record<string, string | undefined>> = process.env,
  timeoutMs = 5_000,
): Promise<CodexVersion | undefined> {
  const result = await probeCodexCommand(executable, ["--version"], env, timeoutMs);
  if (result.kind !== "ok") {
    return undefined;
  }
  return parseCodexVersion(result.stdout);
}

/** Classified result of `codex login status`. Never carries raw output. */
export type CodexLoginStatus = "chatgpt" | "api-key" | "not-logged-in" | "unknown";

/** Result of reading Codex login status. */
export type CodexLoginStatusResult =
  | { readonly kind: "ok"; readonly status: CodexLoginStatus }
  | {
      readonly kind: "unavailable";
      readonly reason: "spawn-failed" | "timeout" | "exit" | "too-large";
    };

const LOGIN_STATUS_MAX_OUTPUT_BYTES = 16 * 1024;

/** Maps documented `codex login status` phrases to a closed enum. */
export function classifyCodexLoginStatusOutput(output: string): CodexLoginStatus {
  if (/logged in using chatgpt/i.test(output)) {
    return "chatgpt";
  }
  if (/api key configured/i.test(output)) {
    return "api-key";
  }
  if (/not logged in/i.test(output)) {
    return "not-logged-in";
  }
  return "unknown";
}

/**
 * Runs `codex login status` and returns only a classified status. Exit code
 * 0 (signed in) and 1 (not signed in) are expected responses; raw output is
 * discarded after classification and never exposed.
 */
export function readCodexLoginStatus(
  executable: CodexExecutable,
  env: Readonly<Record<string, string | undefined>> = process.env,
  timeoutMs = 10_000,
): Promise<CodexLoginStatusResult> {
  const command = buildCodexSpawnCommand(executable, ["login", "status"], env);
  if (command === undefined) {
    return Promise.resolve({ kind: "unavailable", reason: "spawn-failed" });
  }
  return new Promise<CodexLoginStatusResult>((resolvePromise) => {
    let settled = false;
    const finish = (result: CodexLoginStatusResult): void => {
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
        stdio: ["ignore", "pipe", "pipe"],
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
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // The process may already have exited.
      }
      finish({ kind: "unavailable", reason: "timeout" });
    }, timeoutMs);
    const onData = (chunk: Buffer): void => {
      if (overflow) {
        return;
      }
      total += chunk.length;
      if (total > LOGIN_STATUS_MAX_OUTPUT_BYTES) {
        overflow = true;
        // Drop anything buffered so masked credential fragments do not linger.
        chunks.length = 0;
        try {
          child.kill();
        } catch {
          // The process may already have exited.
        }
        finish({ kind: "unavailable", reason: "too-large" });
        return;
      }
      chunks.push(chunk);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", () => {
      finish({ kind: "unavailable", reason: "spawn-failed" });
    });
    child.on("close", (code) => {
      if (overflow) {
        return;
      }
      const output = Buffer.concat(chunks).toString("utf8");
      chunks.length = 0;
      if (code !== 0 && code !== 1) {
        finish({ kind: "unavailable", reason: "exit" });
        return;
      }
      finish({ kind: "ok", status: classifyCodexLoginStatusOutput(output) });
    });
  });
}
