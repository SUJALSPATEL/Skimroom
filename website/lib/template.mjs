import { links, pages } from "../site.config.mjs";
import { escapeHtml } from "./markdown.mjs";

const mark = `<svg class="mark" viewBox="0 0 32 32" width="28" height="28" aria-hidden="true"><path fill="#ffc83d" d="M3 7h12v18H3a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1z"/><path fill="#3b36c9" d="M17 7h12a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H17z"/><path stroke="#16143a" stroke-width="1.6" stroke-dasharray="2 2.4" d="M16 6v20"/></svg>`;

const navLinks = (current, items) =>
  items
    .map(
      ({ path, nav }) =>
        `<li><a href="${path}"${path === current ? ' aria-current="page"' : ""}>${nav}</a></li>`,
    )
    .join("");

/** Only facts that can be checked: no ratings, downloads, or offers. */
function structuredData({ page, meta, site }) {
  const home = `${site.url}/`;
  const graph =
    page.path === "/"
      ? [
          { "@type": "WebSite", "@id": `${home}#website`, name: "Skimroom", url: home },
          {
            "@type": "SoftwareSourceCode",
            name: "Skimroom",
            description: meta.description,
            url: home,
            codeRepository: links.github,
            programmingLanguage: "TypeScript",
            runtimePlatform: "Node.js 22 or later",
            license: "https://opensource.org/license/mit",
            author: { "@type": "Person", name: "Sujal Patel", url: links.author },
          },
        ]
      : [
          {
            "@type": "BreadcrumbList",
            itemListElement: [
              { "@type": "ListItem", position: 1, name: "Skimroom", item: home },
              {
                "@type": "ListItem",
                position: 2,
                name: page.nav,
                item: site.url + page.path,
              },
            ],
          },
        ];
  return JSON.stringify({ "@context": "https://schema.org", "@graph": graph }).replaceAll(
    "<",
    "\\u003c",
  );
}

export function renderPage({ page, meta, body, site }) {
  const canonical = `${site.url}${page.path}`;
  const indexable = site.indexable && !page.hidden;
  const sections = [...body.matchAll(/<h2 id="([^"]+)"[^>]*>([\s\S]*?)<\/h2>/g)];
  const isHome = page.path === "/";
  const contents =
    isHome || page.hidden
      ? ""
      : `<nav class="contents" aria-labelledby="contents-title"><p id="contents-title">On this page</p><ul>${sections
          .map(
            ([, id, text]) =>
              `<li><a href="#${id}">${text.replace(/<[^>]+>/g, "")}</a></li>`,
          )
          .join("")}</ul></nav>`;
  const main = isHome
    ? body
    : `<header class="masthead"><div class="wrap"><h1>${meta.h1}</h1><p>${meta.lead}</p></div></header>
<div class="wrap page${contents ? "" : " page-single"}">${contents}<div class="prose">${body}</div></div>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(meta.title)}</title>
<meta name="description" content="${escapeHtml(meta.description)}">
<meta name="robots" content="${indexable ? "index, follow" : "noindex"}">
${page.hidden ? "" : `<link rel="canonical" href="${canonical}">`}
<meta property="og:type" content="website">
<meta property="og:site_name" content="Skimroom">
<meta property="og:title" content="${escapeHtml(meta.title)}">
<meta property="og:description" content="${escapeHtml(meta.description)}">
<meta property="og:url" content="${canonical}">
<meta property="og:image" content="${site.url}/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Skimroom: see what your coding agent sends. Shorten long logs and keep every line.">
<meta name="twitter:card" content="summary_large_image">
<meta name="theme-color" content="#b9c0ff">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/favicon-96.png" type="image/png" sizes="96x96">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="preload" href="/fonts/figtree.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/site.css">
<script src="/site.js" defer></script>
${page.hidden ? "" : `<script type="application/ld+json">${structuredData({ page, meta, site })}</script>`}
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="bar"><div class="wrap">
<a class="brand" href="/">${mark}Skimroom</a>
<nav class="nav" aria-label="Main"><ul>${navLinks(page.path, pages.slice(1, 7))}<li><a href="${links.github}">GitHub</a></li></ul></nav>
<details class="menu"><summary>Menu</summary><nav aria-label="Main, small screens"><ul>${navLinks(page.path, pages.slice(1))}<li><a href="${links.github}">GitHub</a></li></ul></nav></details>
</div></header>
<main id="main">
${main}
</main>
<footer class="foot"><div class="wrap">
<div><a class="brand" href="/">${mark}Skimroom</a><p>Public alpha. Open source under the MIT license. Not affiliated with Anthropic, OpenAI, or Google.</p></div>
<nav aria-label="Pages"><ul>${navLinks(page.path, pages)}</ul></nav>
<nav aria-label="Project"><ul><li><a href="${links.github}">Source on GitHub</a></li><li><a href="${links.npm}">Package on npm</a></li><li><a href="${links.issues}">Report a problem</a></li><li><a href="${links.author}">Made by Sujal Patel</a></li></ul></nav>
</div></footer>
</body>
</html>
`;
}
