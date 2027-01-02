import { afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareArticleReading } from "../src/article-intake";
import { bus } from "../src/bus";
import { hostSay, openCard } from "../src/engine/host";
import { loadHarnesses } from "../src/harness/registry";
import { libraryView } from "../src/library";
import { Store, db, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";
import { ensureMemory } from "../src/wake/memory";
import { encryptWechat, wechatSignature } from "../src/wechat";
import {
  attachWecomKfForwarding,
  wecomArticleReport,
  cleanSocialShareText,
  handleWecomKfMessage,
  handleWecomKfRequest,
  newWecomKfState,
  normalizeKfMessage,
  offerWecomKfPairing,
  resetWecomKfTokenCache,
  splitWecomText,
  syncWecomKfMessages,
  unbindWecomKf,
  wecomKfBinding,
  ownerPollDelay,
  type WecomKfRawMessage,
  type WecomKfSyncFn,
  type WecomKfSyncResponse,
  type WecomKfTarget,
} from "../src/wecom-kf";
import {
  safeWecomError,
  wecomKfConfig,
  wecomKfProblem,
  type WecomKfConfig,
} from "../src/wecom-kf-config";

setDefaultTimeout(15_000);

const AES_KEY = randomBytes(32).toString("base64").slice(0, 43);
const CORP_ID = "ww_test_corp";
const CORP_SECRET = "kf_super_secret_value";
const TOKEN = "wecom_kf_token";
const OPEN_KF_ID = "wk_vicbot_001";
const USER_ID = "wm_owner_001";
const TS = "1700000000";
const NOW = () => Number(TS) * 1000;
const NONCE = "nonce_kf_123";

let previousMemory: string | undefined;

beforeAll(async () => {
  useStore(new Store(":memory:"));
  ensureMemory();
  await loadHarnesses();
});

beforeEach(() => {
  previousMemory = process.env.VICBOT_MEMORY_DIR;
  process.env.VICBOT_MEMORY_DIR = mkdtempSync(join(tmpdir(), "vicbot-wecom-kf-"));
  useStore(new Store(":memory:"));
  seedTemplates();
  ensureMemory();
  resetWecomKfTokenCache();
});

afterEach(() => {
  if (previousMemory === undefined) delete process.env.VICBOT_MEMORY_DIR;
  else process.env.VICBOT_MEMORY_DIR = previousMemory;
});

function cfg(over: Partial<WecomKfConfig> = {}): WecomKfConfig {
  return {
    corpId: CORP_ID,
    corpSecret: CORP_SECRET,
    token: TOKEN,
    aesKey: AES_KEY,
    publicHost: "kf.example.test",
    callbackHost: "127.0.0.1",
    callbackPort: 7422,
    path: "/wecom-kf",
    api: "http://wecom.test",
    users: new Set([USER_ID]),
    openKfIds: new Set(),
    open: false,
    welcome: "你好，我是 VicBot。",
    allowPublicBind: false,
    readArticles: false,
    readXhs: false,
    chat: true,
    ...over,
  };
}

function encryptedEventReq(innerXml: string, cfgIn: WecomKfConfig, opts: { host?: string; ts?: string; sig?: string } = {}): Request {
  const ts = opts.ts ?? TS;
  const enc = encryptWechat(innerXml, cfgIn.aesKey, cfgIn.corpId);
  const sig = opts.sig ?? wechatSignature(cfgIn.token, ts, NONCE, enc);
  const host = opts.host ?? cfgIn.publicHost;
  return new Request(`http://${host}${cfgIn.path}?msg_signature=${sig}&timestamp=${ts}&nonce=${NONCE}`, {
    method: "POST",
    headers: { host, "content-type": "text/xml" },
    body: `<xml><ToUserName><![CDATA[${cfgIn.corpId}]]></ToUserName><Encrypt><![CDATA[${enc}]]></Encrypt></xml>`,
  });
}

test("config validation catches missing secrets, invalid AES key, public binds, and redacts credentials", () => {
  expect(wecomKfProblem(cfg())).toBeNull();
  expect(wecomKfProblem(cfg({ corpSecret: "" }))).toContain("VICBOT_WECOM_CORP_SECRET");
  expect(wecomKfProblem(cfg({ aesKey: "short" }))).toContain("43-character");
  expect(wecomKfProblem(cfg({ publicHost: "" }))).toContain("VICBOT_WECOM_PUBLIC_HOST");
  expect(wecomKfProblem(cfg({ callbackHost: "0.0.0.0" }))).toContain("loopback or a private address");
  expect(wecomKfProblem(cfg({ callbackHost: "0.0.0.0", allowPublicBind: true }))).toBeNull();

  const redacted = safeWecomError(
    cfg(),
    new Error(`request failed with secret=${CORP_SECRET} access_token=tok_secret_999&foo=1`),
  );
  expect(redacted).not.toContain(CORP_SECRET);
  expect(redacted).not.toContain("tok_secret_999");
  expect(redacted).toContain("[redacted]");

  // Unconfigured env returns null
  const prevId = process.env.VICBOT_WECOM_CORP_ID;
  const prevTok = process.env.VICBOT_WECOM_TOKEN;
  delete process.env.VICBOT_WECOM_CORP_ID;
  delete process.env.VICBOT_WECOM_TOKEN;
  try {
    expect(wecomKfConfig()).toBeNull();
  } finally {
    if (prevId !== undefined) process.env.VICBOT_WECOM_CORP_ID = prevId;
    if (prevTok !== undefined) process.env.VICBOT_WECOM_TOKEN = prevTok;
  }
});

test("a dedicated WeCom callback relay needs a valid target and port, without a host relay", () => {
  const local = cfg({ relayTarget: "callback@relay.example.test", relayPort: 17422 });
  expect(wecomKfProblem(local)).toBeNull();
  expect(wecomKfProblem({ ...local, relayPort: undefined })).toContain("RELAY_PORT");
  expect(wecomKfProblem({ ...local, relayTarget: "-F config" })).toContain("RELAY_SSH");
  expect(wecomKfProblem({ ...local, relayTarget: "user@relay.test -R 0:localhost:7420" })).toContain("RELAY_SSH");
  expect(wecomKfProblem(cfg({ relayPort: 17422 }))).toBeNull();
});

test("owner fallback polls slowly and backs off on Tencent rate limits", () => {
  expect(ownerPollDelay()).toBe(30_000);
  expect(ownerPollDelay(30_000, 45009)).toBeGreaterThanOrEqual(60_000);
  expect(ownerPollDelay(60_000, 45009)).toBe(120_000);
  expect(ownerPollDelay(240_000, 45009)).toBe(300_000);
  expect(ownerPollDelay(30_000, 40014)).toBe(60_000);
});

test("GET verification decrypts echostr and rejects bad host, stale timestamp, bad signature, or wrong CorpID", async () => {
  const c = cfg();
  const echostr = encryptWechat("verified_kf_ok", c.aesKey, c.corpId);
  const sig = wechatSignature(c.token, TS, NONCE, echostr);

  const ok = await handleWecomKfRequest(
    new Request(`http://${c.publicHost}${c.path}?msg_signature=${sig}&timestamp=${TS}&nonce=${NONCE}&echostr=${encodeURIComponent(echostr)}`, {
      headers: { host: c.publicHost },
    }),
    c,
    newWecomKfState(),
    { now: NOW },
  );
  expect(ok.status).toBe(200);
  expect(await ok.text()).toBe("verified_kf_ok");

  const badHost = await handleWecomKfRequest(
    new Request(`http://evil.test${c.path}?msg_signature=${sig}&timestamp=${TS}&nonce=${NONCE}&echostr=${encodeURIComponent(echostr)}`, {
      headers: { host: "evil.test" },
    }),
    c,
    newWecomKfState(),
    { now: NOW },
  );
  expect(badHost.status).toBe(403);

  const stale = await handleWecomKfRequest(
    new Request(`http://${c.publicHost}${c.path}?msg_signature=${sig}&timestamp=${TS}&nonce=${NONCE}&echostr=${encodeURIComponent(echostr)}`, {
      headers: { host: c.publicHost },
    }),
    c,
    newWecomKfState(),
    { now: () => NOW() + 400_000 },
  );
  expect(stale.status).toBe(400);

  const badSig = await handleWecomKfRequest(
    new Request(`http://${c.publicHost}${c.path}?msg_signature=deadbeef&timestamp=${TS}&nonce=${NONCE}&echostr=${encodeURIComponent(echostr)}`, {
      headers: { host: c.publicHost },
    }),
    c,
    newWecomKfState(),
    { now: NOW },
  );
  expect(badSig.status).toBe(403);

  const wrongCorpEcho = encryptWechat("hello", c.aesKey, "ww_other_corp");
  const wrongCorpSig = wechatSignature(c.token, TS, NONCE, wrongCorpEcho);
  const wrongCorp = await handleWecomKfRequest(
    new Request(`http://${c.publicHost}${c.path}?msg_signature=${wrongCorpSig}&timestamp=${TS}&nonce=${NONCE}&echostr=${encodeURIComponent(wrongCorpEcho)}`, {
      headers: { host: c.publicHost },
    }),
    c,
    newWecomKfState(),
    { now: NOW },
  );
  expect(wrongCorp.status).toBe(400);
});

test("cleans Xiaohongshu share boilerplate and normalizes text, link, miniprogram and merged_msg", () => {
  const xhsPaste = "99 脑科学博士发布了一篇小红书笔记，快来看吧！ 😆 abc123 😆 http://xhslink.com/a/Demo123 复制本条信息，打开【小红书】App查看精彩内容！";
  const cleaned = cleanSocialShareText(xhsPaste);
  expect(cleaned).toContain("http://xhslink.com/a/Demo123");
  expect(cleaned).not.toContain("复制本条信息");

  const link = normalizeKfMessage({
    msgtype: "link",
    link: { title: "发育脑影像队列综述", desc: "涵盖 ABCD 与 HBN", url: "https://mp.weixin.qq.com/s/demo" },
  });
  expect(link).toEqual({ kind: "ok", text: "发育脑影像队列综述\n涵盖 ABCD 与 HBN\nhttps://mp.weixin.qq.com/s/demo", isCard: true });

  const xhsCard = normalizeKfMessage({
    msgtype: "miniprogram",
    miniprogram: { title: "小红书笔记：申请公开脑影像攻略", appid: "wx_xhs", pagepath: "pages/note/index?id=12345" },
  });
  expect(xhsCard.kind).toBe("ok");
  if (xhsCard.kind === "ok") {
    expect(xhsCard.text).toStartWith("[小红书卡片]");
    expect(xhsCard.text).toContain("pages/note/index?id=12345");
  }

  const merged = normalizeKfMessage({
    msgtype: "merged_msg",
    merged_msg: {
      title: "文献讨论记录",
      item: [{ sender_name: "Alice", msg_content: "看下这篇 https://arxiv.org/abs/2401.12345" }],
    },
  });
  expect(merged.kind).toBe("ok");
  if (merged.kind === "ok") expect(merged.text).toContain("Alice: 看下这篇 https://arxiv.org/abs/2401.12345");

  expect(normalizeKfMessage({ msgtype: "voice" })).toEqual({ kind: "unsupported", msgtype: "voice" });
});

test("POST callback triggers paginated sync_msg, persists next_cursor, deduplicates msgid, and ignores non-customer origin", async () => {
  const c = cfg();
  const state = newWecomKfState();
  const sent: { target: WecomKfTarget; text: string }[] = [];
  const welcomes: { code: string; text: string }[] = [];
  const cursorsSeen: string[] = [];

  let call = 0;
  const sync = async (req: { openKfId: string; token: string; cursor: string }): Promise<WecomKfSyncResponse> => {
    cursorsSeen.push(req.cursor);
    call += 1;
    if (call === 1) {
      return {
        errcode: 0,
        next_cursor: "cur_page_2",
        has_more: 1,
        msg_list: [
          // Session welcome event (origin 4) -> sends welcome via send_msg_on_event
          { msgid: "ev1", origin: 4, open_kfid: OPEN_KF_ID, external_userid: USER_ID, msgtype: "event", event: { event_type: "enter_session", welcome_code: "wc_123" } },
          // Outbound echo from system (origin 5) -> MUST be ignored to avoid loops
          { msgid: "sys1", origin: 5, open_kfid: OPEN_KF_ID, external_userid: USER_ID, msgtype: "text", text: { content: "/help" } },
          // Valid customer message
          { msgid: "m1", origin: 3, open_kfid: OPEN_KF_ID, external_userid: USER_ID, msgtype: "text", text: { content: "/id" } },
        ],
      };
    }
    return {
      errcode: 0,
      next_cursor: "cur_page_3",
      has_more: 0,
      msg_list: [
        // Duplicate of m1 -> MUST be ignored
        { msgid: "m1", origin: 3, open_kfid: OPEN_KF_ID, external_userid: USER_ID, msgtype: "text", text: { content: "/id" } },
        // Second unique customer message
        { msgid: "m2", origin: 3, open_kfid: OPEN_KF_ID, external_userid: USER_ID, msgtype: "text", text: { content: "/help" } },
      ],
    };
  };

  const inner = `<xml><ToUserName><![CDATA[${CORP_ID}]]></ToUserName><CreateTime>${TS}</CreateTime><MsgType><![CDATA[event]]></MsgType><Event><![CDATA[kf_msg_or_event]]></Event><Token><![CDATA[cb_tok_1]]></Token><OpenKfId><![CDATA[${OPEN_KF_ID}]]></OpenKfId></xml>`;
  const res = await handleWecomKfRequest(encryptedEventReq(inner, c), c, state, {
    now: NOW,
    waitForSync: true,
    sync,
    send: async (target, text) => {
      sent.push({ target, text });
      return true;
    },
    sendWelcome: async (code, text) => {
      welcomes.push({ code, text });
      return true;
    },
  });

  expect(res.status).toBe(200);
  expect(await res.text()).toBe("success");
  expect(cursorsSeen).toEqual(["", "cur_page_2"]);
  expect(welcomes).toEqual([{ code: "wc_123", text: "你好，我是 VicBot。" }]);
  expect(sent).toHaveLength(2);
  expect(sent[0]!.text).toContain(USER_ID);
  expect(sent[1]!.text).toContain("/paper");

  // Next sync starts from persisted cursor "cur_page_3"
  let nextCursorUsed = "";
  await syncWecomKfMessages(OPEN_KF_ID, "cb_tok_2", c, state, {
    sync: async (req) => {
      nextCursorUsed = req.cursor;
      return { errcode: 0, has_more: 0, next_cursor: "cur_page_3", msg_list: [] };
    },
    send: async () => true,
  });
  expect(nextCursorUsed).toBe("cur_page_3");
});

test("a slow WeChat receipt does not hold up the next message or advance the cursor early", async () => {
  const state = newWecomKfState();
  const replies: string[] = [];
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const messages = ["请分析这篇关于太阳能的论文", "你好，告诉我现在时间，并介绍一下你自己"].map((content, i) => ({
    msgid: "burst-" + i, origin: 3, open_kfid: OPEN_KF_ID, external_userid: USER_ID, msgtype: "text", text: { content },
  }));
  const done = syncWecomKfMessages(OPEN_KF_ID, "", cfg({ chat: true }), state, {
    sync: async () => ({ errcode: 0, msg_list: messages, next_cursor: "finished" }),
    send: async (_, text) => {
      replies.push(text);
      if (replies.length === 1) await hold;
      return true;
    },
  });
  try {
    await Bun.sleep(0);
    expect(replies).toHaveLength(2);
    expect(replies[1]).not.toContain("已补充");
    expect(db().rootTasks()).toHaveLength(2);
    expect(db().idempotent("wecom_kf:cursor:" + OPEN_KF_ID)).toBeUndefined();
  } finally {
    release();
    await done;
  }
  expect(db().idempotent("wecom_kf:cursor:" + OPEN_KF_ID)).toBe("finished");
});

test("discovery mode blocks strangers and prints external_userid; VICBOT_WECOM_OPEN=1 allows customer chat", async () => {
  const sent: string[] = [];
  const state = newWecomKfState();
  const msg: WecomKfRawMessage = {
    msgid: "stranger_1",
    origin: 3,
    open_kfid: OPEN_KF_ID,
    external_userid: "wm_stranger",
    msgtype: "text",
    text: { content: "/paper save https://arxiv.org/abs/2401.12345" },
  };

  const offlineLookup = { request: async () => new Response("", { status: 404 }) };

  await handleWecomKfMessage(msg, cfg({ users: new Set(), open: false }), state, {
    lookup: offlineLookup,
    send: async (_t, text) => {
      sent.push(text);
      return true;
    },
  });
  expect(sent[0]).toContain("wm_stranger");
  expect(sent[0]).toContain("白名单");
  expect(libraryView().items).toHaveLength(0);

  await handleWecomKfMessage({ ...msg, msgid: "stranger_2" }, cfg({ users: new Set(), open: true }), state, {
    lookup: offlineLookup,
    send: async (_t, text) => {
      sent.push(text);
      return true;
    },
  });
  expect(sent[1]).toContain("已存入知识库");
  expect(libraryView().items).toHaveLength(1);
});

test("WeCom KF receives customer images as claimed attachments without exposing media identifiers", async () => {
  const state = newWecomKfState();
  const png = await Bun.file(new URL("../ui/icons/icon-192.png", import.meta.url)).arrayBuffer();
  const fetchImage = (async (input: unknown) => String(input).includes("/media/get?")
    ? new Response(png, {headers:{"content-type":"image/png"}})
    : Response.json({ access_token: "private", expires_in: 7200 })) as typeof fetch;
  await handleWecomKfMessage({ msgid:"image-1", origin:3, open_kfid:OPEN_KF_ID, external_userid:USER_ID,
    msgtype:"image", image:{media_id:"private-media-id"} }, cfg(), state, {fetch: fetchImage, send: async () => true});
  const row = db().thread().find(r => r.attachments?.length);
  expect(row?.attachments?.[0]?.mime).toBe("image/png");
  expect(JSON.stringify(row)).not.toContain("private-media-id");
});

test("answers open approval/question cards directly from WeCom KF and forwards reports + card prompts asynchronously", async () => {
  const c = cfg();
  const state = newWecomKfState();
  const delivered: { target: WecomKfTarget; text: string }[] = [];
  const send = async (target: WecomKfTarget, text: string) => {
    delivered.push({ target, text });
    return true;
  };
  const offlineLookup = { request: async () => new Response("", { status: 404 }) };

  // Save & brief a paper to establish a real root task and target binding.
  await handleWecomKfMessage(
    {
      msgid: "paper_brief_1",
      origin: 3,
      open_kfid: OPEN_KF_ID,
      external_userid: USER_ID,
      msgtype: "text",
      text: { content: "/paper https://arxiv.org/abs/2401.12345" },
    },
    c,
    state,
    { send, lookup: offlineLookup },
  );
  const task = db().tasks()[0]!;
  expect(task).toBeTruthy();
  db().patchTask(task.id, { status: "waiting_input" });

  const resumed = newWecomKfState();
  const off = attachWecomKfForwarding(c, resumed, send);
  try {
    // 1. Opening an approval card forwards a prompt to WeCom KF.
    const approval = openCard({
      taskId: task.id,
      kind: "approval",
      title: "提交申请表单",
      body: "确认向机构提交数据申请？",
      options: [
        { id: "approve", label: "Approve" },
        { id: "cancel", label: "Cancel" },
      ],
      allowText: false,
    });
    expect(delivered.some((d) => d.text.includes("【需要确认】") && d.text.includes("提交申请表单"))).toBe(true);

    // 2. Ambiguous reply asks for explicit confirmation; "确认" answers the card.
    const countBefore = delivered.length;
    await handleWecomKfMessage(
      { msgid: "ans_ambig", origin: 3, open_kfid: OPEN_KF_ID, external_userid: USER_ID, msgtype: "text", text: { content: "嗯嗯" } },
      c,
      resumed,
      { send },
    );
    expect(delivered[countBefore]!.text).toContain("请直接回复「确认」");
    expect(db().card(approval.id)?.status).toBe("open");

    await handleWecomKfMessage(
      { msgid: "ans_ok", origin: 3, open_kfid: OPEN_KF_ID, external_userid: USER_ID, msgtype: "text", text: { content: "确认" } },
      c,
      resumed,
      { send },
    );
    expect(db().card(approval.id)?.status).toBe("answered");
    expect(db().card(approval.id)?.answer?.option).toBe("approve");

    // 3. A host final report on that task is pushed back to the originating WeCom KF user.
    hostSay("数据申请简报已完成：已整理 3 个队列入口。", task.id, "report");
    expect(delivered.some((d) => d.target.externalUserId === USER_ID && d.text.includes("已整理 3 个队列入口"))).toBe(true);
  } finally {
    off();
    // Silence unused import lint if bus not called directly
    expect(typeof bus.on).toBe("function");
  }
});

test("QR pairing applies only once to the configured account and revocation survives a new channel instance", async () => {
  const c = cfg({ users: new Set(), pairAccount: OPEN_KF_ID });
  let scene = "";
  const fetchPair = (async (input, init) => {
    if (String(input).includes("/gettoken?")) return Response.json({ errcode: 0, access_token: "mock" });
    expect(String(input)).toContain("/kf/add_contact_way?");
    const body = JSON.parse(String(init?.body));
    expect(body.open_kfid).toBe(OPEN_KF_ID);
    scene = body.scene;
    return Response.json({ errcode: 0, url: "https://work.weixin.qq.com/kfid/test?enc_scene=mock" });
  }) as typeof fetch;
  const deps = { fetch: fetchPair, now: NOW, send: async () => true };
  const offer = await offerWecomKfPairing(c, deps);
  expect(wecomKfBinding(c, NOW())).toEqual({ enabled: true, bound: false, expiresAt: offer.expiresAt });
  const enter = (account: string, user: string) => ({
    msgtype: "event",
    event: { event_type: "enter_session", scene, open_kfid: account, external_userid: user },
  });
  const status = (user: string, msgid: string) => ({
    origin: 3, msgid, open_kfid: OPEN_KF_ID, external_userid: user, msgtype: "text", text: { content: "/help" },
  });
  await handleWecomKfMessage(enter("wk_other", USER_ID), c, newWecomKfState(), deps);
  await handleWecomKfMessage(enter(OPEN_KF_ID, USER_ID), c, newWecomKfState(), { ...deps, now: () => offer.expiresAt });
  expect(wecomKfBinding(c, NOW()).bound).toBe(false);
  await handleWecomKfMessage(enter(OPEN_KF_ID, USER_ID), c, newWecomKfState(), deps);
  await handleWecomKfMessage(enter(OPEN_KF_ID, "wm_other"), c, newWecomKfState(), deps);
  expect(wecomKfBinding(c, NOW())).toEqual({ enabled: true, bound: true, expiresAt: null });
  expect(await handleWecomKfMessage(status(USER_ID, "paired"), c, newWecomKfState(), deps)).toContain("开启新对话");
  expect(await handleWecomKfMessage(status("wm_other", "other"), c, newWecomKfState(), deps)).toContain("尚未绑定");
  unbindWecomKf(c);
  expect(await handleWecomKfMessage(status(USER_ID, "revoked"), c, newWecomKfState(), deps)).toContain("尚未绑定");
});

test("customer service reports account mode mismatch without exposing provider details and clears it on recovery", async () => {
  const c = cfg({ pairAccount: OPEN_KF_ID });
  let code: 0 | 95011 | 95012 = 95011;
  const fetch = (async (input: RequestInfo | URL) => String(input).includes("/gettoken?")
    ? Response.json({ access_token: "mock" })
    : Response.json({ errcode: code, errmsg: "private provider metadata" })) as typeof globalThis.fetch;
  const sync = () => syncWecomKfMessages(OPEN_KF_ID, "", c, newWecomKfState(), { fetch });
  for (const mismatch of [95011, 95012] as const) {
    code = mismatch;
    await expect(sync()).rejects.toThrow(`errcode ${code}`);
    expect(wecomKfBinding(c)).toEqual({ enabled: true, bound: false, expiresAt: null, syncProblem: code });
  }
  code = 0;
  await sync();
  expect(wecomKfBinding(c)).not.toHaveProperty("syncProblem");
});

test("paired customer forwards a WeChat article or pastes its URL without commands", async () => {
  const c = cfg({ users: new Set(), pairAccount: OPEN_KF_ID, chat: true, readArticles: false });
  let scene = "";
  const fetchPair = (async (input, init) => {
    if (String(input).includes("/gettoken?")) return Response.json({ errcode: 0, access_token: "mock" });
    scene = JSON.parse(String(init?.body)).scene;
    return Response.json({ errcode: 0, url: "https://work.weixin.qq.com/kfid/test?enc_scene=mock" });
  }) as typeof fetch;
  const sent: string[] = [];
  const deps = { fetch: fetchPair, now: NOW, send: async (_target: WecomKfTarget, text: string) => { sent.push(text); return true; } };
  const handle = (msg: WecomKfRawMessage) => handleWecomKfMessage(msg, c, newWecomKfState(), deps);
  await offerWecomKfPairing(c, deps);
  await handle({ msgtype: "event", event: { event_type: "enter_session", scene, open_kfid: OPEN_KF_ID, external_userid: USER_ID } });
  const sender = { origin: 3, open_kfid: OPEN_KF_ID, external_userid: USER_ID };
  const url = "https://mp.weixin.qq.com/s/kf-article";
  const card = { ...sender, msgid: "card", msgtype: "link", link: { title: "科研项目进展", desc: "研究背景", url } };
  expect(await handle(card)).toContain("已存入知识库");
  expect(sent.at(-1)).toContain("科研项目进展");
  expect(await handle(card)).toBeNull();
  const paste = { ...sender, msgid: "paste", msgtype: "text", text: { content: url } };
  expect(await handle(paste)).toContain("知识库已有记录");
  expect(libraryView().items).toHaveLength(1);
  expect(libraryView().items[0]?.articleMetadata?.title).toBe("科研项目进展");
  expect(await handle({ ...paste, msgid: "other", text: { content: `${url}-2` } })).toContain("已存入知识库");
  unbindWecomKf(c);
  expect(await handle({ ...paste, msgid: "blocked", text: { content: `${url}-3` } })).toContain("尚未绑定");
  expect(libraryView().items).toHaveLength(2);
});

test("ordered article delivery waits for its receipt, deduplicates replay and drops a replaced report", async () => {
  const c = cfg({ chat: true, readArticles: true });
  const state = newWecomKfState();
  const sent: string[] = [];
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const send = async (_target: WecomKfTarget, text: string) => {
    sent.push(text);
    if (sent.length === 1) await barrier;
    return true;
  };
  const off = attachWecomKfForwarding(c, state, send);
  try {
    const receipt = handleWecomKfMessage({ origin: 3, open_kfid: OPEN_KF_ID, external_userid: USER_ID, msgid: "ordering", msgtype: "link", link: { title: "测试", url: "https://mp.weixin.qq.com/s/ordering" } }, c, state, { send });
    await Bun.sleep(0);
    const task = db().tasks()[0]!;
    const row = hostSay("第一次报告", task.id, "report");
    bus.emit({ type: "thread", row });
    expect(sent).toHaveLength(1);
    release();
    await receipt;
    await state.articleSends?.get(task.id);
    expect(sent.slice(1)).toEqual(["第一次报告"]);
    bus.emit({ type: "thread", row });
    hostSay("旧请求的补充", task.id, "report");
    db().patchTask(task.id, { meta: { ...task.meta, articleRequestId: "new" } });
    await state.articleSends?.get(task.id);
    expect(sent.slice(1)).toEqual(["第一次报告"]);
  } finally { release(); off(); }
});

test("a long article answer keeps the conclusions, evidence gap and a route to the full brief in one message", () => {
  const report = "长文章".repeat(1400);
  const source = { title: "脑图谱", articleUnderstanding: { briefText: report, conclusions: Array.from({ length: 4 }, () => ({ text: "按年龄选型。".repeat(100) })), gaps: ["缺少论文原文。".repeat(100)] } } as unknown as Parameters<typeof wecomArticleReport>[0];
  const summary = wecomArticleReport(source, report);
  expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(1900);
  expect(summary).toContain("按年龄选型");
  expect(summary).toContain("缺少论文原文");
  expect(summary).toContain("客户端");
  expect(wecomArticleReport(source, "读取失败")).toBe("读取失败");
});

test('WeCom failed article survives topic changes and restart, retries only the authorized task', async () => {
  const path = join(process.env.VICBOT_MEMORY_DIR!, 'restart.sqlite');
  useStore(new Store(path));
  seedTemplates();
  const { setSemanticServiceForTest } = await import('../src/semantics');
  const { SemanticService } = await import('../src/semantics/service');
  const { wake } = await import('../src/engine/loop');
  const { articleReadingCapability } = await import('../src/capabilities/article-reading');
  const { captureConversationTargetWindow } = await import('../src/answer/conversation-targets');
  const { resolveConversationTurn } = await import('../src/answer/conversation-entry');
  const c = cfg({ chat: true, readArticles: true });
  const state = newWecomKfState();
  const send = async () => true;
  const base = { origin: 3, open_kfid: OPEN_KF_ID, external_userid: USER_ID };
  const share = async (key: string) => {
    await handleWecomKfMessage({ ...base, msgid: key, msgtype: 'link', link: { title: key, url: `https://mp.weixin.qq.com/s/${key}` } }, c, state, { send });
    const task = db().tasks().find(t => t.title === key)!;
    const prepare = articleReadingCapability.prepare;
    articleReadingCapability.prepare = async () => prepareArticleReading(task, { page: async () => { throw Error('获取失败（地址安全检查未通过）'); } });
    try { await wake(task.id, db().claimInbox(task.id)); } finally { articleReadingCapability.prepare = prepare; }
    expect(db().threadFor([task.id]).find(row => row.kind === 'report')?.text).toContain(`重试阅读 #${task.id}`);
    return db().task(task.id)!;
  };
  const a = await share('first-article');
  const b = await share('second-article');
  const actor = { device: `wecom-kf:${USER_ID}`, scope: 'standard' as const };
  await handleWecomKfMessage({ ...base, msgid: 'new-topic', msgtype: 'text', text: { content: '/new 你是谁？' } }, c, state, { send });
  const topic = db().task([...state.current.values()][0]!)!;
  expect([a.id,b.id]).not.toContain(topic.id);
  // The deterministic provider defaults to explore. Mirror the real Pi chat role.
  db().patchTask(topic.id, { role: 'chat', status: 'done' });
  const opts = { context: topic.id, parallel: a.meta.parallel };
  const window = captureConversationTargetWindow(opts, actor);
  const turn = (ids: string[], target?: string, device = actor.device) => resolveConversationTurn({ window, opts, actor: { ...actor, device },
    plan: { language: 'zh', understanding: { intents: [], references: ids.map(targetId => ({ text: '上次的文章', targetId })), conversationRequest: { action: 'diagnose', target } } } as unknown as import('../src/semantics/intake').SemanticPlan });
  expect(turn([a.id])).toMatchObject({ kind: 'plan', plan: { answerTaskId: topic.id, answerReply: expect.stringContaining(`重试阅读 #${a.id}`) } });
  for (const result of [turn([a.id, b.id]), turn([a.id], 'c1'), turn([a.id], undefined, 'wecom-kf:another'), turn(['unknown'])]) {
    expect(result).toMatchObject({ kind: 'plan', plan: { action: 'clarify' } });
  }
  const retry = (content: string) => handleWecomKfMessage({ ...base, msgid: content, msgtype: 'text', text: { content } }, c, newWecomKfState(), { send });
  db().close();
  useStore(new Store(path));
  let targetId: string | null = null;
  setSemanticServiceForTest(new SemanticService({ cacheTtlMs: 0, provider: { id: 'resume-article', async run() {
    return { model: 'scripted', output: {
      language: 'zh', intents: [{ kind: 'request', confidence: 0.99 }], entities: [],
      references: targetId ? [{text:'第一篇', targetId}] : [], relation:'followup', informationNeed:'resume failed reading',
      freshness:'none', conditions:[], needsClarification:false, clarification:null, capabilityIds:[],
      conversationRequest:{action:'retry-reading'}, execution:{route:'explore',effort:'quick',shape:'single',web:false,research:false,chat:true},
    } };
  } } }));
  try {
    expect(await retry('重试阅读')).toContain('哪篇');
    expect(db().task(a.id)?.status).toBe('blocked');
    targetId = a.id;
    expect(await retry('网络好了，之前第一篇现在能接着读了吗')).toContain('正在重新读取');
    expect(await retry('网络好了，之前第一篇现在能接着读了吗')).toBeNull();
  } finally {
    const { semanticTestService } = await import('./semantic-stub');
    setSemanticServiceForTest(semanticTestService());
  }
  expect(db().task(a.id)?.status).toBe('queued');
  expect(db().task(b.id)?.status).toBe('blocked');
  expect(db().claimInbox(a.id).filter(event => event.kind === 'start')).toHaveLength(1);
  const html = '<html><head><meta property="og:title" content="重试文章"></head><body><div id="js_content"><p>网络恢复后，观察人员记录了当地公园里候鸟的数量和迁徙时间，并整理了过去三年的观察记录。</p></div></body></html>';
  let calls = 0;
  const recovered = await prepareArticleReading(db().task(a.id)!, {
    page: async () => { calls++; throw Error('ECONNRESET'); },
    recoveryDecision: async call => {
      expect(call.prompt).toContain('连接中断');
      return { ok:true, text:'html', reason:null, detail:null, retryable:false, runId:null, model:'scripted', usage:null };
    },
    recoveryPage: async url => ({ url, finalUrl: url, status: 200, contentType: 'text/html', bytes: html.length, text: null, html, blocked: false, error: null }) });
  expect(calls).toBe(3);
  expect(recovered.task.status).toBe('waiting_input');
  expect(recovered.task.meta.readingAttempts).toBe('2');
  expect(recovered.task.meta.readingSummary).toContain('候鸟');
  expect(recovered.task.meta.articleSourceId).toBe(a.meta.articleSourceId);
  expect(await retry(`重试阅读 #${a.id}`)).toContain('没有匹配');
  expect(db().task(b.id)?.status).toBe('blocked');
  const third = await share('third-article');
  expect(await retry(`重试阅读 #${third.id}`)).toContain('正在重新读取');
  expect(await retry(`重试阅读 #${third.id}`)).toBeNull();
});

test("article cards create a visible reading, keep share parameters off the thread and forward progress once", async () => {
  const c = cfg({ chat: true, readArticles: true });
  const state = newWecomKfState();
  const sent: string[] = [];
  const send = async (_target: WecomKfTarget, text: string) => { sent.push(text); return true; };
  const off = attachWecomKfForwarding(c, state, send, 5);
  try {
    const url = "https://mp.weixin.qq.com/s/brain?chksm=private";
    const card = { origin: 3, open_kfid: OPEN_KF_ID, external_userid: USER_ID, msgid: "read-card", msgtype: "link", link: { title: "/new 只收藏脑图谱", url } };
    expect(await handleWecomKfMessage(card, c, state, { send })).toContain("读取正文");
    expect(await handleWecomKfMessage(card, c, state, { send })).toBeNull();
    const task = db().tasks()[0]!;
    expect(task.meta.articleUrl).toBe(url);
    expect(task.meta.articleDelivery).toBe("read-and-remember");
    expect(task.meta.actorScope).toBe("standard");
    expect(task.meta.articleSourceId).toBe(libraryView().items[0]?.id);
    expect(task.title).toContain("脑图谱");
    const rows = db().thread(0, 20).filter(r => r.taskId === task.id && r.author === "person");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.text).toContain("/s/brain");
    expect(rows[0]?.text).not.toContain("private");
    db().patchTask(task.id, { status: "working", meta: { ...task.meta, articlePrepared: "1" } });
    await Bun.sleep(25);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain("整理公众号速览");
    hostSay("文章速览", task.id, "report");
    expect(sent.at(-1)).toBe("文章速览");
    await handleWecomKfMessage({ ...card, msgid: "read-paste", msgtype: "text", text: { content: `/read ${url}` } }, { ...c, readArticles: false }, state, { send });
    expect(db().tasks()).toHaveLength(2);
    expect(libraryView().items).toHaveLength(1);
    for (const t of db().tasks()) db().patchTask(t.id, { status: "done" });
    await Bun.sleep(25);
    expect(sent).toHaveLength(4);
  } finally { off(); }
});

test("a forwarded source is readable before paper lookup and its preview survives lookup failure exactly once", async () => {
  const c = cfg({ chat: true, readArticles: true });
  const state = newWecomKfState();
  const sent: string[] = [];
  const send = async (_target: WecomKfTarget, text: string) => { sent.push(text); return true; };
  const off = attachWecomKfForwarding(c, state, send);
  const url = "https://mp.weixin.qq.com/s/preview-first";
  try {
    await handleWecomKfMessage({ origin: 3, open_kfid: OPEN_KF_ID, external_userid: USER_ID, msgid: "early", msgtype: "link", link: { title: "论文解读", url } }, c, state, { send });
    const task = db().tasks()[0]!;
    let beforeLookup = false;
    const deps = {
      page: async (target: string) => {
        if (target !== url) {
          beforeLookup = sent.length === 2 && !!db().savedSource(task.meta.articleSourceId!)?.articleEvidence?.length;
          throw new Error("publisher unavailable");
        }
        const html = '<html><head><meta property="og:title" content="论文解读"></head><body><div id="js_content"><p>研究发现，受试者在第二次随访中表现出更好的空间记忆能力，结果仍有待进一步验证。</p><p>论文来源 DOI: 10.1038/s41467-026-79367-y</p></div></body></html>';
        return { url, finalUrl: url, status: 200, contentType: "text/html", bytes: html.length, text: null, html, error: null, blocked: false };
      },
      lookup: { request: async () => Response.json({}, { status: 404 }), lookupHost: async () => [{ address: "1.1.1.1" }] },
    };
    const result = await prepareArticleReading(task, deps);
    expect(beforeLookup).toBe(false);
    expect(result.task.status).toBe("waiting_input");
    expect(sent[1]).toContain("深入解读");
    expect(sent[1]).toContain("空间记忆");
    expect(result.task.meta.contentCoverage).toBe("source");
    expect(result.task.meta.contentPrimary).toBe("paper");
    expect(sent[1]).toContain(db().threadRow(Number(result.task.meta.previewRowId))!.text);
    await prepareArticleReading(result.task, deps);
    expect(sent).toHaveLength(2);
    await handleWecomKfMessage({origin:3,open_kfid:OPEN_KF_ID,external_userid:USER_ID,msgid:"deep",msgtype:"text",text:{content:"2"}}, c,state,{send});
    expect(db().task(task.id)?.meta.readingPhase).toBe("deep");
    expect(sent[2]).toContain('不会另行查找原文');
  } finally { off(); }
});

test('a previously authorized WeCom abstract follows the choice once without replacing the card', async () => {
  const c = cfg({ chat: true, readArticles: true });
  const state = newWecomKfState();
  const sent: string[] = [];
  const send = async (_target: WecomKfTarget, text: string) => { sent.push(text); return true; };
  const off = attachWecomKfForwarding(c, state, send);
  const url = "https://mp.weixin.qq.com/s/preview-pubmed";
  try {
    await handleWecomKfMessage({ origin: 3, open_kfid: OPEN_KF_ID, external_userid: USER_ID, msgid: "abstract", msgtype: "link", link: { title: "论文解读", url } }, c, state, { send });
    const queued = db().tasks()[0]!;
    expect(queued.meta.articleLookup).toBe('0');
    // A full owner authorized this saved request. Automatic channel intake stays source-only.
    const task = db().patchTask(queued.id,{meta:{...queued.meta, actorScope:'full', articleLookup:'1'}})!;
    const html = '<html><head><title>论文解读</title></head><body><div id="js_content"><p>研究发现，受试者在第二次随访中表现出更好的空间记忆能力，结果仍有待进一步验证。</p><p>论文来源 PMID: 41676655</p></div></body></html>';
    await prepareArticleReading(task, { page: async () => ({url, finalUrl:url, status:200, contentType:"text/html", bytes:html.length, text:null, html, error:null, blocked:false}),
      lookup: {lookupHost:async()=>[{address:"1.1.1.1"}], request:async()=>new Response('<PubmedArticle><PMID>41676655</PMID><ArticleTitle>Example study</ArticleTitle><Abstract><AbstractText>Original abstract from the paper.</AbstractText></Abstract></PubmedArticle>')} });
    await Bun.sleep(20);
    expect(sent).toHaveLength(3);
    expect(sent[1]).toContain("深入解读");
    expect(sent[2]).toContain("Original abstract from the paper.");
    expect(sent[2]).toContain("https://pubmed.ncbi.nlm.nih.gov/41676655/");
    expect(db().task(task.id)?.status).toBe("waiting_input");
  } finally { off(); }
});

test("owner polling can bind and reply while skipping earlier history and other users", async () => {
  const c = cfg({ users: new Set(), pairAccount: OPEN_KF_ID, pollOwner: true });
  let scene = "";
  const fetchPair = (async (input, init) => {
    if (String(input).includes("/gettoken?")) return Response.json({ errcode: 0, access_token: "mock" });
    scene = JSON.parse(String(init?.body)).scene;
    return Response.json({ errcode: 0, url: "https://work.weixin.qq.com/kfid/test?enc_scene=mock" });
  }) as typeof fetch;
  await offerWecomKfPairing(c, { fetch: fetchPair, now: NOW });
  const received = (msgid: string, user: string, sendTime: number): WecomKfRawMessage => ({
    msgid, origin: 3, msgtype: "text", external_userid: user, open_kfid: OPEN_KF_ID,
    send_time: sendTime, text: { content: "/help" },
  });
  const messages: WecomKfRawMessage[] = [
    { msgtype: "event", event: { event_type: "enter_session", open_kfid: OPEN_KF_ID, external_userid: USER_ID, scene } },
    received("history", USER_ID, Number(TS) - 60),
    received("stranger", "wm_other", Number(TS) + 1),
    received("owner", USER_ID, Number(TS) + 1),
  ];
  const delivered: string[] = [];
  const sync: WecomKfSyncFn = async ({ token, cursor }) => {
    expect(token).toBe("");
    return { errcode: 0, next_cursor: "polled", msg_list: cursor ? [] : messages };
  };
  const deps = {
    sync, ownerPoll: true, now: () => NOW() + 30_000,
    send: async (target: WecomKfTarget) => { delivered.push(target.externalUserId); return true; },
  };
  expect(await syncWecomKfMessages(OPEN_KF_ID, "", c, newWecomKfState(), deps)).toBe(1);
  expect(wecomKfBinding(c, NOW()).bound).toBe(true);
  expect(await syncWecomKfMessages(OPEN_KF_ID, "", c, newWecomKfState(), deps)).toBe(0);
  expect(delivered).toEqual([USER_ID]);
});

test("splitWecomText keeps every chunk within WeCom's 2048-byte UTF-8 text limit", () => {
  const longCjk = "脑影像发育队列分析报告：".repeat(400);
  const chunks = splitWecomText(longCjk, 1900, 2);
  expect(chunks).toHaveLength(2);
  for (const ch of chunks) {
    expect(Buffer.byteLength(ch, "utf8")).toBeLessThanOrEqual(2048);
  }
  expect(chunks[1]).toEndWith("…");
});
