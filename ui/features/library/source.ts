import type { ArticleClaim, ArticleDetail, ArticleUnderstanding, DataDescription, LibraryCard, LibraryView, SavedSource } from "../../../src/types";
import { copyToClipboard, markdown } from "../../markdown";
import { api } from "../../core/connection";
import { button, fileSize, h, iconButton, toast, tr, when, type Kid } from "../../core/dom";
import { action, confirmed, during, loaded, outside, type Loaded } from "../../core/kit";
import { go } from "../../core/router";
import { statusMark } from "../../core/status";
import { conversationOfTask, onMessage, readable, titleOf as talkTitle } from "../../core/store";
import { chip, scope, talkLink } from "./bits";
import { openEdit } from "./windows";
import { articleType, citation, joined, labelsOf, memoryText, noteOf, originText, paperSearchText, readingText, sourceStatus, titleOf } from "./words";

export type Card = Pick<LibraryCard, "topics" | "kind" | "summary">;
export type Mark = ReturnType<typeof labelsOf>[number];

/** What is saved and fits, with cards in the language on screen. */
export const findSources = (filter: Record<string, string>): Promise<LibraryView & { cards?: Record<string, Card> }> => api(`/v1/library?${new URLSearchParams({ ...filter, cards: tr("zh", "en") })}`);

export const chipsOf = (marks: Mark[], pick: (mark: Mark) => void): HTMLElement => h("div", "lib-chips", ...marks.map((mark) => chip(mark.tag ? `#${mark.label}` : mark.label, () => pick(mark))));

export interface Around {
  /** Narrows the list to one tag or topic. */
  pick(mark: Mark): void;
  /** The open source changed, and with it the row beside it. */
  changed(): Promise<unknown>;
  removed(): Promise<unknown>;
}

interface Found {
  item: SavedSource;
  card?: Card;
  article: ArticleDetail | null;
}
const address = (id: string) => `/v1/library/${encodeURIComponent(id)}`;

async function find(id: string): Promise<Found> {
  // The host has no address for one source alone, but its search covers ids.
  const { items, cards } = await findSources({ q: id });
  const item = items.find((entry) => entry.id === id);
  if (!item) throw new Error(tr("这条文献已经不在文献库里了。", "This source is no longer in the library."));
  const read = item.articleMetadata || item.articlePaper || item.articleEvidence?.length || item.articleUnderstanding;
  return { item, card: cards?.[id], article: read ? await api<ArticleDetail>(`${address(id)}/article`) : null };
}

type Fold = (key: string, title: string, open: boolean, ...kids: Kid[]) => HTMLElement;

export function openSource(host: HTMLElement, id: string, around: Around): Loaded {
  let task: ArticleDetail["understandingTask"] = null;
  const folds = new Map<string, boolean>();
  const fold: Fold = (key, title, open, ...kids) => {
    const node = h("details", "lib-fold", h("summary", "", title), h("div", "", ...kids));
    node.open = folds.get(key) ?? open;
    // What was unfolded stays so when the page is drawn again.
    node.ontoggle = () => folds.set(key, node.open);
    return node;
  };
  const view = loaded(host, () => find(id), (found) => {
    task = found.article?.understandingTask ?? null;
    return sourceNodes(found, around, fold);
  });
  const stop = onMessage((message) => {
    if (task && message?.type === "task" && message.task.id === task.id && message.task.status !== task.status) void view.reload();
  });
  return {
    reload: view.reload,
    destroy() {
      stop();
      view.destroy();
    },
  };
}

const facts = (rows: [string, Kid][]): HTMLElement => h("dl", "facts", ...rows.filter(([, value]) => value).flatMap(([name, value]) => [h("dt", "", name), h("dd", "", value)]));

function sourceNodes({ item, card, article }: Found, around: Around, fold: Fold): Kid[] {
  const title = titleOf(item);
  const note = noteOf(item.note, item.title ?? "", item.url);
  const cite = citation(item);
  const marks = labelsOf(item.tags, card?.topics);
  const paper = item.articlePaper ? article?.paper : null;
  const authors = paper?.authors.length ? paper.authors : (item.authors ?? []);
  const about = article?.metadata;
  return [
    h("header", "lib-title", h("h2", "", title), cite && h("p", "", cite), h("p", "", outside(item.url, item.url.replace(/^https?:\/\//, ""))), marks.length > 0 && chipsOf(marks, around.pick)),
    scope() !== "notify" && toolsOf(item, article, around),
    card?.summary && card.summary !== note && card.summary !== title && h("p", "lib-words", card.summary),
    note && note !== title && h("section", "group", h("h3", "", tr("我的笔记", "My note")), h("p", "lib-words lib-quote", note)),
    ...(article ? readingNodes(article, fold) : []),
    h(
      "section",
      "group",
      h("h3", "", tr("信息", "Details")),
      facts([
        [tr("类型", "Kind"), card?.kind],
        [tr("论文", "Paper"), paper?.title !== title && paper?.title],
        // The line under the title already names up to three.
        [tr("作者", "Authors"), authors.length > 3 && authors.join("; ")],
        [tr("刊物", "Published in"), paper && (paper.volume || paper.issue || paper.pages) && [paper.venue, paper.year, paper.volume, paper.issue, paper.pages].filter(Boolean).join(", ")],
        ["DOI", paper?.doi ?? item.doi],
        ["PMID", paper?.pmid],
        ["arXiv", paper?.arxiv],
        [tr("公众号", "Account"), about?.accountName && about.accountName + (about.accountAlias ? ` (${about.accountAlias})` : "")],
        [tr("文章作者", "Article by"), about?.author],
        [tr("发布", "Published"), about?.publishedAt],
        [tr("文章类型", "Article type"), about && articleType(about)],
        [tr("摘要", "Description"), about?.description],
        [tr("记忆", "Memory"), article?.memory && memoryText(article.memory.status)],
        [tr("来源", "Saved from"), h("span", "", originText(item), item.rootId && " · ", item.rootId && talkLink(item.rootId))],
        [tr("保存于", "Saved"), when(item.createdAt)],
        [tr("链接", "Link"), linkState(item)],
      ]),
    ),
  ];
}

function linkState(item: SavedSource): HTMLElement {
  const [tone, text] = sourceStatus(item);
  const code = item.httpStatus === null ? "" : `HTTP ${item.httpStatus}`;
  const seen = item.checkedAt ? joined([tr(`${when(item.checkedAt)} 检查`, `checked ${when(item.checkedAt)}`), code, item.contentType, item.bytes && fileSize(item.bytes)]) : "";
  return h(
    "div",
    "",
    h("span", tone && `status ${tone}`, text),
    seen && h("p", "hint", seen),
    item.checkError && item.checkError !== code && h("p", "form-error", item.checkError),
    item.status === "reachable" && h("p", "hint", tr("能打开，不代表内容支持某个论点。", "That it opens does not mean it supports a claim.")),
  );
}

interface ReadingHandoffOffer {
  code: string;
  expiresAt: number;
}

function toolsOf(item: SavedSource, article: ArticleDetail | null, { changed, removed }: Around): HTMLElement {
  const read = item.articleUnderstanding?.status;
  const again = iconButton("retry", tr("刷新", "Refresh"), () => void during(again, changed));
  const analyze = action(item.understandingTaskId ? "" : "primary", item.understandingTaskId ? tr("重新解读", "Analyze again") : tr("解读", "Analyze"), async () => {
    // A finished reading is only replaced when that is asked for.
    await api(`${address(item.id)}/article/understand`, { body: { effort: "standard", force: read === "complete" || read === "partial" } });
    toast(tr("已开始解读，进展会显示在这里。", "The analysis has started. Its progress shows here."));
    await changed();
  });
  analyze.title = tr("只读已保存的摘录，提取研究问题、结论、方法、数据、发现、局限和没有说明的地方。", "Reads only the saved excerpts for the question, conclusions, methods, data, findings, limits and gaps.");
  const check = action("", item.status === "unchecked" ? tr("检查链接", "Check link") : tr("重新检查", "Check again"), async () => {
    const after = await api<SavedSource>(`${address(item.id)}/check`, { body: {} });
    toast(sourceStatus(after)[1] + tr("。能打开不代表内容支持某个论点。", ". Opening is not the same as supporting a claim."));
    await changed();
  });
  check.title = tr("打开一次链接，只保存结果，不保存页面。", "Opens the link once and keeps the result, not the page.");
  // The reading belongs to this device. The person can deliberately lend it to one other device
  // with a short single-use code; the other device enters the code in Settings → Reading.
  const elsewhere = item.understandingTaskId ? action("", tr("在另一台设备继续", "Continue on another device"), async () => {
    const offer = await api<ReadingHandoffOffer>("/v1/readings/handoff", { body: { taskId: item.understandingTaskId } });
    const copied = await copyToClipboard(offer.code).catch(() => false);
    toast(copied
      ? tr(`接续码 ${offer.code} 已复制。请在另一台设备的“设置 → 内容读取”里输入，十分钟内有效。`, `Code ${offer.code} copied. Enter it on the other device under Settings → Reading within ten minutes.`)
      : tr(`接续码 ${offer.code}。请在另一台设备的“设置 → 内容读取”里输入，十分钟内有效。`, `Code ${offer.code}. Enter it on the other device under Settings → Reading within ten minutes.`));
  }, "copy") : null;
  return h(
    "div",
    "tools",
    !!item.articleEvidence?.length && analyze,
    elsewhere,
    scope() === "full" && check,
    button("", tr("编辑", "Edit"), () => openEdit(item, changed)),
    confirmed("danger", tr("移除", "Remove"), tr("再点一次移除", "Press again to remove"), async () => {
      await api(`${address(item.id)}/delete`, { body: {} });
      toast(tr("已从文献库移除。", "Removed from the library."));
      await removed();
    }),
    article && again,
  );
}

// ── the reading ──────────────────────────────────────────────────────────

const toTask = Object.assign((id: string) => go("open", id), { label: (id: string) => talkTitle(conversationOfTask(id)) });

function readingNodes({ understanding, understandingTask: task, evidence, content, recovery }: ArticleDetail, fold: Fold): Kid[] {
  const points = understanding ? pointNodes(understanding) : [];
  return [
    understanding?.briefText && h("section", "group", h("h3", "", tr("简报", "Brief")), markdown(understanding.briefText, toTask)),
    task && h("div", "lib-task", statusMark(task.status), task.statusReason && h("span", "hint", readable(task.statusReason)), talkLink(task.id, tr("打开解读任务", "Open the analysis"))),
    understanding && !points.length && h("p", "hint", readingText(understanding.status)),
    points.length > 0 && fold("points", joined([tr("逐项解读", "Point by point"), readingText(understanding!.status), understanding!.generatedAt && when(understanding!.generatedAt)]), !understanding!.briefText, ...points),
    !understanding && evidence.length > 0 && scope() !== "notify" && h("p", "hint", tr("正文摘录已保存。按“解读”可以提取研究问题、结论、方法、数据和没有说明的地方。", "Excerpts are saved. Analyze extracts the question, conclusions, methods, data and gaps.")),
    recovery && recovery.status !== "unneeded" && fold("paper", paperSearchText(recovery.status), recovery.status === "candidates", recovery.reason && h("p", "hint", recovery.reason), recovery.queries.length > 0 && h("p", "hint", tr("检索词：", "Searched for: ") + recovery.queries.join(" · ")), recovery.candidates.length > 0 && h("ul", "lib-points", ...recovery.candidates.map((paper) => h("li", "", outside(paper.url, paper.title), h("p", "hint", joined([citation(paper), paper.doi])))))),
    evidence.length > 0 && fold("evidence", tr(`证据摘录（${evidence.length}）`, `Evidence (${evidence.length})`), false, ...evidence.map((part) => h("section", "", h("h4", "", `${part.id} · ${part.section}`), h("p", "lib-words", part.text), /^https?:/i.test(part.sourceUrl) && h("p", "hint", outside(part.sourceUrl, tr("原文链接", "Source page")))))),
    content && fold("text", tr("已提取的正文", "Extracted text"), false, h("p", "lib-words", content)),
    !evidence.length && h("p", "hint", tr("没有保存到可读的正文。用“导入资料”再发一次并选择读取正文，就能提取。", "No readable text was saved. Import it again and choose to read its text.")),
  ];
}

const ids = (list: string[]): Kid => list.length > 0 && h("small", "lib-ids", list.map((id) => `[${id}]`).join(" "));
const claim = ({ text, evidenceIds }: ArticleClaim): HTMLElement => h("li", "", text, ids(evidenceIds));

function dataset({ name, source, sample, variables, availability, evidenceIds }: DataDescription): HTMLElement {
  const parts = [source && tr(`来源：${source}`, `Source: ${source}`), sample && tr(`样本：${sample}`, `Sample: ${sample}`), !!variables?.length && tr(`变量：${variables.join("、")}`, `Variables: ${variables.join(", ")}`), availability && tr(`获取方式：${availability}`, `Availability: ${availability}`)].filter(Boolean);
  return h("li", "", h("strong", "", name ?? tr("数据集", "Dataset")), ids(evidenceIds), parts.length > 0 && h("p", "", parts.join(tr("；", "; "))));
}

function pointNodes(read: ArticleUnderstanding): Kid[] {
  const stated: [string, HTMLElement[]][] = [
    [tr("研究问题", "Research question"), read.researchQuestion ? [claim({ text: read.researchQuestion, evidenceIds: read.researchQuestionEvidenceIds })] : []],
    [tr("结论", "Conclusions"), read.conclusions.map(claim)],
    [tr("方法", "Methods"), read.methods.map(claim)],
    [tr("数据", "Data"), read.data.map(dataset)],
    [tr("发现", "Findings"), read.findings.map(claim)],
    [tr("局限", "Limitations"), read.limitations.map(claim)],
  ];
  // Opinions are kept apart, and a source does not owe anyone an opinion.
  const views: [string, HTMLElement[]][] = [
    [tr("公众号作者的看法", "The WeChat author's view"), (read.wechatCommentary ?? []).map(claim)],
    [tr("VicBot 的看法", "VicBot's view"), (read.vicbotCommentary ?? []).map(claim)],
    [tr("证据里没有说明的", "Not stated in the evidence"), (read.gaps ?? []).map((gap) => h("li", "", gap))],
  ];
  const missing = stated.filter(([, points]) => !points.length).map(([title]) => title);
  const people: [string, Kid][] = [
    [tr("第一作者", "First author"), read.firstAuthor],
    [tr("通讯作者", "Corresponding authors"), read.correspondingAuthors?.join("; ")],
    [tr("第一单位", "First affiliation"), read.firstAffiliation],
  ];
  return [
    people.some(([, value]) => value) && facts(people),
    ...[...stated, ...views].filter(([, points]) => points.length).map(([title, points]) => h("section", "", h("h4", "", title), h("ul", "lib-points", ...points))),
    // One sentence for all that is absent, and only once the reading is over.
    (read.status === "complete" || read.status === "partial") && missing.length > 0 && h("p", "hint", tr(`提供的证据中没有提到：${missing.join("、")}。`, `Not stated in the supplied evidence: ${missing.join(", ").toLowerCase()}.`)),
    !!read.keywords?.length && h("p", "hint", tr(`关键词：${read.keywords.join("、")}`, `Keywords: ${read.keywords.join(", ")}`)),
  ].filter(Boolean);
}
