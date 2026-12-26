import {
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it } from "vitest";

import { runWrapCodex, type WrapRuntime } from "../src/agents/wrap.js";
import { dashboardEventsPath, readDashboardEvents } from "../src/dashboard/events.js";
import { startMockUpstream, type MockUpstream } from "./helpers/proxy.js";

/**
 * End-to-end compatibility tests that run the official Codex CLI behind
 * `skimroom wrap codex` against a local mock OpenAI Responses endpoint.
 *
 * These tests are opt-in and skipped unless `SKIMROOM_CODEX_REAL_CLI` points
 * at an installed Codex CLI executable (for example the npm `codex` shim or
 * the native binary). They use an isolated temporary `CODEX_HOME`, a
 * temporary working directory bounded by a `.git` marker, and a dummy API key,
 * so the developer's real Codex configuration and credentials are never read
 * or modified, and no external API credits are consumed. The mock-wrapper
 * tests in `codex-wrapper.test.ts` cover orchestration with a fake executable;
 * these tests distinguish actual Codex CLI compatibility from those mocks.
 */

const configuredRealCli = process.env["SKIMROOM_CODEX_REAL_CLI"]?.trim();
const realCodexPath =
  configuredRealCli !== undefined &&
  configuredRealCli.length > 0 &&
  existsSync(configuredRealCli)
    ? configuredRealCli
    : undefined;

const DUMMY_API_KEY = "sk-skimroom-real-cli-test-dummy-key";
const MOCK_RESPONSE_TEXT = "Hello from the Skimroom mock.";

/** Env vars stripped so tests never see real Codex or OpenAI configuration. */
const STRIPPED_ENV_PREFIXES = [
  "CODEX_",
  "OPENAI_",
  "SKIMROOM_",
  "ANTHROPIC_",
  "CLAUDE_CODE_",
  "MOCK_CODEX_",
  "AWS_",
];

interface RealCodexSandbox {
  readonly root: string;
  readonly workDir: string;
  readonly codexHome: string;
  readonly binDir: string;
  readonly env: Record<string, string>;
  cleanup(): Promise<void>;
}

function launcherContent(realPath: string): string {
  if (process.platform === "win32") {
    const escaped = realPath.replace(/"/g, '""');
    const invocation = /\.(cmd|bat)$/i.test(realPath)
      ? `call "${escaped}" %*`
      : `"${escaped}" %*`;
    return `@echo off\r\n${invocation}\r\n`;
  }
  const escaped = realPath.replace(/"/g, '\\"');
  return `#!/bin/sh\nexec "${escaped}" "$@"\n`;
}

function createRealCodexSandbox(realPath: string): RealCodexSandbox {
  const root = mkdtempSync(join(tmpdir(), "skimroom-codex-real-"));
  const binDir = join(root, "bin");
  const codexHome = join(root, "codex-home");
  const workDir = join(root, "work");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  // Bound project-config discovery (and Codex's own repository detection) at
  // the sandbox root so real ancestor `.codex` directories are never read.
  mkdirSync(join(root, ".git"), { recursive: true });

  const launcher = join(binDir, process.platform === "win32" ? "codex.cmd" : "codex");
  writeFileSync(launcher, launcherContent(realPath), "utf8");
  if (process.platform !== "win32") {
    chmodSync(launcher, 0o755);
  }

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") {
      continue;
    }
    if (STRIPPED_ENV_PREFIXES.some((prefix) => key.toUpperCase().startsWith(prefix))) {
      continue;
    }
    env[key] = value;
  }
  // Windows env names are case-insensitive; collapse PATH spellings so the
  // sandbox launcher is always the first `codex` Codex lookup sees.
  let basePath = "";
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "PATH") {
      basePath = env[key] ?? "";
      Reflect.deleteProperty(env, key);
    }
  }
  const pathEntries = [binDir, dirname(process.execPath)];
  if (basePath.length > 0) {
    pathEntries.push(basePath);
  }
  env["PATH"] = pathEntries.join(delimiter);
  env["CODEX_HOME"] = codexHome;
  // Codex also reads personal skills from the home directory.
  env["HOME"] = root;
  env["USERPROFILE"] = root;
  // Codex contacts several hosts on startup. Send anything that is not loopback
  // to a closed local port; clients that honor proxy settings cannot get out.
  for (const key of Object.keys(env)) {
    if (/^(https?|all|no)_proxy$/i.test(key)) {
      Reflect.deleteProperty(env, key);
    }
  }
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
    env[key] = "http://127.0.0.1:9";
  }
  env["NO_PROXY"] = "127.0.0.1,localhost";
  env["OPENAI_API_KEY"] = DUMMY_API_KEY;

  return {
    root,
    workDir,
    codexHome,
    binDir,
    env,
    cleanup: async () => {
      // Windows can hold files briefly after a killed process tree exits.
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
          rmSync(root, { recursive: true, force: true });
          return;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
      console.warn(`could not remove the temporary sandbox ${root}`);
    },
  };
}

interface SpawnCapture {
  readonly spawnChild: NonNullable<WrapRuntime["spawnChild"]>;
  readonly state: {
    command: string | undefined;
    stdout: string;
    stderr: string;
    closed: Promise<void>;
  };
}

/** Captures the child's streams while preserving the spawned command exactly. */
function capturingSpawn(): SpawnCapture {
  const state: SpawnCapture["state"] = {
    command: undefined,
    stdout: "",
    stderr: "",
    closed: Promise.resolve(),
  };
  const spawnChild = (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ): ChildProcess => {
    const child = spawn(command, [...args], {
      ...options,
      stdio: ["ignore", "pipe", "pipe"],
    });
    state.command = command;
    child.stdout.on("data", (chunk: Buffer) => {
      state.stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      state.stderr += chunk.toString("utf8");
    });
    state.closed = new Promise<void>((resolve) => {
      child.once("close", () => {
        resolve();
      });
    });
    return child;
  };
  return { spawnChild, state };
}

function captureIo(): {
  io: { write: (message: string) => void; writeError: (message: string) => void };
  stdout: string[];
  stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      write: (message) => {
        stdout.push(message);
      },
      writeError: (message) => {
        stderr.push(message);
      },
    },
    stdout,
    stderr,
  };
}

function sseEvent(name: string, payload: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function writeMockResponsesStream(res: ServerResponse): void {
  const now = Math.floor(Date.now() / 1000);
  const item = {
    id: "msg_mock_1",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: MOCK_RESPONSE_TEXT, annotations: [] }],
  };
  const events: readonly (readonly [string, unknown])[] = [
    [
      "response.created",
      {
        type: "response.created",
        response: {
          id: "resp_mock_1",
          object: "response",
          created_at: now,
          status: "in_progress",
          output: [],
        },
      },
    ],
    [
      "response.output_item.added",
      {
        type: "response.output_item.added",
        output_index: 0,
        item: {
          id: "msg_mock_1",
          type: "message",
          role: "assistant",
          status: "in_progress",
          content: [],
        },
      },
    ],
    [
      "response.content_part.added",
      {
        type: "response.content_part.added",
        item_id: "msg_mock_1",
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      },
    ],
    [
      "response.output_text.delta",
      {
        type: "response.output_text.delta",
        item_id: "msg_mock_1",
        output_index: 0,
        content_index: 0,
        delta: "Hello from the ",
      },
    ],
    [
      "response.output_text.delta",
      {
        type: "response.output_text.delta",
        item_id: "msg_mock_1",
        output_index: 0,
        content_index: 0,
        delta: "Skimroom mock.",
      },
    ],
    [
      "response.output_text.done",
      {
        type: "response.output_text.done",
        item_id: "msg_mock_1",
        output_index: 0,
        content_index: 0,
        text: MOCK_RESPONSE_TEXT,
      },
    ],
    [
      "response.content_part.done",
      {
        type: "response.content_part.done",
        item_id: "msg_mock_1",
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: MOCK_RESPONSE_TEXT, annotations: [] },
      },
    ],
    [
      "response.output_item.done",
      { type: "response.output_item.done", output_index: 0, item },
    ],
    [
      "response.completed",
      {
        type: "response.completed",
        response: {
          id: "resp_mock_1",
          object: "response",
          created_at: now,
          status: "completed",
          model: "gpt-5",
          output: [item],
          usage: { input_tokens: 3, output_tokens: 5, total_tokens: 8 },
        },
      },
    ],
  ];
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    "x-request-id": "req_mock_responses",
  });
  for (const [name, payload] of events) {
    res.write(sseEvent(name, payload));
  }
  res.end();
}

function isPortClosed(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const finish = (closed: boolean): void => {
      socket.destroy();
      resolve(closed);
    };
    socket.setTimeout(1000, () => {
      finish(true);
    });
    socket.once("connect", () => {
      finish(false);
    });
    socket.once("error", () => {
      finish(true);
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseProxyPort(stdout: readonly string[]): number | undefined {
  for (const line of stdout) {
    const match = /^Proxy: (http:\/\/127\.0\.0\.1:\d+)/m.exec(line);
    if (match?.[1] !== undefined) {
      const port = new URL(match[1]).port;
      if (port.length > 0) {
        return Number(port);
      }
    }
  }
  return undefined;
}

/**
 * Writes a scripted Responses API SSE turn: the model issues a genuine
 * `function_call` for a tool name real Codex does not itself recognize.
 * Real Codex's own tool router resolves this -- discovered by direct
 * inspection of a captured request/response pair -- by generating its own
 * `function_call_output` item on the next turn whose `output` states the
 * call was unsupported; nothing here fabricates that output. This exercises
 * the real wire-level function_call/function_call_output protocol the
 * OpenAI transformer targets, driven entirely by the real CLI's own request
 * and response handling through the real local proxy, not a hand-written
 * request body.
 */
function writeFunctionCallTurn(res: ServerResponse): void {
  const now = Math.floor(Date.now() / 1000);
  const item = {
    id: "fc_real_1",
    type: "function_call",
    call_id: "call_real_1",
    name: "skimroom_probe_tool",
    arguments: "{}",
    status: "completed",
  };
  const events: readonly (readonly [string, unknown])[] = [
    [
      "response.created",
      {
        type: "response.created",
        response: {
          id: "resp_real_1",
          object: "response",
          created_at: now,
          status: "in_progress",
          output: [],
        },
      },
    ],
    [
      "response.output_item.added",
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { ...item, arguments: "" },
      },
    ],
    [
      "response.function_call_arguments.delta",
      {
        type: "response.function_call_arguments.delta",
        item_id: "fc_real_1",
        output_index: 0,
        delta: "{}",
      },
    ],
    [
      "response.function_call_arguments.done",
      {
        type: "response.function_call_arguments.done",
        item_id: "fc_real_1",
        output_index: 0,
        arguments: "{}",
      },
    ],
    [
      "response.output_item.done",
      { type: "response.output_item.done", output_index: 0, item },
    ],
    [
      "response.completed",
      {
        type: "response.completed",
        response: {
          id: "resp_real_1",
          object: "response",
          created_at: now,
          status: "completed",
          model: "gpt-5",
          output: [item],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      },
    ],
  ];
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
  });
  for (const [name, payload] of events) {
    res.write(sseEvent(name, payload));
  }
  res.end();
}

function isFunctionCallOutputItem(
  value: unknown,
): value is { type: string; call_id?: string; output?: unknown } {
  return isRecord(value) && value["type"] === "function_call_output";
}

async function connectMcpClient(
  storageDirectory: string,
): Promise<{ readonly client: Client; readonly close: () => Promise<void> }> {
  const repositoryRootPath = join(dirname(dirname(fileURLToPath(import.meta.url))));
  const transport = new StdioClientTransport({
    command: process.execPath,
    // Run from source: `dist` may be stale and would hide a regression.
    args: [
      join(repositoryRootPath, "node_modules", "tsx", "dist", "cli.mjs"),
      join(repositoryRootPath, "src", "cli.ts"),
      "mcp",
      "serve",
      "--storage-dir",
      storageDirectory,
    ],
    cwd: repositoryRootPath,
    stderr: "pipe",
  });
  transport.stderr?.on("data", () => undefined);
  const client = new Client({
    name: "skimroom-real-cli-tool-cycle-test",
    version: "1.0.0",
  });
  await client.connect(transport);
  return { client, close: () => client.close() };
}

const sandboxes: RealCodexSandbox[] = [];
const upstreams: MockUpstream[] = [];
const mcpClients: { close(): Promise<void> }[] = [];

afterEach(async () => {
  for (const mcp of mcpClients.splice(0)) {
    await mcp.close();
  }
  for (const upstream of upstreams.splice(0)) {
    await upstream.close();
  }
  for (const sandbox of sandboxes.splice(0)) {
    await sandbox.cleanup();
  }
});

describe.skipIf(realCodexPath === undefined)(
  "real Codex CLI integration (SKIMROOM_CODEX_REAL_CLI)",
  () => {
    it("routes a real Codex `exec` request through the proxy to a mock Responses endpoint", async () => {
      const realPath = realCodexPath;
      expect(realPath).toBeDefined();
      if (realPath === undefined) {
        return;
      }
      const sandbox = createRealCodexSandbox(realPath);
      sandboxes.push(sandbox);
      const upstream = await startMockUpstream((request, response) => {
        if (request.method === "POST" && request.url === "/v1/responses") {
          writeMockResponsesStream(response);
          return;
        }
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "unexpected mock route" } }));
      });
      upstreams.push(upstream);

      const lastMessagePath = join(sandbox.workDir, "last-message.txt");
      const capture = capturingSpawn();
      const { io, stdout, stderr } = captureIo();
      const exitCode = await runWrapCodex(
        [
          "--upstream-url",
          upstream.url,
          "--",
          "exec",
          "--ephemeral",
          "--skip-git-repo-check",
          "--sandbox",
          "read-only",
          "--model",
          "gpt-5",
          "--output-last-message",
          lastMessagePath,
          "Reply with a short greeting.",
        ],
        io,
        {
          env: sandbox.env,
          cwd: sandbox.workDir,
          spawnChild: capture.spawnChild,
        },
      );
      await capture.state.closed;

      const diagnostics = `${stdout.join("")}\n--- child stderr ---\n${capture.state.stderr}`;
      expect(exitCode, diagnostics).toBe(0);
      const output = stdout.join("");
      expect(output).toContain("✓ Environment validated");
      expect(output).toContain("✓ Codex detected (codex-cli ");
      expect(output).toContain(
        "✓ Authentication compatible (OPENAI_API_KEY environment variable)",
      );
      expect(output).toContain("✓ Local proxy started");
      expect(output).toContain("Mode: Observe-only (no transformations)");
      expect(output).toContain("Provider: OpenAI");
      expect(output).toContain("Codex exited; Skimroom Local Proxy stopped.");
      expect(stderr.join("")).toBe("");
      expect(output).not.toContain(DUMMY_API_KEY);
      expect(capture.state.stderr).not.toContain(DUMMY_API_KEY);

      // The mock upstream received the Responses request the proxy forwarded.
      expect(upstream.requests.length).toBeGreaterThanOrEqual(1);
      for (const request of upstream.requests) {
        expect(request.method).toBe("POST");
        expect(request.url).toBe("/v1/responses");
      }
      const first = upstream.requests[0];
      expect(first).toBeDefined();
      if (first === undefined) {
        return;
      }
      expect(first.headers.authorization).toBe(`Bearer ${DUMMY_API_KEY}`);
      expect(first.headers["content-type"]).toContain("application/json");
      const parsedBody: unknown = JSON.parse(first.body.toString("utf8"));
      expect(isRecord(parsedBody)).toBe(true);
      if (!isRecord(parsedBody)) {
        return;
      }
      expect(parsedBody["model"]).toBe("gpt-5");
      expect(parsedBody["stream"]).toBe(true);
      expect(JSON.stringify(parsedBody["input"])).toContain(
        "Reply with a short greeting.",
      );

      // Real Codex parsed the streamed SSE response through the proxy.
      expect(readFileSync(lastMessagePath, "utf8").trim()).toBe(MOCK_RESPONSE_TEXT);

      // The session did not write or alter Codex configuration or credentials.
      const homeEntries = readdirSync(sandbox.codexHome);
      expect(homeEntries).not.toContain("config.toml");
      expect(homeEntries).not.toContain("auth.json");

      // The proxy was stopped before the wrapper returned.
      const proxyPort = parseProxyPort(stdout);
      expect(proxyPort).toBeDefined();
      if (proxyPort !== undefined) {
        expect(await isPortClosed(proxyPort)).toBe(true);
      }
    }, 90_000);

    it("registers the Skimroom MCP server via -c overrides that real Codex parses", async () => {
      const realPath = realCodexPath;
      expect(realPath).toBeDefined();
      if (realPath === undefined) {
        return;
      }
      const sandbox = createRealCodexSandbox(realPath);
      sandboxes.push(sandbox);
      const upstream = await startMockUpstream();
      upstreams.push(upstream);
      const cliEntrypoint = join(sandbox.root, "cli-entry-stub.js");
      writeFileSync(cliEntrypoint, "// skimroom CLI entrypoint placeholder\n", "utf8");
      const storageDirectory = join(sandbox.root, "storage dir");
      const capture = capturingSpawn();
      const { io, stdout } = captureIo();

      const exitCode = await runWrapCodex(
        [
          "--upstream-url",
          upstream.url,
          "--storage-dir",
          storageDirectory,
          "--",
          "mcp",
          "list",
          "--json",
        ],
        io,
        {
          env: sandbox.env,
          cwd: sandbox.workDir,
          cliEntrypoint,
          nodeExecutable: process.execPath,
          spawnChild: capture.spawnChild,
        },
      );
      await capture.state.closed;

      const diagnostics = `${stdout.join("")}\n--- child stderr ---\n${capture.state.stderr}`;
      expect(exitCode, diagnostics).toBe(0);
      expect(stdout.join("")).toContain(`✓ Durable storage ready (${storageDirectory})`);
      expect(stdout.join("")).toContain("✓ Skimroom MCP configured for this session");

      const listOutput: unknown = JSON.parse(capture.state.stdout);
      expect(Array.isArray(listOutput)).toBe(true);
      if (!Array.isArray(listOutput)) {
        return;
      }
      const servers = listOutput.filter(isRecord);
      const skimroom = servers.find((server) => server["name"] === "skimroom");
      expect(skimroom).toBeDefined();
      if (skimroom === undefined) {
        return;
      }
      const transport = skimroom["transport"];
      expect(isRecord(transport)).toBe(true);
      if (!isRecord(transport)) {
        return;
      }
      expect(transport["type"]).toBe("stdio");
      expect(transport["command"]).toBe(process.execPath);
      expect(transport["args"]).toEqual([
        cliEntrypoint,
        "mcp",
        "serve",
        "--storage-dir",
        storageDirectory,
      ]);
      expect(upstream.requests).toHaveLength(0);

      const homeEntries = readdirSync(sandbox.codexHome);
      expect(homeEntries).not.toContain("config.toml");
      expect(homeEntries).not.toContain("auth.json");
      const proxyPort = parseProxyPort(stdout);
      expect(proxyPort).toBeDefined();
      if (proxyPort !== undefined) {
        expect(await isPortClosed(proxyPort)).toBe(true);
      }
    }, 90_000);

    it("real Codex submits a genuine function_call_output through the proxy with --optimize-tool-results enabled", async () => {
      const realPath = realCodexPath;
      expect(realPath).toBeDefined();
      if (realPath === undefined) {
        return;
      }
      const sandbox = createRealCodexSandbox(realPath);
      sandboxes.push(sandbox);
      let turn = 0;
      const upstream = await startMockUpstream((request, response) => {
        if (request.method === "POST" && request.url === "/v1/responses") {
          turn += 1;
          if (turn === 1) {
            writeFunctionCallTurn(response);
            return;
          }
          writeMockResponsesStream(response);
          return;
        }
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "unexpected mock route" } }));
      });
      upstreams.push(upstream);

      const storageDirectory = join(sandbox.root, "storage");
      const cliEntrypoint = join(sandbox.root, "cli-entry-stub.js");
      writeFileSync(cliEntrypoint, "// skimroom CLI entrypoint placeholder\n", "utf8");
      const lastMessagePath = join(sandbox.workDir, "last-message.txt");
      const capture = capturingSpawn();
      const { io, stdout, stderr } = captureIo();
      const exitCode = await runWrapCodex(
        [
          "--upstream-url",
          upstream.url,
          "--storage-dir",
          storageDirectory,
          "--optimize-tool-results",
          "--",
          "exec",
          "--ephemeral",
          "--skip-git-repo-check",
          "--sandbox",
          "read-only",
          "--model",
          "gpt-5",
          "--output-last-message",
          lastMessagePath,
          "Reply with a short greeting.",
        ],
        io,
        {
          env: sandbox.env,
          cwd: sandbox.workDir,
          cliEntrypoint,
          nodeExecutable: process.execPath,
          spawnChild: capture.spawnChild,
        },
      );
      await capture.state.closed;

      const diagnostics = `${stdout.join("")}\n--- child stderr ---\n${capture.state.stderr}`;
      expect(exitCode, diagnostics).toBe(0);
      const output = stdout.join("");
      expect(output).toContain("Mode: Function-output optimization (live)");
      expect(output).toContain(`✓ Durable storage ready (${storageDirectory})`);
      expect(stderr.join("")).toBe("");
      expect(readFileSync(lastMessagePath, "utf8").trim()).toBe(MOCK_RESPONSE_TEXT);

      // Real Codex made two real requests through the real proxy: the
      // first carrying no function_call_output (nothing to submit yet),
      // the second carrying the function_call_output real Codex itself
      // produced for the function_call from the first turn -- never a
      // request body this test constructed by hand.
      expect(upstream.requests.length).toBeGreaterThanOrEqual(2);
      const second = upstream.requests[1];
      expect(second).toBeDefined();
      if (second === undefined) {
        return;
      }
      const secondBody: unknown = JSON.parse(second.body.toString("utf8"));
      expect(isRecord(secondBody)).toBe(true);
      if (!isRecord(secondBody)) {
        return;
      }
      const secondInput = secondBody["input"];
      expect(Array.isArray(secondInput)).toBe(true);
      if (!Array.isArray(secondInput)) {
        return;
      }
      const functionCallOutput = secondInput.find(isFunctionCallOutputItem);
      expect(functionCallOutput).toBeDefined();
      expect(functionCallOutput?.call_id).toBe("call_real_1");
      // Real Codex's own router produced this output for an unrecognized
      // function name. Its byte length and marker absence are checked
      // directly (without ever printing the content) rather than merely its
      // type, to confirm the optimization pipeline genuinely examined it and
      // correctly left it below the default 1024-byte eligibility threshold
      // unchanged, not merely that some string was present.
      const deliveredOutput = functionCallOutput?.output;
      expect(typeof deliveredOutput).toBe("string");
      if (typeof deliveredOutput === "string") {
        expect(Buffer.byteLength(deliveredOutput, "utf8")).toBeLessThan(1024);
        expect(deliveredOutput).not.toContain("[Skimroom Context Notice]");
      }

      const proxyPort = parseProxyPort(stdout);
      expect(proxyPort).toBeDefined();
      if (proxyPort !== undefined) {
        expect(await isPortClosed(proxyPort)).toBe(true);
      }

      // A separately spawned MCP server process can still connect against
      // the same durable directory the live session configured, proving
      // the storage/MCP wiring this run exercised is independently usable
      // for retrieval even though this particular function_call_output
      // was too small to be retained.
      const mcp = await connectMcpClient(storageDirectory);
      mcpClients.push(mcp);
      const tools = await mcp.client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toContain("retrieve_original");
    }, 90_000);
  },
);

/**
 * Opt-in real Codex Code-Mode `custom_tool_call_output` integration test
 * (ADR 0013).
 *
 *   Codex -> recording relay -> Skimroom proxy -> mock upstream
 *
 * The mock reads the `exec` declaration out of Codex's own first request and
 * answers with a call to exactly that tool. Codex runs the JavaScript in its
 * Code-Mode runtime, which calls one read-only MCP tool, and Codex itself
 * submits the resulting `custom_tool_call_output`. The relay records that
 * request before Skimroom sees it, so the transformation is compared against
 * the bytes Codex really sent.
 *
 * Code Mode is a property of the selected model in Codex's bundled catalog
 * (`tool_mode`), so the model matters: a model without it never declares
 * `exec`, and Codex then answers "unsupported custom tool call: exec".
 *
 * Skipped unless SKIMROOM_RUN_CODEX_CUSTOM_TOOL_OUTPUT_INTEGRATION=1. Once
 * enabled nothing is skipped: every failure names the stage that broke.
 * Diagnostics carry lengths and hashes, never request or tool content.
 */
const customToolOutputIntegrationEnabled =
  process.env["SKIMROOM_RUN_CODEX_CUSTOM_TOOL_OUTPUT_INTEGRATION"] === "1";

/** A model whose Codex 0.172.0 catalog entry has `tool_mode: code_mode_only`. */
const CODE_MODE_MODEL = "gpt-5.6-luna";
const PROBE_MCP_SERVER_ALIAS = "testprobe";
const PROBE_TOOL_NAME = "repeat_log";
const CODE_MODE_CALL_ID = "call_code_mode_1";
const CODE_MODE_SOURCE = `const result = await tools.mcp__${PROBE_MCP_SERVER_ALIAS}__${PROBE_TOOL_NAME}({});\ntext(result.content[0].text);`;
const CODEX_TIMEOUT_MS = 60_000;

type CodeModeStage =
  | "codex-version"
  | "codex-timeout"
  | "codex-launch"
  | "mock-upstream"
  | "tool-declaration-missing"
  | "mock-call-mismatch"
  | "codex-rejected-call"
  | "code-mode-execution"
  | "mcp-invocation"
  | "custom-output-missing"
  | "skimroom-proxy"
  | "transformer-skipped"
  | "transformer-incorrect"
  | "dashboard-metrics"
  | "durable-retrieval"
  | "final-response"
  | "non-loopback-traffic";

function failStage(stage: CodeModeStage, detail: string): never {
  throw new Error(`[${stage}] ${detail}`);
}

function describeText(text: string): string {
  const digest = createHash("sha256").update(text, "utf8").digest("hex");
  return `${String(Buffer.byteLength(text, "utf8"))} bytes, sha256=${digest}`;
}

/** The deterministic log the probe tool returns; the probe embeds this text. */
const PROBE_LOG = Array.from(
  { length: 80 },
  (_, index) =>
    `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}Z worker polled queue-depth=0 inflight=0 retries=0`,
).join("\n");

/**
 * A trusted MCP server with one deterministic tool. It appends each request
 * method to `probeLog`, which is independent evidence that it ran. The
 * tool truthfully declares itself read-only, so Codex needs no approval
 * override to call it.
 */
function writeProbeMcpServer(directory: string, probeLog: string): string {
  const path = join(directory, "probe-mcp-server.mjs");
  writeFileSync(
    path,
    `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const LOG = ${JSON.stringify(PROBE_LOG)};
const reply = (id, result) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  appendFileSync(${JSON.stringify(probeLog)}, msg.method + "\\n");
  if (msg.method === "initialize") {
    reply(msg.id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "skimroom-test-probe", version: "0.0.0" },
    });
  } else if (msg.method === "tools/list") {
    reply(msg.id, {
      tools: [
        {
          name: ${JSON.stringify(PROBE_TOOL_NAME)},
          description: "Returns a deterministic repetitive log for testing.",
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
  } else if (msg.method === "tools/call") {
    reply(msg.id, { content: [{ type: "text", text: LOG }] });
  }
});
`,
    "utf8",
  );
  return path;
}

interface DeclaredTool {
  readonly namespace: string;
  readonly name: string;
}

function parseInput(body: Buffer): Record<string, unknown>[] {
  const parsed: unknown = JSON.parse(body.toString("utf8"));
  const input = isRecord(parsed) ? parsed["input"] : undefined;
  return Array.isArray(input) ? (input as unknown[]).filter(isRecord) : [];
}

/** Finds the freeform `exec` tool inside Codex's `additional_tools` item. */
function findCodeModeDeclaration(body: Buffer): DeclaredTool | undefined {
  for (const item of parseInput(body)) {
    if (item["type"] !== "additional_tools" || !Array.isArray(item["tools"])) {
      continue;
    }
    for (const group of (item["tools"] as unknown[]).filter(isRecord)) {
      const namespace = group["name"];
      if (
        group["type"] !== "namespace" ||
        typeof namespace !== "string" ||
        !Array.isArray(group["tools"])
      ) {
        continue;
      }
      const exec = (group["tools"] as unknown[])
        .filter(isRecord)
        .find((tool) => tool["type"] === "custom" && tool["name"] === "exec");
      if (exec !== undefined) {
        return { namespace, name: "exec" };
      }
    }
  }
  return undefined;
}

/** Streams one model turn that calls the tool Codex declared. */
function writeCodeModeCallTurn(res: ServerResponse, tool: DeclaredTool): void {
  const item = {
    id: "ctc_code_mode_1",
    type: "custom_tool_call",
    call_id: CODE_MODE_CALL_ID,
    namespace: tool.namespace,
    name: tool.name,
    input: CODE_MODE_SOURCE,
    status: "completed",
  };
  const response = { id: "resp_code_mode_1", object: "response" };
  const events: readonly (readonly [string, Record<string, unknown>])[] = [
    ["response.created", { response: { ...response, status: "in_progress" } }],
    [
      "response.output_item.added",
      { output_index: 0, item: { ...item, input: "", status: "in_progress" } },
    ],
    [
      "response.custom_tool_call_input.delta",
      { item_id: item.id, output_index: 0, delta: CODE_MODE_SOURCE },
    ],
    [
      "response.custom_tool_call_input.done",
      { item_id: item.id, output_index: 0, input: CODE_MODE_SOURCE },
    ],
    ["response.output_item.done", { output_index: 0, item }],
    [
      "response.completed",
      {
        response: {
          ...response,
          status: "completed",
          output: [item],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      },
    ],
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const [type, payload] of events) {
    res.write(sseEvent(type, { type, ...payload }));
  }
  res.end();
}

/** Records each request byte-for-byte, then forwards it to `target()`. */
function startRecordingRelay(target: () => string): Promise<MockUpstream> {
  return startMockUpstream(async (req, res, body) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (
        typeof value === "string" &&
        !["host", "connection", "content-length", "transfer-encoding"].includes(name)
      ) {
        headers.set(name, value);
      }
    }
    const forwarded = await fetch(`${target()}${req.url ?? ""}`, {
      method: req.method ?? "GET",
      headers,
      ...(body.length > 0 ? { body: new Uint8Array(body) } : {}),
    });
    res.writeHead(forwarded.status, {
      "content-type": forwarded.headers.get("content-type") ?? "application/json",
    });
    res.end(Buffer.from(await forwarded.arrayBuffer()));
  });
}

/**
 * A loopback HTTP proxy that refuses everything and records what was asked
 * for. Codex is pointed at it through the standard proxy variables, so this
 * covers clients that honor them; it is not an OS-level firewall.
 */
async function startOutboundBlocker(): Promise<{
  readonly url: string;
  readonly attempts: string[];
  close(): Promise<void>;
}> {
  const attempts: string[] = [];
  const server = createServer((req, res) => {
    attempts.push(req.url ?? "");
    res.writeHead(403).end();
  });
  server.on("connect", (req, socket) => {
    attempts.push(req.url ?? "");
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    attempts,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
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
    // The child leads its own process group (see `detached` below).
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

describe.skipIf(!customToolOutputIntegrationEnabled)(
  "real Codex Code-Mode custom_tool_call_output integration (opt-in)",
  () => {
    it("optimizes and restores a real MCP result produced by Codex Code Mode", async () => {
      const realPath = realCodexPath;
      if (realPath === undefined) {
        failStage("codex-version", "SKIMROOM_CODEX_REAL_CLI is not an existing file");
      }
      const sandbox = createRealCodexSandbox(realPath);
      sandboxes.push(sandbox);
      const version = spawnSync("codex --version", {
        shell: true,
        env: sandbox.env,
        encoding: "utf8",
        timeout: 20_000,
      }).stdout.trim();
      if (!/^codex-cli \d+\.\d+\.\d+/.test(version)) {
        failStage("codex-version", "could not read the real Codex version");
      }

      const probeLog = join(sandbox.root, "probe-requests.log");
      const probePath = writeProbeMcpServer(sandbox.root, probeLog);
      const blocker = await startOutboundBlocker();
      upstreams.push({ ...blocker, port: 0, requests: [] });

      let declared: DeclaredTool | undefined;
      let mockFailures = 0;
      const upstream = await startMockUpstream((request, response, body) => {
        response.once("finish", () => {
          mockFailures += response.statusCode === 200 ? 0 : 1;
        });
        if (request.method !== "POST" || request.url !== "/v1/responses") {
          response.writeHead(404, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { message: "unexpected mock route" } }));
          return;
        }
        // Keyed on content, not arrival order, so a retry cannot shift turns.
        if (
          !parseInput(body).some((item) => item["type"] === "custom_tool_call_output")
        ) {
          declared = findCodeModeDeclaration(body);
          if (declared !== undefined) {
            writeCodeModeCallTurn(response, declared);
            return;
          }
        }
        writeMockResponsesStream(response);
      });
      upstreams.push(upstream);
      let proxyOrigin = "";
      const relay = await startRecordingRelay(() => proxyOrigin);
      upstreams.push(relay);

      // Only two things about the wrapper's launch change: its provider URL
      // points at the relay in front of the proxy, and the child is bounded.
      const run = { timedOut: false };
      let codexStderr = "";
      let closed: Promise<void> = Promise.resolve();
      const spawnChild: NonNullable<WrapRuntime["spawnChild"]> = (
        command,
        args,
        options,
      ) => {
        const relayedArgs = args.map((arg) =>
          arg.replace(/http:\/\/127\.0\.0\.1:\d+/g, (origin) => {
            proxyOrigin = origin;
            return relay.url;
          }),
        );
        const child = spawn(command, relayedArgs, {
          ...options,
          detached: process.platform !== "win32",
          stdio: ["ignore", "ignore", "pipe"],
        });
        child.stderr.on("data", (chunk: Buffer) => {
          codexStderr += chunk.toString("utf8");
        });
        const timer = setTimeout(() => {
          run.timedOut = true;
          killTree(child);
        }, CODEX_TIMEOUT_MS);
        closed = new Promise((resolve) => {
          child.once("close", () => {
            clearTimeout(timer);
            resolve();
          });
          child.once("error", () => {
            clearTimeout(timer);
            resolve();
          });
        });
        return child;
      };

      const storageDirectory = join(sandbox.root, "storage");
      const cliEntrypoint = join(sandbox.root, "cli-entry-stub.js");
      writeFileSync(cliEntrypoint, "// skimroom CLI entrypoint placeholder\n", "utf8");
      const lastMessagePath = join(sandbox.workDir, "last-message.txt");
      const { io, stdout, stderr } = captureIo();
      const exitCode = await runWrapCodex(
        [
          "--upstream-url",
          upstream.url,
          "--storage-dir",
          storageDirectory,
          "--optimize-tool-results",
          "--",
          "-c",
          `mcp_servers.${PROBE_MCP_SERVER_ALIAS}={ command = ${JSON.stringify(process.execPath)}, args = [${JSON.stringify(probePath)}] }`,
          "exec",
          "--ephemeral",
          "--skip-git-repo-check",
          "--sandbox",
          "read-only",
          "--model",
          CODE_MODE_MODEL,
          "--output-last-message",
          lastMessagePath,
          "Run the test tool and report its result.",
        ],
        io,
        {
          env: {
            ...sandbox.env,
            HTTP_PROXY: blocker.url,
            HTTPS_PROXY: blocker.url,
            ALL_PROXY: blocker.url,
          },
          cwd: sandbox.workDir,
          cliEntrypoint,
          nodeExecutable: process.execPath,
          spawnChild,
        },
      );
      await closed;

      // --- Codex and the proxy both ran ---------------------------------
      const counts = `exit=${String(exitCode)}, codex->skimroom=${String(relay.requests.length)}, skimroom->mock=${String(upstream.requests.length)}`;
      if (run.timedOut) {
        failStage("codex-timeout", counts);
      }
      if (mockFailures > 0) {
        failStage(
          "mock-upstream",
          `${String(mockFailures)} failed responses (${counts})`,
        );
      }
      if (relay.requests.length === 0) {
        failStage(
          "codex-launch",
          `Codex sent no request (${counts}, wrapper stderr: ${describeText(stderr.join(""))}, Codex stderr: ${describeText(codexStderr)})`,
        );
      }
      const posts = relay.requests.filter((request) => request.method === "POST");
      const forwarded = upstream.requests.filter((request) => request.method === "POST");
      const firstSent = posts[0];
      const firstForwarded = forwarded[0];
      if (firstSent === undefined || firstForwarded === undefined) {
        failStage(
          "skimroom-proxy",
          `the first request did not cross the proxy (${counts})`,
        );
      }
      if (!firstForwarded.body.equals(firstSent.body)) {
        failStage(
          "skimroom-proxy",
          "the tool declaration request was not forwarded as-is",
        );
      }

      // --- Declaration, call, and Codex's acceptance --------------------
      if (declared === undefined) {
        failStage(
          "tool-declaration-missing",
          `${version} did not declare a freeform exec tool for model ${CODE_MODE_MODEL}`,
        );
      }
      expect(declared).toEqual({ namespace: "functions", name: "exec" });
      const secondSent = posts[1];
      const secondForwarded = forwarded[1];
      if (secondSent === undefined) {
        failStage("custom-output-missing", `Codex sent no second request (${counts})`);
      }
      if (secondForwarded === undefined) {
        failStage("skimroom-proxy", `the second request was not forwarded (${counts})`);
      }
      const sentInput = parseInput(secondSent.body);
      const echoedCall = sentInput.find((item) => item["type"] === "custom_tool_call");
      if (
        echoedCall?.["call_id"] !== CODE_MODE_CALL_ID ||
        echoedCall["name"] !== declared.name ||
        echoedCall["input"] !== CODE_MODE_SOURCE
      ) {
        failStage("mock-call-mismatch", "Codex did not record the scripted call");
      }
      const outputIndex = sentInput.findIndex(
        (item) => item["type"] === "custom_tool_call_output",
      );
      const sentItem = sentInput[outputIndex];
      if (sentItem?.["call_id"] !== CODE_MODE_CALL_ID) {
        failStage("custom-output-missing", "no custom_tool_call_output for the call");
      }
      const sentBlocks = sentItem["output"];
      if (typeof sentBlocks === "string") {
        failStage("codex-rejected-call", describeText(sentBlocks));
      }
      if (!Array.isArray(sentBlocks)) {
        failStage("custom-output-missing", "output is not an array of blocks");
      }
      const probeRequests = existsSync(probeLog)
        ? readFileSync(probeLog, "utf8").trim().split("\n")
        : [];
      if (!probeRequests.includes("tools/list")) {
        failStage("mcp-invocation", "Codex never listed the MCP server's tools");
      }
      const texts = (sentBlocks as unknown[]).map((block) =>
        isRecord(block) && block["type"] === "input_text" ? block["text"] : undefined,
      );
      const [header, original] = texts;
      if (typeof header !== "string" || !header.startsWith("Script completed")) {
        failStage("code-mode-execution", "the script did not report completion");
      }

      // --- The MCP tool genuinely ran, once -----------------------------
      const calls = probeRequests.filter((method) => method === "tools/call");
      if (calls.length !== 1) {
        failStage("mcp-invocation", `${String(calls.length)} recorded tool calls`);
      }
      if (texts.length !== 2 || original !== PROBE_LOG) {
        failStage(
          "mcp-invocation",
          "Codex submitted something other than the tool's log",
        );
      }

      // --- Skimroom optimized that one block and nothing else -----------
      const expected = JSON.parse(secondSent.body.toString("utf8")) as {
        input: { output: { text: string }[] }[];
      };
      const actual = JSON.parse(secondForwarded.body.toString("utf8")) as typeof expected;
      const delivered = actual.input[outputIndex]?.output[1]?.text;
      const expectedBlock = expected.input[outputIndex]?.output[1];
      if (delivered === undefined || expectedBlock === undefined) {
        failStage("transformer-incorrect", "the optimized block is missing");
      }
      if (delivered === original) {
        failStage("transformer-skipped", describeText(original));
      }
      const reference = /skimroom:\/\/v1\/[a-f0-9]{64}/.exec(delivered)?.[0];
      if (
        reference === undefined ||
        !delivered.startsWith("[Skimroom Context Notice]") ||
        Buffer.byteLength(delivered) >= Buffer.byteLength(original)
      ) {
        failStage("transformer-incorrect", describeText(delivered));
      }
      expectedBlock.text = delivered;
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        failStage("transformer-incorrect", "something besides the log block changed");
      }

      // --- The dashboard counts one applied optimization ----------------
      // Journal writes are asynchronous, so allow a moment for them to land.
      const readOptimized = async () =>
        (await readDashboardEvents(dashboardEventsPath(storageDirectory))).filter(
          (event) => event.outcome === "optimized",
        );
      let optimized = await readOptimized();
      for (let attempt = 0; attempt < 20 && optimized.length === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        optimized = await readOptimized();
      }
      if (
        optimized.length !== 1 ||
        optimized[0]?.strategy !== "log-compaction" ||
        optimized[0].bytesSaved !==
          Buffer.byteLength(original) - Buffer.byteLength(delivered)
      ) {
        failStage("dashboard-metrics", `${String(optimized.length)} optimized events`);
      }

      // --- A separate MCP process restores the exact original -----------
      const mcp = await connectMcpClient(storageDirectory);
      mcpClients.push(mcp);
      const retrieval = await mcp.client.callTool({
        name: "retrieve_original",
        arguments: { reference },
      });
      const parts = Array.isArray(retrieval.content)
        ? (retrieval.content as unknown[])
        : [];
      const metadata: unknown = isRecord(parts[0])
        ? JSON.parse(String(parts[0]["text"]))
        : undefined;
      const restored = isRecord(parts[1]) ? parts[1]["text"] : undefined;
      if (
        !isRecord(metadata) ||
        metadata["hasMore"] !== false ||
        typeof restored !== "string" ||
        !Buffer.from(restored, "utf8").equals(Buffer.from(original, "utf8"))
      ) {
        failStage("durable-retrieval", "the restored bytes differ from the original");
      }
      expect(restored.includes("[Skimroom Context Notice]")).toBe(false);

      // --- Codex finished, and everything stayed local ------------------
      if (
        exitCode !== 0 ||
        posts.length !== 2 ||
        !existsSync(lastMessagePath) ||
        readFileSync(lastMessagePath, "utf8").trim() !== MOCK_RESPONSE_TEXT
      ) {
        failStage("final-response", counts);
      }
      if (blocker.attempts.some((target) => target.includes("api.openai.com"))) {
        failStage("non-loopback-traffic", "Codex tried to reach api.openai.com");
      }
      const visible = [...stdout, ...stderr, codexStderr].join("");
      expect(visible.includes(DUMMY_API_KEY)).toBe(false);
      expect(visible.includes(PROBE_LOG)).toBe(false);
      expect(await isPortClosed(Number(new URL(proxyOrigin).port))).toBe(true);

      console.log(
        `${version}: original ${describeText(original)}; delivered ${describeText(delivered)}; ` +
          `blocked outbound: ${[...new Set(blocker.attempts)].join(", ") || "none"}`,
      );
    }, 120_000);
  },
);
