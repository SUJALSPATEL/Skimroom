import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  buildClaudeSessionArgs,
  parseWrapArguments,
  resolveWrapStorageDirectory,
  resolveInstalledCliEntrypoint,
  runWrapClaude,
  runWrapCommand,
  type SignalHub,
} from "../src/agents/wrap.js";
import {
  buildSessionMcpConfig,
  buildSkimroomMcpServerEntry,
  createSessionTempFiles,
} from "../src/agents/session.js";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

import { createSandbox, type Sandbox } from "./helpers/claude-mock.js";
import { proxyRequest, startMockUpstream, type MockUpstream } from "./helpers/proxy.js";

const sandboxes: Sandbox[] = [];
const upstreams: MockUpstream[] = [];
const cleanups: (() => void)[] = [];

function makeSandbox(): Sandbox {
  const sandbox = createSandbox();
  sandboxes.push(sandbox);
  return sandbox;
}

function repetitiveLog(lines: number): string {
  return Array.from(
    { length: lines },
    (_, index) =>
      `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}Z worker polled queue-depth=0 inflight=0 retries=0`,
  ).join("\n");
}

function logRequest(log: string): string {
  return JSON.stringify({
    model: "claude-sonnet-5",
    max_tokens: 512,
    messages: [
      { role: "user", content: [{ type: "text", text: "run the task" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_wrap", name: "run", input: { cmd: "x" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_wrap", content: log }],
      },
    ],
  });
}

function capture(): {
  io: {
    write: (message: string) => void;
    writeError: (message: string) => void;
    isTTY: boolean;
  };
  stdout: string[];
  stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      write: (message) => stdout.push(message),
      writeError: (message) => stderr.push(message),
      isTTY: true,
    },
    stdout,
    stderr,
  };
}

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "skimroom-wrap-tmp-"));
  cleanups.push(() => {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });
  return root;
}

function makeCliEntry(sandbox: Sandbox): string {
  const entry = join(sandbox.root, "fake-cli-entry.js");
  writeFileSync(entry, "// skimroom cli entrypoint stub\n", "utf8");
  return entry;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveWait) => setTimeout(resolveWait, ms));
}

function fakeSignalHub(): {
  hub: SignalHub;
  emit: (signal: NodeJS.Signals) => void;
  listenerCount: () => number;
} {
  let handler: ((signal: NodeJS.Signals) => void) | undefined;
  return {
    hub: {
      listen: (next) => {
        handler = next;
        return () => {
          if (handler === next) {
            handler = undefined;
          }
        };
      },
    },
    emit: (signal) => {
      handler?.(signal);
    },
    listenerCount: () => (handler === undefined ? 0 : 1),
  };
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  for (const upstream of upstreams.splice(0)) {
    await upstream.close();
  }
  for (const sandbox of sandboxes.splice(0)) {
    sandbox.cleanup();
  }
});

describe("wrap argument parsing", () => {
  it("forwards Claude arguments after -- verbatim without interpreting them", () => {
    const parsed = parseWrapArguments([
      "--optimize-tool-results",
      "--storage-dir",
      "./.skimroom",
      "--",
      "--continue",
      "--model",
      "sonnet",
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.options.optimizeToolResults).toBe(true);
    expect(parsed.options.storageDir).toBe("./.skimroom");
    expect(parsed.options.claudeArgs).toEqual(["--continue", "--model", "sonnet"]);
  });

  it("does not treat --optimize-tool-results after -- as a Skimroom option", () => {
    const parsed = parseWrapArguments([
      "--",
      "--optimize-tool-results",
      "--resume",
      "abc",
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.options.optimizeToolResults).toBe(false);
    expect(parsed.options.claudeArgs).toEqual([
      "--optimize-tool-results",
      "--resume",
      "abc",
    ]);
  });

  it("rejects optimization options without opt-in and unknown pre-separator options", () => {
    const missingOptIn = parseWrapArguments(["--storage-dir", "./x"]);
    expect(missingOptIn.ok).toBe(false);
    if (!missingOptIn.ok) {
      expect(missingOptIn.error).toContain("require --optimize-tool-results");
    }
    const unknown = parseWrapArguments(["--bogus"]);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.error).toContain("Pass Claude Code arguments after `--`");
    }
  });

  it("validates strategy names, thresholds, and port values", () => {
    expect(
      parseWrapArguments(["--optimize-tool-results", "--tool-result-strategies", "zip"])
        .ok,
    ).toBe(false);
    expect(parseWrapArguments(["--port", "70000"]).ok).toBe(false);
    expect(parseWrapArguments(["--port", "0"]).ok).toBe(true);
    expect(
      parseWrapArguments([
        "--optimize-tool-results",
        "--tool-result-min-savings-ratio",
        "1",
      ]).ok,
    ).toBe(false);
  });

  it("resolves relative --storage-dir against cwd and requires absolute env fallback", () => {
    expect(
      resolveWrapStorageDirectory(
        { storageDir: "./.skimroom", optimizeToolResults: true },
        {},
        "/work/project",
      ),
    ).toEqual({ directory: resolvePath("/work/project", ".skimroom") });
    expect(
      resolveWrapStorageDirectory(
        { optimizeToolResults: true },
        { SKIMROOM_STORAGE_DIR: "relative/dir" },
        "/work",
      ).error,
    ).toContain("must be an absolute path");
    expect(
      resolveWrapStorageDirectory(
        { optimizeToolResults: true },
        { SKIMROOM_STORAGE_DIR: "/abs/dir" },
        "/work",
      ),
    ).toEqual({ directory: "/abs/dir" });
    expect(
      resolveWrapStorageDirectory({ optimizeToolResults: false }, {}, "/work"),
    ).toEqual({});
  });
});

describe("session config composition", () => {
  it("writes a private settings file containing only routing and an MCP entry with the same storage dir", () => {
    const entry = buildSkimroomMcpServerEntry("C:\\work\\store", {
      cliEntrypoint: "C:\\skimroom\\dist\\cli.js",
      nodeExecutable: "C:\\node\\node.exe",
    });
    expect(entry.ok).toBe(true);
    if (!entry.ok) return;
    const created = createSessionTempFiles({
      proxyBaseUrl: "http://127.0.0.1:4567",
      mcpServer: entry.server,
      options: { tempRoot: tempRoot() },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    cleanups.push(created.files.cleanup);
    const settings = JSON.parse(
      readFileSync(created.files.settingsPath, "utf8"),
    ) as Record<string, unknown>;
    expect(settings).toEqual({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:4567" } });
    expect(created.files.mcpConfigPath).toBeDefined();
    const mcpText = buildSessionMcpConfig(entry.server);
    expect(mcpText).toContain("--storage-dir");
    expect(mcpText).toContain("C:\\\\work\\\\store");
    expect(mcpText).not.toContain("--strict-mcp-config");
  });

  it("refuses values containing template expansion sequences in MCP registration", () => {
    const entry = buildSkimroomMcpServerEntry("${EVIL}", {
      cliEntrypoint: "/usr/lib/skimroom/cli.js",
      nodeExecutable: "/usr/bin/node",
    });
    expect(entry.ok).toBe(false);
  });

  it("places Skimroom session flags before user arguments and keeps user MCP configs", () => {
    const args = buildClaudeSessionArgs({
      sessionSettingsPath: "/tmp/s/settings.json",
      sessionMcpConfigPath: "/tmp/s/mcp.json",
      userMcpConfigs: ["/work/user-mcp.json"],
      remainingArgs: ["--continue", "--model", "sonnet"],
    });
    expect(args).toEqual([
      "--settings",
      "/tmp/s/settings.json",
      "--mcp-config",
      "/tmp/s/mcp.json",
      "/work/user-mcp.json",
      "--continue",
      "--model",
      "sonnet",
    ]);
    expect(args).not.toContain("--strict-mcp-config");
  });
});

describe("skimroom wrap claude lifecycle", () => {
  it("routes an observe-only session through an ephemeral loopback proxy and cleans up", async () => {
    const sandbox = makeSandbox();
    const entry = makeCliEntry(sandbox);
    const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "test-token-not-real" });
    const { io, stdout, stderr } = capture();
    const code = await runWrapClaude(["--", "--continue", "--model", "sonnet"], io, {
      env,
      cwd: sandbox.root,
      tempRoot: tempRoot(),
      cliEntrypoint: entry,
    });
    expect(code).toBe(0);
    expect(stderr.join("")).toBe("");
    const output = stdout.join("");
    expect(output).toContain("✓ Environment validated");
    expect(output).toContain("✓ Claude Code detected (2.1.999 (Claude Code))");
    expect(output).toContain("✓ Authentication compatible");
    expect(output).toContain("✓ Local proxy started");
    expect(output).toContain("Mode: Observe-only (no transformations)");
    expect(output).toContain("Provider: Anthropic");
    expect(output).toContain("Starting Claude Code...");
    expect(output).toContain("Skimroom MCP not registered");
    expect(output).toContain("Anthropic base URL");
    expect(output).not.toContain("test-token-not-real");
    const proxyMatch = /Proxy: (http:\/\/127\.0\.0\.1:(\d+))/.exec(output);
    expect(proxyMatch).not.toBeNull();
    const log = sandbox.readLog();
    expect(log).toHaveLength(1);
    const invocation = log[0];
    expect(invocation?.baseUrl).toBe(proxyMatch?.[1]);
    expect(invocation?.hasAuthToken).toBe(true);
    const userArgs = (invocation?.argv ?? []).filter(
      (value, index, all) => all[index - 1] !== "--settings" && value !== "--settings",
    );
    expect(userArgs).toEqual(["--continue", "--model", "sonnet"]);
    expect(invocation?.argv).toContain("--settings");
    expect(invocation?.argv).not.toContain("--mcp-config");
    expect(invocation?.argv).not.toContain("--strict-mcp-config");
    // The temp settings file existed for the child and is removed afterwards.
    const settingsIndex = invocation?.argv.indexOf("--settings") ?? -1;
    const settingsPath = invocation?.argv[settingsIndex + 1];
    expect(settingsPath).toBeDefined();
    expect(existsSync(settingsPath ?? "")).toBe(false);
    // Parent environment is unchanged.
    expect(env["ANTHROPIC_BASE_URL"]).toBeUndefined();
  }, 60_000);

  it("propagates a non-zero child exit code", async () => {
    const sandbox = makeSandbox();
    makeCliEntry(sandbox);
    const env = sandbox.env({
      ANTHROPIC_AUTH_TOKEN: "test-token-not-real",
      MOCK_CLAUDE_EXIT: "7",
    });
    const { io } = capture();
    const code = await runWrapClaude([], io, {
      env,
      cwd: sandbox.root,
      tempRoot: tempRoot(),
      cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
    });
    expect(code).toBe(7);
  });

  it("keeps the proxy alive while the child runs and stops it after exit", async () => {
    const sandbox = makeSandbox();
    makeCliEntry(sandbox);
    const mockUpstream = await startMockUpstream();
    upstreams.push(mockUpstream);
    const env = sandbox.env({
      ANTHROPIC_AUTH_TOKEN: "test-token-not-real",
      MOCK_CLAUDE_DELAY_MS: "600",
    });
    const { io, stdout } = capture();
    const resultPromise = runWrapClaude(["--upstream-url", mockUpstream.url], io, {
      env,
      cwd: sandbox.root,
      tempRoot: tempRoot(),
      cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
    });
    // Wait for the proxy URL to be printed, then probe it while the child runs.
    let proxyUrl: string | undefined;
    for (let attempt = 0; attempt < 200 && proxyUrl === undefined; attempt += 1) {
      const match = /Proxy: (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout.join(""));
      if (match !== null) {
        proxyUrl = match[1];
        break;
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
    expect(proxyUrl).toBeDefined();
    const statusDuringRun = await proxyRequest(proxyUrl ?? "", {
      method: "GET",
      path: "/__skimroom/status",
    });
    expect(statusDuringRun.statusCode).toBe(200);
    expect(await resultPromise).toBe(0);
    await expect(
      proxyRequest(proxyUrl ?? "", { method: "GET", path: "/__skimroom/status" }),
    ).rejects.toThrow();
  });

  it("rejects subscription-only authentication before launching the proxy", async () => {
    const sandbox = makeSandbox();
    makeCliEntry(sandbox);
    const env = sandbox.env({
      MOCK_CLAUDE_AUTH: JSON.stringify({
        loggedIn: true,
        authMethod: "oauth_token",
        apiProvider: "firstParty",
      }),
    });
    const { io, stdout, stderr } = capture();
    const code = await runWrapClaude([], io, {
      env,
      cwd: sandbox.root,
      tempRoot: tempRoot(),
      cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
    });
    expect(code).toBe(1);
    expect(stdout.join("")).toBe("");
    const err = stderr.join("");
    expect(err).toContain("not compatible with gateway routing");
    expect(err).toContain("ANTHROPIC_API_KEY");
    expect(err).toContain("Claude Code was not launched");
    expect(sandbox.readLog()).toHaveLength(0);
  });

  it("refuses to override a conflicting custom endpoint unless --override-base-url is explicit", async () => {
    const sandbox = makeSandbox();
    makeCliEntry(sandbox);
    const env = sandbox.env({
      ANTHROPIC_AUTH_TOKEN: "test-token-not-real",
      ANTHROPIC_BASE_URL: "https://thirdparty.example/v1?secret=abc",
    });
    const blocked = capture();
    expect(
      await runWrapClaude([], blocked.io, {
        env,
        cwd: sandbox.root,
        tempRoot: tempRoot(),
        cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
      }),
    ).toBe(1);
    expect(blocked.stderr.join("")).toContain("https://thirdparty.example");
    expect(blocked.stderr.join("")).not.toContain("secret=abc");
    expect(blocked.stderr.join("")).toContain("--override-base-url");
    expect(sandbox.readLog()).toHaveLength(0);

    const allowed = capture();
    expect(
      await runWrapClaude(["--override-base-url"], allowed.io, {
        env,
        cwd: sandbox.root,
        tempRoot: tempRoot(),
        cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
      }),
    ).toBe(0);
    expect(allowed.stdout.join("")).toContain(
      "Override: ANTHROPIC_BASE_URL is already set",
    );
    expect(sandbox.readLog()[0]?.baseUrl).not.toContain("thirdparty.example");
  });

  it("refuses non-overridable cloud provider configuration", async () => {
    const sandbox = makeSandbox();
    makeCliEntry(sandbox);
    const env = sandbox.env({
      ANTHROPIC_AUTH_TOKEN: "test-token-not-real",
      CLAUDE_CODE_USE_BEDROCK: "1",
    });
    const { io, stderr } = capture();
    expect(
      await runWrapClaude(["--override-base-url"], io, {
        env,
        cwd: sandbox.root,
        tempRoot: tempRoot(),
        cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
      }),
    ).toBe(1);
    expect(stderr.join("")).toContain("CLAUDE_CODE_USE_BEDROCK");
    expect(sandbox.readLog()).toHaveLength(0);
  });

  it("blocks reversible optimization without durable storage", async () => {
    const sandbox = makeSandbox();
    makeCliEntry(sandbox);
    const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "test-token-not-real" });
    const { io, stderr } = capture();
    expect(
      await runWrapClaude(["--optimize-tool-results"], io, {
        env,
        cwd: sandbox.root,
        tempRoot: tempRoot(),
        cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
      }),
    ).toBe(1);
    expect(stderr.join("")).toContain(
      "reversible log compaction requires durable storage",
    );
    expect(stderr.join("")).toContain("--tool-result-strategies json-compaction");
    expect(sandbox.readLog()).toHaveLength(0);
  });

  it("runs opt-in tool-result optimization with shared durable storage and MCP registration", async () => {
    const sandbox = makeSandbox();
    const entry = makeCliEntry(sandbox);
    const mockUpstream = await startMockUpstream();
    upstreams.push(mockUpstream);
    const storeDir = join(sandbox.root, ".skimroom");
    const originalLog = repetitiveLog(700);
    const requestBodyPath = sandbox.writeRequestBody(logRequest(originalLog));
    const env = sandbox.env({
      ANTHROPIC_AUTH_TOKEN: "test-token-not-real",
      MOCK_CLAUDE_REQUEST_BODY: requestBodyPath,
    });
    const { io, stdout, stderr } = capture();
    const code = await runWrapClaude(
      [
        "--optimize-tool-results",
        "--storage-dir",
        storeDir,
        "--upstream-url",
        mockUpstream.url,
      ],
      io,
      {
        env,
        cwd: sandbox.root,
        tempRoot: tempRoot(),
        cliEntrypoint: entry,
      },
    );
    expect(code).toBe(0);
    expect(stderr.join("")).toBe("");
    const output = stdout.join("");
    expect(output).toContain("Mode: Tool-result optimization (live)");
    expect(output).toContain(`✓ Durable storage ready (${storeDir})`);
    expect(output).toContain("✓ Skimroom MCP configured for this session");
    expect(output).not.toContain("test-token-not-real");
    const log = sandbox.readLog();
    expect(log).toHaveLength(1);
    const argv = log[0]?.argv ?? [];
    expect(argv).toContain("--mcp-config");
    expect(argv).not.toContain("--strict-mcp-config");
    const settingsIndex = argv.indexOf("--settings");
    const settingsPath = argv[settingsIndex + 1] ?? "";
    const mcpIndex = argv.indexOf("--mcp-config");
    const mcpPath = argv[mcpIndex + 1] ?? "";
    // The temporary session directory is removed after termination, and the
    // settings path pointed at a per-session temp file (never the user's).
    expect(existsSync(settingsPath)).toBe(false);
    expect(existsSync(mcpPath)).toBe(false);
    expect(settingsPath).toContain("skimroom-session-");
    expect(mcpPath).toContain("skimroom-session-");
    // The child's request was transformed and forwarded through the proxy.
    const forwarded = JSON.parse(
      mockUpstream.requests[0]?.body.toString("utf8") ?? "{}",
    ) as { messages: { content: { content?: string }[] }[] };
    const delivered = forwarded.messages[2]?.content[0]?.content ?? "";
    expect(delivered).toContain("[Skimroom Context Notice]");
    expect(delivered).toMatch(/skimroom:\/\/v1\/[0-9a-f]{64}/);
    const response = JSON.parse(sandbox.readResponse()) as { status: number };
    expect(response.status).toBe(200);
    // Storage contains the retained original for the reference in the notice.
    expect(existsSync(join(storeDir, "index.json"))).toBe(true);
  }, 60_000);

  it("allows lossless json-compaction optimization without durable storage", async () => {
    const sandbox = makeSandbox();
    const entry = makeCliEntry(sandbox);
    const mockUpstream = await startMockUpstream();
    upstreams.push(mockUpstream);
    const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "test-token-not-real" });
    const { io, stdout } = capture();
    const code = await runWrapClaude(
      [
        "--optimize-tool-results",
        "--tool-result-strategies",
        "json-compaction",
        "--upstream-url",
        mockUpstream.url,
      ],
      io,
      {
        env,
        cwd: sandbox.root,
        tempRoot: tempRoot(),
        cliEntrypoint: entry,
      },
    );
    expect(code).toBe(0);
    const output = stdout.join("");
    expect(output).toContain("✓ Durable storage not requested");
    expect(output).toContain("Skimroom MCP not registered");
  });

  it("launches the Skimroom MCP server registered in the session config over STDIO with the same store", async () => {
    // The wrapper writes an MCP config pointing at the real CLI entrypoint;
    // verify the command shape and that those exact arguments speak MCP over
    // STDIO using the same durable store directory as the proxy.
    const sandbox = makeSandbox();
    const entry = makeCliEntry(sandbox);
    const storeDir = join(sandbox.root, ".skimroom");
    mkdirSync(storeDir, { recursive: true });
    const mcp = buildSkimroomMcpServerEntry(storeDir, {
      cliEntrypoint: entry,
      nodeExecutable: process.execPath,
    });
    expect(mcp.ok).toBe(true);
    if (!mcp.ok) return;
    expect(mcp.server.args).toEqual([entry, "mcp", "serve", "--storage-dir", storeDir]);
    const repositoryRoot = resolvePath(import.meta.dirname, "..");
    const tsxCli = join(repositoryRoot, "node_modules", "tsx", "dist", "cli.mjs");
    const cliEntry = join(repositoryRoot, "src", "cli.ts");
    const childEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(sandbox.env())) {
      childEnv[key] = value;
    }
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [tsxCli, cliEntry, "mcp", "serve", "--storage-dir", storeDir],
      cwd: repositoryRoot,
      env: childEnv,
      stderr: "pipe",
    });
    const client = new Client({ name: "skimroom-wrap-test", version: "1.0.0" });
    try {
      await client.connect(transport);
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toContain("retrieve_original");
    } finally {
      await client.close();
    }
  }, 60_000);

  it("isolates concurrent sessions with distinct ephemeral ports and temp files", async () => {
    const first = makeSandbox();
    const second = makeSandbox();
    const firstEntry = makeCliEntry(first);
    const secondEntry = makeCliEntry(second);
    const firstEnv = first.env({
      ANTHROPIC_AUTH_TOKEN: "test-token-not-real",
      MOCK_CLAUDE_DELAY_MS: "300",
    });
    const secondEnv = second.env({
      ANTHROPIC_AUTH_TOKEN: "test-token-not-real",
      MOCK_CLAUDE_DELAY_MS: "300",
    });
    const a = capture();
    const b = capture();
    const [codeA, codeB] = await Promise.all([
      runWrapClaude([], a.io, {
        env: firstEnv,
        cwd: first.root,
        tempRoot: tempRoot(),
        cliEntrypoint: firstEntry,
      }),
      runWrapClaude([], b.io, {
        env: secondEnv,
        cwd: second.root,
        tempRoot: tempRoot(),
        cliEntrypoint: secondEntry,
      }),
    ]);
    expect(codeA).toBe(0);
    expect(codeB).toBe(0);
    const urlA = /Proxy: (http:\/\/127\.0\.0\.1:(\d+))/.exec(a.stdout.join(""))?.[1];
    const urlB = /Proxy: (http:\/\/127\.0\.0\.1:(\d+))/.exec(b.stdout.join(""))?.[1];
    expect(urlA).toBeDefined();
    expect(urlB).toBeDefined();
    expect(urlA).not.toBe(urlB);
    const settingsA = (first.readLog()[0]?.argv ?? [])[
      (first.readLog()[0]?.argv ?? []).indexOf("--settings") + 1
    ];
    const settingsB = (second.readLog()[0]?.argv ?? [])[
      (second.readLog()[0]?.argv ?? []).indexOf("--settings") + 1
    ];
    expect(settingsA).toBeDefined();
    expect(settingsB).toBeDefined();
    expect(settingsA).not.toBe(settingsB);
    expect(existsSync(settingsA ?? "")).toBe(false);
    expect(existsSync(settingsB ?? "")).toBe(false);
  }, 60_000);

  it("fails before launch when the proxy cannot bind the selected port", async () => {
    const sandbox = makeSandbox();
    makeCliEntry(sandbox);
    const { createServer } = await import("node:net");
    const blocker = createServer();
    await new Promise<void>((resolveListen) => {
      blocker.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
        resolveListen();
      });
    });
    const address = blocker.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "test-token-not-real" });
    const { io, stderr } = capture();
    try {
      const code = await runWrapClaude(["--port", String(port)], io, {
        env,
        cwd: sandbox.root,
        tempRoot: tempRoot(),
        cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
      });
      expect(code).toBe(1);
      expect(stderr.join("")).toContain("failed to start the local proxy");
      expect(stderr.join("")).toContain("Claude Code was not launched");
      expect(sandbox.readLog()).toHaveLength(0);
    } finally {
      await new Promise<void>((resolveClose) => {
        blocker.close(() => {
          resolveClose();
        });
      });
    }
  });

  it("fails before launch when durable storage cannot be initialized", async () => {
    const sandbox = makeSandbox();
    makeCliEntry(sandbox);
    // A file where the directory should be makes initialization fail.
    const notADirectory = join(sandbox.root, "storage-file");
    writeFileSync(notADirectory, "x");
    const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "test-token-not-real" });
    const { io, stderr } = capture();
    const code = await runWrapClaude(
      ["--optimize-tool-results", "--storage-dir", notADirectory],
      io,
      {
        env,
        cwd: sandbox.root,
        tempRoot: tempRoot(),
        cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
      },
    );
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("could not be initialized");
    expect(stderr.join("")).toContain("Claude Code was not launched");
    expect(sandbox.readLog()).toHaveLength(0);
  });

  it("fails before launch when the Claude executable is missing", async () => {
    const sandbox = makeSandbox();
    const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "test-token-not-real" });
    // PATH without the mock bin directory.
    const emptyBin = join(sandbox.root, "empty-bin");
    mkdirSync(emptyBin, { recursive: true });
    env["PATH"] = emptyBin;
    const { io, stderr } = capture();
    const code = await runWrapClaude([], io, {
      env,
      cwd: sandbox.root,
      tempRoot: tempRoot(),
      cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
    });
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("was not found on PATH");
    expect(stderr.join("")).toContain("Claude Code was not launched");
  });

  it("composes the user's own --mcp-config and --settings safely", async () => {
    const sandbox = makeSandbox();
    makeCliEntry(sandbox);
    const userMcpPath = join(sandbox.root, "user-mcp.json");
    writeFileSync(
      userMcpPath,
      JSON.stringify({ mcpServers: { other: { command: "x" } } }),
    );
    const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "test-token-not-real" });
    const storeDir = join(sandbox.root, ".skimroom");
    const { io, stdout } = capture();
    const code = await runWrapClaude(
      [
        "--optimize-tool-results",
        "--storage-dir",
        storeDir,
        "--",
        "--settings",
        JSON.stringify({
          model: "sonnet",
          env: { ANTHROPIC_BASE_URL: "https://wrong.example" },
        }),
        "--mcp-config",
        userMcpPath,
        "--continue",
      ],
      io,
      {
        env,
        cwd: sandbox.root,
        tempRoot: tempRoot(),
        cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
      },
    );
    expect(code).toBe(0);
    const argv = sandbox.readLog()[0]?.argv ?? [];
    const settingsValues = argv.filter(
      (_value, index) => argv[index - 1] === "--settings",
    );
    expect(settingsValues).toHaveLength(1);
    // Session settings are a temporary file (removed after exit), not inline JSON.
    expect(settingsValues[0]).toContain("skimroom-session-");
    expect(existsSync(settingsValues[0] ?? "")).toBe(false);
    // The child's environment carries the session proxy URL, not the conflicting one.
    expect(sandbox.readLog()[0]?.baseUrl).not.toBe("https://wrong.example");
    const mcpValues: string[] = [];
    for (let index = 0; index < argv.length; index += 1) {
      if (argv[index] === "--mcp-config") {
        for (let cursor = index + 1; cursor < argv.length; cursor += 1) {
          const value = argv[cursor];
          if (value === undefined || value.startsWith("-")) {
            break;
          }
          mcpValues.push(value);
        }
      }
    }
    expect(mcpValues).toHaveLength(2);
    expect(mcpValues[1]).toBe(userMcpPath);
    expect(argv.slice(-1)).toEqual(["--continue"]);
    expect(argv).not.toContain("--strict-mcp-config");
    expect(stdout.join("")).not.toContain("wrong.example");
  }, 60_000);

  it("refuses ambiguous user --mcp-config values instead of dropping servers", async () => {
    const sandbox = makeSandbox();
    makeCliEntry(sandbox);
    const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "test-token-not-real" });
    const { io, stderr } = capture();
    const code = await runWrapClaude(["--", "--mcp-config", "not-a-path"], io, {
      env,
      cwd: sandbox.root,
      tempRoot: tempRoot(),
      cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
    });
    // Single non-flag value is accepted as the MCP source only if it looks
    // like one; "not-a-path" does not, so the wrapper stops with an error.
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("cannot compose it safely");
    expect(sandbox.readLog()).toHaveLength(0);
  });

  it("resolves the installed CLI entrypoint in both built and source layouts", () => {
    const entry = resolveInstalledCliEntrypoint();
    expect(entry).toBeDefined();
    expect(existsSync(entry ?? "")).toBe(true);
    expect(entry?.endsWith("cli.ts") || entry?.endsWith("cli.js")).toBe(true);
  });

  it("supports help and rejects unsupported wrap targets", async () => {
    const help = capture();
    expect(runWrapCommand(["--help"], help.io)).toBe(0);
    expect(help.stdout.join("")).toContain("skimroom wrap claude");
    const claudeHelp = capture();
    expect(runWrapCommand(["claude", "--help"], claudeHelp.io)).toBe(0);
    expect(claudeHelp.stdout.join("")).toContain("--override-base-url");
    const codexHelp = capture();
    expect(runWrapCommand(["codex", "--help"], codexHelp.io)).toBe(0);
    expect(codexHelp.stdout.join("")).toContain("--override-provider");
    const unsupported = capture();
    expect(runWrapCommand(["nonsense-agent"], unsupported.io)).toBe(1);
    expect(unsupported.stderr.join("")).toContain(
      'unsupported wrap target "nonsense-agent"',
    );
    const unknown = capture();
    expect(await runWrapCommand(["claude", "--nope"], unknown.io)).toBe(1);
  });
});

describe("wrap hardening regressions", () => {
  it("rejects option-like values for path, URL, host, and strategy options", () => {
    for (const args of [
      ["--host", "--port", "8787"],
      ["--upstream-url", "--optimize-tool-results"],
      ["--optimize-tool-results", "--storage-dir", "--port"],
      ["--optimize-tool-results", "--tool-result-strategies", "--port"],
    ]) {
      const parsed = parseWrapArguments(args);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error).toContain("option-like");
      }
    }
  });

  it("rejects an empty --mcp-config even when an earlier one was valid", async () => {
    const sandbox = makeSandbox();
    makeCliEntry(sandbox);
    const userMcpPath = join(sandbox.root, "user-mcp.json");
    writeFileSync(
      userMcpPath,
      JSON.stringify({ mcpServers: { other: { command: "x" } } }),
    );
    const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "test-token-not-real" });
    const { io, stderr } = capture();
    const code = await runWrapClaude(
      ["--", "--mcp-config", userMcpPath, "--mcp-config"],
      io,
      {
        env,
        cwd: sandbox.root,
        tempRoot: tempRoot(),
        cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
      },
    );
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("--mcp-config requires at least one value");
    expect(sandbox.readLog()).toHaveLength(0);
  });

  it("treats CLAUDE_CODE_OAUTH_TOKEN as an incompatible subscription credential", async () => {
    const sandbox = makeSandbox();
    makeCliEntry(sandbox);
    const env = sandbox.env({
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret-token-value-not-real",
    });
    const { io, stdout, stderr } = capture();
    const code = await runWrapClaude([], io, {
      env,
      cwd: sandbox.root,
      tempRoot: tempRoot(),
      cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
    });
    expect(code).toBe(1);
    expect(stdout.join("")).toBe("");
    const err = stderr.join("");
    expect(err).toContain("not compatible with gateway routing");
    expect(err).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(err).toContain("ANTHROPIC_API_KEY");
    expect(err).not.toContain("oauth-secret-token-value-not-real");
    expect(sandbox.readLog()).toHaveLength(0);
  });

  it("lets a higher-precedence gateway credential win over CLAUDE_CODE_OAUTH_TOKEN with a note", async () => {
    const sandbox = makeSandbox();
    makeCliEntry(sandbox);
    const env = sandbox.env({
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret-token-value-not-real",
      ANTHROPIC_API_KEY: "sk-ant-test-key-not-real",
    });
    const { io, stdout, stderr } = capture();
    const code = await runWrapClaude([], io, {
      env,
      cwd: sandbox.root,
      tempRoot: tempRoot(),
      cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
    });
    expect(code).toBe(0);
    const out = stdout.join("");
    expect(out).toContain("CLAUDE_CODE_OAUTH_TOKEN is also set");
    expect(out).not.toContain("oauth-secret-token-value-not-real");
    expect(out).not.toContain("sk-ant-test-key-not-real");
    expect(stderr.join("")).not.toContain("oauth-secret-token-value-not-real");
  });

  it("does not copy credential-bearing env keys from user --settings into the temp settings file", async () => {
    const sandbox = makeSandbox();
    makeCliEntry(sandbox);
    const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "test-token-not-real" });
    const { io, stdout, stderr } = capture();
    let capturedSettings: Record<string, unknown> | undefined;
    const code = await runWrapClaude(
      [
        "--",
        "--settings",
        JSON.stringify({
          model: "sonnet",
          env: {
            ANTHROPIC_API_KEY: "sk-ant-user-settings-secret",
            CLAUDE_CODE_OAUTH_TOKEN: "user-oauth-settings-secret",
            KEEP_ME: "visible-non-secret",
            ANTHROPIC_BASE_URL: "https://wrong.example",
          },
        }),
      ],
      io,
      {
        env,
        cwd: sandbox.root,
        tempRoot: tempRoot(),
        cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
        spawnChild: (command, args, options) => {
          let settingsPath: string | undefined;
          const settingsIndex = args.indexOf("--settings");
          if (settingsIndex !== -1) {
            settingsPath = args[settingsIndex + 1];
          } else {
            // On Windows the `.cmd` shim receives one quoted command line.
            const match = /--settings\s+"?([^"\s]+)"?/.exec(args.join(" "));
            settingsPath = match?.[1];
          }
          if (settingsPath !== undefined) {
            capturedSettings = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<
              string,
              unknown
            >;
          }
          return spawn(command, [...args], options);
        },
      },
    );
    expect(code).toBe(0);
    expect(capturedSettings?.["model"]).toBe("sonnet");
    const writtenEnv = capturedSettings?.["env"] as Record<string, unknown> | undefined;
    expect(writtenEnv?.["KEEP_ME"]).toBe("visible-non-secret");
    expect(writtenEnv?.["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(writtenEnv?.["CLAUDE_CODE_OAUTH_TOKEN"]).toBeUndefined();
    expect(writtenEnv?.["ANTHROPIC_BASE_URL"]).toBe(sandbox.readLog()[0]?.baseUrl);
    const out = stdout.join("");
    expect(out).toContain(
      "credential settings (ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN) from the user --settings were not copied",
    );
    expect(out).not.toContain("sk-ant-user-settings-secret");
    expect(out).not.toContain("user-oauth-settings-secret");
    expect(stderr.join("")).not.toContain("sk-ant-user-settings-secret");
    expect(JSON.stringify(capturedSettings)).not.toContain("sk-ant-user-settings-secret");
  });

  it("fails before launch in observe-only mode when the configured durable directory is unusable", async () => {
    const sandbox = makeSandbox();
    makeCliEntry(sandbox);
    const notADirectory = join(sandbox.root, "storage-file");
    writeFileSync(notADirectory, "x");
    const env = sandbox.env({
      ANTHROPIC_AUTH_TOKEN: "test-token-not-real",
      SKIMROOM_STORAGE_DIR: notADirectory,
    });
    const { io, stderr } = capture();
    const code = await runWrapClaude([], io, {
      env,
      cwd: sandbox.root,
      tempRoot: tempRoot(),
      cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
    });
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("could not be initialized");
    expect(stderr.join("")).toContain("Claude Code was not launched");
    expect(sandbox.readLog()).toHaveLength(0);
  });

  it("keeps the parent alive on SIGINT, waits for the child, and returns the child's actual status", async () => {
    const sandbox = makeSandbox();
    makeCliEntry(sandbox);
    const env = sandbox.env({
      ANTHROPIC_AUTH_TOKEN: "test-token-not-real",
      MOCK_CLAUDE_DELAY_MS: "1000",
    });
    const fake = fakeSignalHub();
    const root = tempRoot();
    const { io, stdout } = capture();
    let resolved = false;
    const resultPromise = runWrapClaude([], io, {
      env,
      cwd: sandbox.root,
      tempRoot: root,
      cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
      signalHub: fake.hub,
    }).then((code) => {
      resolved = true;
      return code;
    });
    for (let attempt = 0; attempt < 300 && fake.listenerCount() === 0; attempt += 1) {
      await sleep(10);
    }
    expect(fake.listenerCount()).toBe(1);
    expect(readdirSync(root).length).toBeGreaterThan(0);
    fake.emit("SIGINT");
    await sleep(100);
    expect(resolved).toBe(false);
    expect(await resultPromise).toBe(0);
    expect(fake.listenerCount()).toBe(0);
    expect(readdirSync(root)).toHaveLength(0);
    expect(stdout.join("")).toContain("Claude Code exited");
  }, 30_000);

  it("forwards SIGTERM to the running child and still cleans up before returning", async () => {
    const sandbox = makeSandbox();
    makeCliEntry(sandbox);
    const env = sandbox.env({
      ANTHROPIC_AUTH_TOKEN: "test-token-not-real",
      MOCK_CLAUDE_DELAY_MS: "2000",
    });
    const fake = fakeSignalHub();
    const root = tempRoot();
    const { io } = capture();
    const startedAt = Date.now();
    const resultPromise = runWrapClaude([], io, {
      env,
      cwd: sandbox.root,
      tempRoot: root,
      cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
      signalHub: fake.hub,
      signalGraceMs: 500,
    });
    for (let attempt = 0; attempt < 300 && fake.listenerCount() === 0; attempt += 1) {
      await sleep(10);
    }
    expect(fake.listenerCount()).toBe(1);
    fake.emit("SIGTERM");
    fake.emit("SIGTERM");
    const code = await resultPromise;
    const elapsed = Date.now() - startedAt;
    if (process.platform === "win32") {
      // Windows has no POSIX signals: terminating the shim yields a non-zero
      // exit rather than a signal status.
      expect(code).not.toBe(0);
    } else {
      expect(code).toBe(143);
    }
    expect(elapsed).toBeLessThan(2000);
    expect(fake.listenerCount()).toBe(0);
    expect(readdirSync(root)).toHaveLength(0);
  }, 30_000);

  it("installs and removes default process signal listeners while supervising the child", async () => {
    const sandbox = makeSandbox();
    makeCliEntry(sandbox);
    const env = sandbox.env({
      ANTHROPIC_AUTH_TOKEN: "test-token-not-real",
      MOCK_CLAUDE_DELAY_MS: "600",
    });
    const root = tempRoot();
    const { io } = capture();
    const sigintBefore = process.listenerCount("SIGINT");
    const sigtermBefore = process.listenerCount("SIGTERM");
    const resultPromise = runWrapClaude([], io, {
      env,
      cwd: sandbox.root,
      tempRoot: root,
      cliEntrypoint: join(sandbox.root, "fake-cli-entry.js"),
    });
    let sawListeners = false;
    for (let attempt = 0; attempt < 300; attempt += 1) {
      if (
        process.listenerCount("SIGINT") > sigintBefore &&
        process.listenerCount("SIGTERM") > sigtermBefore
      ) {
        sawListeners = true;
        break;
      }
      await sleep(10);
    }
    expect(await resultPromise).toBe(0);
    expect(sawListeners).toBe(true);
    expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
    expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
  }, 30_000);
});
