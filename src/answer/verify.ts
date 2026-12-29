/**
 * One delivery check for a direct answer and a Pi synthesis.
 *
 * The two paths produce text differently, so the rule cannot be "the writer checked it". Before a
 * reply leaves the Host, the same function rechecks the snapshot's authorization, expiry and source
 * versions, then reads the citations in the text. A fact carrying `[2]` that the snapshot no longer
 * has, a `资料库` row that was removed, a Chinese answer to an English question, or a synthesis with
 * no citation at all is refused as a whole. The language check reads the body's own prose: a title,
 * venue, note or quotation that the snapshot supplies may stay in its original language. Nothing
 * here repairs text or guesses a citation.
 */
import type { Grant } from "../context/scope";
import type { Task } from "../types";
import { readSnapshot, snapshotValidity } from "./store";
import type {
  AnswerLanguage,
  AnswerSnapshot,
  DeliveryIssue,
  DeliveryVerification,
} from "./types";

export interface DeliveryCitationSource {
  /** The 1-based source number the grounded body uses. */
  number: number;
  kind: "work" | "record" | "correction";
  /** The stable locator the claim grounding assigned. Diagnostics only, never rendered. */
  evidenceId: string;
}

export interface DeliveryCheckInput {
  /** A list of verbatim source titles can legitimately contain only a foreign language. */
  titlesOnly?: boolean;
  text: string;
  language: AnswerLanguage;
  grant: Grant;
  /** The frozen view the answer was built from. */
  snapshot?: AnswerSnapshot | null;
  snapshotId?: string | null;
  /**
   * The host-assigned sources of a grounded synthesis, in the exact order the body numbered them.
   * A record-only answer has no snapshot items of its own, so its citation numbers are checked
   * against this list instead of against `snapshot.items`. The records behind them were already
   * revalidated by the caller; this check only rejects a number the writer did not earn.
   */
  citationSources?: readonly DeliveryCitationSource[];
  /** The memory revision the read used. `undefined` asks the configured source. */
  memoryEpoch?: string | null;
  now?: number;
  allowTask?: (task: Task | null) => boolean;
  /** A synthesis must cite; a gap or clarification need not. */
  requireCitations?: boolean;
  /**
   * A direct answer is checked immediately after its read, so an unavailable graph (unknown memory
   * revision) cannot invalidate the source text it just assembled. A synthesis never sets this.
   */
  allowUnknownEpoch?: boolean;
}

function issue(code: DeliveryIssue["code"], detail: string): DeliveryIssue {
  return { code, detail };
}

/** The locators a snapshot actually contains. */
function snapshotRefs(snapshot: AnswerSnapshot | null): { rows: Set<string>; sources: Set<string> } {
  const rows = new Set<string>();
  const sources = new Set<string>();
  for (const item of snapshot?.items ?? []) {
    for (const activity of item.activities) {
      if (activity.row != null) rows.add(String(activity.row));
      if (activity.sourceId) sources.add(activity.sourceId);
    }
  }
  return { rows, sources };
}

/** The CJK letters in a string, without punctuation or full-width brackets. */
function cjkLetters(text: string): number {
  return (text.match(/[\u3400-\u9fff]/gu) ?? []).length;
}

function latinLetters(text: string): number {
  return (text.match(/[A-Za-z]/gu) ?? []).length;
}

/**
 * The snapshot's own words: a title, venue, stored note or quoted field. An answer may quote these
 * verbatim in their original language, so they are not evidence of the answer's body language.
 */
function sourceText(snapshot: AnswerSnapshot | null): string[] {
  const values: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value !== "string") return;
    const text = value.replace(/\s+/gu, " ").trim().normalize("NFKC");
    if (text.length < 2 || seen.has(text)) return;
    seen.add(text);
    values.push(text);
  };
  for (const item of snapshot?.items ?? []) {
    add(item.title);
    for (const alias of item.aliases) add(alias);
    add(item.venue);
    for (const activity of item.activities) {
      add(activity.quote);
      add(activity.topicQuote);
    }
    for (const field of Object.values(item.fields ?? {})) add(field?.value);
    if (item.historyEvidence) {
      add(item.historyEvidence.quote?.text);
      add(item.historyEvidence.originalPaper?.title);
    }
  }
  return values;
}

/** A renderer may clip a long value, so remove the longest prefix it actually printed. */
function maskSourceValue(text: string, value: string): string {
  if (value.length < 24) return text.includes(value) ? text.split(value).join(" ") : text;
  if (!text.includes(value.slice(0, 16))) return text;
  if (text.includes(value)) return text.split(value).join(" ");
  let low = 24;
  let high = value.length - 1;
  let longest = 0;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (text.includes(value.slice(0, middle))) {
      longest = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return longest ? text.split(value.slice(0, longest)).join(" ") : text;
}

/** Exempt only snapshot-backed text. Quotation marks alone do not establish provenance. */
function bodyProse(text: string, sourceValues: readonly string[]): string {
  // NFKC keeps CJK and Latin letters while making the Library card's punctuation match the stored
  // source text, so one form can be masked from the text the verify step received.
  let prose = text.normalize("NFKC");
  for (const value of sourceValues) prose = maskSourceValue(prose, value);
  return cjkLetters(prose) || latinLetters(prose) ? prose : text;
}

export function languageIssue(text: string, language: AnswerLanguage, sourceValues: readonly string[]): DeliveryIssue | null {
  const prose = bodyProse(text, sourceValues);
  const cjk = cjkLetters(prose);
  const latin = latinLetters(prose);
  if (language === "zh") {
    // An answer may quote an English title, but a Chinese question answered entirely in English is
    // not in the requested language.
    if (prose.trim().length > 20 && cjk === 0 && latin > 20) {
      return issue("language-mismatch", "the answer is in English but the question and snapshot are Chinese");
    }
    return null;
  }
  if (prose.trim().length > 20 && cjk > Math.max(12, (cjk + latin) * 0.45)) {
    return issue("language-mismatch", "the answer is in Chinese but the question and snapshot are English");
  }
  return null;
}

/**
 * Read every citation form the answer path emits.
 *
 * A citation is accepted only when the snapshot contains the row, source or numbered object. An
 * answer that cites nothing when the asked fields are factual is refused as `uncited`.
 */
export function verifyAnswerDelivery(input: DeliveryCheckInput): DeliveryVerification {
  const snapshot = input.snapshot ?? (input.snapshotId ? readSnapshot(input.snapshotId) : null);
  const issues: DeliveryIssue[] = [];
  const checked = new Set<string>();
  if (!snapshot) {
    issues.push(issue("snapshot-missing", "the answer has no readable snapshot to check against"));
  } else {
    const validity = snapshotValidity(snapshot, input.grant, input.memoryEpoch, input.now, input.allowTask, { allowUnknownEpoch: input.allowUnknownEpoch });
    if (!validity.valid) {
      const reason = validity.reason ?? "invalid";
      const code: DeliveryIssue["code"] = reason === "expired" ? "expired"
        : reason === "authorization-changed" ? "authorization-changed"
          : reason === "memory-changed" ? "memory-changed"
            : reason === "scope-revoked" ? "scope-revoked"
              : reason === "source-removed" ? "source-removed"
                : reason === "source-version-changed" ? "source-version-changed"
                  : reason === "message-removed" ? "message-removed"
                    : "authorization-changed";
      issues.push(issue(code, `the snapshot is no longer usable: ${reason}`));
    }
  }
  const refs = snapshotRefs(snapshot);
  const rows = refs.rows;
  const sources = refs.sources;
  const citationSources = new Map<number, DeliveryCitationSource>();
  for (const source of input.citationSources ?? []) {
    if (!Number.isInteger(source.number) || source.number < 1) {
      issues.push(issue("citation-unknown", "a grounded source has no valid 1-based number"));
      continue;
    }
    if (citationSources.has(source.number)) {
      issues.push(issue("citation-unknown", `grounded source [${source.number}] is numbered more than once`));
      continue;
    }
    citationSources.set(source.number, source);
  }
  const text = input.text ?? "";
  let cited = 0;
  for (const match of text.matchAll(/\[(\d{1,3})\]/gu)) {
    const ordinal = Number(match[1]);
    checked.add(`[${ordinal}]`);
    cited += 1;
    if (citationSources.size) {
      if (!citationSources.has(ordinal)) {
        issues.push(issue("citation-unknown", `citation [${ordinal}] is not one of the grounded sources`));
      }
      continue;
    }
    if (!snapshot || ordinal < 1 || ordinal > snapshot.items.length) {
      issues.push(issue("citation-unknown", `citation [${ordinal}] does not resolve to an item in this view`));
      continue;
    }
    const item = snapshot.items[ordinal - 1];
    if (!item || item.state === "withdrawn") {
      issues.push(issue("citation-unknown", `citation [${ordinal}] names a withdrawn item`));
    }
  }
  for (const match of text.matchAll(/(?:消息|message)\s*#(\d+)/giu)) {
    const row = match[1]!;
    checked.add(`#${row}`);
    cited += 1;
    if (!rows.has(row)) issues.push(issue("citation-unknown", `message citation #${row} is not in this view`));
  }
  // Ordinary prose such as “Your Library has …” is not a source locator.
  for (const match of text.matchAll(/(?:资料库|library)\s+(lib_[A-Za-z0-9_-]+)/giu)) {
    const source = match[1]!;
    checked.add(`library:${source}`);
    cited += 1;
    if (!sources.has(source)) issues.push(issue("citation-unknown", `library citation ${source} is not in this view`));
  }
  // A snapshot list renders a bare `#<row>` for an item with no source id.
  for (const match of text.matchAll(/(?:^|[\s（(·])#(\d{1,8})(?=$|[\s）)，,。；;·])/gmu)) {
    const row = match[1]!;
    if (checked.has(`#${row}`)) continue;
    checked.add(`#${row}`);
    cited += 1;
    if (!rows.has(row)) issues.push(issue("citation-unknown", `message citation #${row} is not in this view`));
  }
  // A source locator ends at the line break. A list heading ending in 来源：
  // cannot claim metadata (including publication years) from the following row.
  for (const match of text.matchAll(/来源[:：][^\S\r\n]*([^\r\n]+)/gu)) {
    for (const token of match[1]!.split(/[、,;；\s]+/u).filter(Boolean)) {
      const row = /^#?(\d{1,8})$/u.exec(token)?.[1];
      if (row) {
        checked.add(`#${row}`);
        cited += 1;
        if (!rows.has(row)) issues.push(issue("citation-unknown", `source reference #${row} is not in this view`));
      }
      const source = /^(?:资料库|library)\s*([A-Za-z0-9_-]+)$/iu.exec(token)?.[1];
      if (source) {
        checked.add(`library:${source}`);
        cited += 1;
        if (!sources.has(source)) issues.push(issue("citation-unknown", `library reference ${source} is not in this view`));
      }
    }
  }
  if (input.requireCitations && cited === 0) {
    issues.push(issue("uncited", "the answer makes factual claims without a citation"));
  }
  const language = input.titlesOnly ? null : languageIssue(text, input.language, sourceText(snapshot));
  if (language) issues.push(language);
  const unique = [...new Map(issues.map((entry) => [`${entry.code}:${entry.detail}`, entry])).values()];
  return {
    ok: unique.length === 0,
    issues: unique,
    language: input.language,
    snapshotId: snapshot?.id ?? input.snapshotId ?? null,
    checkedCitations: [...checked],
  };
}

/** What the person is told instead of a reply that failed the check. */
export function deliveryFallback(language: AnswerLanguage, verification: DeliveryVerification): string {
  const sourceChanged = verification.issues.some((entry) =>
    ["expired", "authorization-changed", "memory-changed", "scope-revoked", "source-removed", "source-version-changed", "message-removed", "snapshot-missing"].includes(entry.code));
  if (language === "zh") {
    return sourceChanged
      ? "这次结果不能交付：来源、授权或记忆版本已经变化。请重新提问，我会按当前可读范围重新核对。"
      : "这次结果未通过交付核验（引用或语言不一致），我不会把它当作已核实答案。请重新提问，我会从来源重新整理。";
  }
  return sourceChanged
    ? "This answer cannot be delivered: the sources, authorization or memory revision changed. Ask again and I will check the current readable record."
    : "This answer did not pass the delivery check (citations or language). I will not present it as verified. Ask again and I will rebuild it from the sources.";
}
