import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle } from "../src/context/bundle";
import { createTask } from "../src/engine/create";
import {
  formatPluginResolution,
  pluginCapabilities,
  pluginCapabilitiesBlock,
  probePluginContext,
  resolvePluginCapabilities,
  runPluginAction,
  type PluginRunContext,
} from "../src/plugin-capabilities";
import { connectorDir, secretBox } from "../src/connector-store";
import { db, Store, useStore } from "../src/store";
import { pick, seedTemplates } from "../src/templates";
import { setTelegramInstalled } from "../src/telegram-plugin";
import {
  addTelegramSource,
  addTelegramUserDialog,
  listTelegramSources,
  parseTelegramPublicPage,
  persistTelegramPosts,
  telegramSourcesForBot,
  type FetchLike,
} from "../src/telegram-source";
import { setXInstalled } from "../src/x";
import { setSemanticServiceForTest } from "../src/semantics";
import { SemanticService } from "../src/semantics/service";
import { semanticTestService } from "./semantic-stub";

const NOW = Date.parse("2026-02-01T12:00:00Z");
const env = { ...process.env };
const realFetch = globalThis.fetch;

function channelPage(handle = "geminipro18", post = "4137", title = "Gemini Pro 公告", price = "1.34", extra = ""): string {
  return `<html><head><meta property="og:title" content="${title}"></head><body>
<div class="tgme_widget_message" data-post="${handle}/${post}">
  <div class="tgme_widget_message_text js-message_text">限时促销：Gemini Plus 12 Months ${price} USD<br>商品入口 <a href="https://t.me/geminiprosub_bot?start=item_386">下单</a></div>
  <time datetime="2025-11-05T08:00:00+00:00"></time>
</div>${extra}
</body></html>`;
}

function htmlFetch(html: string, expected = "https://t.me/s/geminipro18"): FetchLike {
  return async (input) => {
    if (input !== expected) throw new Error(`unexpected fetch ${input}`);
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
  };
}

function seedPublicSource(handle = "geminipro18", html = channelPage(handle)): string {
  const source = addTelegramSource(handle).source;
  persistTelegramPosts(source.id, parseTelegramPublicPage(html, handle), NOW);
  return source.id;
}

function ctx(over: Partial<PluginRunContext> = {}): PluginRunContext {
  return {
    scope: "standard",
    includePersonal: false,
    taskId: null,
    runId: null,
    device: null,
    taskRole: null,
    runRole: null,
    initiator: "person",
    ...over,
  };
}

function seedX(): void {
  const dir = process.env.VICBOT_X_DIR!;
  const seals = secretBox(dir);
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      version: 1,
      clientId: "test-client",
      clientSecret: null,
      accessToken: seals.seal("test-access"),
      refreshToken: seals.seal("test-refresh"),
      expiresAt: Date.now() + 60 * 60_000,
      user: { id: "u1", username: "alice", name: "Alice" },
    }),
  );
  setXInstalled(true);
}

beforeEach(() => {
  useStore(new Store(":memory:"));
  seedTemplates();
  const tgDir = mkdtempSync(join(tmpdir(), "vicbot-plugin-tg-"));
  const xDir = mkdtempSync(join(tmpdir(), "vicbot-plugin-x-"));
  process.env.VICBOT_TELEGRAM_DIR = tgDir;
  process.env.VICBOT_X_DIR = xDir;
  process.env.VICBOT_TELEGRAM_TOKEN = "123456:TEST_TOKEN";
  process.env.VICBOT_TELEGRAM_CHATS = "42";
  delete process.env.VICBOT_X_API;
  delete process.env.VICBOT_TASK_ID;
  delete process.env.VICBOT_RUN_ID;
  delete process.env.VICBOT_RUN_ROLE;
  setTelegramInstalled(true);
});

afterEach(() => {
  globalThis.fetch = realFetch;
  const dirs = [process.env.VICBOT_TELEGRAM_DIR, process.env.VICBOT_X_DIR].filter((dir): dir is string => !!dir && dir.includes("vicbot-plugin-"));
  process.env = { ...env };
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  setSemanticServiceForTest(semanticTestService());
});

describe("semantic plugin action selection", () => {
  test("a Japanese request with no keyword hit still reaches the registered read-only action", async () => {
    seedPublicSource();
    const task = createTask({ goal: "テレグラムで登録済みチャンネルを一覧にして", route: "explore", effort: "quick", meta: { actorScope: "full", actorDevice: "probe" } });
    const probe = await probePluginContext("テレグラムで登録済みチャンネルを一覧にして", ctx({ taskId: task.id, taskRole: "explore", runRole: "worker" }));
    expect(probe).not.toBeNull();
    expect(probe!.external).toBeTrue();
    expect(probe!.text).toContain("Gemini Plus 12 Months");
    expect(probe!.resolution.action).toBe("sources");
  });

  test("a semantic action that needs an X link asks for it instead of reading an arbitrary source", async () => {
    seedX();
    const provider = {
      id: "x-choice",
      async run(call: any) {
        if (call.request.operation === "resolve") return { output: { id: "x.read", alternatives: [], confidence: 0.9 }, model: "test" };
        throw new Error("unexpected operation");
      },
    };
    setSemanticServiceForTest(new SemanticService({ provider, cacheTtlMs: 0 }));
    const task = createTask({ goal: "read that X post", route: "explore", effort: "quick", meta: { actorScope: "full", actorDevice: "probe" } });
    const probe = await probePluginContext("read that X post", ctx({ taskId: task.id, taskRole: "explore", runRole: "worker" }));
    expect(probe?.external).toBeFalse();
    expect(probe?.text).toContain("X post link");
  });
});

describe("telegram source associations", () => {
  test("a seller bot linked from an announcement resolves to its public channel", () => {
    seedPublicSource();
    expect(telegramSourcesForBot("@GeminiProSub_Bot")).toHaveLength(1);
    expect(telegramSourcesForBot("https://t.me/geminiprosub_bot?start=item_386")[0]!.handle).toBe("geminipro18");
    const source = listTelegramSources()[0]!;
    expect(source.bots).toEqual([
      expect.objectContaining({ username: "geminiprosub_bot", postId: "4137", postUrl: "https://t.me/geminipro18/4137" }),
    ]);
    expect(source.posts[0]!.bots).toEqual(["geminiprosub_bot"]);
  });

  test("an ordinary product question resolves to one source and a real read returns names, prices, post times and URLs", async () => {
    seedPublicSource();
    const resolution = resolvePluginCapabilities("现在telegram频道里有哪些商品");
    expect(resolution.plugin?.id).toBe("telegram");
    expect(resolution.action).toBe("sources");
    expect(resolution.sources).toHaveLength(1);
    expect(resolution.question).toBeNull();

    const result = await runPluginAction("telegram", "sources", [], ctx());
    expect(result.text).toContain("Gemini Plus 12 Months");
    expect(result.text).toContain("USD 1.34");
    expect(result.text).toContain("2025-11-05T08:00:00.000Z");
    expect(result.text).toContain("https://t.me/geminipro18/4137");
    expect(result.text).toContain("announcement, not live inventory");
    expect(result.text).not.toContain("123456:TEST_TOKEN");

    const calls = db().ledgerRows().filter((row) => row.action === "plugin.call");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.detail).toMatchObject({ plugin: "telegram", action: "sources", sources: 1, ok: true });
    // The trace names the capability and the action, never the private request or the post text.
    expect(JSON.stringify(calls[0]!.detail)).not.toContain("Gemini");

    const found = await runPluginAction("telegram", "find", ["Gemini"], ctx());
    expect(found.text).toContain("Gemini Plus 12 Months");
  });

  test("a known shop bot after the channel was read continues the same source", () => {
    seedPublicSource();
    const resolution = resolvePluginCapabilities("@geminiprosub_bot 现在 Gemini Plus 12 Months 多少钱？");
    expect(resolution.plugin?.id).toBe("telegram");
    expect(resolution.sources.map((source) => source.locator)).toEqual(["@geminipro18"]);
    expect(resolution.question).toBeNull();
  });

  test("several sources for a named item ask one precise question instead of merging merchants", () => {
    seedPublicSource("geminipro18", channelPage("geminipro18", "4137", "Gemini Pro 公告", "1.34"));
    seedPublicSource("geminipro19", channelPage("geminipro19", "22", "Gemini Pro 二号店", "1.50"));
    const resolution = resolvePluginCapabilities("Gemini Plus 12 Months 现在多少钱？");
    expect(resolution.ambiguous).toBe(true);
    expect(resolution.question).toContain("geminipro18");
    expect(resolution.question).toContain("geminipro19");
    expect(resolution.action).toBe("sources");
  });

  test("the host pre-read asks the same precise question instead of reading two merchants", async () => {
    seedPublicSource("geminipro18", channelPage("geminipro18", "4137", "Gemini Pro 公告", "1.34"));
    seedPublicSource("geminipro19", channelPage("geminipro19", "22", "Gemini Pro 二号店", "1.50"));
    const probe = await probePluginContext("Gemini Plus 12 Months 现在多少钱？", ctx());
    expect(probe).not.toBeNull();
    expect(probe!.external).toBe(false);
    expect(probe!.fetched).toBe(false);
    expect(probe!.text).toContain("你要看哪一个");
  });
});

describe("missing sources and follow-ups", () => {
  test("a missing source produces a precise question, then an explicitly supplied public channel is added and read", async () => {
    const missing = resolvePluginCapabilities("telegram频道里有哪些商品");
    expect(missing.plugin?.id).toBe("telegram");
    expect(missing.sources).toEqual([]);
    expect(missing.question).toContain("https://t.me/s/");

    const probe = await probePluginContext("频道是 https://t.me/s/geminipro18", ctx(), { fetch: htmlFetch(channelPage()), now: () => NOW });
    expect(probe).not.toBeNull();
    expect(probe!.external).toBe(true);
    expect(probe!.text).toContain("Gemini Plus 12 Months");
    expect(probe!.text).toContain("https://t.me/geminipro18/4137");
    expect(listTelegramSources()).toHaveLength(1);
    expect(listTelegramSources()[0]!.handle).toBe("geminipro18");
  });

  test("an unlinked bot is named, not guessed into a channel", () => {
    const resolution = resolvePluginCapabilities("@geminiprosub_bot 现在有什么商品");
    expect(resolution.question).toContain("@geminiprosub_bot");
    expect(resolution.question).toContain("https://t.me/s/");
    expect(resolution.sources).toEqual([]);
    expect(listTelegramSources()).toEqual([]);
  });
});

describe("scope and write boundaries", () => {
  test("a personal Telegram source is hidden from a standard context and every notify call is refused", async () => {
    addTelegramUserDialog({ peerId: "-1001234567890", title: "私人频道" });
    const publicView = pluginCapabilities({ includePersonal: false }).find((plugin) => plugin.id === "telegram")!;
    const fullView = pluginCapabilities({ includePersonal: true }).find((plugin) => plugin.id === "telegram")!;
    expect(publicView.sources).toEqual([]);
    expect(fullView.sources).toHaveLength(1);
    expect(fullView.sources[0]!.kind).toBe("telegram-personal-channel");

    await expect(runPluginAction("telegram", "sources", [], ctx({ scope: "notify" }))).rejects.toThrow(/notify-only/);
    await expect(runPluginAction("telegram", "sources", [], ctx({ runRole: "verify" }))).rejects.toThrow(/worker/);
    await expect(runPluginAction("telegram", "sources", [], ctx({ taskRole: "verify" }))).rejects.toThrow(/verify/);
  });

  test("a write or send action cannot be reached through the read-only runner", async () => {
    seedPublicSource();
    await expect(runPluginAction("telegram", "ask-bot", ["@geminiprosub_bot", "price?"], ctx())).rejects.toThrow(/not read-only/);
    await expect(runPluginAction("x", "reply", ["123", "hello"], ctx({ scope: "full", includePersonal: true }))).rejects.toThrow(/not read-only/);
    expect(db().ledgerRows().filter((row) => row.action === "plugin.call")).toEqual([]);

    seedPublicSource();
    await expect(runPluginAction("telegram", "show", ["missing-source"], ctx())).rejects.toThrow(/no configured Telegram source/);
    expect(db().ledgerRows().filter((row) => row.action === "plugin.call.failed")).toHaveLength(1);
  });
});

describe("read failures and unrelated topics", () => {
  test("a failed public refresh falls back to stored observations with the failure visible", async () => {
    seedPublicSource();
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    const result = await runPluginAction("telegram", "sources", [], ctx(), { refresh: true });
    expect(result.text).toContain("could not be refreshed");
    expect(result.text).toContain("USD 1.34");
    expect(result.text).toContain("https://t.me/geminipro18/4137");
  });

  test("an unrelated request resolves to no plugin and the host makes no plugin call", async () => {
    seedPublicSource();
    expect(resolvePluginCapabilities("帮我写一首关于秋天的诗").plugin).toBeNull();
    const probe = await probePluginContext("帮我写一首关于秋天的诗", ctx());
    expect(probe).toBeNull();
    expect(db().ledgerRows().filter((row) => row.action.startsWith("plugin."))).toEqual([]);
  });

  test("unrelated prices, project timelines and email addresses never prefetch a seller or X", async () => {
    seedPublicSource();
    for (const text of ["这个车票价格怎么算？", "整理一下项目时间线", "contact example@company.com"]) {
      expect(await probePluginContext(text, ctx())).toBeNull();
    }
    expect(db().ledgerRows().filter((row) => row.action === "plugin.call")).toHaveLength(0);
  });

  test("drafting a message does not trigger a mailbox or channel lookup", async () => {
    seedPublicSource();
    for (const text of ["帮我写一封给客户的邮件", "draft an email to the team", "帮我发一条 Telegram 公告"]) {
      expect(await probePluginContext(text, ctx())).toBeNull();
    }
    expect(db().ledgerRows().filter((row) => row.action.startsWith("plugin."))).toEqual([]);
  });
});

describe("a second real plugin: X", () => {
  test("an X post and the connected account timeline are read by the X plugin, never posted", async () => {
    seedX();
    process.env.VICBOT_X_API = "https://x.test/2";
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/tweets/123")) {
        return Response.json({
          data: { id: "123", text: "hello from X", created_at: "2026-01-01T00:00:00Z", author_id: "u1" },
          includes: { users: [{ id: "u1", username: "alice", name: "Alice" }] },
        });
      }
      if (url.includes("/users/u1/tweets")) {
        return Response.json({ data: [{ id: "124", text: "my latest post", created_at: "2026-01-02T00:00:00Z" }] });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const read = resolvePluginCapabilities("看看这条推文 https://x.com/alice/status/123");
    expect(read.plugin?.id).toBe("x");
    expect(read.action).toBe("read");
    const result = await runPluginAction("x", "read", ["https://x.com/alice/status/123"], ctx());
    expect(result.text).toContain("hello from X");
    expect(result.text).toContain("https://x.com/alice/status/123");
    expect(result.text).toContain("@alice");

    const timeline = await runPluginAction("x", "timeline", ["--limit", "5"], ctx());
    expect(timeline.text).toContain("my latest post");
    expect(timeline.text).toContain("https://x.com/alice/status/124");
  });
});

describe("the prompt and the pre-read", () => {
  test("worker and triage contexts carry the catalogue; reviewer contexts do not", () => {
    seedPublicSource();
    const task = createTask({ goal: "现在telegram频道里有哪些商品", route: "explore", effort: "quick" });
    const worker = buildBundle({ task, template: pick("explore"), kind: "bundle", ask: "answer" });
    expect(worker.task).toContain("# Plugin capabilities");
    expect(worker.task).toContain("vic plugins run telegram sources");
    expect(worker.task).toContain("https://t.me/geminipro18");
    expect(worker.task).toContain("geminiprosub_bot");

    const reviewer = buildBundle({ task, template: pick("verify"), kind: "bundle", ask: "review" });
    expect(reviewer.task).not.toContain("# Plugin capabilities");

    const triage = buildBundle({ task, template: pick("triage"), kind: "bundle", ask: "route" });
    expect(triage.volatile).toContain("# Installed plugin capabilities");
    expect(triage.volatile).toContain("geminipro18");
  });

  test('planned refresh checks the live parent before each public request and before saving', async () => {
    const source = seedPublicSource();
    seedPublicSource('secondPublic');
    const parent = createTask({ goal: 'compare', route: 'explore', effort: 'quick', web: true });
    const part = createTask({ parent, planKey: '0:read', goal: 'read', route: 'explore', effort: 'quick', web: true });
    const actor = ctx({ taskId: part.id, taskRole: 'explore', runRole: 'worker', initiator: 'engine' });
    const received: string[] = [];
    const read = () => runPluginAction('telegram', 'sources', [source, 'secondPublic', '--refresh'], actor, {
      fetch: async url => {
        received.push(url);
        db().patchTask(parent.id, { web: false });
        return new Response(channelPage('geminipro18', '7777'), { headers: { 'content-type': 'text/html' } });
      },
    });
    db().patchTask(parent.id, { web: false });
    await expect(read()).rejects.toThrow('authorization');
    expect(received).toEqual([]);
    db().patchTask(parent.id, { web: true });
    await expect(read()).rejects.toThrow('authorization');
    expect(received).toEqual(['https://t.me/s/geminipro18']);
    expect(JSON.stringify(listTelegramSources({ includePersonal: false }))).not.toContain('/7777');
    await expect(read()).rejects.toThrow('authorization');
    expect(received).toHaveLength(1);
  });

  test("the host pre-read reaches the same source and its observation is marked external in the prompt", async () => {
    seedPublicSource();
    const task = createTask({ goal: "现在telegram频道里有哪些商品", route: "explore", effort: "quick" });
    const probe = await probePluginContext("现在telegram频道里有哪些商品", ctx({ taskId: task.id, taskRole: "explore", runRole: "worker" }), { fetch: htmlFetch(channelPage()), now: () => NOW });
    expect(probe?.fetched).toBe(true);
    expect(probe?.external).toBe(true);
    const bundle = buildBundle({
      task,
      template: pick("explore"),
      kind: "bundle",
      ask: "answer",
      extra: [{ name: "plugin-probe", text: probe!.text, source: "plugin", chars: 7000 }],
    });
    expect(bundle.volatile).toContain('<external source="plugin"');
    expect(bundle.volatile).toContain("Gemini Plus 12 Months");
    expect(bundle.volatile).toContain("https://t.me/geminipro18/4137");
  });

  test("a resolved question is shown by the CLI formatter without inventing a source", () => {
    const resolution = resolvePluginCapabilities("telegram频道里有哪些商品");
    const text = formatPluginResolution(resolution);
    expect(text).toContain("Telegram (telegram)");
    expect(text).toContain("Ask:");
    expect(text).toContain("https://t.me/s/");
    expect(text).not.toContain("vic plugins run telegram sources");
  });
});

describe("catalogue shape", () => {
  test("every marketplace plugin has an install/config/connect state, and channel and source are separate", () => {
    const views = pluginCapabilities();
    expect(views.map((plugin) => plugin.id).sort()).toEqual(["alarms", "feishu", "library-import", "mail", "outlook", "telegram", "wechat", "x", "xhs"]);
    for (const plugin of views) {
      expect(plugin.status).toMatchObject({
        installed: expect.any(Boolean),
        configured: expect.any(Boolean),
        connected: expect.any(Boolean),
      });
      expect(Array.isArray(plugin.status.missing)).toBe(true);
    }
    expect(views.find((plugin) => plugin.id === "wechat")!.classes).toEqual(["channel"]);
    expect(views.find((plugin) => plugin.id === "telegram")!.classes).toEqual(["channel", "source"]);
    expect(views.find((plugin) => plugin.id === "alarms")!.classes).toEqual(["scheduler"]);
    expect(views.find((plugin) => plugin.id === "library-import")!.classes).toEqual(["tool"]);
  });
});
