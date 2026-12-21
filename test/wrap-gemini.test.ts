import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runWrapCommand, runWrapGemini } from "../src/agents/wrap.js";
import { createGeminiSandbox, type GeminiSandbox } from "./helpers/gemini-mock.js";

const sandboxes: GeminiSandbox[] = [];

function makeSandbox(): GeminiSandbox {
  const sandbox = createGeminiSandbox();
  sandboxes.push(sandbox);
  return sandbox;
}

afterEach(() => {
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

describe("skimroom wrap gemini preflight", () => {
  it("fails with an actionable message when gemini is not on PATH", async () => {
    const sandbox = makeSandbox();
    const { io, stderr } = capture();
    const code = await runWrapGemini([], io, {
      env: sandbox.env({
        PATH: join(sandbox.root, "empty-bin"),
        GEMINI_API_KEY: "sentinel",
      }),
      cwd: sandbox.root,
    });
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("Gemini CLI (`gemini`) was not found on PATH");
    expect(stderr.join("")).not.toContain("sentinel");
  });

  it("rejects --override-base-url as specific to Claude Code", async () => {
    const sandbox = makeSandbox();
    const { io, stderr } = capture();
    const code = await runWrapGemini(["--override-base-url"], io, {
      env: sandbox.env({ GEMINI_API_KEY: "sk-gemini-test-sentinel" }),
      cwd: sandbox.root,
    });
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("--override-base-url is specific to Claude Code");
    expect(sandbox.readLog()).toHaveLength(0);
  });

  it("refuses to launch without GEMINI_API_KEY", async () => {
    const sandbox = makeSandbox();
    const { io, stderr } = capture();
    const code = await runWrapGemini([], io, {
      env: sandbox.env({}),
      cwd: sandbox.root,
    });
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("GEMINI_API_KEY is not set");
    expect(stderr.join("")).toContain("Gemini CLI was not launched");
    expect(sandbox.readLog()).toHaveLength(0);
  });
});

describe("skimroom wrap gemini session", () => {
  it("launches gemini with GOOGLE_GEMINI_BASE_URL pointed at the proxy and a disposable home", async () => {
    const sandbox = makeSandbox();
    const { io } = capture();
    const code = await runWrapGemini(["--", "--prompt", "hello"], io, {
      env: sandbox.env({ GEMINI_API_KEY: "sk-gemini-test-sentinel" }),
      cwd: sandbox.root,
    });
    expect(code).toBe(0);
    const record = sandbox.readLog()[0];
    expect(record?.argv).toEqual(["--prompt", "hello"]);
    expect(record?.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(record?.hasApiKey).toBe(true);
    expect(record?.homeDir).toBeDefined();
    expect(record?.homeDir).not.toBe(sandbox.root);
    // The disposable session home is removed after the session ends.
    if (record?.homeDir !== undefined) {
      expect(existsSync(record.homeDir)).toBe(false);
    }
  }, 30_000);

  it("registers the skimroom-mcp server (no underscores) when storage is configured", async () => {
    const sandbox = makeSandbox();
    const storageDir = join(sandbox.root, "storage");
    const entry = join(sandbox.root, "fake-cli-entry.js");
    writeFileSync(entry, "// skimroom cli entrypoint stub\n", "utf8");
    const { io, stderr } = capture();
    const code = await runWrapGemini(
      ["--optimize-tool-results", "--storage-dir", storageDir],
      io,
      {
        env: sandbox.env({ GEMINI_API_KEY: "sk-gemini-test-sentinel" }),
        cwd: sandbox.root,
        cliEntrypoint: entry,
      },
    );
    expect(stderr.join(""), stderr.join("")).toBe("");
    expect(code).toBe(0);
  }, 30_000);

  it("dispatches skimroom wrap gemini through the shared wrap command router", async () => {
    const sandbox = makeSandbox();
    const { io, stderr } = capture();
    const code = await runWrapCommand(["gemini"], io, {
      env: sandbox.env({}),
      cwd: sandbox.root,
    });
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("GEMINI_API_KEY is not set");
  });

  it("rejects an unsupported wrap target with gemini listed as supported", async () => {
    const { io, stderr } = capture();
    const code = await runWrapCommand(["nonsense"], io, {});
    expect(code).toBe(1);
    expect(stderr.join("")).toContain('"claude", "codex", and "gemini"');
  });
});
