import { describe, expect, test } from "bun:test";
import { parsePluginResult, type PluginResult } from "../src/plugin-result";

function valid(over: Partial<PluginResult> = {}): PluginResult {
  return {
    status: "success",
    artifacts: ["out/report.md"],
    evidence: ["report.md contains the requested table"],
    checks: [{ id: "table", ok: true, detail: "2 data rows and the requested columns" }],
    missingInputs: [],
    warnings: [],
    ...over,
  };
}

describe("shared plugin receipt protocol", () => {
  test("a complete success round-trips and is trimmed", () => {
    const parsed = parsePluginResult({
      ...valid(),
      artifacts: ["  out/report.md  "],
      evidence: [" report.md contains the requested table "],
    })!;
    expect(parsed).toEqual(valid());
  });

  test("all four statuses parse only when their own evidence supports them", () => {
    expect(parsePluginResult(valid())?.status).toBe("success");
    expect(parsePluginResult(valid({ status: "partial", checks: [{ id: "table", ok: false, detail: "one row is missing" }] }))?.status).toBe("partial");
    expect(parsePluginResult(valid({ status: "partial", warnings: ["two rows were skipped"] }))?.status).toBe("partial");
    expect(parsePluginResult(valid({ status: "failed", checks: [{ id: "table", ok: false, detail: "the table could not be written" }] }))?.status).toBe("failed");
    expect(parsePluginResult(valid({ status: "failed", checks: [] }))?.status).toBe("failed");
    expect(parsePluginResult(valid({ status: "needs_input", missingInputs: ["the cohort file"], evidence: [] }))?.status).toBe("needs_input");
  });

  test("raw JSON stdout is accepted, but arbitrary strings are not", () => {
    expect(parsePluginResult(JSON.stringify(valid()))).toEqual(valid());
    expect(parsePluginResult("not json")).toBeNull();
    expect(parsePluginResult('"success"')).toBeNull();
    expect(parsePluginResult("null")).toBeNull();
  });

  test("a forged success is rejected: empty proof, failed check, or missing input", () => {
    expect(parsePluginResult(valid({ evidence: [] }))).toBeNull();
    expect(parsePluginResult(valid({ checks: [], evidence: [], artifacts: [] }))).toBeNull();
    expect(parsePluginResult(valid({ checks: [{ id: "table", ok: false, detail: "no rows" }] }))).toBeNull();
    expect(parsePluginResult(valid({ missingInputs: ["the cohort file"] }))).toBeNull();
  });

  test("contradictory statuses are rejected instead of being reported as success", () => {
    // A "partial" result with nothing partial about it.
    expect(parsePluginResult(valid({ status: "partial", checks: [] }))).toBeNull();
    // A "failed" result whose only checks all passed and which has no warning.
    expect(parsePluginResult(valid({ status: "failed", checks: [{ id: "ok", ok: true, detail: "passed" }] }))).toBeNull();
    // Missing input belongs to needs_input, not to a success/partial/failed receipt.
    expect(parsePluginResult(valid({ status: "failed", missingInputs: ["file"] }))).toBeNull();
    expect(parsePluginResult(valid({ status: "partial", missingInputs: ["file"], warnings: ["stopped"] }))).toBeNull();
    // needs_input without a named missing input is unactionable.
    expect(parsePluginResult(valid({ status: "needs_input", missingInputs: [] }))).toBeNull();
  });

  test("invalid shapes, unknown fields and duplicate check ids are refused", () => {
    expect(parsePluginResult(null)).toBeNull();
    expect(parsePluginResult([])).toBeNull();
    expect(parsePluginResult({ ...valid(), status: "ok" })).toBeNull();
    expect(parsePluginResult({ ...valid(), forged: true })).toBeNull();
    expect(parsePluginResult({ ...valid(), artifacts: "out/report.md" })).toBeNull();
    expect(parsePluginResult({ ...valid(), artifacts: [""] })).toBeNull();
    expect(parsePluginResult({ ...valid(), evidence: ["   "] })).toBeNull();
    expect(parsePluginResult({ ...valid(), checks: [{ id: "table", ok: "true", detail: "ok" }] })).toBeNull();
    expect(parsePluginResult({ ...valid(), checks: [{ id: "table", ok: true }] })).toBeNull();
    expect(parsePluginResult({ ...valid(), checks: [{ id: "table", ok: true, detail: "ok", extra: true }] })).toBeNull();
    expect(parsePluginResult(valid({ checks: [
      { id: "table", ok: true, detail: "first" },
      { id: "table", ok: false, detail: "second" },
    ] }))).toBeNull();
    expect(parsePluginResult({ ...valid(), warnings: [1] })).toBeNull();
  });
});
