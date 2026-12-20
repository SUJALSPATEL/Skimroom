/**
 * Read-only inspection of Codex configuration for provider and MCP conflicts.
 *
 * Skimroom never modifies Codex configuration. This scanner only reads
 * `$CODEX_HOME/config.toml` (or `~/.codex/config.toml`), project
 * `.codex/config.toml` files, environment variables, and forwarded CLI
 * arguments so `skimroom wrap codex` can refuse to silently replace a custom
 * provider or gateway with the session-scoped Skimroom provider.
 *
 * Only provider selection keys and provider/MCP section names are extracted.
 * Values such as base URLs and headers are never printed, because they may
 * contain credentials or private endpoints.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, resolve, win32 } from "node:path";

/** Provider id Skimroom registers for wrapped Codex sessions. */
export const SKIMROOM_CODEX_PROVIDER_ID = "skimroom";

/** Non-blocking observations about existing Codex configuration. */
export interface CodexConfigNote {
  readonly code:
    | "existing-skimroom-provider"
    | "existing-skimroom-mcp"
    | "existing-other-provider-table"
    | "project-config-present"
    | "openai-base-url-env"
    | "forwarded-skimroom-mcp-override";
  readonly message: string;
}

/** A conflict that blocks wrapping unless explicitly resolved. */
export interface CodexConfigConflict {
  readonly code:
    | "user-config-unreadable"
    | "user-custom-provider"
    | "user-openai-base-url"
    | "forwarded-provider-override";
  readonly message: string;
  readonly guidance: readonly string[];
  /** True when `--override-provider` may acknowledge and proceed. */
  readonly overridable: boolean;
}

/** Result of inspecting Codex configuration for one session. */
export interface CodexConfigInspection {
  /** User config path that was inspected (may not exist). */
  readonly configPath: string;
  /** Project config files found and inspected (read-only). */
  readonly projectConfigPaths: readonly string[];
  /** True when the user config defines `[model_providers.skimroom]`. */
  readonly hasSkimroomProvider: boolean;
  /** True when user or project config defines `[mcp_servers.skimroom]`. */
  readonly hasSkimroomMcp: boolean;
  readonly conflicts: readonly CodexConfigConflict[];
  readonly notes: readonly CodexConfigNote[];
}

/** Resolves the directory Codex treats as CODEX_HOME without creating it. */
export function resolveCodexHome(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): string {
  const configured = env["CODEX_HOME"];
  if (configured !== undefined && configured.trim().length > 0) {
    return configured;
  }
  const pathApi = platform === "win32" ? win32 : posix;
  const home =
    platform === "win32"
      ? (env["USERPROFILE"] ?? env["HOME"] ?? homedir())
      : (env["HOME"] ?? homedir());
  return pathApi.join(home, ".codex");
}

/** Sections and top-level keys extracted from one TOML document. */
export interface ScannedToml {
  /** Top-level string values for provider-selection keys. */
  readonly topLevel: ReadonlyMap<string, string | true>;
  /** Parsed `model_providers.<id>` provider ids. */
  readonly providerIds: ReadonlySet<string>;
  /** True when a `[mcp_servers.skimroom]` section exists. */
  readonly hasSkimroomMcp: boolean;
}

function unquoteKeySegment(segment: string): string | undefined {
  const trimmed = segment.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseHeaderPath(raw: string): string[] | undefined {
  const segments: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < raw.length; index += 1) {
    const character = raw[index];
    if (character === undefined) {
      break;
    }
    if (quote !== undefined) {
      if (character === "\\" && quote === '"' && index + 1 < raw.length) {
        current += raw[index + 1] ?? "";
        index += 1;
        continue;
      }
      if (character === quote) {
        quote = undefined;
        continue;
      }
      current += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === ".") {
      segments.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  segments.push(current);
  const cleaned = segments.map((segment) => segment.trim());
  if (cleaned.some((segment) => segment.length === 0)) {
    return undefined;
  }
  return cleaned;
}

function parseTomlStringValue(raw: string): string | true | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (trimmed.startsWith('"')) {
    let value = "";
    for (let index = 1; index < trimmed.length; index += 1) {
      const character = trimmed[index];
      if (character === "\\") {
        const next = trimmed[index + 1];
        if (next === undefined) {
          return undefined;
        }
        value += next;
        index += 1;
        continue;
      }
      if (character === '"') {
        return value;
      }
      value += character ?? "";
    }
    return undefined;
  }
  if (trimmed.startsWith("'")) {
    const end = trimmed.indexOf("'", 1);
    if (end === -1) {
      return undefined;
    }
    return trimmed.slice(1, end);
  }
  // Non-string bare value (boolean, number, array, inline table).
  const commentIndex = trimmed.search(/\s#/);
  const bare = commentIndex === -1 ? trimmed : trimmed.slice(0, commentIndex).trim();
  return bare.length === 0 ? undefined : true;
}

/**
 * Minimal read-only TOML scanner for the keys Skimroom needs. It tracks
 * triple-quoted multi-line strings so section-like text inside them is not
 * mistaken for configuration.
 */
export function scanCodexToml(text: string): ScannedToml {
  const topLevel = new Map<string, string | true>();
  const providerIds = new Set<string>();
  let hasSkimroomMcp = false;
  let inMultiLine: '"""' | "'''" | undefined;
  let sawHeader = false;

  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (inMultiLine !== undefined) {
      if (line.includes(inMultiLine)) {
        inMultiLine = undefined;
      }
      continue;
    }
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    const headerMatch = /^\[(\[?)\s*([^\]]+?)\s*\]?\]\s*(?:#.*)?$/.exec(trimmed);
    if (headerMatch !== null && trimmed.startsWith("[")) {
      const isArrayOfTables = headerMatch[1] === "[";
      const rawPath = headerMatch[2];
      if (rawPath === undefined) {
        continue;
      }
      sawHeader = true;
      const segments = parseHeaderPath(rawPath);
      if (segments === undefined) {
        continue;
      }
      if (!isArrayOfTables) {
        if (segments[0] === "model_providers" && segments.length >= 2) {
          const id = segments[1];
          if (id !== undefined) {
            const normalized = unquoteKeySegment(id);
            if (normalized !== undefined) {
              providerIds.add(normalized);
            }
          }
        }
        if (segments[0] === "mcp_servers" && segments[1] === "skimroom") {
          hasSkimroomMcp = true;
        }
      }
      continue;
    }
    if (sawHeader) {
      // Inside a table only nested `model_providers` / `mcp_servers` keys
      // matter for inline sub-tables; headers handle the common form.
      continue;
    }
    const assignment = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(trimmed);
    if (assignment === null) {
      if (trimmed.includes('"""')) {
        inMultiLine = '"""';
      } else if (trimmed.includes("'''")) {
        inMultiLine = "'''";
      }
      continue;
    }
    const key = assignment[1];
    const rawValue = assignment[2] ?? "";
    if (
      (rawValue.startsWith('"""') && !rawValue.slice(3).includes('"""')) ||
      (rawValue.startsWith("'''") && !rawValue.slice(3).includes("'''"))
    ) {
      inMultiLine = rawValue.startsWith('"""') ? '"""' : "'''";
    }
    if (key === undefined) {
      continue;
    }
    if (
      key === "model_provider" ||
      key === "openai_base_url" ||
      key === "model_providers"
    ) {
      const value = parseTomlStringValue(rawValue);
      if (value !== undefined) {
        topLevel.set(key, value);
      }
    }
  }

  return { topLevel, providerIds, hasSkimroomMcp };
}

function isSafeProviderId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

function displayProviderId(id: string): string {
  return isSafeProviderId(id) ? `"${id}"` : "a custom provider";
}

interface ParsedConfigFile {
  readonly path: string;
  readonly scanned: ScannedToml;
}

function readConfigFile(path: string): ParsedConfigFile | "missing" | "unreadable" {
  if (!existsSync(path)) {
    return "missing";
  }
  try {
    if (!statSync(path).isFile()) {
      return "unreadable";
    }
    return { path, scanned: scanCodexToml(readFileSync(path, "utf8")) };
  } catch {
    return "unreadable";
  }
}

/** Finds project `.codex/config.toml` files from cwd upward to the repo root. */
function findProjectConfigPaths(cwd: string, userConfigPath: string): readonly string[] {
  const found: string[] = [];
  const resolvedUser = resolve(userConfigPath);
  let directory = resolve(cwd);
  for (let depth = 0; depth < 32; depth += 1) {
    const candidate = join(directory, ".codex", "config.toml");
    if (
      resolve(candidate) !== resolvedUser &&
      existsSync(candidate) &&
      !found.includes(candidate)
    ) {
      found.push(candidate);
    }
    if (existsSync(join(directory, ".git"))) {
      break;
    }
    const parent = dirname(directory);
    if (parent === directory) {
      break;
    }
    directory = parent;
  }
  return found;
}

/** Extracts `-c`/`--config` keys from forwarded Codex arguments. */
export function extractForwardedConfigKeys(
  forwardedArgs: readonly string[],
): readonly string[] {
  const keys: string[] = [];
  const collect = (raw: string): void => {
    const separator = raw.indexOf("=");
    const key = (separator === -1 ? raw : raw.slice(0, separator)).trim();
    if (key.length > 0) {
      keys.push(key);
    }
  };
  for (let index = 0; index < forwardedArgs.length; index += 1) {
    const argument = forwardedArgs[index];
    if (argument === "--") {
      break;
    }
    if (argument === "-c" || argument === "--config") {
      const value = forwardedArgs[index + 1];
      if (value !== undefined) {
        collect(value);
        index += 1;
      }
      continue;
    }
    if (argument?.startsWith("--config=")) {
      collect(argument.slice("--config=".length));
      continue;
    }
    if (argument?.startsWith("-c=")) {
      collect(argument.slice("-c=".length));
    }
  }
  return keys;
}

function isProviderConfigKey(key: string): boolean {
  return (
    key === "model_provider" ||
    key === "model_providers" ||
    key.startsWith("model_providers.") ||
    key === "openai_base_url"
  );
}

function isSkimroomMcpConfigKey(key: string): boolean {
  return key === "mcp_servers" || key.startsWith("mcp_servers.skimroom");
}

/**
 * Inspects user, project, environment, and forwarded-argument configuration
 * for conflicts with the session-scoped Skimroom provider and MCP override.
 */
export function inspectCodexConfiguration(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly platform?: NodeJS.Platform | undefined;
  readonly forwardedArgs: readonly string[];
  /** True when this session registers the Skimroom MCP server. */
  readonly storageRequested: boolean;
}): CodexConfigInspection {
  const userConfigPath = join(
    resolveCodexHome(options.env, options.platform ?? process.platform),
    "config.toml",
  );
  const conflicts: CodexConfigConflict[] = [];
  const notes: CodexConfigNote[] = [];
  let hasSkimroomProvider = false;
  let hasSkimroomMcp = false;

  const user = readConfigFile(userConfigPath);
  if (user === "unreadable" && existsSync(userConfigPath)) {
    conflicts.push({
      code: "user-config-unreadable",
      message: `the Codex user configuration at ${userConfigPath} could not be read`,
      guidance: [
        "Check file permissions and make sure it is a regular file, then try again.",
        "Skimroom cannot verify whether a custom provider is configured without reading it.",
      ],
      overridable: false,
    });
  } else if (user !== "missing" && user !== "unreadable") {
    const { scanned } = user;
    const selectedProvider = scanned.topLevel.get("model_provider");
    if (typeof selectedProvider === "string") {
      if (selectedProvider === SKIMROOM_CODEX_PROVIDER_ID) {
        hasSkimroomProvider = scanned.providerIds.has(SKIMROOM_CODEX_PROVIDER_ID);
        notes.push({
          code: "existing-skimroom-provider",
          message: `model_provider in ${userConfigPath} is already set to "${SKIMROOM_CODEX_PROVIDER_ID}"; this session overrides the provider definition at the CLI level for the session only and leaves the file unchanged.`,
        });
      } else if (selectedProvider !== "openai") {
        conflicts.push({
          code: "user-custom-provider",
          message: `model_provider in ${userConfigPath} is set to a custom provider (${displayProviderId(selectedProvider)})`,
          guidance: [
            "Routing this session through Skimroom would replace the configured provider for the wrapped Codex process.",
            "If that is intentional, re-run with --override-provider to acknowledge it for this session only.",
          ],
          overridable: true,
        });
      }
    }
    if (scanned.topLevel.has("openai_base_url")) {
      conflicts.push({
        code: "user-openai-base-url",
        message: `openai_base_url is configured in ${userConfigPath}`,
        guidance: [
          "The existing configuration already points the built-in OpenAI provider at another endpoint.",
          "Skimroom will not silently bypass it; if routing this session through Skimroom is intentional, re-run with --override-provider.",
        ],
        overridable: true,
      });
    }
    if (scanned.topLevel.has("model_providers")) {
      conflicts.push({
        code: "user-custom-provider",
        message: `model_providers is configured inline in ${userConfigPath}`,
        guidance: [
          "Routing this session through Skimroom would add the session provider alongside an existing custom provider configuration.",
          "If that is intentional, re-run with --override-provider to acknowledge it for this session only.",
        ],
        overridable: true,
      });
    }
    if (scanned.providerIds.has(SKIMROOM_CODEX_PROVIDER_ID)) {
      hasSkimroomProvider = true;
      if (selectedProvider !== SKIMROOM_CODEX_PROVIDER_ID) {
        notes.push({
          code: "existing-skimroom-provider",
          message: `[model_providers.${SKIMROOM_CODEX_PROVIDER_ID}] already exists in ${userConfigPath}; the session override replaces it for this session only and leaves the file unchanged.`,
        });
      }
    }
    for (const id of scanned.providerIds) {
      if (id === SKIMROOM_CODEX_PROVIDER_ID || id === "openai") {
        continue;
      }
      notes.push({
        code: "existing-other-provider-table",
        message: `custom model provider table [model_providers.${isSafeProviderId(id) ? id : "<custom>"}] exists in ${userConfigPath}; it is left untouched and is not used by this session unless selected.`,
      });
    }
    if (scanned.hasSkimroomMcp) {
      hasSkimroomMcp = true;
      notes.push({
        code: "existing-skimroom-mcp",
        message: `[mcp_servers.skimroom] already exists in ${userConfigPath}; it is left unchanged${options.storageRequested ? " and the session-scoped MCP override replaces it for this session only" : ""}.`,
      });
    }
  }

  const projectConfigPaths = findProjectConfigPaths(options.cwd, userConfigPath);
  for (const projectPath of projectConfigPaths) {
    const project = readConfigFile(projectPath);
    if (project === "missing" || project === "unreadable") {
      if (project === "unreadable") {
        conflicts.push({
          code: "user-config-unreadable",
          message: `the project Codex configuration at ${projectPath} could not be read`,
          guidance: ["Check file permissions, then try again."],
          overridable: false,
        });
      }
      continue;
    }
    const { scanned } = project;
    notes.push({
      code: "project-config-present",
      message: `project configuration ${projectPath} is present and is left unchanged; CLI -c overrides take precedence over project configuration for this session.`,
    });
    if (scanned.hasSkimroomMcp) {
      hasSkimroomMcp = true;
      notes.push({
        code: "existing-skimroom-mcp",
        message: `[mcp_servers.skimroom] exists in ${projectPath}; it is left unchanged${options.storageRequested ? " and the session-scoped MCP override replaces it for this session only" : ""}.`,
      });
    }
  }

  if (
    options.env["OPENAI_BASE_URL"] !== undefined &&
    options.env["OPENAI_BASE_URL"].trim().length > 0
  ) {
    notes.push({
      code: "openai-base-url-env",
      message:
        "OPENAI_BASE_URL is set in the environment; the session-scoped skimroom provider defines its own base_url and this variable is inherited unchanged.",
    });
  }

  const forwardedKeys = extractForwardedConfigKeys(options.forwardedArgs);
  const reportedProviderKeys = new Set<string>();
  for (const key of forwardedKeys) {
    if (isProviderConfigKey(key)) {
      if (reportedProviderKeys.has(key)) {
        continue;
      }
      reportedProviderKeys.add(key);
      conflicts.push({
        code: "forwarded-provider-override",
        message: `a forwarded Codex argument overrides Skimroom provider configuration (${isSafeProviderKey(key) ? key : "provider key"})`,
        guidance: [
          "Skimroom prepends its session provider overrides before your forwarded arguments; a later -c/--config value for the same key replaces them.",
          "Remove that Codex argument, or re-run with --override-provider to acknowledge that the session may not route through the local proxy.",
        ],
        overridable: true,
      });
    } else if (isSkimroomMcpConfigKey(key)) {
      if (options.storageRequested) {
        conflicts.push({
          code: "forwarded-provider-override",
          message: `a forwarded Codex argument overrides the Skimroom MCP server configuration (${isSafeProviderKey(key) ? key : "mcp_servers key"})`,
          guidance: [
            "Skimroom registers its MCP server for this session with -c mcp_servers.skimroom, and a later forwarded -c value for the same key replaces it.",
            "Remove that forwarded -c/--config argument so the session Skimroom MCP registration is not shadowed.",
          ],
          overridable: false,
        });
      } else {
        notes.push({
          code: "forwarded-skimroom-mcp-override",
          message:
            "a forwarded Codex argument configures mcp_servers.skimroom; no durable storage was requested, so Skimroom does not replace that in-session configuration.",
        });
      }
    }
  }

  return {
    configPath: userConfigPath,
    projectConfigPaths,
    hasSkimroomProvider,
    hasSkimroomMcp,
    conflicts,
    notes,
  };
}

function isSafeProviderKey(key: string): boolean {
  return /^[A-Za-z0-9_.-]{1,96}$/.test(key);
}
