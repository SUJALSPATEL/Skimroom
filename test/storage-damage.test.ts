import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { ContentReference } from "../src/storage/content-store.js";
import {
  DurableContentStore,
  type DurableContentStoreOptions,
} from "../src/storage/durable-content-store.js";

const directories: string[] = [];
const real = { rename: fsPromises.rename, open: fsPromises.open };
/** Throws to make the operation on that path fail. */
let beforeRename: (target: string) => void = () => undefined;
let beforeOpen: (path: string) => void = () => undefined;

beforeAll(() => {
  fsPromises.rename = async (from, to) => {
    beforeRename(String(to));
    await real.rename(from, to);
  };
  fsPromises.open = async (path, ...rest) => {
    beforeOpen(String(path));
    return real.open(path, ...rest);
  };
  syncBuiltinESMExports();
});

afterAll(() => {
  Object.assign(fsPromises, real);
  syncBuiltinESMExports();
});

afterEach(() => {
  beforeRename = beforeOpen = () => undefined;
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

function setup(options: Omit<DurableContentStoreOptions, "directory" | "now"> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "skimroom-damage-"));
  directories.push(directory);
  let time = 1_000_000;
  const open = () => new DurableContentStore({ directory, now: () => time, ...options });
  return {
    directory,
    index: join(directory, "index.json"),
    store: open(),
    open,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

function blobPath(directory: string, reference: ContentReference): string {
  const digest = reference.slice(-64);
  return join(directory, "blobs", digest.slice(0, 2), digest);
}

describe("durable storage: corrupt blobs", () => {
  it("replaces a corrupt blob when the same content is stored again", async () => {
    const { directory, store } = setup();
    const { reference } = await store.put("good content", { ttlMs: 500 });
    writeFileSync(blobPath(directory, reference), "bad content!");

    expect(await store.put("good content")).toMatchObject({
      reference,
      deduplicated: false,
    });
    // The repair must not drop the expiry that applies.
    expect(await store.get(reference)).toMatchObject({
      content: "good content",
      expiresAt: 1_000_500,
    });
    expect((await store.put("good content")).deduplicated).toBe(true);
  });

  it("repairs a corrupt blob once when many writers notice it", async () => {
    const { directory, store, open } = setup();
    const { reference } = await store.put("shared");
    writeFileSync(blobPath(directory, reference), "damaged");
    const results = await Promise.all(
      Array.from({ length: 6 }, () => open().put("shared")),
    );
    expect(results.filter((result) => !result.deduplicated)).toHaveLength(1);
    expect((await store.get(reference)).content).toBe("shared");
  });

  it("reports a blob it cannot read instead of replacing it", async () => {
    const { directory, store } = setup();
    const { reference } = await store.put("unreadable for now");
    const path = blobPath(directory, reference);
    beforeOpen = (opened) => {
      if (opened === path) {
        throw Object.assign(new Error("EACCES: injected"), { code: "EACCES" });
      }
    };
    await expect(store.put("unreadable for now")).rejects.toMatchObject({
      code: "storage-failure",
    });
    beforeOpen = () => undefined;
    expect((await store.get(reference)).content).toBe("unreadable for now");
  });
});
