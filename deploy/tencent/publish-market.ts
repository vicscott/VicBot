/**
 * Build the static marketplace directory served by Caddy.
 *
 * The catalog is deliberately data-only. Installing a pack still happens in the local VicBot
 * daemon, and no pack can ship executable code.
 */
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { digestPack, PACK_DIR, parsePack } from "../../src/market";
import type { MarketPack } from "../../src/types";

const out = process.argv[2];
if (!out) throw new Error("usage: bun deploy/tencent/publish-market.ts <output-dir>");

mkdirSync(join(out, "packs"), { recursive: true });
const packs: { pack: MarketPack; digest: string; source: string }[] = [];

for (const entry of readdirSync(PACK_DIR, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
  if (!entry.isDirectory()) continue;
  const source = join(PACK_DIR, entry.name, "pack.json");
  const pack = parsePack(JSON.parse(readFileSync(source, "utf8")));
  const destination = join(out, "packs", pack.id, "pack.json");
  mkdirSync(join(out, "packs", pack.id), { recursive: true });
  cpSync(source, destination);
  packs.push({ pack, digest: digestPack(pack), source: `packs/${pack.id}/pack.json` });
}

writeFileSync(
  join(out, "catalog.json"),
  `${JSON.stringify({ format: "vicbot.market/1", generatedAt: Date.now(), packs }, null, 2)}\n`,
);

const escape = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

const cards = packs
  .map(
    ({ pack }) => `<article>
  <h2>${escape(pack.name)}</h2>
  <p class="meta">${escape(pack.discipline)} · v${escape(pack.version)}</p>
  <p>${escape(pack.summary)}</p>
  <p class="tags">${pack.tags.slice(0, 8).map((tag) => `<span>${escape(tag)}</span>`).join(" ")}</p>
  <p><a href="packs/${encodeURIComponent(pack.id)}/pack.json">Open pack.json</a></p>
</article>`,
  )
  .join("\n");

writeFileSync(
  join(out, "index.html"),
  `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>VicBot domain packs</title>
  <style>
    :root { color-scheme: dark; font: 16px/1.55 ui-sans-serif, system-ui, sans-serif; background:#0f1115; color:#e8eaf0; }
    body { max-width: 900px; margin: 0 auto; padding: 48px 24px; }
    h1 { margin-bottom: 0.2em; } .lead, .meta { color:#a8afbf; }
    article { border:1px solid #2a3040; border-radius:12px; padding:18px 20px; margin:18px 0; background:#151922; }
    h2 { margin:0 0 .2em; font-size:1.15rem; } p { margin:.45em 0; }
    a { color:#8ab4ff; } .tags span { display:inline-block; border:1px solid #30384a; border-radius:999px; padding:1px 8px; margin:2px 4px 2px 0; font-size:.85rem; color:#c8cede; }
  </style>
</head>
<body>
  <h1>VicBot domain packs</h1>
  <p class="lead">Data-only packs. Download a pack.json and review it locally; nothing here runs code.</p>
  ${cards}
  <p class="lead"><a href="catalog.json">catalog.json</a></p>
</body>
</html>
`,
);

console.log(`wrote ${packs.length} packs to ${out}`);
