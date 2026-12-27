/** Serves a build locally with the same clean URLs as production: node preview.mjs [dir] [port] */
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";

const [dir = "dist", port = "4173"] = process.argv.slice(2);
const root = resolve(import.meta.dirname, dir);
const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml",
  ".woff2": "font/woff2",
};

// The same security headers as production, so a blocked script or style shows up here first.
const { headers } = JSON.parse(
  readFileSync(join(import.meta.dirname, "vercel.json"), "utf8"),
);
const common = Object.fromEntries(
  headers[0].headers.map(({ key, value }) => [key, value]),
);

createServer(async (request, response) => {
  const { pathname } = new URL(request.url ?? "/", "http://localhost");
  const name =
    pathname === "/" ? "/index.html" : extname(pathname) ? pathname : `${pathname}.html`;
  const file = normalize(join(root, name));
  const send = async (status, path) => {
    const body = await readFile(path);
    response.writeHead(status, {
      ...common,
      "content-type": types[extname(path)] ?? "text/plain",
    });
    response.end(body);
  };
  try {
    if (!file.startsWith(root)) throw new Error("outside the site");
    await send(200, file);
  } catch {
    await send(404, join(root, "404.html"));
  }
}).listen(Number(port), "127.0.0.1", () => console.log(`http://127.0.0.1:${port}`));
