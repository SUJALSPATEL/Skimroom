/**
 * CLI integration for the native Skimroom MCP server (`skimroom mcp serve`).
 *
 * This module is loaded dynamically by the main CLI only when the `mcp`
 * command is invoked, so ordinary CLI commands never load the MCP SDK.
 */
import type { Readable, Writable } from "node:stream";

import { DurableContentStore } from "../storage/durable-content-store.js";
import { MCP_SERVE_USAGE, MCP_USAGE, resolveMcpStorageDirectory } from "./config.js";
import { serveSkimroomMcpStdio } from "./stdio.js";

/** Minimal command IO surface needed by the MCP CLI. */
export interface McpCliIO {
  readonly write: (message: string) => void;
  readonly writeError: (message: string) => void;
}

/** Runtime hooks the main CLI passes through for tests and signal handling. */
export interface McpCliRuntime {
  readonly onSignal?: (handler: () => void) => () => void;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Test/embedding hook: protocol input stream. Defaults to process.stdin. */
  readonly input?: Readable;
  /** Test/embedding hook: protocol output stream. Defaults to process.stdout. */
  readonly output?: Writable;
}

interface ServeArguments {
  readonly storageDir?: string | undefined;
}

function defaultOnSignal(handler: () => void): () => void {
  const onSigint = (): void => {
    handler();
  };
  const onSigterm = (): void => {
    handler();
  };
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  return () => {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  };
}

function parseServeArguments(
  args: readonly string[],
):
  | { readonly ok: true; readonly options: ServeArguments }
  | { readonly ok: false; readonly error: string } {
  let storageDir: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    const value = args[index + 1];
    if (option === "--storage-dir") {
      if (value === undefined) {
        return { ok: false, error: "--storage-dir requires a value" };
      }
      storageDir = value;
      index += 1;
    } else {
      return { ok: false, error: `Unknown option "${option ?? ""}"` };
    }
  }
  return { ok: true, options: storageDir === undefined ? {} : { storageDir } };
}

async function runMcpServe(
  args: readonly string[],
  io: McpCliIO,
  runtime: McpCliRuntime,
): Promise<number> {
  const parsed = parseServeArguments(args);
  if (!parsed.ok) {
    io.writeError(`skimroom: ${parsed.error}\n`);
    io.writeError(MCP_SERVE_USAGE);
    return 1;
  }

  const resolved = resolveMcpStorageDirectory({
    storageDir: parsed.options.storageDir,
    env: runtime.env ?? process.env,
  });
  if (!resolved.ok) {
    io.writeError(`skimroom: ${resolved.message}\n`);
    return 1;
  }

  const store = new DurableContentStore({ directory: resolved.directory });
  try {
    await store.initialize();
  } catch {
    io.writeError(
      "skimroom: failed to initialize persistent storage. Check that the storage directory is accessible and points to a Skimroom store.\n",
    );
    return 1;
  }

  const handle = serveSkimroomMcpStdio({
    store,
    ...(runtime.input === undefined ? {} : { input: runtime.input }),
    ...(runtime.output === undefined ? {} : { output: runtime.output }),
    onError: () => {
      io.writeError("skimroom: MCP transport error\n");
    },
  });

  const onSignal = runtime.onSignal ?? defaultOnSignal;
  let cleanup = (): void => undefined;
  const shutdownRequested = new Promise<void>((resolveShutdown) => {
    cleanup = onSignal(() => {
      resolveShutdown();
    });
  });

  io.writeError("Skimroom MCP server running on STDIO.\n");
  await Promise.race([handle.closed, shutdownRequested]);
  cleanup();

  let exitCode = 0;
  try {
    await handle.close();
  } catch {
    exitCode = 1;
    io.writeError("skimroom: failed to close the MCP server cleanly\n");
  }
  io.writeError("Skimroom MCP server stopped.\n");
  return exitCode;
}

/**
 * Runs the `skimroom mcp` command family and returns a process exit code.
 *
 * Help output goes to STDOUT. While serving, STDOUT belongs exclusively to
 * the MCP protocol transport and all CLI diagnostics go to STDERR.
 */
export function runMcpCommand(
  argv: readonly string[],
  io: McpCliIO,
  runtime: McpCliRuntime = {},
): number | Promise<number> {
  const subcommand = argv[0];
  if (subcommand === undefined || subcommand === "--help" || subcommand === "-h") {
    io.write(MCP_USAGE);
    return 0;
  }
  const args = argv.slice(1);
  if (args.includes("--help") || args.includes("-h")) {
    io.write(subcommand === "serve" ? MCP_SERVE_USAGE : MCP_USAGE);
    return 0;
  }
  if (subcommand === "serve") {
    return runMcpServe(args, io, runtime);
  }
  io.writeError(`skimroom: unknown mcp command "${subcommand}"\n`);
  io.writeError('Run "skimroom mcp --help" for usage.\n');
  return 1;
}
