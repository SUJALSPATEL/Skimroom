/**
 * Gemini CLI adapter for the shared wrap orchestrator.
 *
 * Scope for this integration: the Gemini API-key authentication path only
 * (`GEMINI_API_KEY`). Vertex AI, Google sign-in (OAuth), and Gemini Code
 * Assist are explicitly out of scope and are not detected or handled here;
 * if `GEMINI_API_KEY` is not set, Skimroom refuses to launch rather than
 * guessing at an unsupported authentication mode.
 *
 * Routing: Gemini CLI's API-key auth mode honors `GOOGLE_GEMINI_BASE_URL`
 * for the child process only, overriding the default
 * `https://generativelanguage.googleapis.com` origin. `GEMINI_API_KEY` is
 * inherited unchanged from the parent environment and is never read, logged,
 * or copied into a file.
 *
 * MCP/session configuration: see `gemini-session.ts` for why a disposable,
 * session-only home directory (via `HOME`/`USERPROFILE`) is used instead of
 * modifying `~/.gemini/settings.json` or a project `.gemini/settings.json`.
 */
import {
  createGeminiSessionFiles,
  SKIMROOM_GEMINI_MCP_SERVER_NAME,
  type GeminiSessionFiles,
} from "./gemini-session.js";
import {
  findGeminiExecutable,
  probeGeminiCommand,
  sanitizeVersionLine,
} from "./gemini.js";
import type {
  AgentAdapter,
  AgentPreflightContext,
  AgentPreflightResult,
  AgentSessionContext,
  AgentSessionResult,
} from "./adapter.js";
import { geminiAdapter as geminiProviderAdapter } from "../providers/gemini.js";

function hasValue(value: string | undefined): value is string {
  return value !== undefined && value.trim().length > 0;
}

/** Env var name the Gemini CLI honors to redirect its home directory resolution. */
function homeEnvVarName(platform: NodeJS.Platform): "USERPROFILE" | "HOME" {
  return platform === "win32" ? "USERPROFILE" : "HOME";
}

async function preflightGemini(
  context: AgentPreflightContext,
): Promise<AgentPreflightResult> {
  const { env, platform } = context;

  // ---- Step 1: Gemini CLI discovery --------------------------------------
  const executable = findGeminiExecutable({ env, platform });
  if (executable === undefined) {
    return {
      ok: false,
      errorLines: [
        "skimroom: Gemini CLI (`gemini`) was not found on PATH. Install the Gemini CLI and make sure `gemini` runs in this terminal, then try again. Gemini CLI was not launched.\n",
      ],
    };
  }
  const versionProbe = await probeGeminiCommand(executable, ["--version"], env, 5_000);
  if (versionProbe.kind !== "ok") {
    return {
      ok: false,
      errorLines: [
        `skimroom: Gemini CLI was found at ${executable.path} but could not be started (${versionProbe.reason}). Check the installation, then try again. Gemini CLI was not launched.\n`,
      ],
    };
  }
  const version = sanitizeVersionLine(versionProbe.stdout);

  // ---- Step 2: authentication (API-key mode only) ------------------------
  if (!hasValue(env["GEMINI_API_KEY"])) {
    return {
      ok: false,
      errorLines: [
        "skimroom: GEMINI_API_KEY is not set. This integration supports the Gemini API-key authentication mode only; Vertex AI and Google sign-in (OAuth) are not supported.\n",
        "  - Set GEMINI_API_KEY and try again. Skimroom never reads or sets this value itself.\n",
        "Gemini CLI was not launched.\n",
      ],
    };
  }

  return {
    ok: true,
    executable,
    version,
    authLabel: "GEMINI_API_KEY environment variable",
    notes: [
      "Gemini CLI requests for this session authenticate with the GEMINI_API_KEY environment variable; the variable is inherited unchanged and never logged or copied.",
    ],
    conflictNotes: [],
    overrides: [],
  };
}

function prepareGeminiSession(context: AgentSessionContext): AgentSessionResult {
  const { proxyUrl, mcpServer, forwardedArgs, tempRoot, optimizeToolResults, platform } =
    context;
  const created = createGeminiSessionFiles({
    ...(mcpServer === undefined
      ? {}
      : {
          mcpServer: {
            command: mcpServer.command,
            args: [...mcpServer.args],
          },
        }),
    ...(tempRoot === undefined ? {} : { tempRoot }),
  });
  if (!created.ok) {
    return { ok: false, error: created.error };
  }
  const files: GeminiSessionFiles = created.files;
  const homeVar = homeEnvVarName(platform);

  return {
    ok: true,
    args: [...forwardedArgs],
    envOverrides: {
      GOOGLE_GEMINI_BASE_URL: proxyUrl,
      [homeVar]: files.homeDirectory,
      // Some Gemini CLI versions resolve their config/settings directory via
      // GEMINI_CLI_HOME instead of (or in addition to) the OS home variable;
      // set both so session isolation holds regardless of which one a given
      // CLI version actually reads. Unused by a CLI that reads neither.
      GEMINI_CLI_HOME: files.homeDirectory,
    },
    cleanup: files.cleanup,
    modeLabel: optimizeToolResults
      ? "Function-response optimization (live)"
      : "Observe-only (no transformations)",
    preLaunchNotes: [
      `session configuration is written only to a disposable, session-only home directory (${files.homeDirectory}); the real ~/.gemini/settings.json and any project .gemini/settings.json are never read or modified.`,
      optimizeToolResults
        ? "Eligible plain-string functionResponse.response.output values may be optimized before forwarding; functionCall parts, thought/thoughtSignature fields, multimodal parts, and every unrelated request field are forwarded unchanged. Anthropic/OpenAI transformations are never applied to Gemini traffic."
        : "Gemini API requests are forwarded unchanged in observe-only mode; Anthropic/OpenAI transformations are not applied to Gemini traffic.",
      `the Skimroom MCP server is registered under the alias "${SKIMROOM_GEMINI_MCP_SERVER_NAME}" (no underscores) in the session-only settings file.`,
      "GEMINI_API_KEY is inherited unchanged from the parent environment; Skimroom never reads, logs, or copies it.",
    ],
    routingLines: [
      `Gemini CLI is started with GOOGLE_GEMINI_BASE_URL pointing at the proxy address above and ${homeVar} pointing at a disposable session-only home, so requests use HTTP/SSE streaming through the local Gemini API proxy. Skimroom does not modify your real Gemini CLI configuration and does not intercept other Gemini CLI processes.\n`,
    ],
  };
}

/** Creates the Gemini CLI agent adapter used by `skimroom wrap gemini`. */
export function createGeminiAgentAdapter(): AgentAdapter {
  return {
    id: "gemini",
    displayName: "Gemini CLI",
    providerName: "Gemini",
    provider: geminiProviderAdapter,
    supportsToolResultOptimization: true,
    preflight: preflightGemini,
    session: prepareGeminiSession,
    unsafeShimMessage: (executablePath) =>
      `skimroom: Gemini CLI at ${executablePath} is a Windows command shim and the session arguments cannot be passed through it safely. Install the native Gemini CLI executable so a native gemini.exe is on PATH. Gemini CLI was not launched.\n`,
  };
}
