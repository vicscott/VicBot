import { describe, expect, test } from "bun:test";
import { parseReadingReply, readingAction, readingOptions, readingPrompt } from "../src/reading-choice";

const title = "7 T 婴儿脑功能图谱";
const taskId = "t0123456789";
const replyHint = `回复数字或选项名；多个任务同时进行时，回复「#${taskId} 1」按任务号定向本条。`;

describe("readingOptions", () => {
  test("choice asks whether to remember or read deeper", () => {
    expect(readingOptions("choice", false)).toEqual([
      { id: "remember", label: "到此为止，进入记忆" },
      { id: "deep", label: "深入解读" },
    ]);
  });

  test("failed offers search, self-upload and stop, plus the abstract only when one exists", () => {
    expect(readingOptions("failed", true)).toEqual([
      { id: "retry", label: "继续搜索" },
      { id: "upload", label: "自己上传论文" },
      { id: "stop", label: "停止" },
      { id: "abstract", label: "仅解读摘要" },
    ]);
    expect(readingOptions("failed", false)).toEqual([
      { id: "retry", label: "继续搜索" },
      { id: "upload", label: "自己上传论文" },
      { id: "stop", label: "停止" },
    ]);
  });

  test("failed appends the institution action without renumbering the existing options", () => {
    expect(readingOptions("failed", false, true)).toEqual([
      { id: "retry", label: "继续搜索" },
      { id: "upload", label: "自己上传论文" },
      { id: "stop", label: "停止" },
      { id: "institution", label: "机构登录获取全文" },
    ]);
    expect(readingOptions("failed", true, true)).toEqual([
      { id: "retry", label: "继续搜索" },
      { id: "upload", label: "自己上传论文" },
      { id: "stop", label: "停止" },
      { id: "abstract", label: "仅解读摘要" },
      { id: "institution", label: "机构登录获取全文" },
    ]);
    expect(readingOptions("failed", true, false)).toHaveLength(4);
  });

  test("login offers the paired confirmation and cancellation only", () => {
    expect(readingOptions("login", false)).toEqual([
      { id: "confirmed", label: "已登录，继续获取全文" },
      { id: "cancel-login", label: "取消登录，返回获取选项" },
    ]);
    expect(readingOptions("login", true, true)).toEqual(readingOptions("login", false));
  });

  test("upload asks only whether to keep searching or stop", () => {
    const expected: ReturnType<typeof readingOptions> = [
      { id: "retry", label: "继续搜索" },
      { id: "stop", label: "停止" },
    ];
    expect(readingOptions("upload", false)).toEqual(expected);
    expect(readingOptions("upload", true)).toEqual(expected);
  });
});

describe("parseReadingReply", () => {
  test("accepts one strict digit from 1 to 4 after trimming", () => {
    for (const answer of ["1", "2", "3", "4"]) {
      expect(parseReadingReply(`  ${answer}\n`)).toEqual({ target: null, answer });
    }
  });

  test("accepts the fifth institution number but not loose numbers, prose or digits outside the protocol", () => {
    expect(parseReadingReply("5")).toEqual({ target: null, answer: "5" });
    for (const text of ["", "   ", "0", "6", "12", "1 2", "第2个", "2.", "２", "选 2"]) {
      expect(parseReadingReply(text)).toBeNull();
    }
  });

  test("accepts the button labels and their listed short names", () => {
    const answers = [
      "到此为止，进入记忆",
      "深入解读论文原文",
      "进入记忆",
      "深入解读",
      "继续搜索",
      "自己上传论文",
      "上传论文",
      "停止",
      "仅解读摘要",
      "机构登录",
      "通过机构登录获取全文",
      "机构登录获取全文",
      "已登录，继续获取全文",
      "取消登录，返回获取选项",
    ];
    for (const answer of answers) {
      expect(parseReadingReply(answer)).toEqual({ target: null, answer });
    }
  });

  test("rejects a label with extra words", () => {
    for (const text of ["好的", "深入解读一下", "请停止", "2 深入解读", "上传论文。"]) {
      expect(parseReadingReply(text)).toBeNull();
    }
  });

  test("takes an optional task id prefix without changing the answer", () => {
    expect(parseReadingReply("#t0123456789 2")).toEqual({ target: "t0123456789", answer: "2" });
    expect(parseReadingReply("  #t0123456789   深入解读  ")).toEqual({ target: "t0123456789", answer: "深入解读" });
    expect(parseReadingReply("#t0123456789\n4")).toEqual({ target: "t0123456789", answer: "4" });
  });

  test("rejects a malformed or incomplete task id prefix", () => {
    for (const text of ["#t012 2", "#t0123456789", "#t0123456789abc 2", "#t0123456789 6", "#x0123456789 2"]) {
      expect(parseReadingReply(text)).toBeNull();
    }
  });
});

describe("readingAction", () => {
  test("maps numbers by the options offered at the stage", () => {
    expect(readingAction("choice", false, "1")).toBe("remember");
    expect(readingAction("choice", false, "2")).toBe("deep");
    expect(readingAction("failed", false, "1")).toBe("retry");
    expect(readingAction("failed", false, "2")).toBe("upload");
    expect(readingAction("failed", false, "3")).toBe("stop");
    expect(readingAction("failed", true, "4")).toBe("abstract");
    expect(readingAction("failed", false, "4")).toBeNull();
    expect(readingAction("failed", false, "4", true)).toBe("institution");
    expect(readingAction("failed", true, "4", true)).toBe("abstract");
    expect(readingAction("failed", true, "5", true)).toBe("institution");
    expect(readingAction("failed", true, "5")).toBeNull();
    expect(readingAction("failed", false, "5", true)).toBeNull();
    expect(readingAction("login", false, "1")).toBe("confirmed");
    expect(readingAction("login", false, "2")).toBe("cancel-login");
    expect(readingAction("login", false, "3")).toBeNull();
    expect(readingAction("upload", false, "1")).toBe("retry");
    expect(readingAction("upload", false, "2")).toBe("stop");
    expect(readingAction("upload", false, "3")).toBeNull();
  });

  test("maps option ids and Chinese names only when the stage offers them", () => {
    expect(readingAction("choice", false, "remember")).toBe("remember");
    expect(readingAction("choice", false, "deep")).toBe("deep");
    expect(readingAction("choice", false, "到此为止，进入记忆")).toBe("remember");
    expect(readingAction("choice", false, "到此为止")).toBeNull();
    expect(readingAction("choice", false, "进入记忆")).toBe("remember");
    expect(readingAction("choice", false, "深入解读")).toBe("deep");
    expect(readingAction("failed", true, "自己上传论文")).toBe("upload");
    expect(readingAction("failed", true, "上传论文")).toBe("upload");
    expect(readingAction("failed", true, "停止")).toBe("stop");
    expect(readingAction("failed", true, "仅解读摘要")).toBe("abstract");
    expect(readingAction("failed", true, "abstract")).toBe("abstract");
    expect(readingAction("failed", false, "abstract")).toBeNull();
    expect(readingAction("failed", true, "机构登录", true)).toBe("institution");
    expect(readingAction("failed", true, "通过机构登录获取全文", true)).toBe("institution");
    expect(readingAction("failed", true, "机构登录", false)).toBeNull();
    expect(readingAction("login", false, "已登录，继续获取全文")).toBe("confirmed");
    expect(readingAction("login", false, "取消登录")).toBe("cancel-login");
    expect(readingAction("choice", true, "abstract")).toBeNull();
    expect(readingAction("upload", false, "upload")).toBeNull();
    expect(readingAction("upload", false, "deep")).toBeNull();
  });

  test("trims an answer and rejects unknown or out-of-range input", () => {
    expect(readingAction("failed", true, " 4 ")).toBe("abstract");
    expect(readingAction("failed", true, " 继续搜索 ")).toBe("retry");
    expect(readingAction("failed", true, "5")).toBeNull();
    expect(readingAction("failed", true, "0")).toBeNull();
    expect(readingAction("failed", true, "深入")).toBeNull();
    expect(readingAction("failed", true, "")).toBeNull();
  });
});

describe("readingPrompt", () => {
  test("choice prompt lists numbered options, the title and task targeting", () => {
    expect(readingPrompt("choice", false, title, taskId)).toBe([
      `《${title}》`,
      "要我记住这篇文章，还是继续深入解读？",
      "1 到此为止，进入记忆",
      "2 深入解读",
      replyHint,
    ].join("\n"));
  });

  test("failed prompt says the full text was not obtained and hides abstract when unavailable", () => {
    expect(readingPrompt("failed", true, title, taskId)).toBe([
      `《${title}》`,
      "未获取全文。",
      "1 继续搜索",
      "2 自己上传论文",
      "3 停止",
      "4 仅解读摘要",
      replyHint,
    ].join("\n"));
    expect(readingPrompt("failed", false, title, taskId)).toBe([
      `《${title}》`,
      "未获取全文。",
      "1 继续搜索",
      "2 自己上传论文",
      "3 停止",
      replyHint,
    ].join("\n"));
  });

  test("failed prompt appends institution when eligible and login prompt asks for card confirmation", () => {
    expect(readingPrompt("failed", false, title, taskId, true)).toBe([
      `《${title}》`,
      "未获取全文。",
      "1 继续搜索",
      "2 自己上传论文",
      "3 停止",
      "4 机构登录获取全文",
      replyHint,
    ].join("\n"));
    const login = readingPrompt("login", false, title, taskId);
    expect(login).toContain("1 已登录，继续获取全文");
    expect(login).toContain("2 取消登录，返回获取选项");
    expect(login).toContain("不会自动读取页面");
  });

  test("upload prompt tells the person where and how to supplement the PDF", () => {
    const prompt = readingPrompt("upload", false, title, taskId);
    expect(prompt).toBe([
      `《${title}》`,
      "请在原客户端会话中上传 PDF，并发送「补充原文」。",
      "1 继续搜索",
      "2 停止",
      replyHint,
    ].join("\n"));
    expect(prompt).toContain("原客户端会话");
    expect(prompt).toContain("上传 PDF");
    expect(prompt).toContain("补充原文");
  });

  test("the targeting example in the prompt parses back to the task and its answer", () => {
    const example = `#${taskId} 1`;
    expect(readingPrompt("choice", false, title, taskId)).toContain(`「${example}」`);
    const parsed = parseReadingReply(example);
    expect(parsed).toEqual({ target: taskId, answer: "1" });
    expect(readingAction("choice", false, parsed!.answer)).toBe("remember");
  });
});

describe("content-type follow-ups", () => {
  test("a practical reading labels the second choice for its own content type", () => {
    expect(readingOptions("choice", false, false, "tutorial")).toEqual([
      { id: "remember", label: "到此为止，进入记忆" },
      { id: "deep", label: "整理操作步骤" },
    ]);
    expect(readingOptions("choice", false, false, "notice")[1]).toEqual({ id: "deep", label: "整理截止与材料" });
    expect(readingOptions("choice", false, false, "paper")[1]).toEqual({ id: "deep", label: "深入解读" });
  });

  test("the card label and the text reply resolve to the same deep action", () => {
    expect(readingAction("choice", false, "整理操作步骤", false, "tutorial")).toBe("deep");
    expect(readingAction("choice", false, "整理操作步骤")).toBeNull();
    expect(readingAction("choice", false, "2", false, "tutorial")).toBe("deep");
    expect(parseReadingReply("整理操作步骤", ["整理操作步骤"])).toEqual({ target: null, answer: "整理操作步骤" });
    expect(parseReadingReply("整理操作步骤")).toBeNull();
  });

  test("the prompt states the practical form without pretending it is a paper", () => {
    const prompt = readingPrompt("choice", false, title, taskId, false, "tutorial");
    expect(prompt).toContain("要我记住这篇内容，还是继续按内容类型处理？");
    expect(prompt).toContain("2 整理操作步骤");
    expect(prompt).not.toContain("深入解读");
  });
});
