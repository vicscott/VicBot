import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantForTask, narrowGrant, type Grant } from "../src/context/scope";
import { renderRetrievalAnswer, supportsQuestion } from "../src/continuity/answer";
import { decideContinuity } from "../src/continuity/host";
import { linkEvidence, type EvidenceLink } from "../src/knowledge/evidence";
import { retrieve, type RetrievalHit } from "../src/knowledge/retrieve";
import { currentDecisions, personalScope, projectScope, refreshTopic } from "../src/recent-topic";
import { decisionsOfTopic, digestFor, observe } from "../src/consistency";
import { db, Store, useStore } from "../src/store";
import { ensureMemory, remember } from "../src/wake/memory";
import { forgetSource, listPages, writePage } from "../src/wiki";
import type { Task } from "../src/types";

/**
 * M18.5 边界的独立回归样本。
 *
 * 与 `tests/knowledge-evidence.test.ts` 的分工：那一份用知识评测世界的种子数据核对"首轮接入是否生效"，
 * 这一份用六个最小场景核对"边界还立不立得住"，每个场景都从空白构造，不依赖评测夹具：
 *
 *   1. 同文不同作者 —— 同一句话被本人、VicBot、插件、Wiki 各存一份时的归属
 *   2. 不同项目同名资料 —— 同名同文的笔记与页面在一个授权里共存时不串味
 *   3. 来源移动或撤回 —— 关系不能指向已经看不到的记录
 *   4. 预算裁剪 —— `links` 只保留最终结果里还能看到的端点
 *   5. 同一数值被再次采用 —— 44 → 46 → 44 时不合并、不自指
 *   6. 用户建议与确认 —— 提议不等于决定，确认之后决定才是决定
 *
 * 只读产品代码，不改任何断言标准。每一条都用产品自己的写入器造数据：`remember`、`writePage`、
 * `forgetSource`、`addThread`、`refreshTopic`、`patchTask`。
 */

let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vic-bounds-"));
  process.env.VICBOT_HOME = home;
  process.env.VICBOT_MEMORY_DIR = join(home, "memory");
  useStore(new Store(":memory:"));
  ensureMemory();
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ helpers */

function makeTask(id: string, over: Partial<Task> = {}): Task {
  const now = Date.now();
  return {
    id,
    title: over.title ?? id,
    goal: "g",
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
    rootId: id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp/vicbot-bounds",
    harness: null,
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
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
    ...over,
  } as Task;
}

/**
 * A conversation in the person's own scope: no project, so the grant holds `personal:local`.
 *
 * `result` is what lets `refreshTopic` snapshot a conversation that has no report row: the snapshot
 * gate is "there is an answer to remember", and a finished result is one.
 */
function conversation(id: string, title = id): Task {
  const task = makeTask(id, { title, result: "**结论：** 已完成。" });
  db().putTask(task);
  return task;
}

/**
 * A conversation inside a named project.
 *
 * The *id* is written to both `meta.projectId` and `meta.project`. `projectForTask` prefers
 * `projectId` verbatim, while `grantForTask` derives the scope from `meta.project`; setting both to the
 * same value is what makes the note's stored project and the reader's `proj:` scope the same string.
 */
function projectConversation(id: string, projectId: string, title = id): Task {
  const task = makeTask(id, { title, result: "**结论：** 已完成。", meta: { project: projectId, projectId } });
  db().putTask(task);
  return task;
}

function said(taskId: string, text: string, author: "person" | "host" = "person", kind: "say" | "report" = "say"): string {
  return String(
    db().addThread({ author, kind, text, taskId, cardId: null, pointer: `task:${taskId}`, delivery: "sent" }).id,
  );
}

const grantOf = (task: Task): Grant => grantForTask(task);
const labels = (text: string) => text.split("\n").filter((line) => /^\d+\. /u.test(line)).map((line) => line.replace(/^\d+\. /u, ""));
const countOf = (haystack: string, needle: string) => haystack.split(needle).length - 1;

function hit(over: Partial<RetrievalHit> & Pick<RetrievalHit, "id" | "kind">): RetrievalHit {
  return {
    ref: over.id,
    title: over.id,
    snippet: "",
    at: 1,
    state: "current",
    scope: "personal:local",
    why: [],
    score: 1,
    ...over,
  } as RetrievalHit;
}

/* ------------------------------------------------------------------ 1. 同文不同作者 */

/** One sentence, reused by three describes: it has to mean the same thing in all of them. */
const sentence = "orion-7 批次采用独立验证。";

describe("同文不同作者", () => {

  test("同一句话分别由本人、VicBot 与插件留下，三份归属不合并", () => {
    const room = conversation("tbnd1001", "orion-7 批次复核");
    const personRow = said(room.id, sentence, "person", "say");
    said(room.id, sentence, "host", "report");
    remember(room.id, { key: "orion-7-batch", subject: "orion-7 批次", text: sentence, scope: "long", visibility: "global", origin: "plugin" });

    const hits = retrieve("orion-7 批次", "current", grantOf(room)).hits;
    const kinds = hits.map((entry) => `${entry.kind}:${entry.evidence?.origin ?? "?"}`).sort();
    expect(kinds).toContain("message:person");
    expect(kinds).toContain("message:host");
    expect(kinds).toContain("note:plugin");

    const answer = renderRetrievalAnswer(hits, "zh");
    const shown = labels(answer);
    // Three records, three authorships: the person's words are not the machine's, and a plugin's note
    // is not the person's note however identical the sentence is.
    expect(shown.filter((label) => label.startsWith("你的原话"))).toHaveLength(1);
    expect(shown.filter((label) => label.startsWith("VicBot 当时的回复"))).toHaveLength(1);
    expect(shown.filter((label) => label.startsWith("插件提供的笔记"))).toHaveLength(1);
    expect(shown.some((label) => label.startsWith("你的笔记"))).toBe(false);
    // Nothing was silently folded away: the sentence is printed once per distinct authorship.
    expect(countOf(answer, sentence)).toBeGreaterThanOrEqual(2);
    // The person's own row is still openable, and the plugin's note is not attributed to a person row.
    expect(answer).toContain(personRow);
    const plugin = hits.find((entry) => entry.kind === "note" && entry.evidence?.origin === "plugin")!;
    expect(plugin.links).toBeUndefined();
  });

  test("Wiki 的正文与本人的原话逐字相同，仍然不是本人说的", () => {
    const room = conversation("tbnd1002", "orion-7 批次复核");
    const personRow = said(room.id, sentence, "person", "say");
    const page = writePage({
      kind: "topics",
      title: "orion-7 批次",
      scope: personalScope("local"),
      body: `${sentence}\n\n这一段复核由本人完成，模型没有参与任何判断，也没有改写结论。`,
      sources: [{ kind: "message", id: personRow, version: "1" }],
      origin: "person",
    });
    expect(page.problem).toBeNull();

    const hits = retrieve("orion-7 批次", "current", grantOf(room)).hits;
    const wiki = hits.find((entry) => entry.kind === "wiki")!;
    const person = hits.find((entry) => entry.kind === "message")!;
    // The page points at the person's row, and that pointer is all it earns about authorship.
    expect(wiki.evidence).toEqual({ layer: "knowledge", record: "wiki", origin: "synthesis", version: 1 });
    expect(person.evidence).toEqual({ layer: "memory", record: "message", origin: "person" });
    expect(wiki.links).toEqual([{ relation: "cites", targetId: `thread:${personRow}` }]);

    const answer = renderRetrievalAnswer(hits, "zh");
    const shown = labels(answer);
    // Two entries, two provenances: identical words never make the page the person's own words.
    expect(shown.filter((label) => label.startsWith("整理结论"))).toHaveLength(1);
    expect(shown.filter((label) => label.startsWith("你的原话"))).toHaveLength(1);
    expect(shown.some((label) => label.startsWith("你的笔记"))).toBe(false);
    // Both records quote the same sentence and both keep their own identity: one as the page's
    // conclusion, one as the person's own words. This expectation used to be 1, which recorded the
    // snippet defect of round 3 (a short page body produced an empty quote); with the quote repaired
    // the same sentence legitimately appears twice, under two provenances.
    expect(countOf(answer, sentence)).toBe(2);
    expect(answer).toContain(personRow);
  });
});

describe("引用一节里必须真的有一句原文", () => {
  test("整页只有一句话时，引文不能是空的", () => {
    const room = conversation("tbnd1004", "orion-7 批次复核");
    const row = said(room.id, sentence, "person", "say");
    writePage({
      kind: "topics",
      title: "orion-7 批次",
      scope: personalScope("local"),
      body: sentence,
      sources: [{ kind: "message", id: row, version: "1" }],
      origin: "person",
    });
    const wiki = retrieve("orion-7 批次", "current", grantOf(room)).hits.find((entry) => entry.kind === "wiki")!;
    // The reader is shown "整理结论：orion-7 批次" and then has to be able to read what the page says.
    // An empty quotation is a label with no evidence under it, while the answer still cites the page.
    expect(wiki.snippet.trim().length).toBeGreaterThan(0);
    expect(renderRetrievalAnswer([wiki], "zh")).toContain(sentence);
  });

  test("结论句很短、说明句很长时，被引用的应当是结论而不是说明", () => {
    const room = conversation("tbnd1005", "orion-7 批次复核");
    const row = said(room.id, sentence, "person", "say");
    writePage({
      kind: "topics",
      title: "orion-7 批次",
      scope: personalScope("local"),
      body: `${sentence}\n\n这一段补充说明较长，用来描述复核过程、参与人员和原始记录的存放位置。`,
      sources: [{ kind: "message", id: row, version: "1" }],
      origin: "person",
    });
    const wiki = retrieve("orion-7 批次", "current", grantOf(room)).hits.find((entry) => entry.kind === "wiki")!;
    // The conclusion is the sentence that answers the question; the caveat is context. Dropping the
    // short conclusion and quoting only the long caveat inverts which part is evidence.
    expect(wiki.snippet).toContain(sentence);
  });
});

/* ------------------------------------------------------------------ 2. 不同项目同名资料 */

describe("不同项目同名资料", () => {
  const text = "orion-7 批次：n=44，排除伪影。";

  function twoProjects() {
    // The note's project is the id `remember` derives from the task, which is what a grant holds.
    const a = projectConversation("tbnd2001", "prj_alpha0000000001");
    const b = projectConversation("tbnd2002", "prj_beta00000000002");
    remember(a.id, { key: "orion-7-batch", subject: "orion-7 批次", text, scope: "long", visibility: "project", origin: "person" });
    remember(b.id, { key: "orion-7-batch", subject: "orion-7 批次", text, scope: "long", visibility: "project", origin: "person" });
    return { a, b };
  }

  test("同名同文的笔记分别在两个项目里，各自的授权只看到自己那份", () => {
    const { a, b } = twoProjects();
    const forA = retrieve("orion-7 批次", "current", grantOf(a));
    const forB = retrieve("orion-7 批次", "current", grantOf(b));
    const notesA = forA.hits.filter((entry) => entry.kind === "note");
    const notesB = forB.hits.filter((entry) => entry.kind === "note");
    expect(notesA).toHaveLength(1);
    expect(notesB).toHaveLength(1);
    expect(notesA[0]!.scope).toBe(projectScope("prj_alpha0000000001"));
    expect(notesB[0]!.scope).toBe(projectScope("prj_beta00000000002"));
    // Identical words, different records: the refs must not be the same note.
    expect(notesA[0]!.ref).not.toBe(notesB[0]!.ref);
  });

  test("同时持有两个项目时两份都在，但每条仍是它自己项目的记录", () => {
    const { a, b } = twoProjects();
    const both: Grant = {
      ...grantOf(a),
      scopes: [...new Set([...grantOf(a).scopes, ...grantOf(b).scopes])],
    };
    const notes = retrieve("orion-7 批次", "current", both).hits.filter((entry) => entry.kind === "note");
    expect(notes).toHaveLength(2);
    expect(new Set(notes.map((entry) => entry.scope))).toEqual(
      new Set([projectScope("prj_alpha0000000001"), projectScope("prj_beta00000000002")]),
    );
    // The answer names two records, and neither inherits the other's scope.
    const answer = renderRetrievalAnswer(notes, "zh");
    expect(labels(answer).filter((label) => label.startsWith("你的笔记"))).toHaveLength(2);
  });

  test("一个项目的页面引用另一个项目的消息，授权不够时不产生关系也不泄露标识", () => {
    const a = projectConversation("tbnd2003", "prj_alpha0000000001");
    const b = projectConversation("tbnd2004", "prj_beta00000000002");
    const foreignRow = said(b.id, "orion-7 批次的原始记录。", "person", "say");
    const page = writePage({
      kind: "topics",
      title: "orion-7 批次",
      scope: projectScope("prj_alpha0000000001"),
      project: "prj_alpha0000000001",
      body: "orion-7 批次按独立验证执行。",
      sources: [{ kind: "message", id: foreignRow, version: "1" }],
      origin: "person",
    });
    expect(page.problem).toBeNull();

    const onlyA = retrieve("orion-7 批次", "current", grantOf(a));
    // The message itself is out of reach, so the edge is not materialized…
    expect(onlyA.hits.find((entry) => entry.kind === "wiki")?.links).toBeUndefined();
    // …and the identifier does not appear anywhere in the result, links or otherwise.
    expect(JSON.stringify(onlyA)).not.toContain(`thread:${foreignRow}`);

    const both: Grant = { ...grantOf(a), scopes: [...new Set([...grantOf(a).scopes, ...grantOf(b).scopes])] };
    const withB = retrieve("orion-7 批次", "current", both);
    const wiki = withB.hits.find((entry) => entry.kind === "wiki");
    const target = withB.hits.some((entry) => entry.id === `thread:${foreignRow}`);
    // The relation appears only when the target is in this very result, not merely authorized.
    expect(wiki?.links ?? []).toEqual(target ? [{ relation: "cites", targetId: `thread:${foreignRow}` }] : []);
  });
});

/* ------------------------------------------------------------------ 3. 来源移动或撤回 */

describe("来源移动或撤回", () => {
  test("撤回的 Wiki 来源立刻撤掉关系，并把页面标成部分支持", () => {
    const room = conversation("tbnd3001", "orion-7 批次复核");
    const row = said(room.id, "orion-7 批次采用独立验证。", "person", "say");
    const page = writePage({
      kind: "topics",
      title: "orion-7 批次",
      scope: personalScope("local"),
      body: "orion-7 批次采用独立验证，已复核。",
      sources: [{ kind: "message", id: row, version: "1" }],
      origin: "person",
    });
    expect(page.problem).toBeNull();
    const before = retrieve("orion-7 批次", "current", grantOf(room)).hits.find((entry) => entry.kind === "wiki")!;
    expect(before.links).toEqual([{ relation: "cites", targetId: `thread:${row}` }]);

    expect(forgetSource(row)).toBeGreaterThanOrEqual(1);

    const after = retrieve("orion-7 批次", "current", grantOf(room)).hits.find((entry) => entry.kind === "wiki")!;
    expect(after.links).toBeUndefined();
    expect(after.state).toBe("partial");
    expect(JSON.stringify(after)).not.toContain(`thread:${row}`);
    // The page survives and says it lost support; it is not silently deleted or silently intact.
    expect(renderRetrievalAnswer([after], "zh")).toContain("来源部分撤回");
    expect(listPages().some((entry) => entry.id === page.page!.id)).toBe(true);
  });

  test("来源所在会话换了项目，关系跟着消失，而笔记本身不搬家", () => {
    const source = projectConversation("tbnd3002", "prj_alpha0000000001");
    const reader = projectConversation("tbnd3003", "prj_alpha0000000001");
    const row = said(source.id, "orion-7 批次采用独立验证。", "person", "say");
    refreshTopic(source.id, { eventId: "bnd-move-before" });
    remember(source.id, {
      key: "orion-7-batch",
      subject: "orion-7 批次",
      text: "orion-7 批次按独立验证推进。",
      scope: "long",
      visibility: "project",
      origin: "person",
      sourceRef: `row:${row}`,
    });

    const before = retrieve("orion-7 批次", "current", grantOf(reader)).hits.find((entry) => entry.kind === "note")!;
    expect(before.links).toEqual([{ relation: "recorded-from", targetId: `thread:${row}` }]);
    expect(before.scope).toBe(projectScope("prj_alpha0000000001"));

    // The conversation that produced the row moves out of the project. Its snapshot still says
    // otherwise until it is refreshed — the old project must lose the row either way.
    db().patchTask(source.id, { meta: { ...db().task(source.id)!.meta, project: "prj_moved0000000001" } });
    refreshTopic(source.id, { eventId: "bnd-move-after" });

    const after = retrieve("orion-7 批次", "current", grantOf(reader)).hits.find((entry) => entry.kind === "note")!;
    // The note belongs to the project it was written in, so the old project can still read it…
    expect(after.scope).toBe(projectScope("prj_alpha0000000001"));
    // …but its provenance row left that project, so the edge is not returned and the identifier is not
    // handed out. A derived suppression must not leave a pointer to a record the reader cannot open.
    expect(after.links).toBeUndefined();
    expect(JSON.stringify(after)).not.toContain(`thread:${row}`);
    // Nor does the reader gain anything in the new project: the row moved, not the note.
    const moved = retrieve("orion-7 批次", "current", grantOf(projectConversation("tbnd3004", "prj_moved0000000001")));
    expect(moved.hits.some((entry) => entry.kind === "note")).toBe(false);
  });
});

/* ------------------------------------------------------------------ 4. 预算裁剪后 links 不残留 */

describe("预算裁剪后 links 不残留不可见记录", () => {
  test("只剩一个端点时只保留那一条关系", () => {
    const page = hit({ id: "wiki:topics/a", kind: "wiki", ref: "topics/a" });
    const kept = hit({ id: "thread:1", kind: "message" });
    const references = new Map<RetrievalHit, EvidenceLink[]>([
      [page, [
        { relation: "cites", targetId: "thread:1" },
        { relation: "cites", targetId: "thread:2" },
        { relation: "cites", targetId: "wiki:topics/a" },
      ]],
    ]);
    linkEvidence([page, kept], references);
    // Exactly the surviving endpoint, no duplicate, and never an edge to itself.
    expect(page.links).toEqual([{ relation: "cites", targetId: "thread:1" }]);
    expect(kept.links).toBeUndefined();
  });

  test("端点全被裁掉时不留下空数组或标识", () => {
    const page = hit({ id: "wiki:topics/b", kind: "wiki", ref: "topics/b" });
    const references = new Map<RetrievalHit, EvidenceLink[]>([
      [page, [{ relation: "cites", targetId: "thread:9" }]],
    ]);
    linkEvidence([page], references);
    expect(page.links).toBeUndefined();
    expect(JSON.stringify(page)).not.toContain("thread:9");
  });

  test("真实检索被 limit 截断后，页面不带走没进结果的消息", () => {
    const room = conversation("tbnd4001", "orion-7 批次复核");
    const first = said(room.id, "orion-7 批次采用独立验证。", "person", "say");
    const second = said(room.id, "orion-7 批次另有一份独立记录。", "person", "say");
    writePage({
      kind: "topics",
      title: "orion-7 批次",
      scope: personalScope("local"),
      body: "orion-7 批次采用独立验证，另有一份记录。",
      sources: [
        { kind: "message", id: first, version: "1" },
        { kind: "message", id: second, version: "1" },
      ],
      origin: "person",
    });

    const trimmed = retrieve("orion-7 批次", "current", grantOf(room), { limit: 1 });
    expect(trimmed.hits).toHaveLength(1);
    const wiki = trimmed.hits[0]!;
    expect(wiki.kind).toBe("wiki");
    expect(wiki.links).toBeUndefined();
    // No identifier of a record that was not returned.
    expect(JSON.stringify(trimmed)).not.toContain(`thread:${first}`);
    expect(JSON.stringify(trimmed)).not.toContain(`thread:${second}`);

    // Widen the result: the edges appear, and only for the endpoints that came with it.
    const full = retrieve("orion-7 批次", "current", grantOf(room));
    const page = full.hits.find((entry) => entry.kind === "wiki")!;
    const visible = new Set(full.hits.map((entry) => entry.id));
    const expected = [first, second]
      .map((id) => `thread:${id}`)
      .filter((id) => visible.has(id))
      .map((id) => ({ relation: "cites" as const, targetId: id }));
    expect(page.links ?? []).toEqual(expected);
  });

  test("字符预算裁掉端点时同样不留下关系", () => {
    const room = conversation("tbnd4002", "orion-7 批次复核");
    const row = said(room.id, "orion-7 批次采用独立验证。", "person", "say");
    writePage({
      kind: "topics",
      title: "orion-7 批次",
      scope: personalScope("local"),
      // A long body so the page alone consumes most of the character budget.
      body: `orion-7 批次采用独立验证。${"复核记录。".repeat(80)}`,
      sources: [{ kind: "message", id: row, version: "1" }],
      origin: "person",
    });
    const tiny = retrieve("orion-7 批次", "current", grantOf(room), { chars: 120 });
    const page = tiny.hits.find((entry) => entry.kind === "wiki");
    if (page) {
      const visible = new Set(tiny.hits.map((entry) => entry.id));
      if (!visible.has(`thread:${row}`)) {
        expect(page.links).toBeUndefined();
        expect(JSON.stringify(tiny)).not.toContain(`thread:${row}`);
      }
    }
    // The budget is a ceiling that was actually applied, not a hint.
    expect(tiny.used.chars).toBeLessThanOrEqual(120 + 400);
  });
});

/* ------------------------------------------------------------------ 5. 同一数值被再次采用 */

describe("同一数值被再次采用", () => {
  function chain() {
    const room = conversation("tbnd5001", "队列甲主分析");
    // The same wording for every step: `sampleChange` recognises this shape, which is what makes the
    // three rows one chain rather than one initial statement and two corrections.
    const first = said(room.id, "决定：样本量更正为 n=44。");
    const middle = said(room.id, "决定：样本量更正为 n=46。");
    const back = said(room.id, "决定：样本量更正回 n=44。");
    const { topic } = refreshTopic(room.id, { eventId: "bnd-chain" });
    return { room, topic: topic!, first, middle, back };
  }

  test("回到先前的数值不合并两条陈述，当前只有最新那条", () => {
    const { topic, first, middle, back } = chain();
    const active = currentDecisions(topic.decisions);
    expect(active).toHaveLength(1);
    expect(active[0]!.refs[0]!.id).toBe(back);
    // Every decision keeps exactly one row of its own; re-using a value never fuses two statements, and
    // the chain stays a chain: 46 replaced 44, and the later 44 replaced the 46.
    expect(topic.decisions.map((decision) => decision.refs.map((ref) => ref.id))).toEqual([[first], [middle], [back]]);
    expect(topic.decisions.map((decision) => (decision.supersededRefs ?? []).map((ref) => ref.id))).toEqual([[], [first], [middle]]);
    expect(new Set(topic.decisions.flatMap((decision) => decision.refs.map((ref) => ref.id))).size).toBe(3);
  });

  test("被采用又放弃的值仍算历史，方向反了才算冲突", () => {
    const rows = [44, 46, 44].map((value) => `决定：样本量更正为 n=${value}。`);
    const facts = decisionsOfTopic({ decisions: rows.map((text, index) => ({ text, supersedes: rows[index - 1] })) }, rows.join("\n"));
    const digest = digestFor({ ask: "现在是多少？", decisions: facts, pages: [] });
    expect(observe("此前是 n=46，现在按 n=44 执行。", digest).verdict).toBe("consistent");
    expect(observe("先前定的是 n=44，后改为 n=46，现又回到 n=44。", digest).verdict).toBe("consistent");
    // Reversing the direction is not history, it is a claim about a different order.
    expect(observe("最初是 n=44，后改为 n=46，现在按 n=48 执行。", digest).verdict).toBe("conflict");
  });

  test("再次采用时，更正关系指向刚被放弃的那条，且不指向自己", () => {
    const { room, middle, back } = chain();
    const history = retrieve("样本量", "history", grantOf(room)).hits;
    const backHit = history.find((entry) => entry.ref === back);
    expect(backHit).toBeDefined();
    expect(backHit!.links ?? []).toEqual([{ relation: "corrects", targetId: `thread:${middle}` }]);
    // A relation to itself would be a cycle the reader cannot follow anywhere.
    expect((backHit!.links ?? []).some((link) => link.targetId === `thread:${back}`)).toBe(false);
    expect((backHit!.links ?? []).filter((link) => link.relation === "corrects")).toHaveLength(1);
  });

  test("旧值被重新采用时，历史里那条同样旧值的陈述仍须标成已被替代", () => {
    const { room, first, back } = chain();
    const history = retrieve("样本量", "history", grantOf(room)).hits;
    const firstHit = history.find((entry) => entry.ref === first);
    const backHit = history.find((entry) => entry.ref === back);
    // Two rows carry 44. Only one of them is in use, and a reader reading the history has to be able to
    // tell which: leaving the older one as `verbatim` shows two live statements of the same value.
    expect(backHit?.state).toBe("verbatim");
    expect(firstHit?.state).toBe("superseded");
  });
});

/* ------------------------------------------------------------------ 6. 用户建议与确认 */

describe("用户建议与确认", () => {
  const propose = "样本量要不要改成 n=50？";
  const confirm = "决定：队列甲主分析样本量更正为 n=46，伪影样本保留。";

  test("提议不成为决定，确认之后决定才是决定", () => {
    const room = conversation("tbnd6001", "队列甲主分析");
    said(room.id, "队列甲主分析样本量定为 n=44，伪影样本保留。");
    said(room.id, propose);
    const { topic } = refreshTopic(room.id, { eventId: "bnd-suggest" });
    // The opening statement is a person's statement, the question is a mention, and neither is a state.
    expect(topic!.decisions).toEqual([]);
    expect(topic!.findings.find((finding) => finding.text.includes("n=44"))?.basis).toBe("person");
    expect(topic!.findings.some((finding) => finding.basis === "mention" && finding.text.includes("n=50"))).toBe(true);
    expect(topic!.findings.some((finding) => finding.text === propose && finding.basis !== "mention")).toBe(false);

    const decisionRow = said(room.id, confirm);
    const after = refreshTopic(room.id, { eventId: "bnd-confirm" }).topic!;
    expect(currentDecisions(after.decisions).map((decision) => decision.text)).toEqual([confirm]);
    expect(currentDecisions(after.decisions)[0]!.refs[0]!.id).toBe(decisionRow);
    // Confirmation added a decision; it did not promote the question into one.
    expect(after.decisions.some((decision) => decision.text === propose)).toBe(false);
    // And the proposal is still only a mention.
    expect(after.findings.some((finding) => finding.basis === "mention" && finding.text.includes("n=50"))).toBe(true);
  });

  test("本人写的建议笔记不能回答数量问题，确认后才能", () => {
    const room = conversation("tbnd6002", "队列甲主分析");
    said(room.id, "队列甲主分析样本量定为 n=44，伪影样本保留。");
    const draft = remember(room.id, {
      key: "队列甲样本量建议",
      subject: "队列甲主分析样本量",
      text: "建议把队列甲主分析的样本量改为 n=50。",
      scope: "long",
      visibility: "global",
      origin: "person",
    });
    expect(draft).not.toBe("");

    const before = retrieve("队列甲主分析 样本量", "current", grantOf(room)).hits;
    const suggestion = before.find((entry) => entry.kind === "note")!;
    // The note is the person's own, and it still does not state a decided count.
    expect(suggestion.evidence?.origin).toBe("person");
    expect(supportsQuestion(suggestion, { quantity: "sample" })).toBe(false);
    expect(supportsQuestion({ ...suggestion, snippet: "队列甲主分析的样本量定为 n=50。" }, {quantity: "sample"})).toBe(true);

    // After the person decides, the decision is the answer and the suggestion is not promoted with it.
    said(room.id, "决定：队列甲主分析样本量更正为 n=50，伪影样本保留。");
    const { topic } = refreshTopic(room.id, { eventId: "bnd-suggest-confirmed" });
    expect(currentDecisions(topic!.decisions).map((decision) => decision.text)).toEqual([
      "决定：队列甲主分析样本量更正为 n=50，伪影样本保留。",
    ]);
  });

  test("建议与确认在回忆里分得开：已定只有一条，疑问单列", () => {
    const room = conversation("tbnd6003", "队列甲主分析");
    said(room.id, "队列甲主分析样本量定为 n=44，伪影样本保留。");
    said(room.id, propose);
    const confirmRow = said(room.id, confirm);
    refreshTopic(room.id, { eventId: "bnd-suggest-recall" });

    const answer = decideContinuity({
      intent: {kind:"recall", language:"zh", subject:"队列甲主分析", quantity:"sample", anaphoric:false, question:true, action:false},
      text: "队列甲主分析的样本量是多少，伪影怎么处理？",
      contextTaskId: room.id,
      grant: grantOf(db().task(room.id)!),
      language: "zh",
    });
    expect(answer.path).toBe("L0");
    if (answer.path !== "L0") return;
    const decided = answer.text.split("\n").filter((line) => line.startsWith("已定："));
    expect(decided).toHaveLength(1);
    expect(decided[0]).toContain("n=46");
    // The proposal appears nowhere as a state, and the confirmation row is the one cited.
    expect(answer.text.split("\n").filter((line) => line.includes("n=50"))).toHaveLength(0);
    expect(answer.text).toContain(`#${confirmRow}`);
  });
});
