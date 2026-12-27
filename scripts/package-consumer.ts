/**
 * Installs Skimroom the way a user would and exercises the installed copy.
 *
 *   npm run smoke:consumer                       # pack this checkout and test it
 *   npm run smoke:consumer -- <spec-or-tarball>  # e.g. skimroom@alpha
 *
 * Everything runs in a disposable project outside the repository. It needs the
 * npm registry for dependencies, but no provider, agent CLI, or credentials.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const npmCli = process.env["npm_execpath"];
if (npmCli === undefined) {
  throw new Error("run this through npm: npm run smoke:consumer");
}
const root = realpathSync(mkdtempSync(join(tmpdir(), "skimroom-consumer-")));
const project = join(root, "project");
const temp = join(root, "tmp");
mkdirSync(project);
mkdirSync(temp);

// A private temp directory keeps the dashboard lock away from a real one, and
// dropping the variables `npm run` sets makes nested npm calls behave normally.
const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp };
for (const name of Object.keys(env)) {
  if (/^(SKIMROOM_|npm_|NODE_PATH$|NODE_OPTIONS$)/i.test(name)) {
    Reflect.deleteProperty(env, name);
  }
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function run(command: string, args: readonly string[], cwd = project, shell = false) {
  const result = spawnSync(command, [...args], {
    cwd,
    env,
    shell,
    encoding: "utf8",
    timeout: 120_000,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  return result;
}

function node(args: readonly string[], cwd = project): string {
  const result = run(process.execPath, args, cwd);
  assert(result.status === 0, `node ${args.join(" ")} failed:\n${result.stderr}`);
  return result.stdout;
}

/** Runs the command npm linked into node_modules/.bin, as a user would. */
function skimroom(args: string, expected: readonly number[] = [0]): string {
  const bin = join(
    "node_modules",
    ".bin",
    process.platform === "win32" ? "skimroom.cmd" : "skimroom",
  );
  const result = run(`${bin} ${args}`, [], project, true);
  assert(
    result.status !== null && expected.includes(result.status),
    `skimroom ${args} exited ${String(result.status)}:\n${result.stdout}${result.stderr}`,
  );
  return result.stdout;
}

/** Writes and runs an ES module inside the consumer project. */
function script(name: string, source: string, ...args: string[]): string {
  writeFileSync(join(project, name), source, "utf8");
  return node([name, ...args]).trim();
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

async function reachable(url: string): Promise<boolean> {
  try {
    await fetch(url);
    return true;
  } catch {
    return false;
  }
}

function step(name: string): void {
  process.stdout.write(`  ok  ${name}\n`);
}

/** Observe-only is the default: a request must arrive upstream byte for byte. */
async function checkProxy(installed: string): Promise<void> {
  const received: Buffer[] = [];
  const upstream = createHttpServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      received.push(Buffer.concat(chunks));
      response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    });
  });
  await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));
  const upstreamPort = (upstream.address() as AddressInfo).port;
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [
      join(installed, "dist", "cli.js"),
      ...["proxy", "start", "--port", String(port)],
      ...["--upstream-url", `http://127.0.0.1:${String(upstreamPort)}`],
    ],
    { cwd: project, env, stdio: "ignore" },
  );
  try {
    const url = `http://127.0.0.1:${String(port)}`;
    for (let attempt = 0; attempt < 100 && !(await reachable(url)); attempt += 1) {
      await new Promise((done) => setTimeout(done, 100));
    }
    // Large, indented JSON: exactly what optimization would have compacted.
    const content = JSON.stringify(
      Array.from({ length: 100 }, (_, id) => ({ id, state: "ready" })),
      null,
      2,
    );
    const result = { type: "tool_result", tool_use_id: "t1", content };
    const body = JSON.stringify(
      { model: "m", max_tokens: 1, messages: [{ role: "user", content: [result] }] },
      null,
      1,
    );
    const response = await fetch(`${url}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "dummy",
        "anthropic-version": "2023-06-01",
      },
      body,
    });
    assert(response.status === 200, `the proxy answered ${String(response.status)}`);
    assert((await response.text()) === '{"ok":true}', "the response was altered");
    assert(
      received.length === 1 && received[0]?.toString("utf8") === body,
      "the default proxy did not forward the request unchanged",
    );
  } finally {
    const closed = new Promise((done) => child.once("close", done));
    child.kill();
    await closed;
    upstream.closeAllConnections();
    await new Promise((done) => upstream.close(done));
  }
  step("proxy forwards a request unchanged by default");
}

async function checkDashboard(): Promise<void> {
  const port = await freePort();
  const url = `http://127.0.0.1:${String(port)}`;
  skimroom("dashboard status", [1]);
  try {
    skimroom(`dashboard start --port ${String(port)}`);
    assert(skimroom("dashboard status").includes(String(port)), "status lacks the port");
    const health = await (await fetch(`${url}/api/v1/health`)).json();
    assert(JSON.stringify(health).includes('"ok"'), "dashboard health is not ok");
    const page = await (await fetch(url)).text();
    const assets = [...page.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]);
    assert(assets.length >= 2, "the dashboard page references no assets");
    for (const asset of assets) {
      const response = await fetch(`${url}${asset ?? ""}`);
      assert(
        response.ok && (await response.text()).length > 0,
        `dashboard asset ${asset ?? ""} did not load`,
      );
    }
  } finally {
    skimroom("dashboard stop", [0, 1]);
  }
  for (let attempt = 0; attempt < 50 && (await reachable(url)); attempt += 1) {
    await new Promise((done) => setTimeout(done, 100));
  }
  assert(!(await reachable(url)), "the dashboard still answers after stop");
  skimroom("dashboard status", [1]);
  step("dashboard starts, serves its assets, and stops");
}

async function main(): Promise<void> {
  let spec = process.argv[2];
  if (spec === undefined) {
    const packed = run(process.execPath, [
      npmCli ?? "",
      "pack",
      repository,
      "--pack-destination",
      root,
    ]);
    assert(packed.status === 0, `npm pack failed:\n${packed.stderr}`);
    spec = readdirSync(root).find((name) => name.endsWith(".tgz"));
    assert(spec !== undefined, "npm pack produced no tarball");
    spec = join(root, spec);
  } else if (existsSync(spec)) {
    spec = resolve(spec);
  }
  process.stdout.write(`Consumer test on Node ${process.version}: ${spec}\n`);

  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ name: "consumer", private: true, type: "module" }),
  );
  const install = (...packages: string[]) => {
    const result = run(process.execPath, [
      npmCli ?? "",
      "install",
      "--no-audit",
      "--no-fund",
      ...packages,
    ]);
    assert(result.status === 0, `npm install failed:\n${result.stderr}`);
  };
  install(spec);
  const installed = join(project, "node_modules", "skimroom");
  const { version } = JSON.parse(
    readFileSync(join(installed, "package.json"), "utf8"),
  ) as { version: string };
  assert(
    realpathSync(installed) === installed,
    "the package is linked rather than installed",
  );
  assert(
    !existsSync(join(project, "node_modules", "gpt-tokenizer")),
    "the optional tokenizer was installed without being asked for",
  );
  step(`installs (${version})`);

  assert(skimroom("--version").trim() === version, "--version does not match");
  for (const command of ["", "proxy ", "mcp ", "dashboard ", "wrap "]) {
    assert(
      skimroom(`${command}--help`).includes("skimroom"),
      `${command}--help is empty`,
    );
  }
  // Doctor exits 1 when an agent on this machine is not usable; it must still run.
  const doctor = skimroom("doctor", [0, 1]);
  assert(
    /PASS\s+CLI entrypoint/.test(doctor) &&
      /PASS\s+Package metadata/.test(doctor) &&
      /PASS\s+MCP runtime dependency/.test(doctor),
    `doctor does not accept the installation:\n${doctor}`,
  );
  step("CLI commands and doctor run");

  script(
    "sdk.mjs",
    `
import assert from "node:assert/strict";
import { optimize, VERSION } from "skimroom";
const content = '{\\n  "id": 1,\\n  "tags": ["a", "b"]\\n}';
const result = await optimize({ content, contentType: "json" });
assert.equal(VERSION, ${JSON.stringify(version)});
assert.equal(result.optimizedContent, '{"id":1,"tags":["a","b"]}');
assert.equal(result.changed, true);
assert.equal(result.statistics.bytesSaved, content.length - result.optimizedContent.length);
assert.equal(result.appliedStrategies[0].name, "json-compaction");
`,
  );
  step("SDK optimizes JSON and reports statistics");

  const store = join(root, "store");
  const reference = script(
    "retain.mjs",
    `
import { createSkimroom } from "skimroom";
const line = (i) => "2026-01-01T00:00:" + String(i % 60).padStart(2, "0") + "Z worker idle é";
const skim = createSkimroom({ storage: { durable: { directory: process.argv[2] } } });
const content = Array.from({ length: 80 }, (_, i) => line(i)).join("\\n");
const result = await skim.optimize({ content, contentType: "log" });
if (!result.originalRetained) throw new Error("original was not retained");
console.log(result.originalReference);
`,
    store,
  );
  script(
    "restore.mjs",
    `
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createSkimroom } from "skimroom";
const line = (i) => "2026-01-01T00:00:" + String(i % 60).padStart(2, "0") + "Z worker idle é";
const skim = createSkimroom({ storage: { durable: { directory: process.argv[2] } } });
const { content } = await skim.retrieveOriginal(process.argv[3]);
assert.equal(content, Array.from({ length: 80 }, (_, i) => line(i)).join("\\n"));
assert.ok(process.argv[3].endsWith(createHash("sha256").update(content).digest("hex")));
`,
    store,
    reference,
  );
  step("durable storage returns the exact original in a new process");

  script(
    "mcp.mjs",
    `
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { InMemoryContentStore } from "skimroom";
import { createSkimroomMcpServer } from "skimroom/mcp";
assert.ok(createSkimroomMcpServer({ store: new InMemoryContentStore() }));

// Talk to the installed CLI's own MCP server over STDIO.
const [, , cli, store, reference] = process.argv;
const child = spawn(process.execPath, [cli, "mcp", "serve", "--storage-dir", store], {
  stdio: ["pipe", "pipe", "inherit"],
});
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const request = async (id, method, params) => {
  send({ id, method, params });
  const message = JSON.parse((await lines.next()).value);
  assert.equal(message.id, id);
  return message.result;
};
await request(1, "initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "consumer", version: "1" },
});
send({ method: "notifications/initialized" });
const { tools } = await request(2, "tools/list", {});
assert.ok(tools.some((tool) => tool.name === "retrieve_original"));
const found = await request(3, "tools/call", {
  name: "retrieve_original",
  arguments: { reference },
});
// Agents show the model structuredContent instead of content when both exist.
assert.equal(found.structuredContent, undefined);
assert.match(found.content[1].text, /worker idle é/);
child.stdin.end();
const code = await new Promise((done) => child.once("close", done));
assert.equal(code, 0);
`,
    join(installed, "dist", "cli.js"),
    store,
    reference,
  );
  step("skimroom/mcp imports and the MCP server retrieves over STDIO");

  const tokenizer = (expectation: string) =>
    script(
      "tokenizer.mjs",
      `
import assert from "node:assert/strict";
import { createOpenAITokenEstimator } from "skimroom/tokenizers/openai";
const count = () => createOpenAITokenEstimator({ model: "gpt-4o" }).estimate("hello");
${expectation}
`,
    );
  tokenizer(`assert.throws(count, { name: "TokenizerUnavailableError" });`);
  install("gpt-tokenizer@^4.1.2");
  tokenizer("assert.equal(await count(), 1);");
  step("tokenizer explains the missing peer dependency, then works with it");

  writeFileSync(
    join(project, "types.ts"),
    `
import { optimize, type OptimizationResult } from "skimroom";
import { createSkimroomMcpServer } from "skimroom/mcp";
import { createOpenAITokenEstimator } from "skimroom/tokenizers/openai";
export const result: Promise<OptimizationResult> = optimize({ content: "{}", contentType: "json" });
export const values = [createSkimroomMcpServer, createOpenAITokenEstimator];
// @ts-expect-error the declarations must be real types, not \`any\`
await optimize({ content: 1, contentType: "json" });
`,
  );
  node([
    join(repository, "node_modules", "typescript", "bin", "tsc"),
    ...["--noEmit", "--strict", "--skipLibCheck", "--target", "es2023"],
    ...["--module", "nodenext", "--types", "node"],
    ...["--typeRoots", join(repository, "node_modules", "@types"), "types.ts"],
  ]);
  step("type declarations resolve for every export");

  await checkProxy(installed);
  await checkDashboard();
  process.stdout.write("Consumer test passed.\n");
}

try {
  await main();
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
