/**
 * Session-scoped configuration for a wrapped Gemini CLI process.
 *
 * The Gemini CLI resolves its settings and `mcpServers` configuration from
 * `~/.gemini/settings.json` (and a project-local `.gemini/settings.json`,
 * which Skimroom never touches). To register the Skimroom MCP server and
 * disable telemetry/auto-update for the session without modifying the real
 * user or project settings files, Skimroom points the child process at a
 * private, disposable home directory for the duration of the session only
 * (via `HOME`/`USERPROFILE`, the same mechanism the CLI uses to find its own
 * settings) containing a session-only `.gemini/settings.json`.
 *
 * This directory never contains credentials: `GEMINI_API_KEY` is inherited
 * unchanged from the parent environment and is never written to a file here.
 * The directory and every file inside it are removed when the session ends.
 */
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { createSessionDirectory, writePrivateFile } from "./session.js";

/** Name of the Skimroom MCP server registered for wrapped Gemini sessions. */
export const SKIMROOM_GEMINI_MCP_SERVER_NAME = "skimroom-mcp";

/** A temporary session configuration bundle that can be removed safely. */
export interface GeminiSessionFiles {
  readonly homeDirectory: string;
  readonly settingsPath: string;
  /** Removes the session directory and all files inside it. Idempotent. */
  readonly cleanup: () => void;
}

/** Builds the session-only `.gemini/settings.json` document. */
export function buildGeminiSessionSettings(mcpServer?: {
  readonly command: string;
  readonly args: readonly string[];
}): Record<string, unknown> {
  const document: Record<string, unknown> = {
    // Session-only diagnostics hygiene; never written to the user's real
    // settings files.
    telemetry: { enabled: false },
    usageStatisticsEnabled: false,
  };
  if (mcpServer !== undefined) {
    document["mcpServers"] = {
      [SKIMROOM_GEMINI_MCP_SERVER_NAME]: {
        command: mcpServer.command,
        args: [...mcpServer.args],
      },
    };
  }
  return document;
}

/**
 * Creates the session temp home directory and its `.gemini/settings.json`.
 * On failure nothing is left behind.
 */
export function createGeminiSessionFiles(input: {
  readonly mcpServer?: { readonly command: string; readonly args: readonly string[] };
  readonly tempRoot?: string | undefined;
}):
  | { readonly ok: true; readonly files: GeminiSessionFiles }
  | { readonly ok: false; readonly error: string } {
  let homeDirectory: string | undefined;
  const cleanup = (): void => {
    if (homeDirectory !== undefined) {
      try {
        rmSync(homeDirectory, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 50,
        });
      } catch {
        // Best effort; the directory is under the OS temp directory.
      }
      homeDirectory = undefined;
    }
  };
  try {
    homeDirectory = createSessionDirectory({
      ...(input.tempRoot === undefined ? {} : { tempRoot: input.tempRoot }),
      prefix: "skimroom-gemini-home-",
    });
    const geminiDir = join(homeDirectory, ".gemini");
    mkdirSync(geminiDir, { recursive: true });
    const settingsPath = join(geminiDir, "settings.json");
    const document = buildGeminiSessionSettings(input.mcpServer);
    writePrivateFile(settingsPath, `${JSON.stringify(document, null, 2)}\n`);
    return { ok: true, files: { homeDirectory, settingsPath, cleanup } };
  } catch {
    cleanup();
    return {
      ok: false,
      error: "failed to create temporary session configuration files",
    };
  }
}
