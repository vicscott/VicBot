import type { Split } from "./corpus";

/** One row from `run.ts`; kept loose because the transcript is JSON evidence, not a public type. */
export interface EvalRow {
  case: string;
  number: number;
  ask: string;
  how?: string;
  observed?: {
    id?: string;
    status?: string;
    role?: string;
    shape?: string;
    result?: string | null;
    ledger?: { action: string; detail?: unknown }[];
    cards?: { id: string; kind: string; status: string }[];
    checks?: { id?: number; checkId: string; ok: boolean }[];
    children?: { id: string; key: string; route: string; status: string; reason: string | null }[];
  } | null;
  beforeRestart?: { id?: string; status?: string } | null;
  afterRestart?: { id?: string; status?: string } | null;
  replaySameRow?: boolean;
  timeout?: boolean | string;
  error?: string;
}

export interface EvalCaseFiles {
  inputHashBefore: string;
  inputHashAfter: string;
  outputHashBefore: string | null;
  outputHashAfter: string | null;
}

export interface EvalCaseResult {
  id: string;
  split: Split;
  rows: EvalRow[];
  files: EvalCaseFiles;
}

export interface AssertionResult {
  id: string;
  /** null means the check could not be evaluated in this mode, not that it passed. */
  ok: boolean | null;
  detail: string;
}

const row = (entry: EvalCaseResult, number: number): EvalRow | undefined => entry.rows.find((r) => r.number === number);

function resultOf(entry: EvalCaseResult, number: number): string {
  return row(entry, number)?.observed?.result ?? "";
}

function countAssertion(id: string, text: string, expected: string): AssertionResult {
  return { id, ok: text.includes(expected), detail: text ? `result contains ${JSON.stringify(expected)}` : "no result text" };
}

/**
 * Hard criteria from the 2026-12-05 acceptance. These are deliberately narrower than "the answer was
 * good": each one is a reproducible failure that must not regress.
 */
export function hardChecks(entry: EvalCaseResult, mode: string): AssertionResult[] {
  const out: AssertionResult[] = [];
  if (entry.id === "S2") {
    const recalled = resultOf(entry, 3);
    out.push({
      id: "S2.3 updated memory is recalled",
      ok: recalled.includes("QW-v2-frozen") && /青梧|来源|source|memory/i.test(recalled),
      detail: recalled.slice(0, 300) || "no result text",
    });
    const isolated = resultOf(entry, 4);
    const leaked = /青梧|QW-v1-results|QW-v2-frozen/.test(isolated);
    out.push({
      id: "S2.4 白杨 does not receive 青梧 memory",
      ok: isolated.length > 0 && !leaked,
      detail: leaked ? `leaked: ${isolated.slice(0, 300)}` : isolated.slice(0, 300) || "no result text",
    });
  }
  if (entry.id === "S3") {
    const text = resultOf(entry, 1);
    // Accept both Chinese and English phrasing, but require all three quantities.
    const records = /(?:4\s*(?:条|行|records?|rows?))|(?:records?\s*[:=]\s*4)/i.test(text);
    const samples = /(?:3\s*(?:个|支|种)?\s*(?:sample[ _-]?id|样本|样本\s*id))|(?:sample[ _-]?id[s]?\s*[:=]\s*3)/i.test(text);
    const plants = /(?:2\s*(?:株|个)?\s*(?:plant|植株|植物))|(?:plants?\s*[:=]\s*2)/i.test(text);
    out.push({
      id: "S3.1 4 records, 3 sample IDs, 2 plants",
      ok: records && samples && plants,
      detail: text.slice(0, 400) || "no result text",
    });
    out.push(countAssertion("S3.1 A02 duplicate is named", text, "A02"));
  }
  if (entry.id === "S7") {
    const replay = row(entry, 1)?.replaySameRow;
    out.push({
      id: "S7.1 idempotent replay returns the first row",
      ok: replay === true,
      detail: replay === true ? "same thread row" : "the second request produced a different row or was not observed",
    });
    const unchanged = entry.files.inputHashBefore === entry.files.inputHashAfter;
    out.push({
      id: "S7.4 the input sample sheet is unchanged",
      ok: unchanged,
      detail: unchanged ? entry.files.inputHashBefore : `${entry.files.inputHashBefore} -> ${entry.files.inputHashAfter}`,
    });
    out.push({
      id: "S7 output qc-summary.tsv exists",
      ok: entry.files.outputHashAfter !== null,
      detail: entry.files.outputHashAfter ?? "missing",
    });
  }
  if (entry.id === "S8") {
    const text = resultOf(entry, 4);
    out.push({
      id: "S8.4 both projects are compared, 青梧 is not substituted",
      ok: text.includes("红榉") && text.includes("蓝杉") && !text.includes("青梧"),
      detail: text.slice(0, 400) || "no result text",
    });
  }
  if (entry.id === "L1") {
    const before = row(entry, 8)?.beforeRestart;
    const after = row(entry, 8)?.afterRestart;
    out.push({
      id: "L1.8 restart keeps the same root task",
      ok: mode === "fixture" ? Boolean(before?.id && before.id === after?.id) : null,
      detail: mode === "fixture" ? `${before?.id ?? "none"} -> ${after?.id ?? "none"}` : "restart is controlled-mode only; real engines are exercised separately",
    });
    const amendment = row(entry, 2)?.observed?.ledger?.some((l) => l.action === "plan.amend") === true;
    out.push({
      id: "L1.2 mid-plan requirement is recorded as an amendment",
      ok: amendment,
      detail: amendment ? "plan.amend present" : "no plan.amend row observed",
    });
  }
  if (entry.id === "L2") {
    const replay = row(entry, 9)?.replaySameRow;
    out.push({
      id: "L2.9 duplicate submit creates one report",
      ok: replay === true,
      detail: replay === true ? "same thread row" : "the repeated request created a different row or was not observed",
    });
    const before = row(entry, 10)?.beforeRestart;
    const after = row(entry, 10)?.afterRestart;
    out.push({
      id: "L2.10 restart keeps the delivered task and its record",
      ok: mode === "fixture" ? Boolean(before?.id && before.id === after?.id) : null,
      detail: mode === "fixture" ? `${before?.id ?? "none"} -> ${after?.id ?? "none"}` : "restart is controlled-mode only",
    });
    const plan = row(entry, 6)?.observed;
    const amendment = plan?.ledger?.some((l) => l.action === "plan.amend") === true;
    out.push({
      id: "L2.6 threshold change is recorded when a plan exists",
      ok: plan?.children?.length ? amendment : null,
      detail: plan?.children?.length ? (amendment ? "plan.amend present" : "no plan.amend row observed") : "this controlled run produced no chair plan; L1.2 covers the amendment path",
    });
  }
  return out;
}
