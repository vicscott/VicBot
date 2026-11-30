import type { EvidenceBundle, SourceRef } from "./types";

/**
 * A bibliography for the evidence bundle.
 *
 * Keys are derived from the normalized URL only, so the same source gets the same key in every
 * conversation and every export. Nothing here fetches a page or infers authors, publication years
 * or access dates: the only date in an entry is when the URL entered VicBot's record, and a
 * harness-reported access time stays marked unverified. A truncated URL is not a usable citation,
 * so it is omitted from an export while remaining visible in the evidence bundle.
 */

const BIB_ESCAPES: Record<string, string> = {
  "\\": "\\textbackslash{}",
  // BibTeX counts braces structurally even when they are preceded by a backslash, so `\{`/`\}`
  // would still close or unbalance the field. The textcomp macros print a literal brace while
  // leaving the field's brace count untouched.
  "{": "\\textbraceleft{}",
  "}": "\\textbraceright{}",
  "%": "\\%",
  "&": "\\&",
  "#": "\\#",
  _: "\\_",
  $: "\\$",
  "~": "\\textasciitilde{}",
  "^": "\\textasciicircum{}",
};

export function bibEscape(value: string): string {
  return value.replace(/[\\{}%&#_$~^]/g, (c) => BIB_ESCAPES[c]!);
}

/** A stable key such as `vicbot8f14e45fceea`; the hash is over the normalized URL. */
export function citationKey(url: string): string {
  const hash = new Bun.CryptoHasher("sha256").update(url).digest("hex").slice(0, 12);
  return `vicbot${hash}`;
}

const BIB_KEY = /^[A-Za-z0-9][A-Za-z0-9:_.+-]*$/;

/** A key cannot carry a newline, brace or comma into the entry; a bad one falls back to the URL key. */
function entryKey(s: SourceRef): string {
  const key = typeof s.citationKey === "string" ? s.citationKey : "";
  return BIB_KEY.test(key) ? key : citationKey(s.url);
}

/** One line with no C0 or C1 controls: a record value must not be able to start a new line. */
const oneLine = (s: string): string => s.replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ").replace(/\s+/g, " ").trim();
const iso = (ts: number): string => new Date(ts).toISOString().slice(0, 10);

/** Percent-encode characters that would break a BibTeX `\url{}` argument. Keep `%` itself. */
export function bibUrl(url: string): string {
  return url.replace(/[\u0000- \u007F-\u009F\\{}#]/g, (c) => {
    try {
      return encodeURIComponent(c);
    } catch {
      return "";
    }
  });
}

/** A BibTeX field value: one line, control-free, and with structurally safe braces escaped. */
export function bibText(value: string): string {
  return bibEscape(oneLine(value));
}

/** A RIS field value: one line and control-free, because RIS has no escaping convention. */
export function risText(value: string): string {
  return oneLine(value);
}

function provenance(s: SourceRef): string {
  const accessed = s.reports.flatMap((r) => (r.accessedAt ? [iso(r.accessedAt)] : []));
  return oneLine(
    [
      "Observed in the VicBot record; not proof that the page supports the answer.",
      s.cited ? "Cited in an answer." : null,
      s.consulted ? `Seen in a tool input${s.tools.length ? ` via ${s.tools.join(", ")}` : ""}.` : null,
      s.reported ? `Fetch reported by ${s.reportedBy.join(", ") || "the harness"} (unverified).` : null,
      accessed.length ? `Harness-reported access ${accessed.join(", ")} (unverified).` : null,
      `First seen in the record ${iso(s.firstSeen)}.`,
      s.taskIds.length ? `Conversation task(s): ${s.taskIds.map((id) => `#${id}`).join(", ")}.` : null,
    ]
      .filter((x): x is string => !!x)
      .join(" "),
  );
}

function titleOf(s: SourceRef): string {
  return oneLine(s.title ?? "") || s.host;
}

export interface BibliographyMeta {
  conversationId?: string;
  /** Why the source list is incomplete (for example a cap). BibTeX can carry this as a comment. */
  incomplete?: string[];
}

/** BibTeX for every complete source in the evidence view. Partial URLs are omitted, with a count. */
export function bibtexForSources(sources: SourceRef[], meta: BibliographyMeta = {}): string {
  const complete = sources.filter((s) => !s.partial);
  const omitted = sources.length - complete.length;
  const head = [
    "% VicBot evidence bibliography.",
    meta.conversationId ? `% Conversation: #${oneLine(meta.conversationId)}.` : null,
    "% Keys are derived from each normalized URL; no authors, publication years or access dates were inferred.",
    omitted ? `% ${omitted} source(s) omitted: the URL was truncated in the record and is not linkable.` : null,
    ...(meta.incomplete?.length ? [`% Incomplete export: ${oneLine(meta.incomplete.join("; "))}.`] : []),
    complete.length ? null : "% No complete source URLs were recorded in this conversation.",
  ]
    .filter((x): x is string => !!x)
    .join("\n");
  if (!complete.length) return `${head}\n`;
  const entries = complete.map((s) =>
    [
      `@misc{${entryKey(s)},`,
      `  title = {${bibText(titleOf(s))}},`,
      `  howpublished = {\\url{${bibUrl(s.url)}}},`,
      `  note = {${bibText(provenance(s))}}`,
      "}",
    ].join("\n"),
  );
  return `${head}\n\n${entries.join("\n\n")}\n`;
}

/** RIS for every complete source. An empty result is empty because RIS has no comment convention. */
export function risForSources(sources: SourceRef[]): string {
  return sources
    .filter((s) => !s.partial)
    .map((s) =>
      [
        "TY  - ELEC",
        `ID  - ${risText(entryKey(s))}`,
        `TI  - ${risText(titleOf(s))}`,
        `UR  - ${risText(s.url)}`,
        `N1  - ${risText(provenance(s))}`,
        "ER  - ",
      ].join("\r\n"),
    )
    .join("\r\n\r\n") + (sources.some((s) => !s.partial) ? "\r\n" : "");
}

export function evidenceBibTeX(bundle: EvidenceBundle): string {
  const incomplete = [
    bundle.sourcesTruncated ? "the source ledger hit its 500-source cap" : null,
    bundle.tasksTruncated ? "the conversation tree was cut at 60 tasks" : null,
  ].filter((x): x is string => !!x);
  return bibtexForSources(bundle.sources, { conversationId: bundle.conversation.id, incomplete });
}

export function evidenceRIS(bundle: EvidenceBundle): string {
  return risForSources(bundle.sources);
}
