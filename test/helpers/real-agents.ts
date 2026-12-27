/**
 * Runs the real Claude Code and Codex CLIs with the Skimroom MCP server
 * registered through each agent's own MCP configuration.
 *
 * Nothing here involves the Skimroom provider proxy: these helpers exist to
 * check what an agent does with a `retrieve_original` result.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const repositoryRoot = resolve(import.meta.dirname, "..", "..");

/** Reads an executable path from `variable`; undefined unless the file exists. */
export function configuredCli(variable: string): string | undefined {
  const value = process.env[variable]?.trim();
  return value !== undefined && value.length > 0 && existsSync(value) ? value : undefined;
}

/** Command that serves `storageDirectory` over MCP from source, not a stale `dist`. */
export function skimroomMcpCommand(storageDirectory: string): {
  readonly command: string;
  readonly args: readonly string[];
} {
  return {
    command: process.execPath,
    args: [
      join(repositoryRoot, "node_modules", "tsx", "dist", "cli.mjs"),
      join(repositoryRoot, "src", "cli.ts"),
      "mcp",
      "serve",
      "--storage-dir",
      storageDirectory,
    ],
  };
}

/** Inline `--mcp-config` JSON that registers only the Skimroom server. */
export function claudeMcpConfig(storageDirectory: string): string {
  return JSON.stringify({
    mcpServers: { skimroom: { type: "stdio", ...skimroomMcpCommand(storageDirectory) } },
  });
}

/**
 * Per-invocation Codex override that registers the Skimroom server. Codex does
 * not hold its first request for an MCP server that is still starting, so
 * `required` makes it wait instead of offering the model no Skimroom tools.
 */
export function codexMcpOverride(storageDirectory: string): string {
  const { command, args } = skimroomMcpCommand(storageDirectory);
  // JSON string and array syntax is also valid TOML.
  return `mcp_servers.skimroom={ command = ${JSON.stringify(command)}, args = ${JSON.stringify(args)}, startup_timeout_sec = 30, required = true }`;
}

export interface TemporaryWorkspace {
  readonly root: string;
  readonly workDir: string;
  readonly storageDirectory: string;
  cleanup(): Promise<void>;
}

/** Temporary folders; `.git` stops project-config discovery at the root. */
export function createTemporaryWorkspace(): TemporaryWorkspace {
  const root = mkdtempSync(join(tmpdir(), "skimroom-mcp-agent-"));
  const workDir = join(root, "work");
  const storageDirectory = join(root, "storage");
  for (const directory of [workDir, storageDirectory, join(root, ".git")]) {
    mkdirSync(directory);
  }
  return {
    root,
    workDir,
    storageDirectory,
    cleanup: async () => {
      // Windows can hold files briefly after a process tree exits.
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
          rmSync(root, { recursive: true, force: true });
          return;
        } catch {
          await new Promise((done) => setTimeout(done, 250));
        }
      }
      console.warn(`could not remove the temporary workspace ${root}`);
    },
  };
}

/**
 * The parent environment without anything that configures or authenticates an
 * agent, with every home directory moved into `root` and non-loopback traffic
 * sent to a closed port. An agent started with it has no real login to use.
 */
export function isolatedAgentEnvironment(root: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value !== undefined &&
      !/^(codex|openai|skimroom|anthropic|claude|aws|google|gemini|azure|vertex)/i.test(
        key,
      ) &&
      !/^((https?|all|no)_proxy|xdg_.*|(local)?appdata)$/i.test(key)
    ) {
      env[key] = value;
    }
  }
  for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
    env[key] = root;
  }
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
    env[key] = "http://127.0.0.1:9";
  }
  env["NO_PROXY"] = "127.0.0.1,localhost";
  return env;
}

/** Runs an npm `.cmd` shim's script with Node, so no shell quoting is involved. */
function resolveLauncher(cliPath: string): {
  readonly command: string;
  readonly args: readonly string[];
} {
  if (/\.(cmd|ps1)$/i.test(cliPath) && /^codex\./i.test(basename(cliPath))) {
    const script = join(
      dirname(cliPath),
      "node_modules",
      "@openai",
      "codex",
      "bin",
      "codex.js",
    );
    if (existsSync(script)) {
      return { command: process.execPath, args: [script] };
    }
  }
  if (/\.(cmd|bat|ps1)$/i.test(cliPath)) {
    throw new Error("point the variable at the native executable, not a shell shim");
  }
  return { command: cliPath, args: [] };
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) {
    return;
  }
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

export interface AgentRun {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs an agent CLI once with `prompt` on stdin, killing its tree on timeout. */
export function runAgentCli(options: {
  readonly cliPath: string;
  readonly args: readonly string[];
  readonly prompt: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs: number;
}): Promise<AgentRun> {
  const launcher = resolveLauncher(options.cliPath);
  return new Promise((done, reject) => {
    const child = spawn(launcher.command, [...launcher.args, ...options.args], {
      cwd: options.cwd,
      env: options.env,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, options.timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (exitCode) => {
      clearTimeout(timer);
      done({ exitCode, timedOut, stdout, stderr });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.prompt);
  });
}
