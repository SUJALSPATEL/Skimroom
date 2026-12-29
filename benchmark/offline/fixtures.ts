/**
 * 20 synthetic tool outputs with two questions each. The answers are known from the
 * data that produced the output. Nothing here comes from the held-out sets.
 */
export interface Question {
  readonly ask: string;
  readonly answer: string;
  /** Reads the answer from text in the original notation; undefined if it is not there. */
  readonly find: (text: string) => string | undefined;
}

export interface Output {
  readonly text: string;
  readonly questions: readonly Question[];
}

export interface Fixture {
  readonly id: string;
  readonly workload: "json" | "tests" | "search" | "listings" | "logs" | "blocks";
  /** Tool results in order; each has one or more text blocks. */
  readonly results: readonly (readonly Output[])[];
  /** Adds an image and a document next to the texts of the last result. */
  readonly media?: boolean;
}

const range = <T>(count: number, make: (index: number) => T): T[] =>
  Array.from({ length: count }, (_, index) => make(index));
/** A fixed scramble, so that values look unrelated without being random. */
const mix = (index: number, salt: number, limit: number): number =>
  (((index + 1) * 7919 + salt * 104729) % 1_000_003) % limit;
const NAMES = ["amber", "birch", "cedar", "delta", "ember", "fjord", "grove", "haven"];
const name = (index: number, salt = 1): string =>
  `${NAMES[mix(index, salt, NAMES.length)] ?? ""}-${String(mix(index, salt + 1, 900) + 100)}`;

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const capture =
  (pattern: RegExp) =>
  (text: string): string | undefined =>
    pattern.exec(text)?.[1];

/** The value of `field`, as written, in the flat object whose `key` is `id`. */
const inRecord =
  (key: string, id: string, field: string) =>
  (text: string): string | undefined => {
    const wanted = new RegExp(`"${key}":\\s*${escape(id)}\\s*[,}]`);
    const record = (text.match(/\{[^{}]*\}/g) ?? []).find((object) =>
      wanted.test(object),
    );
    return new RegExp(`"${field}":\\s*("[^"]*"|[^,}\\s]+)`).exec(record ?? "")?.[1];
  };

const single = (
  id: string,
  workload: Fixture["workload"],
  text: string,
  questions: readonly Question[],
): Fixture => ({ id, workload, results: [[{ text, questions }]] });

const orders = (count: number, salt: number) =>
  range(count, (index) => ({
    id: 4000 + index,
    customer: name(index, salt),
    status: ["paid", "open", "refunded"][mix(index, salt, 3)] ?? "",
    total: `${String(mix(index, salt, 900))}.${String(mix(index, salt + 3, 90) + 10)}`,
    region: "eu-west",
  }));

const order = (
  list: ReturnType<typeof orders>,
  at: number,
  field: "total" | "customer",
) => ({
  ask: `What is the ${field} of order ${String(list[at]?.id)}?`,
  answer: JSON.stringify(list[at]?.[field]),
  find: inRecord("id", String(list[at]?.id), field),
});

function jsonFixtures(): Fixture[] {
  const pretty = orders(30, 2);
  const minified = orders(45, 5);
  const page = orders(24, 8);
  const lines = orders(40, 11);
  const amounts = range(
    30,
    (index) =>
      `{"account":${String(700 + index)},"balance":${String(mix(index, 3, 90000))}.10,"serial":9007199254740${String(900 + index)}}`,
  );
  const config = {
    service: { port: 8443, retries: 7, hosts: { primary: "db-a.example.test" } },
    features: Object.fromEntries(
      range(24, (index) => [
        name(index, 20),
        { rollout: mix(index, 4, 100), team: name(index, 30) },
      ]),
    ),
  };
  const feature = name(9, 20);
  return [
    single("json-pretty", "json", JSON.stringify(pretty, null, 2), [
      order(pretty, 17, "total"),
      order(pretty, 4, "customer"),
    ]),
    single("json-minified", "json", JSON.stringify(minified), [
      order(minified, 31, "total"),
      order(minified, 44, "customer"),
    ]),
    single(
      "json-api-page",
      "json",
      JSON.stringify({ page: 3, nextCursor: "c_81f2", items: page }, null, 2),
      [
        order(page, 20, "total"),
        {
          ask: "What is the cursor of the next page?",
          answer: "c_81f2",
          find: capture(/"nextCursor":\s*"([^"]*)"/),
        },
      ],
    ),
    single("json-ndjson", "json", lines.map((line) => JSON.stringify(line)).join("\n"), [
      order(lines, 12, "total"),
      order(lines, 39, "customer"),
    ]),
    single("json-exact-numbers", "json", `[\n  ${amounts.join(",\n  ")}\n]`, [
      {
        ask: "What is the balance of account 713, digit for digit?",
        answer: `${String(mix(13, 3, 90000))}.10`,
        find: inRecord("account", "713", "balance"),
      },
      {
        ask: "What is the serial of account 726, digit for digit?",
        answer: "9007199254740926",
        find: inRecord("account", "726", "serial"),
      },
    ]),
    single("json-config", "json", JSON.stringify(config, null, 2), [
      {
        ask: "How many retries does the service use?",
        answer: "7",
        find: capture(/"retries":\s*(\d+)/),
      },
      {
        ask: `Which team owns the feature ${feature}?`,
        answer: config.features[feature]?.team ?? "",
        find: capture(new RegExp(`"${feature}":\\s*\\{[^}]*"team":\\s*"([^"]*)"`)),
      },
    ]),
  ];
}

const ms = (index: number): string => String(mix(index, 6, 40) + 1);

function vitest(count: number, failed: number, colour: boolean): string {
  const esc = String.fromCharCode(27);
  const paint = (code: number, text: string): string =>
    colour ? `${esc}[${String(code)}m${text}${esc}[39m` : text;
  return [
    " RUN  v3.0.5 /work/app",
    "",
    ...range(count, (index) =>
      index === failed
        ? ` ${paint(31, "×")} src/cart.test.ts > case ${String(index)} ${ms(index)}ms\n   → expected 41 to be 42`
        : ` ${paint(32, "✓")} src/cart.test.ts > case ${String(index)} ${ms(index)}ms`,
    ),
    "",
    ` Test Files  ${paint(31, "1 failed")} (1)`,
    `      Tests  ${paint(31, "1 failed")} | ${paint(32, `${String(count - 1)} passed`)} (${String(count)})`,
    "   Start at  10:11:12",
    "   Duration  300ms",
  ].join("\n");
}

const vitestQuestions = (failed: number, passed: number): Question[] => [
  {
    ask: "Which case failed?",
    answer: String(failed),
    find: capture(/×\S* src\/cart\.test\.ts > case (\d+)/),
  },
  {
    // Skimroom leaves passing tests out, so C has to look this up.
    ask: `How many milliseconds did case ${String(passed)} take?`,
    answer: ms(passed),
    find: capture(new RegExp(`src/cart\\.test\\.ts > case ${String(passed)} (\\d+)ms`)),
  },
];

function testFixtures(): Fixture[] {
  const pytest = [
    "============================= test session starts ==============================",
    "collected 60 items",
    "",
    ...range(60, (index) => {
      const status =
        index === 22 ? "FAILED" : index === 40 ? "SKIPPED (no database)" : "PASSED";
      return `tests/test_ledger.py::test_entry_${String(index)} ${status}`;
    }),
    "",
    "=================================== FAILURES ===================================",
    "E       assert Decimal('10.50') == Decimal('10.05')",
    "=================== 1 failed, 58 passed, 1 skipped in 1.42s ====================",
  ].join("\n");
  const jest = [
    "PASS src/stock.test.js",
    ...range(50, (index) => `    ✓ counts shelf ${String(index)} (${ms(index)} ms)`),
    "",
    "Test Suites: 1 passed, 1 total",
    "Tests:       50 passed, 50 total",
    "Snapshots:   0 total",
    "Time:        0.918 s",
  ].join("\n");
  return [
    single("tests-vitest", "tests", vitest(70, 33, false), vitestQuestions(33, 51)),
    single("tests-vitest-coloured", "tests", vitest(60, 8, true), vitestQuestions(8, 44)),
    single("tests-pytest", "tests", pytest, [
      {
        ask: "Which value did the failing assertion get?",
        answer: "10.50",
        find: capture(/assert Decimal\('([\d.]+)'\) ==/),
      },
      {
        ask: "How many tests were skipped?",
        answer: "1",
        find: capture(/(\d+) skipped in/),
      },
    ]),
    single("tests-jest", "tests", jest, [
      {
        ask: "How many tests passed?",
        answer: "50",
        find: capture(/Tests: +(\d+) passed/),
      },
      {
        ask: "How long did 'counts shelf 37' take?",
        answer: ms(37),
        find: capture(/counts shelf 37 \((\d+) ms\)/),
      },
    ]),
  ];
}

function searchFixtures(): Fixture[] {
  const files = range(8, (index) => `src/services/${name(index, 40)}/handler.ts`);
  const hits = files.flatMap((file, at) =>
    range(9, (index) => {
      const line = (index + 1) * 13 + at;
      return `${file}:${String(line)}:  await queue.publish("${name(line, 50)}", payload);`;
    }),
  );
  const context = files
    .slice(0, 6)
    .map((file, at) =>
      range(7, (index) => {
        const mark = index === 3 ? ":" : "-";
        const line = 40 + at * 10 + index;
        return `${file}${mark}${String(line)}${mark}  const step${String(line)} = run(${String(mix(line, 1, 500))});`;
      }).join("\n"),
    )
    .join("\n--\n");
  const list = range(
    90,
    (index) => `./packages/core/src/${name(mix(index, 2, 6), 60)}/${name(index, 70)}.ts`,
  );
  const target = files[5] ?? "";
  const third = files[2] ?? "";
  return [
    single("search-hits", "search", hits.join("\n"), [
      {
        ask: `What does line 70 of ${target} publish?`,
        answer: name(70, 50),
        find: capture(new RegExp(`${escape(target)}:70:.*publish\\("([^"]*)"`)),
      },
      {
        ask: `Which file publishes ${name(15, 50)} on line 15?`,
        answer: third,
        find: capture(new RegExp(`^(\\S+?):15:.*"${name(15, 50)}"`, "m")),
      },
    ]),
    single("search-context", "search", context, [
      {
        ask: `What does line 63 of ${third} run?`,
        answer: String(mix(63, 1, 500)),
        find: capture(new RegExp(`${escape(third)}:63:.*run\\((\\d+)\\)`)),
      },
      {
        ask: `What does the context line 66 of ${third} run?`,
        answer: String(mix(66, 1, 500)),
        find: capture(new RegExp(`${escape(third)}-66-.*run\\((\\d+)\\)`)),
      },
    ]),
    single("search-files", "search", list.join("\n"), [
      {
        ask: `Which folder has ${name(41, 70)}.ts?`,
        answer: (list[41] ?? "").split("/").at(-2) ?? "",
        find: capture(new RegExp(`src/([^/\\n]+)/${name(41, 70)}\\.ts`)),
      },
      {
        ask: `Which folder has ${name(80, 70)}.ts?`,
        answer: (list[80] ?? "").split("/").at(-2) ?? "",
        find: capture(new RegExp(`src/([^/\\n]+)/${name(80, 70)}\\.ts`)),
      },
    ]),
  ];
}

const code = (index: number, changed = -1): string =>
  index % 6 === 5
    ? ""
    : `  const ${NAMES[index % 8] ?? ""}${String(index)} = load("${name(index, 80)}", ${String(index === changed ? 9999 : mix(index, 9, 700))});`;
const listing = (count: number, pad: number, changed = -1): string =>
  range(
    count,
    (index) => `${String(index + 1).padStart(pad)}\t${code(index, changed)}`,
  ).join("\n");
const atLine = (line: number, changed = -1): Question => ({
  ask: `Which number does line ${String(line)} pass to load?`,
  answer: changed === line - 1 ? "9999" : String(mix(line - 1, 9, 700)),
  find: capture(new RegExp(`^ *${String(line)}\\t.*, (\\d+)\\);$`, "m")),
});
const lineOf = (line: number): Question => ({
  ask: `On which line is ${NAMES[(line - 1) % 8] ?? ""}${String(line - 1)} defined?`,
  answer: String(line),
  find: capture(new RegExp(`^ *(\\d+)\\t.*const [a-z]+${String(line - 1)} =`, "m")),
});

function listingFixtures(): Fixture[] {
  return [
    single("listing-unpadded", "listings", listing(120, 0), [atLine(87), lineOf(44)]),
    single("listing-padded", "listings", listing(120, 6), [atLine(33), lineOf(101)]),
    {
      id: "listing-read-again",
      workload: "listings",
      results: [
        [{ text: listing(140, 0), questions: [] }],
        [{ text: listing(140, 0, 72), questions: [atLine(73, 72), atLine(25, 72)] }],
      ],
    },
  ];
}

function logFixtures(): Fixture[] {
  const time = (index: number): string =>
    new Date(Date.UTC(2026, 0, 5, 9, 0, index)).toISOString();
  const server = range(80, (index) =>
    index === 47
      ? `${time(index)} WARN  pool exhausted, waited 1830 ms for connection 12`
      : `${time(index)} INFO  GET /items/${String(mix(index, 4, 9000))} 200 ${ms(index)}ms`,
  );
  const poll = range(90, (index) =>
    index === 61
      ? `${time(index)} worker polled depth=4 trace=t-61c7`
      : `${time(index)} worker polled depth=0 trace=none`,
  );
  const build = [
    ...range(70, (index) => `[${String(index + 1)}/71] Compiling ${name(index, 90)}`),
    "warning: unused variable `limit` in src/rate.rs:48",
    "[71/71] Linking app",
    "Finished release in 41.7s",
  ];
  return [
    single("log-server", "logs", server.join("\n"), [
      {
        ask: "How many milliseconds did the exhausted pool wait?",
        answer: "1830",
        find: capture(/waited (\d+) ms/),
      },
      {
        ask: "Which connection was it?",
        answer: "12",
        find: capture(/for connection (\d+)/),
      },
    ]),
    single("log-polling", "logs", poll.join("\n"), [
      {
        ask: "What was the trace when the depth was 4?",
        answer: "t-61c7",
        find: capture(/depth=4 trace=(\S+)/),
      },
      {
        ask: `What was the depth at ${time(29)}?`,
        answer: "0",
        find: capture(new RegExp(`${escape(time(29))} worker polled depth=(\\d+)`)),
      },
    ]),
    single("log-build", "logs", build.join("\n"), [
      {
        ask: "On which line of src/rate.rs is the unused variable?",
        answer: "48",
        find: capture(/src\/rate\.rs:(\d+)/),
      },
      {
        ask: "How long did the build take?",
        answer: "41.7",
        find: capture(/release in ([\d.]+)s/),
      },
    ]),
  ];
}

export function buildFixtures(): Fixture[] {
  const parts = [
    jsonFixtures(),
    testFixtures(),
    searchFixtures(),
    listingFixtures(),
    logFixtures(),
  ];
  const first = (part: number, at: number): Output => {
    const output = parts[part]?.[at]?.results[0]?.[0];
    if (output === undefined) throw new Error("Unknown fixture");
    return output;
  };
  const one = (output: Output, at: number): Output => ({
    text: output.text,
    questions: output.questions.slice(at, at + 1),
  });
  return [
    ...parts.flat(),
    {
      id: "blocks-mixed",
      workload: "blocks",
      results: [[one(first(0, 0), 0), one(first(1, 0), 0)]],
      media: true,
    },
  ];
}

const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** The fixture as an Anthropic Messages request, as an agent would send it. */
export function buildRequest(fixture: Fixture): string {
  const messages: unknown[] = [{ role: "user", content: "Look at the output." }];
  fixture.results.forEach((outputs, index) => {
    const id = `toolu_${String(index + 1)}`;
    const texts = outputs.map(({ text }) => ({ type: "text", text }));
    const media = [
      { type: "image", source: { type: "base64", media_type: "image/png", data: PIXEL } },
      {
        type: "document",
        source: { type: "text", media_type: "text/plain", data: outputs[0]?.text ?? "" },
      },
    ];
    messages.push(
      { role: "assistant", content: [{ type: "tool_use", id, name: "run", input: {} }] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: id,
            content:
              outputs.length === 1 && fixture.media !== true
                ? outputs[0]?.text
                : [...texts, ...(fixture.media === true ? media : [])],
          },
        ],
      },
    );
  });
  return JSON.stringify({ model: "offline", max_tokens: 64, messages });
}
