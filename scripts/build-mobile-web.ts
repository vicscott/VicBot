#!/usr/bin/env bun
/**
 * Builds the standalone web asset bundle (`mobile/www/`) for Capacitor Android & iOS apps.
 */

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const UI_DIR = join(ROOT, "ui");
const OUT_DIR = join(ROOT, "mobile", "www");
const VERSION = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;

console.log("==> Building VicBot mobile web bundle (mobile/www)...");
rmSync(OUT_DIR, { recursive: true, force: true });
mkdirSync(OUT_DIR, { recursive: true });

const built = await Bun.build({
  entrypoints: [join(UI_DIR, "main.ts")],
  outdir: OUT_DIR,
  target: "browser",
  minify: true,
  naming: "app.[ext]",
});

if (!built.success) {
  for (const log of built.logs) console.error(log);
  throw new Error("Failed to bundle ui/main.ts for mobile");
}

if (!existsSync(join(OUT_DIR, "app.css"))) throw new Error("Missing bundled feature styles");
cpSync(join(UI_DIR, "manifest.webmanifest"), join(OUT_DIR, "manifest.webmanifest"));
if (existsSync(join(UI_DIR, "icons"))) {
  cpSync(join(UI_DIR, "icons"), join(OUT_DIR, "icons"), { recursive: true });
}

let html = readFileSync(join(UI_DIR, "index.html"), "utf8");
html = html.replace(
  '<meta name="viewport"',
  `<meta name="vicbot-native" content="1" />\n    <meta name="vicbot-native-version" content="${VERSION}" />\n    <meta name="viewport"`,
);
html = html.replace(
  '<script type="module" src="./main.ts"></script>',
  '<link rel="stylesheet" href="./app.css" />\n    <script type="module" src="./app.js"></script>',
);
writeFileSync(join(OUT_DIR, "index.html"), html);

console.log(`✓ Built mobile web assets in ${OUT_DIR}`);
