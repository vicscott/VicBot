import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { priorConversationRecall, priorConversationHits, renderPriorRecall } from "../src/answer/cross-conversation";
import { checkTalkDelivery, talkGapReply, talkNeedsMaterial, talkRisks, type TalkMaterial } from "../src/answer/talk-check";
import { missingUploadQuestion, talkDelivery, talkLanguage, talkTurnMaterial } from "../src/answer/talk-material";
import { NO_TALK_REPLY, NO_TALK_REQUEST, type TalkTurnSemantics } from "../src/answer/talk-semantic";
import { grantForTask } from "../src/context/scope";
import { evidenceStanding, hasPrimary, isPersonView, standingLabel } from "../src/knowledge/source-standing";
import { projectForTask } from "../src/wake/memory";
import { SemanticService, setSemanticServiceForTest } from "../src/semantics";
import type { SemanticProvider, SemanticProviderCall } from "../src/semantics/types";
import { Store, db, useStore } from "../src/store";
import type { Actor } from "../src/engine/tasks";
import type { AttachmentRef, Task } from "../src/types";

/**
 * Talk P0: what a chat reply may claim.
 *
 * The fixtures are the four cases the lane is about: a summary of a WeChat article from an earlier
 * conversation, material the message refers to but never sent, a conversation the actor may not
 * read, and an agenda image that arrived but could not be recognised.
 */

const ACTOR: Actor = { device: "phone", scope: "full" };

/**
 * A controlled provider that plays the semantic decisions these fixtures need.
 *
 * It is not a production fallback: only tests install it. It lets the regression suite cover the
 * host's comparison, recall authorization and delivery rules without a live model, while the
 * semantic service still owns validation, caching and failure handling.
 */
function sentences(text: string): string[] {
  return text.split(/[。！？；\n]|(?<=[.!?])\s+/u).map((part) => part.trim()).filter(Boolean);
}

function requestValues(request: string): Record<string, unknown> {
  return {
    needsMaterial: /议程|日程|预算|附件|文件|图片|照片|截图|解读|文献|文章|材料|document|file|image|photo|agenda|budget/iu.test(request),
    refersToFile: /我(?:刚|刚才|刚刚)?(?:发|传)|发你的|发我|这张|那张|请看|看一下我发|sent you|attached|uploaded/iu.test(request),
    wantsImage: /图|照片|截图|image|photo|screenshot/iu.test(request),
    conferenceSchedule: /会议|日程|议程|会场|agenda|conference|schedule/iu.test(request),
    recallEarlierConversation: /之前|以前|上次|上回|刚才|先前|前面|早先|previous|earlier|last time/iu.test(request),
  };
}

function replyValues(request: string, reply: string): Record<string, unknown> {
  const says = sentences(reply);
  const acknowledges = /没有(?:找到|收到|看到|读取)|没(?:能)?(?:读取|看到|收到|找到)|看不到|无法(?:读取|查看|打开)|未(?:收到|附上)|缺少|missing|unavailable|cannot see|not attached/iu.test(reply);
  const proposal = /方案|假设|点子|想法|建议|brainstorm|ideas|approach/iu.test(request);
  return {
    describesImage: /图|照片|截图|画面|image|photo|screenshot/iu.test(reply),
    claimsOriginal: /原文|正文|全文|原话|verbatim|the original (?:text|article)/iu.test(reply),
    attributionClaims: says.filter((sentence) => /你(?:之前|说过|说|提到|希望|要求|倾向)|you (?:said|mentioned|want|asked)/iu.test(sentence)),
    hypothesisAsFact: proposal
      ? says.filter((sentence) => /一定|必然|肯定|毫无疑问|无可置疑|证明|certainly|definitely|guaranteed|proves?\b/iu.test(sentence))
      : [],
    acknowledgesMissingMaterial: acknowledges,
    asksForMaterial: /(?:请|麻烦).{0,20}(?:发|贴|上传|提供)|重发|重新发|发我|发给我|resend|send (?:it|the)|paste|upload/iu.test(reply),
    reportsGap: acknowledges,
  };
}

function talkProvider(): SemanticProvider {
  return {
    id: "talk-test",
    async run(call: SemanticProviderCall): Promise<{ output: unknown; model?: string | null }> {
      const request = call.request;
      if (request.operation === "extract") {
        let payload: { message?: unknown; reply?: unknown } = {};
        try { payload = JSON.parse(request.text); } catch {}
        const message = typeof payload.message === "string" ? payload.message : "";
        const reply = typeof payload.reply === "string" ? payload.reply : "";
        const fields = new Set((request.fields ?? []).map((field) => field.name));
        const values: Record<string, unknown> = {};
        if (fields.has("needsMaterial")) Object.assign(values, requestValues(message));
        if (fields.has("describesImage")) Object.assign(values, replyValues(message, reply));
        return { output: { values }, model: "talk-test" };
      }
      if (request.operation === "relevance") {
        const subject = request.text.includes("泛基因组") ? "泛基因组" : request.text.includes("队列甲") ? "队列甲" : null;
        const items = (request.candidates ?? []).map((candidate) => ({
          id: candidate.id,
          relevant: !!subject && ((candidate.title ?? "").includes(subject) || (candidate.text ?? "").includes(subject)),
          reason: null,
        }));
        return { output: { items }, model: "talk-test" };
      }
      throw new Error(`unexpected semantic operation ${request.operation}`);
    },
  };
}

beforeEach(() => {
  useStore(new Store(":memory:"));
  setSemanticServiceForTest(new SemanticService({ provider: talkProvider(), cacheTtlMs: 0 }));
});

afterEach(() => {
  setSemanticServiceForTest(null);
});

/** The semantic reading a direct `checkTalkDelivery` fixture supplies. */
function reading(over: { request?: Partial<typeof NO_TALK_REQUEST>; reply?: Partial<typeof NO_TALK_REPLY> } = {}): TalkTurnSemantics {
  return {
    request: { ...NO_TALK_REQUEST, ...over.request },
    reply: { ...NO_TALK_REPLY, ...over.reply },
  };
}

function task(id: string, over: Partial<Task> = {}): Task {
  const at = Date.now() - 60_000;
  return {
    id,
    title: over.title ?? "泛基因组讨论",
    goal: over.goal ?? "泛基因组讨论",
    contract: { acceptance: [], constraints: [], artifacts: [] },
    contractTier: "auto",
    shape: "single",
    route: "explore",
    effort: "quick",
    trust: "read",
    ceiling: "read",
    mode: "interactive",
    role: "chat",
    status: "done",
    statusReason: null,
    rootId: id,
    parentId: null,
    depth: 0,
    planKey: null,
    dependsOn: [],
    cwd: "/tmp",
    harness: "null",
    designated: null,
    visited: ["chat"],
    escalated: false,
    renewals: 0,
    reworks: 0,
    loopTrips: 0,
    meta: { project: "泛基因组", actorDevice: ACTOR.device, actorScope: "full" },
    budget: { toolCalls: 10, minutes: 5, cost: 1 },
    used: { toolCalls: 0, minutes: 0, cost: 0 },
    tokens: 0,
    cacheRead: 0,
    inputTokens: 0,
    cost: 0,
    result: null,
    createdAt: at,
    updatedAt: at,
    ...over,
  } as unknown as Task;
}

function say(taskId: string, author: "person" | "host", text: string, attachments: AttachmentRef[] | null = null) {
  return db().addThread({ author, kind: author === "person" ? "say" : "report", text, taskId, cardId: null, pointer: null, delivery: "sent", attachments });
}

/** An earlier conversation in the same project that summarised a WeChat article. */
function priorWechatConversation(id = "t_wechat"): Task {
  const root = task(id, { title: "分享：泛基因组学综述" });
  db().putTask(root);
  say(root.id, "person", "https://mp.weixin.qq.com/s/AbCdEf123?chksm=private");
  say(root.id, "host", "这篇综述比较了泛基因组组装的三条路线：基于参考、迭代组装和图泛基因组，并指出重复区仍是主要误差来源。");
  return root;
}

/** The message under test, plus the summary it asked about in an earlier conversation. */
function currentConversation(): Task {
  const root = task("t_current", { title: "泛基因组讨论" });
  db().putTask(root);
  say(root.id, "person", "之前那篇泛基因组的文章主要讲了什么？");
  return root;
}

describe("what a record can support", () => {
  test("the person's words are primary, our summary is secondary, a generated reading is a hypothesis", async () => {
    expect(evidenceStanding({ layer: "memory", origin: "person", record: "message" })).toEqual({ tier: "primary", voice: "person" });
    expect(evidenceStanding({ layer: "memory", origin: "host", record: "message" })).toEqual({ tier: "secondary", voice: "host" });
    expect(evidenceStanding({ layer: "knowledge", origin: "synthesis", record: "wiki", version: 1 })).toEqual({ tier: "hypothesis", voice: "generated" });
    expect(evidenceStanding({ layer: "knowledge", origin: "inferred-term", record: "concept", version: 1 })).toEqual({ tier: "hypothesis", voice: "generated" });
    expect(evidenceStanding({ layer: "knowledge", origin: "confirmed-term", record: "concept", version: 2 })).toEqual({ tier: "secondary", voice: "host" });
    expect(evidenceStanding({ layer: "source", origin: "external", record: "source" })).toEqual({ tier: "primary", voice: "external" });
    expect(evidenceStanding({ layer: "memory", origin: "model", record: "note", version: 3 })).toEqual({ tier: "hypothesis", voice: "generated" });
    expect(evidenceStanding({ layer: "memory", origin: "plugin", record: "note", version: 1 })).toEqual({ tier: "secondary", voice: "external" });
    expect(evidenceStanding({ layer: "memory", origin: "legacy", record: "note", version: 1 })).toBeNull();
    expect(evidenceStanding(undefined)).toBeNull();
  });

  test("only a primary record may be quoted as the original", async () => {
    const summary = evidenceStanding({ layer: "knowledge", origin: "synthesis", record: "wiki", version: 1 });
    const person = evidenceStanding({ layer: "memory", origin: "person", record: "message" });
    expect(hasPrimary([summary, person])).toBe(true);
    expect(hasPrimary([summary])).toBe(false);
    expect(summary!.tier).toBe("hypothesis");
    expect(isPersonView(person)).toBe(true);
    expect(standingLabel(summary!, "zh")).toBe("生成的假设");
    expect(standingLabel(person!, "en")).toBe("Your words");
  });
});

describe("a simple chat is not checked", () => {
  test("an ordinary exchange raises no risk and the check says it did not apply", async () => {
    expect(talkRisks("你好", "你好！今天想聊点什么？", reading())).toEqual([]);
    expect(talkRisks("帮我把这句话改得委婉一点", "可以这样写：……", reading())).toEqual([]);
    const material: TalkMaterial = { request: "你好", personStatements: [], supplied: [], evidence: [], unreadImages: 0, unavailable: [] };
    const checked = checkTalkDelivery({ request: "你好", reply: "你好！今天想聊点什么？", material, semantics: reading() });
    expect(checked.applicable).toBe(false);
    expect(checked.issues).toEqual([]);
  });

  test("material is read only when the message can need it", async () => {
    expect(talkNeedsMaterial(reading().request)).toBe(false);
    expect(talkNeedsMaterial(reading({ request: { needsMaterial: true } }).request)).toBe(true);
    // A reply that states a time could have read it from a file, so the turn is checked.
    expect(talkRisks("今天怎么安排", "9:30 开始", reading())).toContain("missing-material");
    expect(talkRisks("今天怎么安排", "先做实验，再写小结", reading())).not.toContain("missing-material");
  });
});

describe("agenda image", () => {
  const request = "帮我看看我发你的议程图片，今天几点开始？";

  test("an image that could not be read is not described", async () => {
    const material: TalkMaterial = { request, personStatements: [], supplied: [], evidence: [], unreadImages: 1, unavailable: [] };
    const checked = checkTalkDelivery({ request, reply: "这张议程 9:00 开始，上午是主题报告。", material, semantics: reading({ request: { needsMaterial: true, refersToFile: true, wantsImage: true }, reply: { describesImage: true } }) });
    expect(checked.risks).toContain("missing-material");
    expect(checked.issues.map((entry) => entry.code)).toContain("image-not-read");
    expect(checked.issues.some((entry) => entry.blocks)).toBe(true);
    expect(talkGapReply("zh", material)).toContain("没能读取到图片内容");
  });

  test("a recognised agenda image supports the times it contains", async () => {
    const material: TalkMaterial = {
      request,
      personStatements: [request],
      supplied: ["9:00 开场，10:30 主题报告，12:00 午餐"],
      evidence: [],
      unreadImages: 0,
      unavailable: [],
      primaryAvailable: true,
    };
    const checked = checkTalkDelivery({ request, reply: "议程 9:00 开始，10:30 是主题报告。", material, semantics: reading({ request: { needsMaterial: true, refersToFile: true, wantsImage: true } }) });
    expect(checked.issues).toEqual([]);
  });

  test("a reply that says the image could not be read is not accused of inventing it", async () => {
    const material: TalkMaterial = { request, personStatements: [request], supplied: [], evidence: [], unreadImages: 1, unavailable: [] };
    const checked = checkTalkDelivery({
      request,
      reply: "这张议程图片我没能读取到，暂时看不到时间安排。麻烦重发一次，或把时间直接贴给我。",
      material,
      semantics: reading({ request: { needsMaterial: true, refersToFile: true, wantsImage: true }, reply: { describesImage: true, acknowledgesMissingMaterial: true, asksForMaterial: true, reportsGap: true } }),
    });
    expect(checked.issues.filter((entry) => entry.blocks)).toEqual([]);
  });

  test("a reply that ignores the missing image is reported but still delivered", async () => {
    const material: TalkMaterial = { request, personStatements: [request], supplied: [], evidence: [], unreadImages: 1, unavailable: [] };
    const checked = checkTalkDelivery({ request, reply: "一般来说，上午更适合安排需要集中注意力的报告。", material, semantics: reading({ request: { needsMaterial: true, refersToFile: true, wantsImage: true } }) });
    expect(checked.issues.map((entry) => entry.code)).toEqual(["unacknowledged-gap"]);
    expect(checked.issues.some((entry) => entry.blocks)).toBe(false);
  });
});

describe("an agenda image in the record", () => {
  const request = "帮我看看我发你的议程图片，今天几点开始？";

  /** The stored image, and the reference the message row keeps to it. */
  function agendaImage(root: Task, text: string): AttachmentRef {
    const at = Date.now();
    const ref: AttachmentRef = { id: "att_agenda", name: "agenda.png", mime: "image/png", bytes: 10, status: "ready", pages: null, textChars: text.length, textTruncated: false, createdAt: at };
    db().putAttachment({ ...ref, sha256: "a".repeat(64), device: ACTOR.device, text, error: null, taskId: root.id, rootId: root.id, updatedAt: at });
    return ref;
  }

  test('a question card reports an absent upload and retains the actual question, never calling unread files missing',()=>{
    const root=task('t_gap');db().putTask(root);say(root.id,'person',request);
    const file={...NO_TALK_REQUEST,needsMaterial:true,refersToFile:true};
    const ask='请粘贴原表并说明判定标准。';
    expect(missingUploadQuestion(root,request,file,ask)).toBe('当前对话里没有收到附件，暂时无法按附件作答。\n'+ask);
    for(const broken of ['ask:请发原表。','无法确认。ask:请重发。','请说明有效�数。']) {
      expect(missingUploadQuestion(root,request,file,broken)).toBe('当前对话里没有收到附件，暂时无法按附件作答。\n请上传文件，或直接贴出相关内容。');
    }
    expect(missingUploadQuestion(root,request,NO_TALK_REQUEST,ask)).toBeUndefined();
    expect(missingUploadQuestion(root,request+'?',file,ask)).toBeUndefined();
    agendaImage(root,'');
    expect(missingUploadQuestion(root,request,file,ask)).toBeUndefined();
  });

  test("an image the message carries but that produced no text is reported as unread", async () => {
    const root = task("t_img");
    db().putTask(root);
    say(root.id, "person", request, [agendaImage(root, "")]);
    const turn = await talkTurnMaterial(root, request);
    expect(turn.material.unreadImages).toBe(1);
    expect(turn.material.supplied).toEqual([]);
    const delivered = await talkDelivery(root, request, "议程 9:00 开始，上午是主题报告。");
    expect(delivered.check.issues.some((entry) => entry.blocks)).toBe(true);
    expect(delivered.text).toContain("没能读取到图片内容");
  });

  test("the recognised text of the same image answers the question", async () => {
    const root = task("t_img2");
    db().putTask(root);
    say(root.id, "person", request, [agendaImage(root, "9:00 开场，10:30 主题报告")]);
    const turn = await talkTurnMaterial(root, request);
    expect(turn.material.unreadImages).toBe(0);
    expect(turn.material.supplied.join("\n")).toContain("9:00 开场");
    const delivered = await talkDelivery(root, request, "议程 9:00 开始，10:30 是主题报告。");
    expect(delivered.check.issues).toEqual([]);
    expect(delivered.text).toBe("议程 9:00 开始，10:30 是主题报告。");
  });
});

describe("missing material", () => {
  test("a message that refers to a file it never carried is answered with the gap", async () => {
    const root = task("t_missing");
    db().putTask(root);
    say(root.id, "person", "看一下我发你的预算表，总共有多少？");
    const delivered = await talkDelivery(root, "看一下我发你的预算表，总共有多少？", "预算表里写的是 12 万元，分三笔支付。");
    expect(delivered.check.issues.some((entry) => entry.blocks)).toBe(true);
    expect(delivered.text).not.toContain("12 万元");
    expect(delivered.text).toContain("没能读取到");
  });

  test("a file the message never carried is missing material, a question about a format is not", async () => {
    const absent = task("t_absent");
    db().putTask(absent);
    say(absent.id, "person", "看我刚发你的议程图片，几点开始？");
    expect((await talkTurnMaterial(absent, "看我刚发你的议程图片，几点开始？")).material.unavailable).toEqual(["图片"]);

    const format = task("t_format");
    db().putTask(format);
    say(format.id, "person", "这个文件格式该用什么？");
    expect((await talkTurnMaterial(format, "这个文件格式该用什么？")).material.unavailable).toEqual([]);
  });

  test("a file the person sent one turn earlier is still material for this turn", async () => {
    const root = task("t_earlier");
    db().putTask(root);
    const at = Date.now();
    const ref = { id: "att_budget", name: "budget.txt", mime: "text/plain", bytes: 12, status: "ready" as const, pages: null, textChars: 14, textTruncated: false, createdAt: at };
    db().putAttachment({ ...ref, sha256: "b".repeat(64), device: ACTOR.device, text: "预算 12 万元，分三笔。", error: null, taskId: root.id, rootId: root.id, updatedAt: at });
    say(root.id, "person", "我发的预算表你先存一下。", [ref]);
    say(root.id, "person", "我发你的预算表，总共多少？");
    const request = "我发你的预算表，总共多少？";
    const turn = await talkTurnMaterial(root, request);
    expect(turn.material.supplied.join("\n")).toContain("12 万元");
    expect(turn.material.unavailable).toEqual([]);
    const delivered = await talkDelivery(root, request, "预算表里是 12 万元，分三笔支付。");
    expect(delivered.check.issues).toEqual([]);
    expect(delivered.text).toBe("预算表里是 12 万元，分三笔支付。");
  });

  test("the same reply is delivered when the figure came from the person", async () => {
    const root = task("t_known");
    db().putTask(root);
    say(root.id, "person", "看一下我发你的预算表，总共有多少？");
    const material: TalkMaterial = {
      request: "看一下我发你的预算表，总共有多少？",
      personStatements: ["看一下我发你的预算表，总共有多少？", "我记得预算是 12 万元，分三笔。"],
      supplied: [],
      evidence: [],
      unreadImages: 0,
      unavailable: ["附件"],
    };
    const checked = checkTalkDelivery({ request: material.request, reply: "按你说的，预算是 12 万元，分三笔。", material, semantics: reading({ request: { needsMaterial: true, refersToFile: true }, reply: { acknowledgesMissingMaterial: false } }) });
    expect(checked.issues).toEqual([]);
  });
});

describe("authorized cross-conversation recall", () => {
  test("a prior WeChat summary is recalled as our summary, never as the article's own words", async () => {
    priorWechatConversation();
    const root = currentConversation();
    const query = "之前那篇泛基因组的文章主要讲了什么？";
    const hits = await priorConversationHits({ grant: grantForTask(root), actor: ACTOR, projectId: projectOf(root), excludeRootId: root.id, query });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.tier).toBe("secondary");
    expect(hits[0]!.title).toContain("泛基因组");
    expect(hits[0]!.text).toContain("迭代组装");
  });

  test('missing source requests wait for material and an ordinary answer stays complete', async () => {
    const root=currentConversation();
    const request='基于之前三篇公众号文献解读，帮我想个新课题';
    expect((await talkDelivery(root,request,'没有找到这些解读，请把三篇标题发我。')).needsInput).toBe(true);
    expect((await talkDelivery(root,'请看这张图','没收到图片，麻烦重新发一下。')).needsInput).toBe(true);
    expect((await talkDelivery(root,request,'可以考虑以下假设，欢迎补充材料。')).needsInput).toBe(false);
  });

  test('v8 retrieves an authorized record behind thirteen newer conversations after 181 days',async()=>{
    const previous=priorWechatConversation();
    db().putTask({...previous,updatedAt:Date.now()-181*86400000});
    for(let i=0;i<13;i++) {
      const id=`t_new_${i}`;
      db().putTask(task(id,{title:'Recent',goal:'Recent'}));
      say(id,'person','unrelated record');
    }
    const root=currentConversation();
    const recall=()=>priorConversationHits({grant:grantForTask(root),actor:ACTOR,projectId:projectOf(root),excludeRootId:root.id,query:'之前那篇泛基因组的文章主要讲了什么？'});
    expect((await recall()).some(h=>h.rootId===previous.id)).toBeTrue();
    db().patchTask(previous.id,{meta:{...previous.meta,conversationOnly:'1'}});
    expect((await recall()).some(h=>h.rootId===previous.id)).toBeFalse();
  });

  test('local recall reaches an older page before one relevance call and rejects a withdrawn selection',async()=>{
    const previous=priorWechatConversation();
    db().putTask({...previous,updatedAt:Date.now()-365*86400000});
    for(let i=0;i<125;i++) {
      const id=`t_page_${i}`;
      db().putTask(task(id,{title:'Recent',goal:'Recent'}));
      say(id,'person','unrelated record');
    }
    const root=currentConversation();
    const input={grant:grantForTask(root),actor:ACTOR,projectId:projectOf(root),excludeRootId:root.id,query:'之前那篇泛基因组的文章主要讲了什么？'};
    const found=await priorConversationRecall(input);
    expect(found.coverage?.scanned).toBeGreaterThan(120);
    expect(found.coverage?.offered).toBeLessThanOrEqual(40);
    const hit=found.hits.find(h=>h.rootId===previous.id)!;
    expect(hit).toBeDefined();
    db().patchTask(previous.id,{meta:{...previous.meta,conversationOnly:'1'}});
    expect((await priorConversationRecall({...input,previous:[{id:String(hit.rowId),version:String(hit.at)}]})).state).toBe('failed');
  });

  test('prior recall excludes an unrelated parallel even on the same device',async()=>{
    const previous=priorWechatConversation();
    const root=currentConversation();
    db().patchTask(previous.id,{meta:{...previous.meta,parallel:'elsewhere'}});
    expect(await priorConversationHits({grant:grantForTask(root),actor:ACTOR,projectId:projectOf(root),excludeRootId:root.id,query:'之前那篇泛基因组的文章主要讲了什么？'})).toEqual([]);
  });

  test("the recall is bounded by project, device and scope", async () => {
    priorWechatConversation();
    const root = currentConversation();
    const query = "之前那篇泛基因组的文章主要讲了什么？";
    const projectId = projectOf(root);
    const allowed = async (actor: Actor) => priorConversationHits({ grant: grantForTask(root, actor.scope), actor, projectId, excludeRootId: root.id, query });

    const full = await allowed(ACTOR);
    expect(full).toHaveLength(1);
    expect(full[0]!.tier).toBe("secondary");
    expect(full[0]!.author).toBe("host");
    expect(full[0]!.text).toContain("迭代组装");

    // A narrower device reads only what it wrote itself.
    expect(await allowed({ device: "laptop", scope: "standard" })).toEqual([]);
    // A notify surface reads no conversation at all.
    expect(await allowed({ device: ACTOR.device, scope: "notify" })).toEqual([]);
    // Another project does not see this conversation.
    expect(await priorConversationHits({ grant: grantForTask(root), actor: ACTOR, projectId: "prj_other", excludeRootId: root.id, query })).toEqual([]);
    // The conversation named as the current one is never returned as "prior".
    const other = await priorConversationHits({ grant: grantForTask(root), actor: ACTOR, projectId, excludeRootId: "t_wechat", query });
    expect(other.some((hit) => hit.rootId === "t_wechat")).toBe(false);
  });

  test("the value in force is the one recalled: a later correction outranks the figure it replaced", async () => {
    const cohort = task("t_cohort", { title: "队列甲样本量" });
    db().putTask(cohort);
    say(cohort.id, "person", "队列甲样本量定为 n=41。");
    say(cohort.id, "person", "队列甲样本量改用 n=44。");
    const root = task("t_now", { title: "队列讨论" });
    db().putTask(root);
    say(root.id, "person", "之前队列甲的样本量是多少？");
    const hits = await priorConversationHits({
      grant: grantForTask(root),
      actor: ACTOR,
      projectId: projectOf(root),
      excludeRootId: root.id,
      query: "之前队列甲的样本量是多少？",
    });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.text).toContain("n=44");
    expect(hits[0]!.text).not.toContain("n=41");
  });

  test("a question about the subject recalls it without a cue word; an unrelated chat opens nothing", async () => {
    priorWechatConversation();
    const root = currentConversation();
    const projectId = projectOf(root);
    const recall = async (query: string) => priorConversationHits({ grant: grantForTask(root), actor: ACTOR, projectId, excludeRootId: root.id, query });
    expect(await recall("泛基因组组装的三条路线是什么？")).toHaveLength(1);
    // No cue word and no shared subject: an ordinary message must not open another transcript.
    expect(await recall("帮我把这句话改得委婉一些")).toEqual([]);
  });

  test("a greeting reads no record", async () => {
    priorWechatConversation();
    const root = currentConversation();
    expect(await priorConversationHits({ grant: grantForTask(root), actor: ACTOR, projectId: projectOf(root), excludeRootId: root.id, query: "你好" })).toEqual([]);
  });

  test("the rendered block names the earlier conversation and its standing, never a task id", async () => {
    priorWechatConversation();
    const root = currentConversation();
    const hits = await priorConversationHits({ grant: grantForTask(root), actor: ACTOR, projectId: projectOf(root), excludeRootId: root.id, query: "之前那篇泛基因组的文章主要讲了什么？" });
    const text = renderPriorRecall(hits, talkLanguage(root, "之前那篇泛基因组的文章主要讲了什么？"));
    expect(text).toContain("我们的整理");
    expect(text).toContain("泛基因组");
    expect(text).not.toContain("t_wechat");
  });

  test("the turn material carries the summary as a secondary record", async () => {
    priorWechatConversation();
    const root = currentConversation();
    const request = "之前那篇泛基因组的文章主要讲了什么？";
    const turn = await talkTurnMaterial(root, request);
    expect(turn.prior).toHaveLength(1);
    expect(turn.material.supplied.join("\n")).toContain("迭代组装");
    expect(turn.material.primaryAvailable).toBe(false);
    expect(turn.material.priorIsSummary).toBe(true);
    expect(turn.render).toContain("其他对话中的相关记录");
    // Claiming the article's own words while only a summary was supplied is reported.
    const checked = checkTalkDelivery({ request, reply: "原文说：重复区仍是主要误差来源。", material: turn.material, semantics: reading({ request: { needsMaterial: true, recallEarlierConversation: true }, reply: { claimsOriginal: true } }) });
    expect(checked.issues.map((entry) => entry.code)).toContain("secondary-as-primary");
    expect(checked.issues.some((entry) => entry.blocks)).toBe(false);
  });

  test("a merged or cancelled conversation is not recalled", async () => {
    const source = priorWechatConversation();
    const root = currentConversation();
    const query = "之前那篇泛基因组的文章主要讲了什么？";
    const projectId = projectOf(root);
    const recall = () => priorConversationHits({ grant: grantForTask(root), actor: ACTOR, projectId, excludeRootId: root.id, query });
    expect(await recall()).toHaveLength(1);
    db().patchTask(source.id, { meta: { ...source.meta, mergedInto: root.id } });
    expect(await recall()).toEqual([]);
  });
});

describe("no invented views or certainties", () => {
  test("a generated proposal is not an established fact", async () => {
    const request = "帮我想几个降低批次效应的方案";
    const material: TalkMaterial = { request, personStatements: [request], supplied: [], evidence: [], unreadImages: 0, unavailable: [] };
    const checked = checkTalkDelivery({ request, reply: "用 RUV-III 一定会消除批次效应。", material, semantics: reading({ request: { needsMaterial: false }, reply: { hypothesisAsFact: ["用 RUV-III 一定会消除批次效应。"] } }) });
    expect(checked.issues.map((entry) => entry.code)).toContain("hypothesis-as-fact");
    const hedged = checkTalkDelivery({ request, reply: "可以试 RUV-III，可能会降低批次效应，不过还需要在同一批样本上对照验证。", material, semantics: reading() });
    expect(hedged.issues).toEqual([]);
  });

  test("a view is not put in the person's mouth", async () => {
    const request = "我们下一步做什么？";
    const material: TalkMaterial = { request, personStatements: [request, "我想先把重复区对齐的问题解决。"], supplied: [], evidence: [], unreadImages: 0, unavailable: [] };
    const invented = checkTalkDelivery({ request, reply: "你说过应该先投稿，再补实验。", material, semantics: reading({ reply: { attributionClaims: ["你说过应该先投稿，再补实验。"] } }) });
    expect(invented.issues.map((entry) => entry.code)).toContain("view-as-fact");
    const quoted = checkTalkDelivery({ request, reply: "你说想先把重复区对齐的问题解决，那就从那里开始。", material, semantics: reading({ reply: { attributionClaims: ["你说想先把重复区对齐的问题解决，那就从那里开始。"] } }) });
    expect(quoted.issues).toEqual([]);
  });

  test("a citation the turn never supplied is reported", async () => {
    const request = "这个结论有依据吗？";
    const material: TalkMaterial = { request, personStatements: [request], supplied: [], evidence: [], unreadImages: 0, unavailable: [] };
    const checked = checkTalkDelivery({ request, reply: "有，见 [2] 和消息 #7。", material, semantics: reading() });
    expect(checked.issues.map((entry) => entry.code)).toContain("unsupported-citation");
    expect(checked.issues.some((entry) => entry.blocks)).toBe(false);
  });
});

/** The project the fixture task derives, which is what a recall is bounded by. */
function projectOf(root: Task): string {
  return projectForTask(root).id;
}
