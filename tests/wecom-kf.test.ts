import { afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
