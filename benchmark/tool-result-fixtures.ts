/**
 * Representative Anthropic `tool_result` string payloads used to justify the
 * default live tool-result optimization thresholds.
 *
 * Each fixture is a plain string that a tool could return in a `tool_result`
 * content block: JSON API responses, test-runner output, server logs, diffs,
 * CSV rows, and prose. The set deliberately mixes payloads where optimization
 * is worthwhile with payloads where it must be skipped, so the defaults are
 * chosen from both sides of the boundary rather than from wins alone.
 */
import { createBenchmarkFixtures } from "./fixtures.js";

export interface ToolResultFixture {
  readonly name: string;
  readonly description: string;
  readonly content: string;
  /** Expected outcome after classification and default thresholds. */
  readonly expect: "optimized" | "skipped";
}

function gitDiff(): string {
  const files = ["src/proxy/local-proxy.ts", "src/proxy/transformation.ts"];
  const lines: string[] = [];
  for (const [index, file] of files.entries()) {
    lines.push(`diff --git a/${file} b/${file}`);
    lines.push(`index 1a2b3c4..${String(index + 5)}d6e7f8 100644`);
    lines.push(`--- a/${file}`);
    lines.push(`+++ b/${file}`);
    lines.push(`@@ -${String(120 + index * 40)},7 +${String(120 + index * 40)},9 @@`);
    for (let i = 0; i < 24; i += 1) {
      const context = `  const value${String(i)} = compute(${String(i)}, "option-${String((i * 3) % 7)}");`;
      lines.push(context);
      if (i % 6 === 0) {
        lines.push(`-  return oldBehavior(value${String(i)}, options);`);
        lines.push(
          `+  return newBehavior(value${String(i)}, options, { strict: true });`,
        );
      }
    }
  }
  return lines.join("\n");
}

function csvRows(rows: number): string {
  const header = "order_id,customer,status,currency,amount,created_at";
  const body = Array.from({ length: rows }, (_, index) => {
    const customer = `cust_${String(1000 + index)}`;
    const status = ["paid", "pending", "refunded"][index % 3] ?? "paid";
    return `${String(index + 1)},${customer},${status},USD,${String(10 + index * 3)}.50,2026-01-${String(1 + (index % 28)).padStart(2, "0")}T08:00:00Z`;
  });
  return [header, ...body].join("\n");
}

const PROSE = [
  "I inspected the repository and found the deployment script under scripts/deploy.",
  "It reads the environment name from RELEASE_ENV and then runs the migration step",
  "before rolling the service forward. The rollback path is only exercised when the",
  "health check fails twice in a row, which is why the staging run never covered it.",
  "No other configuration files reference the old bucket name after the rename.",
].join(" ");

function jsonServiceListing(serviceCount: number): string {
  const names = [
    "gateway",
    "checkout",
    "inventory",
    "billing",
    "notifications",
    "search",
    "identity",
    "reporting",
  ];
  return JSON.stringify(
    {
      ok: true,
      region: "eu-west-1",
      services: Array.from({ length: serviceCount }, (_, index) => ({
        name: names[index % names.length] ?? "service",
        replicas: 2 + (index % 3),
        healthy: 2 + (index % 3),
        version: `1.${String(index % 9)}.${String(index % 5)}`,
      })),
      checked_at: "2026-01-15T08:00:00Z",
    },
    null,
    2,
  );
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function shortRepeatedLog(lines: number): string {
  return Array.from(
    { length: lines },
    (_, index) =>
      `2026-01-15T08:00:${String(index % 60).padStart(2, "0")}Z INFO worker polled queue depth=0 inflight=0 retries=0`,
  ).join("\n");
}

/**
 * Returns the representative tool-result fixtures: the general purpose
 * benchmark fixtures re-labelled as tool output plus payload shapes that are
 * specific to tool results (diff, CSV, prose, boundary-size payloads).
 */
export function createToolResultFixtures(): readonly ToolResultFixture[] {
  // Generic fixtures inherit the default 1,024-byte floor: payloads below it
  // are skipped before any strategy runs, regardless of their content shape.
  const generic = createBenchmarkFixtures().map((fixture): ToolResultFixture => {
    const skipped = fixture.expect === "unchanged" || utf8Bytes(fixture.content) < 1_024;
    return {
      name: fixture.name,
      description: `Tool result shaped like ${fixture.description.toLowerCase()}`,
      content: fixture.content,
      expect: skipped ? "skipped" : "optimized",
    };
  });
  const specific: ToolResultFixture[] = [
    {
      name: "tool/json-services-just-above-min",
      description: "Pretty-printed service listing slightly above the 1,024-byte floor",
      content: jsonServiceListing(9),
      expect: "optimized",
    },
    {
      name: "tool/json-services-below-min",
      description: "Pretty-printed service listing just below the 1,024-byte floor",
      content: jsonServiceListing(3),
      expect: "skipped",
    },
    {
      name: "tool/log-repeat-14-lines",
      description:
        "Short polling burst whose raw savings barely exceed the notice overhead",
      content: shortRepeatedLog(14),
      expect: "optimized",
    },
    {
      name: "tool/log-repeat-4-lines",
      description: "Four repeated lines: below the minimum input size",
      content: shortRepeatedLog(4),
      expect: "skipped",
    },
    {
      name: "tool/git-diff",
      description: "Unified diff of two files",
      content: gitDiff(),
      expect: "skipped",
    },
    {
      name: "tool/csv-rows",
      description: "CSV export of 60 distinct order rows",
      content: csvRows(60),
      expect: "skipped",
    },
    {
      name: "tool/prose-explanation",
      description: "Single-line prose returned by a summarising tool",
      content: PROSE,
      expect: "skipped",
    },
  ];
  return [...specific, ...generic];
}
