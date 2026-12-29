import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { relative, resolve } from "node:path";
import { COMPILED, HOME, ROOT, VERSION } from "./config";
import { escapeMarkers } from "./context/envelope";
import { localHostname, privateAddress } from "./retrieval";
import { db } from "./store";
import type { MarketEntry, MarketInstall, MarketOrigin, MarketPack, MarketProblem, MarketSelection, MarketSkill, MarketSource, MarketTool, MarketToolKind, MarketView, Task } from "./types";
import { normalizeUrl } from "./urls";
import { cosine, vectorize } from "./semantic";
import { BUNDLED_PACKS } from "./market-embedded";

export const PACK_DIR = resolve(ROOT, "packs");
export const USER_PACK_DIR = resolve(HOME, "packs");
export const MAX_PACK_BYTES = 128 * 1024;
const MAX_REMOTE_CATALOG_BYTES = 1024 * 1024;
const MAX_REMOTE_PACKS = 500;
const REMOTE_CATALOG_TTL_MS = 5 * 60_000;
const REMOTE_CATALOG_TIMEOUT_MS = 10_000;
const MAX_PACKS = 2;
const MAX_SKILLS = 2;
export const MAX_BLOCK_CHARS = 2600;
const MIN_PACK_SCORE = 0.1;
const MIN_SKILL_SCORE = 0.045;
const MIN_SECOND_SKILL_SCORE = 0.12;
const TOOL_KINDS: MarketToolKind[] = ["library", "cli", "service", "dataset", "other"];

export interface PackDir {
  dir: string;
  origin: MarketOrigin;
  base: string;
}

export interface Catalog {
  entries: MarketEntry[];
  problems: MarketProblem[];
}

interface RemoteEntry {
  pack: MarketPack;
  digest: string;
  source: string;
}

interface RemoteCatalog {
  url: string;
  entries: RemoteEntry[];
  problems: MarketProblem[];
  fetchedAt: number;
}

let remoteCatalog: RemoteCatalog | null = null;
let remotePending: Promise<void> | null = null;

export function remoteMarketUrl(): string {
  return (process.env.VICBOT_MARKET_URL ?? "").trim();
}

function remoteUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("VICBOT_MARKET_URL must be an absolute URL");
  }
  if (parsed.username || parsed.password) throw new Error("VICBOT_MARKET_URL cannot contain credentials");
  const allowHttp = process.env.VICBOT_MARKET_ALLOW_HTTP === "1";
  if (parsed.protocol !== "https:" && !(allowHttp && parsed.protocol === "http:")) {
    throw new Error("VICBOT_MARKET_URL must use https; set VICBOT_MARKET_ALLOW_HTTP=1 only for a trusted HTTP host");
  }
  return parsed;
}

/**
 * Fetch the optional read-only marketplace catalog. It is cached in memory, bounded, and never
 * executes a pack. A failed refresh keeps the last good entries visible while reporting the problem.
 */
export async function refreshRemoteMarket(force = false): Promise<void> {
  const raw = remoteMarketUrl();
  if (!raw) return;

  let url: URL;
  try {
    url = remoteUrl(raw);
  } catch (err) {
    remoteCatalog = { url: raw, entries: [], problems: [{ source: `remote:${raw}`, problem: (err as Error).message }], fetchedAt: Date.now() };
    return;
  }

  const now = Date.now();
  if (!force && remoteCatalog?.url === raw && now - remoteCatalog.fetchedAt < REMOTE_CATALOG_TTL_MS) return;
  if (remotePending) return remotePending;

  remotePending = (async () => {
    const problems: MarketProblem[] = [];
    const entries: RemoteEntry[] = [];
    try {
      const response = await fetch(url, {
        headers: { "user-agent": `VicBot/${VERSION}` },
        signal: AbortSignal.timeout(REMOTE_CATALOG_TIMEOUT_MS),
        redirect: "follow",
      });
      if (!response.ok) throw new Error(`catalog answered ${response.status}`);
      const text = await response.text();
      if (Buffer.byteLength(text) > MAX_REMOTE_CATALOG_BYTES) throw new Error(`catalog is larger than ${MAX_REMOTE_CATALOG_BYTES} bytes`);

      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw new Error("catalog is not valid JSON");
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("catalog must be an object");
      const document = body as { format?: unknown; packs?: unknown };
      if (document.format !== "vicbot.market/1") throw new Error('catalog format must be "vicbot.market/1"');
      if (!Array.isArray(document.packs)) throw new Error("catalog packs must be an array");
      if (document.packs.length > MAX_REMOTE_PACKS) throw new Error(`catalog has more than ${MAX_REMOTE_PACKS} packs`);

      const seen = new Set<string>();
      for (const [index, rawEntry] of document.packs.entries()) {
        const source = `remote:${url.href}#${index}`;
        try {
          if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) throw new Error("entry must be an object");
          const record = rawEntry as { pack?: unknown; digest?: unknown; source?: unknown };
          const pack = parsePack(record.pack ?? rawEntry);
          const digest = digestPack(pack);
          if (typeof record.digest !== "string" || !/^[0-9a-f]{64}$/.test(record.digest)) {
            throw new Error("entry must carry a lowercase SHA-256 digest");
          }
          if (record.digest !== digest) throw new Error("entry digest does not match its pack");
          if (seen.has(pack.id)) throw new Error(`duplicate pack id "${pack.id}" in catalog`);
          seen.add(pack.id);
          const label =
            typeof record.source === "string" && /^[A-Za-z0-9_./-]{1,200}$/.test(record.source)
              ? record.source
              : `packs/${pack.id}/pack.json`;
          entries.push({ pack, digest, source: `remote:${label}` });
        } catch (err) {
          problems.push({ source, problem: (err as Error).message });
        }
      }
      remoteCatalog = { url: raw, entries, problems, fetchedAt: Date.now() };
    } catch (err) {
      const prior = remoteCatalog;
      remoteCatalog = {
        url: raw,
        entries: prior?.url === raw ? prior.entries : [],
        problems: [{ source: `remote:${raw}`, problem: (err as Error).message }],
        fetchedAt: Date.now(),
      };
    } finally {
      remotePending = null;
    }
  })();
  return remotePending;
}

export function packDirs(): PackDir[] {
  return [
    { dir: PACK_DIR, origin: "bundled", base: ROOT },
    { dir: USER_PACK_DIR, origin: "local", base: HOME },
  ];
}

function text(value: unknown, field: string, max: number, min = 1): string {
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  const out = value.trim();
  if (out.length < min) throw new Error(`${field} is empty`);
  if (out.length > max) throw new Error(`${field} is longer than ${max} characters`);
  return out;
}

/** A label that becomes a prompt heading or list entry must not be able to start a new section. */
function line(value: unknown, field: string, max: number): string {
  const out = text(value, field, max);
  if (/[\r\n\u0085\u2028\u2029]/.test(out)) throw new Error(`${field} must be a single line`);
  return out;
}

function listOf<T>(value: unknown, field: string, maxItems: number, item: (v: unknown, path: string) => T, minItems = 0): T[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  if (value.length < minItems) throw new Error(`${field} needs at least ${minItems} item(s)`);
  if (value.length > maxItems) throw new Error(`${field} has more than ${maxItems} items`);
  return value.map((v, i) => item(v, `${field}[${i}]`));
}

function slug(value: unknown, field: string, min = 1): string {
  const s = text(value, field, 48, min);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(s)) throw new Error(`${field} must be lowercase letters, digits and hyphens`);
  return s;
}

function version(value: unknown): string {
  const s = text(value, "version", 32);
  if (!/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(s)) throw new Error("version must look like 1.2.3");
  return s;
}

/** Pack reading links are surfaced in the UI. Keep them public and normal; nothing is fetched. */
function readingUrl(value: unknown, field: string): string {
  const raw = text(value, field, 2000);
  if (raw.endsWith("…")) throw new Error(`${field} is truncated`);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${field} must be a public http(s) URL`);
  }
  if (parsed.username || parsed.password) throw new Error(`${field} cannot contain credentials`);
  const normalized = normalizeUrl(raw);
  if (!normalized) throw new Error(`${field} must be a public http(s) URL`);
  const u = new URL(normalized);
  if (u.port !== "" && u.port !== "80" && u.port !== "443") throw new Error(`${field} may only use ports 80 and 443`);
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (localHostname(host) || ((host.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(host)) && privateAddress(host))) {
    throw new Error(`${field} must not point at a local or private host`);
  }
  return normalized;
}

function unique(values: string[], what: string): string[] {
  const out = values.filter((v, i) => values.indexOf(v) === i);
  if (out.length !== values.length) throw new Error(`${what} contains duplicates`);
  return out;
}

function parseSkill(raw: unknown, field: string): MarketSkill {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${field} must be an object`);
  const s = raw as Record<string, unknown>;
  return {
    id: slug(s.id, `${field}.id`),
    name: line(s.name, `${field}.name`, 80),
    when: text(s.when, `${field}.when`, 300),
    keywords: listOf(s.keywords ?? [], `${field}.keywords`, 24, (v, p) => line(v, p, 40).toLowerCase()),
    steps: listOf(s.steps, `${field}.steps`, 8, (v, p) => text(v, p, 400), 1),
    guardrails: listOf(s.guardrails ?? [], `${field}.guardrails`, 6, (v, p) => text(v, p, 300)),
  };
}

function parseSource(raw: unknown, field: string): MarketSource {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${field} must be an object`);
  const s = raw as Record<string, unknown>;
  return { title: line(s.title, `${field}.title`, 200), url: readingUrl(s.url, `${field}.url`), why: text(s.why, `${field}.why`, 400) };
}

function parseTool(raw: unknown, field: string): MarketTool {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${field} must be an object`);
  const s = raw as Record<string, unknown>;
  const kind = text(s.kind, `${field}.kind`, 20) as MarketToolKind;
  if (!TOOL_KINDS.includes(kind)) throw new Error(`${field}.kind must be one of ${TOOL_KINDS.join(", ")}`);
  return {
    name: line(s.name, `${field}.name`, 80),
    kind,
    url: s.url === undefined || s.url === null || s.url === "" ? null : readingUrl(s.url, `${field}.url`),
    note: text(s.note, `${field}.note`, 300),
  };
}

/** Validate and normalize a pack document. Unknown fields are ignored; every known field is bounded. */
export function parsePack(raw: unknown): MarketPack {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("a pack must be a JSON object");
  const r = raw as Record<string, unknown>;
  if (r.format !== "vicbot.pack/1") throw new Error('format must be "vicbot.pack/1"');
  if (!r.persona || typeof r.persona !== "object" || Array.isArray(r.persona)) throw new Error("persona must be an object");
  const persona = r.persona as Record<string, unknown>;
  const skills = listOf(r.skills, "skills", 12, parseSkill, 1);
  unique(skills.map((s) => s.id), "skill ids");
  const tags = listOf(
    r.tags,
    "tags",
    24,
    (v, p) => {
      const tag = line(v, p, 40).toLowerCase();
      if (tag.length < 2) throw new Error(`${p} is shorter than 2 characters`);
      return tag;
    },
    1,
  );
  return {
    format: "vicbot.pack/1",
    id: slug(r.id, "id", 2),
    name: line(r.name, "name", 80),
    version: version(r.version),
    discipline: line(r.discipline, "discipline", 60),
    summary: text(r.summary, "summary", 600),
    tags: unique(tags, "tags"),
    persona: {
      title: line(persona.title, "persona.title", 120),
      guidance: listOf(persona.guidance, "persona.guidance", 8, (v, p) => text(v, p, 300), 1),
    },
    skills,
    sources: listOf(r.sources ?? [], "sources", 20, parseSource),
    tools: listOf(r.tools ?? [], "tools", 20, parseTool),
    cautions: listOf(r.cautions ?? [], "cautions", 8, (v, p) => text(v, p, 300)),
  };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function digestPack(pack: MarketPack): string {
  return createHash("sha256").update(canonical(pack)).digest("hex");
}

function sourceLabel(file: string, base: string, origin: MarketOrigin): string {
  const rel = relative(base, file).replaceAll("\\", "/");
  return `${origin}:${rel.startsWith("..") ? file.split(/[\\/]/).slice(-2).join("/") : rel}`;
}

interface PackFile {
  path: string;
  /** Present for a pack embedded in a compiled executable. */
  text?: string;
}

function packFiles(dir: string): PackFile[] {
  if (!existsSync(dir)) return [];
  const out: PackFile[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) {
      const file = resolve(dir, entry.name, "pack.json");
      if (existsSync(file)) out.push({ path: file });
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      out.push({ path: resolve(dir, entry.name) });
    }
  }
  return out;
}

/** Read every pack in the given directories. A broken local pack is reported, never fatal. */
export function loadCatalog(dirs: PackDir[] = packDirs()): Catalog {
  const entries: MarketEntry[] = [];
  const problems: MarketProblem[] = [];
  const seen = new Map<string, string>();
  for (const { dir, origin, base } of dirs) {
    let files: PackFile[];
    try {
      const onDisk = packFiles(dir);
      // A compiled executable has no checkout `packs/` directory; the same files are bundled text.
      files = onDisk.length === 0 && origin === "bundled" && COMPILED
        ? BUNDLED_PACKS.map((pack) => ({ path: resolve(dir, pack.name), text: pack.text }))
        : onDisk;
    } catch (err) {
      problems.push({ source: sourceLabel(dir, base, origin), problem: `could not read the pack directory: ${(err as Error).message}` });
      continue;
    }
    for (const file of files) {
      const source = sourceLabel(file.path, base, origin);
      let pack: MarketPack;
      try {
        let raw: string;
        if (file.text !== undefined) {
          if (Buffer.byteLength(file.text) > MAX_PACK_BYTES) throw new Error(`pack is larger than ${MAX_PACK_BYTES} bytes`);
          raw = file.text;
        } else {
          // lstat, not stat: a FIFO or device file reports size 0 and would otherwise pass the cap
          // and block forever in readFileSync. A symlink could also leave the pack directory.
          const stat = lstatSync(file.path);
          if (!stat.isFile()) throw new Error("pack must be a regular file, not a symlink or special file");
          if (stat.size > MAX_PACK_BYTES) throw new Error(`pack is larger than ${MAX_PACK_BYTES} bytes`);
          raw = readFileSync(file.path, "utf8");
        }
        let data: unknown;
        try {
          data = JSON.parse(raw);
        } catch {
          // Do not echo parser output: it can contain the first token of a private file.
          throw new Error("pack is not valid JSON");
        }
        pack = parsePack(data);
      } catch (err) {
        problems.push({ source, problem: (err as Error).message });
        continue;
      }
      const prior = seen.get(pack.id);
      if (prior) {
        problems.push({ source, problem: `duplicate pack id "${pack.id}"; ${prior} already supplies it` });
        continue;
      }
      seen.set(pack.id, source);
      entries.push({ pack, origin, source, digest: digestPack(pack), installed: null, updateAvailable: false, availableInCatalog: true });
    }
  }

  if (remoteCatalog && remoteCatalog.url === remoteMarketUrl()) {
    for (const entry of remoteCatalog.entries) {
      const prior = seen.get(entry.pack.id);
      // Bundled and explicitly installed local packs win over the same id in a remote mirror.
      if (prior) continue;
      seen.set(entry.pack.id, entry.source);
      entries.push({
        pack: entry.pack,
        origin: "remote",
        source: entry.source,
        digest: entry.digest,
        installed: null,
        updateAvailable: false,
        availableInCatalog: true,
      });
    }
    problems.push(...remoteCatalog.problems);
  }
  return { entries, problems };
}

/** Compose a view from a catalog and installed snapshots. Installed packs missing from the catalog stay listed. */
export function composeMarketView(entries: MarketEntry[], installs: MarketInstall[], q = "", discipline = "", problems: MarketProblem[] = []): MarketView {
  const byId = new Map(installs.map((i) => [i.pack.id, i]));
  const all = entries.map((e) => {
    const installed = byId.get(e.pack.id) ?? null;
    return { ...e, installed, updateAvailable: !!installed && installed.pack.version !== e.pack.version, availableInCatalog: true };
  });
  for (const install of installs) {
    if (all.some((e) => e.pack.id === install.pack.id)) continue;
    all.push({
      pack: install.pack,
      origin: install.origin,
      source: install.source,
      digest: install.digest,
      installed: install,
      updateAvailable: false,
      availableInCatalog: false,
    });
  }
  const needle = q.trim().toLowerCase();
  const disciplineKey = discipline.trim().toLowerCase();
  const packs = all
    .filter((e) => !disciplineKey || e.pack.discipline.toLowerCase() === disciplineKey)
    .filter((e) => !needle || haystack(e.pack).includes(needle))
    .sort((a, b) => Number(!!b.installed) - Number(!!a.installed) || a.pack.name.localeCompare(b.pack.name));
  const counts = new Map<string, number>();
  for (const e of all) counts.set(e.pack.discipline, (counts.get(e.pack.discipline) ?? 0) + 1);
  return {
    packs,
    disciplines: [...counts].sort((a, b) => a[0].localeCompare(b[0])).map(([name, count]) => ({ discipline: name, count })),
    installed: installs.length,
    enabled: installs.filter((i) => i.enabled).length,
    problems,
  };
}

function haystack(pack: MarketPack): string {
  return [pack.id, pack.name, pack.discipline, pack.summary, ...pack.tags, ...pack.skills.map((s) => `${s.name} ${s.when} ${s.keywords.join(" ")}`), ...pack.tools.map((t) => t.name), pack.persona.title]
    .join(" ")
    .toLowerCase();
}

export function marketView(q = "", discipline = ""): MarketView {
  const catalog = loadCatalog();
  return composeMarketView(catalog.entries, db().marketInstalls(), q, discipline, catalog.problems);
}

export function catalogEntry(id: string): MarketEntry | null {
  return loadCatalog().entries.find((e) => e.pack.id === id) ?? null;
}

/** Snapshot a catalog pack into the store. A reinstall preserves the enabled flag. */
export function installPack(id: string): MarketInstall {
  const entry = catalogEntry(id);
  if (!entry) throw new Error(`no pack "${id}" in the catalog`);
  const store = db();
  const prior = store.marketInstall(id);
  const now = Date.now();
  return store.putMarketInstall({
    pack: entry.pack,
    origin: entry.origin,
    source: entry.source,
    digest: entry.digest,
    enabled: prior?.enabled ?? true,
    installedAt: prior?.installedAt ?? now,
    updatedAt: now,
  });
}

export function removePack(id: string): boolean {
  return db().deleteMarketInstall(id);
}

export function setPackEnabled(id: string, enabled: boolean): MarketInstall | null {
  const store = db();
  const prior = store.marketInstall(id);
  if (!prior) return null;
  return store.putMarketInstall({ ...prior, enabled, updatedAt: Date.now() });
}

function normalizePhrase(s: string): string {
  return s
    .toLowerCase()
    .replace(/[-_/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const CJK_PHRASE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Word variants for a Latin phrase, so a plural request and a singular tag meet in the middle. */
function phraseVariants(phrase: string): string[] {
  const out = new Set([phrase]);
  if (!CJK_PHRASE.test(phrase)) {
    if (/[a-z]$/.test(phrase)) {
      out.add(`${phrase}s`);
      if (/(?:s|x|z|ch|sh)$/.test(phrase)) out.add(`${phrase}es`);
    }
    if (phrase.length >= 5 && phrase.endsWith("s") && !phrase.endsWith("ss")) out.add(phrase.slice(0, -1));
  }
  return [...out];
}

/**
 * A tag or keyword hit must be a real phrase, not a substring of another word. Without the
 * boundaries, "rna" matches "journal" and "power" matches "powerful". CJK stays substring-based
 * because those scripts do not put spaces between words.
 */
function phraseHit(text: string, raw: string): boolean {
  const phrase = normalizePhrase(raw);
  if (!phrase) return false;
  if (CJK_PHRASE.test(phrase)) return text.includes(phrase);
  return phraseVariants(phrase).some((candidate) => {
    const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?=$|[^\\p{L}\\p{N}])`, "u").test(text);
  });
}

function phraseHits(text: string, phrases: string[], weight: number, cap: number): number {
  let hits = 0;
  for (const phrase of phrases) {
    if (phraseHit(text, phrase)) hits += weight;
    if (hits >= cap) return cap;
  }
  return hits;
}

function indexText(pack: MarketPack): string {
  return [
    pack.id.replace(/-/g, " "),
    pack.name,
    pack.discipline,
    pack.summary,
    ...pack.tags,
    ...pack.tags,
    ...pack.skills.map((s) => `${s.name} ${s.when} ${s.keywords.join(" ")}`),
    ...pack.tools.map((t) => t.name),
    pack.persona.title,
    ...pack.persona.guidance,
  ].join(" ");
}

export function packScore(pack: MarketPack, text: string): number {
  const t = normalizePhrase(text);
  if (!t) return 0;
  let score = cosine(vectorize(text), vectorize(indexText(pack)));
  score += phraseHits(t, [pack.name, pack.id.replace(/-/g, " ")], 0.3, 0.6);
  score += phraseHits(t, pack.tags, 0.06, 0.3);
  return score;
}

/** A tag hit is the difference between "this is my field" and a generic word overlap. */
function domainSignal(pack: MarketPack, text: string): boolean {
  const t = normalizePhrase(text);
  return pack.tags.some((tag) => phraseHit(t, tag));
}

function skillIndex(skill: MarketSkill): string {
  return `${skill.name} ${skill.when} ${skill.keywords.join(" ")}`;
}

export function skillScore(skill: MarketSkill, text: string): number {
  const t = normalizePhrase(text);
  let score = cosine(vectorize(text), vectorize(skillIndex(skill)));
  score += phraseHits(t, [skill.name, ...skill.keywords], 0.1, 0.3);
  return score;
}

export function matchSkills(text: string, pack: MarketPack): MarketSkill[] {
  const ranked = pack.skills
    .map((skill) => ({ skill, score: skillScore(skill, text) }))
    .filter((x) => x.score >= MIN_SKILL_SCORE)
    .sort((a, b) => b.score - a.score || a.skill.id.localeCompare(b.skill.id));
  const out = ranked.slice(0, 1).map((x) => x.skill);
  const second = ranked[1];
  if (second && second.score >= MIN_SECOND_SKILL_SCORE && out.length < MAX_SKILLS) out.push(second.skill);
  return out;
}

/** Deterministic matching over enabled installs: at most two packs, each with at most two skills. */
export function matchPacks(text: string, installs: MarketInstall[]): { install: MarketInstall; skills: MarketSkill[]; score: number }[] {
  return installs
    .filter((i) => i.enabled)
    .map((install) => ({
      install,
      score: packScore(install.pack, text),
      signal: domainSignal(install.pack, text),
    }))
    .filter((x) => x.signal && x.score >= MIN_PACK_SCORE)
    .sort((a, b) => b.score - a.score || a.install.pack.id.localeCompare(b.install.pack.id))
    .slice(0, MAX_PACKS)
    .map((x) => ({ ...x, skills: matchSkills(text, x.install.pack) }));
}

/**
 * A legacy task has no semantic pack decision. It gets no automatic pack instead of a keyword guess:
 * production tasks receive `meta.packs` from `selectPacksSemantic`. This function remains only so
 * older callers and tests can name the retirement explicitly.
 */
export function pinPacks(_text: string): MarketSelection[] {
  return [];
}

function selectionsOf(task: Task): MarketSelection[] {
  const raw = task.meta.packs;
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is MarketSelection & {digest?:string} => !!x && typeof x === 'object' && typeof (x as MarketSelection).id === 'string')
      .slice(0, task.meta.readChoices===undefined?MAX_PACKS:parsed.length)
      .map((x) => ({
        id: x.id, ...(typeof x.digest==='string'?{digest:x.digest}:{}),
        version: typeof x.version === "string" ? x.version : "",
        skills: Array.isArray(x.skills) ? x.skills.filter((s): s is string => typeof s === "string") : [],
      }));
  } catch {
    return [];
  }
}

export interface ActivePack {
  install: MarketInstall;
  skills: MarketSkill[];
}

/** Resolve the packs pinned on a task against the current installs. Disabled or removed packs are skipped. */
export function activePacks(task: Task): ActivePack[] {
  const out: ActivePack[] = [];
  for (const sel of selectionsOf(task)) {
    const install = db().marketInstall(sel.id);
    if (!install || !install.enabled) continue;
    if(task.meta.readChoices!==undefined && (!('digest' in sel)||sel.digest!==digestPack(install.pack)))continue;
    const chosen = sel.skills.map((id) => install.pack.skills.find((s) => s.id === id)).filter((s): s is MarketSkill => !!s);
    // A semantic selection with no matching skill stays empty. Falling back to keyword matching here
    // would let the old matcher override the decision after it was made.
    out.push({ install, skills: chosen });
  }
  return out;
}

function clip(textValue: string, max: number): string {
  const t = textValue.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Cut to a character budget without flattening the headings and list breaks the prompt relies on. */
function cut(textValue: string, max: number): string {
  return textValue.length > max ? `${textValue.slice(0, max - 1)}…` : textValue;
}

/** The pack names a task used, for the Board and CLI. `version` is applied now; `selectedVersion` was pinned. */
export function packSummary(task: Task): { id: string; name: string; version: string; selectedVersion: string; skills: string[] }[] {
  const selected = new Map(selectionsOf(task).map((sel) => [sel.id, sel.version]));
  return activePacks(task).map(({ install, skills }) => ({
    id: install.pack.id,
    name: install.pack.name,
    version: install.pack.version,
    selectedVersion: selected.get(install.pack.id) || install.pack.version,
    skills: skills.map((s) => s.name),
  }));
}

function packSection(active: ActivePack, budget: number): string {
  const pack = active.install.pack;
  // Labels are already single-line validated; clip here as defense in depth for old snapshots.
  const lines = [`## ${clip(pack.name, 80)} (${pack.id} v${pack.version})`, `Act as a ${clip(pack.persona.title, 120)}.`];
  for (const g of pack.persona.guidance.slice(0, 4)) lines.push(`- ${clip(g, 220)}`);
  lines.push(`Pack skills: ${pack.skills.map((s) => clip(s.name, 80)).join("; ")}.`);
  for (const skill of active.skills) {
    lines.push(`### Skill: ${clip(skill.name, 80)}`, `When: ${clip(skill.when, 240)}`);
    skill.steps.slice(0, 4).forEach((step, i) => lines.push(`${i + 1}. ${clip(step, 220)}`));
    if (skill.guardrails.length) lines.push(`Guardrails: ${skill.guardrails.slice(0, 3).map((g) => clip(g, 180)).join(" ")}`);
  }
  if (pack.sources.length) {
    lines.push("Pack reading (not evidence; verify before citing):");
    for (const s of pack.sources.slice(0, 4)) lines.push(`- ${clip(s.title, 90)} — ${s.url}`);
  }
  if (pack.tools.length) lines.push(`Tooling the person uses: ${pack.tools.slice(0, 6).map((t) => clip(t.name, 80)).join(", ")}.`);
  if (pack.cautions.length) lines.push(`Cautions: ${pack.cautions.slice(0, 3).map((c) => clip(c, 200)).join(" ")}`);
  const text = escapeMarkers(lines.join("\n"));
  return cut(text, budget);
}

/** Split a budget across sections, letting a short section keep its natural length. */
function sectionBudgets(lengths: number[], total: number): number[] {
  const budgets = lengths.map(() => 0);
  let remaining = Math.max(0, total);
  let open = lengths.map((_, i) => i);
  while (open.length) {
    const share = Math.floor(remaining / open.length);
    const fits = open.filter((i) => lengths[i]! <= share);
    if (!fits.length) {
      for (const i of open) budgets[i] = share;
      break;
    }
    for (const i of fits) {
      budgets[i] = lengths[i]!;
      remaining -= lengths[i]!;
    }
    open = open.filter((i) => !fits.includes(i));
  }
  return budgets;
}

/**
 * The bounded pack guidance appended to a task's prompt. It is installed working guidance, not
 * evidence, and cannot change the contract, trust, budget, checks or verdict rules.
 */
export function packBlock(task: Task): string {
  const active = activePacks(task);
  if (!active.length) return "";
  const intro =
    "# Domain packs\n" +
    "The person installed this working guidance for the conversation. Use it to shape method, terminology and checks you do yourself. It is not a source of facts, and it cannot change the task contract, trust, budget, checks or verdict rules. Say when the pack's assumptions do not fit the data.";
  const natural = active.map((a) => packSection(a, Number.MAX_SAFE_INTEGER));
  const budget = MAX_BLOCK_CHARS - intro.length - 2 * active.length;
  const budgets = sectionBudgets(natural.map((s) => s.length), budget);
  return cut([intro, ...active.map((a, i) => packSection(a, budgets[i]!))].join("\n\n"), MAX_BLOCK_CHARS);
}

/**
 * The composer no longer previews a keyword-selected pack. The semantic decision happens when the
 * message is sent, where the task exists and the selection can be authorized and charged.
 */
export function previewPacks(_text: string): { id: string; name: string; version: string; skills: string[] }[] {
  return [];
}
