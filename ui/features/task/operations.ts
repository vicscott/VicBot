import type { Contract, Task } from "../../../src/types";

export const taskPath = (id: string) => `/v1/tasks/${encodeURIComponent(id)}`;
export const formats = { md: "Markdown", json: "JSON", html: "HTML", bibtex: "BibTeX", ris: "RIS" } as const;
export function evidenceFile(id: string, format: keyof typeof formats) {
  return { path: `${taskPath(id)}/evidence?format=${format}`, name: `vicbot-evidence-${id}.${format === "bibtex" ? "bib" : format}` };
}

export const canWrite = (scope?: string) => scope === "full" || scope === "standard";
export function editable(task: Pick<Task, "status" | "contract">, scope?: string): boolean {
  if (!canWrite(scope) || ["working", "verifying", "blocked", "failed", "cancelled"].includes(task.status)) return false;
  return scope === "full" || !task.contract.acceptance.some(({ kind }) => ["cmd", "test", "retrieval", "support"].includes(kind));
}

export const splitLines = (text = "") => text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
export function updateCriteria(original:Contract, value:string|undefined):Contract {
  return {...original,constraints:splitLines(value)};
}
export function contractInput(fields: Record<string, string>): Contract | null {
  let acceptance: unknown;
  try { acceptance = JSON.parse(fields.acceptance ?? ""); } catch { return null; }
  if (!Array.isArray(acceptance) || !acceptance.every((c) => c && typeof c.kind === "string")) return null;
  // The host validates every check and the device's permission to add it.
  return { acceptance, artifacts: splitLines(fields.artifacts), constraints: splitLines(fields.constraints) };
}
