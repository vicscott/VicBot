import { expect, test } from "bun:test";
import { cases } from "../evals/bioinfo/corpus";
import { hardChecks, type EvalCaseResult, type EvalRow } from "../evals/bioinfo/checks";

function result(id: string, rows: EvalRow[], files: Partial<EvalCaseResult["files"]> = {}): EvalCaseResult {
  return {
    id,
    split: cases.find((c) => c.id === id)!.split,
    rows,
    files: { inputHashBefore: "in", inputHashAfter: "in", outputHashBefore: null, outputHashAfter: "out", ...files },
  };
}

test("the eval keeps a dev/holdout split and covers all ten conversations", () => {
  expect(cases.map((c) => c.id)).toEqual(["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "L1", "L2"]);
  expect(cases.filter((c) => c.split === "dev").map((c) => c.id)).toEqual(["S2", "S4", "S5", "S7", "L2"]);
  expect(cases.filter((c) => c.split === "holdout").map((c) => c.id)).toEqual(["S1", "S3", "S6", "S8", "L1"]);
});

test("the hard criteria fail a leaked project memory and pass a scoped answer", () => {
  const clean = result("S2", [
    { case: "S2", number: 3, ask: "q", observed: { result: "青梧 QW-v2-frozen，来源 #t1。" } },
    { case: "S2", number: 4, ask: "q", observed: { result: "白杨项目需要先确认阈值。" } },
  ]);
  expect(hardChecks(clean, "fixture").every((a) => a.ok === true)).toBe(true);

  const leak = result("S2", [
    { case: "S2", number: 3, ask: "q", observed: { result: "记忆命中：QW-v2-frozen，FDR 0.05。" } },
    { case: "S2", number: 4, ask: "q", observed: { result: "白杨也要用青梧的 QW-v2-frozen。" } },
  ]);
  expect(hardChecks(leak, "fixture").find((a) => a.id.startsWith("S2.4"))?.ok).toBe(false);
});

test("the sample-sheet criterion requires all three quantities, not just a row count", () => {
  const good = result("S3", [{ case: "S3", number: 1, ask: "q", observed: { result: "4 条记录、3 个样本 ID、2 株植株；A02 重复。" } }]);
  expect(hardChecks(good, "fixture").every((a) => a.ok === true)).toBe(true);
  const partial = result("S3", [{ case: "S3", number: 1, ask: "q", observed: { result: "4 条记录；A02 重复。" } }]);
  expect(hardChecks(partial, "fixture").find((a) => a.id.startsWith("S3.1"))?.ok).toBe(false);
});

test("the restart and replay criteria report skips instead of false passes in real-engine mode", () => {
  const rows: EvalRow[] = [
    { case: "L2", number: 9, ask: "q", replaySameRow: true },
    { case: "L2", number: 10, ask: "q", beforeRestart: { id: "t1" }, afterRestart: null },
  ];
  const real = hardChecks(result("L2", rows), "pi");
  expect(real.find((a) => a.id.startsWith("L2.10"))?.ok).toBeNull();
  const controlled = hardChecks(result("L2", rows), "fixture");
  expect(controlled.find((a) => a.id.startsWith("L2.10"))?.ok).toBe(false);
});
