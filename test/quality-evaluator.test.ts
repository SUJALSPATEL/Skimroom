/** Focused checks of the readers behind the quality evaluation, on small fixtures. */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  loadDataset,
  verifyDataset,
  type DatasetManifest,
} from "../benchmark/quality/dataset.js";
import { Evaluator } from "../benchmark/quality/evaluator.js";
import { canonical, parseJsonTree } from "../benchmark/quality/json-tree.js";
import { pipelineSubject, supportedStrategies } from "../benchmark/quality/subject.js";
import {
  failedTests,
  hitPaths,
  isDiagnostic,
  searchHits,
} from "../benchmark/quality/text-facts.js";

const manifestOf = (version: string): DatasetManifest =>
  JSON.parse(
    readFileSync(
      new URL(`../benchmark/quality/heldout-manifest-${version}.json`, import.meta.url),
      "utf8",
    ),
  ) as DatasetManifest;
const manifest = manifestOf("v2");

describe("quality evaluation: readers", () => {
  it("keeps number spelling, record order, and duplicate keys of JSON", () => {
    const text = '{ "b": 1.10, "a": [ -0, 1E+3, 12345678901234567890 ], "b": null }';
    const tree = parseJsonTree(text);
    expect(tree && canonical(tree)).toBe(
      '{"a":[-0,1E+3,12345678901234567890],"b":1.10,"b":null}',
    );
    expect(parseJsonTree('{"a":1,}')).toBeUndefined();
  });

  it("tells diagnostics from passing tests that mention errors", () => {
    for (const line of [
      "2031-01-01 WARN lease lost",
      "src/a.ts(3,4): error TS2322: no",
      "  12:7   warning  unused  no-unused",
      "KeyError: 'x'",
      "    Error: button is hidden",
      "Warning: deprecated option",
      "src/a.py:3:1: F401 unused import",
      "  --> src/lib.rs:4:9",
      "\tat org.example.A.b(A.java:12)",
      "--- FAIL: TestOk (0.00s)",
      "Process exited with code 2",
    ]) {
      expect(isDiagnostic(line), line).toBe(true);
    }
    for (const line of [
      "✓ reports an error: when the disk is full (3 ms)",
      "ok 4 - handles FAILED uploads",
      "--- PASS: TestError (0.00s)",
      "0 errors",
      "exit code 0",
    ]) {
      expect(isDiagnostic(line), line).toBe(false);
    }
  });

  it("reads the same hits from flat and grouped search output", () => {
    const flat = ["C:\\a\\b.ts:12:x: 1", "C:\\a\\b.ts:14:3:y", "lib/c.py:9:"];
    const grouped = ["C:\\a\\b.ts", "12:x: 1", "14:3:y", "", "lib/c.py", "9:"];
    expect(searchHits(grouped, hitPaths(grouped))).toEqual(
      searchHits(flat, hitPaths(flat)),
    );
    expect(searchHits(flat, hitPaths(flat))).toHaveLength(3);
  });

  it("names failing tests of several runners", () => {
    expect(
      failedTests([
        "tests/a.py::test_x[1.10] FAILED [ 40%]",
        "  ✕ settles (4 ms)",
        "test a::b ... FAILED",
        "not ok 3 - drains",
        "[  FAILED  ] A.B (3 ms)",
        "ok 4 - passes",
      ]),
    ).toEqual(["tests/a.py::test_x[1.10]", "settles", "a::b", "drains", "A.B"]);
  });
});

describe("quality evaluation: dataset and pipeline", () => {
  it("has manifests whose counts agree with their hashes", () => {
    for (const frozen of [manifestOf("v1"), manifest]) {
      const counted = Object.values(frozen.families).reduce((a, b) => a + b, 0);
      expect(counted).toBe(frozen.items);
      expect(Object.keys(frozen.files)).toHaveLength(frozen.items);
      expect(frozen.items).toBeGreaterThanOrEqual(500);
    }
    expect(manifest.replaces?.digest).toBe(manifestOf("v1").digest);
  });

  it("loads wrapped and raw files and notices changed ones", () => {
    const folder = mkdtempSync(join(tmpdir(), "quality-dataset-"));
    try {
      mkdirSync(join(folder, "items"));
      writeFileSync(
        join(folder, "items", "a.json"),
        JSON.stringify({ id: "a", family: "json", content: "[1]" }),
      );
      writeFileSync(join(folder, "items", "b.log"), "one\ntwo");
      expect(loadDataset(folder).map((item) => [item.id, item.family])).toEqual([
        ["a", "json"],
        ["b.log", "items"],
      ]);
      expect(verifyDataset(folder, { ...manifest, files: { "a.json": "0" } })).toEqual([
        "a.json",
        "b.log",
        "(digest)",
      ]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("passes the shipped strategies, with paged retrieval of a large original", async () => {
    const evaluator = new Evaluator();
    const beats = Array.from(
      { length: 900 },
      (_, i) =>
        `2031-01-01T00:00:${String(i % 60).padStart(2, "0")}Z INFO beat é ok latency=${String(i)}ms`,
    );
    const content = [...beats, "ERROR lost lease 1.10", ...beats].join("\n");
    const subject = pipelineSubject("all", supportedStrategies());
    try {
      await evaluator.evaluate(
        { id: "a", family: "log", facts: {}, kind: "text", content },
        [subject],
      );
      expect(evaluator.report.failures).toEqual([]);
      expect(evaluator.report.rows).toMatchObject([
        { fidelity: "reversible", outputs: 1, references: 1, referencesExact: 1 },
      ]);
    } finally {
      await evaluator.close();
    }
  });
});
