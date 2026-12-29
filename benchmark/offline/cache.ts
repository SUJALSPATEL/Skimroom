/**
 * Does text that was already sent stay the same? Provider prompt caches match
 * prefixes, so a change to an earlier message makes everything after it new again.
 */
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { TOOL_RESULT_STRATEGY_NAMES } from "../../src/proxy/transformation-types.js";
import type { ContentStore } from "../../src/storage/content-store.js";
import { DurableContentStore } from "../../src/storage/durable-content-store.js";
import {
  defaultProfile,
  readPrices,
  simulateSession,
} from "../competitive/cache-simulator.js";
import { Route, temporaryDirectory } from "./environment.js";

const TURNS = 8;

/** A passing test run; every turn is different and gets shortened. */
function output(turn: number): string {
  const tests = Array.from(
    { length: 60 },
    (_, index) =>
      ` ✓ src/part-${String(turn)}.test.ts > handles case ${String(index)} ${String((index % 7) + 1)}ms`,
  );
  return [
    " RUN  v3.0.5 /work/app",
    "",
    ...tests,
    "",
    " Test Files  1 passed (1)",
    "      Tests  60 passed (60)",
    `   Start at  10:${String(10 + turn)}:12`,
    "   Duration  300ms",
  ].join("\n");
}

function request(turns: number): string {
  const messages: unknown[] = [{ role: "user", content: "Keep the tests green." }];
  for (let turn = 1; turn <= turns; turn += 1) {
    const id = `toolu_${String(turn)}`;
    messages.push(
      { role: "assistant", content: [{ type: "tool_use", id, name: "run", input: {} }] },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: id, content: output(turn) }],
      },
    );
  }
  return JSON.stringify({
    model: "offline",
    max_tokens: 16,
    system: "You are a careful assistant. ".repeat(250),
    messages,
  });
}

const messagesOf = (body: string): string[] =>
  (JSON.parse(body) as { messages: unknown[] }).messages.map((message) =>
    JSON.stringify(message),
  );

/** Turns whose request changed a message that the request before it had sent. */
export function changedTurns(bodies: readonly string[]): number[] {
  return bodies.flatMap((body, index) => {
    const before = index === 0 ? [] : messagesOf(bodies[index - 1] ?? "");
    const now = messagesOf(body);
    return before.some((message, at) => message !== now[at]) ? [index + 1] : [];
  });
}

interface Session {
  readonly directory: string;
  /** Makes every write fail while true. */
  failWrites: boolean;
  /** Moves the clock of this process. */
  wait: (ms: number) => void;
  restart: () => Promise<void>;
}

export interface CacheScenario {
  readonly name: string;
  /**
   * Requests that differ from what was sent before. That happens when an original was
   * sent in full and can be saved now, and when a shortened one is lost for good.
   */
  readonly allowedChanges: number;
  readonly event?: (session: Session, turn: number) => void | Promise<void>;
}

const MINUTES = 60_000;
export const SCENARIOS: readonly CacheScenario[] = [
  { name: "nothing happens", allowedChanges: 0 },
  {
    name: "writes fail from turn 4, originals stay readable",
    allowedChanges: 0,
    event(session, turn) {
      session.failWrites = turn >= 4;
      session.wait(4 * MINUTES);
    },
  },
  {
    name: "writes fail in turn 4 only",
    allowedChanges: 1,
    event(session, turn) {
      session.failWrites = turn === 4;
    },
  },
  {
    name: "writes fail in turns 1 to 3",
    allowedChanges: 1,
    event(session, turn) {
      session.failWrites = turn <= 3;
    },
  },
  {
    name: "proxy restarts before turn 5",
    allowedChanges: 0,
    async event(session, turn) {
      if (turn === 5) await session.restart();
    },
  },
  {
    name: "proxy restarts before turn 5 and writes fail from then on",
    allowedChanges: 0,
    async event(session, turn) {
      if (turn === 5) {
        await session.restart();
        session.failWrites = true;
      }
    },
  },
  {
    name: "storage is deleted before turn 5",
    allowedChanges: 0,
    event(session, turn) {
      if (turn === 5) {
        rmSync(session.directory, { recursive: true, force: true });
        session.wait(2_000);
      }
    },
  },
  {
    name: "one original is corrupted before turn 5",
    allowedChanges: 0,
    event(session, turn) {
      if (turn === 5) corruptOne(session.directory);
      session.wait(4 * MINUTES);
    },
  },
  {
    name: "storage is deleted before turn 5 and writes fail from then on",
    allowedChanges: 1,
    event(session, turn) {
      if (turn === 5) {
        rmSync(session.directory, { recursive: true, force: true });
        session.failWrites = true;
        session.wait(2_000);
      }
    },
  },
  {
    name: "storage is deleted before turn 4, writes work again from turn 7",
    allowedChanges: 2,
    event(session, turn) {
      if (turn === 4) {
        rmSync(session.directory, { recursive: true, force: true });
        session.failWrites = true;
        session.wait(2_000);
      }
      if (turn === 7) session.failWrites = false;
    },
  },
  {
    // The output of each failing turn is sent in full and shortened one turn later.
    name: "writes fail in every second turn",
    allowedChanges: 4,
    event(session, turn) {
      session.failWrites = turn % 2 === 1;
    },
  },
];

export function blobFiles(directory: string): string[] {
  return readdirSync(join(directory, "blobs"), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /^[0-9a-f]{64}$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name));
}

function corruptOne(directory: string): void {
  const file = blobFiles(directory).sort()[0];
  if (file !== undefined) writeFileSync(file, "damaged");
}

export interface CacheResult {
  readonly name: string;
  readonly allowedChanges: number;
  readonly changedTurns: readonly number[];
  /** References in the last request whose original can no longer be read. */
  readonly deadReferences: number;
  readonly references: number;
  /** SIMULATED input cost against the same session in which nothing happens. */
  readonly simulatedCostRatio: number;
  readonly simulatedCost: number;
}

export async function playScenario(
  scenario: CacheScenario,
): Promise<Omit<CacheResult, "simulatedCostRatio">> {
  const folder = temporaryDirectory();
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  const session: Session = {
    directory: folder.path,
    failWrites: false,
    wait(ms) {
      offset += ms;
    },
    async restart() {
      await route.close();
      route = await open();
    },
  };
  const open = (): Promise<Route> => {
    const durable = new DurableContentStore({ directory: folder.path });
    const storage: ContentStore = {
      put: (content, options) => {
        if (session.failWrites) throw new Error("ENOSPC: no space left on device");
        return durable.put(content, options);
      },
      get: (reference) => durable.get(reference),
      has: (reference) => durable.has(reference),
      delete: (reference) => durable.delete(reference),
      clear: () => durable.clear(),
    };
    return Route.open(TOOL_RESULT_STRATEGY_NAMES, storage);
  };
  let route = await open();
  try {
    const bodies: string[] = [];
    for (let turn = 1; turn <= TURNS; turn += 1) {
      await scenario.event?.(session, turn);
      bodies.push((await route.send(request(turn))).received);
    }
    const references = new Set(bodies.at(-1)?.match(/skimroom:\/\/v1\/[0-9a-f]{64}/g));
    const store = new DurableContentStore({ directory: folder.path });
    let deadReferences = 0;
    for (const reference of references) {
      try {
        await store.get(reference as Parameters<ContentStore["get"]>[0]);
      } catch {
        deadReferences += 1;
      }
    }
    const profile = defaultProfile({ ...readPrices(), default: "claude-sonnet-5" });
    return {
      name: scenario.name,
      allowedChanges: scenario.allowedChanges,
      changedTurns: changedTurns(bodies),
      deadReferences,
      references: references.size,
      simulatedCost: simulateSession(bodies, profile, "breakpoint").total.costUsd,
    };
  } finally {
    Date.now = realNow;
    await route.close();
    folder.remove();
  }
}

export async function runCacheScenarios(): Promise<CacheResult[]> {
  const results: CacheResult[] = [];
  let baseline = 0;
  for (const scenario of SCENARIOS) {
    const result = await playScenario(scenario);
    baseline ||= result.simulatedCost;
    results.push({ ...result, simulatedCostRatio: result.simulatedCost / baseline });
  }
  return results;
}
