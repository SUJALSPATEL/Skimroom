#!/usr/bin/env node
// Copies the dashboard's static frontend assets into dist/ after tsc builds
// the compiled JS, so a published install has everything the dashboard
// server needs to serve the UI (tsc only emits .js from .ts; it never
// touches .html/.css/plain .js assets).
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const source = join(root, "src", "dashboard", "public");
const dest = join(root, "dist", "dashboard", "public");

if (!existsSync(source)) {
  console.error(`copy-dashboard-assets: source directory not found: ${source}`);
  process.exit(1);
}
mkdirSync(dest, { recursive: true });
cpSync(source, dest, { recursive: true });
console.log(`copy-dashboard-assets: copied ${source} -> ${dest}`);
