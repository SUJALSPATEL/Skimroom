/**
 * Static (non-intrusive) integration status for the dashboard's Integrations
 * page. Deliberately cheap: only PATH discovery (a sync directory stat, no
 * process spawn) and environment-variable *presence* checks (never values).
 * This module never spawns a `--version` probe, never reads credential
 * files, and never claims verified connectivity -- only installation and
 * configuration presence, which is all that can be known without contacting
 * a live upstream.
 */
import { findClaudeExecutable } from "../agents/claude.js";
import { findCodexExecutable } from "../agents/codex.js";
import { findGeminiExecutable } from "../agents/gemini.js";

/** One agent/provider integration's static status. */
export interface IntegrationStatus {
  readonly id: "claude" | "codex" | "gemini";
  readonly displayName: string;
  readonly providerName: string;
  readonly supported: true;
  readonly cliInstalled: boolean;
  readonly wrapperAvailable: boolean;
  readonly credentialConfigured: boolean | "unknown";
  readonly connectivityVerified: false;
  readonly knownLimitations: readonly string[];
}

function hasValue(value: string | undefined): boolean {
  return value !== undefined && value.trim().length > 0;
}

/** Builds static integration status for all three supported agents. */
export function computeIntegrationStatuses(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): readonly IntegrationStatus[] {
  const claudeInstalled = findClaudeExecutable({ env, platform }) !== undefined;
  const codexInstalled = findCodexExecutable({ env, platform }) !== undefined;
  const geminiInstalled = findGeminiExecutable({ env, platform }) !== undefined;

  return [
    {
      id: "claude",
      displayName: "Claude Code",
      providerName: "Anthropic",
      supported: true,
      cliInstalled: claudeInstalled,
      wrapperAvailable: true,
      credentialConfigured:
        hasValue(env["ANTHROPIC_API_KEY"]) || hasValue(env["ANTHROPIC_AUTH_TOKEN"])
          ? true
          : "unknown",
      connectivityVerified: false,
      knownLimitations: [
        "A subscription-only login is not usable for gateway routing; an API key or auth token is required.",
      ],
    },
    {
      id: "codex",
      displayName: "Codex CLI",
      providerName: "OpenAI",
      supported: true,
      cliInstalled: codexInstalled,
      wrapperAvailable: true,
      credentialConfigured:
        hasValue(env["OPENAI_API_KEY"]) || hasValue(env["CODEX_API_KEY"])
          ? true
          : "unknown",
      connectivityVerified: false,
      knownLimitations: [
        "custom_tool_call_output (Codex's default shell/MCP execution path) is not yet optimized; only function_call_output is.",
        "ChatGPT-subscription authentication forwarding is preserved but not request-level verified.",
      ],
    },
    {
      id: "gemini",
      displayName: "Gemini CLI",
      providerName: "Gemini",
      supported: true,
      cliInstalled: geminiInstalled,
      wrapperAvailable: true,
      credentialConfigured: hasValue(env["GEMINI_API_KEY"]) ? true : "unknown",
      connectivityVerified: false,
      knownLimitations: [
        "API-key authentication only; Vertex AI, Google sign-in (OAuth), and Gemini Code Assist are not supported.",
        "Session isolation and routing env vars are not verified against every real Gemini CLI version.",
      ],
    },
  ];
}
