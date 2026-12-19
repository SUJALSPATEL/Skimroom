/**
 * Authentication and provider-routing compatibility checks for wrapping
 * Claude Code behind the local Skimroom proxy.
 *
 * Skimroom never reads, prints, copies, or modifies credential values. It
 * only inspects variable names, documented auth status fields, and
 * non-secret managed-settings keys to decide whether a custom base URL can be
 * used without silently changing the user's billing method or overriding
 * another provider configuration.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ClaudeAuthStatusResult } from "./claude.js";

/** Credential mechanisms the Anthropic adapter can forward correctly. */
export type GatewayCredentialSource =
  "env-auth-token" | "env-api-key" | "auth-status-api-key" | "auth-status-api-key-helper";

/** Result of checking whether the configured credential is gateway-compatible. */
export type GatewayAuthCompatibility =
  | {
      readonly kind: "compatible";
      readonly source: GatewayCredentialSource;
      readonly label: string;
      readonly notes: readonly string[];
    }
  | {
      readonly kind: "incompatible";
      readonly code:
        | "subscription-login"
        | "not-logged-in"
        | "unsupported-auth-method"
        | "status-unavailable";
      readonly summary: string;
      readonly guidance: readonly string[];
    };

/** A detected environment or managed-policy conflict. */
export interface RoutingConflict {
  readonly code:
    | "cloud-provider-env"
    | "custom-base-url-env"
    | "managed-settings-unreadable"
    | "managed-provider-policy"
    | "managed-gateway-sign-in"
    | "managed-base-url"
    | "managed-login-method"
    | "managed-cloud-provider"
    | "user-settings-base-url"
    | "user-settings-cloud-provider"
    | "user-settings-unreadable";
  readonly message: string;
  readonly guidance: readonly string[];
  /** True when an explicit CLI override flag can safely override the conflict. */
  readonly overridable: boolean;
}

/** Non-blocking routing notes (for example managed apiKeyHelper). */
export interface RoutingNote {
  readonly code: "managed-api-key-helper" | "api-key-overrides-subscription";
  readonly message: string;
}

const AUTH_TOKEN_ENV = "ANTHROPIC_AUTH_TOKEN";
const API_KEY_ENV = "ANTHROPIC_API_KEY";
const BASE_URL_ENV = "ANTHROPIC_BASE_URL";

/** Cloud provider selector variables that take precedence over the gateway. */
const CLOUD_PROVIDER_SELECTORS = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
] as const;

/** Endpoint/credential variables belonging to non-gateway provider modes. */
const CLOUD_PROVIDER_VARIABLES = [
  ...CLOUD_PROVIDER_SELECTORS,
  "ANTHROPIC_BEDROCK_BASE_URL",
  "AWS_BEARER_TOKEN_BEDROCK",
  "ANTHROPIC_VERTEX_BASE_URL",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "CLOUD_ML_REGION",
  "ANTHROPIC_FOUNDRY_BASE_URL",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
  "ANTHROPIC_FOUNDRY_RESOURCE",
  "ANTHROPIC_AWS_BASE_URL",
  "ANTHROPIC_AWS_WORKSPACE_ID",
  "ANTHROPIC_AWS_API_KEY",
  "ANTHROPIC_GOOGLE_CLOUD_BASE_URL",
  "ANTHROPIC_GOOGLE_CLOUD_LOCATION",
  "ANTHROPIC_GOOGLE_CLOUD_PROJECT",
  "ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID",
] as const;

function envValue(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const value = env[name];
  if (value === undefined || value.trim().length === 0) {
    return undefined;
  }
  return value;
}

/** Returns variable names (never values) of set cloud-provider variables. */
export function findCloudProviderVariables(
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  return CLOUD_PROVIDER_VARIABLES.filter((name) => envValue(env, name) !== undefined);
}

/** Whether a variable name is a non-gateway cloud provider variable. */
export function isCloudProviderVariable(name: string): boolean {
  return (CLOUD_PROVIDER_VARIABLES as readonly string[]).includes(name);
}

/**
 * Reduces a URL-like value to an origin for display, dropping any userinfo,
 * path, query, or fragment that could contain sensitive data.
 */
export function describeEndpointForDisplay(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "(non-http endpoint)";
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "(unparseable endpoint)";
  }
}

export interface EnvironmentConflictOptions {
  /** The proxy origin Skimroom will use for this session, for comparison. */
  readonly proxyUrl?: string | undefined;
}

/**
 * Detects environment variables that would conflict with routing Claude Code
 * through the local proxy. Only variable names and sanitized endpoints are
 * ever included in messages.
 */
export function detectEnvironmentConflicts(
  env: Readonly<Record<string, string | undefined>>,
  options: EnvironmentConflictOptions = {},
): readonly RoutingConflict[] {
  const conflicts: RoutingConflict[] = [];
  const cloudVariables = findCloudProviderVariables(env);
  if (cloudVariables.length > 0) {
    conflicts.push({
      code: "cloud-provider-env",
      message: `Cloud provider environment variables are set (${cloudVariables.join(", ")}). Claude Code prioritizes these provider modes, so routing through Skimroom's local Anthropic proxy cannot be guaranteed.`,
      guidance: [
        "Unset these variables for the wrapped session (for example in the shell you run `skimroom wrap claude` from) and run the command again.",
        `Skimroom did not change or unset them.`,
      ],
      overridable: false,
    });
  }
  const baseUrl = envValue(env, BASE_URL_ENV);
  if (baseUrl !== undefined && baseUrl !== options.proxyUrl) {
    conflicts.push({
      code: "custom-base-url-env",
      message: `${BASE_URL_ENV} is already set to ${describeEndpointForDisplay(baseUrl)}. Routing this session through Skimroom would override that custom endpoint.`,
      guidance: [
        `Unset ${BASE_URL_ENV} before running \`skimroom wrap claude\`, or pass --override-base-url to explicitly route this session through Skimroom instead.`,
        "Skimroom did not modify your environment or Claude configuration.",
      ],
      overridable: true,
    });
  }
  return conflicts;
}

/** Result of inspecting managed settings files (read-only). */
export interface ManagedSettingsInspection {
  readonly paths: readonly string[];
  readonly conflicts: readonly RoutingConflict[];
  readonly notes: readonly RoutingNote[];
}

function managedSettingsDirectories(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  if (platform === "win32") {
    const programFiles =
      env["ProgramFiles"] ?? env["PROGRAMFILES"] ?? "C:\\Program Files";
    return [join(programFiles, "ClaudeCode")];
  }
  if (platform === "darwin") {
    return ["/Library/Application Support/ClaudeCode"];
  }
  return ["/etc/claude-code"];
}

function readManagedJsonFiles(directories: readonly string[]): {
  readonly files: { path: string; content: unknown }[];
  readonly unreadable: string[];
} {
  const files: { path: string; content: unknown }[] = [];
  const unreadable: string[] = [];
  const candidates: string[] = [];
  for (const directory of directories) {
    candidates.push(join(directory, "managed-settings.json"));
    const dropIn = join(directory, "managed-settings.d");
    try {
      const entries = readdirSync(dropIn)
        .filter((entry) => entry.endsWith(".json"))
        .sort();
      for (const entry of entries) {
        candidates.push(join(dropIn, entry));
      }
    } catch {
      // No managed-settings.d directory; that is normal.
    }
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate)) {
      continue;
    }
    try {
      const text = readFileSync(candidate, "utf8");
      files.push({ path: candidate, content: JSON.parse(text) as unknown });
    } catch {
      unreadable.push(candidate);
    }
  }
  return { files, unreadable };
}

/**
 * Inspects managed settings for keys that would take precedence over the
 * session-scoped proxy settings passed with `--settings`, or that would
 * reject gateway credentials at startup. Read-only; never creates files.
 */
export function inspectManagedSettings(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): ManagedSettingsInspection {
  const directories = managedSettingsDirectories(platform, env);
  const { files, unreadable } = readManagedJsonFiles(directories);
  const conflicts: RoutingConflict[] = [];
  const notes: RoutingNote[] = [];
  for (const path of unreadable) {
    conflicts.push({
      code: "managed-settings-unreadable",
      message: `A managed settings file exists at ${path} but could not be parsed, so Skimroom cannot verify that session routing will take effect.`,
      guidance: [
        "Ask your administrator to review the managed settings file, or verify the effective endpoint with /status after launching.",
      ],
      overridable: false,
    });
  }
  let managedApiKeyHelper = false;
  for (const file of files) {
    if (
      typeof file.content !== "object" ||
      file.content === null ||
      Array.isArray(file.content)
    ) {
      continue;
    }
    const record = file.content as Record<string, unknown>;
    const allowedProviders = record["allowedProviders"];
    if (
      Array.isArray(allowedProviders) &&
      !allowedProviders.some((provider) => provider === "customEndpoint")
    ) {
      conflicts.push({
        code: "managed-provider-policy",
        message: `Managed settings (${file.path}) restrict \`allowedProviders\` and do not include "customEndpoint". This machine blocks custom gateway base URLs such as Skimroom's local proxy.`,
        guidance: [
          "Use a machine or policy that permits custom endpoints to wrap Claude Code with Skimroom.",
          "Skimroom will not modify managed settings.",
        ],
        overridable: false,
      });
    }
    const forceLoginGatewayUrl = record["forceLoginGatewayUrl"];
    if (typeof forceLoginGatewayUrl === "string" && forceLoginGatewayUrl.trim() !== "") {
      conflicts.push({
        code: "managed-gateway-sign-in",
        message: `Managed settings (${file.path}) set \`forceLoginGatewayUrl\`, which requires your organization's gateway sign-in instead of the Skimroom local proxy.`,
        guidance: [
          "Use Skimroom on a machine whose managed policy does not force a different gateway URL.",
        ],
        overridable: false,
      });
    }
    const forceLoginMethod = record["forceLoginMethod"];
    if (
      typeof forceLoginMethod === "string" &&
      forceLoginMethod !== "gateway" &&
      forceLoginMethod.trim() !== ""
    ) {
      conflicts.push({
        code: "managed-login-method",
        message: `Managed settings (${file.path}) set \`forceLoginMethod\` to "${forceLoginMethod}", which rejects gateway credentials at Claude Code startup.`,
        guidance: [
          "A machine whose policy allows gateway credentials (or does not force a first-party login method) is required to wrap Claude Code with Skimroom.",
        ],
        overridable: false,
      });
    }
    const managedEnv = record["env"];
    if (
      typeof managedEnv === "object" &&
      managedEnv !== null &&
      !Array.isArray(managedEnv)
    ) {
      const envRecord = managedEnv as Record<string, unknown>;
      const managedBaseUrl = envRecord[BASE_URL_ENV];
      if (typeof managedBaseUrl === "string" && managedBaseUrl.trim() !== "") {
        conflicts.push({
          code: "managed-base-url",
          message: `Managed settings (${file.path}) set ${BASE_URL_ENV} in its \`env\` block. Managed settings take precedence over --settings, so the local proxy URL cannot be guaranteed.`,
          guidance: [
            "Skimroom cannot override a managed ANTHROPIC_BASE_URL. Use a machine or policy that leaves the endpoint configurable for sessions.",
          ],
          overridable: false,
        });
      }
      const managedCloud = CLOUD_PROVIDER_VARIABLES.filter((name) => {
        const value = envRecord[name];
        return typeof value === "string" && value.trim() !== "";
      });
      if (managedCloud.length > 0) {
        conflicts.push({
          code: "managed-cloud-provider",
          message: `Managed settings (${file.path}) enable cloud provider variables (${managedCloud.join(", ")}) that take precedence over the local proxy.`,
          guidance: [
            "Skimroom cannot override managed provider selection. Use a machine or policy that does not force another provider mode.",
          ],
          overridable: false,
        });
      }
    }
    if (
      typeof record["apiKeyHelper"] === "string" &&
      record["apiKeyHelper"].trim() !== ""
    ) {
      managedApiKeyHelper = true;
    }
  }
  if (managedApiKeyHelper) {
    notes.push({
      code: "managed-api-key-helper",
      message:
        "Managed settings define apiKeyHelper; Claude Code will use that credential helper (forwarded by the local proxy).",
    });
  }
  return { paths: files.map((file) => file.path), conflicts, notes };
}

/**
 * Classifies the active authentication for gateway routing using only
 * environment variable names and the minimal parsed auth status.
 *
 * Subscription logins (`oauth_token`, `claude.ai`) are intentionally treated
 * as incompatible: with only a custom base URL, Claude Code keeps using the
 * subscription credential and its billing/limits, which is not something
 * Skimroom will silently switch.
 */
export function classifyGatewayAuth(
  env: Readonly<Record<string, string | undefined>>,
  authStatus: ClaudeAuthStatusResult | undefined,
): GatewayAuthCompatibility {
  const status = authStatus?.kind === "ok" ? authStatus.status : undefined;
  const savedLoginMethod =
    status?.authMethod === "oauth_token" || status?.authMethod === "claude.ai";
  if (envValue(env, AUTH_TOKEN_ENV) !== undefined) {
    return {
      kind: "compatible",
      source: "env-auth-token",
      label: `bearer token from ${AUTH_TOKEN_ENV}`,
      notes: savedLoginMethod
        ? [
            `${AUTH_TOKEN_ENV} is sent in place of the saved Claude subscription login for this session; the subscription's usage limits and billing do not apply.`,
          ]
        : [],
    };
  }
  if (envValue(env, API_KEY_ENV) !== undefined) {
    return {
      kind: "compatible",
      source: "env-api-key",
      label: `API key from ${API_KEY_ENV}`,
      notes: [
        `${API_KEY_ENV} is sent as X-Api-Key; billing follows the API key's organization.`,
        ...(savedLoginMethod
          ? [
              `A saved Claude subscription login exists; in interactive sessions Claude Code may ask you once to approve ${API_KEY_ENV} overriding it. Skimroom does not change the saved login.`,
            ]
          : []),
      ],
    };
  }
  if (authStatus === undefined || authStatus.kind === "unavailable") {
    return {
      kind: "incompatible",
      code: "status-unavailable",
      summary:
        "Skimroom could not read Claude Code's authentication status and no gateway credential is set in the environment.",
      guidance: [
        `Set ${API_KEY_ENV} (Anthropic Console API key) or ${AUTH_TOKEN_ENV} (bearer token) for the wrapped session, or configure an apiKeyHelper in your Claude Code settings.`,
        "Skimroom never generates, copies, or switches credentials automatically.",
      ],
    };
  }
  if (status?.authMethod === "api_key") {
    return {
      kind: "compatible",
      source: "auth-status-api-key",
      label: "Claude Code API key configuration (api_key)",
      notes: [],
    };
  }
  if (status?.authMethod === "api_key_helper") {
    return {
      kind: "compatible",
      source: "auth-status-api-key-helper",
      label: "Claude Code credential helper (apiKeyHelper)",
      notes: [],
    };
  }
  if (status?.authMethod === "oauth_token" || status?.authMethod === "claude.ai") {
    return {
      kind: "incompatible",
      code: "subscription-login",
      summary:
        "Claude Code is authenticated with a Claude subscription login (OAuth). A custom ANTHROPIC_BASE_URL does not replace a subscription login: requests would still use the subscription credential and its billing and usage limits, so Skimroom will not treat it as gateway-compatible.",
      guidance: [
        `To route through the Skimroom local proxy, configure a gateway credential for the session: set ${API_KEY_ENV} (Anthropic Console API key, billed to that organization) or ${AUTH_TOKEN_ENV} (bearer token), or configure an apiKeyHelper in your Claude Code settings.`,
        "Skimroom will not run login or logout commands or modify your saved credentials.",
      ],
    };
  }
  if (status?.authMethod === "none" || status?.loggedIn === false) {
    return {
      kind: "incompatible",
      code: "not-logged-in",
      summary: "Claude Code has no configured authentication.",
      guidance: [
        `Set ${API_KEY_ENV} or ${AUTH_TOKEN_ENV} for the wrapped session (or configure apiKeyHelper), or sign in to Claude Code yourself before wrapping.`,
        "Skimroom never signs in, logs out, or generates credentials automatically.",
      ],
    };
  }
  return {
    kind: "incompatible",
    code: "unsupported-auth-method",
    summary:
      status?.authMethod === "third_party"
        ? "Claude Code reports a third-party provider sign-in (authMethod: third_party), which Skimroom cannot verify as compatible with the local proxy gateway."
        : "Claude Code reports an unrecognized authentication method.",
    guidance: [
      `Set ${API_KEY_ENV} (API key) or ${AUTH_TOKEN_ENV} (bearer token), or configure apiKeyHelper, to use an explicitly supported gateway credential.`,
      "Skimroom did not change your authentication configuration.",
    ],
  };
}

/** Result of inspecting user/project Claude Code settings (read-only). */
export interface UserSettingsInspection {
  readonly paths: readonly string[];
  readonly conflicts: readonly RoutingConflict[];
  readonly notes: readonly RoutingNote[];
}

function readJsonSettings(path: string): {
  readonly kind: "missing" | "ok" | "unreadable";
  readonly value?: Record<string, unknown>;
} {
  if (!existsSync(path)) {
    return { kind: "missing" };
  }
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { kind: "unreadable" };
    }
    return { kind: "ok", value: parsed as Record<string, unknown> };
  } catch {
    return { kind: "unreadable" };
  }
}

/**
 * Inspects the user's and project's Claude Code settings for an existing
 * custom endpoint or cloud-provider routing that wrapping would override.
 * These files have lower precedence than `--settings`, so the conflict is
 * about not silently changing the user's chosen endpoint or provider.
 * Read-only; no settings file is ever created or modified.
 */
export function inspectUserSettings(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): UserSettingsInspection {
  const configDirectoryRaw = envValue(env, "CLAUDE_CONFIG_DIR");
  const userSettings = join(
    configDirectoryRaw ?? join(homedir(), ".claude"),
    "settings.json",
  );
  const candidates: { path: string; label: string }[] = [
    { path: userSettings, label: "User settings" },
    { path: join(cwd, ".claude", "settings.json"), label: "Project settings" },
    {
      path: join(cwd, ".claude", "settings.local.json"),
      label: "Local project settings",
    },
  ];
  const paths: string[] = [];
  const conflicts: RoutingConflict[] = [];
  const notes: RoutingNote[] = [];
  let sawApiKeyHelper = false;
  for (const candidate of candidates) {
    const result = readJsonSettings(candidate.path);
    if (result.kind === "missing") {
      continue;
    }
    paths.push(candidate.path);
    if (result.kind === "unreadable" || result.value === undefined) {
      conflicts.push({
        code: "user-settings-unreadable",
        message: `${candidate.label} (${candidate.path}) exists but could not be parsed, so Skimroom cannot check whether it routes Claude Code to another endpoint or provider.`,
        guidance: [
          "Fix or move the settings file, or verify the effective endpoint with /status after launching.",
        ],
        overridable: true,
      });
      continue;
    }
    const record = result.value;
    if (
      typeof record["apiKeyHelper"] === "string" &&
      record["apiKeyHelper"].trim() !== ""
    ) {
      sawApiKeyHelper = true;
    }
    const settingsEnv = record["env"];
    if (
      typeof settingsEnv !== "object" ||
      settingsEnv === null ||
      Array.isArray(settingsEnv)
    ) {
      continue;
    }
    const envRecord = settingsEnv as Record<string, unknown>;
    const settingsBaseUrl = envRecord[BASE_URL_ENV];
    if (typeof settingsBaseUrl === "string" && settingsBaseUrl.trim() !== "") {
      conflicts.push({
        code: "user-settings-base-url",
        message: `${candidate.label} (${candidate.path}) set ${BASE_URL_ENV} to ${describeEndpointForDisplay(settingsBaseUrl)}. A wrapped session would override that endpoint for the session only.`,
        guidance: [
          "Remove the env entry from that settings file yourself, or pass --override-base-url to explicitly route this wrapped session through Skimroom instead.",
          "Skimroom did not modify the settings file.",
        ],
        overridable: true,
      });
    }
    const settingsCloud = CLOUD_PROVIDER_VARIABLES.filter((name) => {
      const value = envRecord[name];
      return typeof value === "string" && value.trim() !== "";
    });
    if (settingsCloud.length > 0) {
      conflicts.push({
        code: "user-settings-cloud-provider",
        message: `${candidate.label} (${candidate.path}) enable cloud provider variables (${settingsCloud.join(", ")}) that take precedence over the local proxy.`,
        guidance: [
          "Remove those env entries from the settings file yourself before wrapping Claude Code with Skimroom.",
          "Skimroom did not modify the settings file.",
        ],
        overridable: false,
      });
    }
  }
  if (sawApiKeyHelper) {
    notes.push({
      code: "managed-api-key-helper",
      message:
        "Claude Code settings define apiKeyHelper; the local proxy forwards the credential it produces.",
    });
  }
  return { paths, conflicts, notes };
}
