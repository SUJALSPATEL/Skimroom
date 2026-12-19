/**
 * Claude Code adapter for the shared wrap orchestrator.
 *
 * Everything Claude-specific lives here: executable discovery, auth
 * compatibility, routing-conflict inspection, `--settings`/`--mcp-config`
 * composition, and the temporary session files. The shared lifecycle in
 * `wrap.ts` is unchanged from the original Claude-only implementation.
 */
import { readFileSync } from "node:fs";

import {
  classifyGatewayAuth,
  detectEnvironmentConflicts,
  inspectManagedSettings,
  inspectUserSettings,
  type RoutingConflict,
  type RoutingNote,
} from "./auth.js";
import {
  findClaudeExecutable,
  probeClaudeCommand,
  readClaudeAuthStatus,
  sanitizeVersionLine,
  type ClaudeExecutable,
} from "./claude.js";
import { createSessionTempFiles, type SessionTempFiles } from "./session.js";
import type {
  AgentAdapter,
  AgentPreflightContext,
  AgentPreflightResult,
  AgentSessionContext,
  AgentSessionResult,
} from "./adapter.js";
import { anthropicAdapter } from "../providers/anthropic.js";

/** Env key name patterns whose values are credentials and never copied. */
const CREDENTIAL_KEY_PATTERN =
  /(?:API_KEY|AUTH_TOKEN|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|_KEY$|PRIVATE_KEY)/i;

function isCredentialSettingKey(name: string): boolean {
  return CREDENTIAL_KEY_PATTERN.test(name);
}

interface UserSettingsComposition {
  readonly ok: true;
  readonly document: Readonly<Record<string, unknown>>;
  /** Names of credential-bearing `env` keys that were not copied. */
  readonly strippedCredentialKeys: readonly string[];
}
interface UserSettingsError {
  readonly ok: false;
  readonly error: string;
}

/**
 * Merges the user's own inline `--settings` arguments and `--settings <file>`
 * documents with the session routing override. The session `env` object is
 * layered over every user `env` object so `ANTHROPIC_BASE_URL` always points
 * at this session's local proxy.
 *
 * Credential-bearing `env` keys in user settings (for example
 * `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`) are deliberately not copied
 * into the temporary session file. The wrapped child inherits the parent's
 * environment, so credentials already set there remain available unchanged;
 * refusing to duplicate them keeps the promise that temporary configuration
 * contains no credentials.
 */
function composeUserSettings(
  claudeArgs: readonly string[],
  sessionBaseUrl: string,
): UserSettingsComposition | UserSettingsError {
  const parts: Record<string, unknown>[] = [];
  for (let index = 0; index < claudeArgs.length; index += 1) {
    const argument = claudeArgs[index];
    if (
      argument !== "--settings" &&
      argument !== "--settings=" &&
      !argument?.startsWith("--settings=")
    ) {
      continue;
    }
    let raw: string | undefined;
    if (argument === "--settings") {
      raw = claudeArgs[index + 1];
      index += 1;
    } else if (argument.startsWith("--settings=")) {
      raw = argument.slice("--settings=".length);
    }
    if (raw === undefined || raw.trim().length === 0) {
      return {
        ok: false,
        error: "the user --settings argument is missing its value",
      };
    }
    const trimmed = raw.trim();
    let text: string;
    let sourceLabel: string;
    if (trimmed.startsWith("{")) {
      text = trimmed;
      sourceLabel = "inline --settings JSON";
    } else {
      try {
        text = readFileSync(raw, "utf8");
      } catch {
        return {
          ok: false,
          error: `the user --settings file "${raw}" could not be read`,
        };
      }
      sourceLabel = `--settings file "${raw}"`;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return {
        ok: false,
        error: `the user ${sourceLabel} is not valid JSON`,
      };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {
        ok: false,
        error: `the user ${sourceLabel} must contain a JSON object`,
      };
    }
    parts.push(parsed as Record<string, unknown>);
  }

  const merged: Record<string, unknown> = {};
  const mergedEnv: Record<string, unknown> = {};
  const strippedCredentials = new Set<string>();
  for (const part of parts) {
    for (const [key, value] of Object.entries(part)) {
      if (key === "env") {
        if (typeof value === "object" && value !== null && !Array.isArray(value)) {
          for (const [envKey, envValue] of Object.entries(
            value as Record<string, unknown>,
          )) {
            if (isCredentialSettingKey(envKey)) {
              strippedCredentials.add(envKey);
              continue;
            }
            mergedEnv[envKey] = envValue;
          }
        }
        continue;
      }
      merged[key] = value;
    }
  }
  mergedEnv["ANTHROPIC_BASE_URL"] = sessionBaseUrl;
  merged["env"] = mergedEnv;
  return {
    ok: true,
    document: merged,
    strippedCredentialKeys: [...strippedCredentials].sort(),
  };
}

interface ClaudeInvocation {
  /** Claude arguments with user `--settings`/`--mcp-config` entries removed. */
  readonly remainingArgs: readonly string[];
  /** User-provided `--mcp-config` values, in original order. */
  readonly userMcpConfigs: readonly string[];
}

function looksLikeMcpSource(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.startsWith("{")) {
    return true;
  }
  return /\.json$/i.test(trimmed) || value.includes("/") || value.includes("\\");
}

/**
 * Extracts the user's `--settings` and `--mcp-config` arguments so Skimroom
 * can compose them into its single session values. All other Claude arguments
 * are left untouched and in order. Flags stop value collection for
 * `--mcp-config`; a magnetic positional argument right after `--mcp-config`
 * is treated as an MCP source only when it looks like a file path or inline
 * JSON, so a prompt is never misclassified.
 */
function splitClaudeInvocation(
  claudeArgs: readonly string[],
):
  | { readonly ok: true; readonly invocation: ClaudeInvocation }
  | { readonly ok: false; readonly error: string } {
  const remaining: string[] = [];
  const mcpConfigs: string[] = [];
  let sawSettings = false;
  for (let index = 0; index < claudeArgs.length; index += 1) {
    const argument = claudeArgs[index];
    if (argument === "--settings") {
      const value = claudeArgs[index + 1];
      if (value === undefined) {
        return { ok: false, error: "--settings requires a value" };
      }
      if (sawSettings) {
        return {
          ok: false,
          error:
            "multiple user --settings arguments were supplied; pass a single settings file or inline JSON object so Skimroom can compose it safely",
        };
      }
      sawSettings = true;
      index += 1;
    } else if (argument?.startsWith("--settings=")) {
      if (sawSettings) {
        return {
          ok: false,
          error:
            "multiple user --settings arguments were supplied; pass a single settings file or inline JSON object so Skimroom can compose it safely",
        };
      }
      sawSettings = true;
    } else if (argument === "--mcp-config") {
      const start = index + 1;
      let cursor = start;
      let added = 0;
      while (cursor < claudeArgs.length) {
        const value = claudeArgs[cursor];
        if (value === undefined || value.startsWith("-")) {
          break;
        }
        if (!looksLikeMcpSource(value)) {
          return {
            ok: false,
            error: `the value "${value}" after --mcp-config does not look like an MCP config file or inline JSON; Skimroom cannot compose it safely with the session MCP registration`,
          };
        }
        mcpConfigs.push(value);
        added += 1;
        cursor += 1;
        continue;
      }
      if (added === 0) {
        return { ok: false, error: "--mcp-config requires at least one value" };
      }
      index = cursor - 1;
    } else if (argument === "--mcp-config=" || argument?.startsWith("--mcp-config=")) {
      const value = argument.slice("--mcp-config=".length);
      if (value.length === 0) {
        return { ok: false, error: "--mcp-config requires a value" };
      }
      mcpConfigs.push(value);
    } else {
      remaining.push(argument ?? "");
    }
  }
  return {
    ok: true,
    invocation: { remainingArgs: remaining, userMcpConfigs: mcpConfigs },
  };
}

/**
 * Builds the final Claude Code argument list: Skimroom's single session
 * `--settings` and (when available) `--mcp-config` values come first, then
 * the user's remaining arguments unchanged and in order. User-supplied
 * `--mcp-config` values are listed after Skimroom's session file in the same
 * `--mcp-config` flag. `--strict-mcp-config` is never added.
 */
export function buildClaudeSessionArgs(input: {
  readonly sessionSettingsPath: string;
  readonly sessionMcpConfigPath?: string | undefined;
  readonly userMcpConfigs: readonly string[];
  readonly remainingArgs: readonly string[];
}): readonly string[] {
  const mcpValues = [
    ...(input.sessionMcpConfigPath === undefined ? [] : [input.sessionMcpConfigPath]),
    ...input.userMcpConfigs,
  ];
  return [
    "--settings",
    input.sessionSettingsPath,
    ...(mcpValues.length === 0 ? [] : ["--mcp-config", ...mcpValues]),
    ...input.remainingArgs,
  ];
}

function conflictLines(conflict: RoutingConflict): readonly string[] {
  return [
    `  - ${conflict.message}\n`,
    ...conflict.guidance.map((line) => `    ${line}\n`),
  ];
}

async function preflightClaude(
  context: AgentPreflightContext,
): Promise<AgentPreflightResult> {
  const { env, cwd, platform, overrideBaseUrl } = context;

  // ---- Step 1: Claude Code discovery ------------------------------------
  const executable: ClaudeExecutable | undefined = findClaudeExecutable({
    env,
    platform,
  });
  if (executable === undefined) {
    return {
      ok: false,
      errorLines: [
        "skimroom: Claude Code CLI (`claude`) was not found on PATH. Install Claude Code and make sure `claude` runs in this terminal, then try again. Claude Code was not launched.\n",
      ],
    };
  }
  const versionProbe = await probeClaudeCommand(executable, ["--version"], env, 5_000);
  if (versionProbe.kind !== "ok") {
    return {
      ok: false,
      errorLines: [
        `skimroom: Claude Code was found at ${executable.path} but could not be started (${versionProbe.reason}). Check the installation, then try again. Claude Code was not launched.\n`,
      ],
    };
  }
  const version = sanitizeVersionLine(versionProbe.stdout);

  // ---- Step 2: authentication compatibility ------------------------------
  const authStatus = await readClaudeAuthStatus(executable, env, 10_000);
  const auth = classifyGatewayAuth(env, authStatus);
  if (auth.kind === "incompatible") {
    return {
      ok: false,
      errorLines: [
        "skimroom: authentication is not compatible with gateway routing.\n",
        `${auth.summary}\n`,
        ...auth.guidance.map((line) => `  - ${line}\n`),
        "Claude Code was not launched.\n",
      ],
    };
  }

  // ---- Step 3: routing conflicts -----------------------------------------
  const envConflicts = detectEnvironmentConflicts(env);
  const managed = inspectManagedSettings(env, platform);
  const userSettings = inspectUserSettings(env, cwd);
  const allConflicts: RoutingConflict[] = [
    ...envConflicts,
    ...managed.conflicts,
    ...userSettings.conflicts,
  ];
  const allNotes: RoutingNote[] = [...managed.notes, ...userSettings.notes];
  const unresolved = allConflicts.filter(
    (conflict) => !(conflict.overridable && overrideBaseUrl),
  );
  if (unresolved.length > 0) {
    return {
      ok: false,
      errorLines: [
        "skimroom: Claude Code routing configuration conflicts with this wrapper:\n",
        ...unresolved.flatMap((conflict) => conflictLines(conflict)),
        "Claude Code was not launched.\n",
      ],
    };
  }
  const overridden = allConflicts.filter(
    (conflict) => conflict.overridable && overrideBaseUrl,
  );

  return {
    ok: true,
    executable,
    version,
    authLabel: auth.label,
    notes: auth.notes,
    conflictNotes: allNotes.map((note) => note.message),
    overrides: overridden.map((conflict) => conflict.message),
  };
}

function prepareClaudeSession(context: AgentSessionContext): AgentSessionResult {
  const { proxyUrl, mcpServer, forwardedArgs, tempRoot, optimizeToolResults } = context;
  const split = splitClaudeInvocation(forwardedArgs);
  if (!split.ok) {
    return { ok: false, error: split.error };
  }
  const settingsComposition = composeUserSettings(forwardedArgs, proxyUrl);
  if (!settingsComposition.ok) {
    return { ok: false, error: settingsComposition.error };
  }
  const created = createSessionTempFiles({
    proxyBaseUrl: proxyUrl,
    settingsDocument: settingsComposition.document,
    ...(mcpServer === undefined ? {} : { mcpServer }),
    ...(tempRoot === undefined ? {} : { options: { tempRoot } }),
  });
  if (!created.ok) {
    return { ok: false, error: created.error };
  }
  const tempFiles: SessionTempFiles = created.files;
  const args = buildClaudeSessionArgs({
    sessionSettingsPath: tempFiles.settingsPath,
    ...(tempFiles.mcpConfigPath === undefined
      ? {}
      : { sessionMcpConfigPath: tempFiles.mcpConfigPath }),
    userMcpConfigs: split.invocation.userMcpConfigs,
    remainingArgs: split.invocation.remainingArgs,
  });
  const preLaunchNotes: string[] = [];
  if (settingsComposition.strippedCredentialKeys.length > 0) {
    preLaunchNotes.push(
      `credential settings (${settingsComposition.strippedCredentialKeys.join(", ")}) from the user --settings were not copied into the temporary session settings file; credentials already in the environment are inherited unchanged.`,
    );
  }
  return {
    ok: true,
    args,
    envOverrides: { ANTHROPIC_BASE_URL: proxyUrl },
    cleanup: tempFiles.cleanup,
    modeLabel: optimizeToolResults
      ? "Tool-result optimization (live)"
      : "Observe-only (no transformations)",
    preLaunchNotes,
    routingLines: [
      'Verify routing inside Claude Code with /status: the "Anthropic base URL" line should show ' +
        "the proxy address above, and the auth line should name Auth token, API key, or " +
        "apiKeyHelper rather than a subscription Login method. Skimroom cannot claim the proxy " +
        "is in use without that check.\n",
    ],
  };
}

/** Creates the Claude Code agent adapter used by `skimroom wrap claude`. */
export function createClaudeAdapter(): AgentAdapter {
  return {
    id: "claude",
    displayName: "Claude Code",
    providerName: "Anthropic",
    provider: anthropicAdapter,
    supportsToolResultOptimization: true,
    preflight: preflightClaude,
    session: prepareClaudeSession,
    unsafeShimMessage: (executablePath) =>
      `skimroom: Claude Code at ${executablePath} is a Windows command shim and the session arguments cannot be passed through it safely. Install the native Claude Code executable so a native claude.exe is on PATH. Claude Code was not launched.\n`,
  };
}
