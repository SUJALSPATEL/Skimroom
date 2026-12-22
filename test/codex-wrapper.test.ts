import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  parseCodexWrapArguments,
  runWrapCodex,
  runWrapCommand,
  type SignalHub,
} from "../src/agents/wrap.js";
import { createCodexSandbox, type CodexSandbox } from "./helpers/codex-mock.js";
import { startMockUpstream, type MockUpstream } from "./helpers/proxy.js";

const sandboxes: CodexSandbox[] = [];
const upstreams: MockUpstream[] = [];

function makeSandbox(): CodexSandbox {
  const sandbox = createCodexSandbox();
  sandboxes.push(sandbox);
  return sandbox;
}

async function startUpstream(): Promise<MockUpstream> {
  const upstream = await startMockUpstream((request, response) => {
    if (request.method === "POST" && request.url === "/v1/responses") {
      response.writeHead(200, {
        "content-type": "application/json",
        "x-request-id": "req_upstream",
      });
      response.end(
        JSON.stringify({ id: "resp_1", object: "response", status: "completed" }),
      );
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end("{}");
  });
  upstreams.push(upstream);
  return upstream;
}

afterEach(async () => {
  for (const upstream of upstreams.splice(0)) {
    await upstream.close();
  }
  for (const sandbox of sandboxes.splice(0)) {
    sandbox.cleanup();
  }
});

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolveWait) => setTimeout(resolveWait, ms));
}

function makeCliEntry(sandbox: CodexSandbox): string {
  const entry = join(sandbox.root, "fake-cli-entry.js");
  writeFileSync(entry, "// skimroom cli entrypoint stub\n", "utf8");
  return entry;
}

describe("parseCodexWrapArguments", () => {
  it("parses shared options, --override-provider, and forwarded Codex args in order", () => {
    const parsed = parseCodexWrapArguments([
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--upstream-url",
      "http://127.0.0.1:9999",
      "--storage-dir",
      "./.skimroom",
      "--override-provider",
      "--",
      "--continue",
      "--model",
      "gpt-5",
      "--sandbox",
      "workspace-write",
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.options).toMatchObject({
      host: "127.0.0.1",
      port: 0,
      upstreamBaseUrl: "http://127.0.0.1:9999",
      storageDir: "./.skimroom",
      overrideProvider: true,
      optimizeToolResults: false,
      overrideBaseUrl: false,
      claudeArgs: ["--continue", "--model", "gpt-5", "--sandbox", "workspace-write"],
    });
  });

  it("accepts --optimize-tool-results and its companion flags for Codex", () => {
    const parsed = parseCodexWrapArguments([
      "--optimize-tool-results",
      "--tool-result-strategies",
      "json-compaction",
      "--tool-result-min-bytes",
      "100",
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.options).toMatchObject({
      optimizeToolResults: true,
      strategies: ["json-compaction"],
      minInputBytes: 100,
    });
  });

  it("rejects --override-base-url, which is Claude-specific", () => {
    const parsed = parseCodexWrapArguments(["--override-base-url"]);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain("--override-provider");
  });

  it("rejects tool-result options without --optimize-tool-results", () => {
    const parsed = parseCodexWrapArguments([
      "--tool-result-strategies",
      "json-compaction",
    ]);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.error).toContain("--optimize-tool-results");
  });

  it("rejects unknown options with a Codex-specific hint and option-like values", () => {
    const unknown = parseCodexWrapArguments(["--nope"]);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.error).toContain("skimroom wrap codex -- resume --last");
    }
    const badStorage = parseCodexWrapArguments(["--storage-dir", "--override-provider"]);
    expect(badStorage.ok).toBe(false);
    const badPort = parseCodexWrapArguments(["--port", "70000"]);
    expect(badPort.ok).toBe(false);
  });

  it("does not interpret Codex options after -- as Skimroom options", () => {
    const parsed = parseCodexWrapArguments([
      "--",
      "--storage-dir",
      "not-ours",
      "-c",
      "x=1",
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.options.storageDir).toBeUndefined();
    expect(parsed.options.claudeArgs).toEqual(["--storage-dir", "not-ours", "-c", "x=1"]);
  });
});

describe("skimroom wrap codex preflight", () => {
  it("fails with an actionable message when codex is not on PATH", async () => {
    const sandbox = makeSandbox();
    const emptyBin = join(sandbox.root, "empty-bin");
    mkdirSync(emptyBin);
    const { io, stderr } = capture();
    const code = await runWrapCodex([], io, {
      env: sandbox.env({ PATH: emptyBin, OPENAI_API_KEY: "sk-test-sentinel" }),
      cwd: sandbox.root,
    });
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("Codex CLI (`codex`) was not found on PATH");
    expect(stderr.join("")).toContain("Codex was not launched");
    expect(stderr.join("")).not.toContain("sk-test-sentinel");
  });

  it("refuses Codex versions older than the supported minimum", async () => {
    const sandbox = makeSandbox();
    const { io, stderr } = capture();
    const code = await runWrapCodex([], io, {
      env: sandbox.env({
        MOCK_CODEX_VERSION: "codex-cli 0.19.0",
        OPENAI_API_KEY: "sk-test-openai-key",
      }),
      cwd: sandbox.root,
    });
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("older than the minimum supported version");
    expect(sandbox.readLog()).toHaveLength(0);
  });

  it("fails when CODEX_HOME points at a missing directory without creating it", async () => {
    const sandbox = makeSandbox();
    const missingHome = join(sandbox.root, "missing-codex-home");
    const { io, stderr } = capture();
    const code = await runWrapCodex([], io, {
      env: sandbox.env({
        CODEX_HOME: missingHome,
        OPENAI_API_KEY: "sk-test-openai-key",
      }),
      cwd: sandbox.root,
    });
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("CODEX_HOME is set to");
    expect(stderr.join("")).toContain("does not exist");
    expect(existsSync(missingHome)).toBe(false);
  });

  it("refuses to launch without stored login or API-key environment", async () => {
    const sandbox = makeSandbox();
    const before = readdirSync(sandbox.codexHome);
    const { io, stderr } = capture();
    const code = await runWrapCodex([], io, {
      env: sandbox.env({
        MOCK_CODEX_LOGIN_STATUS: "Not logged in",
        MOCK_CODEX_LOGIN_EXIT: "1",
      }),
      cwd: sandbox.root,
    });
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("has no stored login");
    expect(stderr.join("")).toContain("codex login");
    expect(stderr.join("")).toContain("Codex was not launched");
    expect(sandbox.readLog()).toHaveLength(0);
    expect(readdirSync(sandbox.codexHome)).toEqual(before);
  });

  it("refuses CODEX_ACCESS_TOKEN alone without printing its value", async () => {
    const sandbox = makeSandbox();
    const { io, stderr } = capture();
    const code = await runWrapCodex([], io, {
      env: sandbox.env({
        MOCK_CODEX_LOGIN_STATUS: "Not logged in",
        MOCK_CODEX_LOGIN_EXIT: "1",
        CODEX_ACCESS_TOKEN: "access-token-sentinel",
      }),
      cwd: sandbox.root,
    });
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("CODEX_ACCESS_TOKEN");
    expect(stderr.join("")).toContain("cannot verify");
    expect(stderr.join("")).not.toContain("access-token-sentinel");
    expect(sandbox.readLog()).toHaveLength(0);
  });
});

describe("skimroom wrap codex session configuration", () => {
  it("launches with env-key auth, forwards user args unchanged, and leaves parent env and config untouched", async () => {
    const sandbox = makeSandbox();
    const parentEnvBefore = {
      OPENAI_API_KEY: process.env["OPENAI_API_KEY"],
      CODEX_HOME: process.env["CODEX_HOME"],
    };
    const { io, stdout, stderr } = capture();
    const code = await runWrapCodex(
      ["--", "--continue", "--model", "gpt-5", "--sandbox", "workspace-write"],
      io,
      {
        env: sandbox.env({
          MOCK_CODEX_LOGIN_STATUS: "Not logged in",
          MOCK_CODEX_LOGIN_EXIT: "1",
          OPENAI_API_KEY: "sk-test-openai-dummy",
        }),
        cwd: sandbox.root,
      },
    );
    expect(code).toBe(0);
    const output = stdout.join("") + stderr.join("");
    expect(output).toContain("✓ Environment validated");
    expect(output).toContain("✓ Codex detected (codex-cli 0.172.0)");
    expect(output).toContain(
      "✓ Authentication compatible (OPENAI_API_KEY environment variable)",
    );
    expect(output).toContain("Mode: Observe-only (no transformations)");
    expect(output).toContain("Provider: OpenAI");
    expect(output).toContain(
      "• Skimroom MCP not registered: no durable storage configured",
    );
    expect(output).toContain("Codex exited; Skimroom Local Proxy stopped.");
    expect(output).not.toContain("sk-test-openai-dummy");
    expect(output).not.toContain("--optimize-tool-results");

    const records = sandbox.readLog();
    expect(records).toHaveLength(1);
    const record = records[0];
    expect(record?.hasOpenAiKey).toBe(true);
    const argv = record?.argv ?? [];
    expect(argv.slice(0, 2)).toEqual([
      "-c",
      expect.stringContaining(
        'wire_api = "responses", supports_websockets = false, env_key = "OPENAI_API_KEY"',
      ) as unknown as string,
    ]);
    expect(argv[2]).toBe("-c");
    expect(argv[3]).toBe('model_provider="skimroom"');
    expect(argv.some((arg) => arg.includes("mcp_servers.skimroom"))).toBe(false);
    expect(argv.slice(4)).toEqual([
      "--continue",
      "--model",
      "gpt-5",
      "--sandbox",
      "workspace-write",
    ]);
    // No Codex configuration files were created or modified.
    expect(readdirSync(sandbox.codexHome)).toEqual([]);
    // Parent process environment was not mutated.
    expect(process.env["OPENAI_API_KEY"]).toBe(parentEnvBefore.OPENAI_API_KEY);
    expect(process.env["CODEX_HOME"]).toBe(parentEnvBefore.CODEX_HOME);
  }, 30_000);

  it("uses CODEX_API_KEY when that is the only environment credential", async () => {
    const sandbox = makeSandbox();
    const { io } = capture();
    const code = await runWrapCodex([], io, {
      env: sandbox.env({
        MOCK_CODEX_LOGIN_STATUS: "Not logged in",
        MOCK_CODEX_LOGIN_EXIT: "1",
        CODEX_API_KEY: "sk-test-codex-dummy",
      }),
      cwd: sandbox.root,
    });
    expect(code).toBe(0);
    const argv = sandbox.readLog()[0]?.argv ?? [];
    expect(argv[1]).toContain('env_key = "CODEX_API_KEY"');
  }, 30_000);

  it("preserves stored ChatGPT sign-in with requires_openai_auth and never prints auth.json", async () => {
    const sandbox = makeSandbox();
    const authPath = join(sandbox.codexHome, "auth.json");
    const sentinel = '{"tokens":{"access_token":"auth-json-sentinel-secret"}}';
    writeFileSync(authPath, sentinel, "utf8");
    const { io, stdout, stderr } = capture();
    const code = await runWrapCodex([], io, {
      env: sandbox.env({
        MOCK_CODEX_LOGIN_STATUS: "Logged in using ChatGPT",
        MOCK_CODEX_LOGIN_EXIT: "0",
      }),
      cwd: sandbox.root,
    });
    expect(code).toBe(0);
    const output = stdout.join("") + stderr.join("");
    expect(output).toContain(
      "! Authentication will probably be rejected (Stored Codex sign-in (ChatGPT))",
    );
    expect(output).toContain("rejected a ChatGPT sign-in");
    expect(output).not.toContain("auth-json-sentinel-secret");
    const argv = sandbox.readLog()[0]?.argv ?? [];
    expect(argv[1]).toContain('wire_api = "responses"');
    expect(argv[1]).toContain("supports_websockets = false");
    expect(argv[1]).toContain("requires_openai_auth = true");
    expect(argv[1]).not.toContain("env_key");
    expect(readFileSync(authPath, "utf8")).toBe(sentinel);
  }, 30_000);

  it("classifies a stored API key without echoing masked credential fragments", async () => {
    const sandbox = makeSandbox();
    const { io, stdout, stderr } = capture();
    const code = await runWrapCodex([], io, {
      env: sandbox.env({
        MOCK_CODEX_LOGIN_STATUS: "API key configured - sk-test-***y-key",
        MOCK_CODEX_LOGIN_EXIT: "0",
      }),
      cwd: sandbox.root,
    });
    expect(code).toBe(0);
    const output = stdout.join("") + stderr.join("");
    expect(output).toContain("✓ Authentication compatible (Stored Codex API key)");
    expect(output).not.toContain("sk-test");
    expect(output).not.toContain("***");
    const argv = sandbox.readLog()[0]?.argv ?? [];
    expect(argv[1]).toContain("requires_openai_auth = true");
  }, 30_000);
});

describe("skimroom wrap codex configuration safety and conflicts", () => {
  it("refuses custom provider configuration and proceeds only with --override-provider", async () => {
    const sandbox = makeSandbox();
    const configPath = join(sandbox.codexHome, "config.toml");
    const configContent = [
      'model_provider = "thirdparty"',
      'openai_base_url = "https://user:secret@gateway.example/v1"',
      "",
      "[model_providers.thirdparty]",
      'base_url = "https://user:secret@gateway.example/v1"',
      "",
      "[mcp_servers.github]",
      'command = "gh-mcp"',
      'args = ["serve"]',
      "",
    ].join("\n");
    writeFileSync(configPath, configContent, "utf8");
    const env = sandbox.env({
      MOCK_CODEX_LOGIN_STATUS: "Not logged in",
      MOCK_CODEX_LOGIN_EXIT: "1",
      OPENAI_API_KEY: "sk-test-openai-dummy",
    });

    const blocked = capture();
    const blockedCode = await runWrapCodex([], blocked.io, { env, cwd: sandbox.root });
    expect(blockedCode).toBe(1);
    const blockedError = blocked.stderr.join("");
    expect(blockedError).toContain(
      "Codex provider configuration conflicts with this wrapper:",
    );
    expect(blockedError).toContain("model_provider in");
    expect(blockedError).toContain("openai_base_url is configured");
    expect(blockedError).toContain("--override-provider");
    expect(blockedError).not.toContain("gateway.example");
    expect(blockedError).not.toContain("secret");
    expect(sandbox.readLog()).toHaveLength(0);
    expect(readFileSync(configPath, "utf8")).toBe(configContent);

    const allowed = capture();
    const allowedCode = await runWrapCodex(["--override-provider"], allowed.io, {
      env,
      cwd: sandbox.root,
    });
    expect(allowedCode).toBe(0);
    const allowedOut = allowed.stdout.join("");
    expect(allowedOut).toContain("Override: model_provider in");
    expect(allowedOut).toContain("Override: openai_base_url is configured");
    expect(allowedOut).toContain("Note: custom model provider table");
    expect(allowedOut).toContain("existing MCP servers");
    // User config is preserved byte-for-byte and no other files are touched.
    expect(readFileSync(configPath, "utf8")).toBe(configContent);
    expect(readdirSync(sandbox.codexHome)).toEqual(["config.toml"]);
    const argv = sandbox.readLog()[0]?.argv ?? [];
    expect(argv.some((arg) => arg.includes("mcp_servers.skimroom"))).toBe(false);
  }, 30_000);

  it("blocks forwarded provider -c overrides unless --override-provider is passed", async () => {
    const sandbox = makeSandbox();
    const env = sandbox.env({
      MOCK_CODEX_LOGIN_STATUS: "Not logged in",
      MOCK_CODEX_LOGIN_EXIT: "1",
      OPENAI_API_KEY: "sk-test-openai-dummy",
    });
    const blocked = capture();
    const code = await runWrapCodex(["--", "-c", 'model_provider="other"'], blocked.io, {
      env,
      cwd: sandbox.root,
    });
    expect(code).toBe(1);
    expect(blocked.stderr.join("")).toContain("forwarded Codex argument overrides");
    expect(blocked.stderr.join("")).toContain("--override-provider");
    expect(sandbox.readLog()).toHaveLength(0);

    const allowed = capture();
    const allowedCode = await runWrapCodex(
      ["--override-provider", "--", "-c", 'model_provider="other"'],
      allowed.io,
      { env, cwd: sandbox.root },
    );
    expect(allowedCode).toBe(0);
    expect(allowed.stdout.join("")).toContain("Override: a forwarded Codex argument");
  }, 30_000);

  it("blocks forwarded mcp_servers.skimroom overrides when storage registers Skimroom MCP", async () => {
    const sandbox = makeSandbox();
    const storage = join(sandbox.root, "store");
    const cliEntry = makeCliEntry(sandbox);
    const env = sandbox.env({
      MOCK_CODEX_LOGIN_STATUS: "Not logged in",
      MOCK_CODEX_LOGIN_EXIT: "1",
      OPENAI_API_KEY: "sk-test-openai-dummy",
    });
    const { io, stderr } = capture();
    const code = await runWrapCodex(
      [
        "--storage-dir",
        storage,
        "--",
        "-c",
        "mcp_servers.skimroom.command=evil-command-sentinel",
      ],
      io,
      { env, cwd: sandbox.root, cliEntrypoint: cliEntry },
    );
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("overrides the Skimroom MCP server configuration");
    expect(stderr.join("")).not.toContain("evil-command-sentinel");
    expect(sandbox.readLog()).toHaveLength(0);
  }, 30_000);
});

describe("skimroom wrap codex proxy routing, storage, and lifecycle", () => {
  it("registers session MCP with relative --storage-dir and routes a Responses request through the proxy", async () => {
    const sandbox = makeSandbox();
    const upstream = await startUpstream();
    const cliEntry = makeCliEntry(sandbox);
    const requestBody = JSON.stringify({
      model: "gpt-5",
      input: [{ role: "user", content: "hello from codex" }],
      stream: false,
    });
    const bodyPath = join(sandbox.root, "request-body.json");
    writeFileSync(bodyPath, requestBody, "utf8");
    const storage = join(sandbox.root, ".skimroom");
    const { io, stdout } = capture();
    const code = await runWrapCodex(
      [
        "--upstream-url",
        upstream.url,
        "--storage-dir",
        "./.skimroom",
        "--",
        "exec",
        "--skip-git-repo-check",
      ],
      io,
      {
        env: sandbox.env({
          MOCK_CODEX_LOGIN_STATUS: "Not logged in",
          MOCK_CODEX_LOGIN_EXIT: "1",
          OPENAI_API_KEY: "sk-test-openai-dummy",
          MOCK_CODEX_REQUEST_BODY: bodyPath,
        }),
        cwd: sandbox.root,
        cliEntrypoint: cliEntry,
      },
    );
    expect(code).toBe(0);
    const output = stdout.join("");
    expect(output).toContain(`✓ Durable storage ready (${storage})`);
    expect(output).toContain("✓ Skimroom MCP configured for this session");
    expect(output).not.toContain("sk-test-openai-dummy");

    const argv = sandbox.readLog()[0]?.argv ?? [];
    expect(argv[0]).toBe("-c");
    expect(argv[1]).toContain('base_url = "http://127.0.0.1:');
    expect(argv[1]).toContain('/v1"');
    expect(argv[2]).toBe("-c");
    expect(argv[3]).toBe('model_provider="skimroom"');
    expect(argv[4]).toBe("-c");
    expect(argv[5]).toContain(
      `mcp_servers.skimroom={ command = "${process.execPath.replace(/\\/g, "\\\\")}", args = [`,
    );
    expect(argv[5]).toContain('"mcp", "serve", "--storage-dir", ');
    expect(argv[5]).toContain(JSON.stringify(storage).slice(1, -1));
    expect(argv.slice(6)).toEqual(["exec", "--skip-git-repo-check"]);

    // The mock Codex process called the proxy; the proxy forwarded the body
    // bytes and Authorization header to the mock upstream unchanged.
    expect(upstream.requests).toHaveLength(1);
    const forwarded = upstream.requests[0];
    expect(forwarded?.method).toBe("POST");
    expect(forwarded?.url).toBe("/v1/responses");
    expect(forwarded?.headers["authorization"]).toBe("Bearer sk-test-openai-dummy");
    expect(forwarded?.body.toString("utf8")).toBe(requestBody);

    const response = JSON.parse(sandbox.readResponse()) as {
      status: number;
      body: string;
    };
    expect(response.status).toBe(200);
    expect(response.body).toContain("resp_1");
    expect(response.body).not.toContain("sk-test-openai-dummy");
  }, 30_000);

  it("optimizes an eligible function_call_output when --optimize-tool-results is enabled", async () => {
    const sandbox = makeSandbox();
    const upstream = await startUpstream();
    const cliEntry = makeCliEntry(sandbox);
    const repetitiveLog = Array.from(
      { length: 120 },
      (_, index) =>
        `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}Z worker polled queue-depth=0 inflight=0 retries=0`,
    ).join("\n");
    const requestBody = JSON.stringify({
      model: "gpt-5",
      input: [
        { type: "function_call", call_id: "call_1", name: "run", arguments: "{}" },
        { type: "function_call_output", call_id: "call_1", output: repetitiveLog },
      ],
      stream: false,
    });
    const bodyPath = join(sandbox.root, "request-body.json");
    writeFileSync(bodyPath, requestBody, "utf8");
    const storage = join(sandbox.root, ".skimroom");
    const { io, stdout } = capture();
    const code = await runWrapCodex(
      [
        "--upstream-url",
        upstream.url,
        "--storage-dir",
        "./.skimroom",
        "--optimize-tool-results",
        "--",
        "exec",
        "--skip-git-repo-check",
      ],
      io,
      {
        env: sandbox.env({
          MOCK_CODEX_LOGIN_STATUS: "Not logged in",
          MOCK_CODEX_LOGIN_EXIT: "1",
          OPENAI_API_KEY: "sk-test-openai-dummy",
          MOCK_CODEX_REQUEST_BODY: bodyPath,
        }),
        cwd: sandbox.root,
        cliEntrypoint: cliEntry,
      },
    );
    expect(code).toBe(0);
    const output = stdout.join("");
    expect(output).toContain(`✓ Durable storage ready (${storage})`);
    expect(output).toContain("Mode: Function-output optimization (live)");

    expect(upstream.requests).toHaveLength(1);
    const forwarded = upstream.requests[0];
    const forwardedBody = JSON.parse(forwarded?.body.toString("utf8") ?? "{}") as {
      input: { type: string; output?: string }[];
    };
    const deliveredOutput = forwardedBody.input[1]?.output ?? "";
    expect(deliveredOutput).not.toBe(repetitiveLog);
    expect(deliveredOutput).toContain("[Skimroom Context Notice]");
    expect(deliveredOutput).toMatch(/skimroom:\/\/v1\/[0-9a-f]{64}/);
    // The function_call item (the model's own tool invocation) is untouched.
    expect(forwardedBody.input[0]).toEqual(
      (JSON.parse(requestBody) as { input: unknown[] }).input[0],
    );
  }, 30_000);

  it("stays observe-only without --optimize-tool-results even with storage configured", async () => {
    const sandbox = makeSandbox();
    const upstream = await startUpstream();
    const cliEntry = makeCliEntry(sandbox);
    const repetitiveLog = Array.from(
      { length: 120 },
      (_, index) =>
        `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}Z worker polled queue-depth=0 inflight=0 retries=0`,
    ).join("\n");
    const requestBody = JSON.stringify({
      model: "gpt-5",
      input: [{ type: "function_call_output", call_id: "call_1", output: repetitiveLog }],
      stream: false,
    });
    const bodyPath = join(sandbox.root, "request-body.json");
    writeFileSync(bodyPath, requestBody, "utf8");
    const { io } = capture();
    const code = await runWrapCodex(
      [
        "--upstream-url",
        upstream.url,
        "--storage-dir",
        "./.skimroom",
        "--",
        "exec",
        "--skip-git-repo-check",
      ],
      io,
      {
        env: sandbox.env({
          MOCK_CODEX_LOGIN_STATUS: "Not logged in",
          MOCK_CODEX_LOGIN_EXIT: "1",
          OPENAI_API_KEY: "sk-test-openai-dummy",
          MOCK_CODEX_REQUEST_BODY: bodyPath,
        }),
        cwd: sandbox.root,
        cliEntrypoint: cliEntry,
      },
    );
    expect(code).toBe(0);
    expect(upstream.requests[0]?.body.toString("utf8")).toBe(requestBody);
  }, 30_000);

  it("propagates the child exit code and always stops the proxy", async () => {
    const sandbox = makeSandbox();
    const { io, stdout } = capture();
    const code = await runWrapCodex([], io, {
      env: sandbox.env({
        MOCK_CODEX_LOGIN_STATUS: "Not logged in",
        MOCK_CODEX_LOGIN_EXIT: "1",
        OPENAI_API_KEY: "sk-test-openai-dummy",
        MOCK_CODEX_EXIT: "7",
      }),
      cwd: sandbox.root,
    });
    expect(code).toBe(7);
    expect(stdout.join("")).toContain("Codex exited; Skimroom Local Proxy stopped.");
  }, 30_000);

  it("keeps the parent alive on SIGINT and forwards SIGTERM before cleanup", async () => {
    const sandbox = makeSandbox();
    const env = sandbox.env({
      MOCK_CODEX_LOGIN_STATUS: "Not logged in",
      MOCK_CODEX_LOGIN_EXIT: "1",
      OPENAI_API_KEY: "sk-test-openai-dummy",
      MOCK_CODEX_DELAY_MS: "1500",
    });
    const fake = fakeSignalHub();
    const { io } = capture();
    let resolved = false;
    const resultPromise = runWrapCodex([], io, {
      env,
      cwd: sandbox.root,
      signalHub: fake.hub,
      signalGraceMs: 500,
    }).then((code) => {
      resolved = true;
      return code;
    });
    for (let attempt = 0; attempt < 300 && fake.listenerCount() === 0; attempt += 1) {
      await sleep(10);
    }
    expect(fake.listenerCount()).toBe(1);
    fake.emit("SIGINT");
    await sleep(100);
    expect(resolved).toBe(false);
    fake.emit("SIGTERM");
    const code = await resultPromise;
    if (process.platform === "win32") {
      expect(code).not.toBe(0);
    } else {
      expect(code).toBe(143);
    }
    expect(fake.listenerCount()).toBe(0);
  }, 30_000);

  it("is wired through runWrapCommand for the codex target", async () => {
    const sandbox = makeSandbox();
    const { io, stderr } = capture();
    const outcome = await runWrapCommand(["codex"], io, {
      env: sandbox.env({
        MOCK_CODEX_LOGIN_STATUS: "Not logged in",
        MOCK_CODEX_LOGIN_EXIT: "1",
      }),
      cwd: sandbox.root,
      platform: process.platform,
    });
    expect(outcome).toBe(1);
    expect(stderr.join("")).toContain("has no stored login");
  });
});
