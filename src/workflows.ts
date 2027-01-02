import { createHash } from "node:crypto";
import { db, newId } from "./store";
import { enabledSkills } from "./pi-catalog";
import { piActions } from "./pi-ecosystem";
import { connectionOffers } from './connection-actions';
import { inlineActions } from "./plugin-capabilities";
import { validateContract } from "./engine/contract";
import { digestPack } from "./market";

export type Choice = { key: string; title: string; source: string; web: boolean; personal: boolean };
export type Workflow = {
  id: string;
  revision: number;
  name: string;
  goal: string;
  criteria: string[];
  strategy: "single" | "orchestrated";
  effort: "standard" | "deep";
  choices: string[] | null;
  outputs: string[];
};
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export function actionKey(plugin: string, action: string, version = "") {
  return hash(JSON.stringify([plugin, action, version]));
}
export function inlineVersion(a: ReturnType<typeof inlineActions>[number]) {
  return hash(JSON.stringify([a.plugin, a.action, a.usage, a.title, 'vicbot-inline-registration-v1']));
}
export function capabilities() {
  const choices: Choice[] = [];
  for (const a of inlineActions())
    choices.push({ key: actionKey(a.plugin, a.action, inlineVersion(a)), title: a.title, source: a.plugin, web: false, personal: false });
  for (const a of connectionOffers())
    choices.push({key:actionKey(a.plugin,a.action,a.version),title:a.description,source:a.plugin,web:a.web,personal:true});
  for (const a of piActions())
    choices.push({ key: actionKey("pi", a.id, a.sha256), title: a.tool, source: a.package, web: a.web, personal: true });
  for (const s of enabledSkills())
    choices.push({ key: actionKey("skill", s.id, s.sha256), title: s.tool, source: "Pi Skill", web: false, personal: true });
  for (const { pack, enabled } of db().marketInstalls())
    if (enabled)
      choices.push({
        key: actionKey("pack", pack.id, digestPack(pack)),
        title: pack.name,
        source: "VicBot Skills",
        web: false,
        personal: false,
      });
  return choices;
}
function keys(raw: unknown) {
  if (!Array.isArray(raw) || raw.some((k) => typeof k !== "string" || !/^[a-f0-9]{64}$/.test(k)) || new Set(raw).size !== raw.length)
    throw Error("Invalid tool selection");
  return raw as string[];
}
export function pinChoices(input: unknown, web: boolean, workspace: boolean): Record<string, string> {
  if (input === undefined) return {};
  const selected = keys(input);
  const available = capabilities().filter((c) => selected.includes(c.key));
  if (available.length !== selected.length || available.some((c) => (c.web && !web) || (c.personal && workspace)))
    throw Error("A selected tool changed or is unavailable for these sources. Review the selection.");
  const packs = db()
    .marketInstalls()
    .filter((i) => i.enabled && selected.includes(actionKey("pack", i.pack.id, digestPack(i.pack))))
    .map(({ pack }) => ({ id: pack.id, version: pack.version, digest: digestPack(pack), skills: pack.skills.map((s) => s.id) }));
  return { readChoices: JSON.stringify(selected), packs: JSON.stringify(packs) };
}
function sql() {
  const sql = db().db;
  sql.exec("CREATE TABLE IF NOT EXISTS user_workflows(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,content TEXT NOT NULL)");
  return sql;
}
export function workflows() {
  return (sql().query("SELECT content FROM user_workflows ORDER BY rowid DESC").all() as { content: string }[]).map(
    (row) => JSON.parse(row.content) as Workflow,
  );
}
function text(x: unknown, max: number) {
  if (typeof x !== "string" || !x.trim() || x.length > max) throw Error("Invalid workflow field");
  return x.trim();
}
export function filenames(raw: unknown) {
  if (
    !Array.isArray(raw) ||
    raw.some(
      (f) => typeof f !== "string" || f.length > 240 || !f.trim() || f !== f.trim() || /[\\/:\x00-\x1f]/.test(f) || f.startsWith("."),
    ) ||
    new Set(raw).size !== raw.length
  )
    throw Error("Specify distinct output filenames and an authorized working directory");
  return raw as string[];
}
/** Only save the specification. Never retain folders, web grants, accounts or task material implicitly. */
export function manageWorkflow(b: Record<string, unknown>) {
  const table = sql();
  if (b.op === "delete") {
    if (!table.query("DELETE FROM user_workflows WHERE id=? AND revision=?").run(text(b.id, 80), Number(b.revision)).changes)
      throw Error("Workflow changed. Reload before deleting.");
    return { removed: true };
  }
  if (
    b.op !== "save" ||
    !["single", "orchestrated"].includes(String(b.strategy)) ||
    typeof b.strategy !== "string" ||
    (b.effort !== "standard" && b.effort !== "deep")
  )
    throw Error("Invalid workflow");
  const choices = b.choices == null ? null : keys(b.choices);
  if (choices) pinChoices(choices, true, false);
  const outputs = filenames(b.outputs ?? []);
  if (outputs.length && b.strategy !== "single") throw Error("Select a single writer for file delivery");
  const w: Workflow = {
    id: b.id === undefined ? newId("w") : text(b.id, 80),
    revision: b.id === undefined ? 1 : Number(b.revision) + 1,
    name: text(b.name, 100),
    goal: text(b.goal, 32000),
    strategy: b.strategy as Workflow["strategy"],
    effort: b.effort,
    criteria: validateContract({ constraints: b.criteria }).constraints,
    choices,
    outputs,
  };
  if (b.id === undefined) table.query("INSERT INTO user_workflows VALUES(?,?,?)").run(w.id, w.revision, JSON.stringify(w));
  else if (
    !Number.isSafeInteger(w.revision) ||
    !table
      .query("UPDATE user_workflows SET revision=?, content=? WHERE id=? AND revision=?")
      .run(w.revision, JSON.stringify(w), w.id, w.revision - 1).changes
  )
    throw Error("Workflow changed. Reload before saving.");
  return w;
}
