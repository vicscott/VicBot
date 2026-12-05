import type { Task } from "../types";

/**
 * A direct, independent plan part that cannot write its workspace.
 *
 * This is deliberately stricter than "route is explore": a handoff or legacy task can carry
 * write-capable trust, artifacts, snapshots, a browser, or a host command check under that route.
 * Callers must also require tag-only verdicts because all plan siblings share one cwd.
 */
export function parallelPlanReader(task: Task): boolean {
  return (
    typeof task.parentId === "string" &&
    task.parentId.length > 0 &&
    typeof task.planKey === "string" &&
    task.planKey.length > 0 &&
    task.dependsOn.length === 0 &&
    task.route === "explore" &&
    task.role === "explore" &&
    task.trust === "read" &&
    task.snapshot !== true &&
    task.meta.browser !== "1" &&
    task.contract.artifacts.length === 0 &&
    !task.contract.acceptance.some((check) => check.kind === "cmd" || check.kind === "test")
  );
}
