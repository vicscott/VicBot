import { beforeEach, afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPairCode, redeemPairCode } from "../src/auth";
import { routes } from "../src/server";
import { db, Store, useStore, closeDb } from "../src/store";
import { hostSay } from "../src/engine/host";
import { conversation } from "../src/conversations";
import { conversationCandidates } from "../src/semantics/intake";
import { handleIncomingMessage } from "../src/message-intake";
import { setSemanticServiceForTest, SemanticService, type SemanticRequest } from "../src/semantics";

let dir: string, token: string, device: string;
const open = () => useStore(new Store(join(dir, "test.sqlite")));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vicbot-ordinal-"));
  open();
  const paired = redeemPairCode(createPairCode("standard").code, "phone");
  token = paired.token;
  device = paired.device.id;
});
afterEach(() => {
  setSemanticServiceForTest(null);
  closeDb();
  rmSync(dir, { recursive: true, force: true });
});
const handler = (routes()["/v1/events"] as { POST: (req: Request, s: never) => Promise<Response> }).POST;
async function post(body: Record<string, unknown>, auth = token, status = 200) {
  const r = await handler(
    new Request("http://127.0.0.1:7420/v1/events", {
      method: "POST",
      headers: { host: "127.0.0.1:7420", authorization: `Bearer ${auth}`, "content-type": "application/json" },
      body: JSON.stringify({ id: crypto.randomUUID(), ...body }),
    }),
    { requestIP: () => ({ address: "203.0.113.5" }) } as never,
  );
  const data = (await r.json()) as {
    conversation: { id: string };
    taskId: string;
    row: { id: number; taskId: string; conversationId: string };
    duplicate: boolean;
  };
  expect(r.status, JSON.stringify(data)).toBe(status);
  return data;
}
async function talk() {
  return (await post({ type: "talk.create" })).conversation.id;
}
const share = (conversationId: string, name: string, id = crypto.randomUUID(), auth = token) =>
  post({ type: "say", conversationId, id, share: true, read: true, text: `https://mp.weixin.qq.com/s/${name}` }, auth);
const promote = (id: string) =>
  post({ type: "talk.convert", conversationId: id, expectedRevision: conversation(id).revision, goal: "比较三篇" });
function choose(targetId: string | null, onDecision?: () => void) {
  const calls: SemanticRequest[] = [];
  setSemanticServiceForTest(
    new SemanticService({
      cacheTtlMs: 0,
      provider: {
        id: "ordinal",
        async run({ request }) {
          calls.push(request);
          onDecision?.();
          return {
            output: {
              language: "zh",
              intents: [{ kind: "question", confidence: 1 }],
              entities: [],
              references: targetId ? [{ text: "第二篇", targetId }] : [],
              relation: "followup",
              informationNeed: "文章内容",
              freshness: "none",
              conditions: [],
              needsClarification: false,
              clarification: null,
              capabilityIds: [],
              execution: { route: "explore", effort: "quick", shape: "single", web: false, research: false, chat: false },
            },
          };
        },
      },
    }),
  );
  return () => calls[0]!.candidates!.filter((c) => c.kind === "conversation");
}
const ask = (conversationId: string, id = crypto.randomUUID()) => ({ type: "say", conversationId, id, text: "第二篇讲了什么" });
test('typed reading URLs keep device ownership on replay without granting another device access', async () => {
  choose(null);
  const conversationId = await talk();
  const event = { type: 'say', id: crypto.randomUUID(), conversationId, text: '请阅读 https://mp.weixin.qq.com/s/typedReading' };
  const first = await post(event);
  const task = db().task(first.row.taskId)!;
  expect(task.meta).toMatchObject({ articleReading: '1', readingOwner: device, readingChannel: 'app', readingConversationId: device });
  expect((await post(event)).row.id).toBe(first.row.id);
  const second = redeemPairCode(createPairCode('standard').code, 'another');
  await post({ ...event, id: crypto.randomUUID() }, second.token, 403);
});

test('an ordinary second typed reading gets its own execution, is replayable and stays scoped after restart', async () => {
  choose(null);
  const conversationId = await talk();
  const say = (name: string) => ({ type: 'say', id: crypto.randomUUID(), conversationId, text: `请阅读 https://mp.weixin.qq.com/s/${name}` });
  const first = await post(say('entry'));
  const event = say('another');
  const next = await post(event);
  expect(next.row.conversationId).toBe(conversationId);
  expect(next.row.taskId).not.toBe(first.row.taskId);
  expect(db().task(next.row.taskId)?.meta).toMatchObject({ articleLookup: '0', readingOwner: device, readingPhase: 'preview' });
  expect(conversation(conversationId).executionId).toBe(first.row.taskId);
  closeDb();
  open();
  expect((await post(event)).row.id).toBe(next.row.id);
  expect(db().conversationRows(conversationId, 0).filter(r => r.author === 'person')).toHaveLength(2);
  const other = redeemPairCode(createPairCode('standard').code, 'other');
  await post(say('third'), other.token, 403);
});

for (const convert of [false, true])
  test(`app conversationId resolves the second share ${convert ? "after promotion" : "inside standalone Talk"}`, async () => {
    const id = await talk();
    const first = await share(id, "alpha");
    const delivery = crypto.randomUUID();
    const second = await share(id, "beta", delivery);
    const third = await share(id, "gamma");
    const ids = [first.taskId, second.taskId, third.taskId];
    expect(new Set(ids).size).toBe(3);
    expect((await share(id, "beta", delivery)).duplicate).toBe(true);
    hostSay("third complete", third.taskId, "status");
    if (convert) await promote(id);
    hostSay("second late", second.taskId, "status");
    hostSay("first late", first.taskId, "status");
    const anchor = conversation(id).executionId!;
    if (convert) expect(ids).not.toContain(anchor);
    else expect(anchor).toBe(first.taskId);
    const direct = conversationCandidates(db().task(anchor)!, anchor, { device, scope: "standard" });
    expect(direct.find((c) => c.id === second.taskId)?.title).toContain("forward order 2 of 3");
    const offered = choose(second.taskId);
    const req = ask(id);
    const result = await post(req);
    expect(result.row).toMatchObject({ taskId: second.taskId, conversationId: id });
    ids.forEach((key, i) => expect(offered().find((c) => c.id === key)?.title).toContain(`forward order ${i + 1} of 3`));
    expect(ids.map((key) => db().notes(key).length)).toEqual([0, 1, 0]);
    expect(db().notes(anchor)).toHaveLength(0);
    expect(conversation(id).executionId).toBe(anchor);
    closeDb();
    open();
    await post(req);
    expect(db().notes(second.taskId)).toHaveLength(1);
    const again = await share(id, "beta");
    expect(again.taskId).toBe(second.taskId);
    const after = choose(second.taskId);
    expect((await post(ask(id))).row.taskId).toBe(second.taskId);
    expect(after().find((c) => c.id === second.taskId)?.title).toContain("forward order 2,4 of 4");
    expect(db().notes(second.taskId)).toHaveLength(2);
    choose(null);
    expect((await post(ask(id))).row.taskId).toBe(anchor);
    choose(second.taskId);
    expect((await post({ type: "say", taskId: first.taskId, text: "第二篇讲了什么" })).row.taskId).toBe(first.taskId);
  });
test("interleaved Talks, devices and channels never supply one another’s ordinals", async () => {
  const x = await talk(),
    y = await talk();
  const [a, b] = await Promise.all([share(x, "same"), share(y, "same")]);
  expect(a.taskId).not.toBe(b.taskId);
  const [c, d] = await Promise.all([share(x, "left"), share(y, "right")]);
  const other = redeemPairCode(createPairCode("standard").code, "desktop");
  const foreign = await share(x, "left", crypto.randomUUID(), other.token);
  expect(foreign.taskId).not.toBe(c.taskId);
  const channel = await handleIncomingMessage(
    {
      channel: "wecom-kf",
      conversationId: "account:sender",
      messageId: "channel",
      sender: "sender",
      source: "text",
      text: "https://mp.weixin.qq.com/s/left",
    },
    { actor: { device, scope: "standard" }, read: true, pinnedConversationId: x },
  );
  expect(channel.taskId).toBeTruthy();
  expect(channel.taskId).not.toBe(c.taskId);
  for (const [id, first, second] of [
    [x, a.taskId, c.taskId],
    [y, b.taskId, d.taskId],
  ] as const) {
    const offered = choose(second);
    expect((await post(ask(id))).row.taskId).toBe(second);
    const readings = offered().filter((t) => t.title?.includes("forward order"));
    expect(readings.map((t) => t.id)).toEqual([first, second]);
    expect(readings[1]!.title).toContain("forward order 2 of 2");
    expect(offered().some((t) => [foreign.taskId, channel.taskId!, id === x ? d.taskId : c.taskId].includes(t.id))).toBe(false);
  }
  for (const forbidden of [d.taskId, foreign.taskId, channel.taskId!]) {
    choose(forbidden);
    await post(ask(x), token, 503);
  }
  expect(db().notes(a.taskId)).toHaveLength(0);
  expect(db().notes(d.taskId)).toHaveLength(1);
  expect(db().notes(foreign.taskId)).toHaveLength(0);
  expect(db().notes(channel.taskId!)).toHaveLength(0);
});
test("a longer Talk keeps absolute positions beyond the legacy ten-share window", async () => {
  const id = await talk();
  const ids: string[] = [];
  for (let i = 0; i < 13; i++) ids.push((await share(id, `article-${i}`)).taskId);
  const offered = choose(ids[12]!);
  const result = await post({ ...ask(id), text: "最后一篇的结论是什么" });
  expect(result.row.taskId).toBe(ids[12]!);
  expect(offered().find((c) => c.id === ids[12])?.title).toContain("forward order 13 of 13");
  expect(offered().find((c) => c.id === ids[0])?.title).toContain("forward order 1 of 13");
});

test("a target withdrawn during understanding cannot fall back to the default", async () => {
  const id = await talk(),
    a = await share(id, "one"),
    b = await share(id, "two");
  choose(b.taskId, () => {
    db().patchTask(b.taskId, { status: "cancelled" });
  });
  await post(ask(id), token, 400);
  expect(db().notes(a.taskId)).toHaveLength(0);
  expect(db().notes(b.taskId)).toHaveLength(0);
});
