import type { PaperCandidate, PaperLookupResult, SavedSource } from "../../../src/types";
import { api, ApiError, download } from "../../core/connection";
import { button, h, iconButton, moreButton, swap, toast, tr } from "../../core/dom";
import { action, during, loaded, outside, save } from "../../core/kit";
import { go, href } from "../../core/router";
import { data } from "../../core/store";
import { beside, capped, chip, narrow, onTyping, scope, searchBox, type Pane } from "./bits";
import { chipsOf, findSources, openSource, type Card, type Mark } from "./source";
import { openFileImport, openIntake, openOlderLinks } from "./windows";
import { saveCandidate } from "./save-candidate";
import { citation, count, hostOf, joined, labelsOf, lookupText, noteOf, providerName, sourceStatus, titleOf } from "./words";

/** More rows than this are slow to draw and nobody reads that far. The host makes cards for as many. */
const SHOWN = 200;

const exportAll = async (format: "bibtex" | "ris") => save(`vicbot-library.${format === "ris" ? "ris" : "bib"}`, await download(`/v1/library/export?format=${format}`));

export function sources(list: HTMLElement, detail: HTMLElement, top: () => void): Pane {
  const rights = scope();
  const write = rights !== "notify";
  let tag = "";

  // ── finding ────────────────────────────────────────────────────────────

  const box = searchBox(rights === "full" ? tr("DOI、标题、作者、关键词或公开链接", "DOI, title, author, keywords or public link") : write ? tr("搜索文献，或粘贴公开链接", "Search, or paste a public link") : tr("搜索文献", "Search sources"), 500);
  const words = () => box.value.trim();
  const look = button("", rights === "full" ? tr("查找论文", "Find paper") : tr("添加链接", "Add link"), () => {}, "search");
  look.type = "submit";
  const found = h("div", "lib-found");
  found.ariaLive = "polite";
  let turn = 0;
  const clearFound = () => {
    turn++;
    found.replaceChildren();
  };

  async function lookUp(): Promise<void> {
    if (!words()) {
      box.focus();
      return toast(tr("先输入 DOI、标题、作者、关键词或公开链接。", "Enter a DOI, a title, an author, keywords or a public link first."));
    }
    const mine = ++turn;
    found.replaceChildren(h("i", "ember"));
    try {
      const result = await api<PaperLookupResult>("/v1/library/lookup", { body: { query: words() } });
      // Typing on, or asking again, makes this answer an old one.
      if (mine === turn) drawFound(result);
    } catch (err) {
      if (mine !== turn) return;
      found.replaceChildren();
      if (err instanceof ApiError && err.status === 403) throw new Error(tr("这台设备只能添加普通的公开链接。按标题、作者、DOI 或 arXiv 查找需要完全权限的设备。", "This device can only add ordinary public links. Finding by title, author, DOI or arXiv needs a full-access device."));
      throw err;
    }
  }

  function drawFound(result: PaperLookupResult): void {
    swap(
      found,
      h("header", "", h("p", "hint", lookupText(result)), iconButton("close", tr("收起结果", "Close results"), clearFound)),
      result.candidates.length > 0 && h("ul", "", ...result.candidates.map((paper) => candidate(paper, result))),
      result.note ? h("p", "hint", result.note) : !result.candidates.length && h("p", "", tr("没有找到匹配的论文。", "No matching paper was found.")),
    );
  }

  function candidate(paper: PaperCandidate, result: PaperLookupResult): HTMLElement {
    const facts = new Set([result.exact && (paper.match === "doi" ? tr("DOI 完全一致", "Exact DOI") : tr("直接链接", "Direct link")), providerName(paper.provider), paper.doi && `doi:${paper.doi}`]);
    const saved = paper.savedId ? h("a", "btn small", tr("已在文献库，打开", "Already saved, open")) : null;
    if (saved) saved.href = href("library", "item", paper.savedId!);
    return h("li", "", h("strong", "", outside(paper.url, paper.title)), citation(paper) !== "" && h("p", "hint", citation(paper)), h("p", "hint", joined([...facts])), h("div", "tools", saved ?? action("small primary", tr("保存到文献库", "Save to library"), () => keep(paper, result))));
  }

  async function keep(paper: PaperCandidate, result: PaperLookupResult): Promise<void> {
    const mine = turn;
    const { url, doi } = paper;
    const { item, created, mergedBy } = await saveCandidate(paper);
    // Two catalogs often answer with the same work.
    for (const other of result.candidates) if (other.url === url || (doi && other.doi === doi)) other.savedId = item.id;
    if (mine === turn) drawFound(result);
    const name = titleOf(item);
    toast(created ? tr(`已保存“${name}”。`, `Saved “${name}”.`) : mergedBy === "doi" ? tr(`同一个 DOI 已经保存过：“${name}”。`, `Already saved under the same DOI: “${name}”.`) : tr("已经保存过，信息已合并。", "Already saved. The details were merged."));
    await rows.reload();
  }

  // ── the saved ones ─────────────────────────────────────────────────────

  const counted = h("p", "hint");
  counted.role = "status";
  const tags = h("div", "lib-pane");
  const host = h("div", "lib-pane");

  function pick(mark: Mark): void {
    if (mark.tag) tag = mark.label;
    else {
      tag = "";
      box.value = mark.label;
      clearFound();
    }
    top();
    // Pressed inside an open source on a phone, where the list is out of sight.
    if (narrow.matches) go("library");
    void rows.reload();
  }

  function row(item: SavedSource, card?: Card): HTMLElement {
    const title = titleOf(item);
    const link = Object.assign(h("a", "lib-name", title), { href: href("library", "item", item.id) });
    link.dataset.id = item.id;
    const [tone, state] = sourceStatus(item);
    const marks = labelsOf(item.tags, card?.topics);
    const brief = noteOf(item.note, item.title ?? "", item.url) || card?.summary;
    return h(
      "li",
      "lib-row",
      link,
      h("p", "", joined([citation(item) || hostOf(item.url), card?.kind, item.articleUnderstanding?.briefText && tr("已解读", "analyzed")])),
      brief && brief !== title && h("p", "lib-brief", brief),
      // Most links were never checked, and saying so on every row would only be noise.
      item.status !== "unchecked" && h("span", `status ${tone}`, state),
      marks.length > 0 && chipsOf(marks, pick),
    );
  }

  let filter: Record<string, string> = {};
  const rows = loaded(
    host,
    () => {
      filter = { ...(words() && { q: words() }), ...(tag && { tag }) };
      return findSources(filter);
    },
    ({ items, total, matched, cap, tags: known, cards }) => {
      counted.textContent = (filter.q || filter.tag ? tr(`${count(total)} 条中的 ${count(matched)} 条`, `${count(matched)} of ${count(total)}`) : tr(`已保存 ${count(total)} 条`, `${count(total)} saved`)) + (total >= cap ? tr(` · 已达上限 ${count(cap)} 条`, ` · full at ${count(cap)}`) : "");
      swap(
        tags,
        ...capped(
          h(
            "div",
            "lib-chips",
            tag && chip(`#${tag} ✕`, () => ((tag = ""), void rows.reload()), "", true),
            ...known.filter((entry) => entry.tag !== tag).map((entry) => chip(`#${entry.tag}`, () => pick({ label: entry.tag, tag: true }), String(entry.count))),
          ),
          8,
        ),
      );
      tags.hidden = !known.length && !tag;
      const shown = items.slice(0, SHOWN);
      opened.listed(shown[0]?.id);
      if (!shown.length) return h("div", "empty", h("p", "", total ? tr("没有符合条件的文献。", "No saved source fits.") : tr("还没有保存文献。", "Nothing is saved yet.")), !total && write && h("p", "", rights === "full" ? tr("在上面粘贴链接，或输入 DOI、标题、作者、关键词，再按“查找论文”。", "Paste a link above, or enter a DOI, a title, an author or keywords, then press Find paper.") : tr("在上面粘贴公开链接，再按“添加链接”。", "Paste a public link above, then press Add link.")));
      return [
        h("ul", "lines lib-rows", ...shown.map((item) => row(item, cards?.[item.id]))),
        items.length > shown.length && h("p", "hint", tr(`这里显示前 ${SHOWN} 条，共 ${count(items.length)} 条符合。用搜索或标签缩小范围；导出包含整个文献库。`, `The first ${SHOWN} of ${count(items.length)} are shown. Search or pick a tag to narrow them; an export has the whole library.`)),
      ];
    },
  );

  const refresh = () => Promise.all([rows.reload(), opened.reload()]);
  const opened = beside(list, detail, (id) =>
    openSource(detail, id, {
      pick,
      changed: refresh,
      removed() {
        opened.forget();
        go("library");
        return rows.reload();
      },
    }),
  );

  const search = h("form", "lib-search", box, write && look);
  search.role = "search";
  search.onsubmit = (event) => {
    event.preventDefault();
    if (write) void during(look, lookUp);
    else void rows.reload();
  };
  const settle = onTyping(box, () => void rows.reload());
  // What was found answers the words that were there before.
  box.addEventListener("input", clearFound);

  list.append(
    search,
    ...(write ? [h("p", "hint", rights === "full" ? tr("输入就会筛选已保存的文献；按“查找论文”去学术目录里找。", "Typing filters what is saved. Find paper asks the academic catalogs.") : tr("输入就会筛选已保存的文献。按 DOI 或标题查找论文需要完全权限的设备。", "Typing filters what is saved. Finding papers by DOI or title needs a full-access device."))] : []),
    found,
    h(
      "div",
      "lib-head",
      counted,
      write && data.meta?.capabilities.papers === true && button("small", tr("导入资料", "Import material"), () => openIntake(refresh), "plus"),
      moreButton(
        tr("更多", "More"),
        [
          // The host reads a file only for a device it trusts fully.
          rights === "full" && data.meta?.plugins.libraryImport && button("", tr("从 Zotero 或 EndNote 导入", "Import from Zotero or EndNote"), () => openFileImport(refresh), "file"),
          write && button("", tr("读取旧链接", "Read older links"), () => openOlderLinks(refresh), "link"),
          action("", tr("导出 .bib", "Export .bib"), () => exportAll("bibtex"), "download"),
          action("", tr("导出 .ris", "Export .ris"), () => exportAll("ris"), "download"),
        ].filter((item) => item instanceof HTMLButtonElement),
      ),
    ),
    tags,
    host,
  );

  return {
    show: opened.show,
    destroy() {
      settle();
      rows.destroy();
      opened.destroy();
    },
  };
}
