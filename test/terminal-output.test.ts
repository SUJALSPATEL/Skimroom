import { describe, expect, it } from "vitest";

import { createOptimizer } from "../src/engine/engine.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";
import { retrieveOriginal } from "../src/storage/retrieval.js";
import {
  shortenTerminalOutput,
  terminalOutputStrategy,
} from "../src/strategies/terminal-output.js";

const ESC = String.fromCharCode(27);
const range = (count: number): number[] => Array.from({ length: count }, (_, i) => i);
const text = (...parts: (string | readonly string[])[]): string =>
  parts.flat().join("\n");

function shorten(content: string): string {
  const result = shortenTerminalOutput(content);
  if (result.status !== "shortened") {
    throw new Error(`Not shortened: ${result.message}`);
  }
  return result.content;
}

function expectUnchanged(content: string): void {
  expect(shortenTerminalOutput(content).status).toBe("unchanged");
}

function vitestVerbose(passing: number, extra: readonly string[] = [], failed = 0) {
  const total = passing + failed;
  return text(
    " RUN  v3.2.4 /work/shop",
    "",
    range(passing).map((i) => ` ✓ test/cart.test.ts > cart > adds item ${String(i)} 1ms`),
    extra,
    "",
    ` Test Files  ${failed > 0 ? "1 failed" : "1 passed"} (1)`,
    `      Tests  ${failed > 0 ? `${String(failed)} failed | ` : ""}${String(passing)} passed (${String(total)})`,
    "   Start at  10:00:00",
    "   Duration  1.20s",
    "",
  );
}

describe("terminal-output: strategy contract", () => {
  it("retains the exact original and describes the change", async () => {
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([terminalOutputStrategy], { storage: store });
    const content = vitestVerbose(212);
    const result = await optimize({ content, contentType: "log" });

    expect(result.changed).toBe(true);
    expect(result.optimizedContent).toContain(
      " ✓ test/cart.test.ts [... 212 passing tests omitted]",
    );
    const retrieved = await retrieveOriginal(store, result.originalReference ?? "");
    expect(retrieved.content).toBe(content);
  });

  it("is deterministic and never shortens its own output again", () => {
    const once = shorten(vitestVerbose(30));
    expect(shorten(vitestVerbose(30))).toBe(once);
    expectUnchanged(once);
  });

  it.each(["", "\n", "hello", "ok\npassed\n✓ done"])("leaves %j alone", expectUnchanged);
});

describe("terminal-output: test runners", () => {
  it("keeps one failure among hundreds of passing tests", () => {
    const failure = [
      " × test/cart.test.ts > cart > rounds totals 8ms",
      "   → expected 'ok' to be 'pass'",
    ];
    const out = shorten(vitestVerbose(400, failure, 1));
    expect(out).toContain(failure.join("\n"));
    expect(out).toContain("Tests  1 failed | 400 passed (401)");
    expect(out.split("\n").length).toBeLessThan(14);
  });

  it("keeps slow, retried and diagnostic-sounding passing tests of Vitest", () => {
    const special = [
      " ✓ test/cart.test.ts > cart > loads the catalogue 812ms",
      " ✓ test/cart.test.ts > cart > syncs 4ms (retry x2)",
      " ✓ test/cart.test.ts > cart > handles error 500 2ms",
    ];
    const content = vitestVerbose(20, special).replace(
      "20 passed (20)",
      "23 passed (23)",
    );
    const out = shorten(content);
    for (const line of special) {
      expect(out).toContain(line);
    }
    expect(out).toContain("[... 20 passing tests omitted]");
  });

  it("shortens failed files of Vitest's default reporter only when they are listed in full", () => {
    const run = (listed: number): string =>
      text(
        " RUN  v3.2.4 /work/shop",
        "",
        " ✓ test/a.test.ts (3 tests) 9ms",
        " ❯ test/b.test.ts (10 tests | 1 failed | 1 skipped) 42ms",
        range(listed).map((i) => `   ✓ checkout > step number ${String(i)} 1ms`),
        "   ↓ checkout > pays by voucher",
        "   × checkout > pays by card 6ms",
        "     → expected 1 to be 2",
        "",
        " Test Files  1 failed | 1 passed (2)",
        "      Tests  1 failed | 11 passed | 1 skipped (13)",
      );
    const out = shorten(run(8));
    expect(out).toContain(
      "   [... 8 passing tests omitted]\n   ↓ checkout > pays by voucher",
    );
    expect(out).toContain("   × checkout > pays by card 6ms\n     → expected 1 to be 2");
    expectUnchanged(run(7));
  });

  it("drops suite lines of the tree reporter only when their whole content went", () => {
    const out = shorten(
      text(
        " RUN  v5.1.2 C:/work/shop",
        "",
        " ✓ test/a.test.ts (6 tests | 1 skipped) 9ms",
        "   ✓ prices (3)",
        range(3).map((i) => `     ✓ formats currency ${String(i)} 1ms`),
        "   ✓ taxes (3)",
        "     ✓ applies the reduced rate 1ms",
        "     ✓ applies the standard rate 1ms",
        "     ↓ applies the zero rate",
        "",
        " Test Files  1 passed (1)",
        "      Tests  5 passed | 1 skipped (6)",
      ),
    );
    expect(out).not.toContain("prices (3)");
    expect(out).toContain("   ✓ taxes (3)");
    expect(out).toContain("     ↓ applies the zero rate");
    expect(out).toContain("[... 5 passing tests omitted]");
  });

  const jest = (marks: { pass: string; fail: string }): string =>
    text(
      "> shop@1.0.0 test",
      "> jest --verbose",
      "",
      "PASS test/cart.test.js (5.2 s)",
      "  cart",
      range(12).map((i) => `    ${marks.pass} adds item number ${String(i)} (2 ms)`),
      `    ${marks.pass} waits for the lock (6204 ms)`,
      "    ○ skipped exports a report",
      "    ✎ todo prints a receipt",
      "",
      "FAIL test/pay.test.js",
      "  pay",
      `    ${marks.fail} charges once (5 ms)`,
      "",
      "  ● pay › charges once",
      "",
      "    Expected: 1",
      "    Received: 2",
      "",
      "      at Object.<anonymous> (test/pay.test.js:4:12)",
      "",
      "Test Suites: 1 failed, 1 passed, 2 total",
      "Tests:       1 failed, 1 skipped, 1 todo, 13 passed, 16 total",
      "Snapshots:   1 updated, 3 passed, 4 total",
      "Time:        2.01 s",
      "Ran all test suites.",
    );

  it.each([
    { pass: "✓", fail: "✕" },
    { pass: "√", fail: "×" },
  ])("shortens verbose Jest output with $pass and $fail", (marks) => {
    const content = jest(marks);
    const out = shorten(content);
    expect(out).toContain("[... 12 passing tests omitted]");
    const kept = content.split("\n").filter((line) => !/adds item/.test(line));
    expect(out.split("\n").filter((line) => !line.includes("[..."))).toEqual(kept);
  });

  it("removes colour codes in a verified run and says so", () => {
    const red = (value: string): string => `${ESC}[31m${value}${ESC}[39m`;
    const out = shorten(
      text(
        `${ESC}[32mdeploy preview${ESC}[0m`,
        `${red("FAIL")} test/a.test.js`,
        `  ${red("● adds")}`,
        `    ${red("- 1")}`,
        "Test Suites: 1 failed, 1 total",
        `Tests:       ${red("1 failed")}, 1 total`,
      ),
    );
    expect(out).toBe(
      text(
        `${ESC}[32mdeploy preview${ESC}[0m`,
        "FAIL test/a.test.js",
        "  ● adds",
        "    - 1",
        "Test Suites: 1 failed, 1 total",
        "Tests:       1 failed, 1 total",
        "[... also omitted: colour codes]",
      ),
    );
  });

  it("shortens Mocha output and keeps suites, pending and slow tests", () => {
    const out = shorten(
      text(
        "  cart",
        range(9).map((i) => `    ✔ adds item number ${String(i)}`),
        "    - exports a report",
        "    ✔ waits for the lock (411ms)",
        "    discounts",
        "cache warmed",
        "      1) rounds down",
        "",
        "  10 passing (418ms)",
        "  1 pending",
        "  1 failing",
        "",
        "  1) cart",
        "       discounts",
        "         rounds down:",
        "     AssertionError: 1 == 2",
      ),
    );
    expect(out.split("\n").slice(0, 7)).toEqual([
      "  cart",
      "    [... 9 passing tests omitted]",
      "    - exports a report",
      "    ✔ waits for the lock (411ms)",
      "    discounts",
      "cache warmed",
      "      1) rounds down",
    ]);
  });

  it("shortens node's spec output", () => {
    const out = shorten(
      text(
        "▶ cart",
        range(8).map((i) => `  ✔ adds item number ${String(i)} (0.5ms)`),
        "  ﹣ exports (0.1ms) # SKIP",
        "  ✖ rounds (1.7ms)",
        "✖ cart (6.5ms)",
        "✔ top level (0.2ms)",
        "ℹ tests 11",
        "ℹ suites 1",
        "ℹ pass 9",
        "ℹ fail 1",
        "ℹ cancelled 0",
        "ℹ skipped 1",
        "ℹ todo 0",
        "ℹ duration_ms 52.4",
        "",
        "✖ failing tests:",
      ),
    );
    expect(out).toContain(
      "▶ cart\n  [... 8 passing tests omitted]\n  ﹣ exports (0.1ms) # SKIP\n  ✖ rounds (1.7ms)",
    );
  });

  const tap = (last: number): string =>
    text(
      "TAP version 13",
      range(9).map((i) => `ok ${String(i + 1)} - adds item number ${String(i)}`),
      "ok 10 - exports # SKIP no printer",
      `not ok ${String(last)} - rounds`,
      "  ---",
      "  expected: 1",
      "  actual: 2",
      "  ...",
      `1..${String(last)}`,
      "# tests 10",
      "# pass 9",
      "# fail 1",
    );

  it("shortens TAP only when each number occurs once", () => {
    const out = shorten(tap(11));
    expect(out).toContain(
      "TAP version 13\n[... 9 passing tests omitted]\nok 10 - exports",
    );
    expect(out).toContain("not ok 11 - rounds\n  ---\n  expected: 1");
    expectUnchanged(tap(12));
  });

  it("shortens nested TAP including the duration blocks", () => {
    const test = (i: number, extra: readonly string[] = []): string[] => [
      `    # Subtest: adds ${String(i)}`,
      `    ok ${String(i)} - adds ${String(i)}`,
      "      ---",
      "      duration_ms: 0.5",
      "      type: 'test'",
      ...extra,
      "      ...",
    ];
    const out = shorten(
      text(
        "TAP version 13",
        "# Subtest: cart",
        [1, 2, 3, 4].flatMap((i) => test(i, i === 4 ? ["      note: 'cache cold'"] : [])),
        "    1..4",
        "ok 1 - cart",
        "1..1",
        "# tests 4",
        "# suites 1",
        "# pass 4",
        "# fail 0",
        "# cancelled 0",
        "# skipped 0",
        "# todo 0",
        "# duration_ms 5",
      ),
    );
    expect(out).toContain("# Subtest: cart\n    [... 3 passing tests omitted]\n");
    expect(out).toContain(test(4, ["      note: 'cache cold'"]).join("\n"));
  });

  const pytest = (separator: string): string =>
    text(
      "============================= test session starts =============================",
      "platform linux -- Python 3.12.1, pytest-8.1.1, pluggy-1.4.0",
      "collecting ... collected 13 items",
      "",
      range(10).map(
        (i) =>
          `tests${separator}test_cart.py::test_add[${String(i)}] PASSED   [ ${String(i + 10)}%]`,
      ),
      `tests${separator}test_cart.py::test_export SKIPPED (no printer)   [ 80%]`,
      `tests${separator}test_pay.py::test_error_500 PASSED   [ 90%]`,
      `tests${separator}test_pay.py::test_charge FAILED   [100%]`,
      "",
      "================ FAILURES ================",
      "E       assert 'ok' == 'pass'",
      "============ warnings summary ============",
      "  DeprecationWarning: use pay2",
      "==== 1 failed, 11 passed, 1 skipped, 1 warning in 0.32s ====",
    );

  it.each(["/", "\\"])("shortens pytest -v with paths using %s", (separator) => {
    const content = pytest(separator);
    const out = shorten(content);
    expect(out).toContain(
      `tests${separator}test_cart.py: [... 10 passing tests omitted]`,
    );
    const kept = content.split("\n").filter((line) => !line.includes("test_add"));
    expect(out.split("\n").filter((line) => !line.includes("[..."))).toEqual(kept);
  });

  it("removes the percentages of pytest's dots and nothing else", () => {
    const content = text(
      "===== test session starts =====",
      "collected 330 items",
      "",
      range(12).map(
        (i) => `tests/test_${String(i + 10)}.py ${".".repeat(20)} [ ${String(i + 10)}%]`,
      ),
      `tests/test_a.py ${".".repeat(70)} [ 77%]`,
      `${".".repeat(9)}s [ 88%]`,
      "tests/test_b.py .......F.x [100%]",
      "",
      "===== FAILURES =====",
      "===== 1 failed, 327 passed, 1 skipped, 1 xfailed in 1.02s =====",
    );
    const out = shorten(content);
    expect(out).toContain("tests/test_b.py .......F.x\n");
    expect(out).toContain("[... also omitted: pytest progress percentages]");
    expectUnchanged(content.replace("327 passed", "326 passed"));
  });

  it("shortens cargo test per test binary", () => {
    const binary = (passed: number): string[] => [
      `running ${String(passed + 1)} tests`,
      ...range(passed).map((i) => `test cart::adds_item_${String(i)} ... ok`),
      "test cart::exports ... ignored, no printer",
      "",
      `test result: ok. ${String(passed)} passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.02s`,
      "",
    ];
    const out = shorten(text(binary(20), "   Doc-tests shop", "", binary(9)));
    expect(out).toContain("running 21 tests\n[... 20 passing tests omitted]\n");
    expect(out).toContain("running 10 tests\n[... 9 passing tests omitted]\n");
    expect(out.match(/exports \.\.\. ignored, no printer/g)).toHaveLength(2);
  });

  it("shortens go test -v and keeps the frames of tests that print", () => {
    const passing = range(12).flatMap((i) => [
      `=== RUN   TestAdd${String(i)}`,
      `--- PASS: TestAdd${String(i)} (0.00s)`,
    ]);
    const kept = [
      "=== RUN   TestLog",
      "    cart_test.go:10: ok, cache is cold",
      "--- PASS: TestLog (0.00s)",
      "=== RUN   TestSlow",
      "--- PASS: TestSlow (6.10s)",
      "=== RUN   TestPay",
      "=== RUN   TestPay/card",
      "    pay_test.go:31: got 1, want 2",
      "--- FAIL: TestPay (0.00s)",
      "    --- FAIL: TestPay/card (0.00s)",
      "FAIL",
      "FAIL\texample.com/shop\t3.120s",
      "FAIL",
    ];
    expect(shorten(text(passing, kept))).toBe(
      text("[... 12 passing tests omitted]", kept),
    );
    // With -count=2 every name comes back once its first result is there.
    expect(shorten(text(passing, passing, kept))).toContain("[... 24 passing");
    expectUnchanged(text(passing.slice(1), kept));
    expectUnchanged(text(passing.slice(0, -1), kept));
  });

  it("handles several runs with other commands around them", () => {
    const before = ["$ npm run lint", "lint ok, 0 problems", "$ npm test"];
    const between = ["Uploading 3 files", "upload passed"];
    const out = shorten(
      text(before, vitestVerbose(25), between, vitestVerbose(40), "bye"),
    );
    for (const line of [...before, ...between, "bye"]) {
      expect(out.split("\n")).toContain(line);
    }
    expect(out).toContain("[... 25 passing tests omitted]");
    expect(out).toContain("[... 40 passing tests omitted]");
  });

  it("keeps CRLF line ends", () => {
    const content = vitestVerbose(30).replaceAll("\n", "\r\n");
    const out = shorten(content);
    expect(out.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/);
  });
});

describe("terminal-output: unclear test output is unchanged", () => {
  const run = vitestVerbose(30);

  it("rejects cut output", () => {
    const lines = run.split("\n");
    expectUnchanged(lines.slice(5).join("\n"));
    expectUnchanged(lines.slice(0, 25).join("\n"));
    expectUnchanged([...lines.slice(0, 10), ...lines.slice(14)].join("\n"));
    lines.splice(8, 1, "... [1 lines truncated] ...", lines[7] ?? "");
    expectUnchanged(lines.join("\n"));
  });

  it("rejects a run that starts inside another one", () => {
    const pytestStart = "===== test session starts =====\ncollected 3 items";
    expectUnchanged(text(pytestStart, run));
    expectUnchanged(run.replace("\n\n", "\n\nrunning 4 tests\n"));
  });

  it("rejects an application line that imitates a result", () => {
    expectUnchanged(
      run.replace(/adds item 7 1ms/, "$&\n ✓ orders.csv > 5000 rows > imported 12ms"),
    );
  });

  it("rejects an imitation that takes the place of a result glued to other output", () => {
    const glued = run
      .replace(" ✓ test/cart.test.ts > cart > adds item 7", "loading... $&")
      .replace(/adds item 9 1ms/, "$&\n ✓ orders.csv > 5000 rows > imported 12ms");
    expectUnchanged(glued);
  });
});

describe("terminal-output: other content stays untouched", () => {
  it.each([
    ["account balances", "PASS 1234.50\nPASS 88.10\nFAIL 0.00\nTotal passed: 2 ok"],
    [
      "numeric output",
      range(80)
        .map((i) => `${String(i)} ${String(i * 1.5)} ok`)
        .join("\n"),
    ],
    [
      "application log",
      text(
        range(50).map((i) => `✓ order ${String(i)} passed`),
        range(50).map((i) => `ok ${String(i + 1)} - payment settled`),
        "1..50",
        "Tests: 50 passed, 50 total",
        "test result: ok",
      ),
    ],
    [
      "vulnerability report",
      text(
        "# npm audit report",
        "",
        "lodash  <4.17.21",
        "Severity: high",
        "Command Injection - https://github.com/advisories/GHSA-0000",
        "fix available via `npm audit fix`",
        "3 vulnerabilities (1 moderate, 2 high)",
      ),
    ],
    [
      "warnings without errors",
      range(20)
        .map((i) => `npm warn deprecated pkg${String(i)}@1.0.0: use pkg2`)
        .join("\n"),
    ],
  ])("%s", (_name, content) => {
    expectUnchanged(content);
  });
});

describe("terminal-output: coverage, lint and compiler reports", () => {
  it("joins fully covered files and keeps the others", () => {
    const row = (name: string, value: number, open = ""): string =>
      `${name.padEnd(12)}|${String(value).padStart(8)} |${String(value).padStart(9)} |${String(value).padStart(8)} |${String(value).padStart(8)} | ${open.padEnd(17)} `;
    const rule =
      "------------|---------|----------|---------|---------|-------------------";
    const out = shorten(
      text(
        rule,
        "File        | % Stmts | % Branch | % Funcs | % Lines | Uncovered Line #s ",
        rule,
        row("All files", 91.2),
        row(" cart", 95),
        row("  add.ts", 100),
        row("  errors.ts", 100),
        row("  list.ts", 100),
        row("  move.ts", 100),
        row("  pay.ts", 80, "4-9,31"),
        rule,
      ),
    );
    expect(out).toContain("  list.ts, move.ts | 100 in all columns");
    expect(out).toContain(row("  add.ts", 100));
    expect(out).toContain(row("  errors.ts", 100));
    expect(out).toContain(row("  pay.ts", 80, "4-9,31"));
  });

  const eslint = (directory: string): string =>
    text(
      "",
      ["cart.ts", "pay.ts"].flatMap((file) => [
        `${directory}${file}`,
        "   1:17  error    Unexpected any. Specify a different type  @typescript-eslint/no-explicit-any",
        "   2:22  error    Unexpected any. Specify a different type  @typescript-eslint/no-explicit-any",
        `  12:5   warning  '${file}' is defined but never used      no-unused-vars`,
        "",
      ]),
      "✖ 6 problems (4 errors, 2 warnings)",
      "",
    );

  it.each([
    "/work/a long directory/shop/src/",
    "C:\\work\\a long directory\\shop\\src\\",
  ])("regroups ESLint findings below %s", (directory) => {
    expect(shorten(eslint(directory))).toBe(
      text(
        "",
        `[6 findings, regrouped, none omitted; paths are relative to ${directory}]`,
        "error Unexpected any. Specify a different type  @typescript-eslint/no-explicit-any",
        "  cart.ts 1:17 2:22",
        "  pay.ts 1:17 2:22",
        "cart.ts",
        "  12:5 warning 'cart.ts' is defined but never used  no-unused-vars",
        "pay.ts",
        "  12:5 warning 'pay.ts' is defined but never used  no-unused-vars",
        "[end of findings]",
        "",
        "✖ 6 problems (4 errors, 2 warnings)",
        "",
      ),
    );
  });

  it("leaves ESLint reports with a wrong total alone", () => {
    expectUnchanged(eslint("/work/shop/src/").replace("6 problems", "7 problems"));
  });

  it("regroups tsc diagnostics with their details", () => {
    const line = (file: string, at: number, message: string): string =>
      `src/components/checkout/${file}(${String(at)},7): error ${message}`;
    const out = shorten(
      text(
        "$ tsc --noEmit",
        range(6).map((i) => line("Form.tsx", i, "TS2304: Cannot find name 'price'.")),
        line("Cart.tsx", 4, "TS2322: Type 'A' is not assignable to type 'B'."),
        "  Property 'id' is missing in type 'A'.",
        line("Cart.tsx", 9, "TS2551: Property 'totl' does not exist on type 'Cart'."),
        "exit code 2",
      ),
    );
    expect(out.split("\n")).toEqual([
      "$ tsc --noEmit",
      "[8 findings, regrouped, none omitted; paths are relative to src/components/checkout/]",
      "error TS2304: Cannot find name 'price'.",
      "  Form.tsx 0,7 1,7 2,7 3,7 4,7 5,7",
      "Cart.tsx",
      "  4,7 error TS2322: Type 'A' is not assignable to type 'B'.",
      "      Property 'id' is missing in type 'A'.",
      "  9,7 error TS2551: Property 'totl' does not exist on type 'Cart'.",
      "[end of findings]",
      "exit code 2",
    ]);
  });
});

describe("terminal-output: progress and build steps", () => {
  it("reduces redrawn lines to the final state", () => {
    const states = range(101).map(
      (i) => `Receiving objects: ${String(i).padStart(3)}% (${String(i)}/100)`,
    );
    const last = "Receiving objects: 100% (100/100), 1.20 MiB | 2.40 MiB/s, done.";
    const content = text("Cloning into 'shop'...", [...states, last].join("\r"), "done");
    expect(shorten(content)).toBe(
      text(
        "Cloning into 'shop'...",
        last,
        "done",
        "[... also omitted: overwritten progress states]",
      ),
    );
  });

  it.each([
    [
      "results after the speed",
      " 50%|█████     | 5/10 [00:01<00:01, 4.10it/s, loss=0.31]",
    ],
    ["another counter", "Receiving objects:  10% (1/10)"],
    ["free text", "waiting for the database"],
  ])("does not touch redrawn lines with %s", (_name, state) => {
    const bar = " 40%|████      | 4/10 [00:01<00:01, 4.10it/s]";
    expectUnchanged(
      text([bar, state, " 60%|██████    | 6/10 [00:02<00:01, 4.1it/s]"].join("\r")),
    );
  });

  it("does not treat numbers that go down as progress", () => {
    const line = (done: number): string =>
      `Progress: resolved 90, reused ${String(done)}, downloaded 0, added 0`;
    expectUnchanged(text([9, 8, 7, 6, 5].map(line)));
    expect(shorten(text(line(5), line(6), line(7), `${line(9)}, done`))).toBe(
      text("[... 3 earlier progress lines omitted]", `${line(9)}, done`),
    );
  });

  it("omits finished steps for third-party crates", () => {
    const steps = range(20).map((i) => `   Compiling dep${String(i)} v1.0.${String(i)}`);
    const rest = [
      "   Compiling thiserror v2.0.0",
      "   Compiling shop v0.1.0 (/work/shop)",
      "warning: unused variable: `x`",
      "    Finished `dev` profile [unoptimized + debuginfo] target(s) in 9.26s",
    ];
    expect(shorten(text(steps, rest))).toBe(
      text("[... 20 steps for third-party crates omitted]", rest),
    );
    expectUnchanged(text(steps, rest.slice(0, 3)));
  });

  it("omits docker layers only when all of them arrived", () => {
    const layer = (i: number, state: string): string =>
      `${String(i).padStart(12, "a")}: ${state}`;
    const content = text(
      "Using default tag: latest",
      range(6).flatMap((i) => [
        layer(i, "Pulling fs layer"),
        layer(i, "Download complete"),
        layer(i, "Pull complete"),
      ]),
      "Digest: sha256:0123",
      "Status: Downloaded newer image for redis:latest",
    );
    expect(shorten(content)).toContain(
      "[... 18 progress lines of 6 complete image layers",
    );
    expectUnchanged(content.replace(layer(3, "Pull complete"), layer(3, "Waiting")));
  });

  it("omits packages that apt unpacks in a finished BuildKit step", () => {
    const install = range(9).flatMap((i) => [
      `#5 1.${String(i)} Selecting previously unselected package libdep${String(i)}.`,
      `#5 2.${String(i)} Unpacking libdep${String(i)} (1.4-2) ...`,
    ]);
    const rest = ["#5 3.1 debconf: delaying package configuration", "#5 DONE 3.4s"];
    expect(shorten(text(install, rest))).toBe(
      text("[... 18 download and unpack steps omitted]", rest),
    );
    expectUnchanged(text(install, rest[0] ?? ""));
  });

  it("keeps the last state of each rollout", () => {
    const wait = (name: string, ready: number): string =>
      `Waiting for deployment "${name}" rollout to finish: ${String(ready)} of 8 updated replicas are available...`;
    const content = text(
      [0, 0, 1, 3, 4].map((ready) => wait("shop", ready)),
      [0, 1, 2, 2].map((ready) => wait("pay", ready)),
      "error: deployment exceeded its progress deadline",
    );
    expect(shorten(content)).toBe(
      text(
        "[... 4 earlier progress lines omitted]",
        wait("shop", 4),
        "[... 3 earlier progress lines omitted]",
        wait("pay", 2),
        "error: deployment exceeded its progress deadline",
      ),
    );
  });

  it("omits BuildKit layers of a finished step only", () => {
    const layer = (step: number, done: number): string =>
      `#${String(step)} sha256:${"ab".repeat(32)} ${String(done)}MB / 40MB 0.${String(done)}s`;
    const failed = [layer(7, 1), layer(7, 2), layer(7, 3), "#7 ERROR: failed to pull"];
    expect(
      shorten(
        text(
          range(8).map((i) => layer(5, i)),
          "#5 DONE 3.1s",
          failed,
        ),
      ),
    ).toBe(text("[... 8 download and unpack steps omitted]", "#5 DONE 3.1s", failed));
  });

  it("omits Maven downloads that have both a start and an end", () => {
    const url = (i: number): string =>
      `from central: https://repo.example/org/shop/part${String(i)}.pom`;
    const open = `[INFO] Downloading ${url(99)}`;
    const content = text(
      range(9).flatMap((i) => [
        `[INFO] Downloading ${url(i)}`,
        `[INFO] Downloaded ${url(i)} (12 kB at 300 kB/s)`,
      ]),
      open,
      "[ERROR] Could not transfer artifact",
    );
    expect(shorten(content)).toBe(
      text(
        "[... 9 completed Maven downloads omitted]",
        open,
        "[ERROR] Could not transfer artifact",
      ),
    );
  });

  it("omits pip's steps when everything collected was installed", () => {
    const names = ["Rich", "markdown-it-py", "charset_normalizer", "idna"];
    const steps = names.flatMap((name) => [
      `Collecting ${name}<9,>=1 (from shop)`,
      `  Downloading ${name}-3.1.0-py3-none-any.whl (18 kB)`,
      `     ${"━".repeat(40)} 18.0/18.0 kB 1.2 MB/s eta 0:00:00`,
    ]);
    const end =
      "Successfully installed charset-normalizer-3.1.0 idna-3.1.0 markdown-it-py-3.1.0 rich-3.1.0";
    const warning = "WARNING: The script rich is installed in '/opt/bin'";
    expect(shorten(text(steps, warning, end))).toBe(
      text("[... 12 collecting and downloading steps omitted]", warning, end),
    );
    expectUnchanged(text(steps, warning, end.replace(" idna-3.1.0", "")));
  });

  it("joins satisfied requirements without losing a version", () => {
    const line = (name: string, version: string, from = ""): string =>
      `Requirement already satisfied: ${name} in /opt/venv/lib/python3.12/site-packages${from} (${version})`;
    expect(
      shorten(
        text(line("rich>=13", "15.0.0"), line("idna<4", "3.22", " (from requests)")),
      ),
    ).toBe(
      "Requirement already satisfied in /opt/venv/lib/python3.12/site-packages: rich>=13 (15.0.0); idna<4 from requests (3.22)",
    );
  });
});
