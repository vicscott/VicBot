import type { ImportResult } from "../../../src/library-import";
import type { LegacyReadingCandidate, LegacyReadingResult, LegacyReadingView } from "../../../src/reading-reprocess";
import type { ArticleRecovery, Effort, SavedSource, Task } from "../../../src/types";
import { api } from "../../core/connection";
import { button, h, toast, tr, type Kid } from "../../core/dom";
import { action, dialog, form, group, line, lines, loaded } from "../../core/kit";
import { href } from "../../core/router";
import { effortName } from "../thread/options";
import { talkLink } from "./bits";
import { canRead, linkText, split, titleOf } from "./words";

/** Runs once the library holds something new. */
type Done = () => Promise<unknown>;

/** A link inside a window leads to the page under it, so the window has to go. */
function windowed(cls: string, title: string, ...body: Kid[]): HTMLDialogElement {
  const node = dialog(title, ...body);
  node.classList.add(cls);
  node.addEventListener("click", (event) => (event.target as Element).closest('a[href^="#"]') && node.close());
  return node;
}

const sourceLink = (item: SavedSource) => Object.assign(h("a", "", titleOf(item)), { href: href("library", "item", item.id) });
const waiting = (text: string) => h("p", "hint", h("i", "ember"), ` ${text}`);

// ── editing ──────────────────────────────────────────────────────────────

export function openEdit(item: SavedSource, changed: Done): void {
  const own = item.libraryCardOverride?.topics?.join(", ") ?? "";
  const node = windowed(
    "lib-edit",
    tr("编辑文献", "Edit source"),
    h("p", "hint", item.url),
    form(
      [
        { name: "title", label: tr("标题", "Title"), value: item.title ?? "", maxLength: 300, optional: true },
        { name: "note", label: tr("我的笔记", "My note"), value: item.note, rows: 4, maxLength: 4000, placeholder: tr("为什么保存它", "Why you saved it"), optional: true },
        { name: "tags", label: tr("标签", "Tags"), value: item.tags.join(", "), maxLength: 300, hint: tr("用逗号分隔", "Separated by commas"), optional: true },
        { name: "topics", label: tr("主题", "Topics"), value: own, maxLength: 300, hint: tr("用逗号分隔；留空就由 VicBot 归类", "Separated by commas. Leave empty to let VicBot sort it"), optional: true },
        { name: "authors", label: tr("作者", "Authors"), value: (item.authors ?? []).join("; "), maxLength: 3000, hint: tr("用分号分隔", "Separated by semicolons"), optional: true },
        { name: "year", label: tr("年份", "Year"), value: item.year ? String(item.year) : "", maxLength: 4, optional: true },
        { name: "venue", label: tr("期刊或会议", "Journal or venue"), value: item.venue ?? "", maxLength: 300, optional: true },
        { name: "doi", label: "DOI", value: item.doi ?? "", maxLength: 300, optional: true },
      ],
      tr("保存修改", "Save changes"),
      async ({ title, note, tags, topics, authors, year, venue, doi }) => {
        const chosen = split(topics!, /[,，]/);
        if (chosen.length > 8 || chosen.some((topic) => topic.length > 100)) throw new Error(tr("主题最多 8 个，每个不超过 100 字。", "Use at most 8 topics of up to 100 characters each."));
        if (year && !/^\d{4}$/.test(year)) throw new Error(tr("年份填四位数字。", "Write the year with four digits."));
        await api(`/v1/library/${encodeURIComponent(item.id)}/update`, {
          // Topics that were not touched stay automatic.
          body: { title, note, tags: split(tags!, /[,，]/), ...(topics === own ? {} : { topics: chosen }), authors: split(authors!, /[;；]/), year: year || null, venue: venue || null, doi: doi || null },
        });
        node.close();
        toast(tr("修改已保存。", "Changes saved."));
        await changed();
      },
    ),
  );
}

// ── one text or link ─────────────────────────────────────────────────────

interface Intake {
  item: SavedSource;
  created: boolean;
  lookupNote: string | null;
  matches: { item: SavedSource; excerpt: string }[];
  notes: { note: { key: string; subject: string }; excerpt: string; ord: number; chunks: number }[];
  task: Task | null;
  article?: { url: string; fetched: boolean } | null;
  understandingTask?: Task | null;
  recoveryStatus?: ArticleRecovery["status"] | null;
}

function intakeNodes({ item, created, article, recoveryStatus, lookupNote, matches, notes, task, understandingTask }: Intake): Kid[] {
  return [
    h(
      "div",
      "",
      h("p", "", created ? tr("已保存到文献库：", "Saved to the library: ") : tr("文献库里已经有这条，原来的笔记保留着：", "Already in the library, and its note was kept: "), sourceLink(item)),
      article && article.url !== item.url && h("p", "hint", article.url),
      article && !article.fetched && h("p", "hint", tr("只保存了公众号卡片上的信息。", "Only the details on the WeChat card were saved.")),
      recoveryStatus === "candidates" && h("p", "hint", tr("找到几篇可能的论文，打开这条文献就能看到。", "Possible papers were found. Open the source to see them.")),
      lookupNote && h("p", "hint", lookupNote),
      article?.fetched && !understandingTask && h("p", "hint", tr("文章信息已保存，暂时没有可以解读的正文。", "The article details are saved, but there is no text to analyze.")),
    ),
    (task || understandingTask) && h("div", "tools", task && talkLink(task.id, tr("打开论文简报", "Open the briefing")), understandingTask && talkLink(understandingTask.id, tr("打开文章解读", "Open the article analysis"))),
    matches.length > 0 && group(tr(`相关文献（${matches.length}）`, `Related sources (${matches.length})`), "", lines(...matches.map((match) => line(sourceLink(match.item), match.excerpt)))),
    notes.length > 0 && group(tr(`相关记忆（${notes.length}）`, `Related memories (${notes.length})`), "", lines(...notes.map(({ note, excerpt, ord, chunks }) => line(`${note.key} [${note.subject}]${chunks > 0 ? ` · ${ord + 1}/${chunks}` : ""}`, excerpt)))),
  ];
}

export function openIntake(done: Done): void {
  const outcome = h("div", "lib-outcome");
  outcome.role = "status";
  const only = button("", tr("仅保存", "Save only"), () => {});
  only.type = "submit";
  let brief = true;
  const fields = form(
    [
      { name: "text", label: tr("内容", "Material"), rows: 4, maxLength: 8000, placeholder: tr("粘贴论文链接、DOI 或微信转发内容", "Paste a paper link, a DOI or a forwarded WeChat post") },
      { name: "read", label: tr("遇到公众号文章", "For a WeChat article"), options: [["card", tr("只保存卡片信息", "Save the card details only")], ["text", tr("读取正文", "Read its text")]] },
      { name: "effort", label: tr("解读力度", "Depth"), value: "standard", options: (["quick", "standard", "deep"] satisfies Effort[]).map((effort) => [effort, effortName(effort)]) },
    ],
    tr("保存并解读", "Save and analyze"),
    async ({ text, read, effort }) => {
      outcome.replaceChildren(waiting(brief ? tr("正在保存、查找相关资料并准备解读…", "Saving, finding related material and preparing the analysis…") : tr("正在保存并查找相关资料…", "Saving and finding related material…")));
      try {
        const result = await api<Intake>("/v1/papers", { body: { text, effort, brief, read: read === "text" } });
        words.value = "";
        outcome.replaceChildren(...intakeNodes(result).filter((node): node is Node => node instanceof Node));
      } catch (err) {
        outcome.replaceChildren();
        throw err;
      }
      await done();
    },
    only,
  );
  const words = fields.elements.namedItem("text") as HTMLTextAreaElement;
  words.autofocus = true;
  // Known before the form sends, and never set by a press that the browser refused.
  fields.addEventListener("submit", (event) => (brief = event.submitter !== only), true);
  fields.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    fields.requestSubmit();
  });
  windowed("lib-large", tr("导入资料", "Import material"), fields, outcome);
}

// ── a reference manager's export ─────────────────────────────────────────

export function openFileImport(done: Done): void {
  const pick = Object.assign(h("input", "field"), { type: "file", accept: ".json,.sqlite,.xml,.ris,.enw,.txt" });
  const outcome = h("div", "lib-outcome");
  outcome.role = "status";
  windowed(
    "lib-import",
    tr("从 Zotero 或 EndNote 导入", "Import from Zotero or EndNote"),
    h("p", "hint", tr("可以用 zotero.sqlite、Zotero JSON、EndNote XML 或 RIS。只保存有 DOI 或链接的条目，重复的会合并。文件只在主机上读取，不会发到别处。", "Use zotero.sqlite, Zotero JSON, EndNote XML or RIS. Only entries with a DOI or a link are saved, and duplicates merge. The file is read on the host and sent nowhere else.")),
    h("label", "", h("span", "", tr("导出文件", "Export file")), pick),
    outcome,
    h(
      "footer",
      "",
      action("primary", tr("导入", "Import"), async () => {
        const file = pick.files?.[0];
        if (!file) return void outcome.replaceChildren(h("p", "hint", tr("先选择一个导出文件。", "Choose an export file first.")));
        outcome.replaceChildren(waiting(tr("正在导入…", "Importing…")));
        try {
          const { imported, merged, skipped, errors } = await api<ImportResult>(`/v1/library/import?name=${encodeURIComponent(file.name)}`, { body: file, headers: { "content-type": "application/octet-stream" } });
          outcome.replaceChildren(h("p", "", tr(`新增 ${imported} 条，合并 ${merged} 条，跳过 ${skipped} 条。`, `${imported} new, ${merged} merged, ${skipped} skipped.`)), ...errors.slice(0, 1).map((error) => h("p", "form-error", error)));
          pick.value = "";
        } catch (err) {
          outcome.replaceChildren();
          throw err;
        }
        await done();
      }),
    ),
  );
}

// ── links saved before they could be read ────────────────────────────────

/** The host takes no more than this in one request. */
const AT_ONCE = 50;

export function openOlderLinks(done: Done): void {
  const picked = new Set<string>();
  const list = h("div");
  const outcome = h("p", "hint");
  outcome.role = "status";
  const run = action("primary", "", async () => {
    const { started, retried, reused, skipped } = await api<LegacyReadingResult>("/v1/library/reprocess", { body: { ids: [...picked] } });
    outcome.textContent = tr(`开始读取 ${started} 条，重试 ${retried} 条，沿用已有任务 ${reused} 条，跳过 ${skipped} 条。`, `${started} started, ${retried} tried again, ${reused} already under way, ${skipped} skipped.`);
    await Promise.all([view.reload(), done()]);
  });
  const fit = () => {
    const full = picked.size >= AT_ONCE;
    run.disabled = !picked.size;
    run.querySelector("span")!.textContent = tr(`读取所选（${picked.size}）`, `Read selected (${picked.size})`);
    for (const box of list.querySelectorAll("input")) box.disabled = !box.dataset.ready || (full && !box.checked);
    if (full) outcome.textContent = tr(`一次最多 ${AT_ONCE} 条，先读完这些再选。`, `At most ${AT_ONCE} at a time. Read these first, then pick more.`);
  };
  const row = (item: LegacyReadingCandidate): HTMLElement => {
    const box = h("input");
    box.type = "checkbox";
    if (canRead(item)) box.dataset.ready = "1";
    box.onchange = () => {
      if (box.checked) picked.add(item.sourceId);
      else picked.delete(item.sourceId);
      outcome.textContent = "";
      fit();
    };
    return h("li", "", h("label", "", box, h("span", "", item.title, h("small", "", linkText(item)))), item.taskId && talkLink(item.taskId, tr("打开任务", "Open the task")));
  };
  const node = windowed(
    "lib-large",
    tr("读取旧链接", "Read older links"),
    h("p", "hint", tr("这些文献只存了链接，还没有读过正文。勾选后 VicBot 会逐条读取；已经在读的不会重复开始。", "Only the links of these sources are saved, not their text. VicBot reads the ones you pick, and never starts the same one twice.")),
    list,
    outcome,
    h("footer", "", run),
  );
  const view = loaded(list, () => api<LegacyReadingView>("/v1/library/reprocess"), ({ items, total }) => {
    picked.clear();
    queueMicrotask(fit);
    if (!items.length) return h("p", "", tr("没有需要读取的旧链接。", "No older links are left to read."));
    return [h("ul", "lib-pick", ...items.map(row)), total > items.length && h("p", "hint", tr(`这里是最早的 ${items.length} 条，共 ${total} 条；读完一批后会接着显示后面的。`, `These are the oldest ${items.length} of ${total}. The next ones appear as these are read.`))];
  });
  fit();
  node.addEventListener("close", view.destroy);
}
