import type { SavedSource } from "../types";
import type { PersonalQuery } from "./personal-query";
import type { SnapshotItem } from "./types";
import { knowledgeQuery, knowledgeEvidence } from "../knowledge/graph";
import { flag } from "../flags";
import type { Grant } from "../context/scope";
import { db } from "../store";

// A citation leading a single-study commentary can identify its subject. It
// never establishes verified metadata, access to the original or a personal read.
export function leadReference(source: SavedSource) {
  if (source.articlePaper || !source.articleUrl?.startsWith("https://mp.weixin.qq.com/")) return null;
  const lead = source.articleEvidence?.[0]?.text.slice(0, 750) ?? "";
  const match = /(?:参考文献|reference)\s*[:：]\s*([^\n]{2,100}?)\s*\(((?:19|20)\d{2})\)\.\s+([^\n]{15,300}?)\.\s+([^\n.]{2,80})\.\s+(10\.\d{4,9}\/[\w.\/-]+)/iu.exec(lead);
  if (!match || (lead.match(/10\.\d{4,9}\//g) ?? []).length !== 1) return null;
  return { title: match[3]!, year: match[2]!, venue: match[4]!, author: match[1]!, doi: match[5]!.replace(/\.+$/, "") };
}

// Directional expansion only. A narrow question must not match every paper in
// the parent discipline. Keep the original terms for display and follow-ups.
const fields = [
  { names: ["psychiatry", "精神病学", "精神医学", "精神科"],
    conditions: ["depression", "depressive disorder", "bipolar disorder", "schizophrenia", "anxiety disorder", "psychosis", "抑郁", "双相障碍", "精神分裂症", "焦虑障碍"],
    related: ["psychiatric", "psychiatric genetics", "psychiatric risk", "精神疾病", "精神障碍"] },
  { names: ["neurology", "神经病学", "神经内科"],
    conditions: ["parkinson's disease", "alzheimer's disease", "epilepsy", "stroke", "帕金森病", "阿尔茨海默病", "癫痫", "脑卒中"],
    related: ["neurological disorders", "神经系统疾病"] },
];
function discipline(group: string[]) {
  return fields.find(field => group.some(t => field.names.includes(t.trim().toLowerCase())));
}
export function historyFilters(query: PersonalQuery): PersonalQuery {
  const expand = (group: string[]) => {
    const field = discipline(group);
    return field ? [...new Set([...group, ...field.names, ...field.conditions, ...field.related])] : group;
  };
  return { ...query, include: query.include.map(expand), exclude: query.exclude.map(expand) };
}

export function historyGraph(grant: Grant, query: PersonalQuery, eligible: readonly SnapshotItem[]) {
  const terms = query.include.flat();
  if (!flag("knowledge.graph") || !terms.length || !eligible.length || !grant.knowledge || !grant.caps.retrieve || !grant.caps.read) return [];
  const result = knowledgeQuery({ query: terms.join(" "), terms, intent: "history", grant, hops: 2, candidates: 120, limit: 20, includeStarts: true });
  const scores = new Map<string, number>();
  for (const path of [...result.starts, ...result.paths]) {
    if (path.node.status !== "active") continue;
    for (const ref of knowledgeEvidence("node", path.node.id, grant)) {
      if (ref.sourceKind === "source") scores.set(ref.sourceId, Math.max(scores.get(ref.sourceId) ?? 0, path.score));
    }
  }
  return eligible.map(item => ({ key: item.key, score: Math.max(0, ...item.activities.map(a => scores.get(a.sourceId ?? "") ?? 0)) }))
    .filter(hit => hit.score > 0).sort((a,b) => b.score - a.score);
}

export function orderHistory(items: SnapshotItem[], query: PersonalQuery) {
  const field = query.include.length === 1 && discipline(query.include[0]!);
  if (!field || query.ordinal !== null || query.scope === "previous") return;
  const rank = (item: SnapshotItem) => {
    const id = item.activities.find(a => a.sourceId)?.sourceId;
    const source = id ? db().savedSource(id) : null;
    const title = [item.title, source?.title, source && leadReference(source)?.title].join(" ").toLowerCase();
    const confirmed = item.activities.some(a => a.actor === "user" && a.kind === "confirmed-read");
    const matches = (t: string) => /[\u4e00-\u9fff]/.test(t) ? title.includes(t) : new RegExp(`\\b${t}\\b`, "i").test(title);
    // An author's department alone is not research on that subject.
    const paper = source?.articlePaper;
    const affiliation = paper?.affiliations?.join(" ") ?? "";
    const topical = [...field.names, ...field.conditions, ...field.related];
    const body = [source?.note, ...(source?.articleEvidence ?? []).map(e => e.text), ...(source?.tags ?? [])].join(" ").toLowerCase();
    if (topical.some(t => affiliation.toLowerCase().includes(t)) && !topical.some(t => matches(t) || body.includes(t))) return -1;
    return (confirmed ? 4 : 0) + (field.conditions.some(matches) ? 2 : [...field.names,...field.related].some(matches) ? 1 : 0);
  };
  const ranks = new Map(items.map(item => [item, rank(item)]));
  for (let i = items.length - 1; i >= 0; i--) if (ranks.get(items[i]!)! < 0) items.splice(i, 1);
  items.sort((a,b) => ranks.get(b)! - ranks.get(a)!);
}
