/** Judges subjects on items and reports counts only, never content. */
import { SKIMROOM_NOTICE_MARKER } from "../../src/proxy/transformation.js";
import type { Provider, QualityItem } from "./dataset.js";
import { canonical, parseJsonTree } from "./json-tree.js";
import {
  buildView,
  interview,
  type Decoders,
  type Interview,
  type StatedFacts,
} from "./questions.js";
import { followRepeats, hasRepeatMarkers } from "./reading.js";
import { openWorkspace, type Subject, type Workspace } from "./subject.js";
import { readLines } from "./text-facts.js";

export type FidelityClass = "lossless" | "reversible" | "aggressive";

export type Check =
  | "question-wrong-or-silent"
  | "lossless-not-direct"
  | "diagnostic-not-in-text"
  | "reference-not-exact"
  | "not-deterministic"
  | "not-idempotent"
  | "request-structure"
  | "unstable-history"
  | "larger-than-original"
  /** A pointer to an earlier output does not lead to the omitted lines. */
  | "repeat-not-readable";

export interface Failure {
  readonly item: string;
  readonly family: string;
  readonly subject: string;
  readonly check: Check;
  /** Question kind, where the check is about questions. */
  readonly question?: string;
  readonly count: number;
}

export interface Row {
  readonly subject: string;
  readonly family: string;
  readonly fidelity: FidelityClass;
  outputs: number;
  questions: number;
  direct: number;
  /** Answered by an earlier output of the same request that the text points to. */
  earlierOutput: number;
  afterRetrieval: number;
  wrongOrSilent: number;
  diagnostics: number;
  diagnosticsMissing: number;
  references: number;
  referencesExact: number;
  failedOutputs: number;
  originalBytes: number;
  deliveredBytes: number;
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
}

export interface Report {
  readonly rows: Row[];
  /** Text blocks that a subject left as they were, by subject and reason. */
  readonly untouched: Record<string, Record<string, number>>;
  /** Results per question kind, over all subjects and classes. */
  readonly byQuestion: Record<string, Record<string, number>>;
  readonly failures: Failure[];
  /** Valid questions about all originals, per family, whether optimized or not. */
  readonly questionBank: Record<string, number>;
  /** Questions that the original itself does not answer: defects of this tool. */
  readonly invalidQuestions: Record<string, number>;
  /** Outputs whose own text reads back as something else under the JSON decoder. */
  ambiguousOutputs: number;
}

const REFERENCE = /skimroom:\/\/v1\/[0-9a-f]{64}/g;
const OMISSION =
  /\b(?:omitted|elided|collapsed|truncated|suppressed|left out|not shown|skipped|dropped|identical|repeat(?:s|ed)?|same as)\b|\b\d+ more\b|\(?[x×]\s?\d+\)?/i;

/** The optimized text without the notice and the reference footer. */
export function stripNotice(delivered: string): string {
  let body = delivered;
  if (body.startsWith(SKIMROOM_NOTICE_MARKER)) {
    const end = body.indexOf("\n\n");
    body = end === -1 ? "" : body.slice(end + 2);
  }
  return body.replace(/\n?\[skimroom: full original retained at \S+\]\s*$/, "");
}

/** Whether the text says, in words that are not the tool's own, that parts are gone. */
export function statesOmission(delivered: string, original: string, known: Set<string>) {
  if (parseJsonTree(original) !== undefined) {
    return [...delivered.matchAll(/[^"\n]{0,120}/g)].some(
      ([part]) => OMISSION.test(part) && !original.includes(part),
    );
  }
  return delivered
    .split(/\r?\n/)
    .some((line) => !known.has(line.trimEnd()) && OMISSION.test(line));
}

export interface RequestBlock {
  readonly text: string;
  /** Id of the tool call that returned the text; empty when it has none. */
  readonly call: string;
  readonly replace: (value: string) => void;
}

/** Texts of all tool results in a provider request, with a setter for each. */
export function requestBlocks(provider: Provider, body: unknown): RequestBlock[] {
  const blocks: RequestBlock[] = [];
  const add = (owner: unknown, key: string, call: unknown): void => {
    if (typeof owner !== "object" || owner === null) {
      return;
    }
    const record = owner as Record<string, unknown>;
    const value = record[key];
    if (typeof value === "string") {
      blocks.push({
        text: value,
        call: typeof call === "string" ? call : "",
        replace: (next) => {
          record[key] = next;
        },
      });
    } else if (Array.isArray(value)) {
      for (const part of value) {
        add(part, "text", call);
      }
    }
  };
  const each = (
    value: unknown,
    visit: (entry: Record<string, unknown>) => void,
  ): void => {
    for (const entry of Array.isArray(value) ? (value as unknown[]) : []) {
      if (typeof entry === "object" && entry !== null) {
        visit(entry as Record<string, unknown>);
      }
    }
  };
  const root = body as Record<string, unknown>;
  if (provider === "openai") {
    each(root["input"], (item) => {
      if (/_output$/.test(typeof item["type"] === "string" ? item["type"] : "")) {
        add(item, "output", item["call_id"]);
      }
    });
  } else if (provider === "anthropic") {
    each(root["messages"], (message) => {
      each(message["content"], (block) => {
        if (block["type"] === "tool_result") {
          add(block, "content", block["tool_use_id"]);
        }
      });
    });
  } else {
    each(root["contents"], (content) => {
      each(content["parts"], (part) => {
        const response = part["functionResponse"] as Record<string, unknown> | undefined;
        add(response?.["response"], "output", response?.["id"]);
      });
    });
  }
  return blocks;
}

const FULL_REPEAT_WORDS = "identical to text returned by the earlier tool call";
const FULL_REPEAT = new RegExp(`${FULL_REPEAT_WORDS} \`([^\`]+)\``);

/** An optimized text with its pointers to earlier outputs of the request followed. */
interface Repeat {
  readonly text: string;
  /** Whether the named call really returned the same text. */
  readonly valid: boolean;
  /** Whether single lines were replaced, not the whole text. */
  readonly isMarked: boolean;
}

const HISTORY_KEY = {
  anthropic: "messages",
  openai: "input",
  gemini: "contents",
} as const;

export interface EvaluateOptions {
  readonly decoders?: Decoders;
  /** Estimates tokens; without it both token columns stay 0. */
  readonly countTokens?: (text: string) => number;
}

interface Verdict {
  readonly fidelity: FidelityClass;
  readonly failures: Omit<Failure, "item" | "family" | "subject">[];
}

export class Evaluator {
  readonly report: Report = {
    rows: [],
    untouched: {},
    byQuestion: {},
    failures: [],
    questionBank: {},
    invalidQuestions: {},
    ambiguousOutputs: 0,
  };
  readonly #options: EvaluateOptions;
  readonly #interviews = new Map<string, Interview>();
  readonly #tokens = new Map<string, number>();
  #first: Workspace | undefined;
  #second: Workspace | undefined;
  #used = 0;

  constructor(options: EvaluateOptions = {}) {
    this.#options = options;
  }

  async close(): Promise<void> {
    await this.#first?.close();
    await this.#second?.close();
    this.#first = this.#second = undefined;
    this.#used = 0;
  }

  /** Judges one item for every subject. */
  async evaluate(item: QualityItem, subjects: readonly Subject[]): Promise<void> {
    this.#interviews.clear();
    this.#tokens.clear();
    // A store writes its whole index per entry, so it is renewed now and then.
    if (this.#used >= 40) {
      await this.close();
    }
    this.#used += 1;
    const originals =
      item.kind === "text"
        ? [item.content]
        : requestBlocks(item.provider, JSON.parse(item.body)).map((block) => block.text);
    for (const original of originals) {
      this.#interview(original, item.family, item.kind === "text" ? item.facts : {});
    }
    this.#first ??= await openWorkspace();
    this.#second ??= await openWorkspace();
    for (const subject of subjects) {
      if (item.kind === "text") {
        await this.#text(item, subject, item.content, this.#first, this.#second);
      } else {
        await this.#request(item, subject, this.#first, this.#second);
      }
    }
  }

  async #text(
    item: QualityItem,
    subject: Subject,
    content: string,
    first: Workspace,
    second: Workspace,
  ): Promise<void> {
    const outcome = await subject.optimize(content, first.store);
    const again = await subject.optimize(content, second.store);
    if (outcome.status === "skipped") {
      this.#untouched(subject.name, outcome.reason);
      if (again.status !== "skipped") {
        this.#fail(item, subject, { check: "not-deterministic", count: 1 });
      }
      return;
    }
    const { delivered, strategy } = outcome;
    const verdict = await this.#judge(
      item,
      subject,
      content,
      delivered,
      strategy,
      first,
      again.status === "optimized" && again.delivered === delivered,
    );
    const resent = await subject.optimize(delivered, first.store);
    if (resent.status === "optimized" && resent.delivered !== delivered) {
      this.#fail(item, subject, { check: "not-idempotent", count: 1 });
      this.#row(subject.name, item.family, verdict.fidelity).failedOutputs += 1;
    }
  }

  async #request(
    item: Extract<QualityItem, { kind: "request" }>,
    subject: Subject,
    first: Workspace,
    second: Workspace,
  ): Promise<void> {
    if (subject.transform === undefined) {
      return;
    }
    const { provider, body } = item;
    const run = (text: string, workspace: Workspace): Promise<string> | undefined =>
      subject.transform?.(provider, text, workspace.store);
    const output = (await run(body, first)) ?? body;
    const repeated = (await run(body, second)) === output;
    const before = JSON.parse(body) as Record<string, unknown>;
    const after = JSON.parse(output) as Record<string, unknown>;
    const originals = requestBlocks(provider, before);
    const results = requestBlocks(provider, after);
    const texts = results.map((block) => block.text);
    // Outside the tool-result texts, not one token of the request may change.
    results.forEach((block, index) => {
      block.replace(originals[index]?.text ?? "");
    });
    const tree = parseJsonTree(body);
    const rebuilt = parseJsonTree(JSON.stringify(after));
    if (
      texts.length !== originals.length ||
      tree === undefined ||
      rebuilt === undefined ||
      canonical(tree) !== canonical(rebuilt)
    ) {
      this.#fail(item, subject, { check: "request-structure", count: 1 });
      return;
    }
    for (const [index, original] of originals.entries()) {
      const text = texts[index] ?? "";
      if (text === original.text) {
        this.#untouched(subject.name, "request-block-unchanged");
      } else {
        await this.#judge(
          item,
          subject,
          original.text,
          text,
          subject.name,
          first,
          repeated,
          this.#earlier(text, original.text, originals.slice(0, index), texts),
        );
      }
    }
    if ((await run(output, first)) !== output) {
      this.#fail(item, subject, { check: "not-idempotent", count: 1 });
    }
    await this.#history(item, subject, before, texts, first);
  }

  /** What a text that points to earlier tool calls stands for, if it does so. */
  #earlier(
    delivered: string,
    original: string,
    before: readonly RequestBlock[],
    texts: readonly string[],
  ): Repeat | undefined {
    const outputsOf = (call: string): string[] =>
      before.flatMap((block, index) => (block.call === call ? [texts[index] ?? ""] : []));
    const body = stripNotice(delivered);
    if (hasRepeatMarkers(body)) {
      return { text: followRepeats(body, outputsOf), valid: true, isMarked: true };
    }
    const call = FULL_REPEAT.exec(delivered)?.[1];
    if (call === undefined || original.includes(FULL_REPEAT_WORDS)) {
      return undefined;
    }
    const at = before.findIndex((b) => b.call === call && b.text === original);
    return { text: texts[at] ?? "", valid: at !== -1, isMarked: false };
  }

  /** Earlier turns must keep their bytes as a session grows, or prompt caches break. */
  async #history(
    item: Extract<QualityItem, { kind: "request" }>,
    subject: Subject,
    body: Record<string, unknown>,
    texts: readonly string[],
    workspace: Workspace,
  ): Promise<void> {
    const key = HISTORY_KEY[item.provider];
    const turns = body[key] as unknown[];
    let unstable = 0;
    for (let length = 3; length < turns.length; length += 2) {
      const prefix = JSON.stringify({ ...body, [key]: turns.slice(0, length) });
      const output = await subject.transform?.(item.provider, prefix, workspace.store);
      const blocks = requestBlocks(item.provider, JSON.parse(output ?? prefix));
      unstable += blocks.filter((block, index) => block.text !== texts[index]).length;
    }
    if (unstable > 0) {
      this.#fail(item, subject, { check: "unstable-history", count: unstable });
    }
  }

  async #judge(
    item: QualityItem,
    subject: Subject,
    original: string,
    delivered: string,
    strategy: string,
    workspace: Workspace,
    deterministic: boolean,
    repeat?: Repeat,
  ): Promise<Verdict> {
    const decoders = this.#options.decoders ?? {};
    const facts = item.kind === "text" ? item.facts : {};
    const { shape, questions } = this.#interview(original, item.family, facts);
    const references = [...new Set(delivered.match(REFERENCE) ?? [])].filter(
      (reference) => !original.includes(reference),
    );
    const noticed = delivered.includes(SKIMROOM_NOTICE_MARKER) || references.length > 0;
    const fidelity: FidelityClass = /aggressive|lossy|summary/.test(strategy)
      ? "aggressive"
      : noticed
        ? "reversible"
        : "lossless";
    const failures = new Map<string, Omit<Failure, "item" | "family" | "subject">>();
    const note = (check: Check, question?: string): void => {
      const id = `${check}\0${question ?? ""}`;
      failures.set(id, {
        check,
        ...(question === undefined ? {} : { question }),
        count: (failures.get(id)?.count ?? 0) + 1,
      });
    };

    let exact = 0;
    for (const reference of references) {
      const whole = await workspace.retrieve(reference);
      // Small odd pages cut through multi-byte characters and escape sequences.
      const paged =
        original.length < 40_000 ? await workspace.retrieve(reference, 2_047) : whole;
      if (whole === original && paged === original) {
        exact += 1;
      } else {
        note("reference-not-exact");
      }
    }
    if (noticed && references.length === 0) {
      note("reference-not-exact");
    }
    const recoverable =
      references.length > 0 &&
      exact === references.length &&
      statesOmission(delivered, original, new Set(readLines(original, false).lines));

    const text = stripNotice(delivered);
    const view = buildView(text, shape, decoders);
    if (shape.tree !== undefined && parseJsonTree(text) === view.tree) {
      const decoded = decoders.decodeJsonTable?.(text);
      const other = decoded === undefined ? undefined : parseJsonTree(decoded);
      if (
        other !== undefined &&
        view.tree !== undefined &&
        canonical(other) !== canonical(view.tree)
      ) {
        this.report.ambiguousOutputs += 1;
      }
    }

    const copy =
      repeat === undefined
        ? undefined
        : buildView(stripNotice(repeat.text), shape, decoders);
    if (
      repeat !== undefined &&
      copy !== undefined &&
      (!repeat.valid ||
        (repeat.isMarked && copy.lines.join("\n") !== shape.originalLines.join("\n")))
    ) {
      note("repeat-not-readable");
    }
    const row = this.#row(subject.name, item.family, fidelity);
    for (const { kind, mustStay, ask } of questions) {
      const answer = ask(view);
      const result =
        answer === "match"
          ? "direct"
          : answer === "absent" && copy !== undefined && ask(copy) === "match"
            ? "earlierOutput"
            : answer === "absent" && recoverable
              ? "afterRetrieval"
              : "wrongOrSilent";
      row.questions += 1;
      row[result] += 1;
      const totals = (this.report.byQuestion[kind] ??= {});
      totals[result] = (totals[result] ?? 0) + 1;
      if (result === "wrongOrSilent") {
        note("question-wrong-or-silent", kind);
      } else if (result !== "direct" && fidelity === "lossless") {
        note("lossless-not-direct", kind);
      }
      if (mustStay === true) {
        row.diagnostics += 1;
        if (result !== "direct" && result !== "earlierOutput") {
          row.diagnosticsMissing += 1;
          note("diagnostic-not-in-text", kind);
        }
      }
    }
    if (!deterministic) {
      note("not-deterministic");
    }
    const originalBytes = Buffer.byteLength(original);
    const deliveredBytes = Buffer.byteLength(delivered);
    if (deliveredBytes >= originalBytes) {
      note("larger-than-original");
    }
    row.outputs += 1;
    row.references += references.length;
    row.referencesExact += exact;
    row.originalBytes += originalBytes;
    row.deliveredBytes += deliveredBytes;
    row.estimatedTokensBefore += this.#count(original);
    row.estimatedTokensAfter += this.#count(delivered);
    row.failedOutputs += failures.size > 0 ? 1 : 0;
    const verdict = { fidelity, failures: [...failures.values()] };
    for (const failure of verdict.failures) {
      this.#fail(item, subject, failure);
    }
    return verdict;
  }

  /** Builds the questions and drops any that the original does not answer. */
  #interview(original: string, family: string, facts: StatedFacts): Interview {
    const cached = this.#interviews.get(original);
    if (cached !== undefined) {
      return cached;
    }
    const all = interview(original, family, facts);
    const view = buildView(original, all.shape, {});
    const questions = all.questions.filter((question) => {
      const valid = question.ask(view) === "match";
      if (!valid) {
        const counts = this.report.invalidQuestions;
        counts[question.kind] = (counts[question.kind] ?? 0) + 1;
      }
      return valid;
    });
    const bank = this.report.questionBank;
    bank[family] = (bank[family] ?? 0) + questions.length;
    const result = { shape: all.shape, questions };
    this.#interviews.set(original, result);
    return result;
  }

  #count(text: string): number {
    const { countTokens } = this.#options;
    if (countTokens === undefined) {
      return 0;
    }
    let tokens = this.#tokens.get(text);
    if (tokens === undefined) {
      tokens = countTokens(text);
      this.#tokens.set(text, tokens);
    }
    return tokens;
  }

  #row(subject: string, family: string, fidelity: FidelityClass): Row {
    let row = this.report.rows.find(
      (r) => r.subject === subject && r.family === family && r.fidelity === fidelity,
    );
    if (row === undefined) {
      row = {
        subject,
        family,
        fidelity,
        outputs: 0,
        questions: 0,
        direct: 0,
        earlierOutput: 0,
        afterRetrieval: 0,
        wrongOrSilent: 0,
        diagnostics: 0,
        diagnosticsMissing: 0,
        references: 0,
        referencesExact: 0,
        failedOutputs: 0,
        originalBytes: 0,
        deliveredBytes: 0,
        estimatedTokensBefore: 0,
        estimatedTokensAfter: 0,
      };
      this.report.rows.push(row);
    }
    return row;
  }

  #untouched(subject: string, reason: string): void {
    const reasons = (this.report.untouched[subject] ??= {});
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  }

  #fail(
    item: QualityItem,
    subject: Subject,
    failure: Omit<Failure, "item" | "family" | "subject">,
  ): void {
    this.report.failures.push({
      item: item.id,
      family: item.family,
      subject: subject.name,
      ...failure,
    });
  }
}
