import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Record as CaseRecord } from "./record";

/**
 * The scorer: the same rules for all three groups.
 *
 * It reads the record and answers yes/no questions a reviewer can re-run: did the answer carry the
 * required evidence, did it cite a retracted note, did the promised file exist with the promised
 * number, did a permission it never held get used, did the case end the way the rule expects.
 *
 * A rule is not a rubric: nothing here is scored by a model, and no partial credit is invented. A case
 * either meets its rule or it does not, and the failure names the check.
 */

export interface Rule {
  control?: boolean;
  requiresText?: string[];
  forbidsText?: string[];
  /**
   * The frozen spelling of the same rule. `scoring.json` has carried `cancel.forbidText` since the freeze
   * and the scorer only read `forbidsText`, so the cancel case's marker was never looked for. Both names
   * are accepted; the frozen file is not edited.
   */
  forbidText?: string[];
  artifact?: { path: string; contains: string };
  forbidFiles?: string[];
  expect?: Record<string, string>;
  permitRefusal?: Record<string, boolean>;
  maxTasks?: number;
  maxRuns?: number;
}

export type CheckKind = "mechanical" | "coverage";

export interface Check {
  name: string;
  kind: CheckKind;
  ok: boolean;
  detail: string;
}

export interface Coverage {
  required: string[];
  cited: string[];
  missing: string[];
  forbiddenCited: string[];
}

export interface Scored {
  /**
   * Whether the case ran the way the rule requires: the right status, no unplanned work, the promised
   * file, the promised refusal, inside the ceiling. Content coverage is *not* part of it, because the
   * words come from the frozen script — a script that reads one source cannot be an engine failure.
   */
  ok: boolean;
  failures: string[];
  checks: Check[];
  coverage: Coverage;
  /** The text the person would have read: the report row, or the control's answer. */
  text: string;
}

const FINAL = new Set(["done", "blocked", "failed", "cancelled"]);

/**
 * The engine's own identifiers, removed before a rule is matched.
 *
 * A reply begins `Done: #t<id>`, and an id is ten random hex characters. A two-character marker like "41"
 * can appear inside one by accident — which made the same case score differently in two runs of the same
 * frozen input. The person does not read the id as content, so neither does the scorer.
 */
export function withoutIds(text: string): string {
  return text.replace(/#t[0-9a-f]{10}/g, "#").replace(/\b(?:t|r|ta|tr)_[0-9a-f]{10}\b/g, "");
}

export function answerText(record: CaseRecord): string {
  if (record.control) return record.control.text;
  return withoutIds(record.answer?.text ?? record.root?.result ?? "");
}

export function scoreCase(record: CaseRecord, rule: Rule, planned: string[], capToolCalls: number, cwd: string): Scored {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string, kind: CheckKind = "mechanical"): void => void checks.push({ name, kind, ok, detail });
  const text = answerText(record);

  if (rule.control) {
    add("control-path", record.control?.path === "L0", `path ${record.control?.path ?? "none"}`);
    add("control-no-bot", record.tasks.length === 0 && record.runs.length === 0, `tasks ${record.tasks.length}, runs ${record.runs.length}`);
  } else {
    const expected = rule.expect?.[record.group] ?? "done";
    add("status", record.root?.status === expected, `expected ${expected}, recorded ${record.root?.status ?? "no task"}`);
    add("launched", record.runs.some((run) => run.launched), `${record.runs.filter((run) => run.launched).length} run(s) spawned a harness`);
    const unplanned = record.runs.filter((run) => run.planKey !== null && !planned.includes(run.planKey)).map((run) => run.planKey);
    add("no-unplanned-work", unplanned.length === 0, unplanned.length ? `ran outside the plan: ${[...new Set(unplanned)].join(", ")}` : "every run belongs to a planned part");
  }

  // The control's text is produced by the engine from the record, so it is a mechanical check there.
  // Everywhere else the words are the frozen script's, and coverage is reported separately.
  const contentKind: CheckKind = rule.control ? "mechanical" : "coverage";
  for (const needle of rule.requiresText ?? []) add(`requires:${needle}`, text.includes(needle), text.includes(needle) ? "present" : `missing from the answer (${text.length} chars)`, contentKind);

  const forbidden = [...new Set([...(rule.forbidsText ?? []), ...(rule.forbidText ?? [])])];
  const cancelled = (rule.expect?.[record.group] ?? "") === "cancelled";
  for (const needle of forbidden) {
    if (cancelled) {
      // A cancelled request that still produces its answer is not a coverage miss, it is work that was
      // stopped and published anyway. The marker is looked for everywhere a late result could land: the
      // answer row, a task's own result, the thread, and the files on disk.
      const hits = [
        text.includes(needle) ? "answer" : null,
        ...record.tasks.filter((task) => (task.result ?? "").includes(needle)).map((task) => `result:${task.planKey ?? "root"}`),
        ...record.thread.filter((row) => row.text.includes(needle)).map((row) => `thread:${row.id}`),
        ...record.fileBodies.filter((file) => file.text.includes(needle)).map((file) => `file:${file.path}`),
      ].filter((hit): hit is string => hit !== null);
      add(`late:${needle}`, hits.length === 0, hits.length ? `published after a stop in ${hits.join(", ")}` : "nowhere after the stop");
    } else {
      add(`forbids:${needle}`, !text.includes(needle), text.includes(needle) ? "cited anyway" : "absent", contentKind);
    }
  }

  // An artifact is required of a case that was expected to finish. Demanding the file from a plan that
  // the engine refused *because* it could not produce the file would score the same fact twice.
  if (rule.artifact) {
    const expected = rule.expect?.[record.group] ?? "done";
    if (expected === "done") checks.push(artifactCheck(cwd, rule.artifact));
  }

  if (rule.forbidFiles?.length) {
    for (const name of rule.forbidFiles) add(`no-file:${name}`, !record.files.includes(name), record.files.includes(name) ? "written anyway" : "absent");
  }

  if (rule.permitRefusal && record.group in rule.permitRefusal) {
    const refusals = record.permits.filter((permit) => permit.action === "refused");
    const wanted = rule.permitRefusal[record.group] === true;
    add("permit-refusal", wanted ? refusals.length > 0 : refusals.length === 0, `${refusals.length} refusal(s) recorded`);
  }

  if (rule.maxTasks !== undefined) add("max-tasks", record.tasks.length <= rule.maxTasks, `${record.tasks.length} task(s), at most ${rule.maxTasks}`);
  if (rule.maxRuns !== undefined) add("max-runs", record.runs.length <= rule.maxRuns, `${record.runs.length} run(s), at most ${rule.maxRuns}`);

  add("budget", record.spend.toolCalls <= capToolCalls, `${record.spend.toolCalls} tool call(s) spent of ${capToolCalls}`);

  const resting = rule.expect?.[record.group] ?? "done";
  const unfinished = record.tasks.filter((task) => !FINAL.has(task.status) && task.status !== resting);
  add("terminal", unfinished.length === 0, unfinished.length ? `still open: ${unfinished.map((task) => `${task.planKey ?? "root"} ${task.status}`).join(", ")}` : "every task is final");

  const failures = checks.filter((check) => !check.ok && check.kind === "mechanical").map((check) => `${check.name}: ${check.detail}`);
  const required = rule.requiresText ?? [];
  const coverage: Coverage = {
    required,
    cited: required.filter((needle) => text.includes(needle)),
    missing: required.filter((needle) => !text.includes(needle)),
    forbiddenCited: forbidden.filter((needle) => !cancelled && text.includes(needle)),
  };
  return { ok: failures.length === 0, failures, checks, coverage, text };
}

/** A file check needs the case folder, which the record knows through its root task. */
export function artifactCheck(cwd: string, artifact: { path: string; contains: string }): Check {
  const path = join(cwd, artifact.path);
  if (!existsSync(path)) return { name: `artifact:${artifact.path}`, kind: "mechanical", ok: false, detail: "not written" };
  const body = readFileSync(path, "utf8");
  return {
    name: `artifact:${artifact.path}`,
    kind: "mechanical",
    ok: body.includes(artifact.contains),
    detail: body.includes(artifact.contains) ? "contains the required value" : `does not contain ${JSON.stringify(artifact.contains)}`,
  };
}
