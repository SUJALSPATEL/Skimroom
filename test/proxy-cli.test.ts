import net from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { run, type CliRuntime } from "../src/cli.js";
import {
  anthropicHeaders,
  proxyRequest,
  startMockUpstream,
  VALID_MESSAGES_BODY,
  wait,
  type MockUpstream,
} from "./helpers/proxy.js";

const upstreams: MockUpstream[] = [];
const servers: net.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
  for (const upstream of upstreams.splice(0)) {
    await upstream.close();
  }
});

function capture() {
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
  return { io, stdout, stderr };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await wait(5);
  }
  if (!predicate()) {
    throw new Error("timed out waiting for condition");
  }
}

async function unusedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  return port;
}

describe("skimroom CLI: proxy help and validation", () => {
  it("documents proxy commands in help output", () => {
    const { io, stdout } = capture();
    expect(run(["--help"], io)).toBe(0);
    const help = stdout.join("");
    expect(help).toContain("proxy start");
    expect(help).toContain("proxy status");
    expect(help).toContain("wrap claude");
    expect(help).not.toContain("wrap codex");
    expect(help).toContain("doctor");
  });

  it("prints proxy usage for proxy, proxy --help, and nested --help", () => {
    for (const argv of [
      ["proxy"],
      ["proxy", "--help"],
      ["proxy", "start", "--help"],
      ["proxy", "status", "-h"],
    ]) {
      const { io, stdout, stderr } = capture();
      expect(run(argv, io)).toBe(0);
      expect(stdout.join("")).toContain("skimroom proxy start");
      expect(stderr.join("")).toBe("");
    }
  });

  it("rejects unknown proxy commands and options", async () => {
    const unknown = capture();
    expect(run(["proxy", "wrap", "claude"], unknown.io)).toBe(1);
    expect(unknown.stderr.join("")).toContain('unknown proxy command "wrap"');

    const badOption = capture();
    expect(await run(["proxy", "start", "--bogus"], badOption.io)).toBe(1);
    expect(badOption.stderr.join("")).toContain('Unknown option "--bogus"');

    const missingPort = capture();
    expect(await run(["proxy", "start", "--port"], missingPort.io)).toBe(1);
    expect(missingPort.stderr.join("")).toContain("--port requires an integer port");

    const invalidPort = capture();
    expect(await run(["proxy", "start", "--port", "99999"], invalidPort.io)).toBe(1);
    expect(invalidPort.stderr.join("")).toContain("Invalid port");
  });

  it("rejects non-loopback bind hosts and non-loopback status probes", async () => {
    const start = capture();
    expect(await run(["proxy", "start", "--host", "0.0.0.0"], start.io)).toBe(1);
    expect(start.stderr.join("")).toContain("loopback address");
    expect(start.stdout.join("")).not.toContain("Status: Running");

    for (const url of [
      "http://example.com:8787",
      "http://10.0.0.5:8787",
      "https://127.0.0.1:8787",
      "http://user:pass@127.0.0.1:8787",
      "http://127.0.0.1:8787/path",
      "not a url",
    ]) {
      const status = capture();
      expect(await run(["proxy", "status", "--url", url], status.io), url).toBe(1);
      expect(status.stderr.join(""), url).toContain("--url must be a loopback");
    }
  });

  it("accepts all loopback addresses for status probing", async () => {
    const probed: string[] = [];
    const payload = {
      name: "skimroom",
      version: "2026.1.0",
      status: "running",
      provider: "anthropic",
      providerName: "Anthropic",
      address: "http://127.0.0.2:8787",
      mode: "observe-only",
      optimization: "none",
      uptimeMs: 5,
    };
    for (const url of ["http://127.0.0.2:8787", "http://[::1]:8787"]) {
      const { io, stdout, stderr } = capture();
      const code = await run(["proxy", "status", "--url", url], io, {
        probeStatus: (statusUrl) => {
          probed.push(statusUrl);
          return Promise.resolve(payload);
        },
      });
      expect(code, url).toBe(0);
      expect(stdout.join(""), url).toContain("Status: Running");
      expect(stderr.join(""), url).toBe("");
    }
    expect(probed).toEqual([
      "http://127.0.0.2:8787/__skimroom/status",
      "http://[::1]:8787/__skimroom/status",
    ]);
  });

  it("reports an occupied port at startup without printing a running banner", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const occupied = net.createServer();
    servers.push(occupied);
    await new Promise<void>((resolve) => {
      occupied.listen(0, "127.0.0.1", () => {
        resolve();
      });
    });
    const address = occupied.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;

    const { io, stdout, stderr } = capture();
    expect(
      await run(
        ["proxy", "start", "--port", String(port), "--upstream-url", upstream.url],
        io,
      ),
    ).toBe(1);
    expect(stderr.join("")).toContain("already in use");
    expect(stdout.join("")).not.toContain("Status: Running");
  });
});

describe("skimroom CLI: proxy start and status lifecycle", () => {
  it("starts a real proxy, reports runtime diagnostics, and stops on signal", async () => {
    const upstream: MockUpstream = await startMockUpstream();
    upstreams.push(upstream);
    const { io, stdout, stderr } = capture();
    let triggerSignal: (() => void) | undefined;
    let cleanupCalled = false;
    const runtime: CliRuntime = {
      onSignal: (handler) => {
        triggerSignal = handler;
        return () => {
          cleanupCalled = true;
        };
      },
    };

    const outcome = run(
      ["proxy", "start", "--port", "0", "--upstream-url", upstream.url],
      io,
      runtime,
    );
    if (typeof outcome === "number") {
      throw new Error("expected proxy start to return a promise");
    }
    const exitCode = outcome;
    await waitFor(() => stdout.join("").includes("Status: Running"));
    const output = stdout.join("");
    expect(output).toContain("Skimroom Local Proxy");
    expect(output).toContain("Provider: Anthropic");
    expect(output).toContain("Mode: Observe-only");
    expect(output).toContain("Optimization: No request transformations");
    const match = /Address: (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
    expect(match).not.toBeNull();
    const proxyUrl = match?.[1] ?? "";

    // The address is real: forwarding and status probing both work.
    const forwarded = await proxyRequest(proxyUrl, {
      headers: anthropicHeaders(),
      body: JSON.stringify(VALID_MESSAGES_BODY),
    });
    expect(forwarded.statusCode).toBe(200);
    expect(upstream.requests).toHaveLength(1);

    const statusOut = capture();
    expect(await run(["proxy", "status", "--url", proxyUrl], statusOut.io)).toBe(0);
    expect(statusOut.stdout.join("")).toContain("Status: Running");
    expect(statusOut.stdout.join("")).toContain(`Address: ${proxyUrl}`);
    expect(statusOut.stdout.join("")).toContain("Provider: Anthropic");
    expect(statusOut.stderr.join("")).toBe("");

    triggerSignal?.();
    expect(await exitCode).toBe(0);
    expect(cleanupCalled).toBe(true);
    expect(stdout.join("")).toContain("Skimroom Local Proxy stopped.");
    expect(stderr.join("")).toBe("");

    const afterStop = capture();
    expect(await run(["proxy", "status", "--url", proxyUrl], afterStop.io)).toBe(1);
    expect(afterStop.stderr.join("")).toContain("no running Skimroom Local Proxy");
  });

  it("reports no running proxy for status when nothing is listening", async () => {
    const port = await unusedPort();
    const { io, stdout, stderr } = capture();
    expect(
      await run(["proxy", "status", "--url", `http://127.0.0.1:${String(port)}`], io),
    ).toBe(1);
    expect(stdout.join("")).toBe("");
    expect(stderr.join("")).toContain("no running Skimroom Local Proxy");
  });

  it("rejects unexpected status endpoint payloads", async () => {
    const { io, stderr } = capture();
    const code = await run(["proxy", "status"], io, {
      probeStatus: () => Promise.resolve({ name: "something-else" }),
    });
    expect(code).toBe(1);
    expect(stderr.join("")).toContain("unexpected response");
  });

  it("formats a tool-result optimization status payload", async () => {
    const { io, stdout, stderr } = capture();
    const code = await run(["proxy", "status"], io, {
      probeStatus: () =>
        Promise.resolve({
          name: "skimroom",
          version: "2026.1.0",
          status: "running",
          provider: "anthropic",
          providerName: "Anthropic",
          address: "http://127.0.0.1:8787",
          mode: "tool-results",
          optimization: "tool-results",
          uptimeMs: 5,
        }),
    });
    expect(code).toBe(0);
    expect(stdout.join("")).toContain("Mode: Tool-result optimization");
    expect(stdout.join("")).toContain("Optimization: Live tool-result optimization");
    expect(stderr.join("")).toBe("");

    // Mismatched mode/optimization pairs are rejected as unexpected payloads.
    const mismatched = capture();
    expect(
      await run(["proxy", "status"], mismatched.io, {
        probeStatus: () =>
          Promise.resolve({
            name: "skimroom",
            version: "2026.1.0",
            status: "running",
            provider: "anthropic",
            providerName: "Anthropic",
            address: "http://127.0.0.1:8787",
            mode: "tool-results",
            optimization: "none",
            uptimeMs: 5,
          }),
      }),
    ).toBe(1);
    expect(mismatched.stderr.join("")).toContain("unexpected response");
  });
});

describe("skimroom CLI: tool-result optimization options", () => {
  it("requires --optimize-tool-results for optimization options and a valid storage path", async () => {
    const cases: readonly [readonly string[], string][] = [
      [["--storage-dir", "relative/path"], "--optimize-tool-results"],
      [["--tool-result-strategies", "json-compaction"], "--optimize-tool-results"],
      [["--tool-result-min-bytes", "100"], "--optimize-tool-results"],
      [
        ["--optimize-tool-results", "--storage-dir", "relative/path"],
        "--storage-dir must be an absolute path",
      ],
      [
        ["--optimize-tool-results", "--tool-result-strategies", "bogus"],
        'Unknown tool-result strategy "bogus"',
      ],
      [
        ["--optimize-tool-results", "--tool-result-min-bytes", "0"],
        "--tool-result-min-bytes requires an integer",
      ],
      [
        ["--optimize-tool-results", "--tool-result-min-savings-ratio", "1"],
        "--tool-result-min-savings-ratio must be a finite number in [0, 1)",
      ],
    ];
    for (const [args, expected] of cases) {
      const { io, stdout, stderr } = capture();
      expect(await run(["proxy", "start", ...args], io, {}), args.join(" ")).toBe(1);
      expect(stderr.join(""), args.join(" ")).toContain(expected);
      expect(stdout.join(""), args.join(" ")).not.toContain("Status: Running");
    }
  });

  it("rejects a relative SKIMROOM_STORAGE_DIR when optimization is enabled", async () => {
    const { io, stderr } = capture();
    const code = await run(
      [
        "proxy",
        "start",
        "--port",
        "0",
        "--upstream-url",
        "http://127.0.0.1:9",
        "--optimize-tool-results",
      ],
      io,
      { env: { SKIMROOM_STORAGE_DIR: "relative" } },
    );
    expect(code).toBe(1);
    expect(stderr.join("")).toContain(
      "SKIMROOM_STORAGE_DIR must be an absolute path to a durable storage directory",
    );
  });

  it("ignores an ambient SKIMROOM_STORAGE_DIR for observe-only starts", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { io, stdout, stderr } = capture();
    let triggerSignal: (() => void) | undefined;
    const runtime: CliRuntime = {
      env: { SKIMROOM_STORAGE_DIR: "relative" },
      onSignal: (handler) => {
        triggerSignal = handler;
        return () => undefined;
      },
    };
    const outcome = run(
      ["proxy", "start", "--port", "0", "--upstream-url", upstream.url],
      io,
      runtime,
    );
    if (typeof outcome === "number") {
      throw new Error("expected proxy start to return a promise");
    }
    await waitFor(() => stdout.join("").includes("Status: Running"));
    expect(stdout.join("")).toContain("Mode: Observe-only");
    expect(stdout.join("")).toContain("Optimization: No request transformations");
    expect(stderr.join("")).toBe("");
    triggerSignal?.();
    expect(await outcome).toBe(0);
  });

  it("warns when log compaction is enabled without durable storage", async () => {
    const upstream = await startMockUpstream();
    upstreams.push(upstream);
    const { io, stdout, stderr } = capture();
    let triggerSignal: (() => void) | undefined;
    const runtime: CliRuntime = {
      onSignal: (handler) => {
        triggerSignal = handler;
        return () => undefined;
      },
    };
    const outcome = run(
      [
        "proxy",
        "start",
        "--port",
        "0",
        "--upstream-url",
        upstream.url,
        "--optimize-tool-results",
      ],
      io,
      runtime,
    );
    if (typeof outcome === "number") {
      throw new Error("expected proxy start to return a promise");
    }
    await waitFor(() => stdout.join("").includes("Status: Running"));
    expect(stdout.join("")).toContain("Mode: Tool-result optimization");
    expect(stderr.join("")).toContain("No durable storage directory configured");
    expect(stderr.join("")).toContain("reversible log compaction is skipped");
    expect(stderr.join("")).toContain("SKIMROOM_STORAGE_DIR");
    triggerSignal?.();
    expect(await outcome).toBe(0);
  });
});
