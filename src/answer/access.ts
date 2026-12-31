import { historyAccess as recallPermissions } from '../context/history-access';
import { projectForTask } from "../wake/memory";
import type { Task } from "../types";

const remote = /^(?:wecom-kf|wechat|telegram|feishu|mail|x):/;

/** Evaluate the same channel and project constraints at retrieval and delivery. */
export function historyAccess(here: Task | null, actor: { device: string; scope: string }, parallel?: string, opening?: ReturnType<typeof projectForTask>) {
  const external = remote.test(actor.device);
  const project = here ? projectForTask(here) : opening ?? { id: "general", label: "General" };
  const allowed = (t: Task | null): t is Task =>
    !!t &&
    !t.parentId &&
    !t.meta.mergedInto &&
    t.status !== "cancelled" &&
    (!external || (parallel ? t.meta.parallel === parallel : t.meta.actorDevice === actor.device)) &&
    (!external || !t.meta.actorDevice || t.meta.actorDevice === actor.device) &&
    (external ||
      actor.scope === "full" ||
      !t.meta.actorDevice ||
      t.meta.actorDevice === actor.device ||
      t.meta.parallel === "client") &&
    (!project.bound || (actor.scope==='full' && t.meta.project===project.label && t.meta.conversationOnly!=='1' && t.meta.workspaceOnly!=='1')) &&
    projectForTask(t).id === project.id &&
    (t.id===here?.id || (t.meta.conversationOnly!=='1' && t.meta.workspaceOnly!=='1' && t.meta.memoryScope!=='conversation' &&
      t.meta.actorScope!=='notify' && recallPermissions().readableTask(t.id)));
  return { external, project, allowed };
}
