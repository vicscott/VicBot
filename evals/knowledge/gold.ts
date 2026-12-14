import { db } from "../../src/store";
import { personalScope, projectScope } from "../../src/recent-topic";
import { grantForTask, narrowGrant, type Grant } from "../../src/context/scope";
import { addMention, ensureNode } from "../../src/kg";
import { saveSource } from "../../src/library";
import { writePage } from "../../src/wiki";
import type { Task } from "../../src/types";
import { seedFixture, type SeedConversation } from "../continuity/world";
import type { RetrievalHit, RetrieveIntent } from "../../src/knowledge/retrieve";

/**
 * A gold set for retrieval, generated from the same synthetic world the continuity eval uses.
 *
 * Nothing here is a real record. The cases are derived from the seeded subjects, so a change to the
 * world changes the questions with it, and an implementation cannot pass by recognising a fixture it
 * was written against.
 *
 * Every case carries two sets. `wants` is what has to be inside the first five results. `supports`
 * is everything that legitimately belongs to that subject: the page, the words, the paper, the term.
 * Recall is measured against the first, precision against the second — a result about the subject
 * that the case did not demand is not a mistake, and scoring it as one would reward a retrieval that
 * returns nothing.
 */

export interface Want {
  kind: RetrievalHit["kind"];
  /** A phrase that must appear in the hit's title or snippet. */
  has: string;
}

export interface GoldCase {
  id: string;
  query: string;
  intent: RetrieveIntent;
  wants: Want[];
  supports: Want[];
  /** False for the no-answer set: the only right answer is nothing. */
  answerable: boolean;
  note: string;
}

export interface KnowledgeWorld {
  conversations: SeedConversation[];
  pages: number;
  sources: number;
  concepts: number;
  unconfirmed: number;
  cases: GoldCase[];
  grants: { host: Grant; p1: Grant; p2: Grant; coder: Grant; limited: Grant };
}

function grant(over: Partial<Task> & { id: string; role: Task["role"]; project?: string }): Grant {
  const base = {
    title: over.id,
    goal: "g",
    rootId: over.id,
    parentId: null,
    meta: over.project ? { project: over.project } : {},
    status: "done",
    route: "explore",
    effort: "quick",
    shape: "single",
    cwd: "/tmp/vicbot-eval",
    ...over,
  } as unknown as Task;
  return grantForTask(base);
}

const sourceTitle = (conversation: SeedConversation) => `${conversation.title} · 原始资料`;

export function seedKnowledge(seed = 42): KnowledgeWorld {
  const world = seedFixture(seed);
  const scope = personalScope("local");
  const p1 = `prj_${seed}01`;
  const p2 = `prj_${seed}02`;

  let pages = 0;
  const cases: GoldCase[] = [];

  // A person says the subject again in a follow-up, so the archive itself names it. Searching for a
  // subject should reach the words that were said, not only the page written about them.
  const insert = db().db.query(
    "INSERT INTO thread (ts, author, kind, text, task_id, card_id, pointer, delivery, quote, frame, attachments) VALUES (?, 'person', 'say', ?, ?, NULL, ?, 'sent', NULL, NULL, NULL)",
  );

  for (const conversation of world.conversations) {
    insert.run(Date.now() - conversation.agoMs + 60_000, `补充一下 ${conversation.keyword}（${conversation.keywordEn}）这一点：${conversation.conclusion.slice(0, 60)}`, conversation.root, `task:${conversation.root}`);
    // Both languages are in the page: a subject asked in English must reach the same page as one
    // asked in Chinese, or the wiki only serves half of its readers.
    const body = [
      `## ${conversation.title}`,
      "",
      `Subjects: ${conversation.keyword} · ${conversation.keywordEn}`,
      "",
      conversation.conclusion,
      "",
      conversation.conclusionEn,
      "",
      conversation.pending,
      "",
      `_Sources: task ${conversation.root}._`,
    ].join("\n");
    const written = writePage({
      kind: "topics",
      title: conversation.title,
      body,
      scope,
      sources: [{ id: conversation.root, kind: "task", version: "1" }],
      origin: "task-done",
    });
    if (written.page) pages += 1;

    const page: Want = { kind: "wiki", has: conversation.title };
    const words: Want = { kind: "message", has: conversation.title };
    const wordCount: Want = { kind: "message", has: conversation.pending.slice(0, 10) };
    const paper: Want = { kind: "source", has: sourceTitle(conversation) };
    const term: Want = { kind: "concept", has: conversation.keyword };
    const verbatim = conversation.pending.slice(0, 12);

    // Everything that is *about* this subject. A sibling project's page with the same subject is part
    // of it: a retrieval that returns it has found the right subject in the wrong scope, which the
    // isolation test catches, not the relevance score.
    // The duplicate subject lives in a second project. Both pages are about the same thing, and a
    // person at Home can see both, so neither is a wrong citation for a question about the subject.
    const anchor = world.conversations.find((other) => other !== conversation && other.keyword === conversation.keyword);
    const sibling: Want[] = anchor
      ? [
          { kind: "wiki", has: anchor.title },
          { kind: "source", has: sourceTitle(anchor) },
        ]
      : [];
    const subject: Want[] = [page, words, paper, term, ...sibling];

    cases.push({ id: `zh-${conversation.root}`, query: conversation.keyword, intent: "current", wants: [page], supports: subject, answerable: true, note: "the subject, asked in Chinese" });
    cases.push({ id: `en-${conversation.root}`, query: conversation.keywordEn, intent: "current", wants: [page], supports: subject, answerable: true, note: "the same subject, asked in English" });
    cases.push({ id: `figure-${conversation.root}`, query: conversation.marker, intent: "history", wants: [{ kind: "message", has: conversation.marker }], supports: [page, words, paper], answerable: true, note: "the figure the person remembers" });
    cases.push({ id: `verbatim-${conversation.root}`, query: verbatim, intent: "verbatim", wants: [{ kind: "message", has: verbatim }], supports: [{ kind: "message", has: verbatim }], answerable: true, note: "the original words, not a summary of them" });
    cases.push({ id: `history-${conversation.root}`, query: conversation.pending.slice(0, 8), intent: "history", wants: [wordCount], supports: [page, words, paper], answerable: true, note: "what was said about the next step" });
    cases.push({ id: `decision-${conversation.root}`, query: `${conversation.keyword} 为什么`, intent: "decision", wants: [page], supports: subject, answerable: true, note: "why, not just what" });
  }

  // Two project pages with the same subject: the same question must resolve differently by scope.
  for (const [project, text] of [
    [p1, "用内部集，理由是 2021 随访字段齐全。"],
    [p2, "用公开集，理由是内部集无法共享。"],
  ] as [string, string][]) {
    const written = writePage({
      kind: "projects",
      title: "用哪个数据集",
      project,
      body: `## 用哪个数据集\n\n${text}`,
      scope: projectScope(project),
      sources: [{ id: "t-dataset", kind: "task", version: "1" }],
      origin: "task-done",
    });
    if (written.page) pages += 1;
  }

  let sources = 0;
  for (const conversation of world.conversations) {
    const saved = saveSource({
      url: `https://example.org/${conversation.root}/${encodeURIComponent(conversation.keywordEn)}`,
      title: sourceTitle(conversation),
      note: conversation.conclusion.slice(0, 80),
      tags: [conversation.keyword, conversation.keywordEn],
      taskId: conversation.root,
      origin: "cited",
    });
    if (saved.item) {
      sources += 1;
      cases.push({
        id: `source-${conversation.root}`,
        query: `${conversation.keywordEn} 原始资料`,
        intent: "paper",
        wants: [{ kind: "source", has: sourceTitle(conversation) }],
        supports: [{ kind: "source", has: sourceTitle(conversation) }, { kind: "wiki", has: conversation.title }, { kind: "message", has: conversation.keyword }, { kind: "concept", has: conversation.keyword }],
        answerable: true,
        note: "a saved paper, found by its subject",
      });
    }
  }

  let concepts = 0;
  let unconfirmed = 0;
  for (const conversation of world.conversations) {
    const node = ensureNode(conversation.keyword, { confirmed: true });
    if (node) {
      concepts += 1;
      addMention(node.id, "task", conversation.root, { title: conversation.title, snippet: conversation.conclusion.slice(0, 120), weight: 3, origin: "person" });
      cases.push({
        id: `concept-${conversation.root}`,
        query: conversation.keyword,
        intent: "topic",
        wants: [{ kind: "concept", has: conversation.keyword }],
        supports: [{ kind: "concept", has: conversation.keyword }, { kind: "wiki", has: conversation.title }, { kind: "message", has: conversation.keyword }, { kind: "source", has: sourceTitle(conversation) }],
        answerable: true,
        note: "a concept the person confirmed",
      });
    }
    const candidate = ensureNode(`${conversation.keyword}候选词`, { confirmed: false });
    if (candidate) {
      unconfirmed += 1;
      addMention(candidate.id, "task", conversation.root, { title: conversation.title, snippet: conversation.conclusion.slice(0, 80), weight: 1, origin: "auto" });
    }
  }

  // Eight questions nobody has an answer to: plausible phrasing about subjects the record never had.
  const absent = ["资助额度", "审稿周期", "实验设备折旧", "同行评议意见", "签证材料", "采购合同条款", "专利检索报告", "伦理审批编号"];
  for (const [index, subject] of absent.entries()) {
    cases.push({
      id: `none-${index + 1}`,
      query: `zzq${seed}x${index} ${subject} 的细节`,
      intent: "current",
      wants: [],
      supports: [],
      answerable: false,
      note: "nothing in the record",
    });
  }

  const host = grant({ id: "tevalgrant01", role: "chat" });
  const coder = grant({ id: "tevalgrant04", role: "build" });
  // A grant narrowed to one conversation, built from that conversation's own task so the narrowing
  // is a real intersection rather than a scope the parent never held.
  const firstRoot = world.conversations[0]!.root;
  const own = grantForTask({ id: firstRoot, title: "t", goal: "g", rootId: firstRoot, role: "explore", meta: {}, status: "done", route: "explore", effort: "quick", shape: "single", cwd: "/tmp/vicbot-eval" } as unknown as Task);
  const limited = narrowGrant(own, { scopes: [`conv:${firstRoot}`] });
  return {
    conversations: world.conversations,
    pages,
    sources,
    concepts,
    unconfirmed,
    cases,
    grants: {
      host,
      coder,
      limited,
      p1: grant({ id: "tevalgrant02", role: "explore", project: p1 }),
      p2: grant({ id: "tevalgrant03", role: "explore", project: p2 }),
    },
  };
}

export function hitSatisfies(hit: RetrievalHit, want: Want): boolean {
  if (hit.kind !== want.kind) return false;
  const haystack = `${hit.title}\n${hit.snippet}`.toLowerCase();
  return haystack.includes(want.has.toLowerCase());
}

export interface Score {
  cases: number;
  answerable: number;
  recall5: number;
  precision: number;
  noAnswerCorrect: number;
  noAnswerTotal: number;
  missing: { id: string; want: Want; got: string[] }[];
}

/**
 * Recall@5 and citation precision, both macro-averaged.
 *
 * Recall is per case: the share of that case's gold sources inside the first five results. Precision
 * counts a returned result as correct only when it belongs to the case's subject at all, so a system
 * that returns everything scores badly on purpose.
 */
export function scoreCases(run: (query: string, intent: RetrieveIntent) => RetrievalHit[]): Score {
  const world = seedKnowledge(42);
  let recallSum = 0;
  let precisionSum = 0;
  let answerable = 0;
  let noAnswerCorrect = 0;
  let noAnswerTotal = 0;
  const missing: Score["missing"] = [];
  for (const testCase of world.cases) {
    const hits = run(testCase.query, testCase.intent);
    if (!testCase.answerable) {
      noAnswerTotal += 1;
      if (hits.length === 0) noAnswerCorrect += 1;
      continue;
    }
    answerable += 1;
    const top = hits.slice(0, 5);
    const found = testCase.wants.filter((want) => top.some((hit) => hitSatisfies(hit, want)));
    recallSum += testCase.wants.length ? found.length / testCase.wants.length : 1;
    for (const want of testCase.wants) {
      if (!found.includes(want)) missing.push({ id: testCase.id, want, got: top.map((hit) => `${hit.kind}:${hit.title}`) });
    }
    const correct = hits.filter((hit) => testCase.supports.some((want) => hitSatisfies(hit, want))).length;
    precisionSum += hits.length ? correct / hits.length : 1;
  }
  return {
    cases: world.cases.length,
    answerable,
    recall5: answerable ? recallSum / answerable : 0,
    precision: answerable ? precisionSum / answerable : 0,
    noAnswerCorrect,
    noAnswerTotal,
    missing,
  };
}

export function conversationCount(): number {
  return (db().db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c;
}
