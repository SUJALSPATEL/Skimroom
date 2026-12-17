/**
 * Deterministic benchmark fixtures for evaluating optimization strategies.
 *
 * The fixtures are synthetic but shaped like real agent context: mixed record
 * distributions, varied HTTP statuses and severities, stack traces, counters,
 * multilingual payloads, CRLF line endings, compact and near-compact inputs,
 * and large tool outputs. They contain multiple repetition patterns rather
 * than only artificially repeated content, and every fixture states which
 * outcome a correct strategy must produce.
 */
import type { ContentType, SkipReasonCode } from "../src/types.js";

export interface BenchmarkFixture {
  readonly name: string;
  readonly contentType: ContentType;
  readonly description: string;
  readonly content: string;
  /**
   * `changed`: the strategy must optimize the content (and must preserve the
   * format's guarantee). `unchanged`: the strategy must leave the content
   * untouched, with no retention and no reported savings.
   */
  readonly expect: "changed" | "unchanged";
  /** Required skip reason for `unchanged` fixtures. Defaults to `no-optimization-benefit`. */
  readonly expectedSkipReason?: SkipReasonCode;
  /**
   * For log fixtures: original lines matching any of these patterns must
   * survive compaction verbatim (never be omitted). Each pattern must match at
   * least one original line.
   */
  readonly preservedPatterns?: readonly RegExp[];
}

const BASE_TIME_MS = Date.UTC(2026, 0, 15, 8, 0, 0);

/** Small deterministic PRNG (mulberry32) so fixtures never change between runs. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pick<T>(next: () => number, values: readonly T[]): T {
  const value = values[Math.floor(next() * values.length)];
  if (value === undefined) {
    throw new Error("Cannot pick from an empty list");
  }
  return value;
}

function timestamp(offsetMs: number): string {
  return new Date(BASE_TIME_MS + offsetMs).toISOString();
}

function hexPart(next: () => number): string {
  return Math.floor(next() * 0x1_0000_0000)
    .toString(16)
    .padStart(8, "0");
}

function hexId(next: () => number): string {
  return (hexPart(next) + hexPart(next)).slice(0, 16);
}

function uuid(next: () => number): string {
  const raw = (hexPart(next) + hexPart(next)).slice(0, 16);
  return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-4${raw.slice(13, 16)}-a${raw.slice(5, 8)}-${hexId(next).slice(0, 12)}`;
}

// --- JSON fixtures ----------------------------------------------------------

function rateLimitWindowRecord(index: number): Record<string, unknown> {
  return {
    window: `2026-01-15T${String(6 + (index % 12)).padStart(2, "0")}:00:00Z`,
    endpoint: index % 3 === 0 ? "/v1/search" : "/v1/export",
    requests: 420 + ((index * 37) % 260),
    throttled: index % 4,
    p95_ms: Math.round((48.2 + (index % 23) * 3.11) * 100) / 100,
    window_sec: 60,
  };
}

function prettyJsonNested(): string {
  const payload = {
    api_version: "2026-01-15",
    tenant: { id: "acme-eu-01", region: "eu-west-1", plan: "enterprise", seats: 240 },
    pagination: { page: 1, page_size: 25, total: 57, has_more: true },
    rate_limits: Array.from({ length: 12 }, (_, index) => rateLimitWindowRecord(index)),
    filters: {
      statuses: ["queued", "running", "succeeded"],
      created_after: "2026-01-01T00:00:00Z",
      owner: { team: "platform", include_shared: true },
    },
    diagnostics: {
      request_id: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      cache: { hit: false, age_seconds: 0 },
      feature_flags: { "export-v2": true, "async-pagination": false },
    },
  };
  return JSON.stringify(payload, null, 2);
}

function prettyJsonLargeArray(): string {
  const records = Array.from({ length: 240 }, (_, index) => ({
    id: `usr_${String(index).padStart(4, "0")}`,
    display_name: `user-${String(index)}`,
    email: `user-${String(index)}@example.com`,
    role: index % 3 === 0 ? "admin" : index % 3 === 1 ? "editor" : "viewer",
    active: index % 5 !== 0,
    last_seen: timestamp(index * 7 * 60_000),
  }));
  return JSON.stringify({ count: records.length, users: records }, null, 2);
}

const TEAM_NAMES = [
  "Platform",
  "Payments",
  "Search",
  "Identity",
  "Growth",
  "Infra",
  "Data",
  "Mobile",
] as const;

function prettyJsonRepeatedRecords(): string {
  const next = mulberry32(0x5eed_0001);
  const records = Array.from({ length: 60 }, (_, index) => {
    const team = pick(next, TEAM_NAMES);
    const score = Math.round(next() * 10000) / 100;
    return {
      id: `inc_${String(index + 1).padStart(4, "0")}`,
      team,
      title: `${team} deployment ${String(index + 1)} completed with warnings`,
      status: index % 9 === 0 ? "warnings" : "completed",
      duration_seconds: 30 + Math.floor(next() * 600),
      retries: index % 14 === 0 ? 2 : index % 5 === 0 ? 1 : 0,
      score,
      tags:
        index % 4 === 0
          ? [team.toLowerCase(), "deploy"]
          : [team.toLowerCase(), "deploy", `zone-${String(index % 3)}`],
    };
  });
  return JSON.stringify({ incidents: records }, null, 2);
}

function prettyJsonUnicode(): string {
  const payload = {
    greetings: ["こんにちは", "안녕하세요", "مرحبا", "Привет", "Hola", "Olá", "Γεια σου"],
    notes: [
      "Naïve café résumé — please review before deployment.",
      "Проверить журнал событий перед релизом.",
      "审查部署日志后再发布版本。",
      "مراجعة سجل الأحداث قبل النشر.",
    ],
    emoji_counts: { "🚀": 3, "🔥": 12, "✅": 8, "👩‍👩‍👧‍👦": 1 },
  };
  return JSON.stringify(payload, null, 2);
}

function jsonRepeatedKeys(): string {
  const body = Array.from({ length: 150 }, (_, index) => ({
    order_id: index + 1,
    status: "fulfilled",
    currency: "EUR",
    amount: 10 + index,
  }));
  return JSON.stringify(body, null, 2);
}

function jsonCompact(): string {
  const payload = {
    status: "ok",
    request_id: "f47ac10b-58cc-4372-a567-0e02b2c3d479",
    items: Array.from({ length: 12 }, (_, index) => ({
      sku: `SKU-${String(index + 1).padStart(3, "0")}`,
      qty: index + 1,
      price: Math.round((5.5 + index * 1.25) * 100) / 100,
    })),
  };
  return JSON.stringify(payload);
}

function jsonUnicodeEscaped(): string {
  // Escaped non-ASCII sequences read as noise in the raw input; after parse and
  // re-serialization the characters themselves are shorter than `\uXXXX`.
  const raw = JSON.stringify({
    messages: ["café", "naïve résumé", "日本語", "한국어", "Привет", "مرحبا", "emoji 🚀"],
    count: 7,
  });
  return raw.replace(
    /[\u0080-\uffff]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function jsonNoBenefit(): string {
  return JSON.stringify({
    status: "ok",
    latency_ms: 12,
    path: "/v1/health",
    checks: { database: true, cache: true },
  });
}

function jsonTinyArray(): string {
  return JSON.stringify([1, 2, 3], null, 2);
}

function jsonEscapes(): string {
  return JSON.stringify(
    {
      sql: "SELECT * FROM users WHERE name = \"Alice\" AND note = 'x'",
      path: "C:\\Users\\example\\file.txt",
      multiline: "line one\nline two\tindented",
      symbols: "<>&'\"",
    },
    null,
    2,
  );
}

function jsonNestedDeep(): string {
  const payload = {
    level1: {
      level2: {
        level3: {
          level4: {
            level5: {
              records: Array.from({ length: 30 }, (_, index) => ({
                key: `k${String(index)}`,
                value: index % 2 === 0 ? index * 2 : `value-${String(index)}`,
              })),
            },
          },
        },
      },
    },
  };
  return JSON.stringify(payload, null, 2);
}

// --- Log fixtures -----------------------------------------------------------

const SERVICES = [
  "gateway",
  "checkout",
  "inventory",
  "billing",
  "notifications",
  "search",
] as const;
const ROUTES = [
  "/api/v1/orders",
  "/api/v1/cart",
  "/api/v1/items",
  "/api/v1/users/me",
  "/api/v1/search",
] as const;
const STATUSES = [
  200, 200, 200, 201, 204, 301, 400, 401, 403, 404, 409, 422, 429, 500, 502, 503,
] as const;
const LEVELS = ["INFO", "INFO", "INFO", "INFO", "DEBUG", "WARN", "ERROR"] as const;

const REASONS: Record<number, string> = {
  200: "OK",
  201: "Created",
  204: "No Content",
  301: "Moved Permanently",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  422: "Unprocessable Entity",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
};

function httpStatus(status: number): string {
  return `HTTP/1.1 ${String(status)} ${REASONS[status] ?? "Unknown"}`;
}

/** Mixed, non-repetitive HTTP access and application log. */
function lowRepetitionLog(): string {
  const next = mulberry32(0x10a0_0001);
  const lines: string[] = [];
  for (let i = 0; i < 450; i += 1) {
    // Deterministic service and route cycles guarantee that no three adjacent
    // lines can be equivalent even after volatile-field normalization.
    const service = SERVICES[i % SERVICES.length] ?? "gateway";
    const route = ROUTES[(i * 2) % ROUTES.length] ?? "/api/v1/orders";
    const status = pick(next, STATUSES);
    const level = status >= 500 ? "ERROR" : status >= 400 ? "WARN" : pick(next, LEVELS);
    const ttfb = Math.round((5 + next() * 380) * 10) / 10;
    const bytes = 120 + Math.floor(next() * 48_000);
    const requestId = hexId(next);
    lines.push(
      `${timestamp(i * 1_000 + Math.floor(next() * 900))} ${level} ${service} request_id=${requestId} method=GET path=${route} status=${String(status)} bytes=${String(bytes)} duration_ms=${String(ttfb)}`,
    );
    if (status === 500) {
      lines.push(
        `${timestamp(i * 1_000 + 250)} ERROR ${service} unhandled exception while rendering ${route}: TypeError: Cannot read properties of undefined (reading id)`,
      );
      lines.push(`    at renderOrder (/srv/${service}/src/orders/render.js:142:17)`);
      lines.push(
        `    at Layer.handle (/srv/${service}/node_modules/express/lib/router/layer.js:95:5)`,
      );
      lines.push(
        `    at next (/srv/${service}/node_modules/express/lib/router/route.js:137:13)`,
      );
      lines.push(
        `    at Route.dispatch (/srv/${service}/node_modules/express/lib/router/route.js:112:3)`,
      );
    }
  }
  return lines.join("\n");
}

/** Dominant repeated polling line plus a realistic event tail. */
function highlyRepetitiveLog(): string {
  const lines: string[] = [];
  for (let i = 0; i < 3_000; i += 1) {
    const requestId = hexId(mulberry32(0x10a0_0002 + i));
    lines.push(
      `${timestamp(i * 500)} INFO worker-3 request_id=${requestId} polled queue depth=0 inflight=0 took=${String(3 + (i % 12))}ms`,
    );
  }
  lines.push(`${timestamp(3_000 * 500)} INFO worker-3 poll complete depth=0`);
  lines.push(`${timestamp(3_000 * 500 + 400)} WARN worker-3 queue depth above threshold`);
  lines.push(`${timestamp(3_000 * 500 + 800)} INFO worker-3 drain complete`);
  for (let i = 0; i < 20; i += 1) {
    lines.push(
      `${timestamp(3_000 * 500 + 1_000 + i * 50)} INFO worker-3 flushed batch=${String(i)} took=${String(4 + i)}ms`,
    );
  }
  return lines.join("\n");
}

/** Newline-delimited JSON logs, each entry with different field distributions. */
function structuredJsonLog(): string {
  const next = mulberry32(0x10a0_0003);
  const lines: string[] = [];
  for (let i = 0; i < 400; i += 1) {
    const service = SERVICES[i % SERVICES.length] ?? "gateway";
    const path = ROUTES[(i * 2) % ROUTES.length] ?? "/api/v1/orders";
    const method = ["GET", "POST", "PUT", "DELETE"][i % 4] ?? "GET";
    const status = pick(next, STATUSES);
    const level = status >= 500 ? "error" : status >= 400 ? "warn" : "info";
    lines.push(
      JSON.stringify({
        ts: timestamp(i * 700 + Math.floor(next() * 650)),
        level,
        service,
        msg: level === "info" ? "request completed" : "request failed",
        trace_id: uuid(next),
        http: {
          method,
          path,
          status,
        },
        duration_ms: Math.round((4 + next() * 420) * 10) / 10,
        bytes: 100 + Math.floor(next() * 30_000),
      }),
    );
    if (status >= 500) {
      lines.push(
        JSON.stringify({
          ts: timestamp(i * 700 + 300),
          level: "error",
          service,
          msg: "downstream timeout",
          trace_id: uuid(next),
          error: {
            type: "TimeoutError",
            message: "upstream did not respond within 2000ms",
            code: "ETIMEDOUT",
          },
          stack:
            "TimeoutError: upstream did not respond within 2000ms\n    at Client.request (/srv/lib/http/client.js:88:11)\n    at async fetchOrder (/srv/checkout/src/orders.js:42:5)",
        }),
      );
    }
  }
  return lines.join("\n");
}

/** Multi-line stack traces interleaved with repetitive activity. */
function stackTraceLog(): string {
  const next = mulberry32(0x10a0_0004);
  const lines: string[] = [];
  const traces: readonly (readonly string[])[] = [
    [
      "Error: connect ECONNREFUSED 10.0.4.18:5432",
      "    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1607:16)",
      "    at TCPConnectWrap.callbackTrampoline (node:internal/async_hooks:130:17)",
    ],
    [
      "Error: socket hang up",
      "    at connResetException (node:internal/errors:831:14)",
      "    at TLSSocket.socketOnEnd (node:_http_client:553:23)",
      "    at TLSSocket.emit (node:events:518:28)",
    ],
    [
      "RangeError: Maximum call stack size exceeded",
      "    at traverse (/srv/inventory/src/graph.js:211:9)",
      "    at traverse (/srv/inventory/src/graph.js:215:12)",
      "    at traverse (/srv/inventory/src/graph.js:215:12)",
      "    at traverse (/srv/inventory/src/graph.js:215:12)",
    ],
  ];
  for (let i = 0; i < 300; i += 1) {
    const requestId = hexId(next);
    const path = ROUTES[i % ROUTES.length] ?? "/api/v1/orders";
    lines.push(
      `${timestamp(i * 900)} INFO gateway request_id=${requestId} served cache=miss path=${path} duration_ms=${String(Math.round(next() * 40))}`,
    );
    if (i % 25 === 0) {
      const trace = pick(next, traces);
      lines.push(
        `${timestamp(i * 900 + 200)} ERROR gateway unhandled error request_id=${requestId}`,
      );
      lines.push(...trace);
      lines.push(
        `${timestamp(i * 900 + 250)} ERROR gateway exit code 1 after unhandled error`,
      );
    }
  }
  return lines.join("\n");
}

function crlfLog(): string {
  const lines: string[] = [];
  for (let i = 0; i < 150; i += 1) {
    const requestId = hexId(mulberry32(0x10a0_0011 + i));
    lines.push(
      `${timestamp(i * 400)} INFO worker-1 request_id=${requestId} job=reindex polled queue depth=0 took=${String(2 + (i % 8))}ms`,
    );
    if (i % 40 === 0) {
      lines.push(
        `${timestamp(i * 400 + 100)} WARN worker-1 reindex batch slower than expected`,
      );
    }
  }
  return lines.join("\r\n");
}

function multiLineStackTraceLog(): string {
  const lines: string[] = [];
  for (let i = 0; i < 200; i += 1) {
    lines.push(
      `${timestamp(i * 1_200)} INFO billing request_id=${hexId(mulberry32(0x10a0_0005 + i))} authorized amount=${String(1200 + i * 7)} cents`,
    );
  }
  lines.push(`${timestamp(200 * 1_200)} ERROR billing failed to settle batch`);
  lines.push("Traceback (most recent call last):");
  lines.push('  File "/srv/billing/settle.py", line 118, in settle_batch');
  lines.push("    total = sum(tx.amount for tx in batch)");
  lines.push('  File "/srv/billing/settle.py", line 64, in <genexpr>');
  lines.push("    return tx.amount");
  lines.push("AttributeError: 'NoneType' object has no attribute 'amount'");
  lines.push(`${timestamp(200 * 1_200 + 50)} ERROR billing exit status=1`);
  return lines.join("\n");
}

function diagnosticPreservationLog(): string {
  const next = mulberry32(0x10a0_0006);
  const lines: string[] = [];
  const pushActivity = (count: number, offset: number): void => {
    for (let i = 0; i < count; i += 1) {
      lines.push(
        `${timestamp(offset + i)} INFO gateway request_id=${hexId(mulberry32(0x10a0_0020 + offset + i))} probe ok took=${String(1 + (i % 4))}ms`,
      );
    }
  };
  pushActivity(40, 0);
  lines.push(`${timestamp(40)} ERROR gateway dependency check failed`);
  pushActivity(40, 50);
  lines.push(`${timestamp(90)} WARN gateway degraded mode enabled`);
  pushActivity(40, 100);
  lines.push(`${timestamp(140)} ERROR request failed status=503 for POST /api/v1/orders`);
  pushActivity(40, 150);
  lines.push(`${timestamp(190)} INFO gateway 503 responses observed in window`);
  pushActivity(40, 200);
  lines.push(`${timestamp(240)} ERROR worker crashed with non-zero exit code 137`);
  pushActivity(40, 250);
  lines.push(
    `${timestamp(290)} ERROR panic: runtime error: index out of range [4] with length 4`,
  );
  pushActivity(40, 300);
  lines.push(`${timestamp(340)} ERROR upstream returned ${httpStatus(502)}`);
  pushActivity(40, 350);
  for (let i = 0; i < 12; i += 1) {
    lines.push(
      `${timestamp(400 + i)} INFO gateway mixed request_id=${hexId(next)} status=${String(pick(next, [200, 302, 404, 500]))} took=${String(2 + i)}ms`,
    );
  }
  return lines.join("\n");
}

function numericDifferenceLog(): string {
  const lines: string[] = [];
  for (let i = 0; i < 60; i += 1) {
    lines.push(
      `${timestamp(i * 200)} INFO inventory sku=${String(1000 + i)} stock=${String(500 - i * 3)} reserved=${String(i * 2)} available=${String(500 - i * 5)}`,
    );
  }
  // A run that differs only in a semantic numeric field: nothing here may be
  // collapsed, even though it looks repetitive.
  for (let i = 0; i < 30; i += 1) {
    lines.push(
      `${timestamp(12_000 + i * 200)} INFO inventory sku=SKU-0001 stock=${String(300 - i * 2)} reserved=0 available=${String(300 - i * 2)}`,
    );
  }
  return lines.join("\n");
}

function volatileFieldLog(): string {
  const lines: string[] = [];
  for (let i = 0; i < 400; i += 1) {
    lines.push(
      `${timestamp(i * 100)} INFO worker-2 ts=${timestamp(i * 100)} request_id=${uuid(mulberry32(0x10a0_0007 + i))} latency_ms=${String(10 + i)} addr=0x7f3b2c${hexId(mulberry32(0x10a0_0008 + i)).slice(0, 4)} processed batch`,
    );
  }
  // Fields that look volatile but are not in the masked set must still prevent
  // collapsing: `user_id` and `order_id` are meaningful identifiers.
  for (let i = 0; i < 20; i += 1) {
    lines.push(
      `${timestamp(50_000 + i * 100)} INFO worker-2 user_id=user-${String(i)} order_id=order-${String(i)} processed batch`,
    );
  }
  return lines.join("\n");
}

function largeToolOutputLog(): string {
  const next = mulberry32(0x10a0_0009);
  const lines: string[] = [];
  lines.push(
    `${timestamp(0)} INFO runner executing tool=test-runner command="pnpm vitest run"`,
  );
  for (let file = 0; file < 60; file += 1) {
    lines.push(
      `${timestamp(file * 300 + 50)} INFO runner collecting tests from test/module-${String(file).padStart(2, "0")}.test.ts`,
    );
    // A worker-pool wait burst: only masked fields vary, so the run collapses.
    for (let w = 0; w < 8; w += 1) {
      lines.push(
        `${timestamp(file * 300 + 60)} INFO runner request_id=${hexId(next)} waiting for worker slot inflight=0 took=${String(2 + (w % 5))}ms`,
      );
    }
    for (let t = 0; t < 14; t += 1) {
      const duration = 2 + Math.floor(next() * 180);
      const passed = next() > 0.08;
      lines.push(
        `${timestamp(file * 300 + 100 + t * 10)} ${passed ? "INFO" : "ERROR"} runner ${passed ? "PASS" : "FAIL"} test/module-${String(file).padStart(2, "0")}.test.ts > handles case ${String(t)} (${String(duration)}ms)`,
      );
      if (!passed) {
        lines.push(
          `    AssertionError: expected ${String(duration)} to be greater than 200`,
        );
        lines.push(
          `    at test/module-${String(file).padStart(2, "0")}.test.ts:${String(40 + t)}:${String(5 + (t % 7))}`,
        );
      }
    }
  }
  lines.push(`${timestamp(60 * 300 + 4000)} ERROR runner 53 test(s) failed, 787 passed`);
  lines.push(`${timestamp(60 * 300 + 4100)} ERROR runner exit code 1`);
  return lines.join("\n");
}

function shortLog(): string {
  return [
    "2026-01-15T08:00:00Z INFO server started",
    "2026-01-15T08:00:01Z INFO listening on port 8080",
    "2026-01-15T08:00:02Z INFO ready",
  ].join("\n");
}

function jsonFormattedLog(statuses: readonly number[]): string {
  const next = mulberry32(0x10a0_000a);
  const lines: string[] = [];
  statuses.forEach((status, i) => {
    lines.push(
      JSON.stringify({
        ts: timestamp(i * 1_500),
        level: status >= 500 ? "error" : status >= 400 ? "warn" : "info",
        logger: "http.access",
        request_id: uuid(next),
        method: "POST",
        path: "/api/v1/events",
        status,
        duration_ms: Math.round((3 + next() * 50) * 10) / 10,
        bytes: 512 + i * 4,
      }),
    );
  });
  return lines.join("\n");
}

// --- Fixture registry -------------------------------------------------------

export function createBenchmarkFixtures(): readonly BenchmarkFixture[] {
  const jsonFixtures: BenchmarkFixture[] = [
    {
      name: "json/pretty-nested",
      contentType: "json",
      description:
        "Pretty-printed request payload with nested objects and a small repeated rate-limit window",
      content: prettyJsonNested(),
      expect: "changed",
    },
    {
      name: "json/large-array",
      contentType: "json",
      description: "Pretty-printed array of 240 user records",
      content: prettyJsonLargeArray(),
      expect: "changed",
    },
    {
      name: "json/repeated-records",
      contentType: "json",
      description: "Pretty-printed records sharing a shape with varied fields and values",
      content: prettyJsonRepeatedRecords(),
      expect: "changed",
    },
    {
      name: "json/repeated-keys",
      contentType: "json",
      description: "Array of 150 small objects with identical keys",
      content: jsonRepeatedKeys(),
      expect: "changed",
    },
    {
      name: "json/nested-deep",
      contentType: "json",
      description: "Deeply nested object with a leaf array of 30 entries",
      content: jsonNestedDeep(),
      expect: "changed",
    },
    {
      name: "json/unicode",
      contentType: "json",
      description: "Pretty-printed multilingual strings and emoji keys",
      content: prettyJsonUnicode(),
      expect: "changed",
    },
    {
      name: "json/unicode-escaped",
      contentType: "json",
      description: "JSON written with \\uXXXX escapes for non-ASCII characters",
      content: jsonUnicodeEscaped(),
      expect: "changed",
    },
    {
      name: "json/escapes",
      contentType: "json",
      description:
        "Pretty-printed JSON full of escaped quotes, backslashes, tabs, and newlines",
      content: jsonEscapes(),
      expect: "changed",
    },
    {
      name: "json/compact",
      contentType: "json",
      description: "Already-compact JSON; optimization must not report false savings",
      content: jsonCompact(),
      expect: "unchanged",
      expectedSkipReason: "no-optimization-benefit",
    },
    {
      name: "json/no-benefit",
      contentType: "json",
      description: "Small compact JSON object with no insignificant whitespace",
      content: jsonNoBenefit(),
      expect: "unchanged",
      expectedSkipReason: "no-optimization-benefit",
    },
    {
      name: "json/tiny-array",
      contentType: "json",
      description: "Three-element array; compaction saves only a few bytes",
      content: jsonTinyArray(),
      expect: "changed",
    },
  ];

  const logFixtures: BenchmarkFixture[] = [
    {
      name: "log/low-repetition",
      contentType: "log",
      description:
        "450 varied HTTP access lines with mixed statuses and interleaved 500 stack traces",
      content: lowRepetitionLog(),
      expect: "unchanged",
    },
    {
      name: "log/highly-repetitive",
      contentType: "log",
      description: "3,000-line polling burst followed by warnings and a short tail",
      content: highlyRepetitiveLog(),
      expect: "changed",
      preservedPatterns: [
        /^.* WARN worker-3 queue depth above threshold$/,
        /^.* INFO worker-3 drain complete$/,
      ],
    },
    {
      name: "log/structured-json",
      contentType: "log",
      description:
        "400 newline-delimited JSON access records with mixed statuses, severities, and stack traces",
      content: structuredJsonLog(),
      expect: "unchanged",
    },
    {
      name: "log/stack-traces",
      contentType: "log",
      description: "300 access lines with interleaved multi-line JavaScript stack traces",
      content: stackTraceLog(),
      expect: "unchanged",
    },
    {
      name: "log/crlf",
      contentType: "log",
      description: "150-line polling burst with CRLF line endings",
      content: crlfLog(),
      expect: "changed",
      preservedPatterns: [/^.* WARN worker-1 reindex batch slower than expected$/],
    },
    {
      name: "log/multiline-stack-trace",
      contentType: "log",
      description: "200 repetitive billing lines followed by a Python traceback",
      content: multiLineStackTraceLog(),
      expect: "unchanged",
    },
    {
      name: "log/diagnostic-fields",
      contentType: "log",
      description:
        "Repetitive activity runs separated by warnings, errors, failure statuses, and failure HTTP lines",
      content: diagnosticPreservationLog(),
      expect: "changed",
      preservedPatterns: [
        /ERROR gateway dependency check failed/,
        /WARN gateway degraded mode enabled/,
        /ERROR request failed status=503/,
        /503 responses observed in window/,
        /ERROR worker crashed with non-zero exit code 137/,
        /panic: runtime error/,
        /HTTP\/1\.1 502 Bad Gateway/,
      ],
    },
    {
      name: "log/numeric-differences",
      contentType: "log",
      description: "Counters that vary per line (must not collapse)",
      content: numericDifferenceLog(),
      expect: "unchanged",
    },
    {
      name: "log/volatile-fields",
      contentType: "log",
      description:
        "Repeated lines differing in timestamp, request_id, latency, and address; followed by differing user/order ids",
      content: volatileFieldLog(),
      expect: "changed",
      preservedPatterns: [/user_id=user-0/, /user_id=user-19/],
    },
    {
      name: "log/large-tool-output",
      contentType: "log",
      description:
        "Test-runner output for 60 files (840 test results, interleaved failures with assertions)",
      content: largeToolOutputLog(),
      expect: "changed",
      preservedPatterns: [/^.* AssertionError: expected .* to be greater than 200$/],
    },
    {
      name: "log/short",
      contentType: "log",
      description: "Three-line startup log where a marker would cost more than it saves",
      content: shortLog(),
      expect: "unchanged",
      expectedSkipReason: "no-optimization-benefit",
    },
    {
      name: "log/json-mixed-statuses",
      contentType: "log",
      description:
        "JSON-formatted HTTP access log spanning 200, 201, 301, 400, 404, 429, 500, and 503",
      content: jsonFormattedLog([200, 201, 301, 400, 404, 429, 500, 503]),
      expect: "unchanged",
    },
  ];

  return [...jsonFixtures, ...logFixtures];
}
