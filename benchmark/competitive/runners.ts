/** Feeds the same request sequences to each tool and returns what it would send. */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { simulateSession } from "./cache-simulator.js";
import type { Provider } from "./corpus/index.js";
import type { HeadroomLibraryMode, HeadroomProxyMode, SkimroomMode } from "./modes.js";
import { resolveStrategies } from "./modes.js";
import { replyBetween } from "./request-view.js";

export interface Sequence {
  readonly id: string;
  readonly provider: Provider;
  readonly bodies: readonly string[];
}

export interface StepResult {
  readonly body: string;
  readonly ms: number;
  /** What the tool says it did. */
  readonly note: string;
  readonly failure?: string;
  /** Skimroom only: the strategy behind each changed output, in request order. */
  readonly strategies?: readonly string[];
}

export interface SequenceResult {
  readonly id: string;
  readonly steps: readonly StepResult[];
}

export interface ToolRun {
  readonly sequences: readonly SequenceResult[];
  readonly excluded: readonly { readonly id: string; readonly reason: string }[];
  /** Facts about the run, copied into the result file. */
  readonly facts: Readonly<Record<string, unknown>>;
}

export interface WorkerInput {
  readonly strategies: readonly string[];
  readonly options: Readonly<Record<string, unknown>>;
  readonly sequences: readonly Sequence[];
}

export interface WorkerOutput {
  readonly sequences: {
    id: string;
    steps: StepResult[];
  }[];
  readonly peakRssBytes: number;
  readonly baselineRssBytes: number;
  readonly storedBytes: number;
  readonly acceptedOptions: readonly string[];
}

const here = (name: string): string => fileURLToPath(new URL(name, import.meta.url));

function runToCompletion(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeout: number,
): void {
  const result = spawnSync(command, args, {
    env,
    encoding: "utf8",
    timeout,
    maxBuffer: 1 << 26,
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} exited with ${String(result.status)}: ${(result.error?.message ?? result.stderr).slice(-2_000)}`,
    );
  }
}

function withDirectory<T>(use: (directory: string) => T): T {
  const directory = mkdtempSync(join(tmpdir(), "competitive-"));
  try {
    return use(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function runSkimroom(mode: SkimroomMode, sequences: readonly Sequence[]): ToolRun {
  const { used, missing } = resolveStrategies(mode);
  return withDirectory((directory) => {
    const input: WorkerInput = {
      strategies: used,
      options: mode.options ?? {},
      sequences,
    };
    writeFileSync(join(directory, "in.json"), JSON.stringify(input));
    runToCompletion(
      process.execPath,
      [
        "--import",
        "tsx",
        here("./skimroom-worker.ts"),
        join(directory, "in.json"),
        join(directory, "out.json"),
      ],
      process.env,
      300_000,
    );
    const output = JSON.parse(
      readFileSync(join(directory, "out.json"), "utf8"),
    ) as WorkerOutput;
    return {
      sequences: output.sequences,
      excluded: [],
      facts: {
        strategies: used,
        missingStrategies: missing,
        options: mode.options ?? {},
        resolvedOptions: output.acceptedOptions,
        latencyMeasures: "in-process transform() call, without a network hop",
        peakRssBytes: output.peakRssBytes,
        rssBeforeFirstRequestBytes: output.baselineRssBytes,
        retainedOriginalsBytes: output.storedBytes,
      },
    };
  });
}

/** Where the black-box Headroom installation lives and where its state may go. */
export interface HeadroomSetup {
  readonly python: string;
  /** Scratch directory. Nothing is written to the user's own Headroom directory. */
  readonly stateRoot: string;
}

/** Headroom's documented switches for its directories, network use, and telemetry. */
function headroomEnvironment(home: string): NodeJS.ProcessEnv {
  mkdirSync(join(home, "cwd"), { recursive: true });
  const env: NodeJS.ProcessEnv = {
    // Set before the home directory is redirected: the model cache is read in place.
    HF_HOME: join(homedir(), ".cache", "huggingface"),
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !/^HEADROOM_|_API_KEY$|_AUTH_TOKEN$|TARGET_API/.test(name),
      ),
    ),
    HOME: home,
    USERPROFILE: home,
    HEADROOM_WORKSPACE_DIR: join(home, "workspace"),
    HEADROOM_CONFIG_DIR: join(home, "config"),
    HEADROOM_OFFLINE: "1",
    HEADROOM_BEACON: "off",
    HEADROOM_TELEMETRY: "off",
    DO_NOT_TRACK: "1",
    HF_HUB_OFFLINE: "1",
    TRANSFORMERS_OFFLINE: "1",
    PYTHONUTF8: "1",
  };
  return env;
}

export function headroomVersion(setup: HeadroomSetup): string {
  const result = spawnSync(
    setup.python,
    ["-c", "from importlib.metadata import version; print(version('headroom-ai'))"],
    { encoding: "utf8" },
  );
  return result.stdout.trim();
}

export function headroomSize(setup: HeadroomSetup): unknown {
  const result = spawnSync(setup.python, [here("./headroom-size.py")], {
    encoding: "utf8",
  });
  return result.status === 0 ? (JSON.parse(result.stdout) as unknown) : undefined;
}

export function runHeadroomLibrary(
  mode: HeadroomLibraryMode,
  sequences: readonly Sequence[],
  setup: HeadroomSetup,
  name: string,
): ToolRun {
  const supported = sequences.filter(({ provider }) => provider === "anthropic");
  const env = headroomEnvironment(join(setup.stateRoot, name));
  return withDirectory((directory) => {
    writeFileSync(
      join(directory, "in.json"),
      JSON.stringify({ config: mode.config, sequences: supported }),
    );
    runToCompletion(
      setup.python,
      [
        here("./headroom-library.py"),
        join(directory, "in.json"),
        join(directory, "out.json"),
      ],
      env,
      3_600_000,
    );
    const output = JSON.parse(readFileSync(join(directory, "out.json"), "utf8")) as {
      sequences: { id: string; steps: StepResult[] }[];
    };
    return {
      sequences: output.sequences.map(({ id, steps }) => ({
        id,
        steps: steps.map((step) =>
          step.note.startsWith("FAILED") ? { ...step, failure: step.note } : step,
        ),
      })),
      excluded: sequences
        .filter(({ provider }) => provider !== "anthropic")
        .map(({ id }) => ({
          id,
          reason:
            "compress() takes message lists; Responses and Gemini bodies are not message lists",
        })),
      facts: {
        config: mode.config,
        defines: mode.defines,
        latencyMeasures: "in-process compress() call, first calls include model loading",
      },
    };
  });
}

interface Upstream {
  readonly server: Server;
  readonly url: string;
  readonly bodies: string[];
  /** Content of the next answer, set before each request. */
  reply: readonly unknown[];
}

/** Answers like each provider, with usage that a cache-aware proxy can learn from. */
async function startUpstream(): Promise<Upstream> {
  const upstream = { bodies: [] as string[], reply: [] as readonly unknown[] };
  const { bodies } = upstream;
  let conversation: string[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const url = request.url ?? "";
      if (request.method !== "POST") {
        response.writeHead(404).end();
        return;
      }
      bodies.push(body);
      response.setHeader("content-type", "application/json");
      if (url.includes("/responses")) {
        const completed = {
          type: "response.completed",
          response: {
            id: "resp_1",
            object: "response",
            status: "completed",
            output: upstream.reply,
            usage: { input_tokens: 100, output_tokens: 1, total_tokens: 101 },
          },
        };
        response.setHeader("content-type", "text/event-stream");
        response.end(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`);
      } else if (url.includes("/messages")) {
        // A new conversation starts with the shortest history.
        if (bodies.length > 1 && body.length < (bodies.at(-2)?.length ?? 0))
          conversation = [];
        conversation.push(body);
        const usage = simulateSession(conversation).steps.at(-1);
        response.end(
          JSON.stringify({
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-4-5-20250929",
            content:
              upstream.reply.length > 0 ? upstream.reply : [{ type: "text", text: "ok" }],
            stop_reason: upstream.reply.length > 0 ? "tool_use" : "end_turn",
            stop_sequence: null,
            usage: {
              input_tokens: usage?.uncached ?? 0,
              cache_creation_input_tokens: usage?.cacheWrite ?? 0,
              cache_read_input_tokens: usage?.cacheRead ?? 0,
              output_tokens: 1,
            },
          }),
        );
      } else {
        response.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: upstream.reply.length > 0 ? upstream.reply : [{ text: "ok" }],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              promptTokenCount: 100,
              candidatesTokenCount: 1,
              totalTokenCount: 101,
            },
          }),
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(upstream, {
    server,
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const PATHS: Readonly<Record<Provider, string>> = {
  anthropic: "/v1/messages",
  openai: "/v1/responses",
  gemini: "/v1beta/models/gemini-2.5-pro:generateContent",
};

/** Peak working set of the proxy's own process tree, asked from the OS. */
function peakMemory(pid: number): number | undefined {
  if (process.platform !== "win32") return undefined;
  const script = `$all = Get-CimInstance Win32_Process; $ids = @(${String(pid)}); do { $n = $ids.Count; $ids = @($ids + ($all | Where-Object { $ids -contains $_.ParentProcessId }).ProcessId | Sort-Object -Unique) } while ($ids.Count -gt $n); ($all | Where-Object { $ids -contains $_.ProcessId } | Measure-Object -Property PeakWorkingSetSize -Sum).Sum`;
  const result = spawnSync("powershell", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
  });
  const kilobytes = Number(result.stdout.trim());
  return Number.isFinite(kilobytes) && kilobytes > 0 ? kilobytes * 1024 : undefined;
}

function stop(child: ChildProcess): void {
  if (child.pid !== undefined && process.platform === "win32") {
    // Ends only the process tree this run started.
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"]);
  } else {
    child.kill();
  }
}

export async function runHeadroomProxy(
  mode: HeadroomProxyMode,
  sequences: readonly Sequence[],
  setup: HeadroomSetup,
  name: string,
): Promise<ToolRun> {
  const upstream = await startUpstream();
  const port = await freePort();
  const home = join(setup.stateRoot, name);
  const executable = join(setup.python, "..", "Scripts", "headroom.exe");
  const args = [
    "proxy",
    "--port",
    String(port),
    "--no-rate-limit",
    "--no-subscription-tracking",
    "--no-telemetry",
    "--anthropic-api-url",
    upstream.url,
    "--openai-api-url",
    upstream.url,
    "--gemini-api-url",
    upstream.url,
    ...mode.flags,
  ];
  const child = spawn(existsSync(executable) ? executable : "headroom", args, {
    env: headroomEnvironment(home),
    cwd: join(home, "cwd"),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  const collect = (chunk: Buffer): void => {
    log += chunk.toString("utf8");
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const base = `http://127.0.0.1:${String(port)}`;

  const send = async (
    provider: Provider,
    body: string,
    session: string,
  ): Promise<StepResult> => {
    const before = upstream.bodies.length;
    const started = performance.now();
    const response = await fetch(base + PATHS[provider], {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-api-key": "sk-not-a-key",
        authorization: "Bearer not-a-key",
        "x-goog-api-key": "not-a-key",
        "x-headroom-session-id": session,
      },
      body,
    });
    const answer = await response.text();
    const ms = performance.now() - started;
    const forwarded = upstream.bodies.slice(before).at(-1);
    const note = response.headers.get("x-headroom-transforms") ?? "";
    if (forwarded === undefined) {
      return {
        body,
        ms,
        note,
        failure: `nothing was forwarded (HTTP ${String(response.status)}): ${answer.slice(0, 160)}`,
      };
    }
    const failed = response.headers.get("x-headroom-compression-failed") === "true";
    return {
      body: forwarded,
      ms,
      note,
      ...(failed
        ? {
            failure:
              "proxy reported x-headroom-compression-failed and forwarded the original",
          }
        : {}),
    };
  };

  try {
    const deadline = Date.now() + 180_000;
    while (
      !(await fetch(`${base}/readyz`).then(
        (response) => response.ok,
        () => false,
      ))
    ) {
      if (child.exitCode !== null || Date.now() > deadline)
        throw new Error(`Headroom did not start: ${log.slice(-2_000)}`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    // Loads the model outside the measurement; the text is not part of the corpus.
    const warmup = {
      model: "claude-sonnet-4-5-20250929",
      max_tokens: 10,
      messages: [
        { role: "user", content: "Warm up." },
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "toolu_warm", name: "run_command", input: {} },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_warm",
              content: Array.from(
                { length: 60 },
                (_, index) =>
                  `The harbour pilot number ${String(index)} wrote a calm and rather wordy report about the weather near pier ${String(index * 7)}.`,
              ).join("\n"),
            },
          ],
        },
      ],
    };
    const warmupMs: number[] = [];
    for (let round = 0; round < 3; round += 1)
      warmupMs.push(
        Math.round(
          (
            await send(
              "anthropic",
              JSON.stringify({ ...warmup, max_tokens: 10 + round }),
              `warmup-${String(round)}`,
            )
          ).ms,
        ),
      );

    const results: SequenceResult[] = [];
    for (const sequence of sequences) {
      const steps: StepResult[] = [];
      for (const [index, body] of sequence.bodies.entries()) {
        upstream.reply = replyBetween(body, sequence.bodies[index + 1]);
        steps.push(await send(sequence.provider, body, sequence.id));
      }
      results.push({ id: sequence.id, steps });
      if (results.length % 10 === 0)
        console.error(`  ${name}: ${String(results.length)}/${String(sequences.length)}`);
    }
    const stats = (await (await fetch(`${base}/stats`)).json()) as Record<
      string,
      unknown
    >;
    const kompress = log
      .split("\n")
      .filter((line) => line.includes("kompress_compressor"));
    const store = join(home, "workspace", "ccr_store.db");
    return {
      sequences: results,
      excluded: [],
      facts: {
        flags: mode.flags,
        defines: mode.defines,
        latencyMeasures: "HTTP round trip through the proxy to a local mock upstream",
        warmupMs,
        peakRssBytes: child.pid === undefined ? undefined : peakMemory(child.pid),
        retainedOriginalsBytes: [store, `${store}-wal`].reduce(
          (sum, path) => sum + (existsSync(path) ? statSync(path).size : 0),
          0,
        ),
        compressionsByStrategy: stats["compressions_by_strategy"],
        // Its own log names the backend for every slow inference: proof that the model ran.
        mlInferenceLogLines: kompress.filter((line) => line.includes("inference_ms"))
          .length,
        mlLogSample:
          kompress
            .find((line) => line.includes("inference_ms"))
            ?.replace(/^.*INFO - /, "")
            .trim() ?? null,
      },
    };
  } finally {
    stop(child);
    upstream.server.closeAllConnections();
    upstream.server.close();
  }
}
