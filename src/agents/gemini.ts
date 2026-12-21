/**
 * Gemini CLI executable discovery and read-only version probe.
 *
 * Nothing in this module modifies Gemini CLI's configuration or credentials.
 * It only locates an installation and reads its `--version` output.
 *
 * The platform helpers (PATH discovery, safe `.cmd` shim quoting, spawn
 * construction, bounded probes) live in `adapter.ts` and are shared with the
 * other agent integrations.
 */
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

/** A located Gemini CLI executable. */
export type GeminiExecutable = AgentExecutable;

/** Inputs for {@link findGeminiExecutable}. */
export type FindGeminiOptions = FindExecutableOptions;

const GEMINI_COMMAND = "gemini";

/**
 * Searches `PATH` for the Gemini CLI. On Windows a native `.exe` is preferred
 * over npm's `.cmd` shim because it can be spawned without a shell;
 * `.cmd`/`.bat` shims are accepted as a fallback. `.ps1` shims are ignored.
 */
export function findGeminiExecutable(
  options: FindGeminiOptions = {},
): GeminiExecutable | undefined {
  return findExecutableOnPath(GEMINI_COMMAND, options);
}

/** Description of how to launch a Gemini CLI child process safely. */
export type GeminiSpawnCommand = AgentSpawnCommand;

/**
 * Builds the spawn command for a discovered Gemini CLI executable.
 *
 * Returns `undefined` when an argument cannot be passed safely to a Windows
 * `.cmd` shim; callers must then refuse to launch instead of falling back to
 * a shell with unsafe interpolation.
 */
export function buildGeminiSpawnCommand(
  executable: GeminiExecutable,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): GeminiSpawnCommand | undefined {
  return buildAgentSpawnCommand(executable, args, env);
}

/**
 * Runs a Gemini CLI command with captured STDOUT/STDERR and a bounded
 * timeout. STDERR is discarded without being read into memory beyond a cap.
 */
export function probeGeminiCommand(
  executable: GeminiExecutable,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs: number,
): Promise<CommandProbeResult> {
  return probeAgentCommand(executable, args, env, timeoutMs);
}

/** Reads the installed Gemini CLI version string, or `undefined` if unavailable. */
export async function readGeminiVersion(
  executable: GeminiExecutable,
  env: Readonly<Record<string, string | undefined>> = process.env,
  timeoutMs = 5_000,
): Promise<string | undefined> {
  const result = await probeGeminiCommand(executable, ["--version"], env, timeoutMs);
  if (result.kind !== "ok") {
    return undefined;
  }
  return sanitizeVersionLine(result.stdout);
}
