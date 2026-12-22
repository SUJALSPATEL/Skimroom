/**
 * Codex adapter for the shared wrap orchestrator.
 *
 * Codex-specific behavior: CLI discovery, version compatibility, existing
 * authentication inspection (never reading auth.json), provider/MCP conflict
 * detection, and session-scoped configuration passed entirely through
 * `-c`/`--config` overrides so no Codex configuration file is modified.
 *
 * The provider strategy is a session-scoped custom provider named `skimroom`
 * (`wire_api = "responses"`, `supports_websockets = false`) selected with
 * `model_provider="skimroom"`. The built-in OpenAI provider is not used for
 * wrapping because Codex 0.172.0 still attempts WebSocket transport against
 * `openai_base_url` and no WebSocket proxy is implemented.
 */
import { statSync } from "node:fs";

import type {
  AgentAdapter,
  AgentMcpServer,
  AgentPreflightContext,
  AgentPreflightResult,
  AgentSessionContext,
  AgentSessionResult,
} from "./adapter.js";
import {
  findCodexExecutable,
  isSupportedCodexVersion,
  MINIMUM_CODEX_VERSION_LABEL,
  parseCodexVersion,
  probeCodexCommand,
  readCodexLoginStatus,
  type CodexLoginStatusResult,
} from "./codex.js";
import {
  inspectCodexConfiguration,
  resolveCodexHome,
  SKIMROOM_CODEX_PROVIDER_ID,
  type CodexConfigConflict,
} from "./codex-config.js";
import { openAiAdapter } from "../providers/openai.js";

function hasValue(value: string | undefined): value is string {
  return value !== undefined && value.trim().length > 0;
}

/** Authentication plan for the session-scoped Codex provider. */
export interface CodexAuthPlan {
  /**
   * `stored-login` uses Codex's existing stored sign-in via
   * `requires_openai_auth = true`; `env-key` names an API-key environment
   * variable through `env_key`.
   */
  readonly mode: "stored-login" | "env-key";
  readonly envKey?: "OPENAI_API_KEY" | "CODEX_API_KEY";
  /** Short description shown in the authentication line before launch. */
  readonly label: string;
  /** The live API rejected this kind of credential when it was tested. */
  readonly likelyRejected?: boolean;
  /** Non-secret notes printed before launch. */
  readonly notes: readonly string[];
}

/** What a live test of a ChatGPT sign-in through the proxy showed. */
export const CHATGPT_SIGN_IN_REJECTED =
  "In a live test, the OpenAI API rejected a ChatGPT sign-in sent through the local proxy (401, missing scope api.responses.write), so expect requests in this session to fail. To use Skimroom with Codex, use an OpenAI API key, which is billed separately from a ChatGPT plan. A stored sign-in takes precedence over OPENAI_API_KEY, so set a separate CODEX_HOME as well. Skimroom will not switch modes or run login/logout.";

/** Result of selecting a compatible Codex authentication mode. */
export type CodexAuthPlanResult =
  | { readonly ok: true; readonly plan: CodexAuthPlan }
  | { readonly ok: false; readonly errorLines: readonly string[] };

/**
 * Selects how the session-scoped provider authenticates without modifying
 * credentials or changing billing mode. Stored Codex sign-in takes precedence
 * (preserving the user's existing authentication state); when no stored login
 * exists, an API-key environment variable is referenced by `env_key`.
 */
export function planCodexAuth(
  env: Readonly<Record<string, string | undefined>>,
  loginStatus: CodexLoginStatusResult,
): CodexAuthPlanResult {
  const openAiKey = hasValue(env["OPENAI_API_KEY"]);
  const codexKey = hasValue(env["CODEX_API_KEY"]);
  const accessToken = hasValue(env["CODEX_ACCESS_TOKEN"]);

  if (loginStatus.kind === "ok" && loginStatus.status === "chatgpt") {
    const notes = [
      "Codex is signed in with ChatGPT; Skimroom preserves the existing stored sign-in (auth.json is never read or copied) and does not change your authentication or billing mode.",
      CHATGPT_SIGN_IN_REJECTED,
    ];
    if (openAiKey || codexKey) {
      notes.push(
        "OPENAI_API_KEY/CODEX_API_KEY are also set in the environment; the session provider uses the existing stored Codex sign-in instead of those variables.",
      );
    }
    if (accessToken) {
      notes.push(
        "CODEX_ACCESS_TOKEN is set in the environment; the session provider uses the existing stored Codex sign-in instead.",
      );
    }
    return {
      ok: true,
      plan: {
        mode: "stored-login",
        label: "Stored Codex sign-in (ChatGPT)",
        likelyRejected: true,
        notes,
      },
    };
  }

  if (loginStatus.kind === "ok" && loginStatus.status === "api-key") {
    const notes = [
      "Codex has a stored API key; Skimroom preserves that existing stored authentication (auth.json is never read or copied).",
    ];
    if (openAiKey || codexKey) {
      notes.push(
        "OPENAI_API_KEY/CODEX_API_KEY are also set in the environment; the session provider uses the existing stored Codex credential instead of those variables.",
      );
    }
    if (accessToken) {
      notes.push(
        "CODEX_ACCESS_TOKEN is set in the environment; the session provider uses the existing stored Codex credential instead.",
      );
    }
    return {
      ok: true,
      plan: {
        mode: "stored-login",
        label: "Stored Codex API key",
        notes,
      },
    };
  }

  const statusNotes: string[] = [];
  if (loginStatus.kind === "unavailable") {
    statusNotes.push(
      `Codex login status could not be read (${loginStatus.reason}); the session provider will use an environment API key instead.`,
    );
  } else if (loginStatus.status === "unknown") {
    statusNotes.push(
      "Codex login status returned an unrecognized response; the session provider will use an environment API key instead.",
    );
  }

  if (openAiKey) {
    const notes = [
      "Codex requests for this session authenticate with the OPENAI_API_KEY environment variable; the variable is inherited unchanged and never logged or copied.",
      ...statusNotes,
    ];
    if (codexKey) {
      notes.push(
        "Both OPENAI_API_KEY and CODEX_API_KEY are set; OPENAI_API_KEY is used for this session.",
      );
    }
    if (accessToken) {
      notes.push(
        "CODEX_ACCESS_TOKEN is also set; this session uses OPENAI_API_KEY through the configured env_key instead.",
      );
    }
    return {
      ok: true,
      plan: {
        mode: "env-key",
        envKey: "OPENAI_API_KEY",
        label: "OPENAI_API_KEY environment variable",
        notes,
      },
    };
  }

  if (codexKey) {
    const notes = [
      "Codex requests for this session authenticate with the CODEX_API_KEY environment variable; the variable is inherited unchanged and never logged or copied.",
      ...statusNotes,
    ];
    if (accessToken) {
      notes.push(
        "CODEX_ACCESS_TOKEN is also set; this session uses CODEX_API_KEY through the configured env_key instead.",
      );
    }
    return {
      ok: true,
      plan: {
        mode: "env-key",
        envKey: "CODEX_API_KEY",
        label: "CODEX_API_KEY environment variable",
        notes,
      },
    };
  }

  if (accessToken) {
    return {
      ok: false,
      errorLines: [
        "skimroom: CODEX_ACCESS_TOKEN is set, but Codex has no stored login and Skimroom cannot verify that Codex attaches CODEX_ACCESS_TOKEN to custom-provider requests.\n",
        "  - Run `codex login` yourself (Skimroom never runs login or logout), or set OPENAI_API_KEY or CODEX_API_KEY for API-key authentication, then try again.\n",
        "Codex was not launched.\n",
      ],
    };
  }

  const loginUnavailableNote =
    loginStatus.kind === "unavailable"
      ? ` (login status probe: ${loginStatus.reason})`
      : "";
  return {
    ok: false,
    errorLines: [
      `skimroom: Codex has no stored login and neither OPENAI_API_KEY nor CODEX_API_KEY is set${loginUnavailableNote}.\n`,
      "  - Run `codex login` yourself (Skimroom never runs login or logout), or set OPENAI_API_KEY or CODEX_API_KEY for API-key authentication, then try again.\n",
      "  - Skimroom preserves your existing authentication state and never switches authentication or billing modes.\n",
      "Codex was not launched.\n",
    ],
  };
}

/** Encodes a string as a TOML basic string (valid for `-c` override values). */
export function tomlBasicString(value: string): string {
  return JSON.stringify(value);
}

/** Builds the inline TOML table for the session-scoped `skimroom` provider. */
export function buildCodexProviderTable(proxyUrl: string, auth: CodexAuthPlan): string {
  const baseUrl = `${proxyUrl.replace(/\/+$/, "")}/v1`;
  const fields = [
    `name = ${tomlBasicString("Skimroom")}`,
    `base_url = ${tomlBasicString(baseUrl)}`,
    'wire_api = "responses"',
    "supports_websockets = false",
  ];
  if (auth.mode === "stored-login") {
    fields.push("requires_openai_auth = true");
  } else {
    fields.push(`env_key = ${tomlBasicString(auth.envKey ?? "OPENAI_API_KEY")}`);
  }
  return `{ ${fields.join(", ")} }`;
}

/** Builds the inline TOML table for the session-scoped Skimroom MCP server. */
export function buildCodexMcpTable(server: AgentMcpServer): string {
  const args = server.args.map((argument) => tomlBasicString(argument)).join(", ");
  return `{ command = ${tomlBasicString(server.command)}, args = [${args}] }`;
}

/**
 * Builds the final Codex argument list: session-scoped provider and MCP
 * overrides first, then the user's forwarded arguments unchanged and in
 * order.
 */
export function buildCodexSessionArgs(input: {
  readonly proxyUrl: string;
  readonly auth: CodexAuthPlan;
  readonly mcpServer?: AgentMcpServer | undefined;
  readonly forwardedArgs: readonly string[];
}): readonly string[] {
  const args: string[] = [
    "-c",
    `model_providers.${SKIMROOM_CODEX_PROVIDER_ID}=${buildCodexProviderTable(input.proxyUrl, input.auth)}`,
    "-c",
    `model_provider=${tomlBasicString(SKIMROOM_CODEX_PROVIDER_ID)}`,
  ];
  if (input.mcpServer !== undefined) {
    args.push("-c", `mcp_servers.skimroom=${buildCodexMcpTable(input.mcpServer)}`);
  }
  args.push(...input.forwardedArgs);
  return args;
}

function conflictLines(conflict: CodexConfigConflict): readonly string[] {
  return [
    `  - ${conflict.message}\n`,
    ...conflict.guidance.map((line) => `    ${line}\n`),
  ];
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isCodexAuthPlan(value: unknown): value is CodexAuthPlan {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    (record["mode"] === "stored-login" || record["mode"] === "env-key") &&
    typeof record["label"] === "string" &&
    Array.isArray(record["notes"])
  );
}

async function preflightCodex(
  context: AgentPreflightContext,
): Promise<AgentPreflightResult> {
  const { env, cwd, platform, overrideProvider, forwardedArgs, storageRequested } =
    context;

  // ---- Step 1: Codex discovery -------------------------------------------
  const executable = findCodexExecutable({ env, platform });
  if (executable === undefined) {
    return {
      ok: false,
      errorLines: [
        "skimroom: Codex CLI (`codex`) was not found on PATH. Install Codex and make sure `codex` runs in this terminal, then try again. Codex was not launched.\n",
      ],
    };
  }
  const versionProbe = await probeCodexCommand(executable, ["--version"], env, 5_000);
  if (versionProbe.kind !== "ok") {
    return {
      ok: false,
      errorLines: [
        `skimroom: Codex was found at ${executable.path} but could not be started (${versionProbe.reason}). Check the installation, then try again. Codex was not launched.\n`,
      ],
    };
  }
  const version = parseCodexVersion(versionProbe.stdout);
  if (version !== undefined && !isSupportedCodexVersion(version)) {
    return {
      ok: false,
      errorLines: [
        `skimroom: Codex at ${executable.path} reports version ${version.label}, which is older than the minimum supported version (${MINIMUM_CODEX_VERSION_LABEL}). Upgrade Codex, then try again. Codex was not launched.\n`,
      ],
    };
  }
  const versionNotes: string[] = [];
  if (version === undefined) {
    versionNotes.push(
      "the installed Codex version could not be parsed from `codex --version`; compatibility with session configuration overrides could not be verified.",
    );
  }

  // ---- Step 2: CODEX_HOME availability and authentication ----------------
  const codexHome = resolveCodexHome(env, platform);
  if (hasValue(env["CODEX_HOME"]) && !isDirectory(codexHome)) {
    return {
      ok: false,
      errorLines: [
        `skimroom: CODEX_HOME is set to ${codexHome}, but that directory does not exist. Codex refuses to start with a missing CODEX_HOME; create the directory or unset CODEX_HOME, then try again. Codex was not launched.\n`,
      ],
    };
  }
  const loginStatus = await readCodexLoginStatus(executable, env, 10_000);
  const authPlan = planCodexAuth(env, loginStatus);
  if (!authPlan.ok) {
    return { ok: false, errorLines: authPlan.errorLines };
  }

  // ---- Step 3: provider and MCP configuration conflicts ------------------
  const inspection = inspectCodexConfiguration({
    env,
    cwd,
    platform,
    forwardedArgs,
    storageRequested,
  });
  const unresolved = inspection.conflicts.filter(
    (conflict) => !(conflict.overridable && overrideProvider),
  );
  if (unresolved.length > 0) {
    return {
      ok: false,
      errorLines: [
        "skimroom: Codex provider configuration conflicts with this wrapper:\n",
        ...unresolved.flatMap((conflict) => conflictLines(conflict)),
        "Codex was not launched.\n",
      ],
    };
  }
  const overridden = inspection.conflicts.filter(
    (conflict) => conflict.overridable && overrideProvider,
  );

  return {
    ok: true,
    executable,
    version: version?.label,
    authLabel: authPlan.plan.label,
    authLikelyRejected: authPlan.plan.likelyRejected === true,
    notes: [...versionNotes, ...authPlan.plan.notes],
    conflictNotes: inspection.notes.map((note) => note.message),
    overrides: overridden.map((conflict) => conflict.message),
    sessionState: { auth: authPlan.plan },
  };
}

function prepareCodexSession(context: AgentSessionContext): AgentSessionResult {
  const { proxyUrl, mcpServer, forwardedArgs, sessionState, optimizeToolResults } =
    context;
  const state =
    typeof sessionState === "object" && sessionState !== null
      ? (sessionState as { auth?: unknown })
      : undefined;
  const auth = state?.auth;
  if (!isCodexAuthPlan(auth)) {
    return { ok: false, error: "the Codex authentication plan was not established" };
  }
  const args = buildCodexSessionArgs({
    proxyUrl,
    auth,
    ...(mcpServer === undefined ? {} : { mcpServer }),
    forwardedArgs,
  });
  const preLaunchNotes: string[] = [
    "session configuration is passed to Codex only through -c/--config overrides; CODEX_HOME, ~/.codex/config.toml, project .codex/config.toml, existing MCP servers, and shell profiles are not modified.",
    optimizeToolResults
      ? "Eligible plain-string function_call_output values on Responses API requests may be optimized before forwarding; every other item type, array-valued output, and unrelated request field is forwarded unchanged. Anthropic tool-result transformations are never applied to Codex traffic."
      : "OpenAI Responses API requests are forwarded unchanged in observe-only mode; Anthropic tool-result transformations are not applied to Codex traffic.",
  ];
  if (auth.mode === "env-key") {
    preLaunchNotes.push(
      `Codex requests authenticate through the ${auth.envKey ?? "OPENAI_API_KEY"} environment variable referenced by the session provider; Skimroom does not read or copy the value.`,
    );
  } else {
    preLaunchNotes.push(
      "Codex requests use the existing stored sign-in through requires_openai_auth; Skimroom does not read, print, or copy auth.json.",
    );
  }
  return {
    ok: true,
    args,
    cleanup: () => undefined,
    modeLabel: optimizeToolResults
      ? "Function-output optimization (live)"
      : "Observe-only (no transformations)",
    preLaunchNotes,
    routingLines: [
      'Codex is started with a session-only model provider ("skimroom") pointing at the proxy address above and supports_websockets=false, so requests use HTTP streaming through the local Responses API proxy. Existing model, approval, and sandbox settings are preserved; forwarded arguments follow the session overrides unchanged. Skimroom does not modify Codex configuration files and does not intercept other Codex processes.\n',
    ],
  };
}

/** Creates the Codex agent adapter used by `skimroom wrap codex`. */
export function createCodexAdapter(): AgentAdapter {
  return {
    id: "codex",
    displayName: "Codex",
    providerName: "OpenAI",
    provider: openAiAdapter,
    supportsToolResultOptimization: true,
    preflight: preflightCodex,
    session: prepareCodexSession,
    unsafeShimMessage: (executablePath) =>
      `skimroom: Codex at ${executablePath} is a Windows command shim and the session arguments cannot be passed through it safely. Install the native Codex executable so a native codex.exe is on PATH. Codex was not launched.\n`,
  };
}
