/** Builds the site into dist/ (or --out <dir>). Node built-ins only. */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { escapeHtml, renderMarkdown } from "./lib/markdown.mjs";
import { renderPage } from "./lib/template.mjs";
import { links, pages, release, resolveSite } from "./site.config.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const read = (name) =>
  readFileSync(join(root, "content", name), "utf8").replaceAll("\r\n", "\n");

/** Splits `key: value` lines in the leading comment from the page body. */
function parse(source, file) {
  const match = /^<!--\n([\s\S]*?)\n-->\n/.exec(source);
  if (!match) throw new Error(`${file}: missing metadata comment`);
  const meta = Object.fromEntries(
    match[1].split("\n").map((line) => {
      const at = line.indexOf(":");
      return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
    }),
  );
  return { meta, body: source.slice(match[0].length) };
}

/** Wraps each line of the sample log, marking the lines that log-compaction left out. */
function sampleLog(name) {
  const lines = read(name).trimEnd().split("\n");
  const waiting = lines.flatMap((line, i) =>
    line.includes("waiting for database") ? [i] : [],
  );
  return lines
    .map((line, i) => {
      const dropped = name.includes("original") && i > waiting[0] && i < waiting.at(-1);
      const marker = line.startsWith("[skimroom:") || line.startsWith("[Skimroom");
      const kind = dropped ? ' class="dropped"' : marker ? ' class="marker"' : "";
      return `<span${kind}>${escapeHtml(line) || " "}</span>`;
    })
    .join("");
}

function fill(body) {
  const values = {
    ...links,
    version: release.version,
    previous: release.previous,
    changelog: () => renderMarkdown(read("changelog.md")),
    resultRows: () =>
      JSON.parse(read("benchmark-results.json"))
        .map(({ name, original, sent }) => {
          const change =
            sent === original
              ? "Unchanged"
              : `−${((1 - sent / original) * 100).toFixed(1)}%`;
          return `<tr${sent === original ? ' class="same"' : ""}><th scope="row">${escapeHtml(name)}</th><td>${original.toLocaleString("en-US")}</td><td>${sent.toLocaleString("en-US")}</td><td>${change}</td></tr>`;
        })
        .join("\n"),
    sampleSent: () => sampleLog("sample-sent.txt"),
    sampleOriginal: () => sampleLog("sample-original.txt"),
  };
  let heading = "";
  return body
    .replace(/<h[23][^>]*>([\s\S]*?)<\/h[23]>|<div class="table">/g, (match, text) => {
      if (text !== undefined) heading = text.replace(/<[^>]+>/g, "");
      // Wide tables scroll sideways on small screens, so the keyboard has to reach them.
      return text === undefined
        ? `<div class="table" tabindex="0" role="region" aria-label="Table: ${heading}">`
        : match;
    })
    .replace(/<pre(?= data-copy|>)/g, '<pre tabindex="0"') // long lines scroll too
    .replace(
      /\{\{#unreleased\}\}([\s\S]*?)\{\{\/unreleased\}\}/g,
      release.onNpm ? "" : "$1",
    )
    .replace(/\{\{(\w+)\}\}/g, (_, key) => {
      const value = values[key];
      if (value === undefined) throw new Error(`Unknown placeholder ${key}`);
      return typeof value === "function" ? value() : value;
    });
}

export function build(out, env = process.env) {
  const site = resolveSite(env);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  cpSync(join(root, "static"), out, { recursive: true });

  for (const page of [
    ...pages,
    { path: "/404", file: "404", nav: "Not found", hidden: true },
  ]) {
    const { meta, body } = parse(read(`${page.file}.html`), page.file);
    const html = renderPage({ page, meta, body: fill(body), site });
    writeFileSync(join(out, `${page.file}.html`), html);
  }

  const urls = pages.map(
    ({ path }) => `  <url><loc>${site.url}${path === "/" ? "/" : path}</loc></url>`,
  );
  writeFileSync(
    join(out, "sitemap.xml"),
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`,
  );
  // Previews stay crawlable on purpose: a crawler has to fetch a page to see its noindex.
  writeFileSync(
    join(out, "robots.txt"),
    `User-agent: *\nAllow: /\n${site.indexable ? `\nSitemap: ${site.url}/sitemap.xml\n` : ""}`,
  );
  return site;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const flag = process.argv.indexOf("--out");
  const site = build(flag > 0 ? process.argv[flag + 1] : join(root, "dist"));
  console.log(`Built for ${site.url} (${site.indexable ? "indexable" : "noindex"})`);
}
