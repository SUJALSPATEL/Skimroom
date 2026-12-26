/**
 * Package smoke test for the built Skimroom distribution.
 *
 * Verifies that `npm run build` produced every published entrypoint, that the
 * library and provider/agent modules import cleanly from `dist/`, that the
 * built CLI answers help/version/Codex commands, that the package declares
 * exactly the approved runtime dependencies, and that `npm pack` would publish
 * only the intended files. It never contacts a network service and
 * never reads user credentials.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

interface SmokedPackage {
  readonly version: string;
  readonly bin: { readonly skimroom: string };
}

interface CliResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Everything `npm install skimroom` may pull in, with exact versions. Adding or
 * upgrading a runtime dependency has to be a deliberate change here too.
 */
const RUNTIME_DEPENDENCIES = ["@modelcontextprotocol/server@2.6.0", "zod@4.6.7"];
const OPTIONAL_PEER_DEPENDENCIES = ["gpt-tokenizer@^4.1.2"];

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const failures: string[] = [];

function check(condition: boolean, message: string): void {
  if (!condition) {
    failures.push(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readPackage(): SmokedPackage {
  const parsed = readJson("package.json");
  if (
    !isRecord(parsed) ||
    typeof parsed["version"] !== "string" ||
    !isRecord(parsed["bin"]) ||
    typeof parsed["bin"]["skimroom"] !== "string"
  ) {
    throw new Error("package.json is missing version or bin.skimroom");
  }
  return { version: parsed["version"], bin: { skimroom: parsed["bin"]["skimroom"] } };
}

function listDependencies(value: unknown): string[] {
  return isRecord(value)
    ? Object.entries(value)
        .map(([name, range]) => `${name}@${String(range)}`)
        .sort()
    : [];
}

/** Checks one manifest: package.json, or the lockfile's record of it. */
function verifyRuntimeDependencies(source: string, manifest: unknown): void {
  if (!isRecord(manifest)) {
    failures.push(`${source} has no package manifest`);
    return;
  }
  const expectations: readonly (readonly [string, readonly string[]])[] = [
    ["dependencies", RUNTIME_DEPENDENCIES],
    ["optionalDependencies", []],
    ["peerDependencies", OPTIONAL_PEER_DEPENDENCIES],
  ];
  for (const [field, expected] of expectations) {
    const actual = listDependencies(manifest[field]);
    check(
      actual.join() === expected.join(),
      `${source} ${field} must be [${expected.join(", ")}], got [${actual.join(", ")}]`,
    );
  }
  const peerMeta = manifest["peerDependenciesMeta"];
  const tokenizer = isRecord(peerMeta) ? peerMeta["gpt-tokenizer"] : undefined;
  check(
    isRecord(tokenizer) && tokenizer["optional"] === true,
    `${source} must keep the gpt-tokenizer peer dependency optional`,
  );
}

function readJson(name: string): unknown {
  return JSON.parse(readFileSync(join(root, name), "utf8"));
}

function runCli(cliPath: string, args: readonly string[]): CliResult {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

async function importDist(relativePath: string): Promise<unknown> {
  return (await import(pathToFileURL(join(root, "dist", relativePath)).href)) as unknown;
}

function resolveNpmCli(): string | undefined {
  const fromEnv = process.env["npm_execpath"];
  if (fromEnv !== undefined && fromEnv.length > 0 && existsSync(fromEnv)) {
    return fromEnv;
  }
  const candidates = [
    join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    join(
      dirname(process.execPath),
      "..",
      "lib",
      "node_modules",
      "npm",
      "bin",
      "npm-cli.js",
    ),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

function verifyPackedFileList(): void {
  const npmCli = resolveNpmCli();
  if (npmCli === undefined) {
    failures.push("could not locate the npm CLI to verify the packed file list");
    return;
  }
  const packed = spawnSync(
    process.execPath,
    [npmCli, "pack", "--dry-run", "--json", "--ignore-scripts"],
    {
      cwd: root,
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, npm_config_loglevel: "error" },
    },
  );
  if (packed.error !== undefined) {
    throw packed.error;
  }
  if (packed.status !== 0) {
    failures.push(`npm pack --dry-run failed: ${packed.stderr.trim()}`);
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(packed.stdout);
  } catch {
    failures.push("could not parse npm pack --dry-run --json output");
    return;
  }
  // npm 10/11 return an array of pack reports; npm 12 returns an object keyed
  // by package name. Accept either shape.
  const firstReport = Array.isArray(parsed)
    ? (parsed[0] as unknown)
    : isRecord(parsed)
      ? Object.values(parsed)[0]
      : undefined;
  const report = isRecord(firstReport) ? firstReport : undefined;
  const entries =
    isRecord(report) && Array.isArray(report["files"]) ? report["files"] : [];
  const paths = new Set<string>();
  for (const entry of entries as readonly unknown[]) {
    if (isRecord(entry) && typeof entry["path"] === "string") {
      paths.add(entry["path"]);
    }
  }
  for (const required of [
    "dist/cli.js",
    "dist/index.js",
    "dist/index.d.ts",
    "dist/mcp/index.js",
    "dist/mcp/index.d.ts",
    "dist/tokenizers/openai.js",
    "dist/tokenizers/openai.d.ts",
    "dist/agents/codex.js",
    "dist/providers/openai.js",
    "dist/providers/openai-transform.js",
    "dist/dashboard/cli.js",
    "dist/dashboard/server.js",
    "dist/dashboard/public/index.html",
    "dist/dashboard/public/styles.css",
    "dist/dashboard/public/app.js",
    "README.md",
    "CHANGELOG.md",
    "LICENSE",
    "package.json",
  ]) {
    check(paths.has(required), `packed tarball is missing ${required}`);
  }
  for (const path of paths) {
    // Allowlist, so nothing new can slip in: built output and four documents.
    const expected =
      /^dist\/.+\.(js|d\.ts)$/.test(path) ||
      /^dist\/dashboard\/public\/[^/]+\.(html|css|js)$/.test(path) ||
      ["README.md", "CHANGELOG.md", "LICENSE", "package.json"].includes(path);
    check(expected, `packed tarball unexpectedly includes ${path}`);
  }
}

async function main(): Promise<void> {
  const pkg = readPackage();
  const cliPath = resolve(root, pkg.bin.skimroom);

  const requiredDistFiles = [
    "cli.js",
    "index.js",
    "index.d.ts",
    "doctor.js",
    "providers/openai.js",
    "providers/openai-transform.js",
    "providers/anthropic.js",
    "agents/adapter.js",
    "agents/claude.js",
    "agents/codex.js",
    "agents/codex-adapter.js",
    "agents/wrap.js",
    "mcp/index.js",
    "mcp/index.d.ts",
    "tokenizers/openai.js",
  ];
  for (const relativePath of requiredDistFiles) {
    const path = join(root, "dist", relativePath);
    const ok = existsSync(path) && statSync(path).isFile() && statSync(path).size > 0;
    check(ok, `built distribution is missing dist/${relativePath}`);
  }

  if (existsSync(cliPath)) {
    const firstLine = readFileSync(cliPath, "utf8").split(/\r?\n/, 1)[0] ?? "";
    check(firstLine === "#!/usr/bin/env node", "dist/cli.js is missing its node shebang");
  }

  const library = await importDist("index.js");
  check(
    isRecord(library) && typeof library["createSkimroom"] === "function",
    "dist/index.js does not export createSkimroom",
  );
  check(
    isRecord(library) && typeof library["LocalProxy"] === "function",
    "dist/index.js does not export LocalProxy",
  );
  check(
    isRecord(library) && typeof library["VERSION"] === "string",
    "dist/index.js does not export VERSION",
  );

  const openai = await importDist("providers/openai.js");
  check(
    isRecord(openai) && isRecord(openai["openAiAdapter"]),
    "dist/providers/openai.js does not export openAiAdapter",
  );
  check(
    isRecord(library) && isRecord(library["openAiAdapter"]),
    "dist/index.js does not re-export openAiAdapter",
  );
  const openaiTransform = await importDist("providers/openai-transform.js");
  check(
    isRecord(openaiTransform) &&
      typeof openaiTransform["createOpenAiFunctionOutputTransformer"] === "function",
    "dist/providers/openai-transform.js does not export createOpenAiFunctionOutputTransformer",
  );
  const codex = await importDist("agents/codex.js");
  check(
    isRecord(codex) && typeof codex["findCodexExecutable"] === "function",
    "dist/agents/codex.js does not export findCodexExecutable",
  );
  const codexAdapter = await importDist("agents/codex-adapter.js");
  check(
    isRecord(codexAdapter) && typeof codexAdapter["createCodexAdapter"] === "function",
    "dist/agents/codex-adapter.js does not export createCodexAdapter",
  );
  const mcp = await importDist("mcp/index.js");
  check(
    isRecord(mcp) && typeof mcp["createSkimroomMcpServer"] === "function",
    "dist/mcp/index.js does not export createSkimroomMcpServer",
  );

  if (existsSync(cliPath)) {
    const version = runCli(cliPath, ["--version"]);
    check(
      version.status === 0 && version.stdout.trim() === pkg.version,
      `skimroom --version returned ${String(version.status)} with unexpected output`,
    );

    const help = runCli(cliPath, ["--help"]);
    check(help.status === 0, "skimroom --help exited non-zero");
    for (const expected of ["wrap claude", "wrap codex", "doctor", "mcp serve"]) {
      check(
        help.stdout.includes(expected),
        `skimroom --help does not mention "${expected}"`,
      );
    }

    const wrapHelp = runCli(cliPath, ["wrap", "codex", "--help"]);
    check(wrapHelp.status === 0, "skimroom wrap codex --help exited non-zero");
    check(
      wrapHelp.stdout.includes("--override-provider") &&
        wrapHelp.stdout.includes("skimroom wrap codex"),
      "skimroom wrap codex --help is missing Codex usage",
    );

    const geminiHelp = runCli(cliPath, ["wrap", "gemini", "--help"]);
    check(geminiHelp.status === 0, "skimroom wrap gemini --help exited non-zero");
    check(
      geminiHelp.stdout.includes("skimroom wrap gemini"),
      "skimroom wrap gemini --help is missing Gemini usage",
    );

    const unsupported = runCli(cliPath, ["wrap", "nonsense-agent"]);
    check(
      unsupported.status === 1 && unsupported.stderr.includes("unsupported wrap target"),
      "unsupported wrap target did not fail with a clear error",
    );

    const dashboardHelp = runCli(cliPath, ["dashboard", "--help"]);
    check(dashboardHelp.status === 0, "skimroom dashboard --help exited non-zero");
    check(
      dashboardHelp.stdout.includes("skimroom dashboard"),
      "skimroom dashboard --help is missing dashboard usage",
    );

    const dashboardStatus = runCli(cliPath, ["dashboard", "status"]);
    check(
      (dashboardStatus.status === 0 || dashboardStatus.status === 1) &&
        dashboardStatus.stdout.includes("Skimroom Dashboard"),
      "skimroom dashboard status did not produce a readable status line",
    );
  }

  // npm publish drops or rewrites a bin path it considers malformed ("./" prefix).
  check(
    /^dist\/[\w-]+\.js$/.test(pkg.bin.skimroom),
    `bin.skimroom must be a plain relative path, got ${pkg.bin.skimroom}`,
  );
  verifyRuntimeDependencies("package.json", readJson("package.json"));
  const lockfile = readJson("package-lock.json");
  const lockedPackages = isRecord(lockfile) ? lockfile["packages"] : undefined;
  const lockedRoot = isRecord(lockedPackages) ? lockedPackages[""] : undefined;
  verifyRuntimeDependencies("package-lock.json", lockedRoot);
  check(
    isRecord(lockedRoot) && lockedRoot["version"] === pkg.version,
    "package-lock.json does not record the package.json version",
  );
  verifyPackedFileList();

  if (failures.length > 0) {
    process.stderr.write("Package smoke test failed:\n");
    for (const failure of failures) {
      process.stderr.write(`  - ${failure}\n`);
    }
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`Package smoke test passed (skimroom ${pkg.version}).\n`);
}

await main();
