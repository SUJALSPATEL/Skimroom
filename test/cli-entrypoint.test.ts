import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { expect, it } from "vitest";

import { VERSION } from "../src/version.js";

// npm links node_modules/.bin/skimroom to the CLI file on Linux and macOS, so
// the CLI must recognize itself when it is started through a link.
it("runs when the CLI is started through a symbolic link", () => {
  const directory = mkdtempSync(join(tmpdir(), "skimroom-entry-"));
  try {
    const link = join(directory, "linked");
    // A directory junction needs no special privilege on Windows.
    symlinkSync(resolve("src"), link, "junction");
    const result = spawnSync(
      process.execPath,
      [resolve("node_modules/tsx/dist/cli.mjs"), join(link, "cli.ts"), "--version"],
      { encoding: "utf8", timeout: 30_000 },
    );
    expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toBe(VERSION);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 40_000);
