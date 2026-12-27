/**
 * What happens when the store cannot replace one of its files, as on Windows while
 * another process has it open. The failure is injected into `rename`, the step that
 * makes a write take effect.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { contentReferenceFromDigest } from "../src/storage/content-store.js";
import { DurableContentStore } from "../src/storage/durable-content-store.js";
import {
  anthropicHeaders,
  proxyRequest,
  startMockUpstream,
  startTestProxy,
} from "./helpers/proxy.js";

const cleanups: (() => Promise<void> | void)[] = [];
const realRename = fsPromises.rename;
const realUnlink = fsPromises.unlink;
/** Throws to make deleting that file fail. */
let beforeUnlink: (path: string) => void = () => undefined;
/** Whether replacing that file fails now. */
let isBlocked: (target: string) => boolean = () => false;
let failures = 0;

beforeAll(() => {
  fsPromises.rename = async (from, to) => {
    if (isBlocked(String(to))) {
      failures += 1;
      throw Object.assign(new Error("EPERM: operation not permitted, rename"), {
        code: "EPERM",
      });
    }
    await realRename(from, to);
  };
  fsPromises.unlink = async (path) => {
    beforeUnlink(String(path));
    await realUnlink(path);
  };
  syncBuiltinESMExports();
});

afterAll(() => {
  fsPromises.rename = realRename;
  fsPromises.unlink = realUnlink;
  syncBuiltinESMExports();
});

afterEach(async () => {
  isBlocked = () => false;
  beforeUnlink = () => undefined;
  failures = 0;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function makeDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "skimroom-retention-"));
  cleanups.push(() => {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return directory;
}

const isBlob = (target: string) => /^[0-9a-f]{64}$/.test(basename(target));
const isFile = (name: string) => (target: string) => basename(target) === name;

describe("durable storage: a file that cannot be replaced", () => {
  it.each([
    ["the index", isFile("index.json")],
    ["the index backup", isFile("index.backup.json")],
    ["a blob", isBlob],
    ["the format file", isFile("tmp")],
  ])("waits until %s can be replaced again", async (_name, matches) => {
    const directory = makeDirectory();
    // More often than the eight attempts that were once the limit.
    const limit = matches("tmp") ? 5 : 15;
    isBlocked = (target) => matches(target) && failures < limit;
    const store = new DurableContentStore({ directory });
    const { reference } = await store.put("kept");
    expect(failures).toBe(limit);
    const reopened = new DurableContentStore({ directory });
    expect((await reopened.get(reference)).content).toBe("kept");
  });

  it("gives up in time, says so, and does not make every later write wait as long", async () => {
    const directory = makeDirectory();
    const store = new DurableContentStore({ directory });
    await store.put("before");
    isBlocked = isFile("index.json");

    const attempts: number[] = [];
    const startedAt = performance.now();
    for (const content of ["first", "second", "third"]) {
      failures = 0;
      await expect(store.put(content)).rejects.toMatchObject({
        name: "ContentStorageError",
        code: "storage-failure",
      });
      attempts.push(failures);
    }
    // Two seconds of retries, once. Generous, because a busy machine adds to it.
    expect(performance.now() - startedAt).toBeLessThan(15_000);
    const [first = 0, second = 0, third = 0] = attempts;
    expect(first).toBeGreaterThan(8);
    expect(second).toBeLessThan(first / 2);
    expect(third).toBeLessThan(first / 2);

    // Not reported as stored, and not there either.
    const digest = createHash("sha256").update("first").digest("hex");
    expect(await store.has(contentReferenceFromDigest(digest))).toBe(false);
    expect((await store.statistics()).entries).toBe(1);

    isBlocked = () => false;
    const { reference } = await store.put("after");
    expect((await store.get(reference)).content).toBe("after");
    // It works again, so the next obstacle gets the full time.
    failures = 0;
    isBlocked = (target) => isFile("index.json")(target) && failures < 15;
    await store.put("patient again");
  }, 30_000);
});

describe("durable storage: while a commit is retried", () => {
  it("does not overwrite what a process wrote that took the lock in between", async () => {
    // Like 0.1.0-alpha.1, which can delete our lock and leaves our staged files alone.
    const directory = makeDirectory();
    const store = new DurableContentStore({ directory });
    const names = ["index.json", "index.backup.json"].map((name) =>
      join(directory, name),
    );
    const read = () => names.map((name) => readFileSync(name));
    const write = (contents: Buffer[]) => {
      names.forEach((name, i) => {
        writeFileSync(name, contents[i] ?? "");
      });
    };
    const { reference: first } = await store.put("first");
    const before = read();
    const { reference: theirs } = await store.put("written in between");
    const after = read();
    write(before);

    isBlocked = (target) => {
      if (!isFile("index.json")(target) || failures > 0) return false;
      rmSync(join(directory, "store.lock"));
      write(after);
      return true;
    };
    const { reference: ours } = await store.put("ours");
    expect(failures).toBe(1);
    for (const reference of [first, theirs, ours]) {
      expect(await store.has(reference)).toBe(true);
    }
  });

  it("does not delete what a process stored again that took the lock in between", async () => {
    const directory = makeDirectory();
    let time = 1_000;
    const store = new DurableContentStore({ directory, now: () => time });
    const { reference } = await store.put("content", { ttlMs: 100 });
    const names = ["index.json", "index.backup.json"].map((name) =>
      join(directory, name),
    );
    time += 1_000;
    // What the other process will have written: the same content, without an expiry.
    const original = names.map((name) => readFileSync(name));
    await store.put("content", { ttlMs: 0 });
    const storedAgain = names.map((name) => readFileSync(name));
    names.forEach((name, i) => {
      writeFileSync(name, original[i] ?? "");
    });

    let isFirst = true;
    beforeUnlink = (path) => {
      if (!isBlob(path) || !isFirst) return;
      isFirst = false;
      rmSync(join(directory, "store.lock"));
      names.forEach((name, i) => {
        writeFileSync(name, storedAgain[i] ?? "");
      });
      throw Object.assign(new Error("EPERM: injected"), { code: "EPERM" });
    };
    await store.prune();
    expect(isFirst).toBe(false);
    expect((await store.get(reference)).content).toBe("content");
  });

  it("gives all commits of one write two seconds together", async () => {
    const store = new DurableContentStore({ directory: makeDirectory() });
    await store.put("before");
    // 1.3 seconds each for the backup and the index: more than two, but not one alone.
    const since = new Map<string, number>();
    isBlocked = (target) => {
      const name = basename(target);
      if (!name.startsWith("index")) return false;
      if (!since.has(name)) since.set(name, performance.now());
      return performance.now() - (since.get(name) ?? 0) < 1_300;
    };
    await expect(store.put("content")).rejects.toMatchObject({ code: "storage-failure" });
    expect([...since.keys()]).toEqual(["index.backup.json", "index.json"]);
  }, 20_000);

  it("does not hold up a read, or later writes because of it", async () => {
    let time = 1_000;
    const store = new DurableContentStore({
      directory: makeDirectory(),
      now: () => (time += 1),
    });
    const { reference } = await store.put("content");
    isBlocked = isFile("index.json");
    expect((await store.get(reference)).content).toBe("content");
    expect(failures).toBeGreaterThan(0);
    expect(failures).toBeLessThan(5);
    // Recording the read failed, but a write still gets the full time.
    failures = 0;
    isBlocked = (target) => isFile("index.json")(target) && failures < 15;
    await store.put("more");
  }, 20_000);
});

describe("proxy: an original that cannot be retained", () => {
  it("is forwarded unchanged, whichever file of the store is blocked", async () => {
    const upstream = await startMockUpstream();
    cleanups.push(() => upstream.close());
    const directory = makeDirectory();
    const store = new DurableContentStore({ directory });
    const { proxy, url } = await startTestProxy(upstream.url, {
      transformation: {
        mode: "enabled",
        toolResults: { enabled: true, storage: store },
      },
    });
    cleanups.push(() => proxy.stop());

    const log = (name: string) =>
      Array.from({ length: 200 }, () => `2026-01-01 ${name} polled queue-depth=0`).join(
        "\n",
      );
    const send = async (content: string) => {
      const body = Buffer.from(
        JSON.stringify({
          model: "claude-sonnet-5",
          max_tokens: 512,
          messages: [
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "toolu_1", content }],
            },
          ],
        }),
      );
      const response = await proxyRequest(url, { headers: anthropicHeaders(), body });
      expect(response.statusCode).toBe(200);
      return {
        sent: body,
        forwarded: upstream.requests.at(-1)?.body ?? Buffer.alloc(0),
        record: proxy.records.at(-1),
      };
    };
    // The store works, so what follows is not a store that was never usable.
    const working = await send(log("working"));
    expect(working.record?.transformed).toBe(true);
    expect(working.forwarded.length).toBeLessThan(working.sent.length);

    for (const [name, matches] of [
      ["blob", isBlob],
      ["backup", isFile("index.backup.json")],
      ["index", isFile("index.json")],
    ] as const) {
      isBlocked = matches;
      failures = 0;
      const { sent, forwarded, record } = await send(log(name));
      expect(failures, name).toBeGreaterThan(0);
      expect(forwarded.equals(sent), name).toBe(true);
      expect(record?.transformed, name).toBe(false);
      expect(record?.transformation, name).toMatchObject({
        outcomes: [{ status: "skipped", skipReason: "retention-failed" }],
      });
    }

    // The same content is optimized once it can be retained, and retrievable then.
    isBlocked = () => false;
    const { forwarded, record } = await send(log("index"));
    expect(record?.transformed).toBe(true);
    const digest = createHash("sha256").update(log("index")).digest("hex");
    expect(forwarded.toString("utf8")).toContain(digest);
    const reopened = new DurableContentStore({ directory });
    expect((await reopened.get(contentReferenceFromDigest(digest))).content).toBe(
      log("index"),
    );
  }, 30_000);
});
