/**
 * Claude Code executable discovery and read-only capability probes.
 *
 * Nothing in this module modifies Claude Code's configuration or
 * credentials. It locates an installation and reads a minimal, typed subset
 * of `claude auth status --json`; raw auth output is never returned or
 * logged because it may contain account or credential metadata.
 */
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

/** Kind of discovered Claude Code launcher. */
export type ClaudeExecutableKind = "native" | "cmd-shim";

/** A located Claude Code executable. */
export interface ClaudeExecutable {
  /** Absolute path of the discovered launcher. */
  readonly path: string;
  /** `native` runs directly; `cmd-shim` runs through `cmd.exe` on Windows. */
  readonly kind: ClaudeExecutableKind;
}

/** Inputs for {@link findClaudeExecutable}. */
export interface FindClaudeOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

const CLAUDE_COMMAND = "claude";
const WINDOWS_NATIVE_NAMES = ["claude.exe", "claude.com"] as const;
const WINDOWS_SHIM_NAMES = ["claude.cmd", "claude.bat"] as const;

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
 * Searches `PATH` for the Claude Code CLI. On Windows a native `.exe` is
 * preferred over npm's `.cmd` shim because it can be spawned without a shell;
 * `.cmd`/`.bat` shims are accepted as a fallback. `.ps1` shims are ignored.
 */
export function findClaudeExecutable(
  options: FindClaudeOptions = {},
): ClaudeExecutable | undefined {
  const environment = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const directories = splitSearchPath(environment, platform);

  if (platform === "win32") {
    for (const directory of directories) {
      for (const name of WINDOWS_NATIVE_NAMES) {
        const candidate = join(directory, name);
        if (isAbsolute(candidate) && isRegularFile(candidate)) {
          return { path: candidate, kind: "native" };
        }
      }
    }
    for (const directory of directories) {
      for (const name of WINDOWS_SHIM_NAMES) {
        const candidate = join(directory, name);
        if (isAbsolute(candidate) && isRegularFile(candidate)) {
          return { path: candidate, kind: "cmd-shim" };
        }
      }
    }
    return undefined;
  }

  for (const directory of directories) {
    const candidate = join(directory, CLAUDE_COMMAND);
    if (isAbsolute(candidate) && isExecutableFile(candidate)) {
      return { path: candidate, kind: "native" };
    }
  }
  return undefined;
}

/** Description of how to launch a Claude Code child process safely. */
export interface ClaudeSpawnCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments: boolean;
}

const CMD_UNSAFE_ARGUMENT = /[\0\r\n%]/;
const CMD_NEEDS_QUOTING = /[\s"&|<>^()]/;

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

/** Result of running a short, bounded Claude Code CLI probe. */
export type CommandProbeResult =
  | { readonly kind: "ok"; readonly stdout: string }
  | {
      readonly kind: "failed";
      readonly reason: "spawn-failed" | "timeout" | "exit" | "too-large";
    };

const PROBE_MAX_OUTPUT_BYTES = 64 * 1024;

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
  const command = buildClaudeSpawnCommand(executable, args, env);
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
