import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  buildCodexMcpTable,
  buildCodexProviderTable,
  buildCodexSessionArgs,
  planCodexAuth,
  tomlBasicString,
  type CodexAuthPlan,
} from "../src/agents/codex-adapter.js";
import {
  classifyCodexLoginStatusOutput,
  isSupportedCodexVersion,
  parseCodexVersion,
} from "../src/agents/codex.js";
import {
  extractForwardedConfigKeys,
  inspectCodexConfiguration,
  resolveCodexHome,
  scanCodexToml,
} from "../src/agents/codex-config.js";
import { createCodexSandbox, type CodexSandbox } from "./helpers/codex-mock.js";

const sandboxes: CodexSandbox[] = [];

function makeSandbox(): CodexSandbox {
  const sandbox = createCodexSandbox();
  sandboxes.push(sandbox);
  return sandbox;
}

afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) {
    sandbox.cleanup();
  }
});

describe("Codex TOML scanner", () => {
  it("extracts provider selection keys and section paths", () => {
    const scanned = scanCodexToml(
      [
        'model_provider = "mygateway" # custom',
        'openai_base_url = "https://gateway.example/v1"',
        'model = "gpt-5"',
        "",
        "[model_providers.mygateway]",
        'base_url = "https://gateway.example/v1"',
        "",
        "[mcp_servers.skimroom]",
        'command = "node"',
        "",
        "[mcp_servers.other]",
        'command = "other"',
      ].join("\n"),
    );
    expect(scanned.topLevel.get("model_provider")).toBe("mygateway");
    expect(scanned.topLevel.has("openai_base_url")).toBe(true);
    expect(scanned.topLevel.has("model_providers")).toBe(false);
    expect(scanned.providerIds.has("mygateway")).toBe(true);
    expect(scanned.hasSkimroomMcp).toBe(true);
  });

  it("ignores section-like text inside multi-line strings", () => {
    const scanned = scanCodexToml(
      [
        'developer_instructions = """',
        'model_provider = "fake"',
        "[model_providers.fake]",
        "[mcp_servers.skimroom]",
        '"""',
        "",
        'model_provider = "openai"',
      ].join("\n"),
    );
    expect(scanned.topLevel.get("model_provider")).toBe("openai");
    expect(scanned.providerIds.size).toBe(0);
    expect(scanned.hasSkimroomMcp).toBe(false);
  });

  it("parses quoted provider ids and nested tables", () => {
    const scanned = scanCodexToml(
      [
        '[model_providers."third.party"]',
        'name = "Third Party"',
        "[model_providers.third.party.http_headers]",
        'x = "y"',
      ].join("\n"),
    );
    expect(scanned.providerIds.has("third.party")).toBe(true);
  });

  it("extracts forwarded -c/--config keys without printing values", () => {
    const keys = extractForwardedConfigKeys([
      "-m",
      "gpt-5",
      "-c",
      "model_provider=other",
      "--config",
      "mcp_servers.skimroom.command=x",
      "--config=sandbox_mode=read-only",
      "-c=model_providers.foo={}",
      "--",
      "-c",
      "ignored=true",
    ]);
    expect(keys).toEqual([
      "model_provider",
      "mcp_servers.skimroom.command",
      "sandbox_mode",
      "model_providers.foo",
    ]);
  });
});

describe("Codex configuration conflict inspection", () => {
  it("reports no conflicts for an empty CODEX_HOME", () => {
    const sandbox = makeSandbox();
    const inspection = inspectCodexConfiguration({
      env: sandbox.env(),
      cwd: sandbox.root,
      platform: process.platform,
      forwardedArgs: [],
      storageRequested: false,
    });
    expect(inspection.conflicts).toEqual([]);
    expect(inspection.notes).toEqual([]);
    expect(inspection.configPath).toBe(join(sandbox.codexHome, "config.toml"));
  });

  it("reports custom provider selection and openai_base_url as overridable conflicts", () => {
    const sandbox = makeSandbox();
    writeFileSync(
      join(sandbox.codexHome, "config.toml"),
      [
        'model_provider = "gateway"',
        'openai_base_url = "https://user:secret-token@gateway.example/v1"',
        "",
        "[model_providers.gateway]",
        'base_url = "https://user:secret-token@gateway.example/v1"',
      ].join("\n"),
      "utf8",
    );
    const inspection = inspectCodexConfiguration({
      env: sandbox.env(),
      cwd: sandbox.root,
      platform: process.platform,
      forwardedArgs: [],
      storageRequested: false,
    });
    expect(inspection.conflicts.map((conflict) => conflict.code)).toEqual([
      "user-custom-provider",
      "user-openai-base-url",
    ]);
    expect(inspection.conflicts.every((conflict) => conflict.overridable)).toBe(true);
    const messages = [
      ...inspection.conflicts.flatMap((conflict) => [
        conflict.message,
        ...conflict.guidance,
      ]),
      ...inspection.notes.map((note) => note.message),
    ].join("\n");
    expect(messages).toContain("model_provider in");
    expect(messages).toContain('"gateway"');
    // Base URL values may contain credentials and must never be printed.
    expect(messages).not.toContain("secret-token");
    expect(messages).not.toContain("gateway.example");
    expect(
      inspection.notes.some((note) => note.code === "existing-other-provider-table"),
    ).toBe(true);
  });

  it("treats the built-in openai provider as compatible and notes unrelated tables", () => {
    const sandbox = makeSandbox();
    writeFileSync(
      join(sandbox.codexHome, "config.toml"),
      [
        'model_provider = "openai"',
        'model = "gpt-5"',
        "",
        "[model_providers.other]",
        'base_url = "https://example.invalid/v1"',
        "",
        "[mcp_servers.github]",
        'command = "gh-mcp"',
      ].join("\n"),
      "utf8",
    );
    const inspection = inspectCodexConfiguration({
      env: sandbox.env(),
      cwd: sandbox.root,
      platform: process.platform,
      forwardedArgs: [],
      storageRequested: false,
    });
    expect(inspection.conflicts).toEqual([]);
    expect(inspection.notes.map((note) => note.code)).toEqual([
      "existing-other-provider-table",
    ]);
  });

  it("notes existing skimroom provider and MCP entries without treating them as conflicts", () => {
    const sandbox = makeSandbox();
    writeFileSync(
      join(sandbox.codexHome, "config.toml"),
      [
        'model_provider = "skimroom"',
        "[model_providers.skimroom]",
        'base_url = "http://127.0.0.1:1/v1"',
        "",
        "[mcp_servers.skimroom]",
        'command = "old"',
      ].join("\n"),
      "utf8",
    );
    const withStorage = inspectCodexConfiguration({
      env: sandbox.env(),
      cwd: sandbox.root,
      platform: process.platform,
      forwardedArgs: [],
      storageRequested: true,
    });
    expect(withStorage.conflicts).toEqual([]);
    expect(withStorage.hasSkimroomProvider).toBe(true);
    expect(withStorage.hasSkimroomMcp).toBe(true);
    const messages = withStorage.notes.map((note) => note.message).join("\n");
    expect(messages).toContain('already set to "skimroom"');
    expect(messages).toContain("[mcp_servers.skimroom]");
    expect(messages).toContain("replaces it for this session only");
    expect(messages).not.toContain("http://127.0.0.1:1/v1");
  });

  it("inspects project config notes without overriding provider conflicts", () => {
    const sandbox = makeSandbox();
    mkdirSync(join(sandbox.root, ".codex"), { recursive: true });
    writeFileSync(
      join(sandbox.root, ".codex", "config.toml"),
      [
        'model_provider = "project-provider"',
        "[mcp_servers.skimroom]",
        'command = "x"',
      ].join("\n"),
      "utf8",
    );
    const inspection = inspectCodexConfiguration({
      env: sandbox.env(),
      cwd: sandbox.root,
      platform: process.platform,
      forwardedArgs: [],
      storageRequested: false,
    });
    expect(inspection.projectConfigPaths).toEqual([
      join(sandbox.root, ".codex", "config.toml"),
    ]);
    expect(inspection.conflicts).toEqual([]);
    expect(inspection.hasSkimroomMcp).toBe(true);
    expect(inspection.notes.some((note) => note.code === "project-config-present")).toBe(
      true,
    );
  });

  it("reports an unreadable user config as a non-overridable conflict", () => {
    const sandbox = makeSandbox();
    // A directory at the config path cannot be read as a regular file.
    mkdirSync(join(sandbox.codexHome, "config.toml"));
    const inspection = inspectCodexConfiguration({
      env: sandbox.env(),
      cwd: sandbox.root,
      platform: process.platform,
      forwardedArgs: [],
      storageRequested: false,
    });
    expect(inspection.conflicts).toHaveLength(1);
    expect(inspection.conflicts[0]?.code).toBe("user-config-unreadable");
    expect(inspection.conflicts[0]?.overridable).toBe(false);
  });

  it("notes OPENAI_BASE_URL and provider-id environment without printing values", () => {
    const sandbox = makeSandbox();
    const inspection = inspectCodexConfiguration({
      env: sandbox.env({ OPENAI_BASE_URL: "https://secret.example/v1" }),
      cwd: sandbox.root,
      platform: process.platform,
      forwardedArgs: [],
      storageRequested: false,
    });
    expect(inspection.conflicts).toEqual([]);
    const messages = inspection.notes.map((note) => note.message).join("\n");
    expect(messages).toContain("OPENAI_BASE_URL");
    expect(messages).not.toContain("secret.example");
  });

  it("flags forwarded -c provider overrides as overridable conflicts", () => {
    const sandbox = makeSandbox();
    const inspection = inspectCodexConfiguration({
      env: sandbox.env(),
      cwd: sandbox.root,
      platform: process.platform,
      forwardedArgs: ["-m", "gpt-5", "-c", 'model_provider="other"'],
      storageRequested: false,
    });
    expect(inspection.conflicts.map((conflict) => conflict.code)).toEqual([
      "forwarded-provider-override",
    ]);
    expect(inspection.conflicts[0]?.overridable).toBe(true);
    const messages = [
      inspection.conflicts[0]?.message,
      ...(inspection.conflicts[0]?.guidance ?? []),
    ].join("\n");
    expect(messages).toContain("model_provider");
    expect(messages).not.toContain('"other"');
  });

  it("blocks forwarded mcp_servers.skimroom overrides only when storage registers MCP", () => {
    const sandbox = makeSandbox();
    const forwardedArgs = ["-c", "mcp_servers.skimroom.command=evil"];
    const withStorage = inspectCodexConfiguration({
      env: sandbox.env(),
      cwd: sandbox.root,
      platform: process.platform,
      forwardedArgs,
      storageRequested: true,
    });
    expect(withStorage.conflicts).toHaveLength(1);
    expect(withStorage.conflicts[0]?.overridable).toBe(false);
    const withoutStorage = inspectCodexConfiguration({
      env: sandbox.env(),
      cwd: sandbox.root,
      platform: process.platform,
      forwardedArgs,
      storageRequested: false,
    });
    expect(withoutStorage.conflicts).toEqual([]);
    expect(
      withoutStorage.notes.some(
        (note) => note.code === "forwarded-skimroom-mcp-override",
      ),
    ).toBe(true);
  });

  it("resolves CODEX_HOME from env or the platform home directory", () => {
    expect(resolveCodexHome({ CODEX_HOME: "/custom/codex" }, "linux")).toBe(
      "/custom/codex",
    );
    expect(resolveCodexHome({ HOME: "/home/user" }, "linux")).toBe("/home/user/.codex");
    expect(resolveCodexHome({ USERPROFILE: "C:\\Users\\user" }, "win32")).toBe(
      "C:\\Users\\user\\.codex",
    );
  });
});

describe("Codex version and login status classification", () => {
  it("parses and compares Codex versions", () => {
    expect(parseCodexVersion("codex-cli 0.172.0\n")).toEqual({
      label: "codex-cli 0.172.0",
      major: 0,
      minor: 172,
      patch: 0,
    });
    expect(parseCodexVersion("not a version")).toBeUndefined();
    const v = parseCodexVersion("codex-cli 0.172.0");
    expect(v === undefined ? false : isSupportedCodexVersion(v)).toBe(true);
    const old = parseCodexVersion("codex-cli 0.19.0");
    expect(old === undefined ? true : isSupportedCodexVersion(old)).toBe(false);
  });

  it("classifies login status output without exposing masked values", () => {
    expect(classifyCodexLoginStatusOutput("Logged in using ChatGPT\n")).toBe("chatgpt");
    expect(
      classifyCodexLoginStatusOutput(
        "API key configured - sk-test-***y-key\nAuthentication is checked when you send a request.\n",
      ),
    ).toBe("api-key");
    expect(classifyCodexLoginStatusOutput("Not logged in\n")).toBe("not-logged-in");
    expect(classifyCodexLoginStatusOutput("something else\n")).toBe("unknown");
  });
});

describe("Codex authentication planning", () => {
  const ok = (status: "chatgpt" | "api-key" | "not-logged-in" | "unknown") =>
    ({ kind: "ok", status }) as const;

  it("uses stored ChatGPT sign-in and says the live API rejected it", () => {
    const result = planCodexAuth({}, ok("chatgpt"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.mode).toBe("stored-login");
    expect(result.plan.likelyRejected).toBe(true);
    expect(result.plan.notes.join("\n")).toContain("rejected a ChatGPT sign-in");
    expect(result.plan.notes.join("\n")).not.toContain("sk-");
  });

  it("uses stored API key with requires_openai_auth and preserves stored login over env keys", () => {
    const result = planCodexAuth({ OPENAI_API_KEY: "sk-env-secret" }, ok("api-key"));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.mode).toBe("stored-login");
    const table = buildCodexProviderTable("http://127.0.0.1:1234", result.plan);
    expect(table).toContain("requires_openai_auth = true");
    expect(table).not.toContain("env_key");
    expect(table).not.toContain("sk-env-secret");
    expect(result.plan.notes.join("\n")).toContain("stored Codex credential");
  });

  it("uses OPENAI_API_KEY, then CODEX_API_KEY, when not logged in", () => {
    const envOnly = planCodexAuth({ OPENAI_API_KEY: "sk-a" }, ok("not-logged-in"));
    expect(envOnly.ok && envOnly.plan.envKey).toBe("OPENAI_API_KEY");
    const codexKey = planCodexAuth({ CODEX_API_KEY: "sk-b" }, ok("not-logged-in"));
    expect(codexKey.ok && codexKey.plan.envKey).toBe("CODEX_API_KEY");
    const both = planCodexAuth(
      { OPENAI_API_KEY: "sk-a", CODEX_API_KEY: "sk-b" },
      ok("not-logged-in"),
    );
    expect(both.ok && both.plan.envKey).toBe("OPENAI_API_KEY");
    if (!both.ok) return;
    expect(both.plan.notes.join("\n")).not.toContain("sk-a");
  });

  it("refuses to launch without any usable credential", () => {
    const none = planCodexAuth({}, ok("not-logged-in"));
    expect(none.ok).toBe(false);
    if (none.ok) return;
    expect(none.errorLines.join("")).toContain("codex login");
    expect(none.errorLines.join("")).toContain("Codex was not launched.");
    const tokenOnly = planCodexAuth(
      { CODEX_ACCESS_TOKEN: "tok-secret" },
      ok("not-logged-in"),
    );
    expect(tokenOnly.ok).toBe(false);
    if (tokenOnly.ok) return;
    expect(tokenOnly.errorLines.join("")).toContain("CODEX_ACCESS_TOKEN");
    expect(tokenOnly.errorLines.join("")).not.toContain("tok-secret");
  });
});

describe("Codex session override arguments", () => {
  const auth: CodexAuthPlan = {
    mode: "env-key",
    envKey: "OPENAI_API_KEY",
    label: "OPENAI_API_KEY environment variable",
    notes: [],
  };

  it("builds a custom Responses provider with websockets disabled", () => {
    const table = buildCodexProviderTable("http://127.0.0.1:47123", auth);
    expect(table).toBe(
      '{ name = "Skimroom", base_url = "http://127.0.0.1:47123/v1", wire_api = "responses", supports_websockets = false, env_key = "OPENAI_API_KEY" }',
    );
  });

  it("escapes Windows paths and quotes in TOML basic strings", () => {
    const value = 'C:\\Users\\a "b"\\x.js';
    const encoded = tomlBasicString(value);
    expect(encoded.startsWith('"')).toBe(true);
    expect(JSON.parse(encoded)).toBe(value);
    const mcp = buildCodexMcpTable({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: ['C:\\skimroom "cli"\\cli.js', "mcp", "serve", "--storage-dir", "C:\\store"],
    });
    expect(mcp).toContain('"C:\\\\Program Files\\\\nodejs\\\\node.exe"');
    expect(mcp).toContain('C:\\\\skimroom \\"cli\\"\\\\cli.js');
  });

  it("prepends session overrides before forwarded arguments unchanged in order", () => {
    const args = buildCodexSessionArgs({
      proxyUrl: "http://127.0.0.1:5000",
      auth,
      mcpServer: {
        command: "node",
        args: ["cli.js", "mcp", "serve", "--storage-dir", "store"],
      },
      forwardedArgs: ["--continue", "--model", "gpt-5", "--sandbox", "workspace-write"],
    });
    expect(args.slice(0, 2)).toEqual([
      "-c",
      'model_providers.skimroom={ name = "Skimroom", base_url = "http://127.0.0.1:5000/v1", wire_api = "responses", supports_websockets = false, env_key = "OPENAI_API_KEY" }',
    ]);
    expect(args.slice(2, 4)).toEqual(["-c", 'model_provider="skimroom"']);
    expect(args[4]).toBe("-c");
    expect(args[5]).toContain('mcp_servers.skimroom={ command = "node", args = [');
    expect(args.slice(6)).toEqual([
      "--continue",
      "--model",
      "gpt-5",
      "--sandbox",
      "workspace-write",
    ]);
  });

  it("omits the MCP override when no durable storage is configured", () => {
    const args = buildCodexSessionArgs({
      proxyUrl: "http://127.0.0.1:5000",
      auth,
      forwardedArgs: ["exec"],
    });
    expect(args.some((arg) => arg.includes("mcp_servers"))).toBe(false);
    expect(args.at(-1)).toBe("exec");
  });
});
