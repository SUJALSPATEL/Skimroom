#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { VERSION } from "./version.js";

export interface CommandIO {
  readonly write: (message: string) => void;
  readonly writeError: (message: string) => void;
}

const processIO: CommandIO = {
  write: (message) => {
    process.stdout.write(message);
  },
  writeError: (message) => {
    process.stderr.write(message);
  },
};

const USAGE = `skimroom ${VERSION}

Usage: skimroom <command>

Commands:
  --version, -v   Print the installed version
  --help, -h      Print this help

Skimroom is a local-first agent context optimization runtime.
Additional commands are not implemented yet.
`;

/**
 * Runs the CLI and returns the process exit code.
 *
 * IO is injected so command behavior can be tested without touching the
 * real process streams.
 */
export function run(argv: readonly string[], io: CommandIO = processIO): number {
  const command = argv[0];

  switch (command) {
    case "--version":
    case "-v":
      io.write(`${VERSION}\n`);
      return 0;
    case "--help":
    case "-h":
    case undefined:
      io.write(USAGE);
      return 0;
    default:
      io.writeError(`skimroom: unknown command "${command}"\n`);
      io.writeError('Run "skimroom --help" for usage.\n');
      return 1;
  }
}

const entry = process.argv[1];

if (entry !== undefined && resolve(entry) === fileURLToPath(import.meta.url)) {
  process.exitCode = run(process.argv.slice(2));
}
