import { describe, expect, test } from "bun:test";
import { displayMathBody, inline, linkLabel, markdown } from "../ui/markdown";
import { sanitizeDeliveredText } from "../src/answer/presentation";

interface FakeNode {
  nodeType: number;
  tagName?: string;
  className: string;
  textContent: string;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  children: FakeNode[];
  classList: { add: (...names: string[]) => void; contains: (name: string) => boolean };
  append: (...nodes: (FakeNode | string)[]) => void;
  setAttribute: (name: string, value: string) => void;
  readonly firstChild: FakeNode | null;
  readonly lastElementChild: FakeNode | null;
}

function withFakeDom<T>(fn: () => T): T {
  const prev = (globalThis as Record<string, unknown>).document;
  const makeNode = (nodeType: number, tagName?: string, text = ""): FakeNode => {
    const classes = new Set<string>();
    const node: FakeNode = {
      nodeType,
      tagName: tagName?.toUpperCase(),
      get className() {
        return [...classes].join(" ");
      },
      set className(val: string) {
        classes.clear();
        for (const c of val.split(/\s+/).filter(Boolean)) classes.add(c);
      },
      textContent: text,
      dataset: {},
      attrs: {},
      children: [],
      classList: {
        add: (...names: string[]) => names.forEach((n) => n && classes.add(n)),
        contains: (name: string) => classes.has(name),
      },
      append(...items) {
        for (const item of items) {
          if (typeof item === "string") {
            node.children.push(makeNode(3, undefined, item));
          } else if (item.nodeType === 11) {
            node.children.push(...item.children);
            item.children.length = 0;
          } else {
            node.children.push(item);
          }
        }
      },
      setAttribute(name, value) {
        node.attrs[name] = value;
      },
      get firstChild() {
        return node.children.shift() ?? null;
      },
      get lastElementChild() {
        for (let i = node.children.length - 1; i >= 0; i--) {
          if (node.children[i]!.nodeType === 1) return node.children[i]!;
        }
        return null;
      },
    };
    return node;
  };
  (globalThis as Record<string, unknown>).document = {
    createElement: (tag: string) => makeNode(1, tag),
    createTextNode: (text: string) => makeNode(3, undefined, text),
    createDocumentFragment: () => makeNode(11),
  };
  try {
    return fn();
  } finally {
    if (prev === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prev;
  }
}

function collectText(node: FakeNode): string {
  if (node.nodeType === 3) return node.textContent;
  return node.children.length ? node.children.map(collectText).join("") : node.textContent;
}

function findAll(node: FakeNode, pred: (n: FakeNode) => boolean): FakeNode[] {
  const out: FakeNode[] = [];
  if (pred(node)) out.push(node);
  for (const child of node.children) out.push(...findAll(child, pred));
  return out;
}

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

describe("DOM-only markdown output rendering", () => {
  test("renders headings h1..h6 with explicit level classes, inline styles, links, and escapes", () => {
    withFakeDom(() => {
      const root = markdown("# Title\n### Subhead\n#### Detail\n\n***Both*** and **bold** and __bold2__ and *ital* and ~~old~~ and \\*literal\\* and [**Paper**](https://arxiv.org/abs/2501.00001)") as unknown as FakeNode;
      expect(findAll(root, (n) => n.classList.contains("md-h1")).length).toBe(1);
      expect(findAll(root, (n) => n.classList.contains("md-h3")).length).toBe(1);
      expect(findAll(root, (n) => n.classList.contains("md-h4")).length).toBe(1);
      const strongs = findAll(root, (n) => n.tagName === "STRONG");
      expect(strongs.length).toBe(4);
      const links = findAll(root, (n) => n.tagName === "A");
      expect(links.length).toBe(1);
      expect(collectText(root)).toContain("*literal*");
    });
  });

  test("renders GFM tables with thead/tbody, alignment, pipe-optional edges, and numeric class", () => {
    withFakeDom(() => {
      const md = "Model | Score | Status\n:---|---:|:---:\nAlpha | 94.2% | Pass\nBeta | 88.0% | Warn";
      const root = markdown(md) as unknown as FakeNode;
      expect(findAll(root, (n) => n.tagName === "THEAD").length).toBe(1);
      expect(findAll(root, (n) => n.tagName === "TBODY").length).toBe(1);
      const ths = findAll(root, (n) => n.tagName === "TH");
      expect(ths.map((t) => t.dataset.align)).toEqual(["left", "right", "center"]);
      const tds = findAll(root, (n) => n.tagName === "TD");
      expect(tds[1]!.dataset.align).toBe("right");
      expect(tds[1]!.classList.contains("md-num")).toBe(true);
    });
  });

  test("renders task checklists, nested lists, tilde fences, and multi-block blockquotes", () => {
    withFakeDom(() => {
      const md = [
        "- [x] Completed check",
        "- [ ] Pending check",
        "  - Nested detail",
        "",
        "> First paragraph",
        ">",
        "> - Quoted list item",
        "",
        "~~~python",
        "def run():",
        "    return 42",
        "~~~",
      ].join("\n");
      const root = markdown(md) as unknown as FakeNode;
      expect(findAll(root, (n) => n.classList.contains("md-task-list")).length).toBe(1);
      expect(findAll(root, (n) => n.classList.contains("md-check") && n.classList.contains("checked")).length).toBe(1);
      expect(findAll(root, (n) => n.classList.contains("md-check") && !n.classList.contains("checked")).length).toBe(1);
      expect(findAll(root, (n) => n.tagName === "BLOCKQUOTE").length).toBe(1);
      const quote = findAll(root, (n) => n.tagName === "BLOCKQUOTE")[0]!;
      expect(findAll(quote, (n) => n.tagName === "LI").length).toBe(1);
      expect(findAll(root, (n) => n.tagName === "PRE").length).toBe(1);
    });
  });

  test("keeps raw HTML and javascript: links inert (XSS safe)", () => {
    withFakeDom(() => {
      const root = markdown("<script>alert(1)</script> [bad](javascript:alert(1))") as unknown as FakeNode;
      expect(findAll(root, (n) => n.tagName === "SCRIPT").length).toBe(0);
      expect(findAll(root, (n) => n.tagName === "A").length).toBe(0);
      expect(collectText(root)).toContain("<script>alert(1)</script>");
    });
  });

  test("sanitizeDeliveredText preserves nested Markdown list indentation", () => {
    const raw = "- Level 1\n  - Level 2\n    - Level 3";
    expect(sanitizeDeliveredText(raw)).toBe(raw);
    const frag = withFakeDom(() => inline("**ok**"));
    expect(frag).toBeTruthy();
  });
});
