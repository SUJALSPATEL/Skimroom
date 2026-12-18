import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  MCP_SERVE_USAGE,
  MCP_USAGE,
  SKIMROOM_STORAGE_DIR_ENV,
  resolveMcpStorageDirectory,
} from "../src/mcp/config.js";

const absoluteDirectory = resolve("skimroom-storage-test");

describe("MCP storage directory resolution", () => {
  it("uses --storage-dir and lets it take precedence over the environment", () => {
    const optionDirectory = resolve("option-storage");
    const envDirectory = resolve("env-storage");
    const result = resolveMcpStorageDirectory({
      storageDir: optionDirectory,
      env: { [SKIMROOM_STORAGE_DIR_ENV]: envDirectory },
    });
    expect(result).toEqual({
      ok: true,
      directory: optionDirectory,
      source: "option",
    });
  });

  it("falls back to SKIMROOM_STORAGE_DIR when the option is absent", () => {
    expect(
      resolveMcpStorageDirectory({
        env: { [SKIMROOM_STORAGE_DIR_ENV]: absoluteDirectory, OTHER: "/ignored" },
      }),
    ).toEqual({ ok: true, directory: absoluteDirectory, source: "environment" });
  });

  it("requires an explicitly configured directory", () => {
    for (const input of [
      {},
      { env: {} },
      { env: { [SKIMROOM_STORAGE_DIR_ENV]: "" } },
      { env: { [SKIMROOM_STORAGE_DIR_ENV]: "   " } },
    ]) {
      const result = resolveMcpStorageDirectory(input);
      expect(result).toMatchObject({ ok: false, code: "missing-storage-directory" });
      if (!result.ok) {
        expect(result.message).toContain("--storage-dir");
        expect(result.message).toContain("SKIMROOM_STORAGE_DIR");
      }
    }
  });

  it("rejects relative, empty, whitespace, and NUL-containing paths", () => {
    for (const storageDir of [
      "relative/storage",
      ".",
      "..",
      "",
      "   ",
      `${absoluteDirectory}\0hidden`,
    ]) {
      const result = resolveMcpStorageDirectory({ storageDir });
      expect(result).toMatchObject({ ok: false, code: "invalid-storage-directory" });
      if (!result.ok) {
        expect(result.message).toContain("absolute path");
      }
    }
    for (const value of ["relative/storage", `${absoluteDirectory}\0hidden`]) {
      const result = resolveMcpStorageDirectory({
        env: { [SKIMROOM_STORAGE_DIR_ENV]: value },
      });
      expect(result).toMatchObject({
        ok: false,
        code: "invalid-storage-directory",
      });
    }
  });

  it("does not invent a default directory or use unrelated environment variables", () => {
    const result = resolveMcpStorageDirectory({
      env: {
        [SKIMROOM_STORAGE_DIR_ENV]: undefined,
        SKIMROOM_HOME: absoluteDirectory,
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("missing-storage-directory");
    }
    expect(resolveMcpStorageDirectory()).toMatchObject({
      ok: false,
      code: "missing-storage-directory",
    });
  });

  it("documents only the real MCP commands and storage options", () => {
    expect(MCP_USAGE).toContain("skimroom mcp <command>");
    expect(MCP_USAGE).toContain("serve");
    expect(MCP_SERVE_USAGE).toContain("skimroom mcp serve");
    expect(MCP_SERVE_USAGE).toContain("--storage-dir <absolute-path>");
    expect(MCP_SERVE_USAGE).toContain(SKIMROOM_STORAGE_DIR_ENV);
    expect(MCP_SERVE_USAGE).toContain("STDOUT");
    expect(MCP_SERVE_USAGE).toContain("STDERR");
    expect(MCP_SERVE_USAGE).not.toContain("http");
    expect(MCP_SERVE_USAGE).not.toContain("daemon");
  });
});
