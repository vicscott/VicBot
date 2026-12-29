import { reviewedRequirements } from "./engine/reviewed-requirements";
import { db } from "./store";
import { allowed, researchBasis, basisVersion, considerEvidence, type Basis } from "./engine/self-check";
import type { Task } from "./types";
import { knowledgeOnlyTask } from "./knowledge/intent";

function suitable(t: Task | null | undefined): t is Task {
  return (
    !!t &&
    t.status === "done" &&
    !!t.result?.trim() &&
    !t.resultInvalid &&
    t.meta.deliveryInvalid !== "1" &&
    !!t.meta.project &&
    !t.parentId &&
    !t.meta.mergedInto &&
    t.meta.actorScope === "full" &&
    !t.meta.workspaceOnly &&
    !t.meta.customCwd &&
    !t.meta.memorySources &&
    !knowledgeOnlyTask(t) &&
    allowed(t) &&
    (t.meta.deliveryCoverage !== "1" || !t.contract.acceptance.some((c) => c.kind === "judge") || reviewedRequirements(t).length > 0)
  );
}
function snapshot(ids: string[], topic: string, includeMemory: boolean) {
  const selected = ids.map((id) => db().task(id));
  const task = selected[0];
  if (!suitable(task) || !selected.every((t) => suitable(t) && t.meta.project === task.meta.project))
    throw Error("Selected reports are unavailable or outside this project");
  const reports: Basis[] = selected.map((t) => ({ kind: "report", ref: t!.id, text: t!.result!.trim().slice(0, 1100) }));
  const records = includeMemory ? researchBasis(task, topic || task.goal, false).filter((r) => !["message"].includes(r.kind)) : [];
  const seen = new Set<string>();
  const rows = [...reports, ...records].filter((r) => {
    const key = r.text.trim().replace(/\s+/g, " ");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    task,
    rows,
    version: JSON.stringify([basisVersion(task, rows), selected.map((t) => [t!.updatedAt, t!.meta.project, t!.meta.actorDevice])]),
  };
}
export async function exploreIdea(input: Record<string, unknown>, device: string, decide = considerEvidence) {
  const { ids, topic = "", includeMemory = false } = input;
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > 2 ||
    new Set(ids).size !== ids.length ||
    !ids.every((id) => typeof id === "string") ||
    typeof topic !== "string" ||
    topic.length > 600 ||
    typeof includeMemory !== "boolean"
  )
    throw Error("Invalid selection");
  const { task, rows, version } = snapshot(ids, topic, includeMemory);
  const decision = rows.length > 1 ? await decide(task, rows, topic || task.goal, "idea") : null;
  if (snapshot(ids, topic, includeMemory).version !== version) throw Error("Research materials changed. Select again.");
  if (!decision || !decision.reply.trim()) return null;
  const sources = rows.filter((r) => decision.used.some((u) => r.kind === u.kind && r.ref === u.ref && r.text === u.text));
  if (
    sources.length < 2 ||
    !ids.every((id) => sources.some((s) => s.kind === "report" && s.ref === id)) ||
    sources.length !== decision.used.length
  )
    return null;
  db().ledger({
    taskId: task.id,
    runId: null,
    action: "idea.explore",
    device,
    initiator: "person",
    detail: { version, refs: sources.map((s) => s.ref), includeMemory },
  });
  return {
    reply: decision.reply,
    sources: sources.map((s) => ({
      kind: s.kind,
      title: s.kind === "report" ? db().task(s.ref)!.title : "",
      taskId: s.kind === "report" ? s.ref : null,
      excerpt: s.text.slice(0, 1100),
    })),
  };
}
export function ideaReports() {
  return db()
    .rootTasks()
    .filter(suitable)
    .map((t) => ({ id: t.id, project: t.meta.project!, title: t.title || t.goal.slice(0, 100), date: t.updatedAt }));
}
