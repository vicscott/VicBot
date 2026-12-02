import { stripVerdict } from "./engine/verdict";
import { clip, normalizeUrl, oneLine, scanUrls } from "./urls";
import { db } from "./store";
import type { ClaimMarker, ClaimRef, CitationView } from "./types";

/**
 * Claim-level citation extraction. This is deterministic reading of the final answer, not source
 * entailment: a citation counts when a URL (or a marker the answer defines) is attached to the same
 * sentence as the claim. This extraction fetches nothing, so a citation still does not prove the page
 * supports the claim; an opt-in retrieval check may separately report reachability, never support. Splitting is a heuristic; code, tables, headings, questions and source lists are skipped.
 */

const MAX_CLAIMS = 200;
const CLAIM_CHARS = 600;
const MIN_CLAIM_CHARS = 8;

const HEADING = /^\s{0,3}#{1,6}\s+/;
const RULE = /^\s*(?:[-*_]\s*){3,}$/;
const TABLE = /^\s*\|/;
const BULLET = /^\s*(?:[-*+]|\d{1,2}[.)])\s+/;
const CHECKBOX = /^\[[ xX]\]\s*/;
const IMAGE_ONLY = /^\s*!\[[^\]]*\]\([^)]*\)\s*$/;
const SOURCE_HEADING = /^\s*(?:#{1,6}\s*)?(?:sources?|references?|bibliography|works\s+cited|参考资料|参考来源|来源|参考文献)\s*[:：]?\s*$/i;
const DEF_LINE = /^\s*(?:[-*+]\s*)?\[(\^?\d{1,3})\]\s*:\s*(.+)$/;
const DEF_ENTRY = /^\s*(?:[-*+]\s*)?\[(\^?\d{1,3})\]\s+(.+)$/;
const MARKER = /\[(\^?\d{1,3}(?:\s*[,，]\s*\^?\d{1,3})*)\]/g;
const MARKDOWN_LINK = /\[[^\]\n]{1,300}\]\(\s*https?:\/\/[^\s)]+\s*\)/g;
const BARE_URL = /https?:\/\/[^\s<>"'`\]。，；：！？、（）【】「」]+/g;
const ABBREV = /(?:\b(?:e\.g|i\.e|et\s+al|vs|Dr|Mr|Mrs|Ms|No|Fig|Eq)\.|(?:\b[A-Za-z]\.){2,})$/i;
/** Structural signposts and draft introductions are meta-discourse, not world claims. */
const META_SIGNPOST =
  /^(?:(?:below|here)\s+(?:is|are)\s+(?:a|an|the)\s+(?:ready-to-paste\s+|copy-ready\s+|draft\s+|concise\s+|short\s+|structured\s+|summary\s+)?(?:draft|reply|response|letter|template|sop|table|summary|checklist|list|outline|comparison|rebuttal)\b|the\s+following\s+(?:table|list|section|draft|summary|rules|steps)\s+(?:summarizes?|lists?|shows?|outlines?|presents?)\b|(?:以下|下面)(?:是|为)(?:一版|一份|为您整理的|可直接(?:粘贴|使用|复用)的|精简后的|浓缩后的)?[^。！？\n]{0,48}(?:草稿|回复|模板|清单|表格|对比|规则|SOP|要点|总结|摘要))/i;

/**
 * Fenced code is not a claim and a URL or `[n]` marker inside inline code is not a citation.
 * Non-citation inline code identifiers (like `` `HiGHS` ``) keep their readable text with only
 * the backticks stripped so displayed claim sentences never lose words.
 */
function maskCode(text: string): string {
  let fenced = false;
  return text
    .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, " "))
    .split("\n")
    .map((line) => {
      if (/^\s*(?:```|~~~)/.test(line)) {
        fenced = !fenced;
        return " ".repeat(line.length);
      }
      if (fenced) return " ".repeat(line.length);
      return line.replace(/`([^`\n]*)`/g, (m, inner: string) => {
        if (/https?:\/\/|\[\^?\d{1,3}(?:\s*[,，]\s*\^?\d{1,3})*\]/i.test(inner)) return " ".repeat(m.length);
        return inner;
      });
    })
    .join("\n");
}

function addDef(map: Map<string, string>, marker: string, rest: string): void {
  const id = marker.replace(/^\^/, "");
  if (map.has(id)) return;
  const first = scanUrls(rest)[0];
  const url = first ? normalizeUrl(first.url) : null;
  if (url) map.set(id, url);
}

/** Markers the answer defines itself, either as `[1]: url` or as entries under a Sources heading. */
export function markerDefinitions(text: string): Map<string, string> {
  const map = new Map<string, string>();
  let inSources = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (HEADING.test(line)) {
      inSources = SOURCE_HEADING.test(line);
      continue;
    }
    const direct = DEF_LINE.exec(line);
    if (direct) {
      addDef(map, direct[1]!, direct[2]!);
      continue;
    }
    // A marker-led line that carries a URL is a source entry even without a Sources heading.
    const led = DEF_ENTRY.exec(line);
    if (led && scanUrls(led[2]!).length) {
      addDef(map, led[1]!, led[2]!);
      continue;
    }
    if (!inSources) {
      if (SOURCE_HEADING.test(line)) inSources = true;
      continue;
    }
    const entry = /^\s*(?:[-*+]\s*)?\[?(\^?\d{1,3})\]?[.):]?\s+(.+)$/.exec(line);
    if (entry) addDef(map, entry[1]!, entry[2]!);
  }
  return map;
}

function markersIn(text: string, defs: Map<string, string>): { markers: ClaimMarker[]; urls: string[]; unresolved: number } {
  // Blank URLs and markdown links first: a numeric bracket inside a URL is not a marker.
  const clean = text.replace(MARKDOWN_LINK, " ").replace(BARE_URL, " ");
  const markers: ClaimMarker[] = [];
  const urls: string[] = [];
  let unresolved = 0;
  for (const m of clean.matchAll(MARKER)) {
    const after = clean[(m.index ?? 0) + m[0].length];
    if (after === "(" || after === "[") continue;
    for (const raw of m[1]!.split(/[,，]/)) {
      const marker = raw.trim();
      if (!marker) continue;
      const url = defs.get(marker.replace(/^\^/, "")) ?? null;
      markers.push({ marker, url });
      if (url) {
        if (!urls.includes(url)) urls.push(url);
      } else unresolved += 1;
    }
  }
  return { markers, urls, unresolved };
}

function sentences(text: string): string[] {
  const parts = text.split(/(?<=[.!?])\s+|(?<=[。！？；])/u);
  const out: string[] = [];
  for (const part of parts) {
    if (out.length && ABBREV.test(out.at(-1)!)) out[out.length - 1] += ` ${part}`;
    else out.push(part);
  }
  return out;
}

/**
 * "No material changes" is a statement about the check, not a world fact. Only a sentence that starts
 * this way can be discounted, and only by a citations check that opted into allowEmpty.
 */
export function isNoChangeClaim(text: string): boolean {
  return /^(no|nothing)\s+(new\s+|material\s+|significant\s+|major\s+)?(change[sd]?|update[sd]?|finding[s]?|development[s]?|news)\b|^nothing\s+(new|changed)\b|^(没有|暂无|未见|无)[^。！？\n]{0,40}(变化|更新|新增|新发现)/i.test(text.trim());
}

function toClaim(text: string, taskId: string, defs: Map<string, string>, n: number): ClaimRef | null {
  let t = oneLine(text).replace(/^>\s?/, "").replace(/^\*\*[^*]{1,80}\*\*:?\s*/, "").replace(/^[*_]{1,3}\s*/, "").replace(/\s*[*_]{1,3}$/, "").trim();
  if (!t || /[?？]\s*$/.test(t)) return null;
  if (/^(?:sources?|references?|bibliography|参考资料|参考来源|来源|参考文献)\s*[:：]/i.test(t)) return null;
  if (/^(?:https?:\/\/\S+|!?\[[^\]]*\]\(https?:\/\/[^)]*\))$/i.test(t)) return null;
  if (t.replace(/[\s\p{P}\p{S}]/gu, "").length < MIN_CLAIM_CHARS) return null;
  if (!/[\p{L}\p{N}]/u.test(t)) return null;

  const direct = scanUrls(t).map((c) => normalizeUrl(c.url)).filter((u): u is string => u !== null);
  const marker = markersIn(t, defs);
  const sources = [...new Set([...direct, ...marker.urls])];
  if (!sources.length && !marker.markers.length && (META_SIGNPOST.test(t) || (/[:：]\s*$/.test(t) && t.length <= 120 && !/\d+(?:\.\d+)?%/.test(t)))) {
    return null;
  }
  const hasLink = /\[[^\]\n]{1,300}\]\(\s*https?:\/\//.test(t);
  const via = sources.length ? (hasLink ? "link" : direct.length ? "url" : "marker") : null;
  const reason = sources.length
    ? marker.unresolved
      ? `${marker.unresolved} marker(s) had no matching Sources entry`
      : "citation attached to the same sentence"
    : marker.markers.length
      ? "marker has no matching Sources entry"
      : "no citation in the sentence";
  return { id: `c${n}`, taskId, text: clip(t, CLAIM_CHARS), cited: sources.length > 0, via, sources, markers: marker.markers, reason };
}

export interface AnswerClaims {
  claims: ClaimRef[];
  markers: ClaimMarker[];
  unresolved: number;
  truncated: boolean;
}

/** Split one final answer into claim sentences and attach only citations found in the same sentence. */
export function claimsForAnswer(answer: string, taskId = ""): AnswerClaims {
  const text = maskCode(stripVerdict(answer));
  const defs = markerDefinitions(text);
  const raw: string[] = [];
  let paragraph: string[] = [];
  const flush = (): void => {
    if (!paragraph.length) return;
    const block = paragraph.join(" ");
    paragraph = [];
    for (const s of sentences(block)) raw.push(s);
  };
  let inSources = false;
  for (const original of text.split("\n")) {
    const line = original.replace(/^\s*>\s?/, "");
    if (!line.trim()) {
      flush();
      continue;
    }
    if (HEADING.test(line)) {
      flush();
      inSources = SOURCE_HEADING.test(line);
      continue;
    }
    if (RULE.test(line) || TABLE.test(line) || IMAGE_ONLY.test(line)) {
      flush();
      continue;
    }
    if (inSources) {
      flush();
      if (BULLET.test(line) || DEF_LINE.test(line) || /^\s*\[\^?\d{1,3}\]/.test(line) || /https?:\/\//.test(line)) continue;
      inSources = false;
    }
    if (DEF_LINE.test(line) || (DEF_ENTRY.test(line) && /https?:\/\//.test(line))) {
      flush();
      continue;
    }
    const item = BULLET.exec(line);
    if (item) {
      flush();
      const body = line.slice(item[0].length).replace(CHECKBOX, "").trim();
      for (const s of sentences(body)) raw.push(s);
      continue;
    }
    paragraph.push(line.trim());
  }
  flush();

  const claims: ClaimRef[] = [];
  for (const s of raw) {
    const c = toClaim(s, taskId, defs, claims.length + 1);
    if (c) claims.push(c);
    if (claims.length >= MAX_CLAIMS) break;
  }
  const seen = new Set<string>();
  const markers = claims
    .flatMap((c) => c.markers)
    .filter((m) => {
      const key = `${m.marker}\u0000${m.url ?? ""}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  const unresolved = claims.reduce((n, c) => n + c.markers.filter((m) => !m.url).length, 0);
  return { claims, markers, unresolved, truncated: claims.length >= MAX_CLAIMS && raw.length > claims.length };
}

/** The conversation's final answer, read from the record. Read-only; no fetch and no model call. */
export function citationsFor(id: string): CitationView {
  const store = db();
  const start = store.task(id);
  if (!start) throw new Error(`no task ${id}`);
  const root = store.task(start.rootId) ?? start;
  const answer = stripVerdict(root.result ?? "").trim();
  const found = claimsForAnswer(answer, root.id);
  const allowEmpty = root.contract.acceptance.some((c) => c.kind === "citations" && c.allowEmpty === true);
  const exemptClaims = allowEmpty ? found.claims.filter((c) => !c.cited && isNoChangeClaim(c.text)) : [];
  const claims = found.claims.map((c) => (exemptClaims.includes(c) ? { ...c, noChange: true } : c));
  const counted = found.claims.filter((c) => !exemptClaims.includes(c));
  const cited = counted.filter((c) => c.cited).length;
  const total = counted.length;
  const exempt = exemptClaims.length;
  const settled = ["done", "failed", "blocked", "cancelled"].includes(root.status);
  const state = settled ? "" : `#${root.id} is ${root.status.replace(/_/g, " ")}; this reads the current answer, not a final one. `;
  const note =
    state +
    (!answer
      ? "There is no answer recorded, so citation coverage is not available."
      : found.claims.length === 0
        ? "No claim-like sentences were found in the final answer (headings, code, tables, questions and source lists are skipped)."
        : total === 0
          ? "Only no-change statements were found, and none names and cites what was checked."
          : [
              "A citation is a URL, or a defined [n] marker, in the same sentence as the claim. Coverage records citation markers found, not whether the cited page supports the claim; this view fetches nothing. A retrieval check, when the contract sets one, may separately report that cited pages load — reachability, not support.",
              exempt ? `${exempt} no-change statement(s) are not counted because this task's citation check allows an empty answer.` : "",
              found.unresolved ? `${found.unresolved} marker(s) have no matching Sources entry and are not counted as citations.` : "",
              found.truncated ? `Only the first ${MAX_CLAIMS} claims were checked.` : "",
            ]
              .filter(Boolean)
              .join(" "));
  return {
    taskId: start.id,
    rootId: root.id,
    answerTaskId: root.id,
    answerPresent: answer.length > 0,
    claims,
    cited,
    total,
    exempt,
    coverage: total ? cited / total : 0,
    markers: found.markers,
    unresolved: found.unresolved,
    note,
    truncated: found.truncated,
  };
}
