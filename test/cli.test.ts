import { describe, expect, it } from "vitest";

import { run } from "../src/cli.js";
import { VERSION } from "../src/version.js";

function capture() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io = {
    write: (message: string) => stdout.push(message),
    writeError: (message: string) => stderr.push(message),
  };
  return { io, stdout, stderr };
}

describe("skimroom CLI", () => {
  it("prints the version for --version and -v", () => {
    for (const flag of ["--version", "-v"]) {
      const { io, stdout } = capture();
      expect(run([flag], io)).toBe(0);
      expect(stdout.join("")).toBe(`${VERSION}\n`);
    }
  });

  it("prints usage for --help, -h and no arguments", () => {
    for (const argv of [["--help"], ["-h"], []]) {
      const { io, stdout } = capture();
      expect(run(argv, io)).toBe(0);
      expect(stdout.join("")).toContain("Usage: skimroom <command>");
    }
  });

  it("rejects unknown commands with exit code 1", () => {
    const { io, stdout, stderr } = capture();
    expect(run(["bogus"], io)).toBe(1);
    expect(stdout.join("")).toBe("");
    expect(stderr.join("")).toContain('unknown command "bogus"');
  });
});
