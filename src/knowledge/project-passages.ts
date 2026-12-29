import type { Grant } from "../context/scope";
import { projectScope } from "../recent-topic";
import { db } from "../store";
import { isWechatArticleUrl } from "../wechat-identity";
import type { ArticleEvidence, SavedSource } from "../types";
import type { AssociativeEvidence } from "./associative";
import { authorizeResearchSource, researchSourceTitle, SOURCE_LIBRARY_CAP } from "./source-service";

/**
 * Saved paper evidence for one project, shaped as associative evidence.
 *
 * This is a read, not a second source store. Every entry is one existing `articleEvidence` chunk on
 * a saved source that the current grant may read, and whose root conversation (or, for an old row,
 * its save-time task) names exactly the requested project. A source with no explicit project link,
 * a conflicting link, disabled recall or no readable conversation is absent: the project scope is
 * never inferred from a note, title, tag or article binding.
 *
 * Each quote is a contiguous span of at most 600 characters from the saved passage.
 * The read ledger resolves `hit.id` back to the saved row, while `hit.evidence.version` carries
 * the version that ledger checks. The more specific entry id and `ref` identify the individual
 * evidence chunk.
 */

const MAX_TEXT_CHARS = 600;
const PAPER_SECTION = /^paper(?:[-_:]|$)/i;
const WECHAT_SECTION = /^wechat[-_:]/i;
const SOCIAL_SECTION = /^(?:xhs|x)[-_:]/i;
const ABSTRACT_SECTION = /^(?:abstract|summary|摘要)\s*[:：]?$/iu;

export interface ProjectPassage {
  /** Stable across calls: the saved source id plus the stored evidence id. */
  id: string;
  /** A contiguous span of the saved passage, at most 600 characters. */
  text: string;
  hit: AssociativeEvidence;
}

/** The project scope the source explicitly names, if its root or save-time task names one. */
function linkedProjectScopes(source: SavedSource): Set<string> {
  const scopes = new Set<string>();
  const visited = new Set<string>();
  const addTask = (taskId: string | null): void => {
    if (!taskId || visited.has(taskId)) return;
    visited.add(taskId);
    const task = db().task(taskId);
    if (!task || task.status === "cancelled" || task.meta.mergedInto) return;
    const project = (task.meta.project ?? "").trim();
    if (project) scopes.add(projectScope(project));
    // An old row can name only its save-time task; the conversation root still says which project
    // the source belongs to, and it is an explicit link rather than a binding inferred from text.
    if (task.rootId && task.rootId !== task.id) addTask(task.rootId);
  };
  addTask(source.rootId);
  addTask(source.taskId);
  return scopes;
}

/** The source's own kind, following the Evidence Service's body classification. */
function sourceBodyKind(source: SavedSource): "wechat" | "paper" | "web" {
  if ((source.articleUrl && isWechatArticleUrl(source.articleUrl)) || isWechatArticleUrl(source.url)) return "wechat";
  if (source.articlePaper || source.doi || /\.pdf(?:$|[?#])/i.test(source.url) || /^https?:\/\/doi\.org\//i.test(source.url)) {
    return "paper";
  }
  return "web";
}

/**
 * Whether one stored excerpt is paper evidence rather than WeChat or web body text. It follows the
 * Evidence Service's rules: a `paper:` section is always paper, a WeChat section or URL is never
 * paper, an abstract follows the cited paper, and otherwise the source's own body kind decides.
 */
function isPaperEvidence(source: SavedSource, item: ArticleEvidence): boolean {
  const section = item.section.trim();
  if (PAPER_SECTION.test(section)) return true;
  if (WECHAT_SECTION.test(section) || SOCIAL_SECTION.test(section)) return false;
  const url = item.sourceUrl?.trim() ?? "";
  if (url && isWechatArticleUrl(url)) return false;
  const body = sourceBodyKind(source);
  if (ABSTRACT_SECTION.test(section) && (source.articlePaper || body === "paper")) return true;
  return body === "paper";
}

function versionOf(source: SavedSource): number {
  return source.updatedAt || source.createdAt;
}

function passageOf(source: SavedSource, scope: string, item: ArticleEvidence, start: number, end: number): ProjectPassage | null {
  const text = item.text.slice(start, end);
  const evidenceId = item.id.trim();
  if (!evidenceId || !text.trim()) return null;
  // Citation labels are rendered outside the untrusted quote envelope. Keep only locator syntax.
  const section = encodeURIComponent(item.section.trim().toWellFormed()).replaceAll('%3A', ':');
  const version = versionOf(source);
  return {
    id: `source:${source.id}:${encodeURIComponent(evidenceId.toWellFormed())}${start ? '#' + start : ''}`,
    text,
    hit: {
      id: `source:${source.id}`,
      kind: "source",
      title: researchSourceTitle(source),
      snippet: text,
      at: version,
      scope,
      ref: `source:${source.id}#${encodeURIComponent(evidenceId.toWellFormed())}@${section}:chars=${start}-${end}`,
      score: 1,
      why: section ? ["saved paper evidence", `section ${section}`] : ["saved paper evidence"],
      evidence: { layer: "source", record: "source", origin: "external", version },
    },
  };
}

/**
 * Every authorized paper-evidence chunk saved by a conversation in exactly `scope`.
 *
 * A non-project scope, a scope the grant does not hold, or a grant without read capability yields an
 * empty list rather than a partial or widened read. A source whose root and save-time task name two
 * different projects is treated as ambiguous and omitted from both.
 */
export function projectPassages(grant: Grant, scope: string, maxChars = MAX_TEXT_CHARS, limit = 4097): ProjectPassage[] {
  const width = Math.min(MAX_TEXT_CHARS, maxChars);
  if (!Number.isInteger(width) || width < 96 || limit < 1) return [];
  if (typeof scope !== "string" || !scope.startsWith("proj:") || scope.length <= "proj:".length) return [];
  if (!grant?.knowledge || !grant.caps.read || !grant.caps.retrieve || !Array.isArray(grant.scopes) || !grant.scopes.includes(scope)) return [];
  const passages: ProjectPassage[] = [];
  const seen = new Set<string>();
  for (const source of db().savedSources(SOURCE_LIBRARY_CAP)) {
    const linked = linkedProjectScopes(source);
    if (linked.size !== 1 || !linked.has(scope)) continue;
    if (source.articleMemory?.status === "disabled") continue;
    const auth = authorizeResearchSource(source, grant);
    if (!auth.allowed) continue;
    for (const item of Array.isArray(source.articleEvidence) ? source.articleEvidence : []) {
      if (!item || typeof item !== "object") continue;
      if (typeof item.text !== "string" || typeof item.id !== "string" || typeof item.section !== "string") continue;
      if (!isPaperEvidence(source, item)) continue;
      for (let start = 0; start < item.text.length;) {
        let end = Math.min(start + width, item.text.length);
        if (end < item.text.length && /[\uD800-\uDBFF]/.test(item.text[end-1]!)) end--;
        const passage = passageOf(source, scope, item, start, end);
        if (passage && !seen.has(passage.id)) {
          seen.add(passage.id);
          passages.push(passage);
          if (passages.length >= limit) return passages;
        }
        if (end === item.text.length) break;
        start = end - 48;
        if (/[\uDC00-\uDFFF]/.test(item.text[start]!)) start--;
      }
    }
  }
  return passages;
}
