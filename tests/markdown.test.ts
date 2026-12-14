import { describe, expect, test } from "bun:test";
import { displayMathBody, linkLabel } from "../ui/markdown";

describe("how a long address is shown", () => {
  test("a share link is shown by its address, not by its query string", () => {
    // One WeChat article is a single 280-character address; printed whole it is eight lines of
    // query string under a two-line message.
    const wechat = "https://mp.weixin.qq.com/s?__biz=MzU2NDY2NTEyNg==&mid=2247492929&idx=1&sn=65c10ed5c96ece9968f6dae30d784e9d&chksm=fd377679b6ac63941912731588244d0bd151ef3abdb2dcb17309f7f32d4f9ff459537f3dea77&mpshare=1&scene=1";
    expect(linkLabel(wechat)).toBe("mp.weixin.qq.com/s…");
  });

  test("an address that already fits is left exactly as written", () => {
    expect(linkLabel("https://arxiv.org/abs/2501.12345")).toBe("https://arxiv.org/abs/2501.12345");
    expect(linkLabel("http://127.0.0.1:7420/healthz")).toBe("http://127.0.0.1:7420/healthz");
  });

  test("a long path is clipped to the same budget, and never ends on a separator", () => {
    const deep = "https://example.org/" + "segment/".repeat(10);
    const label = linkLabel(deep);
    expect(label.length).toBeLessThanOrEqual(58);
    expect(label.endsWith("…")).toBe(true);
    expect(label.endsWith("/…")).toBe(false);
  });
});

describe("display math boundaries", () => {
  test("recognizes the truncated LaTeX that used to stall paragraph rendering", () => {
    const line = "$$\\text{LCOH}=\\frac{50\\times(2000\\cdot\\text{CRF}+60)}{h}+50\\times p$$…";
    expect(displayMathBody(line)).toBe("\\text{LCOH}=\\frac{50\\times(2000\\cdot\\text{CRF}+60)}{h}+50\\times p");
  });

  test("recognizes complete single-line math and ASCII ellipsis truncation", () => {
    expect(displayMathBody("$$E=mc^2$$")).toBe("E=mc^2");
    expect(displayMathBody("$$E=mc^2$$...")).toBe("E=mc^2");
    expect(displayMathBody("before $$E=mc^2$$")).toBeNull();
    expect(displayMathBody("$$E=mc^2")).toBeNull();
  });
});
