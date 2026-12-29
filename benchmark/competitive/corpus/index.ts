/**
 * The frozen tuning corpus.
 *
 * Every item is generated from GENERATOR_VERSION and SEED, or is a small
 * hand-written text in `fixtures/`. All of it is synthetic. FROZEN.json holds the
 * hash of each item: never change an existing item, add a new version instead.
 *
 * Text is produced per item from its own seed, so items do not affect each other.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import * as coding from "./coding-items.js";
import {
  callIds,
  render,
  type Conversation,
  type Part,
  type Shape,
  type ToolCall,
} from "./conversation.js";
import * as json from "./json-items.js";
import { Random } from "./random.js";
import * as search from "./search-items.js";
import { SHORT_SYSTEM, codingSession, operationsSession } from "./sessions.js";
import * as terminal from "./terminal-items.js";

export const GENERATOR_VERSION = 1;
export const SEED = "harbor-tuning";

export type Category = "json" | "terminal" | "coding" | "search" | "shapes" | "sessions";
export type Provider = "anthropic" | "openai" | "gemini";

export interface CorpusItem {
  readonly id: string;
  readonly category: Category;
  readonly provider: Provider;
  readonly shape: Shape;
  /** Whether one tool output occurs again, whole or in large part, in another one. */
  readonly crossItemRepeats: boolean;
  /** Serialized request bodies in the order an agent would send them. */
  readonly requests: readonly string[];
  /** Tool-output texts of the last request, for reading and for strategy tuning. */
  readonly texts: readonly string[];
}

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8").replaceAll(
    "\r\n",
    "\n",
  );

type Generate = (random: Random) => string;

/** One tool output each, sent as the newest message of a short conversation. */
const SINGLE: readonly (readonly [Category, string, string, Generate])[] = [
  ["json", "records-pretty", "http_get", (r) => json.shipments(r, 32, 2)],
  ["json", "records-minified", "http_get", (r) => json.shipments(r, 45)],
  ["json", "repeated-values-pretty", "http_get", (r) => json.permissionMatrix(r, 60, 2)],
  ["json", "repeated-values-minified", "http_get", (r) => json.permissionMatrix(r, 90)],
  ["json", "api-wrapper-pretty", "http_get", (r) => json.apiPage(r, 16, 2)],
  ["json", "api-wrapper-minified", "http_get", (r) => json.apiPage(r, 26)],
  ["json", "mixed-schemas-pretty", "http_get", (r) => json.mixedEvents(r, 48, 2)],
  ["json", "mixed-schemas-minified", "http_get", (r) => json.mixedEvents(r, 80)],
  ["json", "nested-config", "read_file", (r) => json.nestedConfig(r)],
  ["json", "precise-numbers-pretty", "http_get", (r) => json.preciseNumbers(r, 30, true)],
  [
    "json",
    "precise-numbers-minified",
    "http_get",
    (r) => json.preciseNumbers(r, 45, false),
  ],
  ["json", "duplicate-keys", "http_get", (r) => json.duplicateKeys(r, 30)],
  ["json", "ndjson", "run_command", (r) => json.ndjson(r, 90)],
  ["json", "database-rows", "run_command", (r) => json.databaseRows(r, 44)],
  ["json", "small-tricky", "http_get", () => fixture("tricky.json.txt")],
  ["json", "records-large", "http_get", (r) => json.shipments(r, 160)],
  ["json", "database-rows-large", "run_command", (r) => json.databaseRows(r, 200)],
  ["terminal", "jest-pass", "run_command", (r) => terminal.jest(r, 14, 0)],
  ["terminal", "jest-mixed", "run_command", (r) => terminal.jest(r, 12, 3)],
  ["terminal", "vitest-ansi", "run_command", (r) => terminal.vitestAnsi(r, 60)],
  ["terminal", "pytest-quiet", "run_command", (r) => terminal.pytest(r, 240, 2, false)],
  ["terminal", "pytest-verbose", "run_command", (r) => terminal.pytest(r, 110, 3, true)],
  [
    "terminal",
    "pytest-verbose-pass",
    "run_command",
    (r) => terminal.pytest(r, 90, 0, true),
  ],
  ["terminal", "eslint-unix", "run_command", (r) => terminal.eslint(r, 16, false)],
  [
    "terminal",
    "eslint-windows",
    "run_command",
    (r) => terminal.eslint(r, 12, true).replaceAll("\n", "\r\n"),
  ],
  ["terminal", "tsc-unix", "run_command", (r) => terminal.tsc(r, 40, false)],
  ["terminal", "tsc-windows", "run_command", (r) => terminal.tsc(r, 30, true)],
  ["terminal", "cargo-test", "run_command", (r) => terminal.cargoTest(r, 11, 80)],
  ["terminal", "go-test", "run_command", (r) => terminal.goTest(r, 7)],
  ["terminal", "vite-build", "run_command", (r) => terminal.buildOutput(r, 50)],
  ["terminal", "npm-install", "run_command", (r) => terminal.npmInstall(r, 70)],
  ["terminal", "pip-install", "run_command", (r) => terminal.pipInstall(r, 30)],
  ["terminal", "docker-build", "run_command", (r) => terminal.dockerBuild(r, 14)],
  ["terminal", "status-polling", "run_command", (r) => terminal.statusPolling(r, 60)],
  ["terminal", "identical-runs", "run_command", (r) => terminal.identicalRuns(r, 9)],
  ["terminal", "server-log", "run_command", (r) => terminal.serverLog(r, 110, false)],
  [
    "terminal",
    "server-log-errors",
    "run_command",
    (r) => terminal.serverLog(r, 80, true),
  ],
  ["terminal", "small-make-error", "run_command", () => fixture("make-mixed.txt")],
  ["terminal", "small-git-status", "run_command", () => fixture("git-status.txt")],
  ["terminal", "small-query-plan", "run_command", () => fixture("sql-plan.txt")],
  [
    "terminal",
    "pytest-verbose-large",
    "run_command",
    (r) => terminal.pytest(r, 420, 4, true),
  ],
  [
    "terminal",
    "server-log-large",
    "run_command",
    (r) => terminal.serverLog(r, 420, false),
  ],
  [
    "coding",
    "read-typescript",
    "read_file",
    (r) => coding.numbered(coding.sourceFile(r, "ts", 14)),
  ],
  [
    "coding",
    "read-python",
    "read_file",
    (r) => coding.numbered(coding.sourceFile(r, "py", 14)),
  ],
  [
    "coding",
    "read-go",
    "read_file",
    (r) => coding.numbered(coding.sourceFile(r, "go", 12)),
  ],
  [
    "coding",
    "read-typescript-range",
    "read_file",
    (r) => coding.numbered(coding.sourceFile(r, "ts", 12), 85, 60),
  ],
  ["coding", "source-plain", "run_command", (r) => coding.sourceFile(r, "ts", 10)],
  ["coding", "git-diff-large", "run_command", (r) => coding.gitDiff(r, 9, "ts")],
  ["coding", "git-diff-python", "run_command", (r) => coding.gitDiff(r, 5, "py")],
  ["coding", "git-log-stat", "run_command", (r) => coding.gitLogStat(r, 16)],
  ["coding", "node-trace", "run_command", (r) => coding.nodeTrace(r, 3)],
  ["coding", "python-trace", "run_command", (r) => coding.pythonTrace(r, 18)],
  ["coding", "rustc-output", "run_command", (r) => coding.rustc(r, 18)],
  ["coding", "review-findings", "run_command", (r) => coding.review(r, 10)],
  ["coding", "small-prose-notes", "read_file", () => fixture("prose-notes.txt")],
  ["search", "ripgrep-many-files", "search", (r) => search.ripgrep(r, 40, 3)],
  ["search", "ripgrep-many-hits", "search", (r) => search.ripgrep(r, 6, 22)],
  ["search", "ripgrep-windows", "search", (r) => search.ripgrep(r, 14, 7, true)],
  ["search", "ripgrep-context", "search", (r) => search.ripgrepContext(r, 24, 2)],
  ["search", "file-list", "search", (r) => search.fileList(r, 140)],
  ["search", "long-listing", "run_command", (r) => search.longListing(r, 70)],
  ["search", "structured-hits-pretty", "search", (r) => search.structuredHits(r, 30, 2)],
  ["search", "structured-hits-minified", "search", (r) => search.structuredHits(r, 45)],
  ["search", "web-results", "http_get", (r) => search.webResults(r, 12)],
  ["search", "ripgrep-large", "search", (r) => search.ripgrep(r, 90, 9)],
];

const text = (value: string): Part => ({ kind: "text", text: value });
/** Random bytes behind a real PNG or PDF signature: opaque, never decodable content. */
const binary = (random: Random, head: string, bytes: number): string =>
  Buffer.from(head + random.hex(bytes * 2), "hex").toString("base64");
const image = (random: Random): Part => ({
  kind: "image",
  base64: binary(random, "89504e470d0a1a0a", 900),
});
const document = (random: Random): Part => ({
  kind: "file",
  name: "waybill.pdf",
  base64: binary(random, "255044462d312e37", 1200),
});

const call = (tool: string, result: ToolCall["result"], isError = false): ToolCall => ({
  tool,
  args: argsFor(tool),
  result,
  ...(isError ? { isError } : {}),
});

function argsFor(tool: string): Record<string, unknown> {
  switch (tool) {
    case "read_file":
      return { path: "src/current.ts" };
    case "search":
      return { pattern: "harbor" };
    case "http_get":
      return { url: "http://api.internal/v2/data" };
    default:
      return { command: "make report" };
  }
}

/** JSON and logs as separate results; with repeats the first two come back later. */
function jsonAndLogs(random: Random, repeats: boolean): ToolCall[][] {
  const records = json.shipments(random, 18, 2);
  const log = terminal.serverLog(random, 60, false);
  const calls = [
    [call("http_get", records)],
    [call("run_command", log), call("http_get", json.permissionMatrix(random, 40))],
    [call("run_command", terminal.jest(random, 6, 1))],
    [call("http_get", json.apiPage(random, 9))],
  ];
  return repeats
    ? [...calls, [call("http_get", records)], [call("run_command", log)]]
    : calls;
}

interface Built {
  readonly id: string;
  readonly category: Category;
  readonly shape: Shape;
  readonly crossItemRepeats: boolean;
  readonly conversation: (random: Random) => Conversation;
  readonly everyStep?: boolean;
}

const plain =
  (steps: (random: Random) => ToolCall[][]) =>
  (random: Random): Conversation => ({
    system: SHORT_SYSTEM,
    user: "Look at the tool output and tell me what stands out.",
    steps: steps(random).map((calls) => ({ calls })),
  });

const SHAPES: readonly Built[] = [
  ...(
    [
      "anthropic.tool_result.string",
      "openai.function_call_output",
      "gemini.functionResponse",
    ] as const
  ).flatMap((shape) =>
    [true, false].map((repeats): Built => ({
      id: `shapes/json-logs-${repeats ? "repeats" : "unique"}-${shape.split(".")[0] ?? ""}`,
      category: "shapes",
      shape,
      crossItemRepeats: repeats,
      conversation: plain((random) => jsonAndLogs(random, repeats)),
    })),
  ),
  {
    id: "shapes/anthropic-multi-block",
    category: "shapes",
    shape: "anthropic.tool_result.blocks",
    crossItemRepeats: false,
    conversation: plain((r) => [
      [
        call("run_command", [
          text("Command finished with exit code 1."),
          text(terminal.pytest(r, 60, 2, true)),
          text(json.permissionMatrix(r, 25, 2)),
        ]),
      ],
      [call("search", [text(search.ripgrep(r, 14, 6))])],
    ]),
  },
  {
    id: "shapes/anthropic-parallel-repeats",
    category: "shapes",
    shape: "anthropic.tool_result.blocks",
    crossItemRepeats: true,
    conversation: plain((r) => {
      const file = coding.numbered(coding.sourceFile(r, "ts", 9));
      return [
        [
          call("read_file", [text(file)]),
          call("search", [text(search.ripgrep(r, 8, 4))]),
        ],
        [call("read_file", [text(file)])],
      ];
    }),
  },
  {
    id: "shapes/openai-custom-tool",
    category: "shapes",
    shape: "openai.custom_tool_call_output",
    crossItemRepeats: false,
    conversation: plain((r) => [
      [call("run_command", terminal.jest(r, 10, 1))],
      [call("http_get", json.shipments(r, 24, 2))],
      [call("search", search.ripgrepContext(r, 14, 2))],
    ]),
  },
  {
    id: "shapes/openai-custom-tool-repeats",
    category: "shapes",
    shape: "openai.custom_tool_call_output",
    crossItemRepeats: true,
    conversation: plain((r) => {
      const file = coding.numbered(coding.sourceFile(r, "go", 8));
      return [
        [call("read_file", file)],
        [call("run_command", terminal.goTest(r, 4))],
        [call("read_file", file)],
      ];
    }),
  },
  {
    id: "shapes/mcp-list-text",
    category: "shapes",
    shape: "anthropic.tool_result.blocks",
    crossItemRepeats: false,
    // An MCP server that returns one text item per record, most of them small.
    conversation: plain((r) => [
      [
        call("http_get", [
          text("Found 24 shipments"),
          ...(JSON.parse(json.shipments(r, 24)) as unknown[]).map((row) =>
            text(JSON.stringify(row, null, 2)),
          ),
        ]),
      ],
    ]),
  },
  {
    id: "shapes/anthropic-mixed-media",
    category: "shapes",
    shape: "anthropic.tool_result.blocks",
    crossItemRepeats: false,
    conversation: plain((r) => [
      [
        call("run_command", [
          text(terminal.eslint(r, 9, false)),
          image(r),
          text(json.nestedConfig(r)),
        ]),
      ],
      [call("read_file", [document(r), text(coding.review(r, 6))])],
    ]),
  },
  {
    id: "shapes/openai-mixed-media",
    category: "shapes",
    shape: "openai.function_call_output",
    crossItemRepeats: false,
    conversation: plain((r) => [
      [call("run_command", [text(terminal.tsc(r, 24, true)), image(r)])],
      [call("read_file", [document(r), text(json.apiPage(r, 8, 2))])],
    ]),
  },
  {
    id: "shapes/anthropic-failed-result",
    category: "shapes",
    shape: "anthropic.tool_result.string",
    crossItemRepeats: false,
    conversation: plain((r) => [
      [call("run_command", terminal.cargoTest(r, 8, 40), true)],
      [call("run_command", coding.nodeTrace(r, 3), true)],
    ]),
  },
  {
    id: "shapes/gemini-code-and-search",
    category: "shapes",
    shape: "gemini.functionResponse",
    crossItemRepeats: false,
    conversation: plain((r) => [
      [call("search", search.ripgrep(r, 12, 7))],
      [call("read_file", coding.numbered(coding.sourceFile(r, "py", 9)))],
      [call("run_command", terminal.pytest(r, 70, 2, true))],
    ]),
  },
];

const SESSION_SHAPES = [
  ["anthropic", "anthropic.tool_result.string"],
  ["openai", "openai.custom_tool_call_output"],
  ["gemini", "gemini.functionResponse"],
] as const;

const SESSIONS: readonly Built[] = [
  ...SESSION_SHAPES.flatMap(([provider, shape]) =>
    ([5, 15] as const).map((length): Built => ({
      id: `sessions/coding-${String(length)}-${provider}`,
      category: "sessions",
      shape,
      crossItemRepeats: true,
      everyStep: true,
      conversation: (random) =>
        codingSession(random, length, provider === "gemini" ? "py" : "ts"),
    })),
  ),
  ...([5, 15] as const).map((length): Built => ({
    id: `sessions/operations-${String(length)}-anthropic`,
    category: "sessions",
    shape: "anthropic.tool_result.string",
    crossItemRepeats: true,
    everyStep: true,
    conversation: (random) => operationsSession(random, length),
  })),
];

function outputTexts(conversation: Conversation): string[] {
  return conversation.steps.flatMap((step) =>
    step.calls.flatMap(({ result }) =>
      typeof result === "string"
        ? [result]
        : result.flatMap((part) => (part.kind === "text" ? [part.text] : [])),
    ),
  );
}

function build(item: Built): CorpusItem {
  const random = new Random(`${SEED}/${String(GENERATOR_VERSION)}/${item.id}`);
  const conversation = item.conversation(random);
  const ids = callIds(random, conversation.steps);
  const session = item.everyStep === true;
  const lengths = session
    ? conversation.steps.map((_, index) => index + 1)
    : [conversation.steps.length];
  return {
    id: item.id,
    category: item.category,
    provider: (item.shape.split(".")[0] ?? "anthropic") as Provider,
    shape: item.shape,
    crossItemRepeats: item.crossItemRepeats,
    requests: lengths.map((length) =>
      render({ ...conversation, steps: conversation.steps.slice(0, length) }, ids, {
        shape: item.shape,
        cacheable: session,
      }),
    ),
    texts: outputTexts(conversation),
  };
}

export function buildCorpus(): CorpusItem[] {
  const singles = SINGLE.map(([category, name, tool, generate]): Built => ({
    id: `${category}/${name}`,
    category,
    shape: "anthropic.tool_result.string",
    crossItemRepeats: false,
    conversation: plain((random) => [[call(tool, generate(random))]]),
  }));
  return [...singles, ...SHAPES, ...SESSIONS].map(build);
}

/** Hash over everything an item contributes to a measurement. */
export function hashItem(item: CorpusItem): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        item.id,
        item.category,
        item.shape,
        item.crossItemRepeats,
        item.requests,
        item.texts,
      ]),
    )
    .digest("hex");
}

export interface FrozenItem {
  readonly id: string;
  readonly category: Category;
  readonly provider: Provider;
  readonly shape: Shape;
  readonly crossItemRepeats: boolean;
  readonly requests: number;
  readonly bytes: number;
  readonly sha256: string;
}

export interface FrozenCorpus {
  readonly corpus: string;
  readonly generatorVersion: number;
  readonly seed: string;
  readonly synthetic: true;
  readonly items: readonly FrozenItem[];
}

export function freezeItems(items: readonly CorpusItem[]): FrozenItem[] {
  return items.map((item) => ({
    id: item.id,
    category: item.category,
    provider: item.provider,
    shape: item.shape,
    crossItemRepeats: item.crossItemRepeats,
    requests: item.requests.length,
    bytes: item.requests.reduce((sum, body) => sum + Buffer.byteLength(body), 0),
    sha256: hashItem(item),
  }));
}

export function describeCorpus(items: readonly CorpusItem[]): FrozenCorpus {
  return {
    corpus: `skimroom-tuning-v${String(GENERATOR_VERSION)}`,
    generatorVersion: GENERATOR_VERSION,
    seed: SEED,
    synthetic: true,
    items: freezeItems(items),
  };
}

export function readFrozen(): FrozenCorpus {
  return JSON.parse(
    readFileSync(new URL("./FROZEN.json", import.meta.url), "utf8"),
  ) as FrozenCorpus;
}
