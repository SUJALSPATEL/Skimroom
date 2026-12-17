import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { createOptimizer } from "../src/engine/engine.js";
import { InMemoryContentStore } from "../src/storage/memory-content-store.js";
import { logCompactionStrategy } from "../src/strategies/log-compaction.js";
import {
  SUPPORTED_ENCODINGS,
  SUPPORTED_MODELS,
  TokenizationError,
  TokenizerUnavailableError,
  UnsupportedEncodingError,
  UnsupportedModelError,
  VERIFIED_MODEL_ENCODINGS,
  createOpenAITokenEstimator,
  resetTokenizerCache,
} from "../src/tokenizers/openai.js";

const require = createRequire(import.meta.url);

const UNICODE_FIXTURE =
  "héllo 世界 🌍 — résumé naïve café; Ελληνικά; Кириллица; العربية; 日本語のテキスト; 한국어; emoji 👩‍👩‍👧‍👦🏳️‍🌈";
const CODE_FIXTURE =
  "export interface Foo<T> {\n  readonly value: T;\n}\n\nexport function identity<T>(x: T): T {\n  return x; // comment\n}\n\nconst result = arr.map((v) => v * 2).filter(Boolean);\n";
const JSON_FIXTURE = JSON.stringify(
  {
    users: [
      { id: 1, name: "Alice", roles: ["admin", "user"], active: true, score: 12.5 },
    ],
    meta: { total: 1, next: null },
  },
  null,
  2,
);

/**
 * Reference counts computed with Python `tiktoken` 0.12.0 for the fixtures
 * below. Used to guard against regressions in the JS implementation.
 */
const REFERENCE: Record<string, Record<string, number>> = {
  o200k_base: {
    hello: 2,
    english: 201,
    unicode: 48,
    code: 49,
    json: 77,
    whitespace: 3,
    specials: 8,
    endoftext2: 8,
  },
  cl100k_base: {
    hello: 2,
    english: 201,
    unicode: 82,
    code: 49,
    json: 77,
    whitespace: 3,
    specials: 8,
    endoftext2: 8,
  },
  p50k_base: {
    hello: 2,
    english: 201,
    unicode: 95,
    code: 62,
    json: 90,
    whitespace: 6,
    specials: 8,
    endoftext2: 10,
  },
  p50k_edit: {
    hello: 2,
    english: 201,
    unicode: 95,
    code: 62,
    json: 90,
    whitespace: 6,
    specials: 8,
    endoftext2: 10,
  },
  r50k_base: {
    hello: 2,
    english: 201,
    unicode: 95,
    code: 62,
    json: 134,
    whitespace: 9,
    specials: 8,
    endoftext2: 10,
  },
  gpt2: {
    hello: 2,
    english: 201,
    unicode: 95,
    code: 62,
    json: 134,
    whitespace: 9,
    specials: 8,
    endoftext2: 10,
  },
  o200k_harmony: {
    hello: 2,
    english: 201,
    unicode: 48,
    code: 49,
    json: 77,
    whitespace: 3,
    specials: 8,
    endoftext2: 8,
  },
};

const FIXTURES: Record<string, string> = {
  hello: "hello world",
  english: "The quick brown fox jumps over the lazy dog. ".repeat(20),
  unicode: UNICODE_FIXTURE,
  code: CODE_FIXTURE,
  json: JSON_FIXTURE,
  whitespace: "   \n\t \n  ",
  specials: "<|endoftext|> hi",
  endoftext2: "before <|fim_prefix|> after",
};

describe("openai tokenizer: model mapping", () => {
  it("maps verified models to their encoding", () => {
    expect(createOpenAITokenEstimator({ model: "gpt-4o" }).metadata.encoding).toBe(
      "o200k_base",
    );
    expect(createOpenAITokenEstimator({ model: "gpt-4o-mini" }).metadata.encoding).toBe(
      "o200k_base",
    );
    expect(createOpenAITokenEstimator({ model: "gpt-5" }).metadata.encoding).toBe(
      "o200k_base",
    );
    expect(createOpenAITokenEstimator({ model: "o3-mini" }).metadata.encoding).toBe(
      "o200k_base",
    );
    expect(createOpenAITokenEstimator({ model: "gpt-4" }).metadata.encoding).toBe(
      "cl100k_base",
    );
    expect(createOpenAITokenEstimator({ model: "gpt-3.5-turbo" }).metadata.encoding).toBe(
      "cl100k_base",
    );
    expect(
      createOpenAITokenEstimator({ model: "text-embedding-3-small" }).metadata.encoding,
    ).toBe("cl100k_base");
    expect(
      createOpenAITokenEstimator({ model: "text-davinci-003" }).metadata.encoding,
    ).toBe("p50k_base");
    expect(
      createOpenAITokenEstimator({ model: "text-davinci-001" }).metadata.encoding,
    ).toBe("r50k_base");
    expect(createOpenAITokenEstimator({ model: "gpt2" }).metadata.encoding).toBe("gpt2");
    expect(createOpenAITokenEstimator({ model: "gpt-oss-20b" }).metadata.encoding).toBe(
      "o200k_harmony",
    );
  });

  it("records the configured model in metadata and estimator name", () => {
    const estimator = createOpenAITokenEstimator({ model: "gpt-4o" });
    expect(estimator.name).toBe("openai:gpt-4o");
    expect(estimator.metadata).toMatchObject({
      tokenizer: "gpt-tokenizer",
      encoding: "o200k_base",
      model: "gpt-4o",
      scope: "plain-text",
    });
  });

  it("accepts an explicit encoding without a model", () => {
    const estimator = createOpenAITokenEstimator({ encoding: "cl100k_base" });
    expect(estimator.name).toBe("openai:cl100k_base");
    expect(estimator.metadata.encoding).toBe("cl100k_base");
    expect("model" in estimator.metadata).toBe(false);
    expect(estimator.estimate("hello world")).toBe(2);
  });

  it("rejects models without a verified mapping", () => {
    for (const model of [
      "claude-3-opus",
      "claude-sonnet-4-5",
      "gemini-2.0-flash",
      "gemini-1.5-pro",
      "gpt-5.1",
      "not-a-model",
      "",
    ]) {
      expect(() => createOpenAITokenEstimator({ model })).toThrow(UnsupportedModelError);
    }
  });

  it("rejects unsupported encodings", () => {
    expect(() => createOpenAITokenEstimator({ encoding: "utf-8" })).toThrow(
      UnsupportedEncodingError,
    );
    expect(() => createOpenAITokenEstimator({ encoding: "" })).toThrow(
      UnsupportedEncodingError,
    );
  });

  it("requires an explicit model or encoding", () => {
    expect(() => createOpenAITokenEstimator({})).toThrow(
      /requires an explicit `model` or `encoding` option/,
    );
    expect(() =>
      createOpenAITokenEstimator({ model: "gpt-4o", encoding: "cl100k_base" }),
    ).toThrow(/either `model` or `encoding`, not both/);
  });

  it("exposes a consistent verified mapping catalog", () => {
    expect(SUPPORTED_ENCODINGS).toEqual([
      "o200k_base",
      "o200k_harmony",
      "cl100k_base",
      "p50k_base",
      "p50k_edit",
      "r50k_base",
      "gpt2",
    ]);
    expect(SUPPORTED_MODELS).toContain("gpt-4o");
    expect(SUPPORTED_MODELS).toContain("gpt-4");
    expect(SUPPORTED_MODELS).toContain("text-davinci-003");
    expect(SUPPORTED_MODELS).not.toContain("claude-3-opus");
    expect(SUPPORTED_MODELS).not.toContain("gpt-5.1");
    // Every model appears under exactly one encoding.
    const seen = new Set<string>();
    for (const encoding of SUPPORTED_ENCODINGS) {
      for (const model of VERIFIED_MODEL_ENCODINGS[encoding]) {
        expect(seen.has(model)).toBe(false);
        seen.add(model);
      }
    }
    expect(seen.size).toBe(SUPPORTED_MODELS.length);
  });
});

describe("openai tokenizer: accuracy", () => {
  it("matches reference tiktoken counts across encodings and fixtures", () => {
    for (const encoding of SUPPORTED_ENCODINGS) {
      const estimator = createOpenAITokenEstimator({ encoding });
      for (const [name, expected] of Object.entries(REFERENCE[encoding] ?? {})) {
        const content = FIXTURES[name] ?? "";
        expect(estimator.estimate(content), `${encoding}/${name}`).toBe(expected);
      }
    }
  });

  it("returns an integer token count, including zero for empty input", () => {
    const estimator = createOpenAITokenEstimator({ model: "gpt-4o" });
    expect(estimator.estimate("")).toBe(0);
    expect(Number.isInteger(estimator.estimate("hello world"))).toBe(true);
  });

  it("treats special-token-looking text as ordinary text", () => {
    const estimator = createOpenAITokenEstimator({ model: "gpt-4o" });
    // Python tiktoken with allowed_special=set(), disallowed_special=().
    expect(estimator.estimate("<|endoftext|> hi")).toBe(8);
    expect(estimator.estimate("before <|fim_prefix|> after")).toBeGreaterThan(0);
    expect(() => estimator.estimate("x".repeat(1000) + "<|endoftext|>")).not.toThrow();
  });

  it("is deterministic for identical content across calls and instances", () => {
    const first = createOpenAITokenEstimator({ model: "gpt-4o" });
    const second = createOpenAITokenEstimator({ model: "gpt-4o-mini" });
    for (const fixture of [UNICODE_FIXTURE, CODE_FIXTURE, JSON_FIXTURE]) {
      const count = first.estimate(fixture);
      expect(first.estimate(fixture)).toBe(count);
      expect(second.estimate(fixture)).toBe(count);
    }
  });

  it("handles large inputs", () => {
    const estimator = createOpenAITokenEstimator({ model: "gpt-4o" });
    const line = "2026-11-03T12:00:00Z INFO worker polled queue depth=0 took=12ms\n";
    const content = line.repeat(20_000);
    const count = estimator.estimate(content);
    expect(Number.isSafeInteger(count)).toBe(true);
    expect(count).toBeGreaterThan(100_000);
    expect(estimator.estimate(content)).toBe(count);
  });

  it("handles multilingual and emoji content without throwing", () => {
    const estimator = createOpenAITokenEstimator({ model: "gpt-4o" });
    for (const text of [
      UNICODE_FIXTURE,
      "日本語のテキスト",
      "العربية والكتابة من اليمين إلى اليسار",
      "👩‍👩‍👧‍👦🏳️‍🌈🚀",
      " [31mred[0m",
      "a".repeat(100_000),
    ]) {
      expect(estimator.estimate(text)).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("openai tokenizer: identity", () => {
  it("reports the installed tokenizer version", () => {
    const pkg = require("gpt-tokenizer/package.json") as { version: string };
    const estimator = createOpenAITokenEstimator({ model: "gpt-4o" });
    expect(estimator.metadata.tokenizer).toBe("gpt-tokenizer");
    expect(estimator.metadata.tokenizerVersion).toBe(pkg.version);
    expect(estimator.metadata.scope).toBe("plain-text");
  });

  it("reuses cached encoders across estimator instances", () => {
    const a = createOpenAITokenEstimator({ model: "gpt-4o" });
    const b = createOpenAITokenEstimator({ model: "gpt-4o-mini" });
    expect(a.metadata).not.toBe(b.metadata);
    expect(a.estimate("hello world")).toBe(b.estimate("hello world"));
  });

  it("reloads cleanly after the cache is reset", () => {
    const before = createOpenAITokenEstimator({ model: "gpt-4o" });
    resetTokenizerCache();
    const after = createOpenAITokenEstimator({ model: "gpt-4o" });
    expect(after.estimate(JSON_FIXTURE)).toBe(before.estimate(JSON_FIXTURE));
  });

  it("exposes error types with stable names", () => {
    expect(new UnsupportedModelError("x").name).toBe("UnsupportedModelError");
    expect(new TokenizerUnavailableError("gpt-tokenizer").name).toBe(
      "TokenizerUnavailableError",
    );
    expect(new TokenizationError("x").name).toBe("TokenizationError");
  });

  it("rejects non-string estimator input", () => {
    const estimator = createOpenAITokenEstimator({ model: "gpt-4o" });
    expect(() => estimator.estimate(42 as unknown as string)).toThrow(
      /input must be a string/,
    );
  });

  it("does not load tokenizer modules from the root entry point", () => {
    const rootEntry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
    const tokenizerEntry = fileURLToPath(
      new URL("../src/tokenizers/openai.ts", import.meta.url),
    );
    const rootUrl = pathToFileURL(rootEntry).href;
    const tokenizerUrl = pathToFileURL(tokenizerEntry).href;
    const script = `
      import { createRequire } from "node:module";
      const require = createRequire(import.meta.url);
      const loadedTokenizerModules = () =>
        Object.keys(require.cache).filter((key) => key.includes("gpt-tokenizer"));
      await import(${JSON.stringify(rootUrl)});
      const afterRoot = loadedTokenizerModules().length;
      const { createOpenAITokenEstimator } = await import(${JSON.stringify(tokenizerUrl)});
      const estimator = createOpenAITokenEstimator({ model: "gpt-4o" });
      const count = estimator.estimate("hello world");
      const afterTokenizer = loadedTokenizerModules().length;
      process.stdout.write(JSON.stringify({ afterRoot, count, afterTokenizer }));
    `;
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    const outcome = JSON.parse(result.stdout) as {
      afterRoot: number;
      count: number;
      afterTokenizer: number;
    };
    expect(outcome.afterRoot).toBe(0);
    expect(outcome.count).toBe(2);
    expect(outcome.afterTokenizer).toBeGreaterThan(0);
  });
});

describe("openai tokenizer: engine integration", () => {
  it("reports model-aware token estimates in optimization results", async () => {
    const estimator = createOpenAITokenEstimator({ model: "gpt-4o" });
    const store = new InMemoryContentStore();
    const optimize = createOptimizer([logCompactionStrategy], {
      storage: store,
      tokenEstimator: estimator,
    });
    const content = Array.from(
      { length: 30 },
      (_, i) =>
        `2026-01-01T00:00:${String(i).padStart(2, "0")}Z worker polled queue depth=0 took=${String(10 + i)}ms`,
    ).join("\n");
    const result = await optimize({ content, contentType: "log" });
    expect(result.tokenEstimate).toMatchObject({
      estimator: "openai:gpt-4o",
      tokenizer: "gpt-tokenizer",
      encoding: "o200k_base",
      model: "gpt-4o",
      scope: "plain-text",
      originalTokens: estimator.estimate(content),
      optimizedTokens: estimator.estimate(result.optimizedContent),
    });
    const estimate = result.tokenEstimate;
    expect(estimate?.tokensSaved).toBe(
      (estimate?.originalTokens ?? 0) - (estimate?.optimizedTokens ?? 0),
    );
    expect(estimate?.tokenReductionRatio).toBeGreaterThan(0);
  });
});
