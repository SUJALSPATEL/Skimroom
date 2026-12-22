/**
 * Representative `custom_tool_call_output.output` block content for the
 * Codex Code-Mode optimization benchmark: real shell/MCP output shapes
 * surfaced through Codex's default `exec` execution path (ADR 0011).
 */
export interface CustomToolOutputFixture {
  readonly name: string;
  readonly description: string;
  /** Each entry is one `input_text` block's `text`. */
  readonly blocks: readonly string[];
}

function repetitiveShellLog(lines: number): string {
  return Array.from(
    { length: lines },
    (_, index) =>
      `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}Z worker polled queue-depth=0 inflight=0 retries=0`,
  ).join("\n");
}

function jsonToolOutput(records: number): string {
  return JSON.stringify(
    {
      items: Array.from({ length: records }, (_, index) => ({
        id: index,
        name: `item-${String(index)}`,
        tags: ["alpha", "beta", "gamma"],
      })),
      total: records,
    },
    null,
    2,
  );
}

export function createCustomToolOutputFixtures(): readonly CustomToolOutputFixture[] {
  return [
    {
      name: "mcp-tool-repetitive-log",
      description: "A single large repetitive log returned through an MCP tool call.",
      blocks: [repetitiveShellLog(120)],
    },
    {
      name: "mcp-tool-json-output",
      description: "A single large JSON tool result returned through Code Mode.",
      blocks: [jsonToolOutput(40)],
    },
    {
      name: "multiple-text-blocks",
      description:
        "Several independent input_text blocks in one output array (log + JSON + a short note).",
      blocks: ["ok", jsonToolOutput(20), repetitiveShellLog(80)],
    },
    {
      name: "small-block-below-threshold",
      description: "A short block that stays below the default minimum input size.",
      blocks: ["exit code 0"],
    },
  ];
}
