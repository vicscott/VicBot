import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentPolicyView, resolveContentReading, setContentPolicy } from "../src/content-policy";
import { sha256 } from "../src/auth";
import { routes } from "../src/server";
import { db, Store, useStore } from "../src/store";
import { setXhsPlugin, xhsPluginView } from "../src/social/xhs-plugin";
import { writeXhsPluginPrefs } from "../src/social/xhs-settings";

const dirs: string[] = [];
const original = {
  policy: process.env.VICBOT_CONTENT_POLICY,
  xhsDir: process.env.VICBOT_XHS_DIR,
  xhsRead: process.env.VICBOT_XHS_READ_SHARES,
  wecomRead: process.env.VICBOT_WECOM_READ_ARTICLES,
};

beforeEach(() => {
  useStore(new Store(":memory:"));
  const dir = mkdtempSync(join(tmpdir(), "vicbot-content-policy-"));
  dirs.push(dir);
  process.env.VICBOT_CONTENT_POLICY = join(dir, "content-policy.json");
  process.env.VICBOT_XHS_DIR = join(dir, "xiaohongshu");
  delete process.env.VICBOT_XHS_READ_SHARES;
  delete process.env.VICBOT_WECOM_READ_ARTICLES;
});

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of [
    ["VICBOT_CONTENT_POLICY", original.policy],
    ["VICBOT_XHS_DIR", original.xhsDir],
    ["VICBOT_XHS_READ_SHARES", original.xhsRead],
    ["VICBOT_WECOM_READ_ARTICLES", original.wecomRead],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

type Handler = (req: Request & { params: Record<string, string> }, server: never) => Promise<Response>;
const handlers = () => (routes() as unknown as Record<string, { GET: Handler; PUT: Handler }>)["/v1/content/policy"]!;

function token(scope: "full" | "standard" | "notify", suffix = scope): string {
  const raw = `vb_content_${suffix}_token`;
  db().addDevice({ id: `d_${suffix}`, name: suffix, scope, createdAt: 1, lastSeen: 1, revoked: false }, sha256(raw));
  return raw;
}

function request(method: "GET" | "PUT", raw?: string, body?: unknown): Request & { params: Record<string, string> } {
  return Object.assign(
    new Request("http://127.0.0.1:7420/v1/content/policy", {
      method,
      headers: {
        host: "127.0.0.1:7420",
        ...(raw ? { authorization: `Bearer ${raw}` } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    { params: {} },
  );
}

const remote = { requestIP: () => ({ address: "203.0.113.9" }) } as never;
const reader = (view: ReturnType<typeof contentPolicyView>, id: string) => view.readers.find((entry) => entry.id === id)!;

test("the default inherits each channel's existing setting and is manual when there is none", () => {
  const view = contentPolicyView();
  expect(view.mode).toBe("inherit");
  expect(reader(view, "xiaohongshu")).toMatchObject({ override: "inherit", legacy: false, effective: "manual", source: "default" });
  expect(reader(view, "wechat-article")).toMatchObject({ override: "inherit", effective: "manual", source: "default" });
  expect(resolveContentReading("pdf")).toMatchObject({ reader: "web", effective: "manual", allowed: true, auto: false });
});

test("an existing Xiaohongshu auto-read choice remains an explicit override and is attributed", () => {
  writeXhsPluginPrefs({ autoRead: true });
  expect(resolveContentReading("xiaohongshu")).toMatchObject({
    override: "auto", legacy: true, effective: "auto", source: "plugin-setting", auto: true, allowed: true,
  });
  expect(reader(contentPolicyView(), "xiaohongshu")).toMatchObject({ override: "auto", legacy: true, effective: "auto", source: "plugin-setting" });

  writeXhsPluginPrefs({ autoRead: false });
  expect(resolveContentReading("xiaohongshu")).toMatchObject({
    override: "manual", legacy: true, effective: "manual", source: "plugin-setting", allowed: true,
  });
});

test("the default policy applies to readers that inherit, and a plugin override wins", () => {
  setContentPolicy({ mode: "auto" });
  expect(resolveContentReading("xiaohongshu")).toMatchObject({ effective: "auto", source: "policy", auto: true });
  expect(resolveContentReading("wechat-article")).toMatchObject({ effective: "auto", source: "policy", auto: true });

  setContentPolicy({ readers: { xiaohongshu: "manual", x: "disabled" } });
  expect(resolveContentReading("xiaohongshu")).toMatchObject({ override: "manual", effective: "manual", source: "plugin-override", auto: false, allowed: true });
  expect(resolveContentReading("x")).toMatchObject({ effective: "disabled", source: "plugin-override", allowed: false });
  expect(resolveContentReading("wechat-article")).toMatchObject({ effective: "auto", source: "policy" });
});

test("an old explicit plugin setting outranks the new default until the override is set to inherit", () => {
  writeXhsPluginPrefs({ autoRead: true });
  setContentPolicy({ mode: "manual" });
  expect(resolveContentReading("xiaohongshu")).toMatchObject({ override: "auto", legacy: true, effective: "auto", source: "plugin-setting" });

  setContentPolicy({ readers: { xiaohongshu: "inherit" } });
  expect(resolveContentReading("xiaohongshu")).toMatchObject({ override: "inherit", legacy: false, effective: "manual", source: "policy" });
});

test("the channel setting is kept while the default is inherit, and a channel can say it supplies the value", () => {
  expect(resolveContentReading("wechat-article", { channel: { auto: true, source: "channel" } })).toMatchObject({
    effective: "auto", source: "channel", auto: true,
  });
  expect(resolveContentReading("wechat-article", { channel: { auto: false, source: "channel" } })).toMatchObject({
    effective: "manual", source: "channel", auto: false, allowed: true,
  });
  process.env.VICBOT_XHS_READ_SHARES = "1";
  expect(resolveContentReading("xiaohongshu")).toMatchObject({ effective: "auto", source: "environment", auto: true });
});

test("the xhs plugin view keeps its old fields and reports the effective policy and source", () => {
  setXhsPlugin({ autoRead: true });
  expect(xhsPluginView()).toMatchObject({
    installed: true,
    autoRead: true,
    policy: { override: "auto", legacy: false, effective: "auto", source: "plugin-override" },
  });
  expect(reader(contentPolicyView(), "xiaohongshu")).toMatchObject({ override: "auto", effective: "auto", source: "plugin-override" });

  setXhsPlugin({ autoRead: false });
  expect(xhsPluginView()).toMatchObject({ autoRead: false, policy: { override: "manual", effective: "manual" } });
});

test("the policy API reads at paired scope, writes at full scope, and refuses unknown modes or readers", async () => {
  const standard = token("standard");
  const full = token("full", "full");
  const api = handlers();

  const read = await api.GET(request("GET", standard), remote);
  expect(read.status).toBe(200);
  expect(await read.json()).toMatchObject({ mode: "inherit" });

  const denied = await api.PUT(request("PUT", standard, { mode: "auto" }), remote);
  expect(denied.status).toBe(403);

  setContentPolicy({ readers: { x: "auto" } });
  const saved = await api.PUT(request("PUT", full, { mode: "manual", readers: { xiaohongshu: "disabled" } }), remote);
  expect(saved.status).toBe(200);
  const view = await saved.json() as ReturnType<typeof contentPolicyView>;
  expect(view.mode).toBe("manual");
  expect(reader(view, "xiaohongshu")).toMatchObject({ override: "disabled", effective: "disabled" });
  expect(reader(view, "x")).toMatchObject({ override: "auto", effective: "auto" });
  expect(db().db.query("SELECT action, device FROM ledger WHERE action = ?").all("content.policy")).toContainEqual({ action: "content.policy", device: "d_full" });

  expect((await api.PUT(request("PUT", full, { mode: "sometimes" }), remote)).status).toBe(400);
  expect((await api.PUT(request("PUT", full, { readers: { snapchat: "auto" } }), remote)).status).toBe(400);
});

test("the injected-reader compatibility branch also obeys manual and disabled", async () => {
  const { handleIncomingMessage } = await import("../src/message-intake");
  const note = "https://www.xiaohongshu.com/explore/6578abcdef0123456789abcd?xsec_token=SECRET-TOKEN";
  let calls = 0;
  const reader = async (url: string) => {
    calls += 1;
    return { status: "ok" as const, url, noteId: "6578abcdef0123456789abcd", title: "Note", body: "正文：先登记样本标签，再复核批次效应。" };
  };
  setContentPolicy({ readers: { xiaohongshu: "disabled" } });
  const blocked = await handleIncomingMessage(
    { channel: "telegram", conversationId: "1", messageId: "m1", text: note },
    { actor: { device: "test", scope: "standard" }, read: { xhs: true }, reader, record: false, language: "en" },
  );
  expect(blocked.handled).toBe(true);
  expect(blocked.reply).toContain("Content reading is disabled");
  expect(blocked.reply).not.toContain("/read");
  expect(calls).toBe(0);

  setContentPolicy({ readers: { xiaohongshu: "manual" } });
  const manual = await handleIncomingMessage(
    { channel: "telegram", conversationId: "1", messageId: "m2", text: note },
    { actor: { device: "test", scope: "standard" }, read: { xhs: true }, reader, record: false, language: "en" },
  );
  expect(manual.handled).toBe(true);
  expect(manual.reply).not.toContain("Content reading is disabled");
  expect(calls).toBe(0);

  setContentPolicy({ readers: { xiaohongshu: "auto" } });
  const auto = await handleIncomingMessage(
    { channel: "telegram", conversationId: "1", messageId: "m3", text: note },
    { actor: { device: "test", scope: "standard" }, read: { xhs: false }, reader, record: false, language: "en" },
  );
  expect(auto.handled).toBe(true);
  expect(calls).toBe(1);
  expect(JSON.stringify({ reply: auto.reply, reading: auto.reading })).not.toContain("SECRET-TOKEN");
});

test("the settings page and market card show the effective value and its source", () => {
  const ui = (file: string) => readFileSync(join(import.meta.dir, "..", "ui", file), "utf8");
  const panel = ui("features/settings/reading.ts");
  expect(panel).toContain('"/v1/content/policy"');
  expect(panel).toContain("MODE[reader.effective]");
  expect(panel).toContain("SOURCE[reader.source]");
  expect(panel).toContain("plugin-setting");
  expect(panel).toContain("mountPolicy(top, full)");
  expect(ui("features/plugins/catalogue.ts")).toContain("value.policy?.source");
});
