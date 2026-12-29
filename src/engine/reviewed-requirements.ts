import type { Task } from "../types";
import { db } from "../store";
import { captureBrief } from "./brief";
import { resultHash } from "./acceptance";
import { readRequirementState, requirementStateDigest } from "./delivery-coverage";

/** Historical verification of the displayed delivery. No re-reading mutable files or model output. */
export function reviewedRequirements(task: Task): string[] {
  if (task.parentId || task.status !== "done" || task.resultInvalid || task.meta.deliveryInvalid === "1" || !task.result) return [];
  const state = readRequirementState(task);
  const judges = task.contract.acceptance.filter((c) => c.kind === "judge");
  if (!state?.attemptId || !judges.length) return [];
  const digest = requirementStateDigest(state),
    result = resultHash(task.result),
    brief = captureBrief(task).hash;
  const checked = new Set(
    db()
      .ledgerRows(task.id, 200)
      .filter((r) => {
        const d = r.detail;
        return (
          r.initiator === "engine" &&
          r.action === "verify.coverage" &&
          d.version === 2 &&
          d.attemptId === state.attemptId &&
          d.brief === brief &&
          d.resultHash === result &&
          d.requirementsHash === digest &&
          d.items === state.items.length
        );
      })
      .map((r) => r.detail.checkId),
  );
  return judges.every((c) => checked.has(c.id)) ? state.items.map((i) => i.requirement) : [];
}
