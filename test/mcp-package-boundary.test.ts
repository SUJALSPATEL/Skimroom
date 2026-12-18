import { spawn } from "node:child_process";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

const repositoryRoot = resolve(import.meta.dirname, "..");
const helper = join(repositoryRoot, "test", "helpers", "import-probe.ts");
const tsxCli = join(repositoryRoot, "node_modules", "tsx", "dist", "cli.mjs");

describe("package boundary", () => {
  it("does not load the MCP SDK for the root entry point or ordinary CLI commands", async () => {
    const output = await new Promise<string>((resolvePromise, reject) => {
      const child = spawn(process.execPath, [tsxCli, helper], {
        cwd: repositoryRoot,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`import probe exited ${String(code)}: ${stderr}`));
          return;
        }
        resolvePromise(stdout);
      });
    });

    const observed = JSON.parse(output) as {
      afterRootImport: number;
      afterRootHelp: number;
      afterMcpHelp: number;
      advertisedMcp: boolean;
      commandAdvertised: boolean;
    };
    expect(observed.afterRootImport).toBe(0);
    expect(observed.afterRootHelp).toBe(0);
    expect(observed.afterMcpHelp).toBeGreaterThan(0);
    expect(observed.advertisedMcp).toBe(true);
    expect(observed.commandAdvertised).toBe(true);
  }, 20_000);
});
