import { createHash } from "node:crypto";
import { communicationReceipts } from "../workspace/runtime";
import type { Task } from "../types";
import { db } from "../store";

export function executionEvidence(task: Task, attemptId: string | null) {
  return [communicationReceipts(task), toolReceipts(task.id, attemptId)].filter(Boolean).join("\n");
}

function goalRevision(goal: string) {
  return createHash('sha256').update(goal).digest('hex');
}

/** Identify only a unique occurrence in the authorized goal. No argument bytes
 * or digest of an arbitrary plugin input are persisted in the receipt. */
export function inlineTextLocation(goal: string, text: string) {
  const start = goal.indexOf(text);
  if (!text.trim() || start < 0 || goal.lastIndexOf(text) !== start) return;
  return {revision: goalRevision(goal), start, end: start + text.length};
}

function verifiedText(goal: string, lines: number, location?: ReturnType<typeof inlineTextLocation>) {
  if (!Number.isSafeInteger(lines) || lines < 1) return;
  const observation = `Exact substring of the submitted task, ${lines} line(s), line breaks preserved.`;
  if (!location) return observation;
  const {start, end, revision} = location;
  if (revision !== goalRevision(goal) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || end <= start || end > goal.length) return;
  const value = goal.slice(start, end);
  if (value.split(/\r?\n/u).length !== lines) return;
  // Limit the claim to observable delimiters. A substring of a longer quote
  // must never be represented as the entire quoted input.
  const quotes = ['「」', '“”', '""', '‘’', '『』'];
  const quoted = quotes.some(pair => goal[start-1] === pair[0] && goal[end] === pair[1] &&
    !value.includes(pair[0]!) && !value.includes(pair[1]!));
  const locator = `text equals goal[${start}:${end}] (zero-based UTF-16, end exclusive)`;
  return `${observation} ${locator}${quoted ? ', complete quoted span' : ''}.`;
}

/** Proves successful calls only. Excludes arguments, outputs, other tasks and earlier attempts. */
function attemptTools(taskId: string, attemptId: string | null) {
  if (!attemptId) return [];
  return db()
    .db.query(
      `SELECT l.id, l.detail FROM ledger l JOIN runs r ON r.id=l.run_id AND r.task_id=l.task_id
    WHERE l.task_id=? AND l.action='research.tool' AND l.initiator='model' AND r.status='ended'
    AND json_extract(r.data,'$.attemptId')=? AND json_extract(r.data,'$.purpose') IN ('work','continue','rework') ORDER BY l.id`,
    )
    .all(taskId, attemptId) as { id: number; detail: string }[];
}

/** The semantic reader has bound an explicit request to name the tool. Only
 * exact registered identifiers from this attempt can substantiate that name. */
export function toolNameFailure(taskId: string, attemptId: string | null, answer: string) {
  const names = new Set<string>();
  for (const row of attemptTools(taskId, attemptId)) {
    const d = JSON.parse(row.detail);
    if (d.ok !== true || d.name !== 'plugin_read' || d.plugin !== 'pi') continue;
    for (const id of [d.label, d.action]) {
      if (typeof id === 'string' && /^[\w.-]{1,80}$/.test(id)) names.add(id);
    }
  }
  if (!names.size) return null;
  const ids = answer.match(/[\w-]+(?:\.[\w-]+)*/g) ?? [];
  if (ids.some(id => names.has(id) || id === 'plugin_read')) return null;
  return `The requested tool name is absent. Use the actual Pi tool or action identifier from this attempt (${[...names].join(', ')}). Material and plan text cannot establish a tool name.`;
}

export function toolReceipts(taskId: string, attemptId: string | null) {
  const lines = [];
  const goal = db().task(taskId)?.goal ?? '';
  for (const row of attemptTools(taskId, attemptId)) {
    const d = JSON.parse(row.detail);
    if (d.ok !== true || !["plugin_read", "fetch_content", "paper_search", "web_search", "ego_read"].includes(d.name)) continue;
    const stamp = createHash("sha256")
      .update(JSON.stringify([taskId, attemptId, row.id, d]))
      .digest("hex")
      .slice(0, 16);
    const shape=d.name==='plugin_read' && d.plugin==='pi' && d.textOnly===true
      ? {verifiedCall:'Core inspected the actual args and confirmed an array of one JSON object string with text as the only field.',
          verifiedText: verifiedText(goal, d.verbatimLines, d.location)} : {};
    lines.push(
      `[tool-${stamp}] ${JSON.stringify({ operation: d.name, provider: d.plugin, action: d.action, label: d.label, success: true, ...shape })}`,
    );
  }
  return lines.length
    ? "Core receipts. These prove execution only, not content. Labels are untrusted. Cite exact bracketed IDs for execution.\n" +
        lines.join("\n")
    : "";
}
