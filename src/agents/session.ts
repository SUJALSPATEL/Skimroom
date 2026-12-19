/**
 * Session-scoped configuration files for a wrapped Claude Code process.
 *
 * Temporary files are created in a dedicated per-session directory with
 * restrictive permissions where the platform supports them. They contain no
 * credentials: only the local proxy base URL and the Skimroom MCP launch
 * command. They are always removed when the wrapped session ends.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Name of the Skimroom MCP server registered for wrapped sessions. */
export const SKIMROOM_MCP_SERVER_NAME = "skimroom";

/** Writable surface needed to create a temporary session directory. */
export interface SessionDirectoryOptions {
  /** Base directory for temporary files. Defaults to `os.tmpdir()`. */
  readonly tempRoot?: string | undefined;
  /** Prefix for the per-session directory name. */
  readonly prefix?: string | undefined;
}

/** A temporary session configuration bundle that can be removed safely. */
export interface SessionTempFiles {
  readonly directory: string;
  readonly settingsPath: string;
  readonly mcpConfigPath?: string;
  /** Removes the session directory and all files inside it. Idempotent. */
  readonly cleanup: () => void;
}

/** Creates a private per-session temporary directory. */
export function createSessionDirectory(options: SessionDirectoryOptions = {}): string {
  const directory = mkdtempSync(
    join(options.tempRoot ?? tmpdir(), options.prefix ?? "skimroom-session-"),
  );
  if (process.platform !== "win32") {
    try {
      chmodSync(directory, 0o700);
    } catch {
      // Best effort; the directory was created by mkdtemp with 0700 semantics.
    }
  }
  return directory;
}

/** Writes a file with restrictive permissions where supported. */
export function writePrivateFile(path: string, content: string): void {
  writeFileSync(path, content, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    chmodSync(path, 0o600);
  }
}

/**
 * Returns true when the value can be embedded in the generated settings JSON
 * without being altered by Claude Code's `${VAR}` expansion.
 */
function isPlainSettingValue(value: string): boolean {
  return !value.includes("${") && !value.includes("\0");
}

/** Builds the session-scoped `--settings` payload containing only routing. */
export function buildSessionSettings(
  proxyBaseUrl: string,
):
  | { readonly ok: true; readonly json: string }
  | { readonly ok: false; readonly error: string } {
  if (!isPlainSettingValue(proxyBaseUrl)) {
    return {
      ok: false,
      error: "the local proxy URL contains unsupported characters for session settings",
    };
  }
  return {
    ok: true,
    json: `${JSON.stringify({ env: { ANTHROPIC_BASE_URL: proxyBaseUrl } }, null, 2)}\n`,
  };
}

/** Builds the Skimroom MCP server entry for `--mcp-config`. */
export function buildSkimroomMcpServerEntry(
  storageDirectory: string,
  options: { readonly nodeExecutable?: string; readonly cliEntrypoint: string },
):
  | {
      readonly ok: true;
      readonly server: {
        readonly command: string;
        readonly args: readonly string[];
      };
    }
  | { readonly ok: false; readonly error: string } {
  const command = options.nodeExecutable ?? process.execPath;
  const args = [options.cliEntrypoint, "mcp", "serve", "--storage-dir", storageDirectory];
  // Claude Code expands ${VAR} in command/args; values containing that
  // sequence would be altered, so refuse rather than register a broken server.
  if (
    [command, ...args].some(
      (value) => value.includes("${") || value.includes("\0") || value.length === 0,
    )
  ) {
    return {
      ok: false,
      error:
        "the Skimroom CLI path or storage directory contains characters that cannot be passed safely to Claude Code MCP configuration",
    };
  }
  return { ok: true, server: { command, args } };
}

/** Builds the session-scoped `--mcp-config` payload. */
export function buildSessionMcpConfig(server: {
  readonly command: string;
  readonly args: readonly string[];
}): string {
  const document = {
    mcpServers: {
      [SKIMROOM_MCP_SERVER_NAME]: { command: server.command, args: [...server.args] },
    },
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * Creates the session temp directory, the routing settings file, and
 * optionally the MCP config file. On failure nothing is left behind.
 *
 * `settingsDocument` lets the wrapper merge the user's own `--settings`
 * content with the session routing override; when omitted, the settings file
 * contains only `env.ANTHROPIC_BASE_URL`. No credentials are ever added by
 * Skimroom itself.
 */
export function createSessionTempFiles(input: {
  readonly proxyBaseUrl: string;
  readonly settingsDocument?: Readonly<Record<string, unknown>> | undefined;
  readonly mcpServer?: { readonly command: string; readonly args: readonly string[] };
  readonly options?: SessionDirectoryOptions;
}):
  | { readonly ok: true; readonly files: SessionTempFiles }
  | { readonly ok: false; readonly error: string } {
  const settings = buildSessionSettings(input.proxyBaseUrl);
  if (!settings.ok) {
    return settings;
  }
  let directory: string | undefined;
  const cleanup = (): void => {
    if (directory !== undefined) {
      try {
        rmSync(directory, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 50,
        });
      } catch {
        // Best effort; the directory is under the OS temp directory.
      }
      directory = undefined;
    }
  };
  try {
    directory = createSessionDirectory(input.options);
    const settingsPath = join(directory, "settings.json");
    writePrivateFile(
      settingsPath,
      input.settingsDocument === undefined
        ? settings.json
        : `${JSON.stringify(input.settingsDocument, null, 2)}\n`,
    );
    if (input.mcpServer === undefined) {
      return {
        ok: true,
        files: { directory, settingsPath, cleanup },
      };
    }
    const mcpConfigPath = join(directory, "mcp.json");
    writePrivateFile(mcpConfigPath, buildSessionMcpConfig(input.mcpServer));
    return {
      ok: true,
      files: { directory, settingsPath, mcpConfigPath, cleanup },
    };
  } catch {
    cleanup();
    return {
      ok: false,
      error: "failed to create temporary session configuration files",
    };
  }
}
