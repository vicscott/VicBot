import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { digest } from "../src/digest";
import { ExpandedRows, PHONE_LIMIT, WIDE_LIMIT, longLimit, longView, previewMarkdown } from "../ui/longview";

/**
 * The long-answer view, as a decision rather than as a DOM.
 *
 * Four outcomes are possible for a message, and the difference between them is a promise: a short answer
 * is printed whole; a structured one opens as an abstract of itself; an unstructured one opens as a
 * labelled preview; and nothing is ever described as a conclusion the text did not claim. The size limits
 * are the ones this product used before a regression pushed them to 3600/5200, where no message collapsed
 * until it was several screens long.
 */

const STRUCTURED = [
  "**Conclusion:** ABCD and Generation R are both workable; start with ABCD.",
  "",
  "## ABCD Study",
  "ABCD follows 11,880 children from age nine with MRI every two years, and access goes through the NIH data archive after a signed data use certificate, which usually takes four to six weeks. That delay is the shortest path of the three cohorts compared here.",
  "",
  "## Generation R",
  "Generation R is a Rotterdam birth cohort with imaging at 6, 10 and 13, and it asks for a one-page proposal and a Dutch collaborator before the management team approves the request.",
  "",
  "Overall, apply to ABCD now and talk to Generation R in parallel.",
].join("\n");

// Long enough that digest() does not call it short, and unstructured enough that it has no conclusion
// of its own: repeating a paragraph is exactly the shape that produced a fake abstract before.
const PARAGRAPH = "The comparison turned on three things that are easy to miss when the papers are read quickly. ".repeat(12);

const LONG_LIST = Array.from({ length: 24 }, (_, i) => `- item ${i + 1}: a finding with enough words in it to make the list long, because an untitled list is what a brief often becomes.`).join("\n");

const SHORT = "Four cohorts were compared and ABCD fits best.";

describe("what a long message opens as", () => {
  test("a short answer is printed whole, with no control at all", () => {
    const view = longView(SHORT, 390);
    expect(view.kind).toBe("full");
    expect(view.whole).toBe(SHORT);
    expect(view.preview).toBe("");
  });

  test("a structured answer opens as an abstract of itself, on a phone and on a desktop", () => {
    for (const width of [390, 1440]) {
      const view = longView(STRUCTURED, width);
      expect(view.kind).toBe("glance");
      expect(view.digest!.conclusion).toContain("ABCD");
      expect(view.digest!.conclusionFrom).toBe("label");
      expect(view.digest!.parts.length).toBeGreaterThanOrEqual(2);
      // Expanding must show the message, unchanged: the abstract never rewrites it.
      expect(view.whole).toBe(STRUCTURED);
    }
  });

  test("an unstructured long message opens as a preview, not as a summary", () => {
    const view = longView(PARAGRAPH, 390);
    expect(view.kind).toBe("preview");
    expect(view.digest).toBeNull();
    // The preview is a prefix: expanding is the same text continued, never a different rendering.
    expect(view.whole.startsWith(view.preview)).toBe(true);
    expect(view.chars).toBe(PARAGRAPH.length);
  });

  test("the opening sentence is never passed off as a conclusion", () => {
    // digest() falls back to the first sentence of an unstructured text; the view must refuse that.
    expect(digest(PARAGRAPH).conclusionFrom).toBe("lead");
    expect(longView(PARAGRAPH, 390).digest).toBeNull();
    expect(longView(PARAGRAPH, 1440).kind).toBe("preview");
  });

  test("the limits are the width, not the device", () => {
    expect(longLimit(390)).toBe(PHONE_LIMIT);
    expect(longLimit(820)).toBe(WIDE_LIMIT);
    expect(longLimit(699)).toBe(PHONE_LIMIT);
    expect(longLimit(700)).toBe(WIDE_LIMIT);
  });

  test("a long untitled list is a preview at both widths and is cut between blocks", () => {
    const phone = longView(LONG_LIST, 390);
    const wide = longView(LONG_LIST, 1440);
    expect(phone.kind).toBe("preview");
    expect(wide.kind).toBe("preview");
    // A cut in the middle of an item produces markdown that renders as a broken block.
    expect(phone.preview.endsWith("sentence of its own in the brief.") || phone.preview.endsWith("becomes.")).toBe(true);
    expect(phone.preview.includes("\n- ")).toBe(true);
  });

  test("a cut is moved back to a line break only when that keeps most of the budget", () => {
    const oneLine = "x".repeat(800);
    // No line break at all: cut where the budget says, rather than returning almost nothing.
    expect(previewMarkdown(oneLine, 200).length).toBe(200);
    const early = `short\n${"y".repeat(400)}`;
    // The only line break is at 5 characters, far below the 40% floor: keep the cut, not the empty head.
    expect(previewMarkdown(early, 200)).toBe(early.slice(0, 200));
  });
});

describe("the words the interface adds", () => {
  const TABLE = [
    "**结论：** 两个队列都可用。",
    "",
    "## 对比",
    "| 队列 | 年龄 | 影像 |",
    "|---|---|---|",
    "| ABCD | 9–19 | MRI |",
    "| Generation R | 0–18 | MRI |",
    "| UK Biobank | 40–69 | MRI |",
    "",
    "## 申请",
    "ABCD 走 NIH 数据档案：机构签署官批准数据使用证书，通常需要四到六周，获批后可以拿到影像、基因型和行为量表，但不允许把原始影像带出受控环境；Generation R 走管理团队审批，材料是一页研究问题、一位荷兰合作者，审阅周期一般比 ABCD 短。两者都要求一位本地合作者在申请前确认研究问题，这一步最容易拖时间，也最不该等到最后才做。",
    "",
    "## 备注",
    "面试之前值得先想清楚三件事：研究问题是否真的需要纵向影像，样本量是否足以支撑分层的比较，以及团队里有没有人能长期维护这套数据的使用记录。这三件事没有标准答案，但它们决定了申请哪一个队列更省力；如果研究问题其实可以在横断面数据上回答，那么两个队列都不必申请，先用公开的汇总结果做一次可行性检查更划算。",
  ].join("\n");

  test("a table is described in the reader's language, never in the digest's", () => {
    const en = digest(TABLE);
    const zh = digest(TABLE, "zh");
    const enLead = en.parts.find((part) => part.lead.includes("table"))?.lead ?? "";
    const zhLead = zh.parts.find((part) => part.lead.includes("表格"))?.lead ?? "";
    expect(enLead).toContain("A table of 3 rows");
    expect(zhLead).toContain("表格 3 行");
    // The message's own words are not translated; only the interface's description is.
    expect(zhLead).toContain("队列");
    expect(zh.parts.some((part) => part.lead.includes("A table of"))).toBe(false);
    expect(en.parts.some((part) => part.lead.includes("表格"))).toBe(false);
  });

  test("a count and a code block are the reader's words too", () => {
    const list = [
      "结论：三件事，按顺序做，中间不要跳步，也不要因为某一项看起来简单就合并到下一步里，顺序本身就是方法的一部分，跳过任何一步都会让后面的复核失去意义。",
      "",
      "## 步骤",
      "1. 先读一遍原始记录，标出所有与结论有关的句子和表格，不要在这一步下判断",
      "2. 再标一遍，这一次只看与第一步不同的地方，把两次标记的差异记下来",
      "3. 最后复核，把差异逐条对照原始记录，能解释的保留，解释不了的删掉",
      "",
      "## 备注",
      "这套流程慢，但它把判断推到了最后一步：前两步只做记录，所以两个人独立做完之后可以逐条比较，而不必先说服对方同意自己的结论。如果记录阶段就开始下判断，差异会变成观点之争，复核也就无从下手。",
      // The digest only abstracts a message above its own threshold; the padding is what makes this a
      // long answer rather than a short one, and it is irrelevant to what is being checked.
      ...Array.from({ length: 24 }, () => "这一段只是为了把消息写得足够长，好让摘要真的发生。"),
    ].join("\n");
    expect(digest(list, "zh").parts.some((part) => part.lead.includes("另 2 项"))).toBe(true);
    expect(digest(list).parts.some((part) => part.lead.includes("(+2 more)"))).toBe(true);
    const code = [
      "结论：跑一下即可，但要看清楚每一步的输出，不要因为脚本短就跳过复核。这个脚本只读不写，运行之前先确认目录里没有同名的输出文件，否则最后一步会覆盖上一次的结果，而覆盖本身不会被记录。",
      "",
      "## 复现",
      "\u0060\u0060\u0060ts",
      "const a = 1;",
      "\u0060\u0060\u0060",
      "",
      ...Array.from({ length: 24 }, () => "这一段只是为了把消息写得足够长，好让摘要真的发生。"),
    ].join("\n");
    expect(digest(code, "zh").parts.some((part) => part.lead.includes("代码块（ts）"))).toBe(true);
    expect(digest(code).parts.some((part) => part.lead.includes("A code block (ts)"))).toBe(true);
  });
});

describe("the state of having opened a message", () => {
  test("opening survives a rebuild, because it is keyed outside the DOM", () => {
    const open = new ExpandedRows();
    open.set("row:41", true);
    expect(open.has("row:41")).toBe(true);
    // A row and a task can hold the same answer; they are separate keys with separate decisions.
    expect(open.has("task:t1")).toBe(false);
    open.set("row:41", false);
    expect(open.has("row:41")).toBe(false);
  });

  test("it keeps a bounded number of messages, oldest out", () => {
    const open = new ExpandedRows(3);
    for (const key of ["a", "b", "c", "d"]) open.set(key, true);
    expect(open.size).toBe(3);
    expect(open.has("a")).toBe(false);
    expect(open.has("d")).toBe(true);
    // Re-opening moves a key to the young end rather than leaving it to expire next.
    open.set("b", true);
    open.set("e", true);
    expect(open.has("b")).toBe(true);
    expect(open.has("c")).toBe(false);
  });
});

describe("the interface this replaces", () => {
  const source = readFileSync(join(import.meta.dir, "..", "ui", "app.ts"), "utf8");
  const style = readFileSync(join(import.meta.dir, "..", "ui", "style.css"), "utf8");

  test("nothing is still collapsed at 3600 or 5200 characters", () => {
    expect(source).not.toContain("3600 : 5200");
    expect(source).not.toContain("longMessageLimit");
    expect(source).toContain("longAnswer(");
  });

  test("the abstract is built from the message, and the preview says it is one", () => {
    expect(source).toContain("glanceNode(");
    expect(source).toContain("previewNode(");
    expect(source).toContain('t("previewTag")');
    // The old fallback printed 1,200 characters of the message under no label at all.
    expect(source).not.toContain("previewMarkdown(whole, 1200)");
  });

  test("the control is a disclosure, and it sits outside the hover group", () => {
    expect(source).toContain('toggle.setAttribute("aria-controls", bodyId)');
    expect(source).toContain('toggle.setAttribute("aria-expanded", String(expanded))');
    expect(style).toContain("#thread .m-meta > .r-more[aria-expanded=\"true\"] .r-more-chev");
  });

  test("opening does not move the message being read", () => {
    expect(source).toContain("const moved = mount.getBoundingClientRect().top - anchor");
    expect(source).toContain("options.scroller.scrollTop += moved");
  });

  test("the sources stay outside the mount, so expanding cannot lose them", () => {
    expect(source).toContain("const sources = sourceLine ? sourcesRow(sourceLine[0], row) : null");
    expect(source).toContain("if (sources) body.append(sources)");
  });

  test("a live card hides the older steps by an id-scoped rule, which is what the card's own rule loses to", () => {
    expect(style).toContain("#thread .activity .a-steps:not(.open) .a-step.a-deep");
  });

  test("reduced motion is honoured by every control this adds", () => {
    const block = style.slice(style.indexOf("@media (prefers-reduced-motion: reduce)", style.indexOf(".a-steps-toggle")));
    expect(block).toContain(".r-more-chev");
    expect(block).toContain(".a-chev");
  });
});
