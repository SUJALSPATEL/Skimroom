/* eslint-disable @typescript-eslint/restrict-template-expressions -- text generator */
/** Terminal output as developer tools print it. */
import { pad, timestamp, type Random } from "./random.js";
import {
  ADJECTIVES,
  CITIES,
  ENTITIES,
  MODULES,
  VERBS,
  capitalize,
} from "./vocabulary.js";

const ESC = "\u001b[";
const paint = (code: string, text: string): string => `${ESC}${code}m${text}${ESC}0m`;

function behaviour(random: Random): string {
  return random.pick([
    `${random.pick(VERBS)}s a ${random.pick(ENTITIES)} with ${random.pick(ADJECTIVES)} lines`,
    `rejects a ${random.pick(ADJECTIVES)} ${random.pick(ENTITIES)}`,
    `returns ${random.pick(["404", "409", "an empty list", "null"])} when the ${random.pick(ENTITIES)} is ${random.pick(ADJECTIVES)}`,
    `keeps the ${random.pick(ENTITIES)} order after ${random.pick(VERBS)}`,
    `does not ${random.pick(VERBS)} ${random.pick(ADJECTIVES)} ${random.pick(ENTITIES)}s twice`,
    `emits one event per ${random.pick(ENTITIES)}`,
  ]);
}

export function jest(random: Random, suites: number, failures: number): string {
  const lines: string[] = ["", "> harbor-api@4.12.0 test", "> jest --verbose", ""];
  const failing = new Set(
    random.sample(
      Array.from({ length: suites }, (_, i) => i),
      failures,
    ),
  );
  const details: string[] = [];
  let passed = 0;
  for (let suite = 0; suite < suites; suite += 1) {
    const module = random.pick(MODULES);
    const entity = random.pick(ENTITIES);
    const file = `src/${module}/__tests__/${entity}-${random.pick(VERBS)}.test.ts`;
    const bad = failing.has(suite);
    lines.push(
      `${bad ? "FAIL" : "PASS"} ${file}${random.chance(0.4) ? ` (${random.decimal(5, 14, 3)} s)` : ""}`,
    );
    const group = `${capitalize(entity)}Service`;
    lines.push(`  ${group}`);
    const count = random.int(4, 11);
    const badAt = bad ? random.int(0, count - 1) : -1;
    for (let index = 0; index < count; index += 1) {
      const name = behaviour(random);
      const time = random.chance(0.6) ? ` (${random.int(1, 240)} ms)` : "";
      if (index === badAt) {
        lines.push(`    ✕ ${name}${time}`);
        const line = random.int(20, 210);
        const expected = random.int(1, 90);
        details.push(
          `  ● ${group} › ${name}`,
          "",
          "    expect(received).toBe(expected) // Object.is equality",
          "",
          `    Expected: ${expected}`,
          `    Received: ${expected + random.int(1, 9)}`,
          "",
          `      ${line - 2} |     const ${entity} = await service.${random.pick(VERBS)}(input);`,
          `      ${line - 1} |`,
          `    > ${line} |     expect(${entity}.lines.length).toBe(${expected});`,
          `         |                                   ^`,
          `      ${line + 1} |   });`,
          "",
          `      at Object.<anonymous> (${file}:${line}:35)`,
          "",
        );
      } else {
        passed += 1;
        lines.push(`    ${random.chance(0.03) ? "○ skipped" : "✓"} ${name}${time}`);
      }
    }
  }
  lines.push("");
  if (details.length > 0) {
    lines.push("Summary of all failing tests", ...details);
  }
  lines.push(
    `Test Suites: ${failures > 0 ? `${failures} failed, ` : ""}${suites - failures} passed, ${suites} total`,
    `Tests:       ${failures > 0 ? `${failures} failed, ` : ""}${passed} passed, ${passed + failures} total`,
    "Snapshots:   0 total",
    `Time:        ${random.decimal(9, 48, 3)} s`,
    "Ran all test suites.",
  );
  return lines.join("\n");
}

export function vitestAnsi(random: Random, files: number): string {
  const lines = [
    "",
    ` ${paint("1;46", " RUN ")} ${paint("36", "v3.4.1")} ${paint("90", "/home/dev/harbor-web")}`,
    "",
  ];
  let tests = 0;
  for (let index = 0; index < files; index += 1) {
    const count = random.int(2, 46);
    tests += count;
    const slow = random.chance(0.2);
    lines.push(
      ` ${paint("32", "✓")} src/${random.pick(MODULES)}/${random.pick(ENTITIES)}-${random.pick(ADJECTIVES)}.test.ts ${paint("2", `(${count} tests)`)} ${paint(slow ? "33" : "32", `${random.int(3, slow ? 4200 : 280)}ms`)}`,
    );
    if (random.chance(0.12)) {
      lines.push(
        paint("90", `stderr | src/${random.pick(MODULES)}/index.test.ts`),
        `Warning: ${random.pick(ENTITIES)} cache is ${random.pick(ADJECTIVES)}, falling back to the network`,
        "",
      );
    }
  }
  lines.push(
    "",
    ` ${paint("2", " Test Files ")} ${paint("1;32", `${files} passed`)} ${paint("90", `(${files})`)}`,
    ` ${paint("2", "      Tests ")} ${paint("1;32", `${tests} passed`)} ${paint("90", `(${tests})`)}`,
    ` ${paint("2", "   Start at ")} 08:14:${pad(random.int(0, 59))}`,
    ` ${paint("2", "   Duration ")} ${random.decimal(6, 30, 2)}s ${paint("2", "(transform 2.41s, setup 1.09s, collect 9.80s)")}`,
  );
  return lines.join("\n");
}

function pytestFailure(random: Random, file: string, test: string): string[] {
  const entity = random.pick(ENTITIES);
  const line = random.int(24, 180);
  return [
    `${"_".repeat(24)} ${test} ${"_".repeat(24)}`,
    "",
    `    def ${test}(session, ${entity}_factory):`,
    `        ${entity} = ${entity}_factory(status="${random.pick(ADJECTIVES)}")`,
    `        result = ${random.pick(VERBS)}_${entity}(session, ${entity}.id)`,
    `>       assert result.total == Decimal("${random.decimal(10, 90, 2)}")`,
    `E       AssertionError: assert Decimal('${random.decimal(10, 90, 2)}') == Decimal('${random.decimal(10, 90, 2)}')`,
    `E        +  where result = <${capitalize(entity)} id=${random.int(1, 900)}>`,
    "",
    `${file}:${line}: AssertionError`,
  ];
}

export function pytest(
  random: Random,
  count: number,
  failures: number,
  verbose: boolean,
): string {
  const lines = [
    `${"=".repeat(28)} test session starts ${"=".repeat(28)}`,
    "platform linux -- Python 3.12.7, pytest-8.3.4, pluggy-1.5.0",
    "rootdir: /srv/harbor/ledger",
    "configfile: pyproject.toml",
    "plugins: anyio-4.6.0, cov-5.0.0, xdist-3.6.1",
    `collected ${count} items`,
    "",
  ];
  const failing = new Set(
    random.sample(
      Array.from({ length: count }, (_, i) => i),
      failures,
    ),
  );
  const details: string[] = [];
  const summary: string[] = [];
  let index = 0;
  while (index < count) {
    const file = `tests/${random.pick(MODULES)}/test_${random.pick(ENTITIES)}_${random.pick(VERBS)}.py`;
    const size = Math.min(random.int(5, 18), count - index);
    let dots = "";
    for (let inner = 0; inner < size; inner += 1, index += 1) {
      const test = `test_${random.pick(VERBS)}_${random.pick(ADJECTIVES)}_${random.pick(ENTITIES)}${random.chance(0.3) ? `[${random.pick(CITIES).toLowerCase()}-${random.int(1, 9)}]` : ""}`;
      const bad = failing.has(index);
      const percent = `[${String(Math.floor(((index + 1) * 100) / count)).padStart(3)}%]`;
      if (bad) {
        details.push(...pytestFailure(random, file, test.replace(/\[.*/, "")), "");
        summary.push(
          `FAILED ${file}::${test} - AssertionError: assert Decimal('${random.decimal(10, 90, 2)}')`,
        );
      }
      const word = bad
        ? "FAILED"
        : random.chance(0.04)
          ? "SKIPPED (needs broker)"
          : "PASSED";
      if (verbose) {
        lines.push(`${`${file}::${test} ${word}`.padEnd(98)} ${percent}`);
      }
      dots += bad ? "F" : word === "PASSED" ? "." : "s";
    }
    if (!verbose) {
      lines.push(
        `${`${file} ${dots}`.padEnd(72)} [${String(Math.floor((index * 100) / count)).padStart(3)}%]`,
      );
    }
  }
  lines.push("");
  if (failures > 0) {
    lines.push(`${"=".repeat(35)} FAILURES ${"=".repeat(35)}`, ...details);
    lines.push(`${"=".repeat(27)} short test summary info ${"=".repeat(27)}`, ...summary);
  }
  lines.push(
    `${"=".repeat(15)} ${failures > 0 ? `${failures} failed, ` : ""}${count - failures} passed in ${random.decimal(3, 80, 2)}s ${"=".repeat(15)}`,
  );
  return lines.join("\n");
}

const LINT_RULES = [
  ["@typescript-eslint/no-unused-vars", "'%s' is defined but never used"],
  ["@typescript-eslint/no-explicit-any", "Unexpected any. Specify a different type"],
  ["no-console", "Unexpected console statement"],
  ["prefer-const", "'%s' is never reassigned. Use 'const' instead"],
  [
    "@typescript-eslint/no-floating-promises",
    "Promises must be awaited, end with a call to .catch, or be explicitly marked as ignored",
  ],
  ["eqeqeq", "Expected '===' and instead saw '=='"],
  ["import/order", "`./%s` import should occur before import of `../shared`"],
] as const;

export function eslint(random: Random, files: number, windows: boolean): string {
  const lines: string[] = [""];
  let errors = 0;
  let warnings = 0;
  for (let file = 0; file < files; file += 1) {
    const parts = [
      "src",
      random.pick(MODULES),
      `${random.pick(VERBS)}-${random.pick(ENTITIES)}.ts`,
    ];
    lines.push(
      windows
        ? `C:\\work\\harbor-api\\${parts.join("\\")}`
        : `/home/dev/harbor-api/${parts.join("/")}`,
    );
    let row = random.int(1, 30);
    for (let hit = random.int(1, 9); hit > 0; hit -= 1) {
      const [rule, message] = random.pick(LINT_RULES);
      const isError = random.chance(0.55);
      if (isError) errors += 1;
      else warnings += 1;
      lines.push(
        `  ${`${row}:${random.int(1, 78)}`.padStart(7)}  ${isError ? "error  " : "warning"}  ${message.replace("%s", random.pick(ENTITIES)).padEnd(58)}  ${rule}`,
      );
      row += random.int(1, 44);
    }
    lines.push("");
  }
  lines.push(
    `✖ ${errors + warnings} problems (${errors} errors, ${warnings} warnings)`,
    `  ${random.int(1, 9)} errors and 0 warnings potentially fixable with the \`--fix\` option.`,
    "",
  );
  return lines.join("\n");
}

export function tsc(random: Random, count: number, windows: boolean): string {
  const separator = windows ? "\\" : "/";
  const lines = Array.from({ length: count }, () => {
    const file = [
      "src",
      random.pick(MODULES),
      `${random.pick(ENTITIES)}-${random.pick(VERBS)}.ts`,
    ].join(separator);
    const at = `${file}(${random.int(3, 420)},${random.int(1, 60)}): error `;
    const type = capitalize(random.pick(ENTITIES));
    const other = capitalize(random.pick(ENTITIES));
    switch (random.int(0, 4)) {
      case 0:
        return `${at}TS2322: Type '${type} | undefined' is not assignable to type '${type}'.\n  Type 'undefined' is not assignable to type '${type}'.`;
      case 1:
        return `${at}TS2339: Property '${random.pick(ADJECTIVES)}At' does not exist on type '${type}'.`;
      case 2:
        return `${at}TS2345: Argument of type '{ id: string; ${other.toLowerCase()}: ${other}; }' is not assignable to parameter of type '${type}Input'.\n  Property 'version' is missing in type '{ id: string; ${other.toLowerCase()}: ${other}; }' but required in type '${type}Input'.`;
      case 3:
        return `${at}TS7006: Parameter '${random.pick(ENTITIES)}' implicitly has an 'any' type.`;
      default:
        return `${at}TS18048: '${random.pick(ENTITIES)}.${random.pick(ADJECTIVES)}' is possibly 'undefined'.`;
    }
  });
  return `${lines.join("\n")}\n\nFound ${count} errors in ${Math.ceil(count * 0.7)} files.\n`;
}

export function cargoTest(random: Random, crates: number, count: number): string {
  const lines: string[] = [];
  for (const name of random.sample(
    [
      "serde",
      "tokio",
      "hyper",
      "tracing",
      "bytes",
      "rustls",
      "smallvec",
      "itoa",
      "memchr",
      "url",
      "uuid",
      "chrono",
    ],
    crates,
  )) {
    lines.push(
      `   Compiling ${name} v${random.int(0, 2)}.${random.int(0, 40)}.${random.int(0, 20)}`,
    );
  }
  lines.push(
    "   Compiling harbor-core v0.9.2 (/work/harbor-core)",
    `warning: unused variable: \`${random.pick(ENTITIES)}\``,
    `  --> src/${random.pick(MODULES)}.rs:${random.int(20, 300)}:9`,
    "   |",
    "   = note: `#[warn(unused_variables)]` on by default",
    "",
    `    Finished \`test\` profile [unoptimized + debuginfo] target(s) in ${random.decimal(12, 70, 2)}s`,
    `     Running unittests src/lib.rs (target/debug/deps/harbor_core-${random.hex(16)})`,
    "",
    `running ${count} tests`,
  );
  const names = Array.from(
    { length: count },
    () =>
      `${random.pick(MODULES)}::tests::${random.pick(VERBS)}_${random.pick(ADJECTIVES)}_${random.pick(ENTITIES)}`,
  );
  const bad = random.int(0, count - 1);
  names.forEach((name, index) =>
    lines.push(
      `test ${name} ... ${index === bad ? "FAILED" : random.chance(0.03) ? "ignored" : "ok"}`,
    ),
  );
  const failed = names[bad] ?? "";
  lines.push(
    "",
    "failures:",
    "",
    `---- ${failed} stdout ----`,
    `thread '${failed}' panicked at src/${failed.split("::")[0] ?? ""}.rs:${random.int(300, 700)}:9:`,
    "assertion `left == right` failed: totals differ after rounding",
    `  left: ${random.int(100, 999)}`,
    ` right: ${random.int(100, 999)}`,
    "note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace",
    "",
    "failures:",
    `    ${failed}`,
    "",
    `test result: FAILED. ${count - 1} passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in ${random.decimal(0, 9, 2)}s`,
    "",
    "error: test failed, to rerun pass `--lib`",
  );
  return lines.join("\n");
}

export function goTest(random: Random, packages: number): string {
  const lines: string[] = [];
  let failed = false;
  for (const module of random.sample(MODULES, packages)) {
    const bad = random.chance(0.25);
    failed ||= bad;
    const count = random.int(4, 14);
    const badAt = bad ? random.int(0, count - 1) : -1;
    for (let index = 0; index < count; index += 1) {
      const name = `Test${capitalize(random.pick(VERBS))}${capitalize(random.pick(ENTITIES))}`;
      const subtests = random.chance(0.35)
        ? random.sample(ADJECTIVES, random.int(2, 4))
        : [];
      lines.push(
        `=== RUN   ${name}`,
        ...subtests.map((sub) => `=== RUN   ${name}/${sub}`),
      );
      if (index === badAt) {
        lines.push(
          `    ${module}_test.go:${random.int(30, 400)}: got status ${random.pick([200, 409, 500])}, want ${random.pick([201, 404])}`,
        );
      }
      const verdict = index === badAt ? "FAIL" : "PASS";
      lines.push(
        `--- ${verdict}: ${name} (${random.decimal(0, 1, 2)}s)`,
        ...subtests.map((sub) => `    --- ${verdict}: ${name}/${sub} (0.00s)`),
      );
    }
    lines.push(
      bad ? "FAIL" : "PASS",
      `${bad ? "FAIL" : "ok  "}\tgit.freight.example/harbor/${module}\t${random.decimal(0, 9, 3)}s`,
    );
  }
  if (failed) lines.push("FAIL");
  return lines.join("\n");
}

export function buildOutput(random: Random, chunks: number): string {
  const lines = [
    "",
    "> harbor-web@2.8.0 build",
    "> tsc -b && vite build",
    "",
    "vite v7.1.4 building for production...",
    `transforming...`,
    `✓ ${random.int(900, 2900)} modules transformed.`,
    "rendering chunks...",
    "computing gzip size...",
  ];
  for (let index = 0; index < chunks; index += 1) {
    const name = `${capitalize(random.pick(ENTITIES))}${random.pick(["Page", "Table", "Form", "Panel", ""])}`;
    const extension = random.chance(0.75) ? "js" : "css";
    lines.push(
      `${`dist/assets/${name}-${random.token(8)}.${extension}`.padEnd(48)} ${random.decimal(0, 480, 2).padStart(7)} kB │ gzip: ${random.decimal(0, 130, 2).padStart(6)} kB`,
    );
  }
  lines.push(
    "",
    "(!) Some chunks are larger than 500 kB after minification. Consider:",
    "- Using dynamic import() to code-split the application",
    "- Adjust chunk size limit for this warning via build.chunkSizeWarningLimit.",
    `✓ built in ${random.decimal(6, 30, 2)}s`,
  );
  return lines.join("\n");
}

const PACKAGES = [
  "left-align",
  "tiny-glob-x",
  "ansi-paint",
  "fastq-lite",
  "yaml-lite",
  "semver-kit",
  "retry-loop",
  "json-walk",
  "http-agent-x",
  "date-parts",
  "stream-join",
  "path-match",
  "lru-small",
  "uuid-short",
  "mime-map",
] as const;

export function npmInstall(random: Random, count: number): string {
  const lines: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const name = random.pick(PACKAGES);
    const version = `${random.int(0, 9)}.${random.int(0, 30)}.${random.int(0, 9)}`;
    if (random.chance(0.3)) {
      lines.push(
        `npm warn deprecated ${name}@${version}: ${random.pick(["this package is no longer supported", "please upgrade to version 7 or higher", "use the platform's native implementation instead"])}`,
      );
    } else {
      lines.push(
        `npm http fetch GET 200 https://registry.packages.example/${name}/-/${name}-${version}.tgz ${random.int(8, 1900)}ms (cache ${random.pick(["hit", "miss", "revalidated"])})`,
      );
    }
  }
  lines.push(
    "",
    `added ${random.int(200, 900)} packages, and audited ${random.int(901, 1400)} packages in ${random.int(9, 70)}s`,
    "",
    `${random.int(20, 190)} packages are looking for funding`,
    "  run `npm fund` for details",
    "",
    `${random.int(2, 6)} moderate severity vulnerabilities`,
    "",
    "To address all issues, run:",
    "  npm audit fix",
    "",
    "Run `npm audit` for details.",
  );
  return lines.join("\n");
}

export function pipInstall(random: Random, count: number): string {
  const lines: string[] = [];
  const names = random
    .sample([...PACKAGES, ...MODULES, ...ENTITIES], count)
    .map((name) => name.replaceAll("-", "_"));
  const installed: string[] = [];
  for (const name of names) {
    const version = `${random.int(0, 6)}.${random.int(0, 20)}.${random.int(0, 9)}`;
    installed.push(`${name}-${version}`);
    lines.push(
      `Collecting ${name}>=${version.slice(0, 1)}.0 (from -r requirements.txt (line ${random.int(1, 60)}))`,
    );
    lines.push(
      random.chance(0.3)
        ? `  Using cached ${name}-${version}-py3-none-any.whl.metadata (${random.decimal(1, 9, 1)} kB)`
        : `  Downloading ${name}-${version}-cp312-cp312-manylinux_2_17_x86_64.whl (${random.int(12, 990)} kB)`,
    );
    if (random.chance(0.4))
      lines.push(
        `     ${"━".repeat(40)} ${random.int(100, 999)}.${random.int(0, 9)}/${random.int(100, 999)}.0 kB ${random.decimal(1, 30, 1)} MB/s eta 0:00:00`,
      );
    if (random.chance(0.3))
      lines.push(
        `Requirement already satisfied: ${random.pick(PACKAGES)}<3 in ./.venv/lib/python3.12/site-packages (from ${name})`,
      );
  }
  lines.push(
    `Installing collected packages: ${names.join(", ")}`,
    `Successfully installed ${installed.join(" ")}`,
    "",
    "[notice] A new release of pip is available: 24.2 -> 25.1",
    "[notice] To update, run: pip install --upgrade pip",
  );
  return lines.join("\n");
}

/** Polling output: long runs of lines equal apart from a clock or counter. */
export function statusPolling(random: Random, count: number): string {
  const release = `harbor-tracking-${random.hex(6)}`;
  const lines = [`Release "${release}" is being upgraded.`];
  let ready = 0;
  for (let index = 0; index < count; index += 1) {
    if (random.chance(0.12)) ready += 1;
    lines.push(
      `${timestamp(index * 5000).slice(11, 19)} Waiting for deployment "${release}" rollout to finish: ${ready} of 8 updated replicas are available...`,
    );
    if (random.chance(0.05))
      lines.push(
        `Warning: BackOff restarting failed container web in pod ${release}-${random.token(5).toLowerCase()}`,
      );
  }
  lines.push(`deployment "${release}" successfully rolled out`);
  return lines.join("\n");
}

/** Exact duplicates in runs, which run-length collapsing handles. */
export function identicalRuns(random: Random, runs: number): string {
  const lines: string[] = [];
  for (let run = 0; run < runs; run += 1) {
    lines.push(
      `[watch] change detected in src/${random.pick(MODULES)}/${random.pick(ENTITIES)}.ts`,
    );
    const text = random.pick([
      "waiting for lock on .harbor/cache",
      "retrying connection to redis://localhost:6379",
      "still compiling, 1 task remaining",
    ]);
    for (let index = random.int(3, 26); index > 0; index -= 1)
      lines.push(`[watch] ${text}`);
    lines.push(`[watch] rebuilt in ${random.int(80, 3200)}ms`);
  }
  return lines.join("\n");
}

export function serverLog(random: Random, count: number, noisy: boolean): string {
  let at = 0;
  const lines: string[] = [];
  for (let index = 0; index < count; index += 1) {
    at += random.int(4, 3800);
    const level = noisy
      ? random.pick(["INFO", "WARN", "WARN", "ERROR"])
      : random.pick(["INFO", "INFO", "INFO", "INFO", "DEBUG", "WARN"]);
    const module = random.pick(MODULES);
    const prefix = `${timestamp(at).replace("T", " ").replace("Z", "")} ${level.padEnd(5)} [${module}] `;
    if (level === "ERROR") {
      const entity = random.pick(ENTITIES);
      lines.push(
        `${prefix}${random.pick(VERBS)}${capitalize(entity)} failed: ${random.pick(["connection reset by peer", "deadlock detected", "upstream returned 502", "duplicate key value violates unique constraint"])} (trace=${random.hex(16)})`,
      );
      if (random.chance(0.4))
        lines.push(
          `    at ${capitalize(entity)}Repository.${random.pick(VERBS)} (/app/dist/${module}/${entity}.js:${random.int(10, 400)}:${random.int(3, 40)})`,
          `    at async handle (/app/dist/http/router.js:88:20)`,
        );
    } else if (level === "WARN") {
      lines.push(
        `${prefix}${random.pick(["slow query", "retry scheduled", "rate limit near", "clock skew detected"])} ${random.pick(ENTITIES)}=${random.int(100, 9999)} took=${random.int(300, 9000)}ms`,
      );
    } else {
      lines.push(
        `${prefix}${random.pick(["GET", "POST", "PATCH"])} /v2/${random.pick(ENTITIES)}s/${random.int(100, 9999)} ${random.pick([200, 200, 200, 201, 304])} ${random.int(2, 480)}ms`,
      );
    }
  }
  return lines.join("\n");
}

export function dockerBuild(random: Random, steps: number): string {
  const lines = ['#0 building with "default" instance using docker driver', ""];
  for (let step = 1; step <= steps; step += 1) {
    lines.push(
      `#${step} [${random.pick(["build", "deps", "runtime"])} ${step}/${steps}] ${random.pick(["RUN npm ci --omit=dev", "COPY . .", "RUN apt-get update && apt-get install -y curl", "WORKDIR /app", "RUN npm run build"])}`,
    );
    let elapsed = 0;
    for (let line = random.int(0, 9); line > 0; line -= 1) {
      elapsed += random.int(1, 40);
      lines.push(
        `#${step} ${Math.floor(elapsed / 10)}.${elapsed % 10}${random.int(10, 99)} ${random
          .pick([
            "Get:%d http://deb.mirror.example/debian bookworm/main amd64 Packages [%d kB]",
            "Unpacking lib%d (%d-1) ...",
            "Selecting previously unselected package lib%d-%d.",
          ])
          .replace("%d", String(random.int(1, 90)))
          .replace("%d", String(random.int(10, 9000)))}`,
      );
    }
    lines.push(
      random.chance(0.3)
        ? `#${step} CACHED`
        : `#${step} DONE ${random.decimal(0, 40, 1)}s`,
      "",
    );
  }
  return lines.join("\n");
}
