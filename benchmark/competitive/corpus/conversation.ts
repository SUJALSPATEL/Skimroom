/** Renders one neutral agent conversation as each provider's request body. */
import type { Random } from "./random.js";

export type Part =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "image"; readonly base64: string }
  | { readonly kind: "file"; readonly name: string; readonly base64: string };

export interface ToolCall {
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly result: string | readonly Part[];
  readonly isError?: boolean;
}

export interface Step {
  /** Short assistant text that precedes the calls. */
  readonly say?: string;
  readonly calls: readonly ToolCall[];
}

export interface Conversation {
  readonly system: string;
  readonly user: string;
  readonly steps: readonly Step[];
}

export type Shape =
  | "anthropic.tool_result.string"
  | "anthropic.tool_result.blocks"
  | "openai.function_call_output"
  | "openai.custom_tool_call_output"
  | "gemini.functionResponse";

const TOOL_DEFINITIONS = [
  [
    "read_file",
    "Read a file from the workspace. Output is numbered.",
    ["path"],
    { path: "string", offset: "integer", limit: "integer" },
  ],
  [
    "run_command",
    "Run a shell command in the workspace and return its combined output.",
    ["command"],
    { command: "string", timeout_ms: "integer" },
  ],
  [
    "search",
    "Search file contents with a regular expression.",
    ["pattern"],
    { pattern: "string", glob: "string", context: "integer" },
  ],
  [
    "edit_file",
    "Replace an exact string in a file.",
    ["path", "old", "new"],
    { path: "string", old: "string", new: "string" },
  ],
  [
    "http_get",
    "Fetch a JSON document from an internal service.",
    ["url"],
    { url: "string" },
  ],
] as const;

function schema(
  required: readonly string[],
  properties: Readonly<Record<string, string>>,
) {
  return {
    type: "object",
    properties: Object.fromEntries(
      Object.entries(properties).map(([key, type]) => [key, { type }]),
    ),
    required,
  };
}

function toText(result: ToolCall["result"]): string {
  return typeof result === "string"
    ? result
    : result
        .map((part) => (part.kind === "text" ? part.text : `[${part.kind}]`))
        .join("\n");
}

export interface RenderOptions {
  readonly shape: Shape;
  /** Mark the system prompt and the newest message as cache breakpoints (Anthropic). */
  readonly cacheable?: boolean;
}

/** Stable ids per call position, so a growing session keeps its prefix. */
export type CallIds = readonly (readonly string[])[];

export function callIds(random: Random, steps: readonly Step[]): CallIds {
  return steps.map((step) => step.calls.map(() => random.token(24)));
}

export function render(
  conversation: Conversation,
  ids: CallIds,
  options: RenderOptions,
): string {
  if (options.shape.startsWith("anthropic"))
    return JSON.stringify(anthropic(conversation, ids, options));
  if (options.shape.startsWith("openai"))
    return JSON.stringify(openai(conversation, ids, options));
  return JSON.stringify(gemini(conversation));
}

function anthropic(
  conversation: Conversation,
  ids: CallIds,
  options: RenderOptions,
): unknown {
  const mark = options.cacheable === true ? { cache_control: { type: "ephemeral" } } : {};
  const messages: unknown[] = [
    { role: "user", content: [{ type: "text", text: conversation.user }] },
  ];
  conversation.steps.forEach((step, stepIndex) => {
    const newest = stepIndex === conversation.steps.length - 1;
    messages.push({
      role: "assistant",
      content: [
        ...(step.say === undefined ? [] : [{ type: "text", text: step.say }]),
        ...step.calls.map((call, index) => ({
          type: "tool_use",
          id: `toolu_${ids[stepIndex]?.[index] ?? ""}`,
          name: call.tool,
          input: call.args,
        })),
      ],
    });
    messages.push({
      role: "user",
      content: step.calls.map((call, index) => ({
        type: "tool_result",
        tool_use_id: `toolu_${ids[stepIndex]?.[index] ?? ""}`,
        content: anthropicContent(call.result, options.shape),
        ...(call.isError === true ? { is_error: true } : {}),
        ...(newest && index === step.calls.length - 1 ? mark : {}),
      })),
    });
  });
  return {
    model: "claude-sonnet-4-5-20250929",
    max_tokens: 8192,
    system: [{ type: "text", text: conversation.system, ...mark }],
    tools: TOOL_DEFINITIONS.map(([name, description, required, properties]) => ({
      name,
      description,
      input_schema: schema(required, properties),
    })),
    messages,
  };
}

function anthropicContent(result: ToolCall["result"], shape: Shape): unknown {
  if (typeof result === "string") {
    return shape === "anthropic.tool_result.blocks"
      ? [{ type: "text", text: result }]
      : result;
  }
  return result.map((part) => {
    if (part.kind === "text") return { type: "text", text: part.text };
    return part.kind === "image"
      ? {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: part.base64 },
        }
      : {
          type: "document",
          title: part.name,
          source: { type: "base64", media_type: "application/pdf", data: part.base64 },
        };
  });
}

function openai(
  conversation: Conversation,
  ids: CallIds,
  options: RenderOptions,
): unknown {
  const custom = options.shape === "openai.custom_tool_call_output";
  const input: unknown[] = [
    {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: conversation.user }],
    },
  ];
  conversation.steps.forEach((step, stepIndex) => {
    if (step.say !== undefined) {
      input.push({
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: step.say }],
      });
    }
    step.calls.forEach((call, index) => {
      const id = `call_${ids[stepIndex]?.[index] ?? ""}`;
      input.push(
        custom
          ? {
              type: "custom_tool_call",
              call_id: id,
              name: "exec",
              input: `const r = await tools.${call.tool}(${JSON.stringify(call.args)});\ntext(r.output);`,
            }
          : {
              type: "function_call",
              call_id: id,
              name: call.tool,
              arguments: JSON.stringify(call.args),
            },
      );
    });
    step.calls.forEach((call, index) => {
      const id = `call_${ids[stepIndex]?.[index] ?? ""}`;
      input.push(
        custom
          ? { type: "custom_tool_call_output", call_id: id, output: customOutput(call) }
          : {
              type: "function_call_output",
              call_id: id,
              output: functionOutput(call.result),
            },
      );
    });
  });
  return {
    model: "gpt-5-codex",
    instructions: conversation.system,
    input,
    tools: custom
      ? [
          {
            type: "custom",
            name: "exec",
            description: "Run JavaScript that may call the workspace tools.",
          },
        ]
      : TOOL_DEFINITIONS.map(([name, description, required, properties]) => ({
          type: "function",
          name,
          description,
          parameters: schema(required, properties),
          strict: false,
        })),
    store: false,
    stream: true,
  };
}

function functionOutput(result: ToolCall["result"]): unknown {
  if (typeof result === "string") return result;
  return result.map((part) => {
    if (part.kind === "text") return { type: "input_text", text: part.text };
    return part.kind === "image"
      ? { type: "input_image", image_url: `data:image/png;base64,${part.base64}` }
      : {
          type: "input_file",
          filename: part.name,
          file_data: `data:application/pdf;base64,${part.base64}`,
        };
  });
}

function customOutput(call: ToolCall): unknown {
  const header = {
    type: "input_text",
    text: `Script ${call.isError === true ? "failed" : "completed"}\nWall time 0.6 seconds\nOutput:\n`,
  };
  const parts = functionOutput(
    typeof call.result === "string" ? [{ kind: "text", text: call.result }] : call.result,
  );
  return [header, ...(parts as unknown[])];
}

function gemini(conversation: Conversation): unknown {
  const contents: unknown[] = [{ role: "user", parts: [{ text: conversation.user }] }];
  for (const step of conversation.steps) {
    contents.push({
      role: "model",
      parts: [
        ...(step.say === undefined ? [] : [{ text: step.say }]),
        ...step.calls.map((call) => ({
          functionCall: { name: call.tool, args: call.args },
        })),
      ],
    });
    contents.push({
      role: "user",
      parts: step.calls.map((call) => ({
        functionResponse: {
          name: call.tool,
          response: { [call.isError === true ? "error" : "output"]: toText(call.result) },
        },
      })),
    });
  }
  return {
    systemInstruction: { parts: [{ text: conversation.system }] },
    contents,
    tools: [
      {
        functionDeclarations: TOOL_DEFINITIONS.map(
          ([name, description, required, properties]) => ({
            name,
            description,
            parameters: schema(required, properties),
          }),
        ),
      },
    ],
    generationConfig: { temperature: 0.2 },
  };
}
