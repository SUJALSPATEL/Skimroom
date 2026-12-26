import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createSkimroom } from "../src/skimroom.js";
import { DurableContentStore } from "../src/storage/durable-content-store.js";
import {
  claudeMcpConfig,
  codexMcpOverride,
  configuredCli,
  createTemporaryWorkspace,
  runAgentCli,
  type TemporaryWorkspace,
} from "./helpers/real-agents.js";

/**
 * Model use of retrieved content: given only an optimized log, does a live
 * model call `retrieve_original` and answer from what comes back?
 *
 * THESE TESTS USE THE DEVELOPER'S OWN SIGNED-IN SUBSCRIPTION. They run only
 * with SKIMROOM_RUN_LIVE_AGENT_TESTS=1 plus SKIMROOM_CLAUDE_REAL_CLI and/or
 * SKIMROOM_CODEX_REAL_CLI. Expect two model requests per agent: one that calls
 * the tool and one that answers. The tests ignore the agents' user settings,
 * register the server for one invocation, and never read credentials; the CLIs
 * sign in by themselves. API-key variables are removed so a run cannot be
 * billed to an API account.
 */

const live = process.env["SKIMROOM_RUN_LIVE_AGENT_TESTS"] === "1";
const claudePath = live ? configuredCli("SKIMROOM_CLAUDE_REAL_CLI") : undefined;
const codexPath = live ? configuredCli("SKIMROOM_CODEX_REAL_CLI") : undefined;

const CLAUDE_TOOL = "mcp__skimroom__retrieve_original";
const TARGET_TIME = "2026-01-01T00:00:50Z";
const AGENT_TIMEOUT_MS = 150_000;

const workspaces: TemporaryWorkspace[] = [];

afterEach(async () => {
  for (const workspace of workspaces.splice(0)) {
    await workspace.cleanup();
  }
});

interface Scenario {
  readonly workspace: TemporaryWorkspace;
  readonly prompt: string;
  readonly sentinel: string;
  readonly reference: string;
}

/** Stores a log and builds a prompt from its optimized form only. */
async function createScenario(): Promise<Scenario> {
  const workspace = createTemporaryWorkspace();
  workspaces.push(workspace);
  const sentinel = randomBytes(16).toString("hex");
  const log = Array.from({ length: 100 }, (_, index) => {
    const time = new Date(Date.UTC(2026, 0, 1, 0, 0, index))
      .toISOString()
      .replace(".000Z", "Z");
    const traceId = time === TARGET_TIME ? sentinel : randomBytes(16).toString("hex");
    return `${time} worker polled queue depth=0 trace_id=${traceId}`;
  }).join("\n");
  const skimroom = createSkimroom({
    storage: new DurableContentStore({ directory: workspace.storageDirectory }),
  });
  const result = await skimroom.optimize({ content: log, contentType: "log" });
  return {
    workspace,
    sentinel,
    reference: result.originalReference ?? "",
    prompt: [
      `What is the trace_id of the log line at ${TARGET_TIME}?`,
      "The log below was shortened. Its full text is available from the Skimroom retrieve_original tool.",
      "Reply with the trace_id only, or UNKNOWN if you cannot find it.",
      "",
      result.optimizedContent,
    ].join("\n"),
  };
}

/** The parent environment without API keys, gateways or an outer agent session. */
function subscriptionEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    const agentHome = /^(CODEX_HOME|CLAUDE_CONFIG_DIR)$/i.test(key);
    if (
      value !== undefined &&
      (agentHome || !/^(codex|openai|anthropic|claude|skimroom)/i.test(key))
    ) {
      env[key] = value;
    }
  }
  return env;
}

function jsonLines(stdout: string): Record<string, unknown>[] {
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("live retrieval scenario", () => {
  it("gives the model the reference but not the answer", async () => {
    const { prompt, sentinel, reference } = await createScenario();
    expect(reference).toMatch(/^skimroom:\/\/v1\/[0-9a-f]{64}$/);
    expect(prompt).toContain(reference);
    expect(prompt).not.toContain(sentinel);
  });
});

describe.skipIf(claudePath === undefined)(
  "live Claude uses retrieved text (uses your subscription; needs SKIMROOM_RUN_LIVE_AGENT_TESTS=1 and SKIMROOM_CLAUDE_REAL_CLI)",
  () => {
    it("answers with a value found only in the original", async () => {
      const { workspace, prompt, sentinel } = await createScenario();
      const run = await runAgentCli({
        cliPath: claudePath ?? "",
        args: [
          "--print",
          "--output-format",
          "stream-json",
          "--verbose",
          "--mcp-config",
          claudeMcpConfig(workspace.storageDirectory),
          "--strict-mcp-config",
          "--setting-sources",
          "",
          "--tools",
          "",
          "--allowedTools",
          CLAUDE_TOOL,
          "--no-session-persistence",
        ],
        prompt,
        cwd: workspace.workDir,
        env: subscriptionEnvironment(),
        timeoutMs: AGENT_TIMEOUT_MS,
      });
      expect(run.timedOut).toBe(false);
      expect(run.exitCode).toBe(0);
      const events = jsonLines(run.stdout);
      const toolCalls = events
        .filter((event) => event["type"] === "assistant")
        .flatMap((event) => {
          const message = event["message"] as { content?: { name?: string }[] };
          return message.content ?? [];
        })
        .filter((block) => block.name === CLAUDE_TOOL);
      expect(toolCalls.length).toBeGreaterThan(0);
      const answer = events.find((event) => event["type"] === "result")?.["result"];
      expect(answer).toContain(sentinel);
    }, 180_000);
  },
);

describe.skipIf(codexPath === undefined)(
  "live Codex uses retrieved text (uses your subscription; needs SKIMROOM_RUN_LIVE_AGENT_TESTS=1 and SKIMROOM_CODEX_REAL_CLI)",
  () => {
    it("answers with a value found only in the original", async () => {
      const { workspace, prompt, sentinel } = await createScenario();
      const answerPath = join(workspace.root, "answer.txt");
      const run = await runAgentCli({
        cliPath: codexPath ?? "",
        args: [
          "exec",
          "--ephemeral",
          "--ignore-user-config",
          "--ignore-rules",
          "--skip-git-repo-check",
          "--sandbox",
          "read-only",
          "--json",
          "--output-last-message",
          answerPath,
          "-c",
          codexMcpOverride(workspace.storageDirectory),
          "-",
        ],
        prompt,
        cwd: workspace.workDir,
        env: subscriptionEnvironment(),
        timeoutMs: AGENT_TIMEOUT_MS,
      });
      expect(run.timedOut).toBe(false);
      expect(run.exitCode).toBe(0);
      const toolCalls = jsonLines(run.stdout)
        .filter((event) => event["type"] === "item.completed")
        .map((event) => event["item"] as { type?: string; tool?: string })
        .filter(
          (item) => item.type === "mcp_tool_call" && item.tool === "retrieve_original",
        );
      expect(toolCalls.length).toBeGreaterThan(0);
      expect(readFileSync(answerPath, "utf8")).toContain(sentinel);
    }, 180_000);
  },
);
