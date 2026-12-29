/** Defects found by an independent review, each with the input that showed it. */
import { describe, expect, it } from "vitest";

import { createAnthropicToolResultTransformer } from "../src/providers/anthropic-transform.js";
import { createOpenAiFunctionOutputTransformer } from "../src/providers/openai-transform.js";
import { RepeatTracker } from "../src/proxy/repeat-reference.js";
import {
  classifyToolResult,
  evaluateToolResult,
  resolveToolResultConfig,
} from "../src/proxy/transformation.js";
import { TOOL_RESULT_STRATEGY_NAMES } from "../src/proxy/transformation-types.js";
import type { ContentReference } from "../src/storage/content-store.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";
import { lineNumbersStrategy } from "../src/strategies/line-numbers.js";
import { shortenTerminalOutput } from "../src/strategies/terminal-output.js";

const signal = new AbortController().signal;

function config() {
  return resolveToolResultConfig({
    enabled: true,
    strategies: TOOL_RESULT_STRATEGY_NAMES,
    storage: new InMemoryContentStore(),
  });
}

function terminal(lines: readonly string[]): string {
  const content = lines.join("\n");
  const result = shortenTerminalOutput(content);
  return result.status === "shortened" ? result.content : content;
}

const range = (count: number, line: (index: number) => string): string[] =>
  Array.from({ length: count }, (_, index) => line(index));

describe("output printed by tests is not a test result", () => {
  it("vitest: lines below captured output", () => {
    const printed = [
      "   ✓ users: 42 rows copied, 7 left behind",
      "   ✓ orders: 0 rows copied, table is empty",
    ];
    const out = terminal([
      " RUN  v3.0.5 /home/me/app",
      "",
      " ✓ src/a.test.ts (2 tests) 5ms",
      "stdout | src/b.test.ts > copies tables",
      ...printed,
      "",
      " ✓ src/b.test.ts (3 tests) 5ms",
      "",
      " Test Files  2 passed (2)",
      "      Tests  5 passed (5)",
      "   Start at  10:11:12",
      "   Duration  300ms",
    ]);
    for (const line of printed) expect(out).toContain(line);
  });

  it("jest: lines inside a console block", () => {
    const printed = [
      "    ✓ users: 42 rows copied, 7 left behind",
      "    ✓ orders: 0 rows copied, table is empty",
    ];
    const out = terminal([
      "PASS src/a.test.js",
      "  console.log",
      ...printed,
      "",
      "      at Object.log (src/a.test.js:3:11)",
      "",
      "Test Suites: 1 passed, 1 total",
      "Tests:       2 passed, 2 total",
      "Snapshots:   0 total",
      "Time:        0.5 s",
    ]);
    for (const line of printed) expect(out).toContain(line);
  });

  it("pytest: text between a test's name and its result", () => {
    const run = (glued: string): string =>
      terminal([
        "============================= test session starts ==============================",
        "collected 30 items",
        "",
        ...range(29, (index) => `tests/test_bank.py::test_n${String(index)} PASSED`),
        glued,
        "",
        "============================== 30 passed in 0.10s ==============================",
      ]);
    for (const glued of [
      "tests/test_bank.py::test_balance final balance=41.97 rows=12 PASSED",
      "tests/test_bank.py::test_balance[usd] rows=[1, 2] PASSED",
      "tests/test_bank.py::test_balance total 7 a::b PASSED",
    ]) {
      expect(run(glued)).toContain(glued);
    }
    // Spaces inside the parameters belong to the name.
    expect(run("tests/test_bank.py::test_balance[a b] PASSED")).toContain(
      "30 passing tests omitted",
    );
  });

  it("cargo: text between a test's name and its result", () => {
    const glued = "test db::load ... 42 rows left behind ... ok";
    const out = terminal([
      "running 30 tests",
      ...range(29, (index) => `test bank::account_${String(index)} ... ok`),
      glued,
      "",
      "test result: ok. 30 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s",
    ]);
    expect(out).toContain(glued);
  });
});

describe("references to earlier output", () => {
  it("name the content block when the earlier output had several", async () => {
    const alpha = range(40, (index) => `alpha ${String(index)} value`).join("\n");
    const beta = range(40, (index) => `beta ${String(index)} value`).join("\n");
    const result = (id: string, texts: readonly string[]) => ({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          content: texts.map((text) => ({ type: "text", text })),
        },
      ],
    });
    const body = Buffer.from(
      JSON.stringify({
        messages: [result("a1", [alpha, beta]), result("a2", [`new line\n${beta}`])],
      }),
    );
    const strict = resolveToolResultConfig({
      enabled: true,
      strategies: ["repeat-reference"],
      minInputBytes: 1,
      minSavingsBytes: 1,
      minSavingsRatio: 0.01,
      storage: new InMemoryContentStore(),
    });
    const outcome = await createAnthropicToolResultTransformer(strict).transform(body, {
      requestId: "r",
      requestBytes: body.length,
      signal,
    });
    expect(outcome.kind === "transformed" && outcome.body.toString("utf8")).toContain(
      "same as output lines 2-39 of the earlier call `a1`, content block 2]",
    );
  });

  it("search long lines in linear time", async () => {
    const repeats = new RepeatTracker(config(), true);
    await repeats.evaluate(
      range(60, (index) => `row ${String(index)}`).join("\n"),
      { id: "a1" },
      signal,
    );
    const text = `${range(60, (index) => `row ${String(index)}`).join("\n")}\n${"status".repeat(50_000)}`;
    const started = performance.now();
    await repeats.evaluate(text, { id: "a2" }, signal);
    // Quadratic matching took over 10 s here.
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

it("keeps a retrieved original that a Code Mode script returns through wait", async () => {
  const original = range(80, () => "worker polled depth=0 retries=0").join("\n");
  const body = Buffer.from(
    JSON.stringify({
      input: [
        {
          type: "custom_tool_call",
          call_id: "c1",
          name: "exec",
          input: "text(await tools.retrieve_original({}))",
        },
        {
          type: "custom_tool_call_output",
          call_id: "c1",
          output: [{ type: "input_text", text: "Script running" }],
        },
        { type: "function_call", call_id: "c2", name: "wait", arguments: "{}" },
        { type: "function_call_output", call_id: "c2", output: original },
      ],
    }),
  );
  const outcome = await createOpenAiFunctionOutputTransformer(config()).transform(body, {
    requestId: "r",
    requestBytes: body.length,
    signal,
  });
  expect(outcome.kind).toBe("unchanged");
});

it("does not take ids of a table with empty names for line numbers", async () => {
  const rows = range(
    200,
    (i) => `${String(i + 1)}\t${i % 9 === 0 ? "" : `name${String(i)}`}`,
  );
  const outcome = await lineNumbersStrategy.apply(rows.join("\n"), {
    contentType: "log",
    canRetain: false,
    retain: () => Promise.reject(new Error("not used")),
  });
  expect(outcome.status).toBe("unchanged");
});

it("shortens a coloured test run and keeps the failure and its original", async () => {
  const esc = String.fromCharCode(27);
  const green = (text: string): string => `${esc}[32m${text}${esc}[39m`;
  const run = [
    " RUN  v3.0.5 /home/me/app",
    "",
    ...range(
      60,
      (index) => ` ${green("✓")} src/a.test.ts > adds item ${String(index)} 1ms`,
    ),
    ` ${esc}[31m×${esc}[39m src/a.test.ts > removes items 4ms`,
    "",
    ` Test Files  ${esc}[31m1 failed${esc}[39m (1)`,
    `      Tests  ${esc}[31m1 failed${esc}[39m | ${green("60 passed")} (61)`,
    "   Start at  10:11:12",
    "   Duration  300ms",
  ].join("\n");
  const settings = config();
  const classification = classifyToolResult(run);
  if ("kind" in classification) throw new Error("Coloured output was refused");
  const result = await evaluateToolResult(run, classification, settings, signal);
  if (result.status !== "optimized") throw new Error("Nothing was shortened");
  expect(result.strategy).toBe("terminal-output");
  expect(result.deliveredContent).toContain("60 passing tests omitted");
  expect(result.deliveredContent).toContain("× src/a.test.ts > removes items 4ms");
  const reference = /skimroom:\/\/v1\/[0-9a-f]{64}/.exec(result.deliveredContent)?.[0];
  const stored = await settings.storage?.get(reference as ContentReference);
  expect(stored?.content).toBe(run);
});
