/**
 * Storage configuration resolution for the Skimroom MCP server.
 *
 * The MCP server never invents a storage directory: it reads durable content
 * from an existing Skimroom store whose directory is supplied explicitly by
 * `--storage-dir` or `SKIMROOM_STORAGE_DIR`. Precedence is deterministic:
 * the CLI option wins over the environment variable.
 */
import { isAbsolute } from "node:path";

/** Environment variable used as the fallback persistent storage directory. */
export const SKIMROOM_STORAGE_DIR_ENV = "SKIMROOM_STORAGE_DIR";

/** Inputs for resolving the MCP server's persistent storage directory. */
export interface McpStorageDirectoryInput {
  /** Value of `--storage-dir`, when present. */
  readonly storageDir?: string | undefined;
  /** Environment map to consult for `SKIMROOM_STORAGE_DIR`. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

/** Where the resolved storage directory came from. */
export type McpStorageDirectorySource = "option" | "environment";

/** Result of resolving the MCP server's persistent storage directory. */
export type McpStorageDirectoryResolution =
  | {
      readonly ok: true;
      readonly directory: string;
      readonly source: McpStorageDirectorySource;
    }
  | {
      readonly ok: false;
      readonly code: "missing-storage-directory" | "invalid-storage-directory";
      readonly message: string;
    };

const MISSING_STORAGE_MESSAGE =
  "persistent storage is not configured. Pass --storage-dir <absolute-path> or set SKIMROOM_STORAGE_DIR.";
const INVALID_STORAGE_MESSAGE =
  "the persistent storage directory must be an absolute path. Pass --storage-dir <absolute-path> or set SKIMROOM_STORAGE_DIR.";

function validateAbsoluteDirectory(
  raw: string,
):
  | { readonly ok: true; readonly directory: string }
  | { readonly ok: false; readonly message: string } {
  if (raw.includes("\0") || raw.trim().length === 0 || !isAbsolute(raw)) {
    return { ok: false, message: INVALID_STORAGE_MESSAGE };
  }
  return { ok: true, directory: raw };
}

/**
 * Resolves the persistent storage directory for the MCP server.
 *
 * `--storage-dir` takes precedence over `SKIMROOM_STORAGE_DIR`. Both must name
 * an absolute path. There is no implicit default directory: when neither is
 * configured the result is an actionable `missing-storage-directory` error.
 */
export function resolveMcpStorageDirectory(
  input: McpStorageDirectoryInput = {},
): McpStorageDirectoryResolution {
  if (input.storageDir !== undefined) {
    const checked = validateAbsoluteDirectory(input.storageDir);
    if (!checked.ok) {
      return {
        ok: false,
        code: "invalid-storage-directory",
        message: checked.message,
      };
    }
    return { ok: true, directory: checked.directory, source: "option" };
  }

  const environmentValue = input.env?.[SKIMROOM_STORAGE_DIR_ENV];
  if (environmentValue === undefined || environmentValue.trim().length === 0) {
    return {
      ok: false,
      code: "missing-storage-directory",
      message: MISSING_STORAGE_MESSAGE,
    };
  }
  const checked = validateAbsoluteDirectory(environmentValue);
  if (!checked.ok) {
    return {
      ok: false,
      code: "invalid-storage-directory",
      message: checked.message,
    };
  }
  return { ok: true, directory: checked.directory, source: "environment" };
}

export const MCP_USAGE = `Usage:
  skimroom mcp <command> [options]

Commands:
  serve   Run the local MCP server over STDIO

Run "skimroom mcp serve --help" for serve options.
`;

export const MCP_SERVE_USAGE = `Usage:
  skimroom mcp serve [--storage-dir <absolute-path>]

Runs Skimroom's native local MCP server over STDIO using an existing persistent
content store. STDOUT is reserved for MCP protocol messages; diagnostics are
written to STDERR.

Options:
  --storage-dir <absolute-path>  Persistent storage directory; takes precedence
                                 over SKIMROOM_STORAGE_DIR
  --help, -h                     Show this help

Environment:
  SKIMROOM_STORAGE_DIR  Persistent storage directory used when --storage-dir
                        is omitted. There is no default storage directory.
`;
