/**
 * Platform-specific wrapper integration tests.
 *
 * Unlike the injected-runtime unit tests, these tests launch the real CLI in
 * a child process with its real stdio streams, real PATH discovery, real host
 * process spawning, and real OS signals. Platform-guarded suites run only on
 * the operating system they exercise, so POSIX signal and executable-bit
 * behavior is verified on actual Linux/macOS runners in CI rather than being
 * simulated on Windows.
 */
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { createSandbox, type Sandbox } from "./helpers/claude-mock.js";
import { createCodexSandbox, type CodexSandbox } from "./helpers/codex-mock.js";
import { PROXY_STATUS_PATH } from "../src/proxy/local-proxy.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tsxLoaderUrl = pathToFileURL(
  join(repoRoot, "node_modules", "tsx", "dist", "loader.mjs"),
).href;
const cliSourcePath = join(repoRoot, "src", "cli.ts");

const DUMMY_OPENAI_KEY = "sk-test-dummy-not-real";
const DUMMY_ANTHROPIC_TOKEN = "test-token-not-real";

interface SubprocessResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

const activeChildren: ChildProcess[] = [];
const codexSandboxes: CodexSandbox[] = [];
const claudeSandboxes: Sandbox[] = [];
const scratchDirectories: string[] = [];

afterEach(() => {
  for (const child of activeChildren.splice(0)) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  }
  for (const sandbox of codexSandboxes.splice(0)) {
    sandbox.cleanup();
  }
  for (const sandbox of claudeSandboxes.splice(0)) {
    sandbox.cleanup();
  }
  for (const directory of scratchDirectories.splice(0)) {
    try {
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Best effort cleanup.
    }
  }
});

function makeCodexSandbox(): CodexSandbox {
  const sandbox = createCodexSandbox();
  codexSandboxes.push(sandbox);
  return sandbox;
}

function makeClaudeSandbox(): Sandbox {
  const sandbox = createSandbox();
  claudeSandboxes.push(sandbox);
  return sandbox;
}

function makeScratchDirectory(parent: string, name: string): string {
  const directory = join(parent, name);
  mkdirSync(directory, { recursive: true });
  scratchDirectories.push(directory);
  return directory;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function collectResult(child: ChildProcess): Promise<SubprocessResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", rejectPromise);
    child.once("close", (code, signal) => {
      resolvePromise({ code, signal, stdout, stderr });
    });
  });
}

interface WrappedCliOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly stdin?: string;
}

function startWrappedCli(
  target: "claude" | "codex",
  args: readonly string[],
  options: WrappedCliOptions,
): { readonly child: ChildProcess; readonly result: Promise<SubprocessResult> } {
  const child = spawn(
    process.execPath,
    ["--import", tsxLoaderUrl, cliSourcePath, "wrap", target, ...args],
    {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  activeChildren.push(child);
  const result = collectResult(child);
  child.stdin.end(options.stdin ?? "");
  return { child, result };
}

async function runWrappedCli(
  target: "claude" | "codex",
  args: readonly string[],
  options: WrappedCliOptions,
): Promise<SubprocessResult> {
  return startWrappedCli(target, args, options).result;
}

async function waitForFile(path: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      return;
    }
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${path}`);
}

async function isProxyReachable(baseUrl: string): Promise<boolean> {
  try {
    await fetch(`${baseUrl}${PROXY_STATUS_PATH}`, { signal: AbortSignal.timeout(1000) });
    return true;
  } catch {
    return false;
  }
}

function replaceTempRoot(
  environment: Record<string, string | undefined>,
  directory: string,
): Record<string, string | undefined> {
  for (const key of Object.keys(environment)) {
    const upper = key.toUpperCase();
    if (upper === "TMPDIR" || upper === "TEMP" || upper === "TMP") {
      Reflect.deleteProperty(environment, key);
    }
  }
  environment["TMPDIR"] = directory;
  environment["TEMP"] = directory;
  environment["TMP"] = directory;
  return environment;
}

/**
 * Replaces the sandbox mock's launcher with a custom Node script while keeping
 * the same platform-specific launcher shape (`.cmd` shim on Windows, an
 * executable POSIX script elsewhere).
 */
function installCustomCodexScript(sandbox: CodexSandbox, source: string): void {
  const scriptPath = join(sandbox.binDir, "custom-codex.mjs");
  writeFileSync(scriptPath, source, "utf8");
  if (process.platform === "win32") {
    writeFileSync(
      sandbox.executablePath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      "utf8",
    );
  } else {
    writeFileSync(
      sandbox.executablePath,
      `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
      "utf8",
    );
    chmodSync(sandbox.executablePath, 0o755);
  }
}

const PROBE_HANDLERS = `
const args = process.argv.slice(2);
if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
  process.stdout.write("codex-cli 0.172.0\\n");
  process.exit(0);
}
if (args[0] === "login" && args[1] === "status") {
  process.stdout.write("Not logged in\\n");
  process.exit(1);
}
`;

describe("wrap platform integration", () => {
  it("spawns from a path with spaces and forwards quoted arguments unchanged", async () => {
    const sandbox = makeCodexSandbox();
    const spacedRoot = makeScratchDirectory(sandbox.root, "dir with spaces");
    const spacedBin = join(spacedRoot, "bin dir");
    mkdirSync(spacedBin, { recursive: true });
    const spacedExecutable = join(spacedBin, basename(sandbox.executablePath));
    copyFileSync(sandbox.executablePath, spacedExecutable);
    if (process.platform !== "win32") {
      chmodSync(spacedExecutable, 0o755);
    }
    const storeDir = join(spacedRoot, "store dir");
    const tempRoot = makeScratchDirectory(spacedRoot, "temp root");

    const forwarded = [
      "--model",
      "gpt 5",
      'say "hi"',
      "a&b|c",
      "",
      "--sandbox",
      "workspace-write",
    ];
    const environment = replaceTempRoot(
      sandbox.env({
        OPENAI_API_KEY: DUMMY_OPENAI_KEY,
        MOCK_CODEX_STDERR: "mock-stderr-line\n",
      }),
      tempRoot,
    );
    environment["PATH"] = spacedBin;

    const result = await runWrappedCli(
      "codex",
      ["--storage-dir", storeDir, "--", ...forwarded],
      { env: environment, cwd: spacedRoot },
    );

    expect(result.code).toBe(0);
    expect(result.stderr).toContain("mock-stderr-line");
    expect(result.stdout).toContain("Skimroom MCP configured for this session");
    expect(result.stdout).toContain("Codex exited; Skimroom Local Proxy stopped.");

    const log = sandbox.readLog();
    expect(log).toHaveLength(1);
    const record = log[0];
    expect(record).toBeDefined();
    if (record === undefined) {
      return;
    }
    expect(realpathSync(record.cwd)).toBe(realpathSync(spacedRoot));
    expect(record.codexHome).toBe(sandbox.codexHome);
    expect(readdirSync(sandbox.codexHome)).toHaveLength(0);
    // Two provider overrides and one MCP override precede the forwarded args.
    expect(record.argv.slice(6)).toEqual(forwarded);

    const proxyMatch = /Proxy: (http:\/\/127\.0\.0\.1:\d+)/.exec(result.stdout);
    expect(proxyMatch).not.toBeNull();
    const proxyUrl = proxyMatch?.[1];
    expect(proxyUrl).toBeDefined();
    if (proxyUrl === undefined) {
      return;
    }
    const providerArg = record.argv.find((arg) =>
      arg.startsWith("model_providers.skimroom="),
    );
    expect(providerArg).toBeDefined();
    expect(providerArg).toContain(`base_url = "${proxyUrl}/v1"`);
    expect(providerArg).toContain('wire_api = "responses"');
    expect(providerArg).toContain("supports_websockets = false");
    const mcpArg = record.argv.find((arg) => arg.startsWith("mcp_servers.skimroom="));
    expect(mcpArg).toContain(JSON.stringify(storeDir));
    expect(existsSync(storeDir)).toBe(true);
    // Codex is configured purely through `-c` overrides: no temp files remain.
    expect(
      readdirSync(tempRoot).filter((name) => name.startsWith("skimroom")),
    ).toHaveLength(0);
    // The proxy must be stopped once the wrapped child exits.
    expect(await isProxyReachable(proxyUrl)).toBe(false);
  }, 30_000);

  it("passes inherited stdin, stdout, and stderr through the real CLI to the agent", async () => {
    const sandbox = makeCodexSandbox();
    installCustomCodexScript(
      sandbox,
      `import { readFileSync } from "node:fs";
${PROBE_HANDLERS}
const input = readFileSync(0, "utf8");
process.stdout.write("AGENT-STDOUT:" + input);
process.stderr.write("AGENT-STDERR:" + input);
process.exit(0);
`,
    );
    const environment = sandbox.env({ OPENAI_API_KEY: DUMMY_OPENAI_KEY });
    const result = await runWrappedCli("codex", [], {
      env: environment,
      cwd: sandbox.root,
      stdin: "hello-from-stdin\n",
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("AGENT-STDOUT:hello-from-stdin");
    expect(result.stderr).toContain("AGENT-STDERR:hello-from-stdin");
  }, 30_000);

  it("cleans up Claude Code session temp configuration after a real CLI run", async () => {
    const sandbox = makeClaudeSandbox();
    const sessionTempRoot = makeScratchDirectory(sandbox.root, "session temp root");
    const environment = replaceTempRoot(
      sandbox.env({ ANTHROPIC_AUTH_TOKEN: DUMMY_ANTHROPIC_TOKEN }),
      sessionTempRoot,
    );
    const result = await runWrappedCli("claude", [], {
      env: environment,
      cwd: sandbox.root,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Claude Code exited; Skimroom Local Proxy stopped.");

    const log = sandbox.readLog();
    expect(log).toHaveLength(1);
    const argv = log[0]?.argv ?? [];
    const settingsIndex = argv.indexOf("--settings");
    expect(settingsIndex).toBeGreaterThan(-1);
    const settingsPath = argv[settingsIndex + 1];
    expect(settingsPath).toBeDefined();
    if (settingsPath === undefined) {
      return;
    }
    expect(resolve(dirname(settingsPath)).startsWith(resolve(sessionTempRoot))).toBe(
      true,
    );
    expect(existsSync(settingsPath)).toBe(false);
    expect(existsSync(dirname(settingsPath))).toBe(false);
    expect(
      readdirSync(sessionTempRoot).filter((name) => name.startsWith("skimroom")),
    ).toHaveLength(0);
    // The wrapper never writes into the user's agent configuration directory.
    expect(readdirSync(sandbox.configDir)).toHaveLength(0);
  }, 30_000);
});

const describePosix = process.platform === "win32" ? describe.skip : describe;

describePosix("wrap POSIX native discovery and signals", () => {
  it("ignores non-executable files on PATH and launches an executable native script", async () => {
    const sandbox = makeCodexSandbox();
    const nativeDir = makeScratchDirectory(sandbox.root, "native-bin");
    const nativeExecutable = join(nativeDir, "codex");
    writeFileSync(nativeExecutable, readFileSync(sandbox.executablePath, "utf8"), "utf8");
    chmodSync(nativeExecutable, 0o644);

    const environment = sandbox.env({ OPENAI_API_KEY: DUMMY_OPENAI_KEY });
    environment["PATH"] = nativeDir;

    const denied = await runWrappedCli("codex", ["--", "--continue"], {
      env: environment,
      cwd: sandbox.root,
    });
    expect(denied.code).toBe(1);
    expect(denied.stderr).toContain("not found on PATH");
    expect(sandbox.readLog()).toHaveLength(0);

    chmodSync(nativeExecutable, 0o755);
    const launched = await runWrappedCli("codex", ["--", "--continue"], {
      env: environment,
      cwd: sandbox.root,
    });
    expect(launched.code).toBe(0);
    const log = sandbox.readLog();
    expect(log).toHaveLength(1);
    expect(log[0]?.argv.slice(4)).toEqual(["--continue"]);
  }, 30_000);

  it("forwards a real SIGTERM to the child and returns the child's exit status", async () => {
    const sandbox = makeCodexSandbox();
    const readyPath = join(sandbox.root, "agent-ready");
    const markerPath = join(sandbox.root, "agent-signal");
    installCustomCodexScript(
      sandbox,
      `import { writeFileSync } from "node:fs";
${PROBE_HANDLERS}
process.on("SIGTERM", () => {
  writeFileSync(${JSON.stringify(markerPath)}, "SIGTERM");
  process.exit(7);
});
writeFileSync(${JSON.stringify(readyPath)}, String(process.pid));
setInterval(() => {}, 1000);
`,
    );
    const environment = sandbox.env({ OPENAI_API_KEY: DUMMY_OPENAI_KEY });
    const started = startWrappedCli("codex", [], {
      env: environment,
      cwd: sandbox.root,
    });
    await waitForFile(readyPath);
    started.child.kill("SIGTERM");
    const result = await started.result;
    expect(readFileSync(markerPath, "utf8")).toBe("SIGTERM");
    expect(result.code).toBe(7);
    expect(result.signal).toBeNull();
    expect(result.stdout).toContain("Codex exited; Skimroom Local Proxy stopped.");
    const proxyMatch = /Proxy: (http:\/\/127\.0\.0\.1:\d+)/.exec(result.stdout);
    const proxyUrl = proxyMatch?.[1];
    expect(proxyUrl).toBeDefined();
    if (proxyUrl !== undefined) {
      expect(await isProxyReachable(proxyUrl)).toBe(false);
    }
  }, 30_000);

  it("keeps the parent alive on a real SIGINT and waits for the child to finish", async () => {
    const sandbox = makeCodexSandbox();
    const readyPath = join(sandbox.root, "agent-ready");
    const markerPath = join(sandbox.root, "agent-finished");
    installCustomCodexScript(
      sandbox,
      `import { writeFileSync } from "node:fs";
${PROBE_HANDLERS}
writeFileSync(${JSON.stringify(readyPath)}, "ready");
setTimeout(() => {
  writeFileSync(${JSON.stringify(markerPath)}, "finished");
  process.exit(0);
}, 600);
`,
    );
    const environment = sandbox.env({ OPENAI_API_KEY: DUMMY_OPENAI_KEY });
    const started = startWrappedCli("codex", [], {
      env: environment,
      cwd: sandbox.root,
    });
    await waitForFile(readyPath);
    started.child.kill("SIGINT");
    const outcome = await Promise.race([
      started.result.then(() => "exited" as const),
      sleep(150).then(() => "alive" as const),
    ]);
    expect(outcome).toBe("alive");
    const result = await started.result;
    expect(result.code).toBe(0);
    expect(readFileSync(markerPath, "utf8")).toBe("finished");
    expect(result.stdout).toContain("Codex exited; Skimroom Local Proxy stopped.");
  }, 30_000);
});

const describeWindows = process.platform === "win32" ? describe : describe.skip;

describeWindows("wrap Windows command-shim behavior", () => {
  it("ignores .ps1 shims, spawns a .cmd shim, and preserves forwarded arguments", async () => {
    const sandbox = makeCodexSandbox();
    const shimDir = makeScratchDirectory(sandbox.root, "win shim dir");
    writeFileSync(join(shimDir, "codex.ps1"), "Write-Output 'not used'\r\n", "utf8");
    const environment = sandbox.env({ OPENAI_API_KEY: DUMMY_OPENAI_KEY });
    environment["PATH"] = shimDir;

    const missing = await runWrappedCli("codex", ["--", "--continue"], {
      env: environment,
      cwd: sandbox.root,
    });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("not found on PATH");
    expect(sandbox.readLog()).toHaveLength(0);

    copyFileSync(sandbox.executablePath, join(shimDir, "codex.cmd"));
    const forwarded = ["--model", "gpt 5", 'say "hi"', "a&b|c", ""];
    const launched = await runWrappedCli("codex", ["--", ...forwarded], {
      env: environment,
      cwd: sandbox.root,
    });
    expect(launched.code).toBe(0);
    const log = sandbox.readLog();
    expect(log).toHaveLength(1);
    expect(log[0]?.argv.slice(4)).toEqual(forwarded);
  }, 30_000);

  it("spawns a .bat shim as well as a .cmd shim", async () => {
    const sandbox = makeCodexSandbox();
    const shimDir = makeScratchDirectory(sandbox.root, "win bat dir");
    copyFileSync(sandbox.executablePath, join(shimDir, "codex.bat"));
    const environment = sandbox.env({ OPENAI_API_KEY: DUMMY_OPENAI_KEY });
    environment["PATH"] = shimDir;
    const result = await runWrappedCli("codex", ["--", "--sandbox", "workspace-write"], {
      env: environment,
      cwd: sandbox.root,
    });
    expect(result.code).toBe(0);
    expect(sandbox.readLog()).toHaveLength(1);
  }, 30_000);

  it("refuses forwarded arguments that cmd.exe cannot quote safely", async () => {
    const sandbox = makeCodexSandbox();
    const environment = sandbox.env({ OPENAI_API_KEY: DUMMY_OPENAI_KEY });
    const result = await runWrappedCli("codex", ["--", "--model", "%PATH%"], {
      env: environment,
      cwd: sandbox.root,
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("cannot be passed through it safely");
    expect(sandbox.readLog()).toHaveLength(0);
  }, 30_000);
});
