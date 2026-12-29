/**
 * SIMULATED prompt-cache accounting for a sequence of requests. No provider is
 * asked: this is a model of the documented rules, fed with estimated tokens.
 *
 * Rules:
 * - A request is the ordered blocks tools, system, messages (see request-view.ts).
 *   A prefix can only end at a block boundary, and only byte-identical blocks match.
 * - The client marks the end of the system prompt and the end of every request as
 *   cacheable, as coding agents do. A marked prefix shorter than the model's
 *   minimum is not cached.
 * - What is read from the cache costs `cacheReadMultiplier`, what is newly stored
 *   `cacheWriteMultiplier`, and the rest the base price. Nothing expires, because
 *   agent steps are assumed to follow each other within the cache lifetime.
 * - `prefix` policy: the longest common block prefix with the previous request is
 *   read. A change in the middle of the history keeps everything before it.
 * - `breakpoint` policy: only a prefix that ended at an earlier mark can be read. A
 *   change in the history falls back to the last unchanged mark.
 *
 * Output tokens are not included.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { readBlocks, tokens, type Block } from "./request-view.js";

export interface PriceProfile {
  readonly input: number;
  readonly cacheWriteMultiplier: number;
  readonly cacheReadMultiplier: number;
  readonly minimumCacheableTokens: number;
}

export interface Prices {
  readonly snapshotDate: string;
  readonly sources: readonly string[];
  readonly default: string;
  readonly profiles: Readonly<Record<string, PriceProfile>>;
}

export type CachePolicy = "prefix" | "breakpoint";

export interface SimulatedStep {
  readonly uncached: number;
  readonly cacheWrite: number;
  readonly cacheRead: number;
  readonly costUsd: number;
}

export interface SimulatedSession {
  readonly simulated: true;
  readonly policy: CachePolicy;
  readonly steps: readonly SimulatedStep[];
  readonly total: SimulatedStep;
}

export function readPrices(): Prices {
  return JSON.parse(
    readFileSync(new URL("./prices.json", import.meta.url), "utf8"),
  ) as Prices;
}

export function defaultProfile(prices: Prices = readPrices()): PriceProfile {
  const profile = prices.profiles[prices.default];
  if (profile === undefined) throw new Error(`No price profile named ${prices.default}`);
  return profile;
}

/** Hash and token total of each prefix that ends at a block boundary. */
function prefixes(blocks: readonly Block[]): { hash: string; tokens: number }[] {
  let hash = "";
  let total = 0;
  return blocks.map((block) => {
    hash = createHash("sha256")
      .update(hash)
      .update(block.kind)
      .update("\0")
      .update(block.text)
      .digest("hex");
    total += tokens(block.text);
    return { hash, tokens: total };
  });
}

export function simulateSession(
  bodies: readonly string[],
  profile: PriceProfile = defaultProfile(),
  policy: CachePolicy = "prefix",
): SimulatedSession {
  const stored = new Map<string, number>();
  const steps = bodies.map((body): SimulatedStep => {
    const blocks = readBlocks(body);
    const ends = prefixes(blocks);
    const total = ends.at(-1)?.tokens ?? 0;
    const cacheRead = ends.reduce(
      (longest, end) => (stored.has(end.hash) ? Math.max(longest, end.tokens) : longest),
      0,
    );
    const cacheable = total >= profile.minimumCacheableTokens;
    const cacheWrite = cacheable ? total - cacheRead : 0;
    const uncached = total - cacheRead - cacheWrite;
    const system = blocks.findLastIndex(
      (block) => block.kind === "system" || block.kind === "tools",
    );
    if (policy === "prefix") stored.clear();
    ends.forEach((end, index) => {
      const marked = policy === "prefix" || index === system || index === ends.length - 1;
      if (marked && end.tokens >= profile.minimumCacheableTokens)
        stored.set(end.hash, end.tokens);
    });
    return {
      uncached,
      cacheWrite,
      cacheRead,
      costUsd: cost(uncached, cacheWrite, cacheRead, profile),
    };
  });
  const sum = (pick: (step: SimulatedStep) => number): number =>
    steps.reduce((total, step) => total + pick(step), 0);
  return {
    simulated: true,
    policy,
    steps,
    total: {
      uncached: sum((step) => step.uncached),
      cacheWrite: sum((step) => step.cacheWrite),
      cacheRead: sum((step) => step.cacheRead),
      costUsd: sum((step) => step.costUsd),
    },
  };
}

function cost(
  uncached: number,
  cacheWrite: number,
  cacheRead: number,
  profile: PriceProfile,
): number {
  return (
    ((uncached +
      cacheWrite * profile.cacheWriteMultiplier +
      cacheRead * profile.cacheReadMultiplier) *
      profile.input) /
    1e6
  );
}
