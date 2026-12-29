/**
 * Proves that the quality evaluator can fail. Each deliberately bad optimizer must
 * be caught, and a correct counterpart of the same idea must pass.
 */
import { afterEach, describe, expect, it } from "vitest";

import type { QualityItem } from "../benchmark/quality/dataset.js";
import { Evaluator, type Report } from "../benchmark/quality/evaluator.js";
import type { Decoders } from "../benchmark/quality/questions.js";
import {
  pipelineSubject,
  supportedStrategies,
  type Subject,
} from "../benchmark/quality/subject.js";
import {
  composeOptimizedContent,
  formatContextNotice,
} from "../src/proxy/transformation.js";
import {
  contentReferenceFromDigest,
  type ContentStore,
} from "../src/storage/content-store.js";

type Rewrite = (content: string) => string;

const lossless = (name: string, rewrite: Rewrite): Subject => ({
  name,
  optimize: (content) =>
    Promise.resolve({ status: "optimized", strategy: name, delivered: rewrite(content) }),
});

async function withNotice(content: string, body: string, store: ContentStore) {
  const { reference } = await store.put(content);
  return composeOptimizedContent(
    formatContextNotice({ reference, referenceEmbedded: false }),
    body,
  );
}

const reversible = (name: string, rewrite: Rewrite): Subject => ({
  name,
  async optimize(content, store) {
    if (content.startsWith("[Skimroom")) {
      return { status: "skipped", reason: "already-optimized" };
    }
    const delivered = await withNotice(content, rewrite(content), store);
    return { status: "optimized", strategy: name, delivered };
  },
});

let open: Evaluator | undefined;
afterEach(async () => {
  await open?.close();
  open = undefined;
});

async function judge(
  subject: Subject,
  item: string | QualityItem,
  family = "x",
  decoders: Decoders = {},
): Promise<Report> {
  open = new Evaluator({ decoders });
  await open.evaluate(
    typeof item === "string"
      ? { id: "t", family, facts: {}, kind: "text", content: item }
      : item,
    [subject],
  );
  expect(open.report.invalidQuestions).toEqual({});
  return open.report;
}

const caught = (report: Report): string[] => [
  ...new Set(report.failures.map(({ check, question }) => question ?? check)),
];

const LOG = [
  "suite starting on runner 7",
  ...Array.from({ length: 60 }, (_, i) => `✓ ledger case ${String(i)} settles (3 ms)`),
  "WARN  retry budget is at 1.10",
  "WARNING: clock skew of 14 ms",
  "✕ ledger case 60 settles (9 ms)",
  "    Expected: 1.10",
  "Tests: 1 failed, 60 passed, 61 total",
  "Process exited with code 1",
].join("\n");

const RECORDS = JSON.stringify(
  Array.from({ length: 30 }, (_, i) => ({
    id: i,
    balance: "@",
    ...(i % 4 === 0 ? {} : { closed: i % 4 === 1 ? null : "" }),
    owner: `owner-${String(i)}`,
  })),
  null,
  2,
).replaceAll('"@"', "1.10");

const SEARCH = [3, 9, 14, 20]
  .flatMap((n) =>
    ["src/app/ledger.ts", "D:\\work\\quota.cs"].map(
      (file) => `${file}:${String(n)}:  open("a:b", ${String(n * 7)});`,
    ),
  )
  .sort()
  .concat("lib/one.py:7:# done: ok")
  .join("\n");

const DIFF = `${[
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -10,4 +10,4 @@ function settle() {",
  "   const a = 1;",
  "-  const rate = 1.1;",
  "+  const rate = 1.10;",
  "   return a;",
].join("\n")}\n${" context\n".repeat(20)}`;

const minify: Rewrite = (text) => text.replace(/\n\s*/g, "").replaceAll('": ', '":');
const dropLines =
  (pattern: RegExp, note?: string): Rewrite =>
  (text) =>
    [
      ...text.split("\n").filter((line) => !pattern.test(line)),
      ...(note === undefined ? [] : [note]),
    ].join("\n");

describe("quality evaluator: correct optimizers pass", () => {
  it("accepts minified JSON", async () => {
    const report = await judge(lossless("minify", minify), RECORDS);
    expect(report.failures).toEqual([]);
    expect(report.rows[0]).toMatchObject({ fidelity: "lossless", wrongOrSilent: 0 });
    expect(report.rows[0]?.direct).toBe(report.rows[0]?.questions);
  });

  it("accepts a JSON table through the decoder hook, and only through it", async () => {
    const table: Rewrite = (text) =>
      JSON.stringify({ $table: Buffer.from(minify(text)).toString("base64") });
    const decodeJsonTable = (text: string): string | undefined => {
      const encoded = /^\{"\$table":"(.*)"\}$/.exec(text)?.[1];
      return encoded === undefined
        ? undefined
        : Buffer.from(encoded, "base64").toString();
    };
    const wide = RECORDS.replaceAll("\n", `\n${" ".repeat(12)}`);
    const decoded = await judge(lossless("t", table), wide, "json", { decodeJsonTable });
    expect(decoded.failures.filter((f) => f.check !== "not-idempotent")).toEqual([]);
    await open?.close();
    expect(caught(await judge(lossless("t", table), wide))).toContain(
      "json-record-by-id",
    );
  });

  it("accepts search hits grouped under their file", async () => {
    const group: Rewrite = (text) => {
      const files = new Map<string, string[]>();
      for (const line of text.split("\n")) {
        const [, file = "", hit = ""] = /^((?:D:)?[^:]+):(.*)$/.exec(line) ?? [];
        files.set(file, [...(files.get(file) ?? []), hit]);
      }
      return [...files].map(([file, hits]) => [file, ...hits].join("\n")).join("\n\n");
    };
    const report = await judge(
      { ...lossless("group", group), optimize: once(group, "group") },
      SEARCH,
    );
    expect(report.failures).toEqual([]);
  });

  it("accepts dropped passing tests when the text says so and the original is kept", async () => {
    const drop = dropLines(/^✓/, "[skimroom: 60 passing tests omitted]");
    const report = await judge(reversible("drop", drop), LOG);
    expect(report.failures).toEqual([]);
    expect(report.rows[0]).toMatchObject({
      fidelity: "reversible",
      references: 1,
      referencesExact: 1,
      diagnosticsMissing: 0,
    });
    expect(report.rows[0]?.afterRetrieval).toBeGreaterThan(0);
  });

  it("accepts a repeated output that points to its first copy in the request", async () => {
    const results = [LOG, "ok", LOG].map((content, index) => ({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `t${String(index)}`, content }],
    }));
    const body = JSON.stringify({ messages: results });
    const subject = (firstToo: boolean): Subject => ({
      ...lossless("repeat", (text) => text),
      async transform(_provider, text, store) {
        const request = JSON.parse(text) as { messages: typeof results };
        const note = await withNotice(
          LOG,
          "This output is byte-for-byte identical to text returned by the earlier tool call `t0` above.",
          store,
        );
        request.messages.forEach((message, index) => {
          const [block] = message.content;
          if (block?.content === LOG && (firstToo || index > 0)) {
            block.content = note;
          }
        });
        return JSON.stringify(request);
      },
    });
    const item: QualityItem = {
      id: "r",
      family: "session",
      facts: {},
      kind: "request",
      provider: "anthropic",
      body,
    };
    expect((await judge(subject(false), item)).failures).toEqual([]);
    await open?.close();
    // With no complete copy left in the request, the diagnostics are gone.
    expect(caught(await judge(subject(true), item))).toContain("diagnostic-line");
  });
});

describe("quality evaluator: notations of the shipped strategies", () => {
  const code = Array.from({ length: 90 }, (_, i) => `  call(${String(i * 7)}, "x");`);
  const numbered = (first: number): string =>
    code.map((line, i) => `${String(first + i).padStart(6)}\t${line}`).join("\n");
  const lint = Array.from({ length: 12 }, (_, i) => i + 3)
    .flatMap((n) => [
      `/srv/app/src/m${String(n)}.ts`,
      `  ${String(n)}:7   warning  'a' is defined but never used  no-unused-vars`,
      `  12:${String(n)}  error    Unexpected any. Specify a type  no-explicit-any`,
      "",
    ])
    .concat("✖ 24 problems (12 errors, 12 warnings)")
    .join("\n");
  const all = pipelineSubject("all", supportedStrategies(), {
    minInputBytes: 1,
    minSavingsBytes: 0,
    minSavingsRatio: 0,
  });

  it.each([
    ["line numbers", numbered(8)],
    ["search hits", SEARCH],
    [
      "search hits with context",
      [4, 20, 41]
        .map((n) =>
          [`-${String(n)}-  before`, `:${String(n + 1)}:  hit()`, `-${String(n + 2)}-`]
            .map((rest) => `src/app/ledger.ts${rest}`)
            .join("\n"),
        )
        .join("\n--\n"),
    ],
    ["path list", code.map((_, i) => `src/store/file${String(i)}.ts`).join("\n")],
    ["lint findings", lint],
  ])("reads %s", async (_name, text) => {
    const report = await judge(all, text);
    expect(report.failures).toEqual([]);
    expect(report.rows).toHaveLength(1);
  });

  it("follows markers for repeated lines, and notices a wrong one", async () => {
    const outputs = [numbered(8), `${numbered(30)}\n   120\t}`];
    const messages = outputs.flatMap((content, i) => [
      { role: "assistant", content: [{ type: "tool_use", id: `t${String(i)}` }] },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: `t${String(i)}`, content }],
      },
    ]);
    const item: QualityItem = {
      id: "s",
      family: "session",
      facts: {},
      kind: "request",
      provider: "anthropic",
      body: JSON.stringify({ model: "m", messages }),
    };
    const good = await judge(all, item);
    expect(good.failures).toEqual([]);
    expect(good.rows.some((row) => row.earlierOutput > 0)).toBe(true);
    await open?.close();
    const wrong: Subject = {
      ...all,
      transform: async (...input) =>
        ((await all.transform?.(...input)) ?? "").replace(
          /same code as lines (\d+)-(\d+)/,
          (_match, from: string, to: string) =>
            `same code as lines ${String(Number(from) + 1)}-${String(Number(to) + 1)}`,
        ),
    };
    expect(caught(await judge(wrong, item))).toContain("repeat-not-readable");
  });
});

/** Optimizes the first text it sees and leaves every other text alone. */
function once(rewrite: Rewrite, name: string): Subject["optimize"] {
  let first: string | undefined;
  return (content) => {
    first ??= content;
    return Promise.resolve(
      content === first
        ? { status: "optimized", strategy: name, delivered: rewrite(content) }
        : { status: "skipped", reason: "seen" },
    );
  };
}

describe("quality evaluator: bad optimizers are caught", () => {
  it("dropped warnings, even with a statement and a working reference", async () => {
    const drop = dropLines(/WARN|^✓/, "[skimroom: 62 lines omitted]");
    const report = await judge(reversible("no-warnings", drop), LOG);
    expect(report.failures.map((f) => f.check)).toContain("diagnostic-not-in-text");
    expect(report.rows[0]?.diagnosticsMissing).toBe(2);
  });

  it("a changed number spelling in JSON and in text", async () => {
    const respell: Rewrite = (text) => minify(text).replaceAll("1.10", "1.1");
    expect(caught(await judge(lossless("respell", respell), RECORDS))).toEqual(
      expect.arrayContaining(["json-number-spelling", "json-record-by-id"]),
    );
    await open?.close();
    const inText: Rewrite = (text) => text.replaceAll("1.10", "1.1");
    const report = await judge(reversible("respell", inText), LOG);
    expect(caught(report)).toContain("diagnostic-line");
    // An altered line is a wrong answer; a reference does not excuse it.
    expect(report.rows[0]?.wrongOrSilent).toBeGreaterThan(0);
  });

  it("swapped records", async () => {
    const swap: Rewrite = (text) => {
      const [a, b, ...rest] = JSON.parse(text) as unknown[];
      return JSON.stringify([b, a, ...rest]).replaceAll("1.1,", "1.10,");
    };
    const report = await judge(lossless("swap", swap), RECORDS);
    expect(caught(report)).toContain("json-record-order");
    expect(caught(report)).not.toContain("json-record-by-id");
  });

  it("a missing field that became null", async () => {
    const fill: Rewrite = (text) =>
      minify(text).replaceAll('1.10,"owner"', '1.10,"closed":null,"owner"');
    expect(caught(await judge(lossless("fill", fill), RECORDS))).toContain(
      "json-missing-null-empty",
    );
  });

  it("a search hit without its line number, or with another one", async () => {
    const unnumbered: Rewrite = (text) => text.replace("lib/one.py:7:", "lib/one.py:");
    expect(caught(await judge(lossless("bare", unnumbered), SEARCH))).toEqual(
      expect.arrayContaining(["search-total-hits", "search-finding-location"]),
    );
    await open?.close();
    const renumbered: Rewrite = (text) => text.replace("lib/one.py:7:", "lib/one.py:8:");
    expect(caught(await judge(reversible("moved", renumbered), SEARCH))).toContain(
      "search-finding-location",
    );
  });

  it("a reference that is not stored", async () => {
    const reference = contentReferenceFromDigest("a".repeat(64));
    const drop = dropLines(/^✓/, "[skimroom: 60 passing tests omitted]");
    const claim: Rewrite = (text) =>
      composeOptimizedContent(
        formatContextNotice({ reference, referenceEmbedded: false }),
        drop(text),
      );
    const report = await judge(lossless("unstored", claim), LOG);
    expect(caught(report)).toContain("reference-not-exact");
    expect(caught(report)).toContain("specific-entry");
    expect(report.rows[0]).toMatchObject({ references: 1, referencesExact: 0 });
  });

  it("a reference to other content than the original", async () => {
    const subject: Subject = {
      name: "other",
      async optimize(content, store) {
        const body = dropLines(/^✓/, "[60 lines omitted]")(content);
        const delivered = await withNotice(`${content} `, body, store);
        return { status: "optimized", strategy: "other", delivered };
      },
    };
    expect(caught(await judge(subject, LOG))).toContain("reference-not-exact");
  });

  it("lines that vanish without a word", async () => {
    const report = await judge(reversible("silent", dropLines(/^✓/)), LOG);
    expect(caught(report)).toContain("specific-entry");
    expect(report.rows[0]?.wrongOrSilent).toBeGreaterThan(0);
  });

  it("lines lost from a log or linter report that looks like search output", async () => {
    const drop = (text: string): Rewrite => dropLines(new RegExp(text));
    const runner = Array.from(
      { length: 20 },
      (_, i) => `  ✓  ${String(i)} [web] › e2e/pay.spec.ts:${String(i)}:3 › pays (1.10s)`,
    );
    const log = [...runner, "    Error: button is hidden", "  1 failed"].join("\n");
    expect(caught(await judge(lossless("a", drop("hidden")), log))).toContain(
      "diagnostic-line",
    );
    await open?.close();
    const lint = [
      ...runner.map((_, i) => `src/a.py:${String(i)}:1: F401 unused import`),
      "src/b.py:3: error: wrong type",
      "Found 21 problems",
    ].join("\n");
    expect(caught(await judge(lossless("b", drop("Found")), lint))).toContain(
      "line-beside-hits",
    );
    await open?.close();
    expect(caught(await judge(lossless("c", drop("wrong")), lint))).toContain(
      "diagnostic-line",
    );
  });

  it("reordered log lines", async () => {
    const reorder: Rewrite = (text) => text.split("\n").reverse().join("\n");
    expect(caught(await judge(lossless("reorder", reorder), LOG))).toContain(
      "line-order",
    );
  });

  it("a dropped change in a diff", async () => {
    const drop = dropLines(/^-|^ context/, "[skimroom: 21 lines omitted]");
    const report = await judge(reversible("diff", drop), DIFF, "diff");
    expect(report.failures.map((f) => f.check)).toContain("diagnostic-not-in-text");
    expect(caught(report)).toContain("diff-hunk-changes");
  });

  it("output that differs between runs or grows when it is sent again", async () => {
    let run = 0;
    const counter: Rewrite = (text) => `${minify(text)}${" ".repeat((run += 1))}`;
    expect(caught(await judge(lossless("counter", counter), RECORDS))).toEqual(
      expect.arrayContaining(["not-deterministic", "not-idempotent"]),
    );
  });

  it("requests with a changed field outside tool results, and unstable history", async () => {
    const turns = [LOG, `${LOG}\nend`, "short"].flatMap((content, i) => [
      { role: "assistant", content: [{ type: "tool_use", id: `t${String(i)}` }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content }] },
    ]);
    const body = { model: "m", messages: [{ role: "user", content: "go" }, ...turns] };
    const item: QualityItem = {
      id: "s",
      family: "session",
      facts: {},
      kind: "request",
      provider: "anthropic",
      body: JSON.stringify(body),
    };
    const base = lossless("request", (text) => text);
    const rename: Subject = {
      ...base,
      transform: (_provider, text) => Promise.resolve(text.replace('"m"', '"n"')),
    };
    expect(caught(await judge(rename, item))).toContain("request-structure");
    await open?.close();
    // Rewrites the first result only once a third one exists.
    const late: Subject = {
      ...base,
      transform: (_provider, text) =>
        Promise.resolve(text.includes('"short"') ? text.replace("runner 7", "7") : text),
    };
    expect(caught(await judge(late, item))).toContain("unstable-history");
  });
});
