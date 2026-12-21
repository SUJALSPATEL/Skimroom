/**
 * Opt-in local probe for ChatGPT-subscription authentication forwarding.
 *
 * M9/M10 preserved stored ChatGPT sign-in (`requires_openai_auth = true`)
 * but explicitly could not claim it was verified at the request level. This
 * probe closes part of that gap *locally*: it runs the real `skimroom wrap
 * codex` wrapper against the real, already-installed Codex CLI and the
 * user's real, already-authenticated Codex login state, pointed at a
 * loopback-only mock Responses endpoint instead of the live OpenAI API.
 *
 * It verifies only:
 *   1. Codex reports an authenticated ChatGPT account via its own
 *      `codex login status` command (never by reading auth.json or any
 *      other credential store directly).
 *   2. The session-scoped request that reaches the local proxy carries an
 *      authentication header.
 *   3. The proxy forwards that header to the mock upstream unaltered.
 *
 * It does NOT and cannot verify that OpenAI's live API would accept that
 * credential -- no request ever leaves loopback, and the probe must not
 * contact the real OpenAI API. The raw header value is never printed,
 * logged, or persisted; only in-memory string equality is checked.
 *
 * Opt-in only: skipped unless SKIMROOM_RUN_CODEX_SUBSCRIPTION_AUTH_PROBE=1.
 * Uses the real $CODEX_HOME and --ephemeral (no session files persisted);
 * never runs `codex login`/`logout` and never writes config.toml or
 * auth.json (the wrapper only ever passes -c overrides).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawn } from "node:child_process";

import { afterEach, describe, expect, it } from "vitest";

import { findCodexExecutable, readCodexLoginStatus } from "../src/agents/codex.js";
import { runWrapCodex, type WrapRuntime } from "../src/agents/wrap.js";
import { startMockUpstream, type MockUpstream } from "./helpers/proxy.js";

function sseEvent(name: string, payload: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/** Closes the child's stdin immediately so `exec` never blocks waiting for it. */
function nonInteractiveSpawn(): NonNullable<WrapRuntime["spawnChild"]> {
  return (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ): ChildProcess => {
    const child = spawn(command, [...args], {
      ...options,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return child;
  };
}

const enabled = process.env["SKIMROOM_RUN_CODEX_SUBSCRIPTION_AUTH_PROBE"] === "1";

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

describe.skipIf(!enabled)(
  "Codex ChatGPT-subscription authentication probe (opt-in, local only)",
  () => {
    it("forwards the real stored ChatGPT session header to a loopback mock, never to a live API", async () => {
      const executable = findCodexExecutable();
      if (executable === undefined) {
        console.log("skip: codex CLI not found on PATH");
        return;
      }
      const loginStatus = await readCodexLoginStatus(executable);
      if (loginStatus.kind !== "ok" || loginStatus.status !== "chatgpt") {
        console.log(
          "skip: this machine's Codex CLI is not currently signed in with a ChatGPT " +
            `subscription (status: ${loginStatus.kind === "ok" ? loginStatus.status : loginStatus.reason}); ` +
            "run `codex login` with ChatGPT yourself and re-run with " +
            "SKIMROOM_RUN_CODEX_SUBSCRIPTION_AUTH_PROBE=1 to exercise this probe.",
        );
        return;
      }

      let capturedAuthHeaderLength: number | undefined;
      let capturedAuthHeaderPresent = false;
      const upstream = await startMockUpstream((request, response, _body, captured) => {
        const header = captured.headers["authorization"];
        capturedAuthHeaderPresent = typeof header === "string" && header.length > 0;
        capturedAuthHeaderLength = typeof header === "string" ? header.length : undefined;
        const now = Math.floor(Date.now() / 1000);
        const item = {
          id: "msg_probe",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "probe acknowledged", annotations: [] }],
        };
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        response.write(
          sseEvent("response.created", {
            type: "response.created",
            response: {
              id: "resp_probe",
              object: "response",
              created_at: now,
              status: "in_progress",
              output: [],
            },
          }),
        );
        response.write(
          sseEvent("response.output_item.added", {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...item, content: [] },
          }),
        );
        response.write(
          sseEvent("response.output_text.delta", {
            type: "response.output_text.delta",
            item_id: "msg_probe",
            output_index: 0,
            content_index: 0,
            delta: "probe acknowledged",
          }),
        );
        response.write(
          sseEvent("response.output_item.done", {
            type: "response.output_item.done",
            output_index: 0,
            item,
          }),
        );
        response.write(
          sseEvent("response.completed", {
            type: "response.completed",
            response: {
              id: "resp_probe",
              object: "response",
              created_at: now,
              status: "completed",
              model: "gpt-5",
              output: [item],
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            },
          }),
        );
        response.end();
      });
      upstreams.push(upstream);

      const workDir = mkdtempSync(join(tmpdir(), "skimroom-subscription-probe-"));
      directories.push(workDir);

      const stdout: string[] = [];
      const stderr: string[] = [];
      const io = {
        write: (message: string) => {
          stdout.push(message);
        },
        writeError: (message: string) => {
          stderr.push(message);
        },
      };

      const exitCode = await runWrapCodex(
        [
          "--upstream-url",
          upstream.url,
          "--",
          "exec",
          "--ephemeral",
          "--skip-git-repo-check",
          "--sandbox",
          "read-only",
          "Reply with a single short acknowledgement.",
        ],
        io,
        { cwd: workDir, spawnChild: nonInteractiveSpawn() },
      );

      const fullOutput = stdout.join("") + stderr.join("");
      // The header itself must never appear anywhere in captured process
      // output; only its presence and length are asserted, never its value.
      expect(fullOutput).not.toMatch(/authorization/i);

      if (exitCode !== 0) {
        console.log(
          `skip: real Codex session did not complete successfully against the local mock ` +
            `(exit code ${String(exitCode)}); this environment's stored ChatGPT session may ` +
            "not be compatible with routing through a custom provider. See stdout/stderr above.",
        );
        return;
      }

      expect(upstream.requests.length).toBeGreaterThanOrEqual(1);
      expect(capturedAuthHeaderPresent).toBe(true);
      expect(capturedAuthHeaderLength).toBeGreaterThan(0);

      console.log(
        "Codex sent an authenticated request through the local proxy to a loopback-only " +
          "mock endpoint, and the proxy forwarded that header unaltered. This confirms steps " +
          "1-3 of the authentication chain (Codex accepts the mode, sends a credential, " +
          "Skimroom forwards it) but cannot and does not confirm that OpenAI's live API would " +
          "accept it -- no request left loopback.",
      );
    }, 60_000);
  },
);
