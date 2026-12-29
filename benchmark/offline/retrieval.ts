/**
 * The life of an original: shortened by the proxy, named in the request, asked for
 * through `skimroom mcp serve`, returned, sent back and left alone.
 *
 * The provider is scripted. It shows that the protocol works, not that a model would
 * ask for the original.
 */
import { rmSync, writeFileSync } from "node:fs";

import {
  CONTENT_REFERENCE_PREFIX,
  type ContentReference,
} from "../../src/storage/content-store.js";
import { DurableContentStore } from "../../src/storage/durable-content-store.js";
import { sha256Hex } from "../../src/storage/encoding.js";
import { requestBlocks } from "../quality/evaluator.js";
import { blobFiles } from "./cache.js";
import { CONFIGURATIONS } from "./configurations.js";
import { McpSession, Route, temporaryDirectory } from "./environment.js";
import { buildFixtures, buildRequest } from "./fixtures.js";

export interface Check {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface RetrievalReport {
  readonly checks: readonly Check[];
  /** Full retrievals that returned the original with the SHA-256 of its reference. */
  readonly exact: number;
  readonly attempted: number;
}

const REFERENCES = /skimroom:\/\/v1\/[0-9a-f]{64}/g;
const digestOf = (reference: string): string =>
  reference.slice(CONTENT_REFERENCE_PREFIX.length);

export async function runRetrieval(): Promise<RetrievalReport> {
  const folder = temporaryDirectory();
  const elsewhere = temporaryDirectory();
  const checks: Check[] = [];
  const check = (name: string, passed: boolean, detail = ""): void => {
    checks.push({ name, passed, detail });
  };
  let exact = 0;
  let attempted = 0;
  const strategies = CONFIGURATIONS.find(({ name }) => name === "C")?.strategies ?? [];
  const store = new DurableContentStore({ directory: folder.path });
  const originals = new Map<string, string>();
  const [first, second, other] = await Promise.all([
    McpSession.open(folder.path),
    McpSession.open(folder.path),
    McpSession.open(elsewhere.path),
  ]);
  const returnsOriginal = async (
    mcp: McpSession,
    reference: string,
  ): Promise<boolean> => {
    attempted += 1;
    const result = await mcp.retrieve(reference);
    const passed =
      result.ok &&
      result.text === originals.get(reference) &&
      sha256Hex(result.text) === digestOf(reference);
    exact += passed ? 1 : 0;
    return passed;
  };
  const codeOf = async (mcp: McpSession, reference: string): Promise<string> => {
    const result = await mcp.retrieve(reference);
    return result.ok ? "returned text" : result.code;
  };

  // The provider asks for every reference it sees, once, and then answers.
  let asked: string[] = [];
  const route = await Route.open(strategies, store, (_req, res, body) => {
    const seen = [...new Set(body.toString("utf8").match(REFERENCES) ?? [])];
    const wanted = seen.filter((reference) => !asked.includes(reference));
    asked = [...asked, ...wanted];
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        content: wanted.map((reference, index) => ({
          type: "tool_use",
          id: `toolu_r${String(index)}`,
          name: "mcp__skimroom__retrieve_original",
          input: { reference },
        })),
      }),
    );
  });
  try {
    const fixtures = buildFixtures();
    let loops = 0;
    let complete = 0;
    for (const fixture of fixtures) {
      asked = [];
      const body = buildRequest(fixture);
      const { received, answer } = await route.send(body);
      const texts = fixture.results.flat().map(({ text }) => text);
      const delivered = requestBlocks("anthropic", JSON.parse(received)).map(
        ({ text }) => text,
      );
      delivered.forEach((text, index) => {
        const reference = text === texts[index] ? undefined : text.match(REFERENCES)?.[0];
        if (reference !== undefined) originals.set(reference, texts[index] ?? "");
      });
      const { content } = JSON.parse(answer) as {
        content: { id: string; input: { reference: string } }[];
      };
      if (content.length === 0) continue;
      loops += 1;
      const results = await Promise.all(
        content.map(async ({ id, input }) => {
          const result = await first.retrieve(input.reference);
          return {
            type: "tool_result",
            tool_use_id: id,
            content: [{ type: "text", text: result.ok ? result.text : result.code }],
          };
        }),
      );
      const conversation = JSON.parse(body) as { messages: unknown[] };
      conversation.messages.push(
        { role: "assistant", content },
        { role: "user", content: results },
      );
      const next = await route.send(JSON.stringify(conversation));
      const arrived = requestBlocks("anthropic", JSON.parse(next.received)).slice(
        texts.length,
      );
      const whole = arrived.every(
        ({ text }, index) =>
          text === originals.get(content[index]?.input.reference ?? "") &&
          sha256Hex(text) === digestOf(content[index]?.input.reference ?? ""),
      );
      complete += whole && arrived.length === content.length ? 1 : 0;
    }
    check(
      "a retrieved original reaches the provider whole and is not shortened again",
      loops > 0 && complete === loops,
      `${String(complete)} of ${String(loops)} scripted conversations`,
    );

    const references = [...originals.keys()];
    let both = 0;
    for (const reference of references) {
      const answers = await Promise.all([
        returnsOriginal(first, reference),
        returnsOriginal(second, reference),
      ]);
      both += answers.every(Boolean) ? 1 : 0;
    }
    check(
      "every reference works in two independent MCP processes",
      both === references.length && both > 0,
      `${String(both)} of ${String(references.length)} references`,
    );
    const [sample = "", victim = ""] = references;
    check(
      "asking again returns the same",
      (await returnsOriginal(first, sample)) && (await returnsOriginal(first, sample)),
    );

    const large = Array.from(
      { length: 40_000 },
      (_, index) => `row ${String(index)} größe=${String(index * 7)} ✓`,
    ).join("\n");
    const kept = await store.put(large);
    originals.set(kept.reference, large);
    const pages = await first.retrieve(kept.reference);
    check(
      "a large original with multi-byte characters is returned whole",
      await returnsOriginal(first, kept.reference),
      `${String(kept.bytes)} bytes in ${String(pages.ok ? pages.pages : 0)} pages`,
    );

    const refuses = async (
      name: string,
      mcp: McpSession,
      reference: string,
      expected: RegExp,
    ): Promise<void> => {
      const code = await codeOf(mcp, reference);
      check(name, expected.test(code), code);
    };
    await refuses(
      "an unknown reference is refused",
      first,
      `${CONTENT_REFERENCE_PREFIX}${"0".repeat(64)}`,
      /^not-found$/,
    );
    await refuses("a malformed reference is refused", first, "skimroom://v1/abc", /./);
    const brief = await store.put("expires at once", { ttlMs: 1 });
    await new Promise((done) => setTimeout(done, 20));
    await refuses(
      "an expired reference is refused",
      first,
      brief.reference,
      /^(?:expired|not-found)$/,
    );
    await refuses(
      "a server with another folder does not know the reference",
      other,
      sample,
      /^not-found$/,
    );

    const file = blobFiles(folder.path).find((path) => path.endsWith(digestOf(victim)));
    writeFileSync(file ?? "", "damaged");
    await refuses("a damaged original is refused", first, victim, /^integrity$/);
    check(
      "other originals still work next to a damaged one",
      await returnsOriginal(first, sample),
    );
    await store.put(originals.get(victim) ?? "");
    check(
      "storing the text again repairs the damaged original",
      await returnsOriginal(first, victim),
    );

    rmSync(folder.path, { recursive: true, force: true, maxRetries: 5 });
    await refuses("missing storage is reported, not hidden", first, sample, /./);
    await store.put(originals.get(sample) ?? "");
    check(
      "the running server finds the original again once it is stored again",
      await returnsOriginal(first, sample),
    );
    // A real retry through the proxy: the client resends the shortened history.
    const affected = fixtures.find((fixture) =>
      fixture.results.flat().some(({ text }) => text === originals.get(victim)),
    );
    if (affected !== undefined) {
      const wait = 1_100;
      await new Promise((done) => setTimeout(done, wait));
      await route.send(buildRequest(affected));
      check(
        "resending the conversation restores a lost original",
        await returnsOriginal(second, victim),
      );
    }
  } finally {
    await route.close();
    await Promise.all([first.close(), second.close(), other.close()]);
    folder.remove();
    elsewhere.remove();
  }
  return { checks, exact, attempted };
}
