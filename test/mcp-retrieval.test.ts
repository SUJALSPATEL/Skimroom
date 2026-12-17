import { describe, expect, it } from "vitest";

import {
  DEFAULT_RESPONSE_BYTES,
  MAX_RESPONSE_BYTES,
  MIN_RESPONSE_BYTES,
  OriginalChunkError,
  readOriginalChunk,
  resolveRetrievalLimits,
  type OriginalChunk,
  type ResolvedRetrievalLimits,
} from "../src/mcp/retrieval.js";

const defaults = resolveRetrievalLimits();

function collectChunks(
  content: string,
  maxBytes: number,
  limits: ResolvedRetrievalLimits = defaults,
): OriginalChunk[] {
  const chunks: OriginalChunk[] = [];
  let offsetBytes: number | undefined;
  for (;;) {
    const chunk = readOriginalChunk(
      content,
      offsetBytes === undefined ? { maxBytes } : { offsetBytes, maxBytes },
      limits,
    );
    chunks.push(chunk);
    if (!chunk.hasMore) {
      return chunks;
    }
    if (chunk.nextOffsetBytes === null) {
      throw new Error("hasMore chunk must include nextOffsetBytes");
    }
    offsetBytes = chunk.nextOffsetBytes;
  }
}

describe("MCP retrieval limits", () => {
  it("defaults to a 16 KiB chunk and 64 KiB ceiling", () => {
    expect(defaults).toEqual({
      defaultResponseBytes: DEFAULT_RESPONSE_BYTES,
      maxResponseBytes: MAX_RESPONSE_BYTES,
    });
    expect(defaults.defaultResponseBytes).toBe(16 * 1024);
    expect(defaults.maxResponseBytes).toBe(64 * 1024);
  });

  it("caps the omitted default at a smaller configured maximum", () => {
    expect(resolveRetrievalLimits({ maxResponseBytes: 100 })).toEqual({
      defaultResponseBytes: 100,
      maxResponseBytes: 100,
    });
    expect(
      resolveRetrievalLimits({ defaultResponseBytes: 20, maxResponseBytes: 100 }),
    ).toEqual({ defaultResponseBytes: 20, maxResponseBytes: 100 });
  });

  it("rejects invalid configured limits", () => {
    expect(() => resolveRetrievalLimits({ maxResponseBytes: 3 })).toThrow(RangeError);
    expect(() =>
      resolveRetrievalLimits({ maxResponseBytes: MAX_RESPONSE_BYTES + 1 }),
    ).toThrow(RangeError);
    expect(() => resolveRetrievalLimits({ maxResponseBytes: 10.5 })).toThrow(RangeError);
    expect(() => resolveRetrievalLimits({ defaultResponseBytes: 3 })).toThrow(RangeError);
    expect(() =>
      resolveRetrievalLimits({ defaultResponseBytes: 101, maxResponseBytes: 100 }),
    ).toThrow(RangeError);
  });
});

describe("MCP UTF-8-safe pagination", () => {
  it("returns large ASCII content in bounded, exactly reconstructable chunks", () => {
    const content = Array.from({ length: 5_000 }, (_, index) => {
      const line = `line ${String(index).padStart(5, "0")}: ${"abcdefghij".repeat(4)}\n`;
      return line;
    }).join("");
    const totalBytes = Buffer.byteLength(content, "utf8");
    expect(totalBytes).toBeGreaterThan(3 * DEFAULT_RESPONSE_BYTES);

    const chunks = collectChunks(content, DEFAULT_RESPONSE_BYTES);
    expect(chunks).toHaveLength(Math.ceil(totalBytes / DEFAULT_RESPONSE_BYTES));
    expect(chunks.map((chunk) => chunk.content).join("")).toBe(content);
    for (const [index, chunk] of chunks.entries()) {
      expect(chunk.offsetBytes).toBe(index * DEFAULT_RESPONSE_BYTES);
      expect(chunk.returnedBytes).toBe(Buffer.byteLength(chunk.content, "utf8"));
      expect(chunk.returnedBytes).toBeLessThanOrEqual(DEFAULT_RESPONSE_BYTES);
      expect(chunk.totalBytes).toBe(totalBytes);
      const isLast = index === chunks.length - 1;
      expect(chunk.hasMore).toBe(!isLast);
      expect(chunk.nextOffsetBytes).toBe(
        isLast ? null : chunk.offsetBytes + chunk.returnedBytes,
      );
    }
  });

  it("omitting maxBytes uses the configured default", () => {
    const content = "a".repeat(20_000);
    const chunk = readOriginalChunk(content, {}, defaults);
    expect(chunk.returnedBytes).toBe(DEFAULT_RESPONSE_BYTES);
    expect(chunk.hasMore).toBe(true);
    expect(chunk.nextOffsetBytes).toBe(DEFAULT_RESPONSE_BYTES);
  });

  it("never splits ASCII, 2-byte, 3-byte, or 4-byte UTF-8 characters", () => {
    const content = "aé中🌍ß漢🙂z\n".repeat(40); // mixed 1–4 byte code points
    const totalBytes = Buffer.byteLength(content, "utf8");

    for (const maxBytes of [4, 5, 7, 8, 9, 16, 31, 64]) {
      const chunks = collectChunks(content, maxBytes);
      expect(chunks.map((chunk) => chunk.content).join("")).toBe(content);
      for (const chunk of chunks) {
        expect(Buffer.byteLength(chunk.content, "utf8")).toBe(chunk.returnedBytes);
        expect(chunk.returnedBytes).toBeLessThanOrEqual(maxBytes);
        // No U+FFFD replacement characters: a split character would produce one.
        expect(chunk.content).not.toContain("�");
        // Re-encoding each chunk reproduces its exact bytes.
        expect(Buffer.from(chunk.content, "utf8").length).toBe(chunk.returnedBytes);
      }
      const last = chunks[chunks.length - 1];
      expect(last?.nextOffsetBytes).toBeNull();
      expect(last?.hasMore).toBe(false);
      expect(last?.offsetBytes).toBeGreaterThanOrEqual(0);
      expect(chunks.reduce((sum, chunk) => sum + chunk.returnedBytes, 0)).toBe(
        totalBytes,
      );
    }
  });

  it("backs up before a character that would cross the requested limit", () => {
    // 'a' (1 byte) followed by a 4-byte emoji: a 4-byte limit cannot include
    // the emoji, so the chunk ends at 1 byte and the next chunk starts at 1.
    const content = "a🌍b";
    const first = readOriginalChunk(content, { maxBytes: 4 }, defaults);
    expect(first).toMatchObject({
      content: "a",
      offsetBytes: 0,
      returnedBytes: 1,
      totalBytes: 6,
      hasMore: true,
      nextOffsetBytes: 1,
    });
    const second = readOriginalChunk(content, { offsetBytes: 1, maxBytes: 4 }, defaults);
    expect(second).toMatchObject({
      content: "🌍",
      offsetBytes: 1,
      returnedBytes: 4,
      hasMore: true,
      nextOffsetBytes: 5,
    });
    const third = readOriginalChunk(content, { offsetBytes: 5, maxBytes: 4 }, defaults);
    expect(third).toMatchObject({
      content: "b",
      offsetBytes: 5,
      returnedBytes: 1,
      hasMore: false,
      nextOffsetBytes: null,
    });
  });

  it("allows resuming from any UTF-8 character boundary and rejects interior bytes", () => {
    const content = "Aé中🌍B";
    const buffer = Buffer.from(content, "utf8");
    const validOffsets: number[] = [];
    for (let offset = 0; offset < buffer.length; offset += 1) {
      const byte = buffer[offset];
      if (byte !== undefined && (byte & 0xc0) === 0x80) {
        expect(() =>
          readOriginalChunk(content, { offsetBytes: offset, maxBytes: 16 }, defaults),
        ).toThrow(OriginalChunkError);
        try {
          readOriginalChunk(content, { offsetBytes: offset, maxBytes: 16 }, defaults);
        } catch (error) {
          expect(error).toMatchObject({ code: "invalid-offset" });
        }
      } else {
        validOffsets.push(offset);
        const chunk = readOriginalChunk(
          content,
          { offsetBytes: offset, maxBytes: 16 },
          defaults,
        );
        expect(chunk.offsetBytes).toBe(offset);
        expect(chunk.content).toBe(buffer.subarray(offset).toString("utf8"));
      }
    }
    expect(validOffsets).toEqual([0, 1, 3, 6, 10]);
  });

  it("supports empty content and an offset at the end of content", () => {
    expect(readOriginalChunk("", { maxBytes: 16 }, defaults)).toEqual({
      content: "",
      offsetBytes: 0,
      returnedBytes: 0,
      totalBytes: 0,
      hasMore: false,
      nextOffsetBytes: null,
    });
    expect(readOriginalChunk("hé🌍", { offsetBytes: 7, maxBytes: 16 }, defaults)).toEqual(
      {
        content: "",
        offsetBytes: 7,
        returnedBytes: 0,
        totalBytes: 7,
        hasMore: false,
        nextOffsetBytes: null,
      },
    );
  });

  it("rejects out-of-range, fractional, and negative offsets", () => {
    const content = "héllo 🌍";
    const totalBytes = Buffer.byteLength(content, "utf8");
    for (const offsetBytes of [-1, 0.5, totalBytes + 1, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() =>
        readOriginalChunk(content, { offsetBytes, maxBytes: 16 }, defaults),
      ).toThrow(OriginalChunkError);
    }
    try {
      readOriginalChunk(content, { offsetBytes: totalBytes + 1 }, defaults);
    } catch (error) {
      expect(error).toMatchObject({ code: "invalid-offset" });
    }
  });

  it("rejects unreasonable or non-integer maxBytes values", () => {
    const content = "small";
    for (const maxBytes of [MIN_RESPONSE_BYTES - 1, 0, -1, 4.5, MAX_RESPONSE_BYTES + 1]) {
      expect(() => readOriginalChunk(content, { maxBytes }, defaults)).toThrow(
        OriginalChunkError,
      );
    }
    const configured = resolveRetrievalLimits({
      defaultResponseBytes: 8,
      maxResponseBytes: 32,
    });
    expect(readOriginalChunk("abcdefghij", { maxBytes: 8 }, configured).content).toBe(
      "abcdefgh",
    );
    expect(readOriginalChunk("abcdefghij", {}, configured).returnedBytes).toBe(8);
    try {
      readOriginalChunk(content, { maxBytes: 33 }, configured);
    } catch (error) {
      expect(error).toMatchObject({ code: "invalid-limit" });
    }
  });

  it("round-trips content whose characters align exactly with chunk limits", () => {
    const content = "🌍".repeat(10) + "é".repeat(10) + "a".repeat(10); // 40 + 20 + 10 bytes
    const chunks = collectChunks(content, 4);
    expect(chunks.map((chunk) => chunk.returnedBytes)).toEqual([
      ...Array.from({ length: 17 }, () => 4),
      2,
    ]);
    expect(chunks.map((chunk) => chunk.content).join("")).toBe(content);
  });
});
