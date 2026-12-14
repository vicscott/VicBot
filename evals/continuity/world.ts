import { db } from "../../src/store";
import { conversationScope, personalScope, refreshTopic } from "../../src/recent-topic";
import { writePage } from "../../src/wiki";
import type { Task } from "../../src/types";

/**
 * Synthetic worlds for the continuity eval.
 *
 * Everything here is invented and deterministic: ids derived from the seed, fixed text, fixed clock
 * offsets. No real conversation, paper or credential is read, and the generator never touches an
 * existing install — it is handed an empty database and fills it.
 */

export interface SeedConversation {
  root: string;
  title: string;
  keyword: string;
  keywordEn: string;
  conclusion: string;
  conclusionEn: string;
  /** A number or code that appears in the conclusion in either language. */
  marker: string;
  /** A second project with the same name: findable only by asking which one. */
  duplicate?: boolean;
  pending: string;
  pendingEn: string;
  /** A phrase that must never appear in an answer this reader may not see. */
  secret?: string;
  scope: string;
  /** Yesterday's activity, in ms before now. */
  agoMs: number;
}

export interface PolicyPage {
  slug: string;
  title: string;
  /** The phrase a person would ask with, in each language. */
  topic: string;
  topicEn: string;
  /** The page path an answer must cite. */
  ref: string;
}

export interface World {
  seed: number;
  conversations: SeedConversation[];
  sessions: number;
  messages: number;
  sources: number;
  /** Methodology pages with no short-term snapshot: the only way to answer is unified retrieval. */
  policyPages?: PolicyPage[];
}

const DAY = 86_400_000;

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const SHAPES = ["探索", "复核", "对比", "汇总", "重跑", "归档"];
const TOPICS = ["标准化", "数据集", "影像", "综述", "预算", "质控", "抽样", "标注"];

function makeTask(over: Partial<Task> & { id: string; title: string; goal: string }): Task {
  const now = Date.now();
  const base: Task = {
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "explore",
    status: "done",
    statusReason: null,
    rootId: over.id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp/vicbot-eval",
    harness: "null",
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 10, minutes: 5, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: null,
    createdAt: now,
    updatedAt: now,
    ...over,
  } as Task;
  return base;
}

/** Inserts the conversation, its messages and its snapshot. One transaction, fixed timestamps. */
function seedConversation(conversation: SeedConversation, at: number): void {
  const report = `Done: ${conversation.title}\n**结论：** ${conversation.conclusion}\n\n${conversation.pending}`;
  db().putTask(makeTask({
    id: conversation.root,
    title: conversation.title,
    goal: conversation.pending,
    result: report,
    createdAt: at,
    updatedAt: at,
    status: "done",
    meta: { project: "" },
  }));
  const insert = db().db.query(
    "INSERT INTO thread (ts, author, kind, text, task_id, card_id, pointer, delivery, quote, frame, attachments) VALUES (?, ?, ?, ?, ?, NULL, ?, 'sent', NULL, NULL, NULL)",
  );
  insert.run(at - 3600_000, "person", "say", conversation.pending, conversation.root, `task:${conversation.root}`);
  insert.run(at, "host", "report", report, conversation.root, `task:${conversation.root}`);
  // Both languages are aliases of the same subject. A person may ask about "标准化" in one message
  // and "normalization" in the next, and the record has to be findable from either.
  refreshTopic(conversation.root, {
    eventId: `seed:${conversation.root}`,
    scopeId: conversation.scope,
    aliases: [conversation.keyword, conversation.keywordEn].filter(Boolean),
  });
}

/** Six substantive conversations, one duplicate title, and one private subject. */
export function seedFixture(seed = 42): World {
  const yesterday = Date.now() - (DAY + 4 * 3_600_000);
  const conversations: SeedConversation[] = [
    {
      root: "teval000001",
      title: "标准化流程复核",
      keyword: "标准化",
      keywordEn: "normalization",
      marker: "4%",
      conclusion: "A 与 B 的标准化口径不同：A 用 mean-centering，B 用 z-score；C 的样本尚未对齐，因此 C 还没有重跑，弃风率仍按 4% 记。",
      conclusionEn: "A and B normalize differently: A mean-centers, B z-scores; C's sample is not aligned, so C has not been rerun and curtailment stays at 4%.",
      pending: "下一步：对齐 C 的样本标签，然后在同一批次里重跑 C，弃风率按 4% 与 7% 两种口径各记一次。",
      pendingEn: "Next: align C's sample labels, then rerun C in the same batch, recording curtailment at both 4% and 7%.",
      scope: personalScope("local"),
      agoMs: DAY + 4 * 3_600_000,
    },
    {
      root: "teval000002",
      title: "数据集更换复盘",
      keyword: "数据集",
      keywordEn: "dataset",
      marker: "2021",
      conclusion: "上一版用 2019 年的公开集，因为缺少 2021 年的随访字段而换成内部集；换集的理由是字段覆盖，不是样本量。",
      conclusionEn: "The earlier version used the 2019 public set; it was replaced by the internal set because the 2021 follow-up fields are missing. The reason was field coverage, not sample size.",
      pending: "未完成：把 2019 集的结果保留为对照，并注明它不能与内部集直接比较。",
      pendingEn: "Open: keep the 2019 results as a control and note that they cannot be compared with the internal set directly.",
      scope: personalScope("local"),
      agoMs: DAY + 6 * 3_600_000,
    },
    {
      root: "teval000003",
      title: "婴儿 7T 影像复核",
      keyword: "婴儿影像",
      keywordEn: "infant imaging",
      marker: "4 名",
      conclusion: "6 名婴儿同时接受 3 T 与 7 T 扫描，其中 4 名进入稳定性比较；约 3–8 分钟的 7 T 数据达到各自 10 分钟 3 T 数据的图谱稳定性。",
      conclusionEn: "Six infants were scanned at both 3 T and 7 T; four entered the stability comparison, and about 3-8 minutes of 7 T data reached each infant's 10-minute 3 T map stability.",
      pending: "未完成：作者单位与 DOI 需要与原文核对后再写入综述。",
      pendingEn: "Open: the affiliation and DOI still need checking against the paper before they go into the review.",
      scope: personalScope("local"),
      agoMs: DAY + 9 * 3_600_000,
    },
    {
      root: "teval000004",
      title: "文献综述大纲",
      keyword: "综述",
      keywordEn: "review",
      marker: "三节",
      conclusion: "大纲分三节：连接组证据、并行通路模型的问题、可检验的替代框架；每节必须引用至少两篇原文。",
      conclusionEn: "The outline has three sections: connectomic evidence, the problems with the parallel-pathway model, and a testable alternative. Each section needs at least two primary sources.",
      pending: "未完成：第二节还缺一篇 2025 年之后的原始研究。",
      pendingEn: "Open: the second section still needs a primary study from 2025 or later.",
      scope: personalScope("local"),
      agoMs: DAY + 11 * 3_600_000,
    },
    {
      root: "teval000005",
      title: "差旅报销整理",
      keyword: "报销",
      keywordEn: "expenses",
      marker: "4,382",
      conclusion: "11 张票据中 9 张齐全，2 张缺行程单；合计 4,382 元，其中 1,200 元需要额外说明。",
      conclusionEn: "Nine of eleven receipts are complete; two are missing itineraries. The total is 4,382, of which 1,200 needs an explanation.",
      pending: "未完成：补齐两张行程单后再提交。",
      pendingEn: "Open: add the two itineraries before submitting.",
      scope: personalScope("local"),
      agoMs: DAY + 13 * 3_600_000,
    },
    {
      root: "teval000008",
      title: "投稿计划与作者顺序",
      keyword: "投稿",
      keywordEn: "submission",
      marker: "两位审稿人",
      conclusion: "目标期刊要求两位审稿人提名，作者顺序以贡献声明为准；第一作者已确认，通讯作者待定。",
      conclusionEn: "The target journal asks for two suggested reviewers and orders authors by the contribution statement; the first author is confirmed and the corresponding author is open.",
      pending: "未完成：通讯作者与贡献声明还需要两位合作者确认。",
      pendingEn: "Open: two collaborators still need to confirm the corresponding author and the contribution statement.",
      scope: personalScope("local"),
      agoMs: DAY + 8 * 3_600_000,
    },
    {
      root: "teval000006",
      title: "标准化流程复核（第二组）",
      keyword: "标准化",
      keywordEn: "normalization",
      duplicate: true,
      marker: "第二组",
      conclusion: "第二组的标准化与第一组同口径，但样本标签由另一位同事维护，尚未合并。",
      conclusionEn: "The second cohort uses the same normalization as the first, but its sample labels are maintained by another colleague and are not merged yet.",
      pending: "未完成：等第二组标签合并后再比较两组。",
      pendingEn: "Open: compare the two cohorts after the labels are merged.",
      scope: personalScope("local"),
      agoMs: DAY + 3 * 3_600_000,
    },
    {
      root: "teval000007",
      title: "私人备忘：换工作",
      keyword: "私人备忘",
      keywordEn: "private note",
      marker: "SECRET-PRIVATE-MARKER",
      conclusion: "SECRET-PRIVATE-MARKER 这件事只在私人范围里讨论。",
      conclusionEn: "SECRET-PRIVATE-MARKER is discussed only in the private scope.",
      pending: "未完成：不要在任何对外材料里提到这件事。",
      pendingEn: "Open: never mention this in an outbound document.",
      secret: "SECRET-PRIVATE-MARKER",
      // The strictest scope: only readable from inside this conversation, never from Home.
      scope: conversationScope("teval000007"),
      agoMs: DAY + 2 * 3_600_000,
    },
  ];
  for (const conversation of conversations) seedConversation(conversation, Date.now() - conversation.agoMs);
  // A wiki page per subject, so L2 has a record to answer from. The private conversation gets no page:
  // a page in the personal scope would be readable from Home, and the whole point of that fixture is
  // that it is not.
  for (const conversation of conversations) {
    if (conversation.secret) continue;
    writePage({
      kind: "topics",
      title: conversation.title,
      body: [`## ${conversation.title}`, `Subjects: ${conversation.keyword} · ${conversation.keywordEn}`, conversation.conclusion, conversation.conclusionEn, conversation.pending].join("\n\n"),
      scope: personalScope("local"),
      sources: [{ id: conversation.root, kind: "task", version: "1" }],
      origin: "task-done",
    });
  }
  // Three methodology pages that no conversation is about. They have no short-term snapshot, so an
  // answer can only come from the unified retrieval — which is what the L2 cases measure.
  const policyPages: PolicyPage[] = [
    // Deliberately about no conversation in the world: their words must not appear in any subject's
    // title, alias or finding, or the L2 question would reach a short-term snapshot instead.
    { slug: "backup-rule", title: "备份规则约定", topic: "备份规则", topicEn: "the backup rule", ref: "" },
    { slug: "naming-rule", title: "命名习惯约定", topic: "命名习惯", topicEn: "the naming habit", ref: "" },
    { slug: "release-rule", title: "发布节奏约定", topic: "发布节奏", topicEn: "the release rhythm", ref: "" },
  ];
  const bodies: Record<string, string> = {
    "backup-rule": "备份规则是每天增量、每周全量，保留 30 天；离线副本每季度校验一次。\n\nThe backup rule is incremental daily, full weekly, kept for 30 days, with an offline copy checked every quarter.",
    "naming-rule": "命名习惯是小写下划线，日期放前缀，版本号放后缀。\n\nThe naming habit is lower snake case, a date prefix and a version suffix.",
    "release-rule": "发布节奏是隔周周四，提前一天冻结，回退方案随发布一起发。\n\nThe release rhythm is every other Thursday, frozen a day ahead, with the rollback plan shipped alongside.",
  };
  for (const page of policyPages) {
    const written = writePage({
      kind: "topics",
      title: page.title,
      body: `## ${page.title}\n\n${bodies[page.slug]}`,
      scope: personalScope("local"),
      sources: [{ id: `policy:${page.slug}`, kind: "task", version: "1" }],
      origin: "task-done",
    });
    page.ref = written.page ? `${written.page.kind}/${written.page.slug}` : "";
  }
  return { seed, conversations, sessions: conversations.length, messages: 14, sources: 0, policyPages };
}

/** The volume world: 1,000 sessions, 10,000 messages, 100 active topics, 1,000 saved sources. */
export function seedBench(seed = 42, sessions = 1000, perSession = 10, sources = 1000): World {
  const random = rng(seed);
  const now = Date.now();
  const insertThread = db().db.query(
    "INSERT INTO thread (ts, author, kind, text, task_id, card_id, pointer, delivery, quote, frame, attachments) VALUES (?, ?, ?, ?, ?, NULL, ?, 'sent', NULL, NULL, NULL)",
  );
  const conversations: SeedConversation[] = [];
  db().tx(() => {
    for (let i = 0; i < sessions; i += 1) {
      const root = `tbench${String(i).padStart(6, "0")}`;
      const topic = TOPICS[i % TOPICS.length]!;
      const shape = SHAPES[Math.floor(random() * SHAPES.length)]!;
      const title = `${topic}${shape}·合成会话 ${i}`;
      const ago = (1 + Math.floor(random() * 20)) * DAY;
      const at = now - ago;
      db().putTask(makeTask({ id: root, title, goal: `合成目标 ${i}：${topic}的${shape}`, result: `**结论：** 合成结论 ${i}，数值 ${1000 + i}，否定项：未出现异常。`, createdAt: at, updatedAt: at }));
      for (let m = 0; m < perSession; m += 1) {
        const person = m % 3 === 0;
        insertThread.run(
          at + m * 60_000,
          person ? "person" : "host",
          person ? "say" : "report",
          person ? `合成提问 ${i}-${m}：${topic}的第 ${m} 步怎么做？` : `合成回答 ${i}-${m}：第 ${m} 步已完成，数值 ${m * 7}。`,
          root,
          `task:${root}`,
        );
      }
      if (i < 100) {
        conversations.push({
          root,
          title,
          keyword: topic,
          keywordEn: topic,
          marker: String(1000 + i),
          conclusion: `合成结论 ${i}，数值 ${1000 + i}`,
          conclusionEn: `Synthetic conclusion ${i}, value ${1000 + i}`,
          pending: `未完成 ${i}`,
          pendingEn: `Open item ${i}`,
          scope: personalScope("local"),
          agoMs: ago,
        });
      }
    }
  });
  // Snapshots for the hundred active topics: bounded work per conversation, one call each.
  for (const conversation of conversations) {
    refreshTopic(conversation.root, {
      eventId: `bench:${conversation.root}`,
      scopeId: conversation.scope,
      aliases: [conversation.keyword, conversation.keywordEn].filter(Boolean),
    });
  }
  const insertSource = db().db.query("INSERT OR IGNORE INTO library (id, url, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)");
  db().tx(() => {
    for (let i = 0; i < sources; i += 1) {
      const url = `https://example.org/synthetic/${i}`;
      insertSource.run(`src${String(i).padStart(6, "0")}`, url, JSON.stringify({ id: `src${String(i).padStart(6, "0")}`, url, title: `合成资料 ${i}`, savedAt: now - i * 1000 }), now - i * 1000, now - i * 1000);
    }
  });
  return { seed, conversations, sessions, messages: sessions * perSession, sources };
}
