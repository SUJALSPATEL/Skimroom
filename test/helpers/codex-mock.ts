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

/** Env vars stripped so tests never see real Codex or OpenAI configuration. */
const STRIPPED_ENV_PREFIXES = [
  "CODEX_",
  "OPENAI_",
  "SKIMROOM_",
  "ANTHROPIC_",
  "CLAUDE_CODE_",
  "AWS_",
  "MOCK_CODEX_",
];

export interface CodexSandbox {
  readonly root: string;
  readonly binDir: string;
  readonly codexHome: string;
  readonly logPath: string;
  readonly responsePath: string;
  readonly executablePath: string;
  /** Builds a clean child environment with the sandbox on PATH. */
  env(overrides?: Readonly<Record<string, string | undefined>>): Record<string, string>;
  readLog(): CodexInvocationRecord[];
  readResponse(): string;
  cleanup(): void;
}

export interface CodexInvocationRecord {
  readonly argv: string[];
  readonly hasOpenAiKey: boolean;
  readonly hasCodexKey: boolean;
  readonly codexHome: string | undefined;
  readonly cwd: string;
  readonly stdioIsTty: boolean;
  /** Environment keys present at launch (values are never logged). */
  readonly envKeys: string[];
}

const MOCK_SCRIPT = `
import { appendFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);

if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
  process.stdout.write(process.env.MOCK_CODEX_VERSION ?? "codex-cli 0.172.0\\n");
  process.exit(0);
}
if (args[0] === "login" && args[1] === "status") {
  process.stdout.write(process.env.MOCK_CODEX_LOGIN_STATUS ?? "Not logged in\\n");
  process.exit(Number(process.env.MOCK_CODEX_LOGIN_EXIT ?? "1"));
}
const logPath = process.env.MOCK_CODEX_LOG;
if (logPath) {
  const record = {
    argv: args,
    hasOpenAiKey: Boolean(process.env.OPENAI_API_KEY),
    hasCodexKey: Boolean(process.env.CODEX_API_KEY),
    codexHome: process.env.CODEX_HOME,
    cwd: process.cwd(),
    stdioIsTty: Boolean(process.stdin.isTTY),
    envKeys: Object.keys(process.env).sort(),
  };
  appendFileSync(logPath, JSON.stringify(record) + "\\n");
}
const delayMs = Number(process.env.MOCK_CODEX_DELAY_MS ?? "0");
if (delayMs > 0) {
  await new Promise((resolve) => setTimeout(resolve, delayMs));
}
const providerArg = args.find((arg) => arg.startsWith("model_providers.skimroom="));
if (providerArg && process.env.MOCK_CODEX_REQUEST_BODY) {
  const match = /base_url = "([^"]+)"/.exec(providerArg);
  if (match) {
    const { readFile } = await import("node:fs/promises");
    const response = await fetch(match[1] + "/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(process.env.OPENAI_API_KEY
          ? { authorization: "Bearer " + process.env.OPENAI_API_KEY }
          : {}),
      },
      body: await readFile(process.env.MOCK_CODEX_REQUEST_BODY, "utf8"),
    });
    const text = await response.text();
    if (process.env.MOCK_CODEX_RESPONSE_OUT) {
      writeFileSync(
        process.env.MOCK_CODEX_RESPONSE_OUT,
        JSON.stringify({ status: response.status, body: text }),
      );
    }
  }
}
process.stderr.write(process.env.MOCK_CODEX_STDERR ?? "");
process.exit(Number(process.env.MOCK_CODEX_EXIT ?? "0"));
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
    result[key] = value;
  }
  return result;
}

/**
 * Creates an isolated sandbox: temp root, mock `codex` launcher directory,
 * empty CODEX_HOME, and a sanitized environment. The mock is a `.cmd` shim on
 * Windows and a POSIX script elsewhere.
 */
export function createCodexSandbox(): CodexSandbox {
  const root = mkdtempSync(join(tmpdir(), "skimroom-codex-sandbox-"));
  const binDir = join(root, "bin");
  const codexHome = join(root, "codex-home");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  // Bound project-config discovery (and Codex's own repo detection) at the
  // sandbox root so real ancestor `.codex` directories are never inspected.
  mkdirSync(join(root, ".git"), { recursive: true });
  const scriptPath = join(binDir, "codex-mock.mjs");
  writeFileSync(scriptPath, MOCK_SCRIPT, "utf8");
  const logPath = join(root, "invocations.jsonl");
  const responsePath = join(root, "response.json");
  let executablePath: string;
  if (process.platform === "win32") {
    executablePath = join(binDir, "codex.cmd");
    writeFileSync(
      executablePath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      "utf8",
    );
  } else {
    executablePath = join(binDir, "codex");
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
    codexHome,
    logPath,
    responsePath,
    executablePath,
    env: (overrides = {}) => {
      const environment = baseEnvironment();
      // Windows env names are case-insensitive; drop any existing spelling of
      // keys we set so the child process never receives duplicate entries
      // (for example both `Path` and `PATH`).
      const managed = new Set(
        [
          "PATH",
          "CODEX_HOME",
          "MOCK_CODEX_LOG",
          "MOCK_CODEX_RESPONSE_OUT",
          ...Object.keys(overrides),
        ].map((key) => key.toUpperCase()),
      );
      for (const key of Object.keys(environment)) {
        if (managed.has(key.toUpperCase())) {
          Reflect.deleteProperty(environment, key);
        }
      }
      // Isolate PATH to the sandbox so a real codex installation on the
      // developer machine can never be launched by these tests.
      environment["PATH"] = binDir;
      environment["CODEX_HOME"] = codexHome;
      environment["MOCK_CODEX_LOG"] = logPath;
      environment["MOCK_CODEX_RESPONSE_OUT"] = responsePath;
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
          .map((line) => JSON.parse(line) as CodexInvocationRecord);
      } catch {
        return [];
      }
    },
    readResponse: () => readFileSync(responsePath, "utf8"),
    cleanup: () => {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Best effort test cleanup.
      }
    },
  };
}
