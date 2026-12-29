/**
 * Reads a request body of any provider as an ordered list of text blocks: tool
 * definitions, system prompt, then every message part. Token counts, fidelity
 * checks, and the cache simulator all use this one view.
 */
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";

export interface Block {
  readonly kind: "tools" | "system" | "user" | "assistant" | "call" | "result" | "media";
  readonly text: string;
  /** For results: which call they answer, plus the part index. */
  readonly id?: string;
}

type Dictionary = Record<string, unknown>;

const isObject = (value: unknown): value is Dictionary =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const string = (value: unknown): string =>
  typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);

function isMedia(part: Dictionary): boolean {
  return ["image", "document", "input_image", "input_file"].includes(
    string(part["type"]),
  );
}

function parts(value: unknown, kind: Block["kind"], id?: string): Block[] {
  const label = id === undefined ? {} : { id };
  if (typeof value === "string") return [{ kind, text: value, ...label }];
  return list(value).map((part, index): Block => {
    const at = id === undefined ? {} : { id: `${id}#${String(index)}` };
    if (!isObject(part)) return { kind, text: string(part), ...at };
    // Pictures and files are not text: they are listed but count as zero tokens.
    if (isMedia(part)) return { kind: "media", text: "" };
    return { kind, text: string(part["text"] ?? part), ...at };
  });
}

function anthropicMessage(message: Dictionary): Block[] {
  const speaker =
    message["role"] === "assistant"
      ? "assistant"
      : message["role"] === "system"
        ? "system"
        : "user";
  if (typeof message["content"] === "string")
    return [{ kind: speaker, text: message["content"] }];
  return list(message["content"]).flatMap((block): Block[] => {
    if (!isObject(block)) return [];
    switch (block["type"]) {
      case "tool_use":
        return [
          { kind: "call", text: `${string(block["name"])} ${string(block["input"])}` },
        ];
      case "tool_result":
        return parts(block["content"], "result", string(block["tool_use_id"]));
      default:
        return parts([block], speaker);
    }
  });
}

function openaiItem(item: Dictionary): Block[] {
  switch (item["type"]) {
    case "function_call":
      return [
        { kind: "call", text: `${string(item["name"])} ${string(item["arguments"])}` },
      ];
    case "custom_tool_call":
      return [{ kind: "call", text: `${string(item["name"])} ${string(item["input"])}` }];
    case "function_call_output":
    case "custom_tool_call_output":
      return parts(item["output"], "result", string(item["call_id"]));
    default:
      return parts(item["content"], item["role"] === "assistant" ? "assistant" : "user");
  }
}

export function readBlocks(body: string): Block[] {
  const request = JSON.parse(body) as Dictionary;
  const blocks: Block[] = [];
  if (request["tools"] !== undefined)
    blocks.push({ kind: "tools", text: JSON.stringify(request["tools"]) });
  if (request["system"] !== undefined) blocks.push(...parts(request["system"], "system"));
  if (request["instructions"] !== undefined)
    blocks.push({ kind: "system", text: string(request["instructions"]) });
  if (isObject(request["systemInstruction"]))
    blocks.push(...parts(request["systemInstruction"]["parts"], "system"));
  for (const message of list(request["messages"]))
    if (isObject(message)) blocks.push(...anthropicMessage(message));
  for (const item of list(request["input"]))
    if (isObject(item)) blocks.push(...openaiItem(item));
  list(request["contents"]).forEach((content, turn) => {
    if (!isObject(content)) return;
    list(content["parts"]).forEach((part, index) => {
      if (!isObject(part)) return;
      if (isObject(part["functionCall"])) {
        blocks.push({
          kind: "call",
          text: `${string(part["functionCall"]["name"])} ${string(part["functionCall"]["args"])}`,
        });
      } else if (isObject(part["functionResponse"])) {
        const response = part["functionResponse"]["response"];
        const values = isObject(response) ? Object.values(response) : [response];
        values.forEach((value, at) =>
          blocks.push({
            kind: "result",
            text: string(value),
            id: `${String(turn)}.${String(index)}.${String(at)}`,
          }),
        );
      } else {
        blocks.push(...parts([part], content["role"] === "model" ? "assistant" : "user"));
      }
    });
  });
  return blocks;
}

const cache = new Map<string, number>();

/** o200k_base tokens: an ESTIMATE for every model that does not use this encoding. */
export function tokens(text: string): number {
  let count = cache.get(text);
  if (count === undefined) {
    // Text that spells a special token is still ordinary text here.
    count = countTokens(text, {
      allowedSpecial: new Set(),
      disallowedSpecial: new Set(),
    });
    cache.set(text, count);
  }
  return count;
}

export const visibleTokens = (blocks: readonly Block[]): number =>
  blocks.reduce((sum, block) => sum + tokens(block.text), 0);

/**
 * The requests an agent would have sent on the way to `body`: one per tool turn.
 * Tools that keep state between requests then see what they would see in use.
 */
export function replay(body: string): string[] {
  const request = JSON.parse(body) as Dictionary;
  const key = ["messages", "input", "contents"].find((name) =>
    Array.isArray(request[name]),
  );
  if (key === undefined) return [body];
  const history = list(request[key]);
  const holdsResult = history.map((entry) =>
    /"(tool_result|function_call_output|custom_tool_call_output|functionResponse)":|"type":"(tool_result|function_call_output|custom_tool_call_output)"/.test(
      JSON.stringify(entry),
    ),
  );
  const ends = holdsResult.flatMap((holds, index) =>
    holds && holdsResult[index + 1] !== true ? [index + 1] : [],
  );
  const earlier = ends
    .slice(0, -1)
    .map((end) => JSON.stringify({ ...request, [key]: history.slice(0, end) }));
  return [...earlier, body];
}

/**
 * What the model must have answered between two consecutive requests, as the content
 * of that provider's reply. A mock provider returns it, because a proxy may compare
 * the reply it saw with the history that the client sends back.
 */
export function replyBetween(body: string, next: string | undefined): readonly unknown[] {
  if (next === undefined) return [];
  const [now, then] = [body, next].map((text) => {
    const request = JSON.parse(text) as Dictionary;
    return list(request["messages"] ?? request["input"] ?? request["contents"]);
  });
  const added = (then ?? []).slice(now?.length ?? 0).filter(isObject);
  return added.flatMap((entry) => {
    if (entry["role"] === "assistant" && entry["type"] === undefined)
      return list(entry["content"]);
    if (entry["role"] === "model") return list(entry["parts"]);
    const spoken =
      entry["role"] === "assistant" ||
      entry["type"] === "function_call" ||
      entry["type"] === "custom_tool_call";
    return spoken ? [entry] : [];
  });
}
