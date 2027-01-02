import { test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pdfFixture } from "./fixtures/pdf";
import { makeRun, makeTask } from "./workspace-comm-support";
import { db, useStore, Store, closeDb } from "../src/store";
import { referenceConnections, setReferenceConnection, referenceOffers, queryReferences } from "../src/reference-connections";
import { researchBridge } from "../src/engine/research-bridge";
import { codeTool } from "../src/harness/pi-codemode";
import { validateReader, hostReaders, readStatus } from "../src/harness/pi-contract";
import type { RunSpec } from "../src/harness/types";
import { reviewDrafts, reviewDraft } from "../src/connection-drafts";
import { setTelegramInstalled } from "../src/telegram-plugin";
import { outlookConfig, saveOutlookTokens } from "../src/outlook";
import { addMailAccount, setMailboxInstalled } from "../src/mailbox";
import { queryArticle } from '../src/article-plugin';
import { articleResult, connectionOffers } from "../src/connection-actions";
import { wechatArticleFromHtml } from "../src/wechat-article";
import { toolReceipts } from '../src/engine/tool-receipts';
import { actionKey } from "../src/workflows";
import { emptyHostRunReceipts, verifyHostPlanCDelivery } from "../src/engine/host-direct";
import { messageDigest } from "../src/trace";
import { validGateway } from "../src/harness/pi-protocol";

let root: string;
let env: Record<string, string | undefined>;
beforeEach(() => {
  useStore(new Store(":memory:"));
  root = mkdtempSync(join(tmpdir(), "vic-connector-"));
  const overrides = {
    VICBOT_OUTLOOK_CLIENT_ID: "fixture",
    VICBOT_OUTLOOK_TOKEN_FILE: join(root, "outlook.json"),
    VICBOT_OUTLOOK_GRAPH: "http://127.0.0.1:1",
    VICBOT_MAIL_DIR: join(root, "mail"),
    VICBOT_X_DIR: join(root, "x"),
    VICBOT_REFERENCES_DIR: join(root, "grants"),
    VICBOT_ZOTERO_DB: join(root, "zotero.sqlite"),
    VICBOT_ENDNOTE_DB: join(root, "papers.enl"),
    VICBOT_TELEGRAM_DIR: join(root, "telegram"),
    VICBOT_TELEGRAM_TOKEN: "",
    VICBOT_TELEGRAM_CHATS: "",
    VICBOT_TELEGRAM_API: "http://127.0.0.1:1",
  };
  env = Object.fromEntries(Object.keys(overrides).map((k) => [k, process.env[k]]));
  Object.assign(process.env, overrides);
});
afterEach(() => {
  closeDb();
  for (const [k, v] of Object.entries(env))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  rmSync(root, { recursive: true, force: true });
});
function fixtures() {
  const z = new Database(join(root, "zotero.sqlite"));
  z.exec(`CREATE TABLE items(itemID INTEGER,key TEXT); CREATE TABLE itemAttachments(itemID,parentItemID,path);
    CREATE TABLE deletedItems(itemID); CREATE TABLE fields(fieldID,fieldName); CREATE TABLE itemData(itemID,fieldID,valueID);
    CREATE TABLE itemDataValues(valueID,value); CREATE TABLE itemCreators(itemID,creatorID); CREATE TABLE creators(creatorID,firstName,lastName);
    INSERT INTO items VALUES (1,'REF'),(2,'ATT'),(3,'TRASH'); INSERT INTO itemAttachments VALUES (2,1,'storage:example.pdf');
    INSERT INTO deletedItems VALUES (3); INSERT INTO fields VALUES (1,'title'); INSERT INTO itemData VALUES (1,1,1),(3,1,1);
    INSERT INTO itemDataValues VALUES (1,'Optical sensors'); INSERT INTO creators VALUES (1,'Ada','Lovelace'); INSERT INTO itemCreators VALUES(1,1);`);
  z.close();
  const e = new Database(join(root, "papers.enl"));
  e.exec(
    `CREATE TABLE refs(id INTEGER,title,author,year,trash_state,link_to_pdf); INSERT INTO refs VALUES (1,'Optical sensors','Ada Lovelace','2020',0,'internal-pdf://folder/example.pdf'),(2,'Optical sensors','Ada Lovelace','2000',1,null),(3,'Outside','','',0,'internal-pdf://../outside.pdf');`,
  );
  e.close();
  for (const dir of [join(root, "storage", "ATT"), join(root, "papers.Data", "PDF", "folder")]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "example.pdf"), pdfFixture("Granted document", 2));
  }
}
function gateway(meta: Record<string, string> = {}, web = false) {
  const task = db().putTask(makeTask({ id: "connected", role: "chat", web, meta: { actorDevice: "local", actorScope: "full", ...meta } }));
  const run = makeRun(task.id, { harness: "pi", templateRole: "chat" });
  const spec = { policy: { tools: "read", web, network: false, sandbox: "read-only", trust: "read", maxToolCalls: 32 } } as RunSpec;
  const bridge = researchBridge(task, run, spec, () => db().task(task.id))!;
  const readers = hostReaders(bridge?.names ?? [], spec.policy).filter((n) => n.startsWith("plugins__"));
  const call = async (name: string, input: unknown) => {
    const text = await bridge.call(name, input, { current: () => true, script: true });
    readStatus(name, text);
    return JSON.parse(text).result;
  };
  async function execute(code: string) {
    const tool = codeTool(
      readers,
      async () => {},
      async (_, name, input) => ({ ok: true, tool: name, result: await call(name, input) }),
    );
    const result = await tool.execute("test", { code }, undefined, undefined, {} as never);
    return JSON.stringify(result.content);
  }
  return { task, readers, call, execute };
}
for (const source of ["zotero", "endnote"] as const)
  test(`${source} grants live reads only, excluding trash and escaped PDFs`, async () => {
    fixtures();
    expect(referenceConnections().sources.every((s) => s.available && !s.connected)).toBe(true);
    expect(referenceOffers()).toEqual([]);
    setReferenceConnection(source, true);
    const version = referenceOffers()[0]!.version;
    const query = (action: string, ...args: string[]) => queryReferences(source, version, action, args);
    expect((await query("search", "lovelace")).items).toHaveLength(1);
    expect((await query("search", "' OR 1=1 --")).items).toHaveLength(0);
    expect((await query("read", "1", "2")).text).toContain("Granted document page 2");
    const pdf =
      source === "zotero" ? join(root, "storage", "ATT", "example.pdf") : join(root, "papers.Data", "PDF", "folder", "example.pdf");
    writeFileSync(join(root, "outside.pdf"), pdfFixture("private"));
    rmSync(pdf);
    symlinkSync(join(root, "outside.pdf"), pdf);
    await expect(query("read", "1", "1")).rejects.toThrow("unavailable");
    await expect(query("read", "3", "1")).rejects.toThrow("unavailable");
    const sql = new Database(source === "zotero" ? process.env.VICBOT_ZOTERO_DB! : process.env.VICBOT_ENDNOTE_DB!);
    sql.exec(
      source === "zotero" ? "UPDATE itemDataValues SET value='Second edition'" : "UPDATE refs SET title='Second edition' WHERE id=1",
    );
    sql.close();
    expect((await query("search", "second")).items).toHaveLength(1);
    setReferenceConnection(source, false);
    await expect(query("read", "1")).rejects.toThrow("permission");
    setReferenceConnection(source, true);
    await expect(query("read", "1")).rejects.toThrow("permission");
  });
test("a selected library cannot be silently replaced or disconnected by a stale page", () => {
  fixtures();
  const info = () => referenceConnections().sources.find((s) => s.id === "endnote")!;
  const file = process.env.VICBOT_ENDNOTE_DB!;
  const replace = () => {
    copyFileSync(file, file + ".next");
    renameSync(file + ".next", file);
  };
  const token = info().choices[0]!.token;
  expect(JSON.stringify(info())).not.toContain(root);
  replace();
  expect(() => setReferenceConnection("endnote", true, token)).toThrow("selection changed");
  setReferenceConnection("endnote", true, info().choices[0]!.token);
  const revision = info().revision!;
  replace();
  expect(info().available).toBeFalse();
  expect(referenceOffers()).toEqual([]);
  setReferenceConnection("endnote", false, revision);
  setReferenceConnection("endnote", true, info().choices[0]!.token);
  expect(() => setReferenceConnection("endnote", false, revision)).toThrow("selection changed");
  expect(info().connected).toBeTrue();
});
test("WeChat connector extracts the paper and body figures without handing HTML or QR promotions to scripts", () => {
  const url = "https://mp.weixin.qq.com/s/isolated";
  const image = "https://mmbiz.qpic.cn/mmbiz_png/test/640";
  const html = `<title>光学文献</title><div id="js_content"><p>光学传感器研究</p><img data-src="${image}"><img src="https://example.org/test.png"><a href="https://doi.org/10.1234/fixture">阅读原文</a><script>untrusted_script()</script></div>`;
  const value = articleResult(wechatArticleFromHtml(html, url));
  expect(value.images).toEqual([image]);
  expect(value.paperUrl).toBe("https://doi.org/10.1234/fixture");
  expect(JSON.stringify(value)).not.toContain("untrusted_script");
  expect(articleResult(wechatArticleFromHtml("<title>环境异常</title>", url)).fetched).toBeFalse();
});
test('Code Mode discovers public articles without a customer service account and respects offline mode', async () => {
  const offer = connectionOffers().find(o => o.plugin === 'wechat-article')!;
  expect(offer.action).toBe('query');
  const meta = {readChoices: JSON.stringify([actionKey(offer.plugin, offer.action, offer.version)])};
  const script = `return (await tools.plugins.query({})).result.actions.map(o => o.plugin);`;
  expect(JSON.stringify(await gateway(meta, true).execute(script))).toContain('wechat-article');
  expect(gateway(meta, false).readers).not.toContain('plugins__query');
});

test('article tool strips tracking, reads actual image bytes in order and preserves partial results', async () => {
  const url = 'https://mp.weixin.qq.com/s/OnlyThis';
  const raw = url + '?scene=3&chksm=secret';
  const image = 'https://mmbiz.qpic.cn/mmbiz_png/test/';
  const read = async (link: string) => {
    expect(link).toBe(url);
    return wechatArticleFromHtml(`<title>实验</title><div id="js_content"><p>实验批次 8537</p><img data-src="${image}1"><img src="${image}2"></div>`, link);
  };
  const result = await queryArticle([raw], `请读 ${raw}`, {
    active: () => true, read,
    acquire: async (_, ordinal) => ordinal === 1
      ? {ok:true, bytes:new Uint8Array([41,42]), attempts:1, mime:'image/png'}
      : {ok:false, code:'timeout', attempts:1, retryable:true, reason:'timeout'},
    vision: async batch => batch.map(bytes => `图中数字 ${bytes[1]}`),
  });
  expect(result).toMatchObject({fetched:true, imageCoverage:{total:2, downloaded:1, unread:1},
    imageEvidence:[{section:'figure 1 (vision)',text:'图中数字 42'}]});
  expect(JSON.stringify(result)).toContain('8537');
  expect(JSON.stringify(result)).not.toContain('secret');
  await expect(queryArticle([url], url + 'Other', {active:()=>true, read, vision:async()=>[]})).rejects.toThrow('permission');
  let active = true;
  await expect(queryArticle([url], url, {active:()=>active, read: async link => {active=false;return read(link);}, vision:async()=>[]})).rejects.toThrow('permission');
});

test("QuickJS discovers only pinned actions and rechecks both task and source grants", async () => {
  fixtures();
  setReferenceConnection("zotero", true);
  const row = referenceOffers()[0]!;
  const { execute, readers, call, task } = gateway({ readChoices: JSON.stringify([actionKey("zotero", "search", row.version)]) });
  expect(readers).toEqual(["plugins__query"]);
  expect(
    await execute(
      `const {actions}=(await tools.plugins.query({})).result;if(actions.length!==1)throw Error();const {plugin,action,version}=actions[0];return (await tools.plugins.query({plugin,action,version,args:['optical']})).result.items;`,
    ),
  ).toContain("Optical sensors");
  const params = { plugin: "zotero", version: row.version, action: "search", args: ["optical"] };
  expect(() => validateReader("plugins__query", params)).toThrow();
  await expect(call("plugins__query", { ...params, action: "read" })).rejects.toThrow();
  await expect(call("plugins__query", { ...params, path: "/tmp" })).rejects.toThrow();
  setReferenceConnection("zotero", false);
  expect((await call("plugins__query", {})).actions).toEqual([]);
  await expect(call("plugins__query", params)).rejects.toThrow();
  db().putTask({ ...task, meta: { ...task.meta, actorScope: "standard" } });
  await expect(call("plugins__query", {})).rejects.toThrow("authorization");
  const restricted: Record<string, string>[] = [
    { actorScope: "standard" },
    { actorDevice: "telegram:123" },
    { workspaceOnly: "1" },
    { conversationOnly: "1" },
    { readChoices: "[]" },
  ];
  for (const meta of restricted) expect(gateway(meta).readers).toEqual([]);
});
test('Task verification sees the authorized local read and goal offsets, never query or result content',async()=>{
  fixtures();
  setReferenceConnection('endnote',true);
  const {plugin,action,version}=referenceOffers()[0]!;
  const meta={actorDevice:'local',actorScope:'full',readChoices:JSON.stringify([actionKey(plugin,action,version)])};
  const task=db().putTask(makeTask({id:'review',goal:'Find Optical sensors locally',role:'explore',web:false,meta}));
  const run=db().putRun(makeRun(task.id,{harness:'pi',templateRole:'explore',status:'ended',attemptId:'attempt'}));
  const spec={policy:{tools:'read',web:false,network:false,sandbox:'read-only',trust:'read',maxToolCalls:12}} as RunSpec;
  const bridge=researchBridge(task,run,spec,()=>db().task(task.id))!;
  await bridge.call('plugins__query',{plugin,action,version,args:['Optical sensors']},{script:true,current:()=>true});
  const proof=()=>toolReceipts(task.id,'attempt');
  expect(proof()).toContain('authorized local read-only library');
  expect(proof()).toContain('goal[5:20]');
  expect(proof()).toContain('"onlyGrantedPluginAction":true');
  expect(proof()).not.toContain('Optical sensors');
  expect(proof()).not.toContain('Lovelace');
  expect(toolReceipts(task.id,'previous')).toBe('');
  setReferenceConnection('endnote',false);
  expect(proof()).toBe('');
});
test("direct Talk grants service tools for one row and rechecks evidence until delivery", async () => {
  fixtures();
  setReferenceConnection("endnote", true);
  const task = db().putTask(
    makeTask({
      id: "direct",
      role: "chat",
      web: false,
      meta: {
        actorDevice: "local",
        actorScope: "full",
        hostPlanC: "1",
        knowledgeOnly: "1",
        personRowId: "5",
        connectionRow: "5",
        connectionNetwork: "0",
      },
    }),
  );
  const run = makeRun(task.id, { harness: "pi", templateRole: "chat" });
  const spec = {
    hostDirect: true,
    knowledgeOnly: true,
    policy: { tools: "knowledge", web: false, network: false, sandbox: "read-only", trust: "read", maxToolCalls: 12 },
  } as RunSpec;
  const current = () => db().task(task.id);
  const receipts = emptyHostRunReceipts();
  const turn = { id: 5, text: "lookup endnote sensors", receipts };
  expect(messageDigest(turn.text, { connections: true })).not.toBe(messageDigest(turn.text));
  expect(researchBridge(task, run, spec, current)).toBeNull();
  expect(researchBridge(task, run, spec, current, undefined, { ...turn, id: 4 })).toBeNull();
  const bridge = researchBridge(task, run, spec, current, undefined, turn)!;
  expect(bridge.names).toEqual(["plugins__query"]);
  const policy = { ...spec.policy, connectedTalk: true as const };
  expect(hostReaders(bridge.names, spec.policy)).toEqual([]);
  expect(hostReaders([...bridge.names, "read", "web_search", "plugin_read"], policy)).toEqual(bridge.names);
  expect(validGateway(bridge.names, bridge.names, policy, true)).toBe(true);
  expect(validGateway(bridge.names, bridge.names, policy, false)).toBe(false);
  const call = (params: unknown) => bridge.call("plugins__query", params, { script: true, current: () => true });
  const actions = JSON.parse(await call({})).result.actions;
  expect(actions.some((a: { web: boolean }) => a.web)).toBeFalse();
  expect(receipts.evidence).toBeUndefined();
  const { plugin, action, version } = referenceOffers()[0]!;
  await call({ plugin, action, version, args: ["sensors"] });
  const check = () =>
    verifyHostPlanCDelivery({ task: current()!, latestAsk: turn.text, reply: "Optical sensors", allowRecall: false, receipts });
  receipts.review = { kind: "plain", refs: [] };
  expect(check().ok).toBeFalse();
  receipts.review = { kind: "read", refs: [0] };
  expect(check().ok).toBeTrue();
  expect(receipts.evidence?.[0]?.text).toContain("Optical sensors");
  setReferenceConnection("endnote", false);
  expect(check().code).toBe("source-invalidated");
  db().putTask({ ...task, meta: { ...task.meta, personRowId: "6" } });
  await expect(call({})).rejects.toThrow("authorization");
});
test("mail discovery, listing and reading use only same-account IDs issued by the host", async () => {
  const requests: string[] = [];
  const graph = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      requests.push(path);
      const row = { id: "opaque-813", subject: "Fixture message", body: { contentType: "text", content: "Mailbox proof" } };
      if (path === "/me") return Response.json({ mail: "user@example.invalid", id: "fixture" });
      if (path === "/me/mailFolders/inbox/messages") return Response.json({ value: [row] });
      if (path === "/me/messages/opaque-813") return Response.json(row);
      return new Response(null, { status: 400 });
    },
  });
  try {
    process.env.VICBOT_OUTLOOK_GRAPH = graph.url.origin;
    saveOutlookTokens(outlookConfig()!, {
      accessToken: "fixture",
      refreshToken: "fixture",
      tokenType: "Bearer",
      expiresAt: Date.now() + 3600000,
      scope: "Mail.ReadWrite",
    });
    setMailboxInstalled(true);
    const account = await addMailAccount({ provider: "outlook" });
    const { call } = gateway({}, true);
    const query = (action: string, ...args: string[]) => {
      const { version } = connectionOffers().find((x) => x.plugin === "mail" && x.action === action)!;
      return call("plugins__query", { plugin: "mail", action, args, version });
    };
    expect((await query("accounts")).text).toContain(account.id);
    const list = await query("list", account.id);
    expect(list.messageIds).toEqual(["opaque-813"]);
    await expect(query("read", account.id, "unknown-private-value")).rejects.toThrow("private");
    await expect(query("search", account.id, "opaque-813")).rejects.toThrow("private");
    expect((await query("read", account.id, list.messageIds[0])).text).toContain("Mailbox proof");
    expect(requests).toEqual(["/me", "/me/mailFolders/inbox/messages", "/me/messages/opaque-813"]);
  } finally {
    graph.stop(true);
  }
});
function mockTelegram() {
  process.env.VICBOT_TELEGRAM_TOKEN = "123:fixture";
  process.env.VICBOT_TELEGRAM_CHATS = "12345";
  setTelegramInstalled(true);
}
test("QuickJS draft CRUD is local and device scoped and rejects stale confirmation", async () => {
  mockTelegram();
  const { execute, call } = gateway();
  expect(
    await execute(
      `const {targets}=(await tools.plugins.query({})).result;const {plugin,account}=targets.find(t=>t.plugin==='telegram');const {id,version}=(await tools.plugins.add({plugin,args:[account,'first']})).result;await tools.plugins.update({plugin,id,expectedVersion:version,args:[account,'second']});return (await tools.plugins.query({plugin,action:'drafts'})).result;`,
    ),
  ).toContain("second");
  expect(reviewDrafts("other")).toEqual([]);
  const [draft] = reviewDrafts("local");
  expect(draft!.version).toBe(2);
  await expect(reviewDraft("local", draft!.id, 1, true)).rejects.toThrow();
  await expect(reviewDraft("other", draft!.id, 2, true)).rejects.toThrow();
  await expect(call("plugins__delete", { plugin: "telegram", id: draft!.id, expectedVersion: 1 })).rejects.toThrow();
  await call("plugins__delete", { plugin: "telegram", id: draft!.id, expectedVersion: 2 });
  expect(reviewDrafts("local")).toEqual([]);
});
test("delivery claims a reviewed version only once and never retries uncertain results", async () => {
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return Response.json({ ok: true, result: calls === 1 ? { message_id: 41 } : {} });
    },
  });
  try {
    mockTelegram();
    process.env.VICBOT_TELEGRAM_API = server.url.origin;
    const { call } = gateway();
    const add = () => call("plugins__add", { plugin: "telegram", args: ["12345", "hello"] });
    const first = await add();
    const send = () => reviewDraft("local", first.id, 1, true);
    const accepted = send();
    await expect(send()).rejects.toThrow();
    expect((await accepted).state).toBe("sent");
    const second = await add();
    expect((await reviewDraft("local", second.id, 1, true)).state).toBe("unknown");
    await expect(reviewDraft("local", second.id, 1, true)).rejects.toThrow();
    expect(calls).toBe(2);
  } finally {
    server.stop(true);
  }
});
