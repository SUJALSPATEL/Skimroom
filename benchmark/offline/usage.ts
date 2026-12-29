/**
 * Reads the usage that the Anthropic Messages API reports and prices it.
 *
 * Unclear records are refused with a reason instead of being counted as zero, because
 * a silent zero would look like a saving.
 */
import { readFileSync } from "node:fs";

export interface Usage {
  readonly uncachedInput: number;
  readonly cacheWrite5m: number;
  readonly cacheWrite1h: number;
  readonly cacheRead: number;
  readonly output: number;
}

export interface ModelPrice {
  readonly input: number;
  readonly cacheWrite5m: number;
  readonly cacheWrite1h: number;
  readonly cacheRead: number;
  readonly output: number;
}

export interface PriceList {
  readonly snapshotDate: string;
  readonly models: Readonly<Record<string, ModelPrice>>;
}

export type Reading =
  | {
      readonly ok: true;
      readonly id: string;
      readonly model: string;
      readonly usage: Usage;
    }
  | { readonly ok: false; readonly reason: string };

type Dictionary = Readonly<Record<string, unknown>>;
const isDictionary = (value: unknown): value is Dictionary =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function readPriceList(): PriceList {
  return JSON.parse(
    readFileSync(new URL("./prices.json", import.meta.url), "utf8"),
  ) as PriceList;
}

/** Reads one complete, non-streamed response. */
export function readUsage(response: unknown): Reading {
  const refuse = (reason: string): Reading => ({ ok: false, reason });
  if (!isDictionary(response)) return refuse("not an object");
  if (response["type"] === "error") return refuse("error response");
  const { id, model, usage } = response;
  if (typeof id !== "string" || id === "") return refuse("no message id");
  if (typeof model !== "string") return refuse("no model");
  if (!isDictionary(usage)) return refuse("no usage");
  const uncachedInput = usage["input_tokens"];
  const output = usage["output_tokens"];
  if (!isCount(uncachedInput)) return refuse("input_tokens missing or invalid");
  if (!isCount(output)) return refuse("output_tokens missing or invalid");
  // The API leaves these out or sends null when caching is not used.
  const cacheRead = usage["cache_read_input_tokens"] ?? 0;
  const written = usage["cache_creation_input_tokens"] ?? 0;
  if (!isCount(cacheRead)) return refuse("cache_read_input_tokens invalid");
  if (!isCount(written)) return refuse("cache_creation_input_tokens invalid");
  const detail = usage["cache_creation"];
  let cacheWrite5m = 0;
  let cacheWrite1h = 0;
  if (isDictionary(detail)) {
    const short = detail["ephemeral_5m_input_tokens"] ?? 0;
    const long = detail["ephemeral_1h_input_tokens"] ?? 0;
    if (!isCount(short) || !isCount(long)) return refuse("cache_creation invalid");
    if (short + long !== written) return refuse("cache writes do not add up");
    cacheWrite5m = short;
    cacheWrite1h = long;
  } else if (written > 0) {
    // The two lifetimes have different prices.
    return refuse("cache lifetime unknown");
  }
  return {
    ok: true,
    id,
    model,
    usage: { uncachedInput, cacheWrite5m, cacheWrite1h, cacheRead, output },
  };
}

/** Builds the response of a stream: later usage fields replace earlier ones. */
export function readStream(events: readonly unknown[]): Reading {
  let message: Dictionary | undefined;
  let usage: Dictionary = {};
  let stopped = false;
  for (const event of events) {
    if (!isDictionary(event)) continue;
    if (event["type"] === "error") return { ok: false, reason: "error response" };
    if (event["type"] === "message_start" && isDictionary(event["message"])) {
      message = event["message"];
      usage = isDictionary(message["usage"]) ? message["usage"] : {};
    }
    if (event["type"] === "message_delta" && isDictionary(event["usage"])) {
      usage = { ...usage, ...event["usage"] };
    }
    stopped ||= event["type"] === "message_stop";
  }
  if (message === undefined) return { ok: false, reason: "no message_start" };
  if (!stopped) return { ok: false, reason: "stream ended early" };
  return readUsage({ ...message, usage });
}

export const totalInput = (usage: Usage): number =>
  usage.uncachedInput + usage.cacheWrite5m + usage.cacheWrite1h + usage.cacheRead;

/** Cost in US dollars; throws for a model without a listed price. */
export function costOf(usage: Usage, model: string, prices: PriceList): number {
  const price = Object.hasOwn(prices.models, model) ? prices.models[model] : undefined;
  if (price === undefined) throw new Error(`No price for ${model}`);
  return (
    (usage.uncachedInput * price.input +
      usage.cacheWrite5m * price.cacheWrite5m +
      usage.cacheWrite1h * price.cacheWrite1h +
      usage.cacheRead * price.cacheRead +
      usage.output * price.output) /
    1e6
  );
}

export interface Ledger {
  readonly requests: number;
  readonly usage: Usage;
  readonly costUsd: number;
  readonly duplicates: number;
  /** Reasons of refused records. Totals are a lower bound when there are any. */
  readonly refused: readonly string[];
  readonly complete: boolean;
}

/** Adds up readings. A message id counts once, however often it was logged. */
export function addUp(readings: readonly Reading[], prices: PriceList): Ledger {
  const seen = new Map<string, string>();
  const refused: string[] = [];
  const usage = {
    uncachedInput: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheRead: 0,
    output: 0,
  };
  let costUsd = 0;
  let duplicates = 0;
  for (const reading of readings) {
    if (!reading.ok) {
      refused.push(reading.reason);
      continue;
    }
    const content = JSON.stringify([reading.model, reading.usage]);
    const earlier = seen.get(reading.id);
    if (earlier !== undefined) {
      if (earlier === content) duplicates += 1;
      else refused.push("one id with different usage");
      continue;
    }
    seen.set(reading.id, content);
    for (const key of Object.keys(usage) as (keyof typeof usage)[]) {
      usage[key] += reading.usage[key];
    }
    costUsd += costOf(reading.usage, reading.model, prices);
  }
  return {
    requests: seen.size,
    usage,
    costUsd,
    duplicates,
    refused,
    complete: refused.length === 0,
  };
}
