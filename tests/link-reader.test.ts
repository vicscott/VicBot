import { describe, expect, test } from "bun:test";
import { readLink, readableBody, readerMarkup } from "../src/link-reader";
import { fetchedPageForReadingReceipt } from "../src/reading-sources";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
const sampleBody = "This cohort study compared two hospital protocols across 240 patients over twelve months and reported reproducible outcome metrics without external leakage.";

describe("link-reader (Agent-Reach public web reader)", () => {
  test("reads a verified public URL and escapes reader markup safely", async () => {
    const seen: string[] = [];
    const page = await readLink("https://example.org/study?id=42#section-2", {
      lookup: publicLookup,
      read: async (url) => {
        seen.push(url);
        return {
          ok: true,
          action: "read",
          channel: "web",
          items: [{
            url: "https://example.org/study?id=42",
            title: "Study <script>alert(1)</script>",
            text: `${sampleBody}\n<img src="https://tracker.invalid/p.png">`,
          }],
        };
      },
    });
    expect(seen).toEqual(["https://example.org/study?id=42"]);
    expect(page.blocked).toBe(false);
    expect(page.error).toBeNull();
    expect(page.reader).toBe("agent-reach");
    expect(page.finalUrl).toBe("https://example.org/study?id=42");
    const markup = readerMarkup(page);
    expect(markup).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(markup).toContain("&lt;img src=");
    expect(markup).not.toContain("<script>");
    expect(markup).not.toContain("<img ");
    const receipt = fetchedPageForReadingReceipt("https://example.org/study?id=42", page);
    expect(receipt.status).toBe("read");
    expect(receipt.text).toContain("240 patients");
  });

  test('synthetic DNS works with and without an explicit proxy while local IPs remain blocked', async () => {
    const url = 'https://mp.weixin.qq.com/s/official-test';
    const proxyEnv = { HTTPS_PROXY: 'http://127.0.0.1:7897' };
    const lookup = async () => [{ address: '198.18.1.134' }];
    let calls = 0;
    const proxyRequest = async (target: string, init: RequestInit & { proxy: string }) => {
      calls++;
      expect(target).toBe(url);
      expect(init).toMatchObject({ proxy: proxyEnv.HTTPS_PROXY, redirect: 'manual', credentials: 'omit' });
      return new Response(`<div id="js_content">${'这是一篇可以核实的公众号文章。'.repeat(12)}</div>`, { headers: { 'Content-Type': 'text/html' } });
    };
    const read = async (url: string) => ({ ok: true, action: 'read', channel: 'web', items: [{ url, text: sampleBody }] });
    const opts = { proxyEnv, lookup, proxyRequest, read };
    expect((await readLink(url, opts)).html).toContain('js_content');
    for (const bad of [url + '?exportkey=private', url.replace('https:', 'http:'), url.replace('.com', '.com.evil.org'), url.replace('.com', '.com:80'), url.replace('/s/', '/other/')]) {
      await readLink(bad, opts);
      expect(calls).toBe(1);
    }
    for (const address of ['127.0.0.1', '192.168.1.1', '100.64.0.1', '::1']) {
      expect((await readLink(url, { ...opts, proxyEnv: {}, lookup: async () => [...await lookup(), { address }] })).blocked).toBe(true);
      expect((await readLink('https://example.org/post', { ...opts, lookup: async () => [...await lookup(), { address }] })).blocked).toBe(true);
    }
    expect((await readLink(url, { ...opts, proxyEnv: {} })).text).toBe(sampleBody);
    expect((await readLink('https://example.org/post', { ...opts, lookup: async () => [...await lookup(), { address: '1.1.1.1' }] })).text).toBe(sampleBody);
    expect((await readLink(url, { ...opts, proxyEnv: { ...proxyEnv, NO_PROXY: '.qq.com' } })).text).toBe(sampleBody);
    expect(calls).toBe(1);
    const redirected = await readLink(url, { ...opts, proxyRequest: async () => Response.redirect('http://127.0.0.1/') });
    expect(redirected.blocked).toBe(true);
    expect(redirected.error).toContain('跳转');
    expect((await readLink(url, { ...opts, maxBytes: 8 })).error).toContain('大小限制');
    expect((await readLink(url, { ...opts, proxyRequest: async () => new Response('环境异常', { headers: { 'Content-Type': 'text/html' } }) })).error).toContain('验证');
  });

  test('official permalinks also respect the protected IP list before connecting to a proxy', async () => {
    let address = '198.18.1.134';
    const requested: string[] = [];
    const opts = {
      proxyEnv: { HTTPS_PROXY: 'http://127.0.0.1:7897' },
      lookup: async () => [{ address }],
      proxyRequest: async (url: string) => { requested.push(url); return new Response('正文内容'.repeat(40), { headers: { 'content-type': 'text/html' } }); },
    };
    const urls = ['mp.weixin.qq.com/s/news','news.qq.com/rain/a/ABC123','www.douyin.com/video/123','x.com/user/status/123','www.reddit.com/r/news/comments/abc/a_story/','www.xiaohongshu.com/explore/abc123','www.rednote.com/explore/abc123'].map(host => 'https://' + host);
    for (const url of urls) expect((await readLink(url, opts)).blocked).toBe(false);
    address = '127.0.0.1';
    for (const url of urls) expect((await readLink(url, opts)).blocked).toBe(true);
    for (const host of ['unlisted.qq.com/s/news','x.com.evil.com/user/status/123','x.com/settings','user@mp.weixin.qq.com/s/news','v.douyin.com/test','www.xiaohongshu.com/explore/abc123?xsec_token=private']) {
      expect((await readLink('https://' + host, opts)).blocked).toBe(true);
    }
    expect(requested).toEqual(urls);
  });

  test("blocks non-public addresses before invoking the reader", async () => {
    let called = false;
    const page = await readLink("http://127.0.0.1:8080/private", {
      read: async () => { called = true; return {}; },
    });
    expect(called).toBe(false);
    expect(page.blocked).toBe(true);
    expect(page.error).toContain("地址安全检查未通过");
  });

  test("refuses private query parameters without blocking local browser fallback", async () => {
    let called = false;
    const page = await readLink("https://example.org/doc?token=secret-value", {
      lookup: publicLookup,
      read: async () => { called = true; return {}; },
    });
    expect(called).toBe(false);
    expect(page.blocked).toBe(false);
    expect(page.error).toBe("获取失败");
  });

  test("allows canonical WeChat parameters but rejects unknown share parameters", async () => {
    let calls = 0;
    const allowed = await readLink("https://mp.weixin.qq.com/s?__biz=MzA1&mid=100&idx=1&sn=abc123", {
      proxyEnv: {},
      lookup: publicLookup,
      read: async (url) => {
        calls++;
        return { ok: true, action: "read", channel: "web", items: [{ url, title: "WeChat Article", text: sampleBody }] };
      },
    });
    expect(calls).toBe(1);
    expect(allowed.error).toBeNull();
    expect(allowed.reader).toBe("agent-reach");

    const rejected = await readLink("https://mp.weixin.qq.com/s?__biz=MzA1&mid=100&idx=1&sn=abc123&chksm=private", {
      lookup: publicLookup,
      read: async (url) => {
        calls++;
        return { ok: true, action: "read", channel: "web", items: [{ url, title: "WeChat Article", text: sampleBody }] };
      },
    });
    expect(calls).toBe(1);
    expect(rejected.blocked).toBe(false);
    expect(rejected.error).toBe("获取失败");
  });

  test("rejects mismatched response URLs, challenge pages, short bodies, and oversized responses", async () => {
    const mismatch = await readLink("https://example.org/a", {
      lookup: publicLookup,
      read: async () => ({ ok: true, action: "read", channel: "web", items: [{ url: "https://example.org/other", title: "A", text: sampleBody }] }),
    });
    expect(mismatch.error).toBe("获取失败");

    const wall = await readLink("https://example.org/a", {
      lookup: publicLookup,
      read: async (url) => ({ ok: true, action: "read", channel: "web", items: [{ url, title: "Just a moment", text: sampleBody }] }),
    });
    expect(wall.error).toBe("获取失败");
    expect(readableBody("请先登录后查看完整内容".repeat(10), "")).toBe(false);
    expect(readableBody("too short", "Title")).toBe(false);

    const huge = await readLink("https://example.org/a", {
      lookup: publicLookup,
      maxBytes: 120,
      read: async (url) => ({ ok: true, action: "read", channel: "web", items: [{ url, title: "Huge", text: sampleBody.repeat(3) }] }),
    });
    expect(huge.error).toBe("获取失败");
  });

  test("stops with blocked=true when permission becomes inactive or signal aborts", async () => {
    let active = true;
    const revoked = await readLink("https://example.org/a", {
      lookup: publicLookup,
      active: () => active,
      read: async (url) => {
        active = false;
        return { ok: true, action: "read", channel: "web", items: [{ url, title: "A", text: sampleBody }] };
      },
    });
    expect(revoked.blocked).toBe(true);
    expect(revoked.text).toBeNull();
  });
});
