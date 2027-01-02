import { describe, expect, test } from "bun:test";
import { bodyContent, wechatBodyImages } from "../src/content-images";

test('WeChat may have a complete nested article before megabytes of unrelated scripts', () => {
  const html = '<div id="js_content">Study<div>Figure 1</div>Results</div><script>' + 'x'.repeat(1100000);
  expect(bodyContent(html.slice(0,1000000), true)).toBe('Study<div>Figure 1</div>Results');
  expect(bodyContent(html.slice(0,html.indexOf('Results')), true)).toBeNull();
});

const QPIC = "https://mmbiz.qpic.cn";
const QLOGO = "https://mmbiz.qlogo.cn";

function cdn(name: string): string {
  return `${QPIC}/mmbiz_jpg/${name}/0?wx_fmt=jpeg`;
}

function img(attrs: string): string {
  return `<img ${attrs}>`;
}

function page(body: string, outside = ""): string {
  return `<html><head><meta property="og:image" content="${QPIC}/cover.jpg"></head><body>${outside}<div id="js_content">${body}</div>${outside}</body></html>`;
}

describe("wechatBodyImages", () => {
  test("requires a js_content body and ignores the rest of the page", () => {
    const url = cdn("outside");
    expect(wechatBodyImages("")).toEqual([]);
    expect(wechatBodyImages(`<html><body>${img(`data-src="${url}"`)}</body></html>`)).toEqual([]);
    expect(wechatBodyImages(`<html><body><div data-id="js_content">${img(`data-src="${url}"`)}</div></body></html>`)).toEqual([]);
    expect(wechatBodyImages(`<html><body><div id="js_share_content">${img(`data-src="${url}"`)}</div></body></html>`)).toEqual([]);
  });

  test("keeps images inside nested js_content elements and excludes images after it", () => {
    const first = cdn("first");
    const second = `${QLOGO}/mmbiz_png/second/0?wx_fmt=png`;
    const outside = cdn("outside");
    const html = `<html><body>
      <div class="page-header">${img(`data-src="${outside}"`)}</div>
      <div id="js_content">
        <p>${img(`data-src="${first}"`)}</p>
        <section><div>${img(`data-src="${second}"`)}</div></section>
      </div>
      <div class="page-footer">${img(`data-src="${outside}"`)}</div>
    </body></html>`;

    expect(wechatBodyImages(html)).toEqual([first, second]);
  });

  test("accepts only exact https WeChat image hosts", () => {
    const qpic = cdn("qpic");
    const qlogo = `${QLOGO}/mmbiz_png/qlogo/0?wx_fmt=png`;
    expect(wechatBodyImages(page(`${img(`data-src="${qpic}"`)}${img(`data-src="${qlogo}"`)}`))).toEqual([qpic, qlogo]);

    const rejected = [
      "http://mmbiz.qpic.cn/mmbiz_jpg/http/0?wx_fmt=jpeg",
      "//mmbiz.qpic.cn/mmbiz_jpg/protocol/0?wx_fmt=jpeg",
      "https://mmbiz.qpic.cn.evil.example/mmbiz_jpg/suffix/0?wx_fmt=jpeg",
      "https://sub.mmbiz.qpic.cn/mmbiz_jpg/sub/0?wx_fmt=jpeg",
      "https://evil.example/mmbiz_jpg/evil/0?wx_fmt=jpeg",
      "https://mmbiz.qpic.cn@evil.example/mmbiz_jpg/userinfo/0?wx_fmt=jpeg",
      "https://mmbiz.qpic.cn:8443/mmbiz_jpg/port/0?wx_fmt=jpeg",
      "https://mmbiz.qpic.cn./mmbiz_jpg/trailing-dot/0?wx_fmt=jpeg",
      "data:image/png;base64,AAAA",
    ];
    expect(wechatBodyImages(page(rejected.map((url) => img(`data-src="${url}"`)).join("")))).toEqual([]);
  });

  test("prefers data-src and falls back to src when data-src is empty", () => {
    const preferred = cdn("preferred");
    const fallback = cdn("fallback");
    const html = page([
      img(`src="${fallback}" data-src="${preferred}"`),
      img(`src="${fallback}" data-src=""`),
      img(`data-src="${preferred}"`),
    ].join(""));

    expect(wechatBodyImages(html)).toEqual([preferred, fallback]);
  });

  test("deduplicates repeated images and decodes entity-encoded URLs", () => {
    const url = `${QPIC}/mmbiz_jpg/dedupe/0?wx_fmt=jpeg&from=appmsg`;
    const escaped = url.replace("&", "&amp;");
    const html = page(`${img(`data-src="${url}"`)}${img(`data-src="${escaped}"`)}`);

    expect(wechatBodyImages(html)).toEqual([url]);
  });

  test("excludes trackers, icons, hidden images and QR codes", () => {
    const content = cdn("content");
    const body = [
      img(`data-src="${cdn("tracker-size")}" width="1" height="1"`),
      img(`data-src="${cdn("tracker-class")}" class="tracking-pixel"`),
      img(`data-src="${cdn("tracker-style")}" style="display: none"`),
      img(`data-src="${cdn("icon-size")}" width="24" height="24"`),
      img(`data-src="${cdn("icon-data-w")}" data-w="32"`),
      img(`data-src="${cdn("icon-alt")}" alt="icon"`),
      img(`data-src="${QPIC}/mmbiz_svg/icon/0?wx_fmt=svg"`),
      img(`data-src="${cdn("qr-class")}" class="qrcode"`),
      img(`data-src="${cdn("qr-alt")}" alt="二维码"`),
      `<p>扫码关注公众号</p>${img(`data-src="${cdn("qr-context")}"`)}`,
      `<p>正文内容</p>${img(`data-src="${content}" width="1080" height="720"`)}`,
    ].join("");

    expect(wechatBodyImages(page(body))).toEqual([content]);
  });

  test("excludes a QR image captioned inline", () => {
    const url = cdn("qr-inline");
    expect(wechatBodyImages(page(`<p>${img(`data-src="${url}"`)} 长按识别二维码</p>`))).toEqual([]);
  });

  test("returns at most ten unique content images", () => {
    const urls = Array.from({ length: 12 }, (_, index) => cdn(`limit-${index}`));
    const html = page(urls.map((url) => img(`data-src="${url}"`)).join(""));

    expect(wechatBodyImages(html)).toEqual(urls.slice(0, 10));
  });

  test("returns no images from verification or login walls", () => {
    const url = cdn("wall");
    const walls = [
      "环境异常 当前环境异常，完成验证后即可继续访问。 去验证",
      "请在微信客户端打开链接",
      "登录后查看全文",
      "Please sign in to continue. CAPTCHA required.",
    ];
    for (const wall of walls) {
      expect(wechatBodyImages(page(`<p>${wall}</p>${img(`data-src="${url}"`)}`))).toEqual([]);
    }
  });

  test("keeps images when a long article merely mentions verification", () => {
    const url = cdn("long");
    const text = "这是一篇正常文章的内容。".repeat(60);
    const html = page(`<p>${text}文末讨论环境异常和登录问题。</p>${img(`data-src="${url}"`)}`);

    expect(wechatBodyImages(html)).toEqual([url]);
  });

  test("ignores images in comments and scripts", () => {
    const real = cdn("real");
    const hidden = cdn("hidden");
    const html = page([
      `<!-- ${img(`data-src="${hidden}"`)} -->`,
      `<script>var template = '${img(`data-src="${hidden}"`)}';</script>`,
      `<p>${img(`data-src="${real}"`)}</p>`,
    ].join(""));

    expect(wechatBodyImages(html)).toEqual([real]);
  });

  test("reads quoted attributes and tolerates > inside an attribute", () => {
    const url = cdn("quoted");
    const html = page(`<p>${img(`alt="a > b" data-src='${url}'`)}</p>`);

    expect(wechatBodyImages(html)).toEqual([url]);
  });

  test("reads an unclosed js_content body", () => {
    const url = cdn("unclosed");
    const html = `<html><body><div id="js_content"><p>${img(`data-src="${url}"`)}`;

    expect(wechatBodyImages(html)).toEqual([url]);
  });
});
