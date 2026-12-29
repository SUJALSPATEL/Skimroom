import { describe, expect, it } from "vitest";

import { shortenTerminalOutput } from "../src/strategies/terminal-output.js";

/**
 * Several hundred generated runs per seed. The generator knows which lines are
 * results of passing tests (or lines that only frame them); every other line has to
 * survive, and passing tests have to be either shown or counted.
 */

const DOCUMENTS_PER_FORMAT = 60;
const ESC = String.fromCharCode(27);

type Random = () => number;

function mulberry32(seed: number): Random {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const int = (random: Random, below: number): number => Math.floor(random() * below);
const pick = <T>(random: Random, items: readonly T[]): T =>
  items[int(random, items.length)] as T;

type Status = "pass" | "fail" | "skip";

interface Piece {
  readonly text: string;
  /** May go: a passing result, or a line that only frames omitted ones. */
  readonly role: "keep" | "pass" | "frame";
}

const keep = (text: string): Piece => ({ text, role: "keep" });
const frame = (text: string): Piece => ({ text, role: "frame" });
const pass = (text: string): Piece => ({ text, role: "pass" });

const VERBS = ["adds", "removes", "sorts", "returns", "handles error for", "renders"];
const NOUNS = ["items", "ok rows", "pass codes", "the 404 page", "totals", "[1, 2]"];
const LOGS = [
  "error: payment ok, but the receipt failed to print",
  "WARN cache passed its limit",
  "balance PASS 1234.50",
  "0 errors, 12 passed audits",
  "TypeError: ok is not a function",
  "    at pass (src/ok.ts:12:7)",
  "- ok",
  "+ pass",
  "imported 5000 rows",
  "all checks passed ✓",
  "DeprecationWarning: use passAll()",
  "3 vulnerabilities (1 moderate, 2 critical)",
  "Process exited with code 3",
];

interface Test {
  readonly name: string;
  readonly status: Status;
}

interface Suite {
  readonly file: string;
  readonly tests: readonly Test[];
}

function suites(random: Random): Suite[] {
  const separator = pick(random, ["/", "\\"]);
  return Array.from({ length: 1 + int(random, 5) }, (_, file) => ({
    file: ["test", pick(random, ["unit", "api"]), `part${String(file)}`].join(separator),
    tests: Array.from({ length: 4 + int(random, 25) }, (_test, index) => {
      const chance = random();
      return {
        name: `${pick(random, VERBS)} ${pick(random, NOUNS)} ${String(index)}`,
        status: chance < 0.88 ? "pass" : chance < 0.94 ? "fail" : "skip",
      };
    }),
  }));
}

const count = (all: readonly Suite[], status: Status): number =>
  all.flatMap(({ tests }) => tests).filter((test) => test.status === status).length;

/** Lines an application prints between two results. */
const logs = (random: Random): Piece[] =>
  random() < 0.08 ? [keep(pick(random, LOGS))] : [];

type Format = (random: Random, all: readonly Suite[]) => Piece[];

const vitest: Format = (random, all) => {
  const [passed, failed, skipped] = [
    count(all, "pass"),
    count(all, "fail"),
    count(all, "skip"),
  ];
  const line = { pass: "✓", fail: "×", skip: "↓" };
  const parts = [
    failed > 0 ? `${String(failed)} failed` : "",
    passed > 0 ? `${String(passed)} passed` : "",
    skipped > 0 ? `${String(skipped)} skipped` : "",
  ].filter((part) => part !== "");
  return [
    keep(" RUN  v3.2.4 /work/shop"),
    keep(""),
    ...all.flatMap(({ file, tests }) =>
      tests.flatMap(({ name, status }) => [
        ...logs(random),
        (status === "pass" ? pass : keep)(
          ` ${line[status]} ${file}.test.ts > shop > ${name}${status === "skip" ? "" : ` ${String(int(random, 290))}ms`}`,
        ),
        ...(status === "fail" ? [keep(`   → expected 'ok' to be ${name}`)] : []),
      ]),
    ),
    keep(""),
    keep(` Test Files  ${String(all.length)} passed (${String(all.length)})`),
    keep(`      Tests  ${parts.join(" | ")} (${String(passed + failed + skipped)})`),
    keep("   Duration  1.20s"),
  ];
};

const jest: Format = (random, all) => {
  const mark = pick(random, [
    { pass: "✓", fail: "✕" },
    { pass: "√", fail: "×" },
  ]);
  const failedSuites = all.filter(({ tests }) => tests.some((t) => t.status === "fail"));
  const total = (failed: number, skipped: number, passed: number): string =>
    [
      failed > 0 ? `${String(failed)} failed` : "",
      skipped > 0 ? `${String(skipped)} skipped` : "",
      passed > 0 ? `${String(passed)} passed` : "",
      `${String(failed + skipped + passed)} total`,
    ]
      .filter((part) => part !== "")
      .join(", ");
  return [
    ...all.flatMap((suite) => [
      keep(`${failedSuites.includes(suite) ? "FAIL" : "PASS"} ${suite.file}.test.js`),
      keep("  shop"),
      ...suite.tests.flatMap(({ name, status }) => [
        ...logs(random),
        status === "pass"
          ? pass(`    ${mark.pass} ${name} (${String(1 + int(random, 900))} ms)`)
          : keep(
              status === "fail" ? `    ${mark.fail} ${name}` : `    ○ skipped ${name}`,
            ),
      ]),
      keep(""),
    ]),
    keep(
      `Test Suites: ${total(failedSuites.length, 0, all.length - failedSuites.length)}`,
    ),
    keep(
      `Tests:       ${total(count(all, "fail"), count(all, "skip"), count(all, "pass"))}`,
    ),
    keep("Snapshots:   0 total"),
    keep("Time:        2.01 s"),
  ];
};

const mocha: Format = (random, all) => {
  let failures = 0;
  return [
    ...all.flatMap(({ file, tests }) => [
      keep(`  ${file}`),
      ...tests.flatMap(({ name, status }) => {
        // Mocha counts indented dashes and numbers, so these logs start at column 0.
        const before = logs(random);
        if (status === "pass") {
          return [...before, pass(`    ✔ ${name}`)];
        }
        failures += status === "fail" ? 1 : 0;
        const text = status === "fail" ? `${String(failures)}) ${name}` : `- ${name}`;
        return [...before, keep(`    ${text}`)];
      }),
      keep(""),
    ]),
    keep(`  ${String(count(all, "pass"))} passing (2s)`),
    ...(count(all, "skip") > 0 ? [keep(`  ${String(count(all, "skip"))} pending`)] : []),
    ...(failures > 0 ? [keep(`  ${String(failures)} failing`)] : []),
  ];
};

const nodeTest: Format = (random, all) => [
  ...all.flatMap(({ file, tests }) => [
    keep(`▶ ${file}`),
    ...tests.flatMap(({ name, status }) => [
      ...logs(random),
      status === "pass"
        ? pass(`  ✔ ${name} (0.${String(int(random, 99))}ms)`)
        : keep(status === "fail" ? `  ✖ ${name} (1.5ms)` : `  ﹣ ${name} (0.1ms) # SKIP`),
    ]),
    keep(`${tests.some((t) => t.status === "fail") ? "✖" : "✔"} ${file} (12.5ms)`),
  ]),
  keep(`ℹ tests ${String(all.flatMap(({ tests }) => tests).length)}`),
  keep(`ℹ suites ${String(all.length)}`),
  keep(`ℹ pass ${String(count(all, "pass"))}`),
  keep(`ℹ fail ${String(count(all, "fail"))}`),
  keep("ℹ cancelled 0"),
  keep(`ℹ skipped ${String(count(all, "skip"))}`),
  keep("ℹ todo 0"),
];

const tap: Format = (random, all) => {
  const tests = all.flatMap((suite) => suite.tests);
  return [
    keep("TAP version 13"),
    ...tests.flatMap(({ name, status }, index) => {
      const number = String(index + 1);
      return [
        ...logs(random),
        status === "pass"
          ? pass(`ok ${number} - ${name}`)
          : keep(
              status === "fail"
                ? `not ok ${number} - ${name}`
                : `ok ${number} - ${name} # SKIP`,
            ),
      ];
    }),
    keep(`1..${String(tests.length)}`),
    keep(`# tests ${String(count(all, "pass") + count(all, "fail"))}`),
    keep(`# pass ${String(count(all, "pass"))}`),
    keep(`# fail ${String(count(all, "fail"))}`),
  ];
};

const pytest: Format = (random, all) => {
  const words = { pass: "PASSED", fail: "FAILED", skip: "SKIPPED (no printer)" };
  const parts = [
    `${String(count(all, "fail"))} failed`,
    `${String(count(all, "pass"))} passed`,
    `${String(count(all, "skip"))} skipped`,
  ].filter((part) => !part.startsWith("0 "));
  return [
    keep("=========== test session starts ==========="),
    keep(`collected ${String(all.flatMap(({ tests }) => tests).length)} items`),
    keep(""),
    ...all.flatMap(({ file, tests }) =>
      tests.flatMap(({ name, status }) => {
        const text = `${file}.py::test_${name.replace(/\W+/g, "_")} ${words[status]}   [ 50%]`;
        return [...logs(random), status === "pass" ? pass(text) : keep(text)];
      }),
    ),
    keep(""),
    keep(`===== ${parts.join(", ")} in 0.32s =====`),
  ];
};

const cargo: Format = (random, all) =>
  all.flatMap((suite) => {
    const one = [suite];
    return [
      keep(`running ${String(suite.tests.length)} tests`),
      ...suite.tests.flatMap(({ name, status }) => {
        const test = `test ${suite.file}::${name.replaceAll(" ", "_")} ...`;
        return [
          ...logs(random),
          status === "pass"
            ? pass(`${test} ok`)
            : keep(`${test} ${status === "fail" ? "FAILED" : "ignored"}`),
        ];
      }),
      keep(""),
      keep(
        `test result: ${count(one, "fail") > 0 ? "FAILED" : "ok"}. ${String(count(one, "pass"))} passed; ${String(count(one, "fail"))} failed; ${String(count(one, "skip"))} ignored; 0 measured; 0 filtered out; finished in 0.02s`,
      ),
      keep(""),
    ];
  });

const go: Format = (random, all) =>
  all.flatMap(({ file, tests }) => [
    ...tests.flatMap(({ name, status }) => {
      const id = `Test${name.replaceAll(" ", "_")}_${file.slice(-1)}`;
      const words = { pass: "PASS", fail: "FAIL", skip: "SKIP" };
      const log = logs(random);
      const start = `=== RUN   ${id}`;
      const end = `--- ${words[status]}: ${id} (0.00s)`;
      // The output of a test is only useful together with the test's name.
      return status === "pass" && log.length === 0
        ? [frame(start), pass(end)]
        : [keep(start), ...log, keep(end)];
    }),
    keep(tests.some(({ status }) => status === "fail") ? "FAIL" : "PASS"),
    keep(`ok  \texample.com/${file}\t0.120s`),
  ]);

const FORMATS: Readonly<Record<string, Format>> = {
  vitest,
  jest,
  mocha,
  "node:test": nodeTest,
  tap,
  pytest,
  "cargo test": cargo,
  "go test": go,
};

interface Generated {
  readonly pieces: readonly Piece[];
  readonly content: string;
}

/** The run between other output, sometimes in colour and with Windows line ends. */
function generate(format: Format, seed: number): Generated {
  const random = mulberry32(seed);
  const around = (): Piece[] =>
    Array.from({ length: int(random, 4) }, () => keep(pick(random, LOGS)));
  const pieces = [...around(), ...format(random, suites(random)), ...around()];
  const coloured = random() < 0.3;
  const eol = random() < 0.3 ? "\r\n" : "\n";
  const lines = pieces.map(({ text }) =>
    coloured && text !== "" && random() < 0.5 ? `${ESC}[32m${text}${ESC}[39m` : text,
  );
  return { pieces, content: lines.join(eol) };
}

const plain = (content: string): string[] =>
  content.replace(new RegExp(`${ESC}\\[\\d+m`, "g"), "").split(/\r?\n/);

const IMITATED = new RegExp(VERBS.join("|"));
const OMITTED = /\[\.\.\. (\d+) passing tests? omitted\]/;

describe.each(Object.entries(FORMATS))("generated output: %s", (_name, format) => {
  const documents = Array.from({ length: DOCUMENTS_PER_FORMAT }, (_, seed) =>
    generate(format, seed + 1),
  );

  it("keeps each line that is not a passing result, and counts the others", () => {
    let shortened = 0;
    for (const { pieces, content } of documents) {
      const result = shortenTerminalOutput(content);
      if (result.status !== "shortened") {
        continue;
      }
      shortened += 1;
      const output = plain(result.content);
      let at = 0;
      let shown = 0;
      const passing = new Set(pieces.filter((p) => p.role === "pass").map((p) => p.text));
      for (const { text } of pieces.filter(({ role }) => role === "keep")) {
        const found = output.indexOf(text, at);
        expect(found, `lost: ${text}`).toBeGreaterThanOrEqual(at);
        at = found + 1;
      }
      let omitted = 0;
      for (const line of output) {
        omitted += Number(OMITTED.exec(line)?.[1] ?? 0);
        shown += passing.has(line) ? 1 : 0;
      }
      expect(omitted + shown).toBe(pieces.filter((p) => p.role === "pass").length);
    }
    // Without this, a strategy that recognises nothing would pass.
    expect(shortened).toBeGreaterThan(DOCUMENTS_PER_FORMAT * 0.9);
  });

  it("is unchanged when a passing result is missing, doubled or imitated", () => {
    documents.forEach(({ pieces }, seed) => {
      const random = mulberry32(seed + 1000);
      const results = pieces.flatMap(({ role }, at) => (role === "pass" ? [at] : []));
      const at = pick(random, results);
      const lines = pieces.map(({ text }) => text);
      const line = lines[at] ?? "";
      const variants = {
        missing: lines.toSpliced(at, 1),
        doubled: lines.toSpliced(at, 0, line),
        imitated: lines.toSpliced(at, 0, line.replace(IMITATED, "settles")),
        // One result hides behind a log text while an imitation takes its place.
        swapped: lines.toSpliced(at, 1, `loading...${line}`, line),
      };
      for (const [name, variant] of Object.entries(variants)) {
        if (name === "swapped" && format === go) {
          continue; // There the name decides, and both lines carry the same one.
        }
        const result = shortenTerminalOutput(variant.join("\n"));
        const kept = result.status === "shortened" ? plain(result.content) : variant;
        expect(kept, `${name}: ${line}`).toEqual(variant);
      }
    });
  });

  it("is unchanged when the output is cut anywhere inside the run", () => {
    documents.slice(0, 20).forEach(({ pieces }, seed) => {
      const random = mulberry32(seed + 2000);
      const lines = pieces.map(({ text }) => text);
      const results = pieces.flatMap(({ role }, at) => (role === "pass" ? [at] : []));
      // Go names each test twice, so a cut between two whole tests loses nothing.
      const cut = pick(random, results) + (format === go ? 0 : 1);
      expect(shortenTerminalOutput(lines.slice(cut).join("\n")).status).toBe("unchanged");
    });
  });
});

describe("generated output: imitations without a test run", () => {
  it("never changes application logs made of lines that look like results", () => {
    const all = Object.values(FORMATS);
    for (let seed = 1; seed <= 200; seed += 1) {
      const random = mulberry32(seed + 5000);
      const lines = Array.from({ length: 40 }, () => {
        const pieces = pick(random, all)(random, suites(random));
        return pick(random, pieces).text;
      });
      const result = shortenTerminalOutput(lines.join("\n"));
      expect(result.status, lines.join("\n")).toBe("unchanged");
    }
  });
});
