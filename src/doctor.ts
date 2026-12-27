/**
 * `skimroom doctor`: read-only, actionable diagnostics for running Claude
 * Code or Codex behind the Skimroom local proxy.
 *
 * Doctor never creates directories, edits settings or Codex configuration,
 * reads auth.json, prints credential values, or performs network requests.
 * Every check reports PASS, WARNING, FAIL, or NOT CONFIGURED based on
 * something actually observed.
 */
import { accessSync, constants, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  classifyGatewayAuth,
  detectEnvironmentConflicts,
  inspectManagedSettings,
  inspectUserSettings,
  type ManagedSettingsInspection,
  type UserSettingsInspection,
} from "./agents/auth.js";
import {
  findClaudeExecutable,
  probeClaudeCommand,
  readClaudeAuthStatus,
  sanitizeVersionLine,
  type ClaudeExecutable,
} from "./agents/claude.js";
import { planCodexAuth } from "./agents/codex-adapter.js";
import {
  findCodexExecutable,
  isSupportedCodexVersion,
  MINIMUM_CODEX_VERSION_LABEL,
  parseCodexVersion,
  probeCodexCommand,
  readCodexLoginStatus,
} from "./agents/codex.js";
import { inspectCodexConfiguration, resolveCodexHome } from "./agents/codex-config.js";
import { findGeminiExecutable, probeGeminiCommand } from "./agents/gemini.js";
import { inspectStoragePath } from "./agents/wrap.js";
import { SKIMROOM_STORAGE_DIR_ENV } from "./mcp/config.js";
import { anthropicAdapter } from "./providers/anthropic.js";
import { openAiAdapter } from "./providers/openai.js";
import { builtinStrategies } from "./skimroom.js";
import { isLoopbackHost } from "./proxy/local-proxy.js";
import { inspectStoreFormat } from "./storage/store-format.js";
import { VERSION } from "./version.js";

/** Status of one doctor check. Only PASS is presented as success. */
export type DoctorStatus = "PASS" | "WARNING" | "FAIL" | "NOT CONFIGURED";

/** Result of one diagnostic check. */
export interface DoctorCheck {
  readonly status: DoctorStatus;
  readonly label: string;
  readonly detail?: string;
  readonly hints?: readonly string[];
}

/** Result of one doctor section. */
export interface DoctorSection {
  readonly title: string;
  readonly checks: readonly DoctorCheck[];
}

/** Full doctor report. */
export interface DoctorReport {
  readonly sections: readonly DoctorSection[];
  readonly summary: string;
}

/** Minimal IO used by doctor. */
export interface DoctorIO {
  readonly write: (message: string) => void;
  readonly writeError: (message: string) => void;
}

/** Test and embedding hooks for doctor. */
export interface DoctorRuntime {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly cwd?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly nodeVersion?: string | undefined;
  /** Absolute path of the installed Skimroom CLI entrypoint. */
  readonly cliEntrypoint?: string | undefined;
  /** Test hook: probe a TCP port bind. */
  readonly probePort?: ((host: string, port: number) => Promise<boolean>) | undefined;
}

const MINIMUM_NODE_MAJOR = 22;
const ICON: Readonly<Record<DoctorStatus, string>> = {
  PASS: "✓",
  WARNING: "!",
  FAIL: "✗",
  "NOT CONFIGURED": "–",
};

/** Formats a doctor report for terminal display. */
export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = ["Skimroom Doctor", ""];
  for (const section of report.sections) {
    lines.push(section.title);
    for (const check of section.checks) {
      const icon = ICON[check.status];
      const detail = check.detail === undefined ? "" : ` — ${check.detail}`;
      lines.push(`  ${icon} ${check.status.padEnd(14)} ${check.label}${detail}`);
      for (const hint of check.hints ?? []) {
        lines.push(`      ${hint}`);
      }
    }
    lines.push("");
  }
  lines.push(report.summary);
  lines.push("");
  return lines.join("\n");
}

function parseNodeMajor(version: string): number | undefined {
  const match = /^v?(\d+)\./.exec(version.trim());
  return match === null ? undefined : Number(match[1]);
}

function defaultProbePort(host: string, port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const server = createServer();
    server.once("error", () => {
      resolvePromise(false);
    });
    server.listen({ host, port, exclusive: true }, () => {
      server.close(() => {
        resolvePromise(true);
      });
    });
  });
}

function resolvedCliEntrypoint(runtime: DoctorRuntime): string | undefined {
  if (runtime.cliEntrypoint !== undefined) {
    return runtime.cliEntrypoint;
  }
  try {
    // In a built install this module sits beside dist/cli.js; in the
    // TypeScript source tree (tsx, tests) it sits beside src/cli.ts.
    const directory = dirname(fileURLToPath(import.meta.url));
    const built = join(directory, "cli.js");
    if (isFile(built)) {
      return built;
    }
    const source = join(directory, "cli.ts");
    if (isFile(source)) {
      return source;
    }
  } catch {
    // Fall through to undefined; the caller reports an actionable failure.
  }
  return undefined;
}

function findPackageJson(startFile: string): Record<string, unknown> | undefined {
  let directory = dirname(startFile);
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = join(directory, "package.json");
    try {
      const parsed = JSON.parse(readTextFile(candidate)) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (record["name"] === "skimroom") {
          return record;
        }
      }
    } catch {
      // Keep walking up; the package might live one directory higher.
    }
    const parent = dirname(directory);
    if (parent === directory) {
      break;
    }
    directory = parent;
  }
  return undefined;
}

function readTextFile(path: string): string {
  return readFileSync(path, "utf8");
}

function checkInstallation(runtime: DoctorRuntime): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  checks.push({
    status: "PASS",
    label: "Skimroom CLI",
    detail: `version ${VERSION}`,
  });
  const entry = resolvedCliEntrypoint(runtime);
  if (entry !== undefined && isFile(entry)) {
    checks.push({
      status: "PASS",
      label: "CLI entrypoint",
      detail: entry,
    });
    const pkg = findPackageJson(entry);
    const declared = pkg?.["version"];
    if (typeof declared === "string") {
      checks.push({
        status: declared === VERSION ? "PASS" : "WARNING",
        label: "Package metadata",
        detail: `package.json version ${declared}${declared === VERSION ? "" : ` differs from runtime ${VERSION}`}`,
      });
    }
  } else {
    checks.push({
      status: "FAIL",
      label: "CLI entrypoint",
      detail: "could not resolve the installed Skimroom CLI entrypoint",
      hints: ["Reinstall Skimroom so `skimroom` points to a built dist/cli.js."],
    });
  }
  try {
    const names = builtinStrategies.map((strategy) => strategy.metadata.name).sort();
    const available =
      names.includes("json-compaction") && names.includes("log-compaction");
    checks.push({
      status: available ? "PASS" : "FAIL",
      label: "Optimization engine",
      detail: available
        ? `strategies available: ${names.join(", ")}`
        : `missing required strategies; found: ${names.join(", ") || "(none)"}`,
    });
  } catch {
    checks.push({
      status: "FAIL",
      label: "Optimization engine",
      detail: "the optimization engine could not be loaded",
    });
  }
  return checks;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function checkNode(runtime: DoctorRuntime): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const version = runtime.nodeVersion ?? process.version;
  const major = parseNodeMajor(version);
  if (major === undefined) {
    checks.push({
      status: "WARNING",
      label: "Node.js",
      detail: `unrecognized version string`,
    });
  } else if (major < MINIMUM_NODE_MAJOR || major % 2 === 1) {
    checks.push({
      status: "FAIL",
      label: "Node.js",
      detail: `${version} is not a supported LTS line (requires Node ${String(MINIMUM_NODE_MAJOR)} or newer even-numbered LTS)`,
      hints: ["Install Node 22 or Node 24."],
    });
  } else {
    checks.push({
      status: "PASS",
      label: "Node.js",
      detail: `${version} (supported runtime)`,
    });
  }
  checks.push({
    status: "PASS",
    label: "Platform",
    detail: `${runtime.platform ?? process.platform} ${process.arch}`,
  });
  return checks;
}

async function checkClaude(runtime: DoctorRuntime): Promise<DoctorCheck[]> {
  const env = runtime.env ?? process.env;
  const platform = runtime.platform ?? process.platform;
  const executable: ClaudeExecutable | undefined = findClaudeExecutable({
    env,
    platform,
  });
  if (executable === undefined) {
    return [
      {
        status: "FAIL",
        label: "Claude Code executable",
        detail: "`claude` was not found on PATH",
        hints: [
          "Install Claude Code and make sure `claude --version` runs in this terminal.",
        ],
      },
    ];
  }
  const checks: DoctorCheck[] = [
    {
      status: "PASS",
      label: "Claude Code executable",
      detail: executable.path,
    },
  ];
  const version = await probeClaudeCommand(executable, ["--version"], env, 5_000);
  if (version.kind === "ok") {
    const first = sanitizeVersionLine(version.stdout);
    checks.push({
      status: "PASS",
      label: "Claude Code invocation",
      detail: `--version succeeded${first === undefined ? "" : `: ${first}`}`,
    });
  } else {
    checks.push({
      status: "FAIL",
      label: "Claude Code invocation",
      detail: `--version failed (${version.reason})`,
      hints: ["Check that the Claude Code installation is complete and runnable."],
    });
  }
  return checks;
}

async function checkAuth(runtime: DoctorRuntime): Promise<DoctorCheck[]> {
  const env = runtime.env ?? process.env;
  const platform = runtime.platform ?? process.platform;
  const cwd = runtime.cwd ?? process.cwd();
  const checks: DoctorCheck[] = [];
  const executable = findClaudeExecutable({ env, platform });
  const status =
    executable === undefined
      ? undefined
      : await readClaudeAuthStatus(executable, env, 10_000);
  const classification = classifyGatewayAuth(env, status);
  if (classification.kind === "compatible") {
    checks.push({
      status: "PASS",
      label: "Gateway-compatible authentication",
      detail: classification.label,
      ...(classification.notes.length === 0 ? {} : { hints: classification.notes }),
    });
  } else {
    checks.push({
      status: "FAIL",
      label: "Gateway-compatible authentication",
      detail: classification.summary,
      hints: classification.guidance,
    });
  }
  const supportedModes = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "apiKeyHelper"];
  checks.push({
    status: "PASS",
    label: "Supported gateway credential modes",
    detail: supportedModes.join(", "),
  });
  const envConflicts = detectEnvironmentConflicts(env);
  const managed: ManagedSettingsInspection = inspectManagedSettings(env, platform);
  const user: UserSettingsInspection = inspectUserSettings(env, cwd);
  const conflicts = [...envConflicts, ...managed.conflicts, ...user.conflicts];
  if (conflicts.length === 0) {
    checks.push({
      status: "PASS",
      label: "Provider and endpoint configuration",
      detail:
        managed.paths.length === 0
          ? "no conflicting provider configuration detected"
          : `no conflicts in managed settings (${managed.paths.join(", ")})`,
    });
  } else {
    for (const conflict of conflicts) {
      checks.push({
        status: "WARNING",
        label: `Conflict: ${conflict.code}`,
        detail: conflict.message,
        hints: conflict.guidance,
      });
    }
  }
  return checks;
}

async function checkCodex(runtime: DoctorRuntime): Promise<DoctorCheck[]> {
  const env = runtime.env ?? process.env;
  const platform = runtime.platform ?? process.platform;
  const cwd = runtime.cwd ?? process.cwd();
  const checks: DoctorCheck[] = [];

  // ---- Executable discovery and version compatibility --------------------
  const executable = findCodexExecutable({ env, platform });
  if (executable === undefined) {
    checks.push({
      status: "NOT CONFIGURED",
      label: "Codex executable",
      detail: "`codex` was not found on PATH; the Codex integration is optional",
      hints: [
        "Install the Codex CLI and make sure `codex --version` runs in this terminal to use `skimroom wrap codex`.",
      ],
    });
  } else {
    checks.push({
      status: "PASS",
      label: "Codex executable",
      detail: executable.path,
    });
    const versionProbe = await probeCodexCommand(executable, ["--version"], env, 5_000);
    if (versionProbe.kind !== "ok") {
      checks.push({
        status: "FAIL",
        label: "Codex version",
        detail: `--version failed (${versionProbe.reason})`,
        hints: ["Check that the Codex CLI installation is complete and runnable."],
      });
    } else {
      const version = parseCodexVersion(versionProbe.stdout);
      if (version === undefined) {
        checks.push({
          status: "WARNING",
          label: "Codex version",
          detail: "`codex --version` succeeded but the version could not be parsed",
          hints: [
            `skimroom wrap codex requires Codex ${MINIMUM_CODEX_VERSION_LABEL} or newer.`,
          ],
        });
      } else if (!isSupportedCodexVersion(version)) {
        checks.push({
          status: "FAIL",
          label: "Codex version",
          detail: `${version.label} is older than the minimum supported version (${MINIMUM_CODEX_VERSION_LABEL})`,
          hints: ["Upgrade the Codex CLI, then run `skimroom doctor` again."],
        });
      } else {
        checks.push({
          status: "PASS",
          label: "Codex version",
          detail: `${version.label} (minimum supported: ${MINIMUM_CODEX_VERSION_LABEL})`,
        });
      }
    }
  }

  // ---- CODEX_HOME availability (read-only; never created) ----------------
  const codexHomeConfigured = (env["CODEX_HOME"] ?? "").trim().length > 0;
  const codexHome = resolveCodexHome(env, platform);
  if (isDirectory(codexHome)) {
    checks.push({
      status: "PASS",
      label: "CODEX_HOME availability",
      detail: `${codexHome} exists and is left unmodified by Skimroom (auth.json is never read)`,
    });
  } else if (codexHomeConfigured) {
    checks.push({
      status: "FAIL",
      label: "CODEX_HOME availability",
      detail: `CODEX_HOME is set to ${codexHome}, which does not exist or is not a directory`,
      hints: ["Create the directory yourself or unset CODEX_HOME, then try again."],
    });
  } else {
    checks.push({
      status: "NOT CONFIGURED",
      label: "CODEX_HOME availability",
      detail: `default CODEX_HOME ${codexHome} does not exist yet; Codex creates it on first use (doctor did not create it)`,
      hints: ["Run `codex` once or create the directory yourself before wrapping Codex."],
    });
  }

  // ---- Authentication (CLI diagnostics only; auth.json never read) --------
  if (executable === undefined) {
    checks.push({
      status: "NOT CONFIGURED",
      label: "Codex authentication",
      detail:
        "the Codex CLI is not on PATH, so authentication status could not be inspected",
    });
  } else {
    const loginStatus = await readCodexLoginStatus(executable, env, 10_000);
    const authPlan = planCodexAuth(env, loginStatus);
    if (authPlan.ok) {
      checks.push({
        status: authPlan.plan.likelyRejected === true ? "WARNING" : "PASS",
        label: "Codex authentication",
        detail: authPlan.plan.label,
        ...(authPlan.plan.notes.length === 0 ? {} : { hints: authPlan.plan.notes }),
      });
    } else {
      const hasAccessToken = (env["CODEX_ACCESS_TOKEN"] ?? "").trim().length > 0;
      const statusReason =
        loginStatus.kind === "unavailable"
          ? `login status could not be read (${loginStatus.reason})`
          : loginStatus.status === "unknown"
            ? "login status returned an unrecognized response"
            : "not logged in";
      checks.push({
        status: "FAIL",
        label: "Codex authentication",
        detail: hasAccessToken
          ? `CODEX_ACCESS_TOKEN is set, but no stored login or API-key environment variable is usable (${statusReason})`
          : `no usable Codex credential: ${statusReason} and neither OPENAI_API_KEY nor CODEX_API_KEY is set`,
        hints: [
          "Run `codex login` yourself (Skimroom never runs login or logout), or set OPENAI_API_KEY or CODEX_API_KEY.",
          "Skimroom never reads or copies auth.json and never switches authentication or billing modes.",
        ],
      });
    }
  }
  checks.push({
    status: "PASS",
    label: "Codex credential modes",
    detail:
      "stored Codex sign-in (preserved via requires_openai_auth), OPENAI_API_KEY, CODEX_API_KEY",
    hints: [
      "An API key is needed in practice: the OpenAI API rejected a ChatGPT sign-in sent through the local proxy.",
      "CODEX_ACCESS_TOKEN alone is not used because its attachment to custom-provider requests cannot be verified.",
    ],
  });

  // ---- Provider configuration compatibility (read-only inspection) --------
  const storageConfigured = (env[SKIMROOM_STORAGE_DIR_ENV] ?? "").trim().length > 0;
  const inspection = inspectCodexConfiguration({
    env,
    cwd,
    platform,
    forwardedArgs: [],
    storageRequested: storageConfigured,
  });
  if (inspection.conflicts.length === 0) {
    const notes = inspection.notes.map((note) => note.message);
    checks.push({
      status: "PASS",
      label: "Codex provider configuration",
      detail: isFile(inspection.configPath)
        ? `existing model provider configuration in ${inspection.configPath} is compatible`
        : `no Codex user configuration at ${inspection.configPath}; defaults are compatible`,
      ...(notes.length === 0 ? {} : { hints: notes }),
    });
  } else {
    for (const conflict of inspection.conflicts) {
      checks.push({
        status: conflict.overridable ? "WARNING" : "FAIL",
        label: `Codex config conflict: ${conflict.code}`,
        detail: conflict.message,
        hints: conflict.guidance,
      });
    }
  }

  // ---- Session MCP integration compatibility ------------------------------
  if (storageConfigured) {
    checks.push({
      status: "PASS",
      label: "Codex MCP integration",
      detail:
        "wrap codex will share the configured durable storage and register mcp_servers.skimroom for the session only, preserving existing MCP servers",
    });
  } else {
    checks.push({
      status: "NOT CONFIGURED",
      label: "Codex MCP integration",
      detail:
        "no durable storage configured; observe-only wrap codex works without retrieval, but the Skimroom MCP server is not registered",
      hints: [
        "Pass --storage-dir <directory> to `skimroom wrap codex` or set SKIMROOM_STORAGE_DIR to enable MCP retrieval.",
      ],
    });
  }

  return checks;
}

async function checkGemini(runtime: DoctorRuntime): Promise<DoctorCheck[]> {
  const env = runtime.env ?? process.env;
  const platform = runtime.platform ?? process.platform;
  const checks: DoctorCheck[] = [];

  // ---- Executable discovery and version -----------------------------------
  const executable = findGeminiExecutable({ env, platform });
  if (executable === undefined) {
    checks.push({
      status: "NOT CONFIGURED",
      label: "Gemini CLI executable",
      detail: "`gemini` was not found on PATH; the Gemini integration is optional",
      hints: [
        "Install the Gemini CLI and make sure `gemini --version` runs in this terminal to use `skimroom wrap gemini`.",
      ],
    });
  } else {
    checks.push({
      status: "PASS",
      label: "Gemini CLI executable",
      detail: executable.path,
    });
    const versionProbe = await probeGeminiCommand(executable, ["--version"], env, 5_000);
    if (versionProbe.kind !== "ok") {
      checks.push({
        status: "FAIL",
        label: "Gemini CLI version",
        detail: `--version failed (${versionProbe.reason})`,
        hints: ["Check that the Gemini CLI installation is complete and runnable."],
      });
    } else {
      const version = sanitizeVersionLine(versionProbe.stdout);
      checks.push({
        status: version === undefined ? "WARNING" : "PASS",
        label: "Gemini CLI version",
        detail:
          version ?? "`gemini --version` succeeded but the version could not be parsed",
      });
    }
  }

  // ---- Authentication (API-key mode only; no secret is ever read) ---------
  const hasApiKey = (env["GEMINI_API_KEY"] ?? "").trim().length > 0;
  if (hasApiKey) {
    checks.push({
      status: "PASS",
      label: "Gemini authentication",
      detail: "GEMINI_API_KEY environment variable",
      hints: [
        "Vertex AI and Google sign-in (OAuth) are not supported by this integration.",
      ],
    });
  } else {
    checks.push({
      status: "NOT CONFIGURED",
      label: "Gemini authentication",
      detail:
        "GEMINI_API_KEY is not set; this integration supports API-key authentication only",
      hints: ["Set GEMINI_API_KEY before running `skimroom wrap gemini`."],
    });
  }

  // ---- Session MCP integration compatibility ------------------------------
  const storageConfigured = (env[SKIMROOM_STORAGE_DIR_ENV] ?? "").trim().length > 0;
  if (storageConfigured) {
    checks.push({
      status: "PASS",
      label: "Gemini MCP integration",
      detail:
        'wrap gemini will share the configured durable storage and register the "skimroom-mcp" MCP server for the session only, in a disposable session-scoped home directory',
    });
  } else {
    checks.push({
      status: "NOT CONFIGURED",
      label: "Gemini MCP integration",
      detail:
        "no durable storage configured; observe-only wrap gemini works without retrieval, but the Skimroom MCP server is not registered",
      hints: [
        "Set SKIMROOM_STORAGE_DIR to enable MCP retrieval, or pass --optimize-tool-results --storage-dir <directory> to `skimroom wrap gemini` (--storage-dir alone is rejected without --optimize-tool-results).",
      ],
    });
  }

  return checks;
}

async function checkProxy(runtime: DoctorRuntime): Promise<{
  readonly checks: DoctorCheck[];
  readonly host: string;
  readonly portAvailable: boolean;
}> {
  const checks: DoctorCheck[] = [];
  const probePort = runtime.probePort ?? defaultProbePort;
  const host = "127.0.0.1";
  const loopback = isLoopbackHost(host);
  checks.push({
    status: loopback ? "PASS" : "FAIL",
    label: "Loopback binding",
    detail: `${host} is loopback-only`,
  });
  const bindable = loopback ? await probePort(host, 0) : false;
  checks.push({
    status: bindable ? "PASS" : "FAIL",
    label: "Loopback port binding",
    detail: bindable
      ? "loopback listeners can be created"
      : "could not bind a loopback listener",
  });
  const portAvailable = loopback ? await probePort(host, 8787) : false;
  checks.push({
    status: portAvailable ? "PASS" : "WARNING",
    label: "Default port 8787",
    detail: portAvailable
      ? "available if you choose --port 8787"
      : "in use; ephemeral ports (the wrap default) are unaffected",
  });
  const adapterAvailable =
    anthropicAdapter.id === "anthropic" && anthropicAdapter.displayName === "Anthropic";
  checks.push({
    status: adapterAvailable ? "PASS" : "FAIL",
    label: "Anthropic provider adapter",
    detail: adapterAvailable
      ? `available (${anthropicAdapter.displayName})`
      : "the Anthropic provider adapter is unavailable",
  });
  const openAiAvailable =
    openAiAdapter.id === "openai" && openAiAdapter.displayName === "OpenAI";
  checks.push({
    status: openAiAvailable ? "PASS" : "FAIL",
    label: "OpenAI provider adapter",
    detail: openAiAvailable
      ? `available (${openAiAdapter.displayName}; POST /v1/responses, observe-only by default)`
      : "the OpenAI provider adapter is unavailable",
  });
  return { checks, host, portAvailable };
}

function checkStorage(runtime: DoctorRuntime): DoctorCheck[] {
  const env = runtime.env ?? process.env;
  const raw = env[SKIMROOM_STORAGE_DIR_ENV];
  if (raw === undefined || raw.trim().length === 0) {
    return [
      {
        status: "NOT CONFIGURED",
        label: "Durable storage",
        detail: `${SKIMROOM_STORAGE_DIR_ENV} is not set`,
        hints: [
          "Observe-only wrapping works without storage. For reversible tool-result/function-output optimization, pass --storage-dir <directory> to `skimroom wrap claude --optimize-tool-results` or `skimroom wrap codex --optimize-tool-results`, or set SKIMROOM_STORAGE_DIR.",
        ],
      },
    ];
  }
  const checks: DoctorCheck[] = [];
  const absolute =
    /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith("/") || raw.startsWith("\\\\");
  if (!absolute || raw !== raw.trim() || raw.includes("\0")) {
    return [
      {
        status: "FAIL",
        label: "Durable storage directory",
        detail: `${SKIMROOM_STORAGE_DIR_ENV} must be an absolute path`,
        hints: ["Set SKIMROOM_STORAGE_DIR to an absolute directory path."],
      },
    ];
  }
  checks.push({
    status: "PASS",
    label: "Durable storage directory",
    detail: raw,
  });
  const kind = inspectStoragePath(raw);
  if (kind === "directory") {
    checks.push({
      status: "PASS",
      label: "Storage directory accessibility",
      detail: "directory exists and is readable/writable",
    });
    checks.push(...checkStoreFormat(raw));
    const indexExists = isFile(join(raw, "index.json"));
    if (indexExists) {
      try {
        const parsed = JSON.parse(readTextFile(join(raw, "index.json"))) as unknown;
        // The store writes { version: 1, entries: { <digest>: {...} } }.
        const entries =
          typeof parsed === "object" && parsed !== null
            ? (parsed as Record<string, unknown>)["entries"]
            : undefined;
        const looksValid =
          typeof entries === "object" && entries !== null && !Array.isArray(entries);
        checks.push({
          status: looksValid ? "PASS" : "WARNING",
          label: "Durable store index",
          detail: looksValid
            ? "existing index.json looks like a Skimroom store"
            : "index.json exists but does not look like a Skimroom store index",
        });
      } catch {
        checks.push({
          status: "FAIL",
          label: "Durable store index",
          detail: "index.json exists but could not be parsed",
          hints: [
            "Point --storage-dir at a healthy Skimroom store or an empty/new directory.",
          ],
        });
      }
    } else {
      const empty = isEffectivelyEmpty(raw);
      checks.push({
        status: "PASS",
        label: "Durable store state",
        detail: empty
          ? "directory is empty; the store will be initialized on first use"
          : "no index.json present; the store will be initialized on first use",
      });
    }
  } else if (kind === "missing") {
    let parentOk: boolean;
    try {
      accessSync(dirname(raw), constants.W_OK);
      parentOk = true;
    } catch {
      parentOk = false;
    }
    checks.push({
      status: parentOk ? "WARNING" : "FAIL",
      label: "Durable store availability",
      detail: parentOk
        ? "directory does not exist yet; it can be created when you pass --storage-dir to wrap (doctor did not create it)"
        : "directory does not exist and its parent is not writable",
      hints: [
        "Create the directory yourself (for example mkdir .skimroom) before wrapping.",
      ],
    });
  } else if (kind === "file") {
    checks.push({
      status: "FAIL",
      label: "Durable store availability",
      detail: "the configured storage path is a file, not a directory",
      hints: ["Point --storage-dir at a directory."],
    });
  } else {
    checks.push({
      status: "FAIL",
      label: "Durable store availability",
      detail: "the configured storage directory is not accessible",
      hints: ["Check permissions on the directory and its parents."],
    });
  }
  return checks;
}

/** Whether other versions of Skimroom can use, or are locked out of, the store. */
function checkStoreFormat(directory: string): DoctorCheck[] {
  const label = "Store compatibility";
  switch (inspectStoreFormat(directory)) {
    case "none":
      return [];
    case "current":
      return [
        {
          status: "PASS",
          label,
          detail:
            "the store has the current format, and Skimroom 0.1.0-alpha.1 is locked out of it; " +
            "a session or MCP server that still runs that version cannot store or retrieve originals until it is restarted",
        },
      ];
    case "legacy":
      return [
        {
          status: "WARNING",
          label,
          detail:
            "the store is not upgraded (Skimroom 0.1.0-alpha.1 made it, or its tmp file was deleted), so a process that still runs 0.1.0-alpha.1 can write to it",
          hints: [
            "Close every agent session, MCP server, proxy, and dashboard that was started with 0.1.0-alpha.1.",
            "Then use the store with this version. The first original it stores or returns upgrades the store and locks 0.1.0-alpha.1 out.",
          ],
        },
      ];
    case "newer":
      return [
        {
          status: "FAIL",
          label,
          detail: `the store was written by a newer version of Skimroom than this one (${VERSION}), which cannot use it`,
          hints: [
            "Update Skimroom (npm install -g skimroom@alpha), or point --storage-dir at another directory.",
          ],
        },
      ];
    case "unreadable":
      return [
        {
          status: "FAIL",
          label,
          detail: "the format of the store could not be determined",
          hints: [
            "Check permissions on the directory, and that its tmp entry is not a link.",
          ],
        },
      ];
  }
}

function isEffectivelyEmpty(directory: string): boolean {
  // Deliberately lightweight: doctor never creates anything.
  try {
    return readdirSync(directory).length === 0;
  } catch {
    return false;
  }
}

function checkMcp(runtime: DoctorRuntime, cliEntrypointOk: boolean): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const entry = resolvedCliEntrypoint(runtime);
  if (entry !== undefined && cliEntrypointOk) {
    checks.push({
      status: "PASS",
      label: "MCP server entrypoint",
      detail: `${entry} mcp serve`,
    });
  } else {
    checks.push({
      status: "FAIL",
      label: "MCP server entrypoint",
      detail: "the Skimroom CLI entrypoint needed to start the MCP server was not found",
    });
  }
  let sdkAvailable: boolean;
  try {
    const require = createRequire(import.meta.url);
    require.resolve("@modelcontextprotocol/server");
    sdkAvailable = true;
  } catch {
    sdkAvailable = false;
  }
  checks.push({
    status: sdkAvailable ? "PASS" : "WARNING",
    label: "MCP runtime dependency",
    detail: sdkAvailable
      ? "MCP server module is resolvable"
      : "could not verify the MCP server module from here; run `skimroom mcp serve --help` to confirm",
  });
  const env = runtime.env ?? process.env;
  const raw = env[SKIMROOM_STORAGE_DIR_ENV];
  checks.push(
    raw === undefined || raw.trim().length === 0
      ? {
          status: "WARNING",
          label: "MCP durable storage",
          detail:
            "no durable storage configured; wrapped sessions will not register the MCP server",
          hints: [
            "Set SKIMROOM_STORAGE_DIR or pass --storage-dir to wrap to enable retrieval.",
          ],
        }
      : {
          status: "PASS",
          label: "MCP durable storage",
          detail:
            "wrap will register the Skimroom MCP server with the same resolved storage directory as the proxy",
        },
  );
  return checks;
}

const DOCTOR_USAGE = `Usage:
  skimroom doctor

Runs read-only diagnostics for using Claude Code, Codex, and Gemini CLI with
Skimroom: installation, Node runtime, agent discovery and versions, authentication
compatibility, provider configuration, proxy readiness, durable storage, and
MCP integration. Doctor never creates directories, edits settings or Codex
configuration, reads auth.json, prints credential values, or calls a network
upstream.

Options:
  --help, -h   Show this help
`;

/**
 * Runs the doctor checks against the given runtime hooks and returns a
 * structured report. Exported separately from the CLI entrypoint so tests can
 * assert on individual checks.
 */
export async function buildDoctorReport(runtime: DoctorRuntime): Promise<DoctorReport> {
  const installation = checkInstallation(runtime);
  const node = checkNode(runtime);
  const claude = await checkClaude(runtime);
  const auth = await checkAuth(runtime);
  const codex = await checkCodex(runtime);
  const gemini = await checkGemini(runtime);
  const proxy = await checkProxy(runtime);
  const storage = checkStorage(runtime);
  const cliEntrypointOk = installation.some(
    (check) => check.label === "CLI entrypoint" && check.status === "PASS",
  );
  const mcp = checkMcp(runtime, cliEntrypointOk);
  const sections: DoctorSection[] = [
    { title: "Skimroom installation", checks: installation },
    { title: "Node environment", checks: node },
    { title: "Claude Code", checks: claude },
    { title: "Authentication compatibility", checks: auth },
    { title: "Codex", checks: codex },
    { title: "Gemini CLI", checks: gemini },
    { title: "Proxy readiness", checks: proxy.checks },
    { title: "Durable storage", checks: storage },
    { title: "MCP integration", checks: mcp },
  ];
  const all = sections.flatMap((section) => section.checks);
  const failures = all.filter((check) => check.status === "FAIL").length;
  const warnings = all.filter((check) => check.status === "WARNING").length;
  const notConfigured = all.filter((check) => check.status === "NOT CONFIGURED").length;
  const summary =
    failures > 0
      ? `Summary: ${String(failures)} check(s) failed, ${String(warnings)} warning(s), ${String(notConfigured)} not configured. Fix failures before wrapping Claude Code or Codex.`
      : warnings > 0
        ? `Summary: all blocking checks passed with ${String(warnings)} warning(s), ${String(notConfigured)} not configured.`
        : `Summary: all checks passed (${String(notConfigured)} not configured).`;
  return { sections, summary };
}

/** Runs `skimroom doctor`. Returns 0 unless a blocking check failed. */
export async function runDoctor(
  args: readonly string[],
  io: DoctorIO,
  runtime: DoctorRuntime,
): Promise<number> {
  for (const argument of args) {
    if (argument === "--help" || argument === "-h") {
      io.write(DOCTOR_USAGE);
      return 0;
    }
    io.writeError(`skimroom: Unknown option "${argument}"\n`);
    io.writeError(DOCTOR_USAGE);
    return 1;
  }
  const report = await buildDoctorReport(runtime);
  io.write(formatDoctorReport(report));
  const failed = report.sections.some((section) =>
    section.checks.some((check) => check.status === "FAIL"),
  );
  return failed ? 1 : 0;
}
