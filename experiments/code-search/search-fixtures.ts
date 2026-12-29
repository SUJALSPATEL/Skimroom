/** Search output in the shapes `rg -n`, `grep -rn` and file listings print. */
import { readTree, seeded, type SourceFile } from "./lib.js";

export interface PathStyle {
  readonly name: string;
  readonly render: (path: string) => string;
}

export const PATH_STYLES: readonly PathStyle[] = [
  { name: "relative", render: (path) => path },
  { name: "dot", render: (path) => `./${path}` },
  { name: "windows", render: (path) => path.replaceAll("/", "\\") },
  {
    name: "windows-absolute",
    render: (path) => `C:\\Users\\dev\\projects\\sample\\${path.replaceAll("/", "\\")}`,
  },
  { name: "posix-absolute", render: (path) => `/home/dev/projects/sample/${path}` },
];

const QUERIES: readonly RegExp[] = [
  /\bContentStore\b/,
  /\bthrow new\b/,
  /^export (?:interface|type)\b/,
  /\bawait\b/,
  /\bretain\b/i,
  /^import\b/,
  /\bError\b/,
  /\bBuffer\./,
  /https?:/,
  /process\.env/,
  /\breferences?\b.*:/,
  /createServer/,
];

/** What `rg -n [-C context] query` prints for these files. */
export function search(
  files: readonly SourceFile[],
  query: RegExp,
  context: number,
  style: PathStyle,
): string[] {
  const out: string[] = [];
  for (const file of files) {
    const name = style.render(file.path);
    const lines = file.text.split("\n");
    let last = -1;
    lines.forEach((line, index) => {
      if (!query.test(line)) return;
      const from = Math.max(last + 1, index - context, 0);
      if (context > 0 && out.length > 0 && (last < 0 || from > last + 1)) out.push("--");
      const to = Math.min(lines.length - 1, index + context);
      for (let at = from; at <= to; at += 1) {
        const text = lines[at] ?? "";
        const mark = query.test(text) ? ":" : "-";
        out.push(`${name}${mark}${String(at + 1)}${mark}${text}`);
      }
      last = Math.max(last, to);
    });
  }
  return out;
}

export interface Sample {
  readonly name: string;
  readonly text: string;
}

/** Coding agents cap search output, commonly at 250 lines. */
const HEAD_LIMIT = 250;

export function searchSamples(context: number): Sample[] {
  const files = readTree("src", [".ts"]);
  return QUERIES.flatMap((query, index) => {
    const style = PATH_STYLES[index % PATH_STYLES.length] ?? {
      name: "relative",
      render: (path: string) => path,
    };
    const lines = search(files, query, context, style).slice(0, HEAD_LIMIT);
    return lines.length < 5
      ? []
      : [{ name: `${query.source} [${style.name}]`, text: `${lines.join("\n")}\n` }];
  });
}

/** One path per line: sorted as a glob or `find` prints, or ordered by change time. */
export function pathListSamples(order: "sorted" | "shuffled"): Sample[] {
  const random = seeded(7);
  return ["src", "test", "docs", "website", "."].flatMap((dir) => {
    const files =
      dir === "."
        ? ["benchmark", "docs", "scripts", "src", "test"].flatMap((name) => tree(name))
        : tree(dir);
    if (order === "shuffled") files.sort(() => random() - 0.5);
    return PATH_STYLES.map((style) => ({
      name: `${dir} [${style.name}]`,
      text: `${files.map(style.render).join("\n")}\n`,
    }));
  });
}

function tree(dir: string): string[] {
  return readTree(dir, [".ts", ".md", ".js", ".mjs", ".css", ".html", ".json"]).map(
    (file) => file.path,
  );
}
