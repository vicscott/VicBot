import { beforeEach, expect, test } from "bun:test";
import { pauseReading, routeReading } from "../src/reading-flow";
import { intake } from "../src/engine/tasks";
import { queueWechatReading } from "../src/wechat-reading";
import { prepareArticleReading } from "../src/article-intake";
import { updateArticleSource } from "../src/library";
import { db, Store, useStore } from "../src/store";
import { seedTemplates } from "../src/templates";

const actor = { device: "local", scope: "standard" as const };
const url = "https://mp.weixin.qq.com/s/original";
const title = "Precision functional imaging in infants using multi-echo fMRI at 7T";
const doi = "10.1234/test";
beforeEach(() => { useStore(new Store(":memory:")); seedTemplates(); });
function setup(text: string) {
  const { id } = queueWechatReading(url, "研究解读", actor);
  const task = db().task(id)!;
  updateArticleSource(task.meta.articleSourceId!, {
    articlePaper: { title, doi, url: `https://doi.org/${doi}` },
    articleEvidence: [{ id: "e1", section: "body", sourceUrl: url, text: "公众号讨论了婴儿神经影像的多回波采集和精度问题。" }],
  });
  db().putAttachment({ id: "f1234567890", name: "paper.pdf", mime: "application/pdf", bytes: 1000, device: actor.device,
    sha256: "ab".repeat(32), status: "ready", text, pages: 2, textChars: text.length, textTruncated: false,
    error: null, taskId: null, rootId: null, createdAt: 1, updatedAt: 1 });
  pauseReading(task, "choice", "文献速览");
  routeReading("2", actor, () => true);
  pauseReading(db().task(id)!, "failed");
  routeReading("2", actor, () => true);
  return db().task(id)!;
}

test("explicit PDF update resumes the same reading without another fetch or preview", async () => {
  const task = setup(`${title}\nDOI ${doi}\nMethods\nSix infants were scanned during natural sleep with a multi-echo acquisition.`);
  intake("补充原文", { context: task.id, parallel: "client", attachments: ["f1234567890"] }, actor);
  const next = db().task(task.id)!;
  expect(next.meta.articleRequestId).not.toBe(task.meta.articleRequestId);
  expect(next.meta.articleSourceId).toBe(task.meta.articleSourceId);
  const result = await prepareArticleReading(next, { page: async () => { throw new Error("unexpected fetch"); } });
  expect(result.context.text).toContain("Six infants");
  expect(result.context.text).toContain("公众号讨论");
  expect(result.task.meta.previewRowId).toBe("");
  expect(result.task.meta.contentCoverage).toBe("paper-excerpts");
  expect(result.task.meta.articleDelivery).toBe("summarize");
  expect(db().tasks()).toHaveLength(1);
  expect(db().cards({open:true})).toHaveLength(0);
});

test("a conflicting DOI never claims the attachment or replaces a request", () => {
  const task = setup(`${title}\nDOI 10.1234/other\nReferences\n${doi}`);
  expect(() => intake("补充 PDF", { taskId: task.id, attachments: ["f1234567890"] }, actor)).toThrow("无法确认");
  expect(db().attachment("f1234567890")!.taskId).toBeNull();
  expect(db().task(task.id)!.meta.articleRequestId).toBe(task.meta.articleRequestId);
});
