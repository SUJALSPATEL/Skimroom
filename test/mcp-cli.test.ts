import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import { run } from "../src/cli.js";
import { runMcpCommand } from "../src/mcp/cli.js";
import {
  MCP_SERVE_USAGE,
  MCP_USAGE,
  SKIMROOM_STORAGE_DIR_ENV,
} from "../src/mcp/config.js";

const directories: string[] = [];

function makeDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "skimroom-mcp-cli-"));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

async function invoke(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const outcome = run(
    argv,
    {
      write: (message) => stdout.push(message),
      writeError: (message) => stderr.push(message),
    },
    { env },
  );
  const code = typeof outcome === "number" ? outcome : await outcome;
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

describe("skimroom mcp CLI", () => {
  it("documents the real MCP commands via help flags", async () => {
    for (const argv of [["mcp"], ["mcp", "--help"], ["mcp", "-h"]]) {
      const result = await invoke(argv);
      expect(result.code).toBe(0);
      expect(result.stdout).toBe(MCP_USAGE);
      expect(result.stderr).toBe("");
    }

    for (const argv of [
      ["mcp", "serve", "--help"],
      ["mcp", "serve", "-h"],
      ["mcp", "serve", "--storage-dir", resolvePlaceholder(), "--help"],
    ]) {
      const result = await invoke(argv);
      expect(result.code).toBe(0);
      expect(result.stdout).toBe(MCP_SERVE_USAGE);
      expect(result.stderr).toBe("");
    }
  });

  it("mentions mcp serve in the root help", async () => {
    const result = await invoke(["--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("mcp serve");
  });

  it("rejects unknown mcp commands and options on STDERR", async () => {
    const unknownCommand = await invoke(["mcp", "bogus"]);
    expect(unknownCommand.code).toBe(1);
    expect(unknownCommand.stdout).toBe("");
    expect(unknownCommand.stderr).toContain('unknown mcp command "bogus"');

    const unknownOption = await invoke(["mcp", "serve", "--daemon"]);
    expect(unknownOption.code).toBe(1);
    expect(unknownOption.stdout).toBe("");
    expect(unknownOption.stderr).toContain('Unknown option "--daemon"');
    expect(unknownOption.stderr).toContain(MCP_SERVE_USAGE);

    const missingValue = await invoke(["mcp", "serve", "--storage-dir"]);
    expect(missingValue.code).toBe(1);
    expect(missingValue.stdout).toBe("");
    expect(missingValue.stderr).toContain("--storage-dir requires a value");
  });

  it("requires explicit persistent storage configuration", async () => {
    for (const env of [{}, { [SKIMROOM_STORAGE_DIR_ENV]: "" }] as const) {
      const result = await invoke(["mcp", "serve"], env);
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("persistent storage is not configured");
      expect(result.stderr).toContain("--storage-dir");
      expect(result.stderr).toContain(SKIMROOM_STORAGE_DIR_ENV);
    }
  });

  it("rejects relative storage directories from the option or environment", async () => {
    const absolute = makeDirectory();
    const fromOption = await invoke(["mcp", "serve", "--storage-dir", "relative/path"], {
      [SKIMROOM_STORAGE_DIR_ENV]: absolute,
    });
    expect(fromOption.code).toBe(1);
    expect(fromOption.stdout).toBe("");
    expect(fromOption.stderr).toContain("must be an absolute path");

    const fromEnv = await invoke(["mcp", "serve"], {
      [SKIMROOM_STORAGE_DIR_ENV]: "relative/path",
    });
    expect(fromEnv.code).toBe(1);
    expect(fromEnv.stdout).toBe("");
    expect(fromEnv.stderr).toContain("must be an absolute path");
  });

  it("reports initialization failures without leaking storage paths", async () => {
    const parent = makeDirectory();
    const blocker = join(parent, "blocker");
    writeFileSync(blocker, "not a directory", "utf8");
    const storageDir = join(blocker, "storage");
    const result = await invoke(["mcp", "serve", "--storage-dir", storageDir]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("failed to initialize persistent storage");
    expect(result.stderr).not.toContain(storageDir);
  });

  it("closes cleanly on an injected signal without writing to protocol output", async () => {
    const directory = makeDirectory();
    const input = new PassThrough();
    const output = new PassThrough();
    let protocolOutput = "";
    output.setEncoding("utf8").on("data", (chunk: string) => {
      protocolOutput += chunk;
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    let triggerSignal: (() => void) | undefined;
    let markRunning: () => void = () => undefined;
    const running = new Promise<void>((resolvePromise) => {
      markRunning = resolvePromise;
    });
    const outcome = runMcpCommand(
      ["serve", "--storage-dir", directory],
      {
        write: (message) => stdout.push(message),
        writeError: (message) => {
          stderr.push(message);
          if (message.includes("running on STDIO")) {
            markRunning();
          }
        },
      },
      {
        env: {},
        input,
        output,
        onSignal: (handler) => {
          triggerSignal = handler;
          return () => {
            triggerSignal = undefined;
          };
        },
      },
    );
    const pendingCode = Promise.resolve(outcome);
    await running;
    expect(triggerSignal).toBeTypeOf("function");
    triggerSignal?.();
    const code = await pendingCode;
    expect(code).toBe(0);
    expect(stdout.join("")).toBe("");
    expect(protocolOutput).toBe("");
    expect(stderr.join("")).toContain("MCP server stopped");
  });

  it("closes cleanly on input EOF without writing to protocol output", async () => {
    const directory = makeDirectory();
    const input = new PassThrough();
    const output = new PassThrough();
    let protocolOutput = "";
    output.setEncoding("utf8").on("data", (chunk: string) => {
      protocolOutput += chunk;
    });
    const stdout: string[] = [];
    let markRunning: () => void = () => undefined;
    const running = new Promise<void>((resolvePromise) => {
      markRunning = resolvePromise;
    });
    const outcome = runMcpCommand(
      ["serve", "--storage-dir", directory],
      {
        write: (message) => stdout.push(message),
        writeError: (message) => {
          if (message.includes("running on STDIO")) {
            markRunning();
          }
        },
      },
      { env: {}, input, output, onSignal: () => () => undefined },
    );
    const pendingCode = Promise.resolve(outcome);
    await running;
    input.end();
    const code = await pendingCode;
    expect(code).toBe(0);
    expect(stdout.join("")).toBe("");
    expect(protocolOutput).toBe("");
  });
});

function resolvePlaceholder(): string {
  return join(makeDirectory(), "storage");
}
