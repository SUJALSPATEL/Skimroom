import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Env vars stripped so tests never see real provider configuration. */
const STRIPPED_ENV_PREFIXES = [
  "ANTHROPIC_",
  "CLAUDE_CODE_",
  "CODEX_",
  "OPENAI_",
  "AWS_",
  "CLOUD_ML_",
  "SKIMROOM_",
  "MOCK_CLAUDE_",
  "MOCK_CODEX_",
];

export interface Sandbox {
  readonly root: string;
  readonly binDir: string;
  readonly configDir: string;
  readonly logPath: string;
  readonly responsePath: string;
  readonly executablePath: string;
  /** Builds a clean child environment with the sandbox on PATH. */
  env(overrides?: Readonly<Record<string, string | undefined>>): Record<string, string>;
  readLog(): InvocationRecord[];
  readResponse(): string;
  writeRequestBody(json: string): string;
  cleanup(): void;
}

export interface InvocationRecord {
  readonly argv: string[];
  readonly baseUrl: string | undefined;
  readonly hasAuthToken: boolean;
  readonly hasApiKey: boolean;
  readonly cwd: string;
  readonly stdioIsTty: boolean;
}

const MOCK_SCRIPT = `
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const auth = process.env.MOCK_CLAUDE_AUTH ?? JSON.stringify({ loggedIn: true, authMethod: "oauth_token", apiProvider: "firstParty" });
const authExit = Number(process.env.MOCK_CLAUDE_AUTH_EXIT ?? "0");

if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
  process.stdout.write(process.env.MOCK_CLAUDE_VERSION ?? "2.1.999 (Claude Code)\\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  process.stdout.write(auth);
  process.exit(authExit);
}
const logPath = process.env.MOCK_CLAUDE_LOG;
if (logPath) {
  const record = {
    argv: args,
    baseUrl: process.env.ANTHROPIC_BASE_URL,
    hasAuthToken: Boolean(process.env.ANTHROPIC_AUTH_TOKEN),
    hasApiKey: Boolean(process.env.ANTHROPIC_API_KEY),
    cwd: process.cwd(),
    stdioIsTty: Boolean(process.stdin.isTTY),
  };
  appendFileSync(logPath, JSON.stringify(record) + "\\n");
}
const delayMs = Number(process.env.MOCK_CLAUDE_DELAY_MS ?? "0");
if (delayMs > 0) {
  await new Promise((resolve) => setTimeout(resolve, delayMs));
}
const bodyPath = process.env.MOCK_CLAUDE_REQUEST_BODY;
if (bodyPath && process.env.ANTHROPIC_BASE_URL) {
  const { readFile, writeFile } = await import("node:fs/promises");
  const response = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      ...(process.env.ANTHROPIC_AUTH_TOKEN ? { authorization: "Bearer " + process.env.ANTHROPIC_AUTH_TOKEN } : {}),
      ...(process.env.ANTHROPIC_API_KEY ? { "x-api-key": process.env.ANTHROPIC_API_KEY } : {}),
    },
    body: await readFile(bodyPath, "utf8"),
  });
  const text = await response.text();
  if (process.env.MOCK_CLAUDE_RESPONSE_OUT) {
    await writeFile(process.env.MOCK_CLAUDE_RESPONSE_OUT, JSON.stringify({ status: response.status, body: text }));
  }
}
process.stderr.write(process.env.MOCK_CLAUDE_STDERR ?? "");
process.exit(Number(process.env.MOCK_CLAUDE_EXIT ?? "0"));
`;

function baseEnvironment(): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") {
      continue;
    }
    if (STRIPPED_ENV_PREFIXES.some((prefix) => key.toUpperCase().startsWith(prefix))) {
      continue;
    }
    // Never let a real Windows PATH entry for claude.exe leak ahead of the mock.
    if (key.toUpperCase() === "PATH") {
      result[key] = value;
      continue;
    }
    result[key] = value;
  }
  return result;
}

/**
 * Creates an isolated sandbox: temp root, mock `claude` launcher directory,
 * empty Claude config directory, and a sanitized environment. The mock is a
 * `.cmd` shim on Windows and a POSIX script elsewhere.
 */
export function createSandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "skimroom-sandbox-"));
  const binDir = join(root, "bin");
  const configDir = join(root, ".claude");
  const emptyManaged = join(root, "programfiles");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(emptyManaged, { recursive: true });
  mkdirSync(join(root, "codex-home"), { recursive: true });
  const scriptPath = join(binDir, "claude-mock.mjs");
  writeFileSync(scriptPath, MOCK_SCRIPT, "utf8");
  const logPath = join(root, "invocations.jsonl");
  const responsePath = join(root, "response.json");
  let executablePath: string;
  if (process.platform === "win32") {
    executablePath = join(binDir, "claude.cmd");
    writeFileSync(
      executablePath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      "utf8",
    );
  } else {
    executablePath = join(binDir, "claude");
    writeFileSync(
      executablePath,
      `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
      "utf8",
    );
    chmodSync(executablePath, 0o755);
  }

  return {
    root,
    binDir,
    configDir,
    logPath,
    responsePath,
    executablePath,
    env: (overrides = {}) => {
      const environment = baseEnvironment();
      // Isolate PATH to the sandbox so a real claude.exe installed on the
      // developer machine can never be launched by these tests.
      environment["PATH"] = binDir;
      environment["CLAUDE_CONFIG_DIR"] = configDir;
      // Keep Codex diagnostics isolated from the developer's real CODEX_HOME.
      environment["CODEX_HOME"] = join(root, "codex-home");
      environment["MOCK_CLAUDE_LOG"] = logPath;
      environment["MOCK_CLAUDE_RESPONSE_OUT"] = responsePath;
      if (process.platform === "win32") {
        environment["ProgramFiles"] = emptyManaged;
        environment["PROGRAMFILES"] = emptyManaged;
      }
      for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) {
          Reflect.deleteProperty(environment, key);
        } else {
          environment[key] = value;
        }
      }
      return environment;
    },
    readLog: () => {
      try {
        return readFileSync(logPath, "utf8")
          .split(/\r?\n/)
          .filter((line) => line.trim().length > 0)
          .map((line) => JSON.parse(line) as InvocationRecord);
      } catch {
        return [];
      }
    },
    readResponse: () => readFileSync(responsePath, "utf8"),
    writeRequestBody: (json: string) => {
      const path = join(
        root,
        `request-${String(Date.now())}-${String(Math.random()).slice(2)}.json`,
      );
      writeFileSync(path, json, "utf8");
      return path;
    },
    cleanup: () => {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Best effort test cleanup.
      }
    },
  };
}
