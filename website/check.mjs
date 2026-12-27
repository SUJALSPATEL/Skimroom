/**
 * Checks a build before it goes online: `node check.mjs`. It builds the site twice, once as a
 * production build and once as a preview, and compares the pages with each other and with the
 * repository. `node check.mjs --live <url>` checks a deployed site, including external links.
 */
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { build } from "./build.mjs";
import { pages, release } from "./site.config.mjs";

const problems = [];
const expect = (ok, message) => ok || problems.push(message);
const all = (html, pattern) => [...html.matchAll(pattern)].map((match) => match[1]);
const one = (html, pattern) => all(html, pattern)[0];
const root = import.meta.dirname;

function checkPages(dir, site, indexable) {
  expect(site.indexable === indexable, `${dir}: indexable is ${site.indexable}`);
  const html = Object.fromEntries(
    pages.map(({ path, file }) => [
      path,
      readFileSync(join(dir, `${file}.html`), "utf8"),
    ]),
  );
  const seen = new Map();
  for (const [path, page] of Object.entries(html)) {
    const title = one(page, /<title>([^<]+)<\/title>/g) ?? "";
    const description = one(page, /<meta name="description" content="([^"]+)"/g) ?? "";
    for (const text of [title, description, one(page, /<h1[^>]*>([\s\S]*?)<\/h1>/g)]) {
      expect(
        text && !seen.has(text),
        `${path}: "${text}" is missing or also on ${seen.get(text)}`,
      );
      seen.set(text, path);
    }
    expect(
      title.length >= 20 && title.length <= 65,
      `${path}: title has ${title.length} characters`,
    );
    expect(
      description.length >= 110 && description.length <= 165,
      `${path}: description has ${description.length} characters`,
    );
    expect(all(page, /(<h1)/g).length === 1, `${path}: needs exactly one h1`);
    let level = 1;
    for (const next of all(page.split("<main")[1], /<h([1-6])/g).map(Number)) {
      expect(next <= level + 1, `${path}: heading jumps from h${level} to h${next}`);
      level = next;
    }
    expect(
      one(page, /<link rel="canonical" href="([^"]+)"/g) === site.url + path,
      `${path}: wrong canonical address`,
    );
    const robots = one(page, /<meta name="robots" content="([^"]+)"/g);
    expect(
      robots === (site.indexable ? "index, follow" : "noindex"),
      `${path}: robots is "${robots}"`,
    );
    for (const name of ["og:title", "og:description", "og:url", "og:image"]) {
      expect(page.includes(`property="${name}"`), `${path}: missing ${name}`);
    }
    const data = JSON.parse(
      one(page, /<script type="application\/ld\+json">(.*?)<\/script>/g),
    );
    expect(
      !/rating|review|download|offers/i.test(JSON.stringify(data)),
      `${path}: unproven data`,
    );

    for (const image of all(page, /<img ([^>]+)>/g)) {
      expect(
        (one(image, /alt="([^"]*)"/g) ?? "").length > 20,
        `${path}: image without a useful alt`,
      );
      expect(/width="\d+" height="\d+"/.test(image), `${path}: image without a size`);
      expect(
        existsSync(join(dir, one(image, /src="([^"]+)"/g))),
        `${path}: image file is missing`,
      );
    }
    const ids = all(page, / id="([^"]+)"/g);
    expect(new Set(ids).size === ids.length, `${path}: repeated id`);
    for (const href of all(page, /<(?:a|link) [^>]*?href="([^"]+)"/g)) {
      if (/^https?:/.test(href)) continue;
      const [target, anchor] = href.split("#");
      const goal = target || path;
      if (html[goal]) {
        expect(
          !anchor || html[goal].includes(` id="${anchor}"`),
          `${path}: dead link ${href}`,
        );
      } else {
        expect(existsSync(join(dir, goal)), `${path}: dead link ${href}`);
      }
    }
    for (const { path: other } of pages) {
      expect(page.includes(`href="${other}"`), `${path}: does not link to ${other}`);
    }
    expect(!/\{\{|undefined|\[object/.test(page), `${path}: unfilled placeholder`);
    expect(
      page.includes("not on npm yet") ? !release.onNpm : true,
      `${path}: outdated npm notice`,
    );
  }

  const missing = readFileSync(join(dir, "404.html"), "utf8");
  expect(missing.includes('content="noindex"'), "404: must be noindex");
  const locations = all(
    readFileSync(join(dir, "sitemap.xml"), "utf8"),
    /<loc>([^<]+)<\/loc>/g,
  );
  expect(
    locations.join() === pages.map(({ path }) => site.url + path).join(),
    "sitemap: must list exactly the public pages",
  );
  const robots = readFileSync(join(dir, "robots.txt"), "utf8");
  expect(!/^Disallow: *\S/m.test(robots), "robots.txt: blocks pages");
  expect(
    robots.includes("Sitemap:") === site.indexable,
    "robots.txt: sitemap only in production",
  );

  const text = readdirSync(dir, { recursive: true })
    .map((name) => join(dir, name))
    .filter(
      (name) => statSync(name).isFile() && /\.(html|css|js|txt|xml|svg)$/.test(name),
    )
    .map((name) => readFileSync(name, "utf8"))
    .join("\n");
  const secret =
    /npm_[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9-]{20,}|AIza[\w-]{30,}|-----BEGIN|[\w.]+@(?!alpha)[\w-]+\.(?:com|org|in)\b|C:\\Users|\/Users\/|\/home\//;
  expect(
    !secret.test(text),
    `possible secret or private value: ${secret.exec(text)?.[0].slice(0, 12)}`,
  );
}

/** The site repeats facts from the repository. This finds copies that have gone stale. */
function checkFacts() {
  const repo = (name) =>
    readFileSync(join(root, "..", name), "utf8").replaceAll("\r\n", "\n");
  const own = (name) =>
    readFileSync(join(root, "content", name), "utf8").replaceAll("\r\n", "\n");
  expect(
    own("changelog.md") === repo("CHANGELOG.md"),
    "content/changelog.md differs from CHANGELOG.md",
  );
  expect(
    JSON.parse(repo("package.json")).version === release.version,
    "release.version is outdated",
  );
  const measured = repo("docs/benchmarks.md");
  const rows = JSON.parse(own("benchmark-results.json"));
  for (const { id, original, sent } of rows) {
    const row = new RegExp(
      `\\| \`${id}\` +\\| +${original.toLocaleString("en-US")} \\| +${sent.toLocaleString("en-US")} \\|`,
    );
    expect(row.test(measured), `benchmark ${id} differs from docs/benchmarks.md`);
  }
  expect(rows.length === 30, "benchmarks: expected all 30 results");
  for (const [file, size] of [
    ["sample-original.txt", 2311],
    ["sample-sent.txt", 750],
  ]) {
    expect(
      Buffer.byteLength(own(file)) === size,
      `${file}: size on the start page is wrong`,
    );
  }
}

async function checkLive(base) {
  const get = (url) =>
    fetch(url, {
      redirect: "manual",
      headers: { "user-agent": "Mozilla/5.0 (compatible; link check)" },
    });
  const external = new Set();
  for (const { path } of pages) {
    const response = await get(base + path);
    expect(response.status === 200, `${path}: HTTP ${response.status}`);
    const html = await response.text();
    for (const url of all(html, /<a [^>]*?href="(https?:[^"]+)"/g)) external.add(url);
    console.log(
      `${response.status} ${path}  ${one(html, /<link rel="canonical" href="([^"]+)"/g)}  ${one(html, /<meta name="robots" content="([^"]+)"/g)}  header: ${response.headers.get("x-robots-tag") ?? "none"}`,
    );
  }
  for (const path of ["/robots.txt", "/sitemap.xml", "/og.png", "/favicon.svg"]) {
    expect((await get(base + path)).status === 200, `${path}: not served`);
  }
  expect(
    (await get(`${base}/no-such-page`)).status === 404,
    "unknown pages must return 404",
  );
  for (const url of external) {
    const { status } = await get(url).catch(() => ({ status: "no answer" }));
    console.log(`${status} ${url}`);
    // npmjs.com answers scripts with 403, so ask its registry about the package instead.
    if (url.includes("npmjs.com") && status === 403) {
      expect(
        (await get("https://registry.npmjs.org/skimroom")).status === 200,
        `${url}: no package`,
      );
    } else {
      expect(status === 200, `${url}: ${status}`);
    }
  }
}

const live = process.argv.indexOf("--live");
if (live > 0) {
  await checkLive(process.argv[live + 1].replace(/\/$/, ""));
} else {
  const dir = mkdtempSync(join(tmpdir(), "skimroom-site-"));
  try {
    const host = { VERCEL_PROJECT_PRODUCTION_URL: "example.test" };
    checkPages(
      join(dir, "live"),
      build(join(dir, "live"), { ...host, VERCEL_ENV: "production" }),
      true,
    );
    checkPages(
      join(dir, "draft"),
      build(join(dir, "draft"), { ...host, VERCEL_ENV: "preview" }),
      false,
    );
    checkFacts();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
if (problems.length > 0) {
  console.error(problems.map((problem) => `- ${problem}`).join("\n"));
  process.exit(1);
}
console.log("All website checks passed.");
