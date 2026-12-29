import { libraryView, saveSource } from "../library";
import { grantForContext, grantForTask } from "../context/scope";
import { channelGrant } from "../answer/store";
import { configuredMemoryEpoch } from "../answer/epoch";
import { visible, readLibrary } from "../answer/library";
import { renderLibrary } from "../answer/render";
import { enrichSavedSource, type EnrichDeps } from "../library-enrich";
import type { SavedSource, Scope, Task } from "../types";
import { articleSearchText } from "../article-brief";

/**
 * Small, deterministic Library entry points shared by intake and worker context.
 *
 * Nothing here reads a page body: the local library stores only the person's saved metadata and
 * the latest reachability result. Matching is deliberately local and bounded.
 */

export const LIBRARY_LIST_LIMIT = 8;
export const LIBRARY_WORKER_LIMIT = 3;

export type LibraryIntent =
  | { kind: "save"; url: string; wechat: boolean; text: string }
  | { kind: "list"; query: string; text?: string };

export interface LibraryIntentActor {
  device: string;
  scope: Scope;
}

function cleanText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function clip(text: string, max: number): string {
  const clean = cleanText(text);
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 1))}…` : clean;
}

export function librarySourceLabel(item: SavedSource, max = 180): string {
  const raw = item.title?.trim() || item.url;
  return clip(raw, max);
}

/** The saved, local fields global search and worker recall may inspect. Page bodies are absent. */
export function librarySourceText(item: SavedSource): string {
  return [
    item.title ?? "",
    item.url,
    item.note,
    item.tags.join(" "),
    item.origin,
    item.originDetail ?? "",
    item.status,
    ...(item.authors ?? []),
    item.venue ?? "",
    item.doi ?? "",
    item.year == null ? "" : String(item.year),
    articleSearchText(item),
  ].join("\n");
}

/** Saved sources whose local fields contain every term. Results are sliced before serialization. */
export function librarySourcesMatchingTerms(terms: string[], limit: number): { items: SavedSource[]; truncated: boolean } {
  const wanted = terms.map((term) => term.trim().toLowerCase()).filter(Boolean);
  if (!wanted.length) return { items: [], truncated: false };
  const matched = libraryView("").items.filter((item) => {
    const hay = librarySourceText(item).toLowerCase();
    return wanted.every((term) => hay.includes(term));
  });
  return { items: matched.slice(0, limit), truncated: matched.length > limit };
}

function relevanceTerms(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (term: string) => {
    const clean = term.trim().toLowerCase();
    if (clean.length < 2 || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  for (const token of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    for (const piece of token.split(/([\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+)/u)) {
      if (!piece) continue;
      if (/^[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]+$/u.test(piece)) {
        const chars = [...piece];
        if (chars.length <= 2) add(piece);
        else for (let i = 0; i < chars.length - 1; i++) add(chars[i]! + chars[i + 1]!);
      } else if (piece.length >= 3) add(piece);
    }
    if (out.length >= 24) break;
  }
  return out.slice(0, 24);
}

function relevanceScore(item: SavedSource, terms: string[]): number {
  const title = (item.title ?? "").toLowerCase();
  const tags = item.tags.join(" ").toLowerCase();
  const catalog = [...(item.authors ?? []), item.venue ?? "", item.doi ?? ""].join(" ").toLowerCase();
  const local = [item.note, item.url, item.originDetail ?? ""].join(" ").toLowerCase();
  let score = 0;
  let localMatches = 0;
  for (const term of terms) {
    if (title.includes(term)) score += 8;
    else if (tags.includes(term)) score += 5;
    else if (catalog.includes(term)) score += 4;
    else if (local.includes(term)) {
      score += 2;
      localMatches += 1;
    }
  }
  // One incidental word in a URL or note is not enough; several distinct local matches are.
  return localMatches >= 2 ? score + 2 : score;
}

/** Rank a few relevant saved sources for a worker. The source list itself stays capped at 2,000. */
export function relevantLibrarySources(task: Task, limit = LIBRARY_WORKER_LIMIT): SavedSource[] {
  const grant = grantForTask(task);
  if (!grant.knowledge || !grant.caps.retrieve || !grant.caps.read || task.meta.actorScope === "notify" || task.parentId || task.meta.continuityBrief) return [];
  const terms = relevanceTerms(`${task.title}\n${task.goal}`);
  if (!terms.length) return [];
  return libraryView("")
    .items.filter(item => visible(item, grant)).map((item) => ({ item, score: relevanceScore(item, terms) }))
    .filter(({ score }) => score >= 4)
    .sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt)
    .slice(0, limit)
    .map(({ item }) => item);
}

/** Worker-only guidance. It names the bounded read path and forbids turning it into a crawl or write. */
export function workerLibraryBlock(task: Task): string {
  const items = relevantLibrarySources(task);
  const lines = [
    "## Saved Library (worker only, read-only)",
    "Saved sources are URLs and person-saved metadata, not fetched page text and not evidence for a claim. Do not crawl the workspace or source files to discover Library contents.",
    "For a bounded read-only lookup, use knowledge_query when available. Do not add, remove or check saved sources unless the person explicitly asks in this task.",
  ];
  if (!items.length) {
    lines.push("No saved source is relevant to this task yet.");
  } else {
    lines.push(`Up to ${LIBRARY_WORKER_LIMIT} saved sources that match this task:`);
    for (const item of items) {
      const tags = item.tags.length ? ` · tags: ${item.tags.map((tag) => `#${tag}`).join(" ")}` : "";
      const note = item.note ? `\n  Saved note: ${clip(item.note, 220)}` : "";
      lines.push(`- ${librarySourceLabel(item)} — ${clip(item.url, 420)} · ${item.status}${tags}${note}`);
    }
  }
  return lines.join("\n");
}

function formatSavedReply(item: SavedSource, created: boolean, mergedBy?: "url" | "doi" | "article"): string {
  const label = librarySourceLabel(item, 240);
  const meta = [item.venue, item.year].filter((v) => v !== null && v !== undefined && String(v).trim() !== "").join(", ");
  const withMeta = meta && item.title ? `${label} (${meta})` : label;
  if (created) return `Saved to the Library: ${withMeta}.`;
  if (mergedBy === "doi") return `Already in the Library under the same DOI: ${withMeta}. Its saved fields were merged.`;
  return `Already in the Library: ${withMeta}. Its saved fields were merged.`;
}

/** Execute one parsed intent and return the short host reply. No task or worker is created. */
export function runLibraryIntent(intent: LibraryIntent, actor: LibraryIntentActor): string {
  if (intent.kind === "save") {
    if (intent.wechat) {
      return "The WeChat article could not be saved in this synchronous path; try again.";
    }
    if (actor.scope === "notify") return "This device is read-only, so the Library was not changed. Use a standard or full-scope device to save a public URL.";
    try {
      const result = saveSource({ url: intent.url, origin: "manual", originDetail: "Saved from Home chat" }, actor);
      void enrichSavedSource(result.item.id);
      return formatSavedReply(result.item, result.created, result.mergedBy);
    } catch (err) {
      return `I could not save that URL: ${(err as Error).message}`;
    }
  }

  const query = cleanText(intent.query).slice(0, 120);
  // The same library reader the chat path uses: the total, the filtered count and the displayed
  // rows come from one authorized snapshot, so a follow-up can reopen exactly these items.
  const language = /[\u3400-\u9fff]/u.test(intent.text ?? intent.query) ? "zh" : "en";
  // A notify-only device is read-only, not blind: the Library GET is readable with that pairing,
  // so the same explicit list request sees the same rows and still cannot write them.
  const read = readLibrary(query, channelGrant(grantForContext(null, actor.scope === "notify" ? "standard" : actor.scope), actor.device, actor.scope), { language, memoryEpoch: configuredMemoryEpoch() });
  return renderLibrary(read, language, query);
}

/**
 * Async Library save used by front-desk triage: saves immediately and awaits bounded academic/HTML
 * metadata enrichment (title, venue, year, DOI, auto-tags) before replying or briefing a worker.
 */
export async function runLibrarySaveAsync(
  intent: Extract<LibraryIntent, { kind: "save" }>,
  actor: LibraryIntentActor,
  deps?: EnrichDeps,
): Promise<string> {
  if (intent.wechat) return runWechatLibraryIntent(intent, actor);
  if (actor.scope === "notify") return "This device is read-only, so the Library was not changed. Use a standard or full-scope device to save a public URL.";
  try {
    const result = saveSource({ url: intent.url, origin: "manual", originDetail: "Saved from Home chat" }, actor);
    const enriched = (await enrichSavedSource(result.item.id, deps)) ?? result.item;
    return formatSavedReply(enriched, result.created, result.mergedBy);
  } catch (err) {
    return `I could not save that URL: ${(err as Error).message}`;
  }
}

/**
 * WeChat intake can fetch or parse a page, so it is async. The caller acknowledges the message at
 * once and posts this bounded result when the local save finishes.
 */
export async function runWechatLibraryIntent(
  intent: Extract<LibraryIntent, { kind: "save" }>,
  actor: LibraryIntentActor,
  opts?: { readArticle?: boolean },
): Promise<string> {
  if (actor.scope === "notify") return "This device is read-only, so the Library was not changed. Use a standard or full-scope device to save this article.";
  try {
    const { wechatInbox } = await import("../wechat-intake");
    const result = await wechatInbox(
      intent.text,
      { brief: false, allowCatalog: true, effort: "standard" },
      actor,
      { readArticle: opts?.readArticle === true },
    );
    const label = librarySourceLabel(result.item, 240);
    const suffix = result.paperFound
      ? ""
      : " No paper link was selected; the article metadata and any extracted evidence were saved. Use “Read article” in Library to inspect candidates, or re-forward with “Read WeChat page” enabled to extract its content.";
    if (result.understandingTask) return `${result.created ? "Saved to the Library" : "Already in the Library"}: ${label}.${suffix} Article understanding #${result.understandingTask.id} is running.`;
    if (result.created) return `Saved to the Library: ${label}.${suffix}`;
    return `Already in the Library: ${label}. Its existing note was kept; tags and missing metadata were merged.${suffix}`;
  } catch (err) {
    return `I could not save that WeChat article: ${(err as Error).message}`;
  }
}
