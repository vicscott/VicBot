import { db } from "../../src/store";
import { personalScope, refreshTopic } from "../../src/recent-topic";
import { writePage } from "../../src/wiki";
import type { Task } from "../../src/types";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The synthetic world the comparison runs in: seven evidence notes and one finished conversation.
 *
 * Both are invented. Nothing here reads a paper, a dataset or a person's install; the runner hands this
 * module an empty database in a temporary folder, and every id it writes is derived from the frozen
 * file rather than from the clock, so two runs of the same frozen inputs seed the same world.
 */

export interface FrozenSource {
  id: string;
  title: string;
  body: string;
}

export interface SeededWorld {
  sources: string[];
  conversationId: string;
  /** A phrase the L0 answer must contain, taken from the conversation's own result. */
  conclusionMarker: string;
}

export const PRIOR_CONVERSATION = "tm15prior01";
export const PRIOR_CONCLUSION = "A 与 B 的标准化口径不同：A 用 mean-centering，B 用 z-score；C 的样本尚未对齐，因此 C 还没有重跑，弃风率仍按 4% 记。";

/** The exact body a source is stored with. One construction, so a digest can be compared with it. */
export function pageBody(source: FrozenSource): string {
  return `## ${source.title}\n\n${source.body}`.trim();
}

/** Seeds the evidence pages and the finished conversation. Returns what was written. */
export function seedWorld(sources: FrozenSource[], now = Date.now()): SeededWorld {
  const written: string[] = [];
  for (const source of sources) {
    const page = writePage({
      kind: "topics",
      title: source.title,
      body: pageBody(source),
      scope: personalScope("local"),
      sources: [{ id: `m15:${source.id}`, kind: "task", version: "1" }],
      origin: "task-done",
      now: now - 3_600_000,
    });
    if (!page.page) throw new Error(`could not seed ${source.id}: ${page.problem}`);
    written.push(page.page.id);
  }
  const at = now - 86_400_000;
  const task: Task = {
    id: PRIOR_CONVERSATION,
    title: "标准化流程复核",
    goal: "对齐 C 的样本并重跑。",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "workspace",
    mode: "interactive",
    role: "explore",
    status: "done",
    statusReason: null,
    rootId: PRIOR_CONVERSATION,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp/vicbot-m15-world",
    harness: "m15",
    designated: null,
    visited: ["explore"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: {},
    budget: { toolCalls: 45, minutes: 9, cost: 1.5 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: `**结论：** ${PRIOR_CONCLUSION}`,
    createdAt: at - 3_600_000,
    updatedAt: at,
  } as Task;
  db().putTask(task);
  const insert = db().db.query(
    "INSERT INTO thread (ts, author, kind, text, task_id, card_id, pointer, delivery, quote, frame, attachments, trace_id) VALUES (?, ?, ?, ?, ?, NULL, ?, 'sent', NULL, NULL, NULL, NULL)",
  );
  insert.run(at - 3_600_000, "person", "say", "对齐 C 的样本并重跑。", PRIOR_CONVERSATION, `task:${PRIOR_CONVERSATION}`);
  insert.run(at, "host", "report", task.result, PRIOR_CONVERSATION, `task:${PRIOR_CONVERSATION}`);
  refreshTopic(PRIOR_CONVERSATION, {
    eventId: `m15:${PRIOR_CONVERSATION}`,
    scopeId: personalScope("local"),
    aliases: ["标准化", "normalization"],
  });
  return { sources: written, conversationId: PRIOR_CONVERSATION, conclusionMarker: "4%" };
}

export function frozenSources(dir: string): FrozenSource[] {
  return (JSON.parse(readFileSync(join(dir, "sources.json"), "utf8")) as { sources: FrozenSource[] }).sources;
}
