import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { COMPILED, TEMPLATE_DIR, TEMPLATE_TUNING } from "./config";
import { db } from "./store";
import hostGuidance from '../templates/host-guidance.md' with { type: 'text' };
import { TEMPLATE_TEXT } from "./templates-embedded";
import type { Role, TemplateRow } from "./types";

export const ROLES: Role[] = ["explore", "build", "operate", "chat", "triage", "verify", "chair", "tune", "plan"];

interface Source {
  role: Role;
  protocol: string;
  policy: string;
  generation: number;
}

export interface Rendered {
  role: Role;
  version: number;
  hash: string;
  text: string;
}

export function hashText(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 12);
}

function section(md: string, name: string): string {
  const m = new RegExp(`^## ${name}\\s*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m").exec(md);
  return (m?.[1] ?? "").trim();
}

/** A compiled executable has no `templates/` directory; its copied files are bundled text. */
function templateText(name: string, dir: string): string {
  try {
    return readFileSync(join(dir, name), "utf8");
  } catch (err) {
    if (COMPILED && resolve(dir) === resolve(TEMPLATE_DIR)) {
      const embedded = TEMPLATE_TEXT[name.replace(/\.md$/, "")];
      if (embedded !== undefined) return embedded;
    }
    throw err;
  }
}

function templateRoles(dir: string): Set<string> {
  try {
    return new Set(readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)));
  } catch (err) {
    if (COMPILED && resolve(dir) === resolve(TEMPLATE_DIR)) {
      return new Set(Object.keys(TEMPLATE_TEXT).filter((name) => name !== "protocol"));
    }
    throw err;
  }
}

export function readSource(role: Role, dir = TEMPLATE_DIR): Source {
  const raw = templateText(`${role}.md`, dir);
  const generation = Number(/^---[\s\S]*?^generation:\s*(\d+)/m.exec(raw)?.[1] ?? 1);
  const md = raw.replace(/^---[\s\S]*?---\n/, "");
  return { role, protocol: section(md, "Protocol"), policy: section(md, "Policy"), generation };
}

const generationOf = (row: TemplateRow) => row.generation ?? 1;

export function commonProtocol(dir = TEMPLATE_DIR): string {
  return templateText("protocol.md", dir).trim();
}

/** The stable prefix for a role. No ids, no clock: the same version renders the same bytes. */
export function render(row: TemplateRow, common = commonProtocol()): string {
  // `plan` is the Host planning role: it shares the host identity guidance but not the Chair template.
  const host = row.role === 'chat' || row.role === 'triage' || row.role === 'chair' || row.role === 'plan';
  return `ROLE: ${row.role}\n\n${common}\n\n## Role protocol\n${row.protocol}\n\n## Policy (v${row.version})\n${row.policy}\n${host ? '\n' + hostGuidance.trim() + '\n' : ''}`;
}

/**
 * Freezes generation 1 on first boot. Later edits to templates/*.md do not change the frozen version;
 * they are reported, unless the file's `generation:` is higher than the stored one. That is a deliberate
 * new generation: it replaces every stored version (`vic templates reseed` does the same by hand).
 */
export function seedTemplates(dir = TEMPLATE_DIR): string[] {
  const warnings: string[] = [];
  const store = db();
  const roles = templateRoles(dir);
  for (const role of ROLES) {
    if (!roles.has(role)) {
      warnings.push(`templates/${role}.md is missing`);
      continue;
    }
    const src = readSource(role, dir);
    const rows = store.templates(role);
    if (rows.length === 0) {
      const row: TemplateRow = { role, version: 1, status: "active", protocol: src.protocol, policy: src.policy, hash: "", parent: null, runs: 0, passes: 0, createdAt: Date.now(), note: `generation ${src.generation}`, generation: src.generation };
      row.hash = hashText(render(row));
      store.putTemplate(row);
      continue;
    }
    const stored = Math.max(...rows.map(generationOf));
    if (src.generation > stored) {
      const row = reseed(role, dir);
      warnings.push(`templates/${role}.md is generation ${src.generation}; ${role} v${row.version} ${row.hash} is now active`);
      continue;
    }
    const base = rows.find((r) => generationOf(r) === stored && r.parent === null) ?? rows[0]!;
    if (base.protocol !== src.protocol || base.policy !== src.policy) warnings.push(`templates/${role}.md differs from frozen v${base.version} (${base.hash}); using the stored versions. Bump its generation to replace them.`);
  }
  return warnings;
}

/** Starts a new generation from the files: retires every stored version and freezes the files as the next version. */
export function reseed(role: Role, dir = TEMPLATE_DIR): TemplateRow {
  const store = db();
  const rows = store.templates(role);
  for (const r of rows) if (r.status !== "retired") store.putTemplate({ ...r, status: "retired" });
  const src = readSource(role, dir);
  const generation = Math.max(src.generation, ...rows.map((r) => generationOf(r) + 1));
  const row: TemplateRow = { role, version: (rows.at(-1)?.version ?? 0) + 1, status: "active", protocol: src.protocol, policy: src.policy, hash: "", parent: null, runs: 0, passes: 0, createdAt: Date.now(), note: `generation ${generation}, from file`, generation };
  row.hash = hashText(render(row));
  store.putTemplate(row);
  return row;
}

const picks = new Map<Role, number>();

/** The active version, except every Nth run goes to a candidate on trial. */
export function pick(role: Role): Rendered {
  const rows = db().templates(role);
  const active = rows.find((r) => r.status === "active");
  if (!active) throw new Error(`no active template for ${role}`);
  const candidate = rows.find((r) => r.status === "candidate");
  const n = (picks.get(role) ?? 0) + 1;
  picks.set(role, n);
  const row = candidate && n % TEMPLATE_TUNING.trialEvery === 0 ? candidate : active;
  const text = render(row);
  return { role, version: row.version, hash: hashText(text), text };
}

export function score(role: Role, version: number, ok: boolean): void {
  const store = db();
  const row = store.templates(role).find((r) => r.version === version);
  if (!row || row.status === "retired") return;
  row.runs += 1;
  if (ok) row.passes += 1;
  store.putTemplate(row);
  if (row.status === "candidate" && row.runs >= TEMPLATE_TUNING.trialRuns) decide(role);
}

function rate(r: TemplateRow): number {
  return r.runs ? r.passes / r.runs : 0;
}

/** Promotes a candidate that beats the active version by the margin; otherwise retires it. */
export function decide(role: Role): "promoted" | "retired" | null {
  const store = db();
  const rows = store.templates(role);
  const active = rows.find((r) => r.status === "active");
  const cand = rows.find((r) => r.status === "candidate");
  if (!active || !cand) return null;
  const win = rate(cand) >= rate(active) + TEMPLATE_TUNING.promoteMargin;
  if (win) {
    store.putTemplate({ ...active, status: "retired" });
    store.putTemplate({ ...cand, status: "active" });
  } else store.putTemplate({ ...cand, status: "retired" });
  store.ledger({ taskId: null, runId: null, action: win ? "template.promote" : "template.retire", initiator: "keeper", device: null, detail: { role, version: cand.version, candidate: rate(cand), active: rate(active) } });
  return win ? "promoted" : "retired";
}

function changedLines(a: string, b: string): number {
  const left = a.split("\n").map((l) => l.trim()).filter(Boolean);
  const right = b.split("\n").map((l) => l.trim()).filter(Boolean);
  const ls = new Set(left);
  const rs = new Set(right);
  return Math.max(right.filter((l) => !ls.has(l)).length, left.filter((l) => !rs.has(l)).length);
}

/**
 * Registers a tuned policy as a candidate. Only the policy may change; the protocol is copied from the
 * active version, and the change must stay small.
 */
export function propose(role: Role, policy: string, note: string): TemplateRow {
  const store = db();
  const rows = store.templates(role);
  const active = rows.find((r) => r.status === "active");
  if (!active) throw new Error(`no active template for ${role}`);
  if (rows.some((r) => r.status === "candidate")) throw new Error(`${role} already has a candidate on trial`);
  const text = policy.trim();
  if (!text) throw new Error("empty policy");
  if (text.length > TEMPLATE_TUNING.maxPolicyChars) throw new Error(`policy longer than ${TEMPLATE_TUNING.maxPolicyChars} characters`);
  if (/^##\s/m.test(text) || /<\/?verdict>|verdict\.json/i.test(text)) throw new Error("policy may not contain headings or protocol text");
  const changed = changedLines(active.policy, text);
  if (changed === 0) throw new Error("policy is unchanged");
  if (changed > TEMPLATE_TUNING.maxChangedLines) throw new Error(`policy changes ${changed} lines; at most ${TEMPLATE_TUNING.maxChangedLines} allowed`);
  const row: TemplateRow = { role, version: (rows.at(-1)?.version ?? 0) + 1, status: "candidate", protocol: active.protocol, policy: text, hash: "", parent: active.version, runs: 0, passes: 0, createdAt: Date.now(), note: note.slice(0, 300), generation: generationOf(active) };
  row.hash = hashText(render(row));
  store.putTemplate(row);
  store.ledger({ taskId: null, runId: null, action: "template.propose", initiator: "keeper", device: null, detail: { role, version: row.version, parent: active.version, changed } });
  return row;
}
