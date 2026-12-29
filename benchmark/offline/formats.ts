/**
 * Sends every fixture through the real proxy to a fake provider and asks the
 * questions about what the provider received. A fixed reader answers, not a model.
 */
import { sha256Hex } from "../../src/storage/encoding.js";
import { DurableContentStore } from "../../src/storage/durable-content-store.js";
import type { ContentStore } from "../../src/storage/content-store.js";
import { decodeJsonTable } from "../../src/strategies/json-table-decoder.js";
import { buildCorpus } from "../competitive/corpus/index.js";
import { buildVersion2Additions } from "../competitive/corpus/version-2.js";
import { tokens } from "../competitive/request-view.js";
import { Evaluator, requestBlocks, stripNotice, type Row } from "../quality/evaluator.js";
import { followRepeats, readNotations } from "../quality/reading.js";
import { pipelineSubject } from "../quality/subject.js";
import { CONFIGURATIONS, type ConfigurationName } from "./configurations.js";
import { McpSession, Route, temporaryDirectory } from "./environment.js";
import { buildFixtures, buildRequest, type Fixture, type Question } from "./fixtures.js";

const REFERENCE = /skimroom:\/\/v1\/([0-9a-f]{64})/;

/** Where the reader found the answer. `wrong` and `missing` must never happen. */
export type Verdict =
  "in the text" | "in an earlier output" | "after retrieval" | "wrong" | "missing";

export interface FixtureResult {
  readonly id: string;
  readonly workload: Fixture["workload"];
  readonly configuration: ConfigurationName;
  /** ESTIMATED, o200k_base; texts of the tool results only. */
  readonly tokens: number;
  readonly changedTexts: number;
  readonly verdicts: readonly Verdict[];
  /** Everything but the texts is byte-identical to what was sent. */
  readonly restIntact: boolean;
  readonly references: number;
  readonly exactReferences: number;
  readonly ms: number;
}

function plain(body: string, original: string): string {
  try {
    return decodeJsonTable(body);
  } catch {
    const lines = original.split("\n");
    return readNotations(body, { lines, known: new Set(lines), strict: true });
  }
}

/** Answers from the delivered text, then from earlier outputs, then from the original. */
export function judge(
  question: Question,
  delivered: string,
  original: string,
  earlier: (call: string) => readonly string[],
  retrieved: string | undefined,
): Verdict {
  const body = stripNotice(delivered);
  const steps: readonly [Verdict, () => string][] = [
    ["in the text", () => plain(body, original)],
    ["in an earlier output", () => plain(followRepeats(body, earlier), original)],
    ["after retrieval", () => retrieved ?? ""],
  ];
  for (const [verdict, read] of steps) {
    const answer = question.find(read());
    if (answer !== undefined) {
      return answer === question.answer ? verdict : "wrong";
    }
  }
  return "missing";
}

async function runFixture(
  fixture: Fixture,
  configuration: (typeof CONFIGURATIONS)[number],
  storage: ContentStore | undefined,
  mcp: McpSession,
): Promise<FixtureResult> {
  const route = await Route.open(configuration.strategies, storage);
  try {
    const body = buildRequest(fixture);
    const { received, ms } = await route.send(body);
    const request = JSON.parse(received) as unknown;
    const blocks = requestBlocks("anthropic", request);
    const sent = blocks.map((block) => block.text);
    const outputs = fixture.results.flat();
    const verdicts: Verdict[] = [];
    let references = 0;
    let exactReferences = 0;
    for (const [index, { text: original, questions }] of outputs.entries()) {
      const delivered = sent[index] ?? "";
      const digest = delivered === original ? undefined : REFERENCE.exec(delivered)?.[1];
      let retrieved: string | undefined;
      if (digest !== undefined) {
        references += 1;
        const result = await mcp.retrieve(`skimroom://v1/${digest}`);
        retrieved = result.ok ? result.text : undefined;
        if (retrieved === original && sha256Hex(retrieved) === digest)
          exactReferences += 1;
      }
      const earlier = (call: string): readonly string[] =>
        blocks.flatMap((block, at) => (block.call === call ? [sent[at] ?? ""] : []));
      for (const question of questions) {
        verdicts.push(judge(question, delivered, original, earlier, retrieved));
      }
    }
    blocks.forEach((block, index) => {
      block.replace(outputs[index]?.text ?? "");
    });
    return {
      id: fixture.id,
      workload: fixture.workload,
      configuration: configuration.name,
      tokens: sent.reduce((sum, text) => sum + tokens(text), 0),
      changedTexts: sent.filter((text, index) => text !== outputs[index]?.text).length,
      verdicts,
      restIntact: blocks.length === outputs.length && JSON.stringify(request) === body,
      references,
      exactReferences,
      ms: Math.round(ms * 10) / 10,
    };
  } finally {
    await route.close();
  }
}

export async function runFormats(): Promise<{
  fixtures: FixtureResult[];
  /** The same fixtures with every strategy on and a store that cannot save. */
  withoutStorage: FixtureResult[];
}> {
  const folder = temporaryDirectory();
  const mcp = await McpSession.open(folder.path);
  try {
    const store = new DurableContentStore({ directory: folder.path });
    const broken: ContentStore = {
      put: () => {
        throw new Error("ENOSPC: no space left on device");
      },
      get: (reference) => store.get(reference),
      has: () => false,
      delete: () => false,
      clear: () => undefined,
    };
    const fixtures: FixtureResult[] = [];
    const withoutStorage: FixtureResult[] = [];
    for (const fixture of buildFixtures()) {
      for (const configuration of CONFIGURATIONS) {
        const storage = configuration.name === "C" ? store : undefined;
        fixtures.push(await runFixture(fixture, configuration, storage, mcp));
      }
      const everything = CONFIGURATIONS.find(({ name }) => name === "C");
      if (everything !== undefined) {
        // An empty store, so that no original of the run above can be found.
        const empty: ContentStore = {
          ...broken,
          get: () => {
            throw new Error("not found");
          },
        };
        withoutStorage.push(await runFixture(fixture, everything, empty, mcp));
      }
    }
    return { fixtures, withoutStorage };
  } finally {
    await mcp.close();
    folder.remove();
  }
}

export interface Untouched {
  readonly name: string;
  readonly unchanged: boolean;
}

/** Content that must reach the provider byte for byte although every strategy is on. */
export async function runUntouched(): Promise<Untouched[]> {
  const table = JSON.stringify(
    Array.from({ length: 60 }, (_, id) => ({ id, name: `row ${String(id)}`, ok: true })),
    null,
    2,
  );
  const result = (content: unknown, extra: object = {}): string =>
    JSON.stringify({
      model: "offline",
      max_tokens: 1,
      messages: [
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content, ...extra }],
        },
      ],
    });
  const text = (value: string, extra: object = {}): object => ({
    type: "text",
    text: value,
    ...extra,
  });
  const nul = String.fromCharCode(0);
  const cases: readonly (readonly [string, string])[] = [
    ["failed tool result, string", result(table, { is_error: true })],
    ["failed tool result, blocks", result([text(table)], { is_error: true })],
    [
      "image",
      result([
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: "A".repeat(4000) },
        },
      ]),
    ],
    [
      "document",
      result([
        {
          type: "document",
          source: { type: "text", media_type: "text/plain", data: table },
        },
      ]),
    ],
    [
      "text block with citations",
      result([text(table, { citations: [{ type: "char_location" }] })]),
    ],
    ["text block with an unknown field", result([text(table, { future: 1 })])],
    ["binary output", result(`${nul}${table}`)],
    ["cursor movement", result(`${String.fromCharCode(27)}[2K${table}`)],
    ["short output", result("ok\ndone")],
    ["empty output", result("")],
    ["prose", result("The build is fine. ".repeat(200))],
    [
      "user text",
      JSON.stringify({ model: "offline", messages: [{ role: "user", content: table }] }),
    ],
    ["system prompt", JSON.stringify({ model: "offline", system: table, messages: [] })],
    [
      "tool input",
      JSON.stringify({
        model: "offline",
        messages: [
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "t", name: "w", input: { table } }],
          },
        ],
      }),
    ],
  ];
  const folder = temporaryDirectory();
  const everything = CONFIGURATIONS.find(({ name }) => name === "C")?.strategies ?? [];
  const route = await Route.open(
    everything,
    new DurableContentStore({ directory: folder.path }),
  );
  try {
    const results: Untouched[] = [];
    for (const [name, body] of cases) {
      results.push({ name, unchanged: (await route.send(body)).received === body });
    }
    return results;
  } finally {
    await route.close();
    folder.remove();
  }
}

export interface CorpusReport {
  readonly items: number;
  readonly questions: number;
  readonly rows: readonly Row[];
  readonly failures: readonly unknown[];
}

/** The frozen tuning corpus, last request of each item, judged by the M23 evaluator. */
export async function runCorpus(part: number, parts: number): Promise<CorpusReport> {
  const first = buildCorpus();
  const items = [...first, ...buildVersion2Additions(first)].filter(
    (_, index) => index % parts === part,
  );
  const subjects = CONFIGURATIONS.filter(({ strategies }) => strategies.length > 0).map(
    ({ name, strategies }) => pipelineSubject(name, strategies),
  );
  const decode = (text: string): string | undefined => {
    try {
      return decodeJsonTable(text);
    } catch {
      return undefined;
    }
  };
  const evaluator = new Evaluator({
    decoders: { decodeJsonTable: decode },
    countTokens: tokens,
  });
  try {
    for (const item of items) {
      const body = item.requests.at(-1);
      if (body === undefined) continue;
      await evaluator.evaluate(
        {
          id: item.id,
          family: item.category,
          facts: {},
          kind: "request",
          provider: item.provider,
          body,
        },
        subjects,
      );
    }
  } finally {
    await evaluator.close();
  }
  const { rows, failures } = evaluator.report;
  return {
    items: items.length,
    questions: rows.reduce((sum, row) => sum + row.questions, 0),
    rows,
    failures,
  };
}
