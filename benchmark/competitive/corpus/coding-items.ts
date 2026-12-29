/* eslint-disable @typescript-eslint/restrict-template-expressions -- text generator */
/** Source files, diffs, stack traces, compiler output, and review text. */
import { timestamp, type Random } from "./random.js";
import { sourcePath } from "./search-items.js";
import { person } from "./json-items.js";
import {
  ADJECTIVES,
  ENTITIES,
  MODULES,
  SENTENCES,
  VERBS,
  capitalize,
} from "./vocabulary.js";

type Snippet = (random: Random, entity: string, verb: string) => string;

const TS_SNIPPETS: readonly Snippet[] = [
  (r, e, v) => `/**
 * ${capitalize(v)}s one ${e} and records the outcome.
 *
 * ${r.pick(SENTENCES)}
 */
export async function ${v}${capitalize(e)}(
  id: string,
  options: ${capitalize(e)}Options = {},
): Promise<${capitalize(e)}Result> {
  const existing = await repository.find${capitalize(e)}(id);
  if (existing === undefined) {
    throw new NotFoundError(\`${e} \${id} does not exist\`);
  }
  if (existing.status === "${r.pick(ADJECTIVES)}" && options.force !== true) {
    logger.warn({ id, status: existing.status }, "${v} skipped");
    return { status: "skipped", ${e}: existing };
  }
  const updated = { ...existing, revision: existing.revision + 1 };
  await repository.save${capitalize(e)}(updated);
  return { status: "ok", ${e}: updated };
}`,
  (r, e) => `export interface ${capitalize(e)}Options {
  /** Continue even when the ${e} is ${r.pick(ADJECTIVES)}. */
  readonly force?: boolean;
  readonly timeoutMs?: number;
  readonly ${r.pick(ADJECTIVES)}After?: Date;
  readonly tags?: readonly string[];
}`,
  (
    r,
    e,
    v,
  ) => `function ${v}${capitalize(e)}Lines(lines: readonly ${capitalize(e)}Line[]): number {
  let total = 0;
  for (const line of lines) {
    // Credits are stored as negative quantities, see the ${r.pick(MODULES)} notes.
    if (line.quantity === 0) continue;
    const gross = line.quantity * line.unitPrice;
    total += line.discount === undefined ? gross : gross * (1 - line.discount);
  }
  return Math.round(total * ${r.pick([100, 1000])}) / ${r.pick([100, 1000])};
}`,
  (r, e, v) => `const ${e}Queue = new Map<string, Promise<void>>();

export function enqueue${capitalize(e)}(key: string, task: () => Promise<void>): Promise<void> {
  const previous = ${e}Queue.get(key) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(task)
    .finally(() => {
      if (${e}Queue.get(key) === next) {
        ${e}Queue.delete(key);
      }
    });
  ${e}Queue.set(key, next);
  metrics.gauge("${v}.queue.${r.pick(ADJECTIVES)}", ${e}Queue.size);
  return next;
}`,
  (r, e) => `export function parse${capitalize(e)}(raw: unknown): ${capitalize(e)} {
  if (typeof raw !== "object" || raw === null) {
    throw new TypeError("${e} must be an object");
  }
  const record = raw as Record<string, unknown>;
  const id = record["id"];
  const amount = Number(record["${r.pick(["amount", "weight", "volume"])}"]);
  if (typeof id !== "string" || id.length < ${r.int(4, 12)}) {
    throw new TypeError("${e}.id is missing or too short");
  }
  if (!Number.isFinite(amount) || amount > ${r.int(1, 90)}_000) {
    throw new RangeError(\`${e} \${id}: amount out of range\`);
  }
  return { id, amount, status: "${r.pick(ADJECTIVES)}", createdAt: new Date() };
}`,
  (
    r,
    e,
    v,
  ) => `router.${r.pick(["get", "post", "patch", "delete"])}("/v2/${e}s/:id/${v}", requireRole("${r.pick(["dispatcher", "accountant", "admin"])}"), async (request, reply) => {
  const { id } = request.params;
  const started = performance.now();
  try {
    const result = await ${v}${capitalize(e)}(id, { force: request.query.force === "1" });
    reply.code(${r.pick([200, 201, 202])}).send(result);
  } catch (error) {
    if (error instanceof NotFoundError) {
      reply.code(404).send({ error: "${e}_not_found", id });
      return;
    }
    throw error;
  } finally {
    metrics.timing("${e}.${v}", performance.now() - started);
  }
});`,
  (r, e) => `export class ${capitalize(e)}Cache {
  readonly #entries = new Map<string, { value: ${capitalize(e)}; expires: number }>();

  constructor(private readonly ttlMs = ${r.int(5, 90)}_000) {}

  get(id: string, now = Date.now()): ${capitalize(e)} | undefined {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    if (entry.expires <= now) {
      this.#entries.delete(id);
      return undefined;
    }
    return entry.value;
  }

  set(value: ${capitalize(e)}, now = Date.now()): void {
    if (this.#entries.size >= ${r.int(2, 40)}00) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) this.#entries.delete(oldest);
    }
    this.#entries.set(value.id, { value, expires: now + this.ttlMs });
  }
}`,
];

const PY_SNIPPETS: readonly Snippet[] = [
  (
    r,
    e,
    v,
  ) => `def ${v}_${e}(session: Session, ${e}_id: int, *, dry_run: bool = False) -> ${capitalize(e)}:
    """${capitalize(v)} a single ${e}.

    ${r.pick(SENTENCES)}
    """
    ${e} = session.get(${capitalize(e)}, ${e}_id)
    if ${e} is None:
        raise LookupError(f"${e} {${e}_id} not found")
    if ${e}.status == "${r.pick(ADJECTIVES)}":
        log.info("${v}.skip", ${e}_id=${e}_id, status=${e}.status)
        return ${e}
    ${e}.revision += 1
    ${e}.updated_at = utcnow()
    if not dry_run:
        session.commit()
    return ${e}`,
  (r, e) => `@dataclass(frozen=True, slots=True)
class ${capitalize(e)}Row:
    id: int
    ${r.pick(ADJECTIVES)}: bool
    amount: Decimal
    currency: str = "EUR"
    tags: tuple[str, ...] = ()

    @property
    def label(self) -> str:
        return f"{self.id:06d}/{self.currency}"`,
  (
    r,
    e,
    v,
  ) => `def _${v}_batches(rows: Iterable[${capitalize(e)}Row], size: int = ${r.int(2, 20)}0) -> Iterator[list[${capitalize(e)}Row]]:
    batch: list[${capitalize(e)}Row] = []
    for row in rows:
        if row.amount == 0:
            continue
        batch.append(row)
        if len(batch) >= size:
            yield batch
            batch = []
    if batch:
        yield batch`,
  (r, e, v) => `@router.${r.pick(["get", "post", "put"])}("/${e}s/{${e}_id}/${v}")
async def ${v}_${e}_view(${e}_id: int, user: User = Depends(current_user)) -> JSONResponse:
    if not user.can("${e}:${v}"):
        raise HTTPException(status_code=403, detail="${r.pick(ADJECTIVES)} ${e}")
    with Session(engine) as session:
        try:
            result = ${v}_${e}(session, ${e}_id)
        except LookupError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
    return JSONResponse({"id": result.id, "revision": result.revision})`,
  (r, e) => `def load_${e}s(path: Path) -> dict[int, ${capitalize(e)}Row]:
    found: dict[int, ${capitalize(e)}Row] = {}
    with path.open(encoding="utf-8", newline="") as handle:
        for number, record in enumerate(csv.DictReader(handle), start=2):
            try:
                row = ${capitalize(e)}Row(int(record["id"]), record["${r.pick(ADJECTIVES)}"] == "1", Decimal(record["amount"]))
            except (KeyError, ValueError, InvalidOperation) as exc:
                raise ValueError(f"{path}:{number}: bad ${e} row") from exc
            found[row.id] = row
    return found`,
];

const GO_SNIPPETS: readonly Snippet[] = [
  (r, e, v) => `// ${capitalize(v)}${capitalize(e)} ${v}s the ${e} with the given id.
// ${r.pick(SENTENCES)}
func (s *Service) ${capitalize(v)}${capitalize(e)}(ctx context.Context, id string) (*${capitalize(e)}, error) {
\t${e}, err := s.store.${capitalize(e)}(ctx, id)
\tif errors.Is(err, ErrNotFound) {
\t\treturn nil, fmt.Errorf("${v} ${e} %q: %w", id, err)
\t}
\tif err != nil {
\t\treturn nil, err
\t}
\tif ${e}.Status == Status${capitalize(r.pick(ADJECTIVES))} {
\t\ts.log.Warn("${v} skipped", "id", id)
\t\treturn ${e}, nil
\t}
\t${e}.Revision++
\treturn ${e}, s.store.Save(ctx, ${e})
}`,
  (r, e) => `type ${capitalize(e)} struct {
\tID        string    \`json:"id"\`
\tStatus    Status    \`json:"status"\`
\tRevision  int       \`json:"revision"\`
\t${capitalize(r.pick(ADJECTIVES))} bool \`json:"${r.pick(ADJECTIVES)},omitempty"\`
\tCreatedAt time.Time \`json:"created_at"\`
}`,
  (
    r,
    e,
    v,
  ) => `func ${v}${capitalize(e)}Workers(ctx context.Context, in <-chan ${capitalize(e)}, n int) error {
\tg, ctx := errgroup.WithContext(ctx)
\tfor i := 0; i < n; i++ {
\t\tg.Go(func() error {
\t\t\tfor {
\t\t\t\tselect {
\t\t\t\tcase <-ctx.Done():
\t\t\t\t\treturn ctx.Err()
\t\t\t\tcase item, ok := <-in:
\t\t\t\t\tif !ok {
\t\t\t\t\t\treturn nil
\t\t\t\t\t}
\t\t\t\t\tif err := process(ctx, item, ${r.int(2, 30)}*time.Second); err != nil {
\t\t\t\t\t\treturn err
\t\t\t\t\t}
\t\t\t\t}
\t\t\t}
\t\t})
\t}
\treturn g.Wait()
}`,
  (
    r,
    e,
    v,
  ) => `func (h *Handler) ${v}${capitalize(e)}(w http.ResponseWriter, r *http.Request) {
\tvar body ${v}${capitalize(e)}Request
\tif err := json.NewDecoder(http.MaxBytesReader(w, r.Body, ${r.int(1, 8)}<<20)).Decode(&body); err != nil {
\t\thttp.Error(w, "malformed ${e}", http.StatusBadRequest)
\t\treturn
\t}
\tresult, err := h.svc.${capitalize(v)}${capitalize(e)}(r.Context(), body.ID)
\tif err != nil {
\t\th.fail(w, r, err)
\t\treturn
\t}
\twriteJSON(w, http.StatusOK, result)
}`,
];

const HEADERS = {
  ts: (r: Random): string =>
    `import { performance } from "node:perf_hooks";\n\nimport { NotFoundError } from "../${r.pick(MODULES)}/errors.js";\nimport { logger, metrics } from "../observability.js";\nimport { repository } from "./repository.js";`,
  py: (r: Random): string =>
    `"""${capitalize(r.pick(MODULES))} helpers for the ledger service."""\nfrom __future__ import annotations\n\nimport csv\nfrom dataclasses import dataclass\nfrom decimal import Decimal, InvalidOperation\nfrom pathlib import Path\n\nfrom ledger.db import Session, engine, utcnow`,
  go: (r: Random): string =>
    `package ${r.pick(MODULES)}\n\nimport (\n\t"context"\n\t"encoding/json"\n\t"errors"\n\t"fmt"\n\t"net/http"\n\t"time"\n\n\t"golang.org/x/sync/errgroup"\n)`,
} as const;

const SNIPPETS = { ts: TS_SNIPPETS, py: PY_SNIPPETS, go: GO_SNIPPETS } as const;
export type Language = keyof typeof SNIPPETS;

export function sourceFile(random: Random, language: Language, blocks: number): string {
  const entities = random.sample(ENTITIES, Math.min(blocks, ENTITIES.length));
  const parts = [HEADERS[language](random)];
  for (let index = 0; index < blocks; index += 1) {
    const entity = entities[index % entities.length] ?? "quote";
    parts.push(random.pick(SNIPPETS[language])(random, entity, random.pick(VERBS)));
  }
  return `${parts.join(language === "py" ? "\n\n\n" : "\n\n")}\n`;
}

/** The numbered form file-reading tools return: right-aligned number, tab, text. */
export function numbered(
  source: string,
  from = 1,
  count = Number.MAX_SAFE_INTEGER,
): string {
  return source
    .replace(/\n$/, "")
    .split("\n")
    .slice(from - 1, from - 1 + count)
    .map((line, index) => `${String(from + index).padStart(6)}\t${line}`)
    .join("\n");
}

/** A plausible edit that always differs from the line it replaces. */
function changeLine(line: string): string {
  const edited = line.replace(/\b(const|return|if|await|self|err)\b/, "$1 /* checked */");
  return edited === line ? `${line} // checked` : edited;
}

export function gitDiff(
  random: Random,
  files: number,
  language: Language = "ts",
): string {
  const out: string[] = [];
  for (let file = 0; file < files; file += 1) {
    const path = sourcePath(random, language);
    const lines = sourceFile(random, language, 5).split("\n");
    out.push(
      `diff --git a/${path} b/${path}`,
      `index ${random.hex(7)}..${random.hex(7)} 100644`,
      `--- a/${path}`,
      `+++ b/${path}`,
    );
    let cursor = random.int(0, 8);
    let shift = 0;
    for (let hunk = random.int(1, 4); hunk > 0 && cursor + 12 < lines.length; hunk -= 1) {
      const body: string[] = [];
      const start = cursor;
      let removed = 0;
      let added = 0;
      const size = Math.min(random.int(9, 26), lines.length - cursor);
      for (let index = 0; index < size; index += 1) {
        const line = lines[cursor + index] ?? "";
        const edge = index < 3 || index >= size - 3;
        if (!edge && random.chance(0.22)) {
          body.push(`-${line}`);
          removed += 1;
          if (random.chance(0.75)) {
            body.push(`+${changeLine(line)}`);
            added += 1;
          }
        } else if (!edge && random.chance(0.12)) {
          body.push(
            `+${/^\s*/.exec(line)?.[0] ?? ""}audit("${random.pick(MODULES)}.${random.pick(VERBS)}", ${random.int(1, 99)});`,
            ` ${line}`,
          );
          added += 1;
        } else {
          body.push(` ${line}`);
        }
      }
      out.push(
        `@@ -${start + 1},${size} +${start + 1 + shift},${size - removed + added} @@`,
        ...body,
      );
      shift += added - removed;
      cursor += size + random.int(4, 20);
    }
  }
  return out.join("\n");
}

export function gitLogStat(random: Random, commits: number): string {
  return Array.from({ length: commits }, (_, index) => {
    const author = person(random);
    const changed = random.int(1, 6);
    return [
      `commit ${random.hex(40)}`,
      `Author: ${author.name} <${author.email}>`,
      `Date:   ${timestamp(-index * 7300000)
        .replace("T", " ")
        .slice(0, 19)} +0100`,
      "",
      `    ${random.pick(["fix", "feat", "refactor", "test", "chore"])}(${random.pick(MODULES)}): ${random.pick(VERBS)} ${random.pick(ADJECTIVES)} ${random.pick(ENTITIES)}s`,
      "",
      ...Array.from({ length: changed }, () => {
        const size = random.int(1, 90);
        return ` ${sourcePath(random).padEnd(48)} | ${String(size).padStart(3)} ${"+".repeat(Math.ceil(size / 4))}${"-".repeat(random.int(0, 8))}`;
      }),
      ` ${changed} files changed, ${random.int(4, 200)} insertions(+), ${random.int(1, 80)} deletions(-)`,
    ].join("\n");
  }).join("\n\n");
}

export function nodeTrace(random: Random, causes: number): string {
  const lines: string[] = [];
  for (let cause = 0; cause <= causes; cause += 1) {
    const entity = random.pick(ENTITIES);
    lines.push(
      `${cause === 0 ? "" : "  [cause]: "}${random.pick(["TypeError", "Error", "RangeError", "DatabaseError"])}: ${random.pick([`Cannot read properties of undefined (reading '${random.pick(ENTITIES)}')`, `${entity} ${random.int(100, 9999)} is ${random.pick(ADJECTIVES)}`, "connect ECONNREFUSED 127.0.0.1:5432"])}`,
    );
    for (let frame = random.int(6, 13); frame > 0; frame -= 1) {
      lines.push(
        random.chance(0.35)
          ? `    at ${random.pick(["process.processTicksAndRejections (node:internal/process/task_queues:105:5)", "Module._compile (node:internal/modules/cjs/loader:1554:14)", "async Promise.all (index 0)", "node:internal/main/run_main_module:36:49"])}`
          : `    at ${random.chance(0.5) ? "async " : ""}${capitalize(random.pick(ENTITIES))}Service.${random.pick(VERBS)} (/srv/harbor/${sourcePath(random, "js")}:${random.int(4, 600)}:${random.int(3, 50)})`,
      );
    }
  }
  return lines.join("\n");
}

export function pythonTrace(random: Random, frames: number): string {
  const lines = ["Traceback (most recent call last):"];
  for (let frame = 0; frame < frames; frame += 1) {
    const library = random.chance(0.4);
    const entity = random.pick(ENTITIES);
    lines.push(
      `  File "${library ? `/srv/venv/lib/python3.12/site-packages/${random.pick(["sqlalchemy/engine/base.py", "starlette/routing.py", "anyio/_backends/_asyncio.py"])}` : `/srv/harbor/ledger/${random.pick(MODULES)}/${entity}.py`}", line ${random.int(10, 2100)}, in ${library ? random.pick(["__call__", "_execute_context", "run"]) : `${random.pick(VERBS)}_${entity}`}`,
      `    ${library ? "return await dependant.call(**values)" : `result = ${random.pick(VERBS)}_${entity}(session, ${entity}_id)`}`,
    );
    if (random.chance(0.4)) lines.push(`             ${"^".repeat(random.int(8, 34))}`);
  }
  lines.push(
    `sqlalchemy.exc.IntegrityError: (psycopg.errors.UniqueViolation) duplicate key value violates unique constraint "uq_${random.pick(ENTITIES)}_reference"`,
    `DETAIL:  Key (reference)=(HB-2026-${random.int(10000, 99999)}) already exists.`,
  );
  return lines.join("\n");
}

export function rustc(random: Random, count: number): string {
  const blocks = Array.from({ length: count }, () => {
    const entity = random.pick(ENTITIES);
    const line = random.int(12, 480);
    const gutter = " ".repeat(String(line).length);
    const warning = random.chance(0.4);
    return [
      warning
        ? `warning: unused import: \`crate::${random.pick(MODULES)}::${capitalize(entity)}\``
        : `error[E0${random.pick([308, 382, 499, 502, 277])}]: ${random.pick(["mismatched types", `borrow of moved value: \`${entity}\``, `cannot borrow \`${entity}\` as mutable more than once at a time`])}`,
      `${gutter}--> src/${random.pick(MODULES)}/${entity}.rs:${line}:${random.int(5, 40)}`,
      `${gutter} |`,
      `${line} |     let ${random.pick(ADJECTIVES)} = ${entity}.${random.pick(VERBS)}(&mut state, ${random.int(1, 99)});`,
      `${gutter} |         ${"^".repeat(random.int(6, 24))} ${warning ? "" : `expected \`&${capitalize(entity)}\`, found \`${capitalize(random.pick(ENTITIES))}\``}`,
      `${gutter} |`,
      ...(random.chance(0.5)
        ? [`${gutter} = help: consider borrowing here: \`&${entity}\``]
        : []),
      "",
    ].join("\n");
  });
  return `${blocks.join("\n")}\nerror: could not compile \`harbor-core\` (lib) due to ${Math.ceil(count * 0.6)} previous errors; ${Math.floor(count * 0.4)} warnings emitted`;
}

export function review(random: Random, count: number): string {
  return [
    `## Review of ${count} findings`,
    "",
    ...Array.from({ length: count }, (_, index) => {
      const symbol = `${random.pick(VERBS)}${capitalize(random.pick(ENTITIES))}`;
      return [
        `### ${index + 1}. [${random.pick(["high", "medium", "low"])}] \`${symbol}\` ${random.pick(["ignores the abort signal", "can run twice for one request", "swallows the original error", "reads the cache before the permission check"])}`,
        `**Location:** \`${sourcePath(random)}:${random.int(5, 400)}\``,
        "",
        `When the ${random.pick(ENTITIES)} is ${random.pick(ADJECTIVES)}, \`${symbol}\` ${random.pick(["returns before the lock is released", "writes a revision that no reader expects", "keeps retrying without a limit"])}. ${random.pick(["A failing test is easy to write: start two calls with the same id.", "The caller cannot tell this apart from success.", "This was introduced together with the queue in the previous change."])}`,
        "",
        `**Suggestion:** ${random.pick(["move the check inside the transaction", "pass the signal down and check it after each await", "rethrow with the original error as the cause"])}.`,
        "",
      ].join("\n");
    }),
  ].join("\n");
}
