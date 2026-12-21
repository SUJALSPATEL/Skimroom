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

/** Env vars stripped so tests never see real Gemini configuration. */
const STRIPPED_ENV_PREFIXES = ["GEMINI_", "GOOGLE_", "SKIMROOM_", "HOME", "USERPROFILE"];

export interface GeminiSandbox {
  readonly root: string;
  readonly binDir: string;
  readonly logPath: string;
  readonly executablePath: string;
  env(overrides?: Readonly<Record<string, string | undefined>>): Record<string, string>;
  readLog(): GeminiInvocationRecord[];
  cleanup(): void;
}

export interface GeminiInvocationRecord {
  readonly argv: string[];
  readonly baseUrl: string | undefined;
  readonly homeDir: string | undefined;
  readonly hasApiKey: boolean;
  readonly cwd: string;
}

const MOCK_SCRIPT = `
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);

if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
  process.stdout.write(process.env.MOCK_GEMINI_VERSION ?? "0.9.0\\n");
  process.exit(0);
}
const logPath = process.env.MOCK_GEMINI_LOG;
if (logPath) {
  const record = {
    argv: args,
    baseUrl: process.env.GOOGLE_GEMINI_BASE_URL,
    homeDir: process.env.HOME ?? process.env.USERPROFILE,
    hasApiKey: Boolean(process.env.GEMINI_API_KEY),
    cwd: process.cwd(),
  };
  appendFileSync(logPath, JSON.stringify(record) + "\\n");
}
process.exit(Number(process.env.MOCK_GEMINI_EXIT ?? "0"));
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

/** Creates an isolated sandbox with a mock `gemini` launcher on a private PATH. */
export function createGeminiSandbox(): GeminiSandbox {
  const root = mkdtempSync(join(tmpdir(), "skimroom-gemini-sandbox-"));
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, "gemini-mock.mjs");
  writeFileSync(scriptPath, MOCK_SCRIPT, "utf8");
  const logPath = join(root, "invocations.jsonl");
  let executablePath: string;
  if (process.platform === "win32") {
    executablePath = join(binDir, "gemini.cmd");
    writeFileSync(
      executablePath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      "utf8",
    );
  } else {
    executablePath = join(binDir, "gemini");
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
    logPath,
    executablePath,
    env: (overrides = {}) => {
      const environment = baseEnvironment();
      const managed = new Set(
        ["PATH", "MOCK_GEMINI_LOG", ...Object.keys(overrides)].map((key) =>
          key.toUpperCase(),
        ),
      );
      for (const key of Object.keys(environment)) {
        if (managed.has(key.toUpperCase())) {
          Reflect.deleteProperty(environment, key);
        }
      }
      // Isolate PATH to the sandbox so a real gemini installation on the
      // developer machine can never be launched by these tests.
      environment["PATH"] = binDir;
      environment["MOCK_GEMINI_LOG"] = logPath;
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
          .map((line) => JSON.parse(line) as GeminiInvocationRecord);
      } catch {
        return [];
      }
    },
    cleanup: () => {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Best effort.
      }
    },
  };
}
