import { basename } from "node:path";
import { extractCitations } from "./citations";
import { readTextFile } from "./io";

/**
 * Line-based document comparison.
 *
 * The diff is deterministic and local: an LCS-style Myers diff over lines, rendered as both a
 * structured list of hunks and a unified diff. Citation keys are compared separately so a revision
 * that only changes a source can be seen without reading every changed paragraph. Files are read,
 * never written.
 */

export type DocumentDiffKind = "context" | "add" | "remove";

export interface DocumentDiffLine {
  kind: DocumentDiffKind;
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface DocumentHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DocumentDiffLine[];
}

export interface DocumentComparison {
  identical: boolean;
  summary: {
    added: number;
    removed: number;
    unchanged: number;
    similarity: number;
  };
  hunks: DocumentHunk[];
  unified: string;
  citations: {
    added: string[];
    removed: string[];
  };
}

export interface DocumentDiffOptions {
  context?: number;
  oldLabel?: string;
  newLabel?: string;
}

interface Operation {
  kind: "equal" | "add" | "remove";
  text: string;
}

const MAX_LINES = 20_000;
const MAX_EDIT_DISTANCE = 8_000;

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.replace(/\r\n|\r/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function diffOperations(oldLines: string[], newLines: string[]): Operation[] {
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) suffix++;
  const a = oldLines.slice(prefix, oldLines.length - suffix);
  const b = newLines.slice(prefix, newLines.length - suffix);
  const head: Operation[] = oldLines.slice(0, prefix).map((text) => ({ kind: "equal" as const, text }));
  const tail: Operation[] = oldLines.slice(oldLines.length - suffix).map((text) => ({ kind: "equal" as const, text }));
  if (!a.length) return [...head, ...b.map((text) => ({ kind: "add" as const, text })), ...tail];
  if (!b.length) return [...head, ...a.map((text) => ({ kind: "remove" as const, text })), ...tail];

  const n = a.length;
  const m = b.length;
  const max = n + m;
  if (max > MAX_EDIT_DISTANCE) throw new Error(`documents differ in too many lines to compare (${max}); split the comparison or raise the limit`);
  const v = new Map<number, number>();
  v.set(1, 0);
  const trace: Map<number, number>[] = [];
  let finalD = -1;
  for (let d = 0; d <= max; d++) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      const down = v.get(k + 1) ?? Number.NEGATIVE_INFINITY;
      const right = v.get(k - 1) ?? Number.NEGATIVE_INFINITY;
      let x: number;
      if (k === -d || (k !== d && right < down)) x = down === Number.NEGATIVE_INFINITY ? 0 : down;
      else x = (right === Number.NEGATIVE_INFINITY ? 0 : right) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v.set(k, x);
      if (x >= n && y >= m) {
        finalD = d;
        break;
      }
    }
    if (finalD >= 0) break;
  }
  if (finalD < 0) throw new Error("the document comparison did not converge");
  const body: Operation[] = [];
  let x = n;
  let y = m;
  for (let d = finalD; d > 0; d--) {
    const previous = trace[d]!;
    const k = x - y;
    const down = previous.get(k + 1) ?? Number.NEGATIVE_INFINITY;
    const right = previous.get(k - 1) ?? Number.NEGATIVE_INFINITY;
    const previousK = k === -d || (k !== d && right < down) ? k + 1 : k - 1;
    const previousX = previous.get(previousK) ?? 0;
    const previousY = previousX - previousK;
    while (x > previousX && y > previousY) {
      body.push({ kind: "equal", text: a[x - 1]! });
      x--;
      y--;
    }
    if (x === previousX) {
      if (y > 0) body.push({ kind: "add", text: b[y - 1]! });
      y--;
    } else {
      if (x > 0) body.push({ kind: "remove", text: a[x - 1]! });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    body.push({ kind: "equal", text: a[x - 1]! });
    x--;
    y--;
  }
  while (x > 0) {
    body.push({ kind: "remove", text: a[x - 1]! });
    x--;
  }
  while (y > 0) {
    body.push({ kind: "add", text: b[y - 1]! });
    y--;
  }
  body.reverse();
  // The defensive counters above can only be off by an empty tail after a malformed trace; a
  // consistency check is cheaper than returning a silently wrong diff.
  if (body.filter((operation) => operation.kind !== "add").length !== n || body.filter((operation) => operation.kind !== "remove").length !== m) {
    throw new Error("the document comparison produced an inconsistent representation");
  }
  return [...head, ...body, ...tail];
}

function numberedOperations(operations: Operation[]): DocumentDiffLine[] {
  let oldLine = 1;
  let newLine = 1;
  return operations.map((operation) => {
    if (operation.kind === "equal") {
      const line = { kind: "context" as const, text: operation.text, oldLine, newLine };
      oldLine++;
      newLine++;
      return line;
    }
    if (operation.kind === "remove") {
      const line = { kind: "remove" as const, text: operation.text, oldLine, newLine: null };
      oldLine++;
      return line;
    }
    const line = { kind: "add" as const, text: operation.text, oldLine: null, newLine };
    newLine++;
    return line;
  });
}

function buildHunks(lines: (DocumentDiffLine & { index: number })[], context: number): DocumentHunk[] {
  const changed = lines.map((line, index) => (line.kind === "context" ? -1 : index)).filter((index) => index >= 0);
  if (!changed.length) return [];
  const ranges: { from: number; to: number }[] = [];
  for (const index of changed) {
    const from = Math.max(0, index - context);
    const to = Math.min(lines.length, index + context + 1);
    const last = ranges.at(-1);
    if (last && from <= last.to) last.to = Math.max(last.to, to);
    else ranges.push({ from, to });
  }
  const oldBefore: number[] = [0];
  const newBefore: number[] = [0];
  for (const line of lines) {
    oldBefore.push(oldBefore.at(-1)! + (line.oldLine !== null ? 1 : 0));
    newBefore.push(newBefore.at(-1)! + (line.newLine !== null ? 1 : 0));
  }
  return ranges.map((range) => {
    const oldCount = oldBefore[range.to]! - oldBefore[range.from]!;
    const newCount = newBefore[range.to]! - newBefore[range.from]!;
    const first = lines[range.from]!;
    return {
      oldStart: first.oldLine ?? (oldCount ? oldBefore[range.from]! + 1 : oldBefore[range.from]!),
      oldCount,
      newStart: first.newLine ?? (newCount ? newBefore[range.from]! + 1 : newBefore[range.from]!),
      newCount,
      lines: lines.slice(range.from, range.to),
    };
  });
}

function renderUnified(hunks: DocumentHunk[], oldLabel: string, newLabel: string): string {
  const out = [`--- ${oldLabel}`, `+++ ${newLabel}`];
  for (const hunk of hunks) {
    out.push(`@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`);
    for (const line of hunk.lines) out.push(`${line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " "}${line.text}`);
  }
  return `${out.join("\n")}\n`;
}

export function compareDocuments(oldText: string, newText: string, options: DocumentDiffOptions = {}): DocumentComparison {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  if (oldLines.length > MAX_LINES || newLines.length > MAX_LINES) throw new Error(`documents must be at most ${MAX_LINES} lines each`);
  const operations = diffOperations(oldLines, newLines);
  const lines = numberedOperations(operations).map((line, index) => ({ ...line, index }));
  const hunks = buildHunks(lines, Math.max(0, Math.min(20, options.context ?? 3)));
  const added = operations.filter((operation) => operation.kind === "add").length;
  const removed = operations.filter((operation) => operation.kind === "remove").length;
  const unchanged = operations.filter((operation) => operation.kind === "equal").length;
  const oldCitations = new Set(extractCitations(oldText).citations.map((citation) => citation.key));
  const newCitations = new Set(extractCitations(newText).citations.map((citation) => citation.key));
  const citationAdded = [...newCitations].filter((key) => !oldCitations.has(key)).sort();
  const citationRemoved = [...oldCitations].filter((key) => !newCitations.has(key)).sort();
  return {
    identical: added === 0 && removed === 0,
    summary: {
      added,
      removed,
      unchanged,
      similarity: Math.max(oldLines.length, newLines.length) === 0 ? 1 : Math.round((unchanged / Math.max(oldLines.length, newLines.length)) * 1000) / 1000,
    },
    hunks,
    unified: renderUnified(hunks, options.oldLabel ?? "old", options.newLabel ?? "new"),
    citations: { added: citationAdded, removed: citationRemoved },
  };
}

export function unifiedDiff(oldText: string, newText: string, options: DocumentDiffOptions = {}): string {
  return compareDocuments(oldText, newText, options).unified;
}

export function compareDocumentFiles(oldPath: string, newPath: string, options: DocumentDiffOptions = {}): DocumentComparison & { oldPath: string; newPath: string } {
  const oldText = readTextFile(oldPath);
  const newText = readTextFile(newPath);
  return {
    ...compareDocuments(oldText, newText, {
      ...options,
      oldLabel: options.oldLabel ?? `a/${basename(oldPath)}`,
      newLabel: options.newLabel ?? `b/${basename(newPath)}`,
    }),
    oldPath,
    newPath,
  };
}
