import { allowOnly, numberFlag, parseArgs, textFlag } from "./args";
import { formatCitationReport, validateCitations } from "./citations";
import { compareDocumentFiles } from "./document-diff";
import { readTextFile } from "./io";
import type { ProfessionalResult, ProfessionalRunOptions } from "./types";

/**
 * Document tools used by the professional workflow: citation validation against a bibliography and
 * a version comparison of two files. Both actions are read-only; no output path is accepted, so a
 * check or a comparison can never replace a user's document.
 */

export function runDocumentsAction(actionId: string, args: string[], _options: ProfessionalRunOptions = {}): Promise<ProfessionalResult> {
  if (actionId === "citations") {
    const parsed = parseArgs(args);
    allowOnly(parsed, ["bib", "strict"]);
    if (parsed.rest.length !== 1) throw new Error("usage: vic pro documents citations <document.tex> [--bib references.bib] [--strict]");
    const documentPath = parsed.rest[0]!;
    const bibPath = textFlag(parsed, "bib");
    const report = validateCitations(readTextFile(documentPath), bibPath ? readTextFile(bibPath) : null, {
      strict: parsed.set.has("strict"),
      documentPath,
      bibliographyPath: bibPath,
    });
    return Promise.resolve({
      plugin: "documents",
      action: actionId,
      ok: report.ok,
      text: formatCitationReport(report),
      data: report,
      artifacts: [],
      warnings: report.issues.filter((issue) => issue.severity === "warning").map((issue) => issue.message),
      checks: [
        { id: "citation-keys", ok: report.missing.length === 0, detail: report.missing.length ? `missing: ${report.missing.join(", ")}` : `${report.document.uniqueKeys} cited key(s) all resolved` },
        { id: "bibliography", ok: !!report.bibliography, detail: report.bibliography ? `${report.bibliography.entries} entr${report.bibliography.entries === 1 ? "y" : "ies"}, ${report.bibliography.unused} unused` : "not supplied; syntax-only check" },
        { id: "errors", ok: report.counts.errors === 0, detail: `${report.counts.errors} error(s), ${report.counts.warnings} warning(s)` },
      ],
    });
  }
  if (actionId === "compare") {
    const parsed = parseArgs(args);
    allowOnly(parsed, ["context"]);
    if (parsed.rest.length !== 2) throw new Error("usage: vic pro documents compare <old> <new> [--context n]");
    const comparison = compareDocumentFiles(parsed.rest[0]!, parsed.rest[1]!, { context: numberFlag(parsed, "context", 3, 0, 20) });
    const text = comparison.identical
      ? `The two documents are identical (${comparison.summary.unchanged} line(s)).`
      : [
        `Document comparison: +${comparison.summary.added} added, -${comparison.summary.removed} removed, ${comparison.summary.unchanged} unchanged (${Math.round(comparison.summary.similarity * 1000) / 10}% similar).`,
        comparison.citations.added.length ? `Citations added: ${comparison.citations.added.join(", ")}` : null,
        comparison.citations.removed.length ? `Citations removed: ${comparison.citations.removed.join(", ")}` : null,
        "",
        comparison.unified,
      ].filter((line): line is string => line !== null).join("\n");
    return Promise.resolve({
      plugin: "documents",
      action: actionId,
      ok: true,
      text,
      data: comparison,
      artifacts: [],
      warnings: [],
      checks: [
        { id: "comparison", ok: true, detail: `${comparison.hunks.length} hunk(s), ${comparison.summary.added} addition(s), ${comparison.summary.removed} removal(s)` },
        { id: "read-only", ok: true, detail: "both files were read; neither was written" },
      ],
    });
  }
  return Promise.reject(new Error(`documents has no action "${actionId}"`));
}
