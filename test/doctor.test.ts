import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  buildDoctorReport,
  formatDoctorReport,
  runDoctor,
  type DoctorCheck,
  type DoctorReport,
  type DoctorRuntime,
} from "../src/doctor.js";
import { DurableContentStore } from "../src/storage/durable-content-store.js";
import { createSandbox, type Sandbox } from "./helpers/claude-mock.js";
import { createCodexSandbox, type CodexSandbox } from "./helpers/codex-mock.js";

const sandboxes: Sandbox[] = [];
const codexSandboxes: CodexSandbox[] = [];
const cleanups: (() => void)[] = [];

function makeSandbox(): Sandbox {
  const sandbox = createSandbox();
  sandboxes.push(sandbox);
  return sandbox;
}

function makeCodexSandbox(): CodexSandbox {
  const sandbox = createCodexSandbox();
  codexSandboxes.push(sandbox);
  return sandbox;
}

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "skimroom-doctor-"));
  cleanups.push(() => {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });
  return directory;
}

function reportText(report: DoctorReport): string {
  return formatDoctorReport(report);
}

function check(report: DoctorReport, label: string): DoctorCheck | undefined {
  for (const section of report.sections) {
    for (const item of section.checks) {
      if (item.label === label) {
        return item;
      }
    }
  }
  return undefined;
}

function checkStartingWith(report: DoctorReport, prefix: string): DoctorCheck[] {
  const matches: DoctorCheck[] = [];
  for (const section of report.sections) {
    for (const item of section.checks) {
      if (item.label.startsWith(prefix)) {
        matches.push(item);
      }
    }
  }
  return matches;
}

function doctorRuntime(
  sandbox: Sandbox,
  env: Record<string, string>,
  overrides: Partial<DoctorRuntime> = {},
): DoctorRuntime {
  return {
    env,
    cwd: sandbox.root,
    cliEntrypoint: join(sandbox.root, "cli.js"),
    probePort: () => Promise.resolve(true),
    ...overrides,
  };
}

function capture(): {
  io: { write: (message: string) => void; writeError: (message: string) => void };
  stdout: string[];
  stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      write: (message) => stdout.push(message),
      writeError: (message) => stderr.push(message),
    },
    stdout,
    stderr,
  };
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  for (const sandbox of sandboxes.splice(0)) {
    sandbox.cleanup();
  }
  for (const sandbox of codexSandboxes.splice(0)) {
    sandbox.cleanup();
  }
});

describe("skimroom doctor", () => {
  it("passes all blocking checks for a healthy environment and never prints the token", async () => {
    const sandbox = makeSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "doctor-secret-token-value" });
    const report = await buildDoctorReport(
      doctorRuntime(sandbox, env, { cliEntrypoint: entry }),
    );
    expect(check(report, "Skimroom CLI")?.status).toBe("PASS");
    expect(check(report, "CLI entrypoint")?.status).toBe("PASS");
    expect(check(report, "Optimization engine")?.status).toBe("PASS");
    expect(check(report, "Node.js")?.status).toBe("PASS");
    expect(check(report, "Claude Code executable")?.status).toBe("PASS");
    expect(check(report, "Claude Code invocation")?.status).toBe("PASS");
    expect(check(report, "Gateway-compatible authentication")?.status).toBe("PASS");
    expect(check(report, "Loopback binding")?.status).toBe("PASS");
    expect(check(report, "Loopback port binding")?.status).toBe("PASS");
    expect(check(report, "Default port 8787")?.status).toBe("PASS");
    expect(check(report, "Anthropic provider adapter")?.status).toBe("PASS");
    expect(check(report, "MCP server entrypoint")?.status).toBe("PASS");
    expect(check(report, "Durable storage")?.status).toBe("NOT CONFIGURED");
    expect(report.summary).not.toContain("failed,");
    expect(report.summary).toContain("all blocking checks passed");
    const text = reportText(report);
    expect(text).not.toContain("doctor-secret-token-value");
    expect(text).not.toContain("ANTHROPIC_AUTH_TOKEN=");
  });

  it("reports a missing Claude Code executable as FAIL and returns exit code 1", async () => {
    const sandbox = makeSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "x" });
    const emptyBin = join(sandbox.root, "empty-bin");
    mkdirSync(emptyBin, { recursive: true });
    env["PATH"] = emptyBin;
    const { io, stdout } = capture();
    const code = await runDoctor(
      [],
      io,
      doctorRuntime(sandbox, env, { cliEntrypoint: entry }),
    );
    expect(code).toBe(1);
    const output = stdout.join("");
    expect(output).toContain("Claude Code executable");
    expect(output).toContain("FAIL");
    expect(output).toContain("`claude` was not found on PATH");
  });

  it("fails unsupported Node runtimes and passes Node 22/24", async () => {
    const sandbox = makeSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "x" });
    const node20 = await buildDoctorReport(
      doctorRuntime(sandbox, env, { cliEntrypoint: entry, nodeVersion: "v20.11.1" }),
    );
    expect(check(node20, "Node.js")?.status).toBe("FAIL");
    const node21 = await buildDoctorReport(
      doctorRuntime(sandbox, env, { cliEntrypoint: entry, nodeVersion: "v21.7.3" }),
    );
    expect(check(node21, "Node.js")?.status).toBe("FAIL");
    for (const version of ["v22.24.0", "v24.16.0"]) {
      const ok = await buildDoctorReport(
        doctorRuntime(sandbox, env, { cliEntrypoint: entry, nodeVersion: version }),
      );
      expect(check(ok, "Node.js")?.status).toBe("PASS");
    }
  });

  it("flags subscription-only login and API-key helper auth as compatible or incompatible correctly", async () => {
    const sandbox = makeSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const subscription = await buildDoctorReport(
      doctorRuntime(sandbox, sandbox.env(), { cliEntrypoint: entry }),
    );
    const authCheck = check(subscription, "Gateway-compatible authentication");
    expect(authCheck?.status).toBe("FAIL");
    expect(authCheck?.detail).toContain("subscription");
    expect(authCheck?.hints?.join(" ")).toContain("ANTHROPIC_API_KEY");

    const apiKey = await buildDoctorReport(
      doctorRuntime(sandbox, sandbox.env({ ANTHROPIC_API_KEY: "sk-ant-test" }), {
        cliEntrypoint: entry,
      }),
    );
    expect(check(apiKey, "Gateway-compatible authentication")?.status).toBe("PASS");
    expect(check(apiKey, "Gateway-compatible authentication")?.detail).toContain(
      "ANTHROPIC_API_KEY",
    );
    expect(reportText(apiKey)).not.toContain("sk-ant-test");

    const helper = await buildDoctorReport(
      doctorRuntime(
        sandbox,
        sandbox.env({
          MOCK_CLAUDE_AUTH: JSON.stringify({
            loggedIn: true,
            authMethod: "api_key_helper",
            apiProvider: "firstParty",
          }),
        }),
        { cliEntrypoint: entry },
      ),
    );
    expect(check(helper, "Gateway-compatible authentication")?.status).toBe("PASS");
    expect(check(helper, "Gateway-compatible authentication")?.detail).toContain(
      "apiKeyHelper",
    );
  });

  it("flags CLAUDE_CODE_OAUTH_TOKEN as an incompatible subscription credential without printing it", async () => {
    const sandbox = makeSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const incompatible = await buildDoctorReport(
      doctorRuntime(
        sandbox,
        sandbox.env({ CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret-token-value" }),
        { cliEntrypoint: entry },
      ),
    );
    const authCheck = check(incompatible, "Gateway-compatible authentication");
    expect(authCheck?.status).toBe("FAIL");
    expect(authCheck?.detail).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(authCheck?.hints?.join(" ")).toContain("ANTHROPIC_API_KEY");
    expect(reportText(incompatible)).not.toContain("oauth-secret-token-value");

    const overridden = await buildDoctorReport(
      doctorRuntime(
        sandbox,
        sandbox.env({
          CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret-token-value",
          ANTHROPIC_API_KEY: "sk-ant-doctor-secret",
        }),
        { cliEntrypoint: entry },
      ),
    );
    expect(check(overridden, "Gateway-compatible authentication")?.status).toBe("PASS");
    expect(
      check(overridden, "Gateway-compatible authentication")?.hints?.join(" "),
    ).toContain("CLAUDE_CODE_OAUTH_TOKEN is also set");
    const text = reportText(overridden);
    expect(text).not.toContain("oauth-secret-token-value");
    expect(text).not.toContain("sk-ant-doctor-secret");
  });

  it("does not echo control characters from Claude Code --version output", async () => {
    const sandbox = makeSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const env = sandbox.env({
      ANTHROPIC_AUTH_TOKEN: "x",
      MOCK_CLAUDE_VERSION: "2.1.999\u001b[31m (Claude Code)\n",
    });
    const report = await buildDoctorReport(
      doctorRuntime(sandbox, env, { cliEntrypoint: entry }),
    );
    const invocation = check(report, "Claude Code invocation");
    expect(invocation?.status).toBe("PASS");
    expect(invocation?.detail).toBe("--version succeeded");
    expect(reportText(report)).not.toContain("\u001b");
  });

  it("warns about conflicting provider configuration without printing values", async () => {
    const sandbox = makeSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const env = sandbox.env({
      ANTHROPIC_AUTH_TOKEN: "x",
      ANTHROPIC_BASE_URL: "https://third-party.example/secret-path?key=leak",
      CLAUDE_CODE_USE_BEDROCK: "1",
    });
    const report = await buildDoctorReport(
      doctorRuntime(sandbox, env, { cliEntrypoint: entry }),
    );
    const conflicts = checkStartingWith(report, "Conflict: ");
    const codes = conflicts.map((item) => item.label);
    expect(codes).toContain("Conflict: cloud-provider-env");
    expect(codes).toContain("Conflict: custom-base-url-env");
    for (const conflict of conflicts) {
      expect(conflict.status).toBe("WARNING");
    }
    const text = reportText(report);
    expect(text).not.toContain("secret-path");
    expect(text).not.toContain("key=leak");
    // The conflicting endpoint is reduced to its origin (never the full path/query).
    expect(text).toContain("https://third-party.example");
  });

  it("detects managed settings that block custom endpoints", async () => {
    const sandbox = makeSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const managed = tempDir();
    mkdirSync(join(managed, "ClaudeCode"), { recursive: true });
    writeFileSync(
      join(managed, "ClaudeCode", "managed-settings.json"),
      JSON.stringify({ allowedProviders: ["anthropic"] }),
    );
    const env = sandbox.env({
      ANTHROPIC_AUTH_TOKEN: "x",
      ProgramFiles: managed,
      PROGRAMFILES: managed,
    });
    const report = await buildDoctorReport(
      doctorRuntime(sandbox, env, { cliEntrypoint: entry, platform: "win32" }),
    );
    const conflicts = checkStartingWith(report, "Conflict: ");
    expect(conflicts.map((item) => item.label)).toContain(
      "Conflict: managed-provider-policy",
    );
  });

  it("detects user settings base URL conflicts read-only", async () => {
    const sandbox = makeSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    mkdirSync(join(sandbox.configDir), { recursive: true });
    writeFileSync(
      join(sandbox.configDir, "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://user-gateway.example" } }),
    );
    const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "x" });
    const report = await buildDoctorReport(
      doctorRuntime(sandbox, env, { cliEntrypoint: entry }),
    );
    const conflicts = checkStartingWith(report, "Conflict: ");
    expect(conflicts.map((item) => item.label)).toContain(
      "Conflict: user-settings-base-url",
    );
    // The conflicting endpoint is reduced to its origin (never the full path/query).
    expect(reportText(report)).toContain("https://user-gateway.example");
  });

  it("warns when port 8787 is unavailable but loopback binding works", async () => {
    const sandbox = makeSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "x" });
    const report = await buildDoctorReport(
      doctorRuntime(sandbox, env, {
        cliEntrypoint: entry,
        probePort: (_host, port) => Promise.resolve(port !== 8787),
      }),
    );
    expect(check(report, "Loopback port binding")?.status).toBe("PASS");
    expect(check(report, "Default port 8787")?.status).toBe("WARNING");
    expect(check(report, "Default port 8787")?.detail).toContain("ephemeral");
  });

  it("fails when a loopback listener cannot be bound", async () => {
    const sandbox = makeSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const report = await buildDoctorReport(
      doctorRuntime(sandbox, sandbox.env({ ANTHROPIC_AUTH_TOKEN: "x" }), {
        cliEntrypoint: entry,
        probePort: () => Promise.resolve(false),
      }),
    );
    expect(check(report, "Loopback port binding")?.status).toBe("FAIL");
  });

  it("does not create or modify the configured storage directory and reports missing storage as a warning", async () => {
    const sandbox = makeSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const base = tempDir();
    const store = join(base, "nested-store");
    const env = sandbox.env({
      ANTHROPIC_AUTH_TOKEN: "x",
      SKIMROOM_STORAGE_DIR: store,
    });
    const report = await buildDoctorReport(
      doctorRuntime(sandbox, env, { cliEntrypoint: entry }),
    );
    expect(check(report, "Durable storage directory")?.status).toBe("PASS");
    expect(check(report, "Durable store availability")?.status).toBe("WARNING");
    expect(check(report, "Durable store availability")?.detail).toContain(
      "did not create it",
    );
    expect(existsSync(store)).toBe(false);
    expect(check(report, "MCP durable storage")?.status).toBe("PASS");
  });

  it("passes for an existing directory, flags a file path, and rejects relative paths", async () => {
    const sandbox = makeSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const store = tempDir();
    const existing = await buildDoctorReport(
      doctorRuntime(
        sandbox,
        sandbox.env({ ANTHROPIC_AUTH_TOKEN: "x", SKIMROOM_STORAGE_DIR: store }),
        { cliEntrypoint: entry },
      ),
    );
    expect(check(existing, "Storage directory accessibility")?.status).toBe("PASS");
    expect(check(existing, "Durable store state")?.status).toBe("PASS");

    const populated = tempDir();
    // A real store, so the check cannot drift from the format on disk.
    await new DurableContentStore({ directory: populated }).put("original");
    const withIndex = await buildDoctorReport(
      doctorRuntime(
        sandbox,
        sandbox.env({ ANTHROPIC_AUTH_TOKEN: "x", SKIMROOM_STORAGE_DIR: populated }),
        { cliEntrypoint: entry },
      ),
    );
    expect(check(withIndex, "Durable store index")?.status).toBe("PASS");

    const corrupt = tempDir();
    writeFileSync(join(corrupt, "index.json"), "{not json");
    const withCorrupt = await buildDoctorReport(
      doctorRuntime(
        sandbox,
        sandbox.env({ ANTHROPIC_AUTH_TOKEN: "x", SKIMROOM_STORAGE_DIR: corrupt }),
        { cliEntrypoint: entry },
      ),
    );
    expect(check(withCorrupt, "Durable store index")?.status).toBe("FAIL");

    const asFile = join(tempDir(), "store-file");
    writeFileSync(asFile, "x");
    const fileReport = await buildDoctorReport(
      doctorRuntime(
        sandbox,
        sandbox.env({ ANTHROPIC_AUTH_TOKEN: "x", SKIMROOM_STORAGE_DIR: asFile }),
        { cliEntrypoint: entry },
      ),
    );
    expect(check(fileReport, "Durable store availability")?.status).toBe("FAIL");

    const relative = await buildDoctorReport(
      doctorRuntime(
        sandbox,
        sandbox.env({
          ANTHROPIC_AUTH_TOKEN: "x",
          SKIMROOM_STORAGE_DIR: "relative/store",
        }),
        { cliEntrypoint: entry },
      ),
    );
    expect(check(relative, "Durable storage directory")?.status).toBe("FAIL");
    expect(check(relative, "Durable storage directory")?.detail).toContain("absolute");
  });

  it("fails the MCP server entrypoint check when the CLI entrypoint is missing", async () => {
    const sandbox = makeSandbox();
    const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "x" });
    const report = await buildDoctorReport(
      doctorRuntime(sandbox, env, {
        cliEntrypoint: join(sandbox.root, "missing", "cli.js"),
      }),
    );
    expect(check(report, "CLI entrypoint")?.status).toBe("FAIL");
    expect(check(report, "MCP server entrypoint")?.status).toBe("FAIL");
    expect(reportText(report)).not.toContain("undefined");
  });

  it("tells which versions of Skimroom can use the store, without changing it", async () => {
    const sandbox = makeSandbox();
    const inspect = async (store: string) => {
      const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "x", SKIMROOM_STORAGE_DIR: store });
      const report = await buildDoctorReport(doctorRuntime(sandbox, env));
      return check(report, "Store compatibility");
    };
    expect(await inspect(tempDir())).toBeUndefined();

    const legacy = tempDir();
    mkdirSync(join(legacy, "tmp"));
    writeFileSync(join(legacy, "index.json"), '{"version":1,"entries":{}}');
    const warning = await inspect(legacy);
    expect(warning?.status).toBe("WARNING");
    expect(warning?.hints?.join(" ")).toMatch(/Close every .*0\.1\.0-alpha\.1/);
    expect(statSync(join(legacy, "tmp")).isDirectory()).toBe(true);

    await new DurableContentStore({ directory: legacy }).put("upgrades the store");
    expect((await inspect(legacy))?.status).toBe("PASS");

    writeFileSync(join(legacy, "tmp"), '{"storeFormat":3}');
    const newer = await inspect(legacy);
    expect(newer?.status).toBe("FAIL");
    expect(newer?.hints?.join(" ")).toContain("Update Skimroom");
  });

  it("warns that MCP durable storage is unavailable when no storage is configured", async () => {
    const sandbox = makeSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const report = await buildDoctorReport(
      doctorRuntime(sandbox, sandbox.env({ ANTHROPIC_AUTH_TOKEN: "x" }), {
        cliEntrypoint: entry,
      }),
    );
    expect(check(report, "MCP durable storage")?.status).toBe("WARNING");
    expect(reportText(report)).toContain("NOT CONFIGURED");
  });

  it("supports --help and rejects unknown options", async () => {
    const sandbox = makeSandbox();
    const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "x" });
    const help = capture();
    const helpCode = await runDoctor(["--help"], help.io, doctorRuntime(sandbox, env));
    expect(helpCode).toBe(0);
    expect(help.stdout.join("")).toContain("skimroom doctor");
    const bogus = capture();
    const code = await runDoctor(["--bogus"], bogus.io, doctorRuntime(sandbox, env));
    expect(code).toBe(1);
    expect(bogus.stderr.join("")).toContain('Unknown option "--bogus"');
  });

  it("never modifies the user's or project's Claude settings", async () => {
    const sandbox = makeSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const userSettings = join(sandbox.configDir, "settings.json");
    const original = JSON.stringify({ model: "sonnet" });
    writeFileSync(userSettings, original);
    const projectDir = join(sandbox.root, ".claude");
    mkdirSync(projectDir, { recursive: true });
    const projectSettings = join(projectDir, "settings.json");
    writeFileSync(projectSettings, original);
    const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "x" });
    await buildDoctorReport(doctorRuntime(sandbox, env, { cliEntrypoint: entry }));
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(userSettings, "utf8")).toBe(original);
    expect(readFileSync(projectSettings, "utf8")).toBe(original);
  });

  it("reports Codex as NOT CONFIGURED when absent and still exits 0 for a healthy Claude setup", async () => {
    const sandbox = makeSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const env = sandbox.env({ ANTHROPIC_AUTH_TOKEN: "x" });
    const report = await buildDoctorReport(
      doctorRuntime(sandbox, env, { cliEntrypoint: entry }),
    );
    expect(check(report, "Codex executable")?.status).toBe("NOT CONFIGURED");
    expect(check(report, "Codex authentication")?.status).toBe("NOT CONFIGURED");
    expect(check(report, "Codex provider configuration")?.status).toBe("PASS");
    expect(check(report, "Codex MCP integration")?.status).toBe("NOT CONFIGURED");
    expect(check(report, "OpenAI provider adapter")?.status).toBe("PASS");
    const { io } = capture();
    expect(
      await runDoctor([], io, doctorRuntime(sandbox, env, { cliEntrypoint: entry })),
    ).toBe(0);
  });

  it("reports Codex checks for a stored API-key sign-in without reading auth.json", async () => {
    const sandbox = makeCodexSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const authPath = join(sandbox.codexHome, "auth.json");
    const sentinel = '{"tokens":{"access_token":"doctor-auth-sentinel"}}';
    writeFileSync(authPath, sentinel, "utf8");
    const before = readdirSync(sandbox.codexHome).sort();
    const env = sandbox.env({
      MOCK_CODEX_LOGIN_STATUS: "API key configured - sk-test-***y-key",
      MOCK_CODEX_LOGIN_EXIT: "0",
    });
    const report = await buildDoctorReport({
      env,
      cwd: sandbox.root,
      cliEntrypoint: entry,
    });
    expect(check(report, "Codex executable")?.status).toBe("PASS");
    const version = check(report, "Codex version");
    expect(version?.status).toBe("PASS");
    expect(version?.detail).toContain("codex-cli 0.172.0");
    expect(check(report, "CODEX_HOME availability")?.status).toBe("PASS");
    const auth = check(report, "Codex authentication");
    expect(auth?.status).toBe("PASS");
    expect(auth?.detail).toBe("Stored Codex API key");
    expect(check(report, "Codex credential modes")?.status).toBe("PASS");
    expect(check(report, "Codex provider configuration")?.status).toBe("PASS");
    expect(check(report, "Codex MCP integration")?.status).toBe("NOT CONFIGURED");
    const text = reportText(report);
    expect(text).not.toContain(sentinel);
    expect(text).not.toContain("sk-test");
    expect(text).not.toContain("***");
    expect(readFileSync(authPath, "utf8")).toBe(sentinel);
    expect(readdirSync(sandbox.codexHome).sort()).toEqual(before);
  }, 30_000);

  it("reports environment-key auth and Codex MCP integration with configured storage without printing keys", async () => {
    const sandbox = makeCodexSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const store = join(sandbox.root, "store");
    const env = sandbox.env({
      MOCK_CODEX_LOGIN_STATUS: "Not logged in",
      MOCK_CODEX_LOGIN_EXIT: "1",
      OPENAI_API_KEY: "sk-doctor-codex-secret",
      SKIMROOM_STORAGE_DIR: store,
    });
    const report = await buildDoctorReport({
      env,
      cwd: sandbox.root,
      cliEntrypoint: entry,
    });
    const auth = check(report, "Codex authentication");
    expect(auth?.status).toBe("PASS");
    expect(auth?.detail).toBe("OPENAI_API_KEY environment variable");
    expect(check(report, "Codex MCP integration")?.status).toBe("PASS");
    expect(check(report, "OpenAI provider adapter")?.status).toBe("PASS");
    expect(reportText(report)).not.toContain("sk-doctor-codex-secret");
    expect(existsSync(store)).toBe(false);
  }, 30_000);

  it("flags old Codex versions, missing CODEX_HOME, and missing credentials without creating anything", async () => {
    const sandbox = makeCodexSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const oldVersion = await buildDoctorReport({
      env: sandbox.env({
        MOCK_CODEX_VERSION: "codex-cli 0.19.0",
        MOCK_CODEX_LOGIN_STATUS: "Not logged in",
        MOCK_CODEX_LOGIN_EXIT: "1",
        OPENAI_API_KEY: "sk-test-key",
      }),
      cwd: sandbox.root,
      cliEntrypoint: entry,
    });
    const versionCheck = check(oldVersion, "Codex version");
    expect(versionCheck?.status).toBe("FAIL");
    expect(versionCheck?.detail).toContain("older than the minimum supported version");

    const missingHome = join(sandbox.root, "missing-codex-home");
    const missingReport = await buildDoctorReport({
      env: sandbox.env({
        CODEX_HOME: missingHome,
        MOCK_CODEX_LOGIN_STATUS: "Not logged in",
        MOCK_CODEX_LOGIN_EXIT: "1",
        OPENAI_API_KEY: "sk-test-key",
      }),
      cwd: sandbox.root,
      cliEntrypoint: entry,
    });
    expect(check(missingReport, "CODEX_HOME availability")?.status).toBe("FAIL");
    expect(existsSync(missingHome)).toBe(false);

    const noCreds = await buildDoctorReport({
      env: sandbox.env({
        MOCK_CODEX_LOGIN_STATUS: "Not logged in",
        MOCK_CODEX_LOGIN_EXIT: "1",
      }),
      cwd: sandbox.root,
      cliEntrypoint: entry,
    });
    const authCheck = check(noCreds, "Codex authentication");
    expect(authCheck?.status).toBe("FAIL");
    expect(authCheck?.detail).toContain(
      "neither OPENAI_API_KEY nor CODEX_API_KEY is set",
    );
    expect(authCheck?.hints?.join(" ")).toContain("codex login");

    const tokenReport = await buildDoctorReport({
      env: sandbox.env({
        MOCK_CODEX_LOGIN_STATUS: "Not logged in",
        MOCK_CODEX_LOGIN_EXIT: "1",
        CODEX_ACCESS_TOKEN: "codex-access-token-sentinel",
      }),
      cwd: sandbox.root,
      cliEntrypoint: entry,
    });
    const tokenAuth = check(tokenReport, "Codex authentication");
    expect(tokenAuth?.status).toBe("FAIL");
    expect(tokenAuth?.detail).toContain("CODEX_ACCESS_TOKEN");
    expect(reportText(tokenReport)).not.toContain("codex-access-token-sentinel");
  }, 60_000);

  it("warns about conflicting Codex provider configuration read-only and never prints base URL values", async () => {
    const sandbox = makeCodexSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const configPath = join(sandbox.codexHome, "config.toml");
    const original = [
      'model_provider = "gateway"',
      'openai_base_url = "https://user:doctor-secret@gateway.example/v1"',
      "",
      "[model_providers.gateway]",
      'base_url = "https://user:doctor-secret@gateway.example/v1"',
      "",
      "[mcp_servers.github]",
      'command = "gh-mcp"',
      "",
    ].join("\n");
    writeFileSync(configPath, original, "utf8");
    const env = sandbox.env({
      MOCK_CODEX_LOGIN_STATUS: "Not logged in",
      MOCK_CODEX_LOGIN_EXIT: "1",
      OPENAI_API_KEY: "sk-test-key",
    });
    const report = await buildDoctorReport({
      env,
      cwd: sandbox.root,
      cliEntrypoint: entry,
    });
    const conflicts = checkStartingWith(report, "Codex config conflict: ");
    expect(conflicts.map((item) => item.label)).toContain(
      "Codex config conflict: user-custom-provider",
    );
    expect(conflicts.map((item) => item.label)).toContain(
      "Codex config conflict: user-openai-base-url",
    );
    for (const conflict of conflicts) {
      expect(conflict.status).toBe("WARNING");
    }
    const text = reportText(report);
    expect(text).not.toContain("doctor-secret");
    expect(text).not.toContain("gateway.example");
    expect(readFileSync(configPath, "utf8")).toBe(original);
    expect(readdirSync(sandbox.codexHome).sort()).toEqual(["config.toml"]);
  }, 30_000);

  it("warns that the live API rejected a ChatGPT sign-in", async () => {
    const sandbox = makeCodexSandbox();
    const entry = join(sandbox.root, "cli.js");
    writeFileSync(entry, "// entry\n");
    const env = sandbox.env({
      MOCK_CODEX_LOGIN_STATUS: "Logged in using ChatGPT",
      MOCK_CODEX_LOGIN_EXIT: "0",
    });
    const report = await buildDoctorReport({
      env,
      cwd: sandbox.root,
      cliEntrypoint: entry,
    });
    const auth = check(report, "Codex authentication");
    expect(auth?.status).toBe("WARNING");
    expect(auth?.detail).toBe("Stored Codex sign-in (ChatGPT)");
    expect(auth?.hints?.join(" ")).toContain("rejected a ChatGPT sign-in");
  }, 30_000);
});
