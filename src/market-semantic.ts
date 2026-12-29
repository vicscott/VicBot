import { capabilityRequestId } from "./capabilities/registry";
import { db } from "./store";
import { semanticService } from "./semantics";
import type { Actor } from "./engine/tasks";
import type { MarketSelection, Task } from "./types";

/**
 * Choose the installed domain packs and their skills with the unified semantic service.
 *
 * The candidate ids are installed pack and skill ids; the model cannot invent one. A failure is
 * explicit in the ledger and returns no packs: it never falls back to the lexical market matcher.
 * Explicitly pinned selections on an existing task remain the person's protocol and are not re-chosen.
 */
export async function selectPacksSemantic(text: string, task: Task, actor: Actor): Promise<MarketSelection[]> {
  const installs = db().marketInstalls().filter((install) => install.enabled);
  if (!installs.length) return [];
  const packs = installs.map((install) => ({
    id: install.pack.id,
    kind: "market-pack",
    title: install.pack.name,
    text: [
      install.pack.summary,
      install.pack.persona?.title ?? "",
      ...(install.pack.persona?.guidance ?? []).slice(0, 3),
      `skills: ${install.pack.skills.map((skill) => skill.name).slice(0, 8).join(", ")}`,
    ].filter(Boolean).join(" · ").slice(0, 4_000),
  }));
  const authorization = {
    taskId: task.id,
    requestId: capabilityRequestId(task),
    kinds: ["answer"] as string[],
    scope: (task.meta.actorScope === "full" || task.meta.actorScope === "notify" ? task.meta.actorScope : "standard") as "full" | "standard" | "notify",
  };
  const resolved = await semanticService().resolve({
    requestId: `${capabilityRequestId(task) ?? task.id}:packs`,
    text,
    candidates: packs,
    maxItems: 8,
    timeoutMs: 30_000,
    authorization,
  });
  if (!resolved.ok || !resolved.value.id) {
    if (!resolved.ok) db().ledger({ taskId: task.id, runId: null, action: "pack.semantic.fail", initiator: "engine", device: actor.device, detail: { reason: resolved.reason } });
    return [];
  }
  const install = installs.find((entry) => entry.pack.id === resolved.value.id);
  if (!install) return [];
  const skills = install.pack.skills.map((skill) => ({
    id: skill.id,
    kind: "market-skill",
    title: skill.name,
    text: [skill.when, ...skill.steps.slice(0, 4), ...skill.guardrails.slice(0, 3)].filter(Boolean).join(" · ").slice(0, 4_000),
  }));
  if (!skills.length) return [{ id: install.pack.id, version: install.pack.version, skills: [] }];
  const ranked = await semanticService().rank({
    requestId: `${capabilityRequestId(task) ?? task.id}:pack-skills`,
    text,
    candidates: skills,
    maxItems: Math.min(2, skills.length),
    timeoutMs: 30_000,
    authorization,
  });
  if (!ranked.ok) {
    db().ledger({ taskId: task.id, runId: null, action: "pack.semantic.fail", initiator: "engine", device: actor.device, detail: { reason: ranked.reason } });
    return [{ id: install.pack.id, version: install.pack.version, skills: [] }];
  }
  const chosen = ranked.value.order
    .map((id) => skills.find((skill) => skill.id === id)?.id)
    .filter((id): id is string => !!id)
    .slice(0, 2);
  return [{ id: install.pack.id, version: install.pack.version, skills: chosen }];
}
