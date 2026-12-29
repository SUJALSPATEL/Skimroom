import { describe, expect, it } from "vitest";

import { shortenTerminalOutput } from "../src/strategies/terminal-output.js";
import {
  findLostDiagnostics,
  isDiagnostic,
} from "../src/strategies/terminal/diagnostics.js";
import { parseLines, type RegroupedBlock } from "../src/strategies/terminal/document.js";
import {
  decodeFindings,
  encodeFindings,
  type Finding,
} from "../src/strategies/terminal/lint-layout.js";

const DIAGNOSTICS = [
  "Error: ok",
  "12 warnings",
  "3 tests failed",
  "FATAL out of space",
  "thread 'main' panicked at src/main.rs:4:5:",
  "java.lang.IllegalStateException: passed twice",
  "assertion passed the wrong value",
  "permission denied",
  "found 3 vulnerabilities",
  "util.inherits is deprecated",
  "Severity: critical",
  "not ok 3 - rounds",
  "✗ build",
  "× build",
  "✖ build",
  "Process exited with code 137",
  '{"exitCode": 2}',
  "exit status 1",
  "src/cart.ts:12:5",
  "part10:12:05",
  "src/cart.ts(12,5): bad",
  "    at main (cart.js)",
  '  File "cart.py", line 3, in main',
  "goroutine 7 [running]:",
  "Expected: 1",
  "Received: 2",
  "- pass",
  "+ ok",
  "E       1 == 2",
  "> 3 | total()",
];

const HARMLESS = [
  " ✓ test/cart.test.ts > cart > adds 1ms",
  "ok 4 - adds",
  "exit code 0",
  "--- PASS: TestAdd (0.00s)",
  "      ---",
  "   Compiling serde v1.0.230",
  "done in 4s",
  "08:00:15 Waiting for 1 of 8 replicas",
];

describe("isDiagnostic", () => {
  it.each(DIAGNOSTICS)("recognises %j", (line) => {
    expect(isDiagnostic(line)).toBe(true);
  });
  it.each(HARMLESS)("does not report %j", (line) => {
    expect(isDiagnostic(line)).toBe(false);
  });
});

describe("findLostDiagnostics", () => {
  const input = ["start", ...DIAGNOSTICS, "end"].join("\n");

  it("accepts output that lost harmless lines, colour codes and line ends only", () => {
    const esc = String.fromCharCode(27);
    const coloured = DIAGNOSTICS.map((line) => `${esc}[31m${line}${esc}[0m`);
    expect(
      findLostDiagnostics(
        ["start", ...coloured, "end"].join("\r\n"),
        DIAGNOSTICS.join("\n"),
      ),
    ).toBeUndefined();
  });

  it.each(DIAGNOSTICS)("reports %j when it is missing or altered", (line) => {
    const without = DIAGNOSTICS.filter((other) => other !== line);
    expect(findLostDiagnostics(input, without.join("\n"))).toBeDefined();
    const altered = DIAGNOSTICS.map((other) => (other === line ? `${line}.` : other));
    expect(findLostDiagnostics(input, altered.join("\n"))).toBeDefined();
  });

  it("reports a repeated diagnostic that is there only once, and a changed order", () => {
    expect(findLostDiagnostics("error a\nx\nerror a", "error a")).toBe("error a");
    expect(findLostDiagnostics("error a\nerror b", "error b\nerror a")).toBe("error b");
  });

  it("looks into lines that were redrawn with carriage returns", () => {
    expect(findLostDiagnostics("10%\rerror: disk\r100%", "100%")).toBe("error: disk");
  });
});

describe("a broken parser", () => {
  const log = [
    ...Array.from({ length: 30 }, (_, i) => `row ${String(i)} imported without remarks`),
    "Error: row 31 has no price",
    "src/import.ts:12:5",
    "finished",
  ];
  const content = log.join("\n");
  const omitting = (lines: readonly number[]) => () => [
    { format: "broken", groups: [{ lines, marker: "[... x]" }] },
  ];

  it("gets harmless lines past the safety net, so the test below means something", () => {
    const lines = Array.from({ length: 30 }, (_, i) => i);
    expect(shortenTerminalOutput(content, [omitting(lines)]).status).toBe("shortened");
  });

  it.each(log.map((_, index) => index))(
    "cannot shift its claim by %i lines and lose a diagnostic",
    (shift) => {
      const lines = Array.from({ length: 5 }, (_, i) => i + shift);
      const result = shortenTerminalOutput(content, [omitting(lines)]);
      const kept = result.status === "shortened" ? result.content : content;
      expect(kept).toContain("Error: row 31 has no price\nsrc/import.ts:12:5");
    },
  );

  it("cannot claim one line twice", () => {
    expect(shortenTerminalOutput(content, [omitting([1, 2]), omitting([2, 3])])).toEqual({
      status: "unchanged",
      message: "Two formats claim the same line",
    });
  });
});

describe("regrouped findings", () => {
  const input = [
    "/work/shop/cart.ts",
    "  1:2   error    Missing return type  explicit-return",
    "  3:4   error    Missing return type  explicit-return",
    "  5:6   error    Missing return type  explicit-return",
    "  7:8   warning  Unexpected 'ok'      no-ok",
  ];
  const findings: Finding[] = [
    ...["1:2", "3:4", "5:6"].map((position) => ({
      path: "/work/shop/cart.ts",
      position,
      text: "error Missing return type  explicit-return",
    })),
    {
      path: "/work/shop/cart.ts",
      position: "7:8",
      text: "warning Unexpected 'ok'  no-ok",
    },
  ];
  const check = (output: readonly string[]): string | undefined => {
    const block: RegroupedBlock = { kind: "eslint", start: 1, end: 5, output };
    return findLostDiagnostics(
      ["error a", ...input, "error z"].join("\n"),
      ["error a", ...output, "error z"].join("\n"),
      [block],
    );
  };

  it("decodes to the findings it was made from", () => {
    const decoded = decodeFindings("eslint", encodeFindings(findings));
    expect(decoded).toHaveLength(4);
    expect(new Set(decoded)).toEqual(new Set(findings));
    expect(check(encodeFindings(findings))).toBeUndefined();
  });

  it.each([
    ["a lost finding", findings.slice(1)],
    ["a finding too many", [...findings, ...findings.slice(0, 1)]],
    ["another position", findings.map((f) => ({ ...f, position: "9:9" }))],
    ["another file", findings.map((f) => ({ ...f, path: "/work/shop/pay.ts" }))],
    [
      "another severity",
      findings.map((f) => ({ ...f, text: f.text.replace("warning", "error") })),
    ],
  ])("reports %s", (_name, broken) => {
    expect(check(encodeFindings(broken))).toBeDefined();
  });

  it("still checks the lines around the block", () => {
    const output = encodeFindings(findings);
    const block: RegroupedBlock = { kind: "eslint", start: 0, end: 4, output };
    expect(
      findLostDiagnostics([...input, "error z"].join("\n"), output.join("\n"), [block]),
    ).toBe("error z");
  });
});

describe("parseLines", () => {
  it.each(["", "a", "a\n", "a\r\nb\n\nc\r", "\r\n\r\n", "a\rb\r\n"])(
    "splits %j without losing a character",
    (content) => {
      const lines = parseLines(content);
      expect(lines.map(({ raw, eol }) => raw + eol).join("")).toBe(content);
    },
  );
});
