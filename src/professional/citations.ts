/**
 * Deterministic citation validation for LaTeX and BibTeX.
 *
 * This module fetches nothing. It reads a document and an optional bibliography, reports cite keys
 * that have no entry, entries that are never cited, duplicate keys and missing required fields. Line
 * numbers refer to the supplied text, so a caller can point at the exact source line.
 */

export type CitationSeverity = "error" | "warning";

export interface CitationIssue {
  severity: CitationSeverity;
  code: string;
  message: string;
  key?: string;
  file?: string;
  line?: number;
}

export interface BibEntry {
  type: string;
  key: string;
  fields: Record<string, string>;
  line: number;
}

export interface ExtractedCitation {
  key: string;
  command: string;
  line: number;
}

export interface CitationReport {
  ok: boolean;
  document: {
    path: string | null;
    citations: number;
    uniqueKeys: number;
    wildcard: boolean;
  };
  bibliography: {
    path: string | null;
    entries: number;
    used: number;
    unused: number;
  } | null;
  citations: ExtractedCitation[];
  missing: string[];
  unused: string[];
  issues: CitationIssue[];
  counts: { errors: number; warnings: number };
}

export interface CitationValidationOptions {
  strict?: boolean;
  documentPath?: string;
  bibliographyPath?: string;
}

const KNOWN_TYPES = new Set(["article", "book", "booklet", "conference", "inbook", "incollection", "inproceedings", "manual", "mastersthesis", "misc", "phdthesis", "proceedings", "techreport", "unpublished", "online", "electronic", "www", "dataset", "software", "preprint"]);

const REQUIRED_FIELDS: Record<string, { all?: string[]; anyOf?: string[][] }> = {
  article: { all: ["author", "title", "journal", "year"] },
  book: { anyOf: [["author", "editor"]], all: ["title", "publisher", "year"] },
  booklet: { all: ["title"] },
  conference: { all: ["author", "title", "booktitle", "year"] },
  inbook: { anyOf: [["author", "editor"]], all: ["title", "chapter", "publisher", "year"] },
  incollection: { all: ["author", "title", "booktitle", "publisher", "year"] },
  inproceedings: { all: ["author", "title", "booktitle", "year"] },
  manual: { all: ["title"] },
  mastersthesis: { all: ["author", "title", "school", "year"] },
  misc: { all: ["title"] },
  phdthesis: { all: ["author", "title", "school", "year"] },
  proceedings: { anyOf: [["editor", "organization"]], all: ["title", "year"] },
  techreport: { all: ["author", "title", "institution", "year"] },
  unpublished: { all: ["author", "title", "note"] },
  online: { all: ["title", "url"] },
  electronic: { all: ["title", "url"] },
  www: { all: ["title", "url"] },
  dataset: { all: ["title"] },
  software: { all: ["title"] },
  preprint: { all: ["title", "author"] },
};

function lineIndex(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

function lineOf(starts: number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (starts[mid]! <= offset) low = mid + 1;
    else high = mid - 1;
  }
  return Math.max(1, high + 1);
}

/**
 * Replace `%` comments with spaces while preserving offsets and newlines. An escaped percent
 * (`\%`) is literal text and stays.
 */
export function stripLatexComments(text: string): string {
  const out = text.split("");
  for (let i = 0; i < out.length; i++) {
    if (out[i] !== "%") continue;
    let slashes = 0;
    for (let back = i - 1; back >= 0 && out[back] === "\\"; back--) slashes++;
    if (slashes % 2 === 1) continue;
    while (i < out.length && out[i] !== "\n") {
      out[i] = " ";
      i++;
    }
  }
  return out.join("");
}

function skipWhitespace(text: string, from: number): number {
  let i = from;
  while (i < text.length && /\s/.test(text[i]!)) i++;
  return i;
}

function matchingEntryEnd(text: string, open: number): number {
  const opener = text[open]!;
  const closer = opener === "{" ? "}" : ")";
  let depth = 1;
  let quoted = false;
  for (let i = open + 1; i < text.length; i++) {
    const character = text[i]!;
    if (character === "\\") {
      i++;
      continue;
    }
    if (character === '"' && opener === "(") quoted = !quoted;
    if (quoted) continue;
    if (character === opener) depth++;
    else if (character === closer) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function readFieldValue(text: string, from: number): { value: string; next: number } | null {
  let i = skipWhitespace(text, from);
  if (i >= text.length) return null;
  const first = text[i]!;
  if (first === "{" || first === '"') {
    const close = first === "{" ? "}" : '"';
    let value = "";
    let depth = 1;
    for (i++; i < text.length; i++) {
      const character = text[i]!;
      if (character === "\\") {
        value += character;
        if (i + 1 < text.length) value += text[++i]!;
        continue;
      }
      if (first === "{" && character === "{") depth++;
      else if (first === "{" && character === "}") {
        depth--;
        if (depth === 0) return { value, next: i + 1 };
      } else if (first === '"' && character === close) {
        return { value, next: i + 1 };
      }
      value += character;
    }
    return null;
  }
  const start = i;
  while (i < text.length && !/[,}\)\s]/.test(text[i]!)) i++;
  if (i === start) return null;
  return { value: text.slice(start, i), next: i };
}

function normalizeFieldValue(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Parse the BibTeX entries this checker understands. `@string`, `@comment` and `@preamble` are skipped. */
export function parseBibtex(text: string): { entries: BibEntry[]; issues: CitationIssue[] } {
  // `%` is literal inside a BibTeX field (notably in URLs), so unlike the LaTeX document path the
  // parser must not strip comments before reading values. Text outside entries is ignored by the
  // scanner anyway.
  const clean = text;
  const starts = lineIndex(clean);
  const entries: BibEntry[] = [];
  const issues: CitationIssue[] = [];
  const keys = new Set<string>();
  let cursor = 0;
  while (true) {
    const at = clean.indexOf("@", cursor);
    if (at < 0) break;
    cursor = at + 1;
    const typeMatch = /^[A-Za-z]+/.exec(clean.slice(cursor));
    if (!typeMatch) continue;
    const type = typeMatch[0].toLowerCase();
    cursor += typeMatch[0].length;
    const open = skipWhitespace(clean, cursor);
    if (clean[open] !== "{" && clean[open] !== "(") continue;
    const end = matchingEntryEnd(clean, open);
    const line = lineOf(starts, at);
    if (end < 0) {
      issues.push({ severity: "error", code: "unterminated-entry", message: `entry @${type} starting on line ${line} has no matching closing delimiter`, line });
      break;
    }
    const bodyStart = open + 1;
    const body = clean.slice(bodyStart, end);
    cursor = end + 1;
    if (type === "string" || type === "preamble" || type === "comment") continue;
    let i = skipWhitespace(body, 0);
    const keyMatch = /^[^\s,{}()]+/.exec(body.slice(i));
    if (!keyMatch) {
      issues.push({ severity: "error", code: "missing-key", message: `@${type} entry on line ${line} has no citation key`, line });
      continue;
    }
    const key = keyMatch[0];
    i += key.length;
    const fields: Record<string, string> = {};
    while (i < body.length) {
      i = skipWhitespace(body, i);
      if (i >= body.length) break;
      if (body[i] === ",") {
        i++;
        continue;
      }
      const name = /^[A-Za-z][A-Za-z0-9_-]*/.exec(body.slice(i));
      if (!name) {
        issues.push({ severity: "error", code: "malformed-field", message: `@${type}{${key}} has an unreadable field near line ${lineOf(starts, bodyStart + i)}`, key, line: lineOf(starts, bodyStart + i) });
        break;
      }
      i += name[0].length;
      i = skipWhitespace(body, i);
      if (body[i] !== "=") {
        issues.push({ severity: "error", code: "malformed-field", message: `field "${name[0]}" in @${type}{${key}} has no "="`, key, line });
        break;
      }
      i++;
      const field = readFieldValue(body, i);
      if (!field) {
        issues.push({ severity: "error", code: "malformed-field", message: `field "${name[0]}" in @${type}{${key}} has no readable value`, key, line });
        break;
      }
      fields[name[0].toLowerCase()] = normalizeFieldValue(field.value);
      i = field.next;
    }
    if (keys.has(key)) {
      issues.push({ severity: "error", code: "duplicate-key", message: `duplicate bibliography key "${key}" at line ${line}`, key, line });
      continue;
    }
    keys.add(key);
    if (!KNOWN_TYPES.has(type)) issues.push({ severity: "warning", code: "unknown-entry-type", message: `unknown entry type "@${type}" for "${key}"`, key, line });
    entries.push({ type, key, fields, line });
  }
  return { entries, issues };
}

/** Extract common LaTeX cite commands, including optional notes and `\nocite{*}`. */
export function extractCitations(text: string): { citations: ExtractedCitation[]; wildcard: boolean; issues: CitationIssue[] } {
  const clean = stripLatexComments(text);
  const starts = lineIndex(clean);
  const citations: ExtractedCitation[] = [];
  const issues: CitationIssue[] = [];
  let wildcard = false;
  const commandPattern = /\\([A-Za-z]*cite[A-Za-z]*|nocite)\*?/g;
  for (const match of clean.matchAll(commandPattern)) {
    const command = match[1]!;
    const line = lineOf(starts, match.index ?? 0);
    let cursor = (match.index ?? 0) + match[0].length;
    // Up to two optional arguments, as in \citep[see][p.~3]{key}.
    for (let optional = 0; optional < 2; optional++) {
      const next = skipWhitespace(clean, cursor);
      if (clean[next] !== "[") break;
      const close = clean.indexOf("]", next + 1);
      if (close < 0) break;
      cursor = close + 1;
    }
    let groups = 0;
    while (true) {
      const next = skipWhitespace(clean, cursor);
      if (clean[next] !== "{") break;
      const close = clean.indexOf("}", next + 1);
      if (close < 0) break;
      const body = clean.slice(next + 1, close);
      const keys = body.split(",").map((key) => key.trim()).filter(Boolean);
      if (!keys.length) issues.push({ severity: "warning", code: "empty-citation", message: `\\${command}{} has no citation key`, line });
      for (const key of keys) {
        if (key === "*") {
          if (command === "nocite") wildcard = true;
          else issues.push({ severity: "warning", code: "wildcard-cite", message: `\\${command}{*}" only has meaning with \\nocite`, line });
          continue;
        }
        citations.push({ key, command, line });
      }
      cursor = close + 1;
      groups += 1;
      // biblatex's \cites/\parencites accept several mandatory groups; ordinary commands take one.
      if (!/cites$/i.test(command)) break;
    }
    if (groups) commandPattern.lastIndex = Math.max(commandPattern.lastIndex, cursor);
  }
  return { citations, wildcard, issues };
}

/**
 * Validate a document against a bibliography. A bibliography is optional; without one, only the
 * citation syntax is checked and the report explicitly says so.
 */
export function validateCitations(document: string, bibliography?: string | null, options: CitationValidationOptions = {}): CitationReport {
  const bib = bibliography === null || bibliography === undefined ? null : parseBibtex(bibliography);
  const extracted = extractCitations(document);
  const issues: CitationIssue[] = [...extracted.issues, ...(bib?.issues ?? [])];
  const entries = bib?.entries ?? [];
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  const cited = new Set(extracted.citations.map((citation) => citation.key));
  const missing: string[] = [];
  const firstLine = new Map<string, number>();
  for (const citation of extracted.citations) if (!firstLine.has(citation.key)) firstLine.set(citation.key, citation.line);
  if (bib) {
    for (const key of cited) {
      if (!byKey.has(key)) {
        missing.push(key);
        issues.push({ severity: "error", code: "missing-entry", message: `citation key "${key}" has no bibliography entry`, key, file: options.documentPath, line: firstLine.get(key) });
      }
    }
  } else {
    issues.push({ severity: "warning", code: "no-bibliography", message: "no bibliography was supplied; only citation syntax was checked", file: options.documentPath });
  }
  const unused = bib && !extracted.wildcard ? entries.filter((entry) => !cited.has(entry.key)).map((entry) => entry.key) : [];
  if (bib && unused.length) {
    issues.push({ severity: "warning", code: "unused-entries", message: `${unused.length} bibliography entr${unused.length === 1 ? "y is" : "ies are"} never cited`, file: options.bibliographyPath });
  }
  if (bib) {
    const doiSeen = new Map<string, string>();
    for (const entry of entries) {
      const requirements = REQUIRED_FIELDS[entry.type];
      if (requirements) {
        for (const field of requirements.all ?? []) {
          if (!entry.fields[field]) {
            issues.push({ severity: options.strict ? "error" : "warning", code: "missing-field", message: `@${entry.type}{${entry.key}} is missing required field "${field}"`, key: entry.key, file: options.bibliographyPath, line: entry.line });
          }
        }
        for (const alternatives of requirements.anyOf ?? []) {
          if (!alternatives.some((field) => !!entry.fields[field])) {
            issues.push({ severity: options.strict ? "error" : "warning", code: "missing-field", message: `@${entry.type}{${entry.key}} needs one of ${alternatives.join(" or ")}`, key: entry.key, file: options.bibliographyPath, line: entry.line });
          }
        }
      }
      const year = entry.fields.year;
      if (year && !/^\d{4}$/.test(year)) issues.push({ severity: "warning", code: "suspicious-year", message: `@${entry.type}{${entry.key}} has a non-four-digit year "${year}"`, key: entry.key, file: options.bibliographyPath, line: entry.line });
      const doi = entry.fields.doi;
      if (doi) {
        if (!/^10\.\d{4,9}\/\S+$/.test(doi)) issues.push({ severity: "warning", code: "suspicious-doi", message: `@${entry.type}{${entry.key}} has an invalid DOI "${doi}"`, key: entry.key, file: options.bibliographyPath, line: entry.line });
        const existing = doiSeen.get(doi.toLowerCase());
        if (existing) issues.push({ severity: "warning", code: "duplicate-doi", message: `"${entry.key}" and "${existing}" share the DOI ${doi}`, key: entry.key, file: options.bibliographyPath, line: entry.line });
        else doiSeen.set(doi.toLowerCase(), entry.key);
      }
    }
  }
  const errors = issues.filter((issue) => issue.severity === "error").length;
  const warnings = issues.filter((issue) => issue.severity === "warning").length;
  return {
    ok: errors === 0,
    document: { path: options.documentPath ?? null, citations: extracted.citations.length, uniqueKeys: cited.size, wildcard: extracted.wildcard },
    bibliography: bib ? { path: options.bibliographyPath ?? null, entries: entries.length, used: entries.length - unused.length, unused: unused.length } : null,
    citations: extracted.citations,
    missing,
    unused,
    issues,
    counts: { errors, warnings },
  };
}

export function formatCitationReport(report: CitationReport): string {
  const lines = [
    `${report.ok ? "Citation check passed" : "Citation check failed"}: ${report.document.citations} citation(s), ${report.document.uniqueKeys} unique key(s).`,
  ];
  if (report.bibliography) lines.push(`bibliography: ${report.bibliography.entries} entr${report.bibliography.entries === 1 ? "y" : "ies"}, ${report.bibliography.used} used, ${report.bibliography.unused} unused${report.bibliography.path ? ` (${report.bibliography.path})` : ""}.`);
  else lines.push("bibliography: not supplied (syntax-only check).");
  if (report.missing.length) lines.push(`missing: ${report.missing.join(", ")}`);
  if (report.unused.length) lines.push(`unused: ${report.unused.slice(0, 40).join(", ")}${report.unused.length > 40 ? ` … (${report.unused.length} total)` : ""}`);
  if (report.issues.length) {
    lines.push("", "Issues:");
    for (const issue of report.issues.slice(0, 200)) {
      const where = issue.file ? `${issue.file}${issue.line ? `:${issue.line}` : ""}: ` : issue.line ? `line ${issue.line}: ` : "";
      lines.push(`- ${issue.severity}: ${where}${issue.message}`);
    }
    if (report.issues.length > 200) lines.push(`- … ${report.issues.length - 200} more issue(s)`);
  }
  return lines.join("\n");
}
