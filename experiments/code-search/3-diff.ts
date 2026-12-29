/**
 * Experiment 3: unified git diffs. Uses real commits of this repository plus a synthetic
 * rename. Validators: the `+`/`-` lines and file names must be unchanged, and a variant
 * counts as lossless only when a decoder restores the exact diff.
 */
import { describe, git, latency, ratio, readTree, reduction, row } from "./lib.js";

const LOCK_FILE =
  /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|.*\.min\.js)$/;

interface Section {
  readonly path: string;
  readonly lines: string[];
}

function sections(diff: string): Section[] {
  const result: Section[] = [];
  for (const line of diff.split("\n")) {
    const match = /^diff --git a\/(.+) b\/.+$/.exec(line);
    if (match) result.push({ path: match[1] ?? "", lines: [] });
    result.at(-1)?.lines.push(line);
  }
  return result;
}

const join = (parts: readonly Section[]): string =>
  parts.flatMap(({ lines }) => lines).join("\n");

/** `---`/`+++` repeat the path of a plain modification; drop them. */
function dropFileLines(diff: string): string {
  return join(
    sections(diff).map(({ path, lines }) => ({
      path,
      lines: lines.filter(
        (line, at) =>
          !(at < 6 && line === `--- a/${path}` && lines[at + 1] === `+++ b/${path}`) &&
          !(at < 7 && line === `+++ b/${path}` && lines[at - 1] === `--- a/${path}`),
      ),
    })),
  );
}

function restoreFileLines(diff: string): string {
  return join(
    sections(diff).map(({ path, lines }) => {
      const hunk = lines.findIndex((line) => line.startsWith("@@ "));
      if (hunk < 0 || lines[hunk - 1]?.startsWith("+++ ")) return { path, lines };
      return { path, lines: lines.toSpliced(hunk, 0, `--- a/${path}`, `+++ b/${path}`) };
    }),
  );
}

const dropIndex = (diff: string): string =>
  diff.replace(/^index [0-9a-f]+\.\.[0-9a-f]+(?: \d+)?\n/gm, "");

/** Rewrites every hunk with at most `keep` context lines around a change. */
function reduceContext(diff: string, keep: number): string {
  return join(
    sections(diff).map(({ path, lines }) => {
      const out: string[] = [];
      let oldLine = 0;
      let newLine = 0;
      const changed = lines.map(
        (line, at) => /^[+-]/.test(line) && !/^(?:---|\+\+\+) [ab/]/.test(line) && at > 2,
      );
      let open = false;
      lines.forEach((line, at) => {
        const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if (header) {
          oldLine = Number(header[1]);
          newLine = Number(header[2]);
          open = false;
          return;
        }
        if (newLine === 0 && oldLine === 0) {
          out.push(line);
          return;
        }
        if (changed.slice(Math.max(0, at - keep), at + keep + 1).includes(true)) {
          if (!open) out.push(`@@ -${String(oldLine)} +${String(newLine)} @@`);
          out.push(line);
          open = true;
        } else {
          open = false;
        }
        if (!line.startsWith("+")) oldLine += 1;
        if (!line.startsWith("-")) newLine += 1;
      });
      return { path, lines: out };
    }),
  );
}

function elideLockFiles(diff: string): string {
  return join(
    sections(diff).map(({ path, lines }) => {
      const hunk = lines.findIndex((line) => line.startsWith("@@ "));
      if (!LOCK_FILE.test(path) || hunk < 0) return { path, lines };
      const body = lines.slice(hunk);
      const count = (mark: string): string =>
        String(body.filter((line) => line.startsWith(mark)).length);
      const note = `[${count("+")} added and ${count("-")} removed lines omitted]`;
      return { path, lines: [...lines.slice(0, hunk), note] };
    }),
  );
}

const changes = (diff: string): string =>
  sections(diff)
    .flatMap(({ path, lines }) => [
      path,
      ...lines.filter((line) => /^[+-]/.test(line) && !/^(?:---|\+\+\+) /.test(line)),
    ])
    .join("\n");
const contextLines = (diff: string): number =>
  diff.split("\n").filter((line) => line.startsWith(" ")).length;

const commits =
  git("log", "--no-merges", "--format=%h", "-60", "--", "src", "test")
    ?.trim()
    .split("\n") ?? [];
const diffs = commits
  .map((commit) => git("show", "--format=", commit)?.trimEnd() ?? "")
  .filter((diff) => diff.length > 1000 && diff.length < 150_000);

console.log(`Diffs of ${String(diffs.length)} commits`);
const variants: [string, (diff: string) => string, ((diff: string) => string)?][] = [
  ["drop ---/+++ that repeat the path", dropFileLines, restoreFileLines],
  ["drop index lines", dropIndex],
  ["1 context line", (diff) => reduceContext(diff, 1)],
  ["no context lines", (diff) => reduceContext(diff, 0)],
];
for (const [name, encode, decode] of variants) {
  const results = diffs.map((diff) => ({ diff, result: encode(diff) }));
  const same = results.filter(({ diff, result }) => changes(diff) === changes(result));
  const restored = results.filter(({ diff, result }) => decode?.(result) === diff).length;
  const kept = results.reduce((sum, { result }) => sum + contextLines(result), 0);
  const all = diffs.reduce((sum, diff) => sum + contextLines(diff), 0);
  row(name, describe(results.map(({ diff, result }) => reduction(diff, result))));
  row(
    "",
    `restored ${String(restored)}/${String(diffs.length)}, changes kept ${String(same.length)}/${String(diffs.length)}, context ${ratio(kept, all)}`,
  );
}

const lockCommits =
  git("log", "--no-merges", "--format=%h", "--", "package-lock.json")
    ?.trim()
    .split("\n") ?? [];
const lockDiffs = lockCommits.map(
  (commit) => git("show", "--format=", commit)?.trimEnd() ?? "",
);
row(
  "omit lock file hunks (commits with a lock file)",
  describe(lockDiffs.map((diff) => reduction(diff, elideLockFiles(diff)))),
);

const renames = readTree("src/providers", [".ts"]).map(({ path, text }) => {
  const target = path.replace("src/providers/", "src/upstream/");
  const lines = text.trimEnd().split("\n");
  const count = String(lines.length);
  const without = [
    `diff --git a/${path} b/${path}`,
    "deleted file mode 100644",
    "index 1111111..0000000",
    `--- a/${path}`,
    "+++ /dev/null",
    `@@ -1,${count} +0,0 @@`,
    ...lines.map((line) => `-${line}`),
    `diff --git a/${target} b/${target}`,
    "new file mode 100644",
    "index 0000000..1111111",
    "--- /dev/null",
    `+++ b/${target}`,
    `@@ -0,0 +1,${count} @@`,
    ...lines.map((line) => `+${line}`),
  ].join("\n");
  const detected = [
    `diff --git a/${path} b/${target}`,
    "similarity index 100%",
    `rename from ${path}`,
    `rename to ${target}`,
  ].join("\n");
  return { without, detected };
});
row(
  "pure rename printed as delete + add",
  describe(renames.map(({ without, detected }) => reduction(without, detected))),
);

const largest = diffs.reduce((a, b) => (a.length > b.length ? a : b), "");
row("latency (context)", `${latency(() => reduceContext(largest, 1)).toFixed(2)} ms`);
