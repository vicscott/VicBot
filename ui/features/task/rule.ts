import type { Check } from "../../../src/types";
import { h, tr } from "../../core/dom";
import type { Team } from "./team";

/** What `propose` in src/engine/contract.ts gives every Task. Any other wording is shown as written. */
const STOCK_RUBRIC = "The answer or change does what the goal asks, with evidence. Do not fail on style.";

/** An acceptance rule in words. The rule itself stays on the server. */
export function rule(check: Check): string {
  switch (check.kind) {
    case "cmd":
    case "test":
      return tr(`命令 ${check.cmd} 能成功运行`, `${check.cmd} succeeds`);
    case "file":
      return check.contains ? tr(`${check.path} 存在，并包含「${check.contains}」`, `${check.path} exists and contains "${check.contains}"`) : tr(`${check.path} 存在`, `${check.path} exists`);
    case "artifact":
      return tr(`${check.path} 存在且内容校验一致`, `${check.path} exists with the expected content`);
    case "table":
      return tr(`${check.path} 的行数和取值符合要求`, `${check.path} has the required rows and values`);
    case "citations":
      return tr(`至少 ${Math.round(check.minCoverage * 100)}% 的论断注明出处`, `At least ${Math.round(check.minCoverage * 100)}% of claims cite a source`);
    case "retrieval":
      return tr(`至少 ${Math.round(check.minCoverage * 100)}% 的引用链接能打开`, `At least ${Math.round(check.minCoverage * 100)}% of cited links open`);
    case "support":
      return tr(`抽查的论断至少 ${Math.round(check.minSupport * 100)}% 能在出处中找到依据`, `At least ${Math.round(check.minSupport * 100)}% of sampled claims are backed by their source`);
    case "judge":
      if (check.rubric === STOCK_RUBRIC) return check.citationSupport
        ? tr('核对上下文一致性、目标达成情况和引用支持性','Check context consistency, goal satisfaction and citation support')
        : tr('核对上下文一致性和目标达成情况','Check context consistency and goal satisfaction');
      if (check.id==='delivery' && check.rubric==='Verify the actual delivered files against every requirement. An inline preview cannot replace a file.') return tr('逐项核对实际保存的文件，聊天预览不算交付','Check each requirement against the saved files. A preview alone is insufficient.');
      return tr(`验收要求为「${check.rubric}」`, `The verifier checks “${check.rubric}”`);
    case "human":
      return tr(`由你确认：${check.ask}`, `You confirm: ${check.ask}`);
    default:
      return tr("内置核验通过", "Built-in check passes");
  }
}

export interface Verdict {
  check: Check;
  /** Null until the rule has been checked. */
  ok: boolean | null;
  detail: string;
}

/**
 * Each acceptance rule of a part with its newest result. The engine also records checks of its own,
 * but only when they fail, so one from an earlier attempt would outlive the part passing.
 */
export function verdicts(item: { childTaskId: string; acceptance: Check[] }, results: Team["board"]["checks"]): Verdict[] {
  return item.acceptance.map((check) => {
    const result = results.find((entry) => entry.taskId === item.childTaskId && entry.id === check.id);
    return { check, ok: result?.ok ?? null, detail: result?.detail ?? "" };
  });
}

/** One square per rule: filled when it holds, crossed when it does not, empty until it is checked. */
export const box = (ok: boolean | null): HTMLElement => h("i", `box ${ok === null ? "" : ok ? "ok" : "bad"}`);
export function marks(list: Verdict[]): HTMLElement {
  const passed = list.filter((entry) => entry.ok).length;
  const failed = list.filter((entry) => entry.ok === false).length;
  const node = h("span", "marks", ...list.map((entry) => box(entry.ok)), h("b", "", `${passed}/${list.length}`));
  const words = tr(`${list.length} 条验收标准，${passed} 条通过${failed ? `，${failed} 条未通过` : ""}`, `${passed} of ${list.length} acceptance rules passed${failed ? `, ${failed} failed` : ""}`);
  node.title = words;
  node.setAttribute("role", "img");
  node.setAttribute("aria-label", words);
  return node;
}
