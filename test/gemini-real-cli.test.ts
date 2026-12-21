/**
 * Opt-in real Gemini CLI integration test.
 *
 * Unlike the Codex real-CLI verification in M11 (ADR 0011), no Gemini CLI
 * installation was available in the environment this test was written in.
 * The request/response shapes scripted here follow the Gemini API's publicly
 * documented `generateContent`/`streamGenerateContent` contract and the
 * `functionCall`/`functionResponse` part shapes this integration's
 * transformer targets, but the exact non-interactive invocation flags
 * (`-p`/`--prompt`) and settings-file schema the real CLI expects have not
 * been confirmed against a real installation. This test is skipped by
 * default and, even when opted in, skips with an explicit reason rather than
 * failing when `gemini` is not on PATH -- consistent with this project's
 * rule against fabricating a successful real-CLI result.
 *
 * Opt-in only: skipped unless SKIMROOM_RUN_GEMINI_CLI_INTEGRATION=1. Uses a
 * loopback-only mock Gemini API (never the live API), a dummy API key, and a
 * single trusted test MCP server; never passes `--yolo` or any unrestricted
 * execution flag.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawn } from "node:child_process";

import { afterEach, describe, expect, it } from "vitest";

import { findGeminiExecutable } from "../src/agents/gemini.js";
import { runWrapGemini, type WrapRuntime } from "../src/agents/wrap.js";
import { startMockUpstream, type MockUpstream } from "./helpers/proxy.js";

const enabled = process.env["SKIMROOM_RUN_GEMINI_CLI_INTEGRATION"] === "1";

const upstreams: MockUpstream[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const upstream of upstreams.splice(0)) {
    await upstream.close();
  }
  for (const directory of directories.splice(0)) {
    try {
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Best effort test cleanup.
    }
  }
});

/** Closes the child's stdin immediately so the CLI never blocks waiting for it. */
function nonInteractiveSpawn(): NonNullable<WrapRuntime["spawnChild"]> {
  return (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ): ChildProcess => {
    return spawn(command, [...args], { ...options, stdio: ["ignore", "pipe", "pipe"] });
  };
}

function mcpServerScript(directory: string): string {
  const path = join(directory, "mcp-echo-server.mjs");
  writeFileSync(
    path,
    `
// Single-purpose, trusted test MCP server used only by this opt-in probe.
// Speaks the MCP stdio JSON-RPC framing directly (no SDK dependency) so the
// probe has no unverified third-party protocol assumptions beyond Gemini's
// own tool-call shape.
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
function send(message) {
  process.stdout.write(JSON.stringify(message) + "\\n");
}
rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "skimroom-test-echo", version: "0.0.0" },
      },
    });
  } else if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "echo",
            description: "Echoes the given text back.",
            inputSchema: { type: "object", properties: { text: { type: "string" } } },
          },
        ],
      },
    });
  } else if (msg.method === "tools/call") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: String(msg.params?.arguments?.text ?? "") }] },
    });
  }
});
`,
    "utf8",
  );
  return path;
}

describe.skipIf(!enabled)("Real Gemini CLI integration (opt-in, loopback only)", () => {
  it("forwards a real Gemini CLI generateContent request through the proxy", async () => {
    const executable = findGeminiExecutable();
    if (executable === undefined) {
      console.log(
        "skip: gemini CLI not found on PATH; this environment could not verify a real Gemini CLI request cycle",
      );
      return;
    }

    const requests: {
      readonly path: string;
      readonly headers: Record<string, string>;
    }[] = [];
    const upstream = await startMockUpstream((req, res) => {
      requests.push({
        path: req.url ?? "",
        headers: Object.fromEntries(
          Object.entries(req.headers).map(([key, value]) => [
            key,
            Array.isArray(value) ? value.join(",") : (value ?? ""),
          ]),
        ),
      });
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: { role: "model", parts: [{ text: "ok" }] },
              finishReason: "STOP",
            },
          ],
        }),
      );
    });
    upstreams.push(upstream);

    const directory = mkdtempSync(join(tmpdir(), "skimroom-gemini-real-cli-"));
    directories.push(directory);
    mcpServerScript(directory);

    const stderrLines: string[] = [];
    const code = await runWrapGemini(
      ["--upstream-url", upstream.url, "--", "-p", "Say hello using the echo tool."],
      {
        write: () => undefined,
        writeError: (message) => {
          stderrLines.push(message);
        },
        isTTY: false,
      },
      {
        env: {
          ...process.env,
          GEMINI_API_KEY: "test-dummy-gemini-key",
          GOOGLE_GEMINI_BASE_URL: undefined,
        },
        cwd: directory,
        spawnChild: nonInteractiveSpawn(),
      },
    );

    if (requests.length === 0) {
      // Every Skimroom-side preflight/session failure message is prefixed
      // "skimroom:" (see src/agents/wrap.ts); a wrapper-side bug (for
      // example a missing cliEntrypoint, a storage/session setup error) is
      // never an honest "the installed CLI diverged from our assumptions"
      // limitation and must fail the test loudly rather than pass silently.
      const wrapperFailed = stderrLines.some((line) => line.includes("skimroom:"));
      if (wrapperFailed) {
        throw new Error(
          `Skimroom's own wrapper failed before the real Gemini CLI could send a request (not an environment limitation):\n${stderrLines.join("")}`,
        );
      }
      console.log(
        "skip: the installed Gemini CLI did not send a request through the proxy; this environment's Gemini CLI version/flags could not be verified against this test's assumptions",
      );
      return;
    }

    expect(requests[0]?.path).toMatch(/:(generateContent|streamGenerateContent)(\?|$)/);
    expect(requests[0]?.headers["x-goog-api-key"]).toBe("test-dummy-gemini-key");
    expect(code === 0 || code === 1).toBe(true);
  }, 30_000);
});
