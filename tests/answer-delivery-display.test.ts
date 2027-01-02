import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import { resetFlags } from "../src/flags";
import { createTask } from "../src/engine/create";
import { report, hostSay } from "../src/engine/host";
import { shortReport } from "../src/engine/report-text";
import { hasDeliverableText } from "../src/engine/loop";
import { grantForContext } from "../src/context/scope";
import { memoryEpoch } from "../src/knowledge/graph";
import { saveSource } from "../src/library";
import { readLibrary } from "../src/answer/library";
import { answerHostTurn } from "../src/answer/decide";
import { channelGrant } from "../src/answer/store";
import { setMemoryEpochSource } from "../src/answer/epoch";
import { indexKnowledgeMessage } from "../src/knowledge/extract";
import {
  buildAnswerPresentation,
  hasDeliverableContent,
  renderAnswerPresentation,
  requestMentionsProtocol,
  sanitizeDeliveredText,
} from "../src/answer/presentation";
import type { AnswerSnapshot } from "../src/answer/types";

/**
 * Stage 3 delivery and display. Every fixture is synthetic; no network and no model call.
 */

const PURE_PROTOCOL = [
  "<|DSML|function_calls>",
  '<|DSML|invoke name="search">',
  '<|DSML|parameter name="query">sleep</|DSML|parameter>',
  "</|DSML|invoke>",
  "</|DSML|function_calls>",
].join("\n");

const MIXED = [
  "已检索完成。",
  PURE_PROTOCOL,
  "以上是当前记录的结论。",
].join("\n");

test('delivered Markdown table breaks leave copyable cells and preserve code and ordinary text', () => {
  const header='| Topic | Reply |\n| :--- | ---: |\n';
  const row='| A | Before<br><br>“Quoted title”<BR />“Same sentence.” |';
  const expected='| A | Before “Quoted title” “Same sentence.” |';
  const literal='| B | `<br>` and ``a `<br>` b`` and <br title="value"> |';
  const raw=header+row+'\n'+literal;
  const cleaned=header+expected+'\n'+literal;
  expect(sanitizeDeliveredText(raw)).toBe(cleaned);
  expect(sanitizeDeliveredText(cleaned)).toBe(cleaned);
  const shortHeader='| Topic | Reply |\n:--- | ---:\n';
  expect(sanitizeDeliveredText(shortHeader+row)).toBe(shortHeader+expected);
  expect(sanitizeDeliveredText(raw,{preserveProtocol:true})).toBe(raw);
  const fenced='```md\n'+raw+'\n```';
  expect(sanitizeDeliveredText(fenced)).toBe(fenced);
  expect(sanitizeDeliveredText(row+'\n\nBefore<br>After')).toBe(row+'\n\nBefore<br>After');
});

test('bare internal verdict JSON is never a Talk answer',()=>{
  const record=JSON.stringify({decision:'pass',reason:'internal reason'});
  expect(sanitizeDeliveredText(record)).toBe('');
  expect(sanitizeDeliveredText(`收到\n${record}`)).toBe('收到');
  expect(sanitizeDeliveredText(record,{preserveProtocol:true})).toBe(record);
  expect(sanitizeDeliveredText('{"decision":"accept","reason":"user data"}')).toContain('user data');
});

beforeEach(() => {
  process.env.VICBOT_HOME = mkdtempSync(join(tmpdir(), "vicbot-delivery-display-"));
  process.env.VICBOT_MEMORY_DIR = join(process.env.VICBOT_HOME!, "memory");
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  resetFlags();
  setMemoryEpochSource(null);
});

test("pure protocol is not an answer in either language, while mixed prose is kept", () => {
  expect(hasDeliverableContent(PURE_PROTOCOL)).toBe(false);
  expect(hasDeliverableText(PURE_PROTOCOL)).toBe(false);
  expect(hasDeliverableText(MIXED)).toBe(true);
  expect(hasDeliverableText("## Answer\n\nThe study used a sleep-deprivation paradigm.")).toBe(true);
  expect(hasDeliverableContent("<|tool_calls|>[]</|tool_calls|>")).toBe(false);
  const cleaned = sanitizeDeliveredText(MIXED);
  expect(cleaned).toContain("已检索完成");
  expect(cleaned).toContain("以上是当前记录的结论");
  expect(cleaned).not.toContain("DSML");
  expect(sanitizeDeliveredText("结论已确认。<|DSML|function_calls>")).toBe("结论已确认。");
});

test("a user who asks what the protocol means keeps the quotation and its code", () => {
  const request = `解释这段 DSML 工具调用标记：\n\`\`\`\n${PURE_PROTOCOL}\n\`\`\``;
  expect(requestMentionsProtocol(request)).toBe(true);
  expect(requestMentionsProtocol(PURE_PROTOCOL)).toBe(false);
  const kept = sanitizeDeliveredText(request, { preserveProtocol: true, preserveCode: true });
  expect(kept).toContain("<|DSML|function_calls>");
  expect(kept).toContain("解释这段");
});

test("normal replies lose the raw library id, the WeChat path token, internal paths, budget and a backticked verdict", () => {
  const raw = [
    "记录 lib_1234567890。",
    "原文：https://mp.weixin.qq.com/s/AbCdEf123?sn=secret",
    "`verdict: pass`（部分完成）",
    "Used 4/15 tool calls, 2.0/10 min.",
    "/Users/me/.vicbot/verdict.json",
    "channel wechat:oAbCdEf123456",
  ].join("\n");
  const clean = sanitizeDeliveredText(raw);
  expect(clean).toContain("记录");
  expect(clean).toContain("微信公众号文章");
  expect(clean).not.toContain("lib_1234567890");
  expect(clean).toContain("[微信公众号文章](");
  expect(clean).not.toMatch(/(?<!\]\()https:\/\/mp\.weixin\.qq\.com\/s\//u);
  expect(clean).not.toContain("verdict");
  expect(clean).not.toContain("部分完成");
  expect(clean).not.toContain("tool calls");
  expect(clean).not.toContain(".vicbot");
  expect(clean).not.toContain("wechat:oAbCdEf123456");
  expect(clean).toContain("消息渠道");
  expect(sanitizeDeliveredText("The answer is ready. verdict: pass (partial completion)")).toBe("The answer is ready.");
  expect(shortReport(raw)).toBe(shortReport(clean));
});

test("the structured answer separates body, readable sources, limitations, actions and diagnostics", () => {
  const snapshot = {
    id: "ans-test",
    at: 1,
    expiresAt: Date.now() + 60_000,
    intent: "library-list",
    language: "zh",
    filter: "",
    ordering: "saved",
    scopes: ["personal:local"],
    permissionDigest: "x",
    memoryEpoch: "0",
    total: 2,
    matched: 2,
    unit: "source",
    items: [
      {
        order: 0, key: "source:lib_a", title: "睡眠与记忆", aliases: [], venue: "Cell", year: 2024,
        identity: { kind: "title", value: "睡眠与记忆", verified: false } as const, relevance: "direct" as const,
        state: "current" as const, objectKind: "library" as const, scope: "personal:local", version: "1",
        activities: [{ kind: "saved" as const, actor: "user" as const, at: 1, evidenceId: "source:lib_a", sourceId: "lib_a", url: "https://example.org/a", coverage: "metadata" as const }],
      },
      {
        order: 1, key: "source:lib_b", title: "睡眠分期", aliases: [], venue: "Nature", year: 2023,
        identity: { kind: "title", value: "睡眠分期", verified: false } as const, relevance: "direct" as const,
        state: "current" as const, objectKind: "library" as const, scope: "personal:local", version: "1",
        activities: [{ kind: "saved" as const, actor: "user" as const, at: 1, evidenceId: "source:lib_b", sourceId: "lib_b", url: "https://example.org/b", coverage: "metadata" as const }],
      },
    ],
    sourceStatus: [{ source: "library" as const, status: "partial" as const, detail: "one source timed out" }],
  } satisfies AnswerSnapshot;
  const presentation = buildAnswerPresentation({
    kind: "library",
    text: "我找到 2 条：\n1. 睡眠与记忆 — 资料库 lib_a\n2. 睡眠分期 — 资料库 lib_b `verdict: pass`",
    language: "zh",
    snapshot,
    sufficiency: { verdict: "partial", reason: "one field is missing", gaps: ["方法未提供"] },
    actions: [{ kind: "list-all", label: "查看全部" }],
  });
  expect(presentation.body).not.toContain("lib_");
  expect(presentation.body).toContain("[1]");
  expect(presentation.sources.map((source) => source.label)).toEqual(["资料库《睡眠与记忆》", "资料库《睡眠分期》"]);
  expect(presentation.sources[0]!.href).toBe("https://example.org/a");
  expect(presentation.limitations).toContain("方法未提供");
  expect(presentation.actions[0]!.label).toBe("查看全部");
  expect(presentation.diagnostics.snapshotId).toBe("ans-test");
  const rendered = renderAnswerPresentation(presentation, { includeLimitations: true });
  expect(rendered).toContain("来源");
  expect(rendered).toContain("限制");
  expect(rendered).not.toContain("lib_a");
});

test("a production direct answer has a clean body and readable source views", () => {
  saveSource({ url: "https://example.org/direct-source", title: "睡眠与记忆巩固", note: "样本量 n=46。", origin: "manual" });
  const grant = channelGrant(grantForContext(null, "full"), "desktop", "full");
  const answer = answerHostTurn({ text: "资料库里有哪些关于睡眠的来源", grant, handlesInventory: true, memoryEpoch: String(memoryEpoch()),
    question: { kind: "library", filter: "睡眠", inventory: true } })!;
  expect(answer.presentation).toBeDefined();
  expect(answer.presentation!.body).not.toContain("lib_");
  expect(answer.presentation!.sources.length).toBeGreaterThan(0);
  expect(answer.presentation!.sources[0]!.label).toContain("睡眠与记忆巩固");
  expect(answer.presentation!.diagnostics.snapshotId).toBeTruthy();
  expect(answer.reply).not.toContain("lib_");
});

test("a done report with protocol residue is cleaned; a protocol-only result is a readable failure", () => {
  const mixed = createTask({ title: "整理睡眠记录", goal: "整理睡眠记录", route: "explore", effort: "quick" });
  db().patchTask(mixed.id, {
    status: "done",
    result: MIXED + "\n`verdict: pass`（部分完成）\nUsed 3/15 tool calls, 1.2/10 min.\n/Users/me/.vicbot/verdict.json",
  });
  report(db().task(mixed.id)!);
  const row = db().threadFor([mixed.id], 10).at(-1)!;
  expect(row.text).toContain("已检索完成");
  expect(row.text).toContain("以上是当前记录的结论");
  expect(row.text).not.toContain("DSML");
  expect(row.text).not.toContain("verdict");
  expect(row.text).not.toContain("tool calls");
  expect(row.text).not.toContain(".vicbot");

  const empty = createTask({ title: "纯协议", goal: "纯协议", route: "explore", effort: "quick" });
  db().patchTask(empty.id, { status: "done", result: PURE_PROTOCOL });
  report(db().task(empty.id)!);
  const failure = db().threadFor([empty.id], 10).at(-1)!;
  expect(failure.text).toContain("没有产生可读回答");
  expect(failure.text).not.toContain("DSML");
});

test("a protocol-only host row is not indexed as knowledge", () => {
  const task = createTask({ title: "协议残留", goal: "协议残留", route: "explore", effort: "quick" });
  const row = hostSay(PURE_PROTOCOL, task.id, "report");
  expect(row.text).toBe("");
  expect(indexKnowledgeMessage(row.id).indexed).toBe(false);
});

test("client summary and expanded text both use the same cleaner", () => {
  const raw = MIXED + "\nlib_abcdef。`verdict: pass`（部分完成）\nhttps://mp.weixin.qq.com/s/RandomToken123";
  const summary = shortReport(raw, 80);
  const expanded = sanitizeDeliveredText(raw, { preserveCode: true });
  for (const text of [summary, expanded]) {
    expect(text).not.toContain("DSML");
    expect(text).not.toContain("lib_");
    expect(text).not.toContain("verdict");
    expect(text).not.toMatch(/(?<!\]\()https:\/\/mp\.weixin\.qq\.com\/s\/RandomToken123/u);
  }
});

test("a Pi synthesis appends readable sources instead of the memory brief's internal locators", () => {
  const source = saveSource({
    url: "https://example.org/synthesis-source",
    title: "睡眠与记忆巩固",
    note: "睡眠剥夺后记忆提取下降。",
    origin: "manual",
  }).item;
  const grant = channelGrant(grantForContext(null, "full"), "desktop", "full");
  const read = readLibrary("", grant, { language: "zh", memoryEpoch: String(memoryEpoch()) });
  expect(read.snapshot.items.length).toBe(1);
  const task = createTask({
    title: "综述睡眠证据",
    goal: "综述睡眠证据",
    route: "explore",
    effort: "quick",
    meta: {
      memorySources: `[1] 睡眠与记忆巩固 — 资料库 ${source.id}`,
      readingSnapshot: read.snapshot.id,
      actorDevice: "desktop",
      actorScope: "full",
    },
  });
  db().patchTask(task.id, { status: "done", result: `睡眠剥夺与记忆提取下降相关 [1]。` });
  report(db().task(task.id)!);
  const row = db().threadFor([task.id], 10).at(-1)!;
  expect(row.text).toContain("睡眠剥夺与记忆提取下降");
  expect(row.text).toContain("资料库《睡眠与记忆巩固》");
  expect(row.text).not.toContain(source.id);
  expect(row.text).toContain("来源");
});
