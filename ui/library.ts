import type { ArticleClaim, ArticleDetail, ArticleEvidence, ArticleMemoryStatus, ArticleRecovery, ArticleUnderstanding, DataDescription, LibraryView, PaperCandidate, PaperLookupParsed, PaperLookupResult, SavedSource, Task } from "../src/types";
import { getLang, t } from "./i18n";
import type { PanelDialog } from "./panel";
import { onPluginsChange, pluginOn } from "./plugins";

type MakeElement = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => HTMLElementTagNameMap[K];
type LibraryApi = <T>(path: string, body?: unknown) => Promise<T>;
type AuthFetch = (path: string, init?: RequestInit) => Promise<Response>;

export interface LibraryElements {
  /** Sidebar shortcut to this page; the page itself is one of the Settings pages. */
  libraryBtn: HTMLButtonElement;
  libraryImportBtn: HTMLButtonElement;
  paper: HTMLDialogElement;
  paperFormEl: HTMLFormElement;
  paperText: HTMLTextAreaElement;
  paperEffort: HTMLSelectElement;
  paperRead: HTMLInputElement;
  paperBrief: HTMLButtonElement;
  paperSaveOnly: HTMLButtonElement;
  paperClose: HTMLButtonElement;
  paperMsg: HTMLElement;
  paperResult: HTMLElement;
  libraryFormEl: HTMLFormElement;
  libraryQ: HTMLInputElement;
  librarySearch: HTMLButtonElement;
  libraryInterpret: HTMLElement;
  libraryCandidates: HTMLElement;
  libraryTags: HTMLElement;
  libraryBulk: HTMLDetailsElement;
  libraryBulkFile: HTMLInputElement;
  libraryBulkRun: HTMLButtonElement;
  libraryBulkMsg: HTMLElement;
  libraryList: HTMLUListElement;
  libraryMsg: HTMLElement;
  libraryForm: HTMLElement;
  libraryUrl: HTMLInputElement;
  libraryTitle: HTMLInputElement;
  libraryNote: HTMLTextAreaElement;
  libraryTagsInput: HTMLInputElement;
  libraryAuthors: HTMLInputElement;
  libraryYear: HTMLInputElement;
  libraryVenue: HTMLInputElement;
  libraryDoi: HTMLInputElement;
  librarySave: HTMLButtonElement;
  libraryCancelEdit: HTMLButtonElement;
  libraryExportBib: HTMLButtonElement;
  libraryExportRis: HTMLButtonElement;
}

export interface LibraryState {
  meta: { you: { scope: string } } | null;
  library: LibraryView | null;
  libraryTag: string | null;
  libraryEditing: string | null;
  libraryLookup: PaperLookupResult | null;
}

export interface LibraryDeps {
  els: LibraryElements;
  /** The Settings page this module fills, used exactly like the dialog it used to be. */
  panel: PanelDialog;
  state: LibraryState;
  h: MakeElement;
  api: LibraryApi;
  authFetch: AuthFetch;
  setPanelError: (el: HTMLElement, err: unknown) => void;
  safeHttpUrl: (raw: string) => string | null;
  k: (n: number) => string;
  openConversation: (id: string) => void;
  rootId: (taskId: string) => string;
  markdown: (text: string, onTask?: (id: string) => void) => HTMLElement;
}

let openSavedSource: ((id: string) => void) | null = null;

/** The intake labels ("Title: …", "WeChat article: …") older forwarded rows stored as their note. */
const NOTE_LABEL = /^(?:title|wechat article|article|url|link|标题|公众号文章|文章|链接)\s*[:：]\s*/i;

/** Page text is saved as evidence; it is not something the person wrote. */
const EXCERPT_LABEL = /^article excerpt \(page text, unverified\)[:：]?$/i;

/**
 * Chinese for this page's own sentences, keyed by the English text the code writes.
 *
 * One source of truth per message: a sentence with no entry stays English, so a missed translation
 * is visible instead of silently becoming an empty label.
 */
const LIB_ZH: Record<string, string> = {
  // retrieval status and provenance
  "not checked": "未检查",
  reachable: "可访问",
  "reachable {code}": "可访问 {code}",
  failed: "失败",
  "failed {code}": "失败 {code}",
  "reachable · no readable text": "可访问 · 无可读正文",
  "blocked by policy": "被策略拦截",
  "saved manually": "手动保存",
  "cited in an answer": "在回答中被引用",
  "reported fetch (unverified)": "执行端报告的抓取（未验证）",
  "seen in the source ledger": "在来源台账中看到",
  "from #{id}": "来自 #{id}",
  "Direct URL": "直接链接",
  // lookup interpretation
  "A public URL; no catalog request was made": "公开链接；未检索学术目录",
  "Title search: “{title}”": "标题检索：“{title}”",
  "Title search: “{title}” by {author}": "标题检索：“{title}”，作者 {author}",
  "Works by {author}": "{author} 的著作",
  "Works by {author} in {year}": "{author} 在 {year} 年的著作",
  "Keyword search: {terms}": "关键词检索：{terms}",
  "by {author}": "作者 {author}",
  "Topic search: “{topic}”": "主题检索：“{topic}”",
  "Topic search: “{topic}” ({year})": "主题检索：“{topic}”（{year}）",
  "best match — confirm before saving": "最匹配的一条 — 保存前请确认",
  "candidate matches — confirm before saving": "候选结果 — 保存前请确认",
  "exact identifier": "精确标识",
  "direct link": "直接链接",
  "No matching paper was found.": "没有找到匹配的论文。",
  // candidates
  "Exact DOI": "精确 DOI",
  "Direct link": "直接链接",
  Saved: "已保存",
  "Save to library": "保存到知识库",
  "Already in your library.": "知识库中已有。",
  "Read-only device.": "只读设备。",
  "Enter a DOI, title, author, keywords or public URL.": "请输入 DOI、标题、作者、关键词或公开链接。",
  "Finding…": "正在查找…",
  "Looking up the paper…": "正在检索这篇论文…",
  "Exact identifier found. Save it to the library.": "找到精确标识，保存即可入库。",
  "Confirm this is the paper you meant before saving.": "保存前请确认这就是你要的论文。",
  "Saving…": "正在保存…",
  "Saved “{title}”.": "已保存“{title}”。",
  "Already saved under the same DOI: “{title}”.": "相同 DOI 已保存：“{title}”。",
  "Already saved; merged the fields.": "已保存过，已合并字段。",
  // rows and actions
  "Save changes": "保存修改",
  Edit: "编辑",
  Remove: "移除",
  "Read article": "读取正文",
  "Reading…": "正在读取…",
  "Refresh article": "刷新正文",
  "Loading the saved article evidence…": "正在加载已保存的正文证据…",
  Understand: "解读",
  "Understand again": "重新解读",
  "Check link": "检查链接",
  "Check again": "重新检查",
  "checked {when}": "检查于 {when}",
  "Structured brief": "结构化简报",
  "Article metadata & understanding": "文章元数据与解读",
  // article panel
  "Research question": "研究问题",
  Conclusions: "结论",
  Methods: "方法",
  Findings: "发现",
  Limitations: "局限",
  Data: "数据",
  "WeChat commentary": "公众号评论",
  "VicBot commentary": "VicBot 评论",
  "Not stated in the evidence": "证据中未提及",
  "Not stated in the supplied evidence.": "提供的证据中未提及。",
  "No dataset or data source was stated in the supplied evidence.": "提供的证据中未说明数据集或数据来源。",
  Dataset: "数据集",
  "Source article": "原文链接",
  "Extracted article text": "已提取的正文",
  "No readable page evidence was stored. Re-forward with Read WeChat page enabled to extract it.": "没有保存到可读的正文证据。重新转发时勾选“读取公众号正文”即可提取。",
  "Open understanding": "打开解读",
  "Understanding: {status}": "解读：{status}",
  "Understanding {id}: {status}": "解读 {id}：{status}",
  "Understanding {id} started ({status}).": "已开始解读 {id}（{status}）。",
  "Paper search: {status}": "论文检索：{status}",
  "Queries: {list}": "检索词：{list}",
  "Keywords: {list}": "关键词：{list}",
  "First author: {value}": "第一作者：{value}",
  "Corresponding authors: {value}": "通讯作者：{value}",
  "First affiliation: {value}": "第一单位：{value}",
  "Account: {value}": "账号：{value}",
  "Author: {value}": "作者：{value}",
  "Published: {value}": "发布：{value}",
  "Source: {value}": "来源：{value}",
  "Sample: {value}": "样本：{value}",
  "Variables: {value}": "变量：{value}",
  "Availability: {value}": "可获取性：{value}",
  "Type: {type} · forwarded card only": "类型：{type} · 仅转发的卡片",
  "Type: {type} · page extracted": "类型：{type} · 已提取页面",
  "Evidence saved. Choose Understand to extract the research question, conclusions, methods, data and gaps.": "证据已保存。点“解读”可提取研究问题、结论、方法、数据与空白。",
  "Starting article understanding from the saved evidence…": "正在从已保存的证据开始解读…",
  "Starting…": "正在启动…",
  "{count} saved evidence excerpt": "{count} 条已保存证据摘录",
  "{count} saved evidence excerpts": "{count} 条已保存证据摘录",
  // list, empty states, messages
  "{count} saved": "已保存 {count} 条",
  "{matched} of {total} saved": "{total} 条中 {matched} 条",
  " · full at {cap}": " · 已达上限 {cap}",
  "Showing the first {shown} of {total} matches. Search or pick a tag to narrow; export carries the whole library.": "显示前 {shown} 条（共 {total} 条匹配）。可用检索或标签缩小范围；导出包含整个知识库。",
  "No saved sources match this search.": "没有符合这次检索的已存资料。",
  "No saved sources yet. Paste a URL or enter a DOI, title, author or keywords above and choose Find paper.": "还没有已存资料。在上方粘贴链接，或输入 DOI、标题、作者或关键词，然后点“查找论文”。",
  "This saved source is no longer available.": "这条已存资料已不存在。",
  "Clear the tag filter": "清除标签筛选",
  "Removed from the library.": "已从知识库移除。",
  "Saved changes.": "修改已保存。",
  "Remove “{title}” from the saved library?": "要从知识库移除“{title}”吗？",
  "Checking…": "正在检查…",
  "Fetching once with the guarded fetcher. Only the result is stored.": "用受控抓取器读取一次，只保存结果。",
  "Fetch once with the guarded fetcher; stores the result, not the page.": "用受控抓取器抓取一次，只保存结果，不保存页面。",
  "Read only the saved excerpts and extract the research question, conclusions, methods, data, findings, limitations and gaps.": "只读取已保存的摘录，提取研究问题、结论、方法、数据、发现、局限与空白。",
  ". Reachability is not support.": "。可访问并不代表有论据支持。",
};

/** The current language's text for one of this page's sentences. */
const L = (en: string): string => (isZh() ? LIB_ZH[en] ?? en : en);

/** The same, with {name} placeholders filled from \`vars\`. */
const LF = (en: string, vars: Record<string, string | number>): string => {
  const template = isZh() ? LIB_ZH[en] ?? en : en;
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(vars[key] ?? ""));
};

/** Provenance labels the daemon writes into a saved row. */
const ORIGIN_DETAILS: Record<string, string> = {
  "forwarded wechat article": "转发的公众号文章",
  "forwarded post": "转发的帖子",
  "forwarded social post": "转发的社交帖",
  "saved from home chat": "从首页对话保存",
  "saved from a pasted url": "从粘贴的链接保存",
};

/** "WeChat article" is the intake's fallback, not a title, so it never becomes the row's heading. */
const PLACEHOLDER_TITLE = /^(?:wechat article|untitled(?: paper)?(?:\s*[—-].*)?|公众号文章|未命名(?:论文)?)$/i;

function isZh(): boolean {
  return getLang() === "zh";
}

function clipText(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

function originDetailText(detail: string): string {
  if (!isZh()) return detail;
  const known = ORIGIN_DETAILS[detail.trim().toLowerCase()];
  if (known) return known;
  const lookup = /^found via (.+) lookup$/i.exec(detail.trim());
  return lookup ? "来自 " + lookup[1] + " 检索" : detail;
}

/**
 * The row's heading: the paper's own title when there is one, then the person's words, then the URL.
 * A forwarded card with no commentary therefore reads as its link instead of three identical rows
 * all titled "WeChat article".
 */
function libraryTitle(item: SavedSource): string {
  for (const candidate of [item.articlePaper?.title, item.articleMetadata?.title, item.title]) {
    const clean = candidate?.trim();
    if (clean && !PLACEHOLDER_TITLE.test(clean)) return clean;
  }
  const spoken = displayedNote(item.note, item.title?.trim() ?? "", item.url).split("\n")[0]?.trim();
  return spoken ? clipText(spoken, 120) : item.url;
}

/**
 * What the person actually wrote.
 *
 * A forwarded card used to save the intake's own bookkeeping as the note — "Title: …" and
 * "WeChat article: …" — and both values already appear on the row. Those lines are dropped here so
 * an existing row reads as the person's words; anything else in the note is kept exactly as written.
 */
function displayedNote(note: string, title: string, url: string): string {
  const shown = new Set([title.trim().toLowerCase(), url.trim().toLowerCase()]);
  const kept: string[] = [];
  for (const line of note.split("\n")) {
    const body = line.trim();
    // The excerpt is page text kept as evidence; the article panel shows it, so the row does not.
    if (EXCERPT_LABEL.test(body)) break;
    if (!body) {
      if (kept.length) kept.push("");
      continue;
    }
    const unlabeled = body.replace(NOTE_LABEL, "").trim().toLowerCase();
    if (shown.has(body.toLowerCase()) || shown.has(unlabeled)) continue;
    kept.push(body);
  }
  while (kept.at(-1) === "") kept.pop();
  return kept.join("\n");
}

function articleMemoryLabel(status: ArticleMemoryStatus["status"], en: boolean): string {
  return ({
    verified: en ? "Remembered · recall verified" : "已记忆 · 召回已验证",
    saved: en ? "Written · recall not verified" : "已写入 · 召回未验证",
    pending: en ? "Memory pending" : "等待保存并验证记忆",
    review: en ? "Awaiting review in the memory inbox" : "在记忆收件箱等待确认",
    failed: en ? "Memory verification failed" : "记忆保存或验证失败",
    disabled: en ? "Saved; excluded from recall" : "已保存，已停止用于召回",
    not_requested: en ? "Long-term memory not requested" : "本次未要求长期记忆",
  } as const)[status];
}

export function openLibrarySource(id: string): void {
  openSavedSource?.(id);
}

interface PaperIntakeView {
  item: SavedSource;
  created: boolean;
  alreadySaved: boolean;
  lookupNote: string | null;
  matches: { item: SavedSource; why: string[]; excerpt: string }[];
  notes: { note: { key: string; subject: string; text: string }; why: string[]; excerpt: string; ord: number; chunks: number }[];
  task: Task | null;
  article?: { url: string; title: string | null; excerpt: string; paperUrl: string | null; fetched: boolean; note: string | null } | null;
  understandingTask?: Task | null;
  recoveryStatus?: ArticleRecovery["status"] | null;
  paperFound?: boolean;
}

export function initLibrary(deps: LibraryDeps): { show(): void } {
  const { els, panel, state, h, api, authFetch, setPanelError, safeHttpUrl, k, openConversation, rootId, markdown: renderMarkdown } = deps;
  let libraryFilterTimer: ReturnType<typeof setTimeout> | undefined;
  let libraryRenderSeq = 0;
  let libraryLookupSeq = 0;

  function libraryStatusText(item: SavedSource): string {
    switch (item.status) {
      case "reachable":
        return item.httpStatus !== null ? LF("reachable {code}", { code: item.httpStatus }) : L("reachable");
      case "unreadable":
        return L("reachable · no readable text");
      case "blocked":
        return L("blocked by policy");
      case "failed":
        return item.httpStatus !== null ? LF("failed {code}", { code: item.httpStatus }) : L("failed");
      default:
        return L("not checked");
    }
  }

  function libraryOriginText(item: SavedSource): string {
    const how =
      item.origin === "cited"
        ? "cited in an answer"
        : item.origin === "reported"
          ? "reported fetch (unverified)"
          : item.origin === "observed"
            ? "seen in the source ledger"
            : "saved manually";
    const detail = item.originDetail && item.originDetail.toLowerCase() !== how ? originDetailText(item.originDetail) : null;
    return [L(how), item.rootId ? LF("from #{id}", { id: item.rootId }) : null, detail].filter(Boolean).join(" · ");
  }

  function libraryProviderLabel(provider: PaperCandidate["provider"]): string {
    if (provider === "openalex") return "OpenAlex";
    if (provider === "crossref") return "Crossref";
    if (provider === "pubmed") return "PubMed";
    return L("Direct URL");
  }

  function libraryInterpretation(parsed: PaperLookupParsed): string {
    switch (parsed.kind) {
      case "doi":
        return `DOI ${parsed.doi}`;
      case "url":
        return L("A public URL; no catalog request was made");
      case "title":
        return parsed.author
          ? LF("Title search: “{title}” by {author}", { title: parsed.title ?? "", author: parsed.author })
          : LF("Title search: “{title}”", { title: parsed.title ?? "" });
      case "author":
        return parsed.year
          ? LF("Works by {author} in {year}", { author: parsed.author ?? "", year: parsed.year })
          : LF("Works by {author}", { author: parsed.author ?? "" });
      case "keywords": {
        const terms = [parsed.keywords, parsed.author ? LF("by {author}", { author: parsed.author }) : null, parsed.venue, parsed.year ? String(parsed.year) : null]
          .filter((value): value is string => !!value)
          .join(" · ");
        return LF("Keyword search: {terms}", { terms });
      }
      case "topic":
        return parsed.year
          ? LF("Topic search: “{topic}” ({year})", { topic: parsed.topic ?? "", year: parsed.year })
          : LF("Topic search: “{topic}”", { topic: parsed.topic ?? "" });
    }
  }

  function resetLibraryFindButton(): void {
    const scope = state.meta?.you.scope ?? "notify";
    els.librarySearch.disabled = false;
    els.librarySearch.textContent = t(scope === "full" ? "libraryFindPaper" : "libraryFindLink");
  }

  function clearLibraryLookup(): void {
    libraryLookupSeq += 1;
    state.libraryLookup = null;
    els.libraryCandidates.replaceChildren();
    els.libraryInterpret.hidden = true;
    els.libraryInterpret.textContent = "";
  }

  function libraryCandidateNode(candidate: PaperCandidate, result: PaperLookupResult): HTMLElement {
    const card = h("article", "lib-candidate");
    const head = h("div", "lib-cand-head");
    const href = safeHttpUrl(candidate.url);
    if (href) {
      const a = h("a", "lib-cand-title", candidate.title);
      a.href = href;
      a.target = "_blank";
      a.rel = "noreferrer noopener";
      head.append(a);
    } else head.append(h("span", "lib-cand-title", candidate.title));
    if (result.exact) head.append(h("span", "lib-cand-badge exact", L(candidate.match === "doi" ? "Exact DOI" : "Direct link")));
    head.append(h("span", "lib-cand-badge", libraryProviderLabel(candidate.provider)));
    if (candidate.savedId) head.append(h("span", "lib-cand-badge saved", L("Saved")));
    card.append(head);

    const citation = [
      candidate.authors.length
        ? `${candidate.authors.slice(0, 3).join(", ")}${candidate.authors.length > 3 ? " et al." : ""}`
        : null,
      candidate.year ? String(candidate.year) : null,
      candidate.venue,
    ].filter((x): x is string => !!x);
    if (citation.length) card.append(h("p", "lib-cand-meta", citation.join(" · ")));
    if (candidate.doi) card.append(h("code", "lib-cand-doi", `doi:${candidate.doi}`));

    const actions = h("div", "lib-btns");
    const scope = state.meta?.you.scope ?? "notify";
    if (scope !== "notify" && !candidate.savedId) {
      const save = h("button", "small primary", L("Save to library"));
      save.type = "button";
      save.onclick = () => void saveCandidate(candidate);
      actions.append(save);
    }
    if (candidate.savedId) actions.append(h("span", "hint", L("Already in your library.")));
    else if (scope === "notify") actions.append(h("span", "hint", L("Read-only device.")));
    if (actions.childElementCount) card.append(actions);
    return card;
  }

  function renderLibraryLookup(result: PaperLookupResult): void {
    state.libraryLookup = result;
    els.libraryInterpret.hidden = false;
    const kind = result.exact
      ? L(result.parsed.kind === "url" ? "direct link" : "exact identifier")
      : L(result.candidates.length === 1 ? "best match — confirm before saving" : "candidate matches — confirm before saving");
    els.libraryInterpret.textContent = `${libraryInterpretation(result.parsed)} · ${kind}`;
    const nodes = result.candidates.map((candidate) => libraryCandidateNode(candidate, result));
    if (result.note) nodes.push(h("p", "hint lib-cand-note", result.note));
    if (!result.candidates.length && !result.note) nodes.push(h("p", "hint lib-cand-note", L("No matching paper was found.")));
    els.libraryCandidates.replaceChildren(...nodes);
  }

  async function findLibrary(): Promise<void> {
    const query = els.libraryQ.value.trim();
    if (!query) {
      els.libraryMsg.textContent = L("Enter a DOI, title, author, keywords or public URL.");
      els.libraryQ.focus();
      return;
    }
    const seq = ++libraryLookupSeq;
    els.librarySearch.disabled = true;
    els.librarySearch.textContent = L("Finding…");
    els.libraryMsg.textContent = L("Looking up the paper…");
    try {
      const result = await api<PaperLookupResult>("/v1/library/lookup", { query });
      if (seq !== libraryLookupSeq) return;
      renderLibraryLookup(result);
      const allSaved = result.candidates.length > 0 && result.candidates.every((candidate) => candidate.savedId);
      els.libraryMsg.textContent = result.candidates.length
        ? allSaved
          ? L("Already in your library.")
          : result.exact
            ? L("Exact identifier found. Save it to the library.")
            : L("Confirm this is the paper you meant before saving.")
        : result.note ?? L("No matching paper was found.");
    } catch (err) {
      if (seq !== libraryLookupSeq) return;
      state.libraryLookup = null;
      els.libraryCandidates.replaceChildren();
      els.libraryInterpret.hidden = true;
      setPanelError(els.libraryMsg, err);
    } finally {
      if (seq === libraryLookupSeq) resetLibraryFindButton();
    }
  }

  async function saveCandidate(candidate: PaperCandidate): Promise<void> {
    if ((state.meta?.you.scope ?? "notify") === "notify") return;
    els.libraryMsg.textContent = L("Saving…");
    try {
      const r = await api<{ item: SavedSource; created: boolean; mergedBy?: "url" | "doi" }>("/v1/library", {
        url: candidate.url,
        ...(candidate.provider === "url" ? {} : { title: candidate.title, metadataSource: candidate.provider }),
        authors: candidate.authors,
        year: candidate.year,
        venue: candidate.venue,
        doi: candidate.doi,
        origin: "manual",
        originDetail: candidate.provider === "url" ? "Saved from a pasted URL" : `Found via ${libraryProviderLabel(candidate.provider)} lookup`,
      });
      if (state.libraryLookup) {
        const current = state.libraryLookup;
        const candidates = current.candidates.map((c) =>
          c.url === candidate.url || (candidate.doi && c.doi === candidate.doi) ? { ...c, savedId: r.item.id } : c,
        );
        renderLibraryLookup({ ...current, candidates });
      }
      await renderLibrary();
      const savedAs = r.item.title ?? r.item.url;
      els.libraryMsg.textContent = r.created
        ? LF("Saved “{title}”.", { title: savedAs })
        : r.mergedBy === "doi"
          ? LF("Already saved under the same DOI: “{title}”.", { title: savedAs })
          : L("Already saved; merged the fields.");
    } catch (err) {
      setPanelError(els.libraryMsg, err);
    }
  }

  function resetLibraryForm(): void {
    state.libraryEditing = null;
    els.libraryUrl.value = "";
    els.libraryTitle.value = "";
    els.libraryNote.value = "";
    els.libraryTagsInput.value = "";
    els.libraryAuthors.value = "";
    els.libraryYear.value = "";
    els.libraryVenue.value = "";
    els.libraryDoi.value = "";
    els.libraryForm.hidden = true;
    els.librarySave.textContent = L("Save changes");
    els.libraryCancelEdit.hidden = true;
  }

  function editLibrary(item: SavedSource): void {
    state.libraryEditing = item.id;
    els.libraryUrl.value = item.url;
    els.libraryTitle.value = item.title ?? "";
    els.libraryNote.value = item.note;
    els.libraryTagsInput.value = item.tags.join(", ");
    els.libraryAuthors.value = (item.authors ?? []).join("; ");
    els.libraryYear.value = item.year ? String(item.year) : "";
    els.libraryVenue.value = item.venue ?? "";
    els.libraryDoi.value = item.doi ?? "";
    els.libraryForm.hidden = false;
    els.librarySave.textContent = L("Save changes");
    els.libraryCancelEdit.hidden = false;
    els.libraryTitle.focus();
    els.libraryForm.scrollIntoView({ block: "nearest" });
  }

  function libraryNode(item: SavedSource): HTMLElement {
    const li = h("li", "lib-item");
    li.dataset.source = item.id;
    const head = h("div", "lib-head");
    const href = safeHttpUrl(item.url);
    const title = libraryTitle(item);
    if (href) {
      const a = h("a", "lib-title", title);
      a.href = href;
      a.target = "_blank";
      a.rel = "noreferrer noopener";
      head.append(a);
    } else head.append(h("span", "lib-title", title));
    head.append(h("span", `lib-status ${item.status}`, libraryStatusText(item)));
    li.append(head);

    const citation = [
      item.authors?.length
        ? `${item.authors.slice(0, 3).join(", ")}${item.authors.length > 3 ? " et al." : ""}`
        : null,
      item.year ? String(item.year) : null,
      item.venue,
    ].filter((x): x is string => !!x);
    if (citation.length) li.append(h("p", "lib-cite", citation.join(" · ")));

    const meta = h("div", "lib-meta");
    meta.append(h("span", "lib-host", new URL(item.url).hostname));
    for (const tag of item.tags) {
      const b = h("button", "tag", `#${tag}`);
      b.type = "button";
      b.onclick = () => {
        state.libraryTag = tag;
        void refreshLibrary();
      };
      meta.append(b);
    }
    meta.append(h("span", "lib-prov", libraryOriginText(item)));
    li.append(meta);
    const note = item.note ? displayedNote(item.note, item.title?.trim() ?? "", item.url) : "";
    if (note) li.append(h("p", "lib-note", note));

    if (item.articleMetadata || item.articlePaper || item.articleEvidence?.length || item.articleUnderstanding) li.append(articleSummaryNode(item));

    const detail = h("div", "lib-detail");
    if (item.doi) detail.append(h("code", "lib-doi", `doi:${item.doi}`));
    if (item.url !== title) detail.append(h("code", "lib-url", item.url));
    if (item.checkedAt) {
      const bits = [
        LF("checked {when}", { when: new Date(item.checkedAt).toLocaleString(isZh() ? "zh-CN" : "en") }),
        item.httpStatus !== null ? `HTTP ${item.httpStatus}` : null,
        item.contentType,
        item.bytes ? `${k(item.bytes)} B` : null,
      ].filter(Boolean);
      detail.append(h("span", "", bits.join(" · ")));
    }
    const httpError = item.httpStatus !== null ? `HTTP ${item.httpStatus}` : "";
    if (item.checkError && item.checkError !== httpError) detail.append(h("span", "lib-err", item.checkError));
    li.append(detail);

    const scope = state.meta?.you.scope ?? "notify";
    const actions = h("div", "lib-btns");
    if (scope !== "notify") {
      const edit = h("button", "ghost small", L("Edit"));
      edit.type = "button";
      edit.onclick = () => editLibrary(item);
      const remove = h("button", "ghost small danger", L("Remove"));
      remove.type = "button";
      remove.onclick = () => void removeLibrary(item);
      actions.append(edit, remove);
    }
    if (item.articleMetadata || item.articlePaper || item.articleEvidence?.length || item.articleUnderstanding) {
      const read = h("button", "small", L("Read article"));
      read.type = "button";
      read.onclick = () => {
        const host = h("div", "lib-article-detail");
        read.disabled = true;
        read.textContent = L("Reading…");
        host.append(h("p", "hint", L("Loading the saved article evidence…")));
        read.after(host);
        void api<ArticleDetail>(`/v1/library/${encodeURIComponent(item.id)}/article`)
          .then((detail) => {
            renderArticleDetail(host, detail);
          })
          .catch((err) => {
            host.replaceChildren();
            setPanelError(host, err);
          })
          .finally(() => {
            read.disabled = false;
            read.textContent = L("Refresh article");
          });
      };
      actions.append(read);
      if (scope !== "notify" && item.articleEvidence?.length) {
        const understand = h("button", "small", L(item.understandingTaskId ? "Understand again" : "Understand"));
        understand.type = "button";
        understand.title = L("Read only the saved excerpts and extract the research question, conclusions, methods, data, findings, limitations and gaps.");
        understand.onclick = () => void understandSaved(item, understand);
        actions.append(understand);
      }
    }
    if (scope === "full") {
      const check = h("button", "small", L(item.status === "unchecked" ? "Check link" : "Check again"));
      check.type = "button";
      check.title = L("Fetch once with the guarded fetcher; stores the result, not the page.");
      check.onclick = () => void checkSaved(item, check);
      actions.append(check);
    }
    if (actions.childElementCount) li.append(actions);
    return li;
  }

  function articleSummaryNode(item: SavedSource): HTMLElement {
    const box = h("details", "lib-article");
    const brief = item.articleUnderstanding?.briefText;
    box.open = !!brief;
    box.append(h("summary", "", L(brief ? "Structured brief" : "Article metadata & understanding")));
    if (brief) {
      const rendered = h("div", "lib-brief");
      rendered.append(renderMarkdown(brief, (id) => openConversation(rootId(id))));
      box.append(rendered);
    }
    const memory = item.articleMemory;
    if (memory) {
      box.append(h("p", `lib-memory ${memory.status}`, articleMemoryLabel(memory.status, item.articleUnderstanding?.language === "en")));
    }
    const metadata = item.articleMetadata;
    if (metadata) {
      const rows: string[] = [];
      if (metadata.accountName) rows.push(LF("Account: {value}", { value: `${metadata.accountName}${metadata.accountAlias ? ` (${metadata.accountAlias})` : ""}` }));
      if (metadata.author) rows.push(LF("Author: {value}", { value: metadata.author }));
      if (metadata.publishedAt) rows.push(LF("Published: {value}", { value: metadata.publishedAt }));
      rows.push(LF(metadata.source === "forwarded_card" ? "Type: {type} · forwarded card only" : "Type: {type} · page extracted", { type: metadata.articleType }));
      if (metadata.description) rows.push(metadata.description);
      box.append(h("p", "lib-article-meta", rows.join("\n")));
    }
    if (item.articlePaper) {
      const identifiers = [
        item.articlePaper.doi ? `DOI ${item.articlePaper.doi}` : null,
        item.articlePaper.pmid ? `PMID ${item.articlePaper.pmid}` : null,
        item.articlePaper.arxiv ? `arXiv ${item.articlePaper.arxiv}` : null,
        item.articlePaper.title,
        item.articlePaper.authors?.length ? item.articlePaper.authors.join("; ") : null,
        [item.articlePaper.venue, item.articlePaper.year ? String(item.articlePaper.year) : null, item.articlePaper.volume, item.articlePaper.issue, item.articlePaper.pages].filter(Boolean).join(", "),
      ].filter((value): value is string => !!value);
      if (identifiers.length) box.append(h("p", "lib-article-meta", identifiers.join("\n")));
    }
    const recovery = item.articleRecovery;
    if (recovery && recovery.status !== "unneeded") {
      const recoveryBox = h("div", "lib-article-recovery");
      recoveryBox.append(h("strong", "", LF("Paper search: {status}", { status: recovery.status })));
      if (recovery.reason) recoveryBox.append(h("p", "hint", recovery.reason));
      if (recovery.queries.length) recoveryBox.append(h("p", "hint", LF("Queries: {list}", { list: recovery.queries.join(" · ") })));
      for (const candidate of recovery.candidates) {
        const row = h("div", "lib-article-candidate");
        const href = safeHttpUrl(candidate.url);
        if (href) {
          const link = h("a", "", candidate.title);
          link.href = href;
          link.target = "_blank";
          link.rel = "noreferrer noopener";
          row.append(link);
        } else row.append(h("span", "", candidate.title));
        row.append(h("span", "hint", [candidate.year ? String(candidate.year) : null, candidate.venue, candidate.doi].filter(Boolean).join(" · ")));
        recoveryBox.append(row);
      }
      box.append(recoveryBox);
    }
    const understanding = item.articleUnderstanding;
    if (understanding) box.append(understandingNode(understanding));
    else if (item.articleEvidence?.length) box.append(h("p", "hint", "Evidence saved. Choose Understand to extract the research question, conclusions, methods, data and gaps."));
    return box;
  }

  function articleDetailSummaryNode(detail: ArticleDetail): HTMLElement {
    const box = h("details", "lib-article");
    const brief = detail.understanding?.briefText;
    box.open = !!brief;
    box.append(h("summary", "", L(brief ? "Structured brief" : "Article metadata & understanding")));
    if (brief) {
      const rendered = h("div", "lib-brief");
      rendered.append(renderMarkdown(brief, (id) => openConversation(rootId(id))));
      box.append(rendered);
    }
    if (detail.memory) box.append(h("p", `lib-memory ${detail.memory.status}`, articleMemoryLabel(detail.memory.status, detail.understanding?.language === "en")));
    if (detail.metadata) {
      const rows: string[] = [];
      if (detail.metadata.accountName) rows.push(`Account: ${detail.metadata.accountName}${detail.metadata.accountAlias ? ` (${detail.metadata.accountAlias})` : ""}`);
      if (detail.metadata.author) rows.push(`Author: ${detail.metadata.author}`);
      if (detail.metadata.publishedAt) rows.push(`Published: ${detail.metadata.publishedAt}`);
      rows.push(`Type: ${detail.metadata.articleType} · ${detail.metadata.source === "forwarded_card" ? "forwarded card only" : "page extracted"}`);
      if (detail.metadata.description) rows.push(detail.metadata.description);
      box.append(h("p", "lib-article-meta", rows.join("\n")));
    }
    const paper = detail.paper;
    const identifiers = [
      paper.doi ? `DOI ${paper.doi}` : null,
      paper.pmid ? `PMID ${paper.pmid}` : null,
      paper.arxiv ? `arXiv ${paper.arxiv}` : null,
      paper.title,
      paper.authors?.length ? paper.authors.join("; ") : null,
      [paper.venue, paper.year ? String(paper.year) : null, paper.volume, paper.issue, paper.pages].filter(Boolean).join(", "),
    ].filter((value): value is string => !!value);
    if (identifiers.length) box.append(h("p", "lib-article-meta", identifiers.join("\n")));
    const recovery = detail.recovery;
    if (recovery && recovery.status !== "unneeded") {
      const recoveryBox = h("div", "lib-article-recovery");
      recoveryBox.append(h("strong", "", LF("Paper search: {status}", { status: recovery.status })));
      if (recovery.reason) recoveryBox.append(h("p", "hint", recovery.reason));
      if (recovery.queries.length) recoveryBox.append(h("p", "hint", LF("Queries: {list}", { list: recovery.queries.join(" · ") })));
      for (const candidate of recovery.candidates) {
        const row = h("div", "lib-article-candidate");
        const href = safeHttpUrl(candidate.url);
        if (href) {
          const link = h("a", "", candidate.title);
          link.href = href;
          link.target = "_blank";
          link.rel = "noreferrer noopener";
          row.append(link);
        } else row.append(h("span", "", candidate.title));
        row.append(h("span", "hint", [candidate.year ? String(candidate.year) : null, candidate.venue, candidate.doi].filter(Boolean).join(" · ")));
        recoveryBox.append(row);
      }
      box.append(recoveryBox);
    }
    if (detail.understanding) box.append(understandingNode(detail.understanding));
    else if (detail.evidence.length) box.append(h("p", "hint", L("Evidence saved. Choose Understand to extract the research question, conclusions, methods, data and gaps.")));
    return box;
  }

  function understandingNode(understanding: ArticleUnderstanding): HTMLElement {
    const box = h("div", "lib-understanding");
    const generated = understanding.generatedAt ? ` · ${new Date(understanding.generatedAt).toLocaleString()}` : "";
    box.append(h("strong", "", `${LF("Understanding: {status}", { status: understanding.status })}${generated}`));
    if (understanding.firstAuthor || understanding.correspondingAuthors?.length || understanding.firstAffiliation) {
      box.append(h("p", "lib-article-meta", [
        understanding.firstAuthor ? LF("First author: {value}", { value: understanding.firstAuthor }) : null,
        understanding.correspondingAuthors?.length ? LF("Corresponding authors: {value}", { value: understanding.correspondingAuthors.join("; ") }) : null,
        understanding.firstAffiliation ? LF("First affiliation: {value}", { value: understanding.firstAffiliation }) : null,
      ].filter(Boolean).join("\n")));
    }
    if (understanding.researchQuestion) {
      const question = h("section", "lib-understanding-section");
      question.append(h("h5", "", L("Research question")));
      question.append(claimNode({ text: understanding.researchQuestion, evidenceIds: understanding.researchQuestionEvidenceIds }));
      box.append(question);
    }
    box.append(
      claimsSection(L("Conclusions"), understanding.conclusions),
      claimsSection(L("Methods"), understanding.methods),
      dataSection(understanding.data),
      claimsSection(L("Findings"), understanding.findings),
      claimsSection(L("Limitations"), understanding.limitations),
      claimsSection(L("WeChat commentary"), understanding.wechatCommentary ?? []),
      claimsSection(L("VicBot commentary"), understanding.vicbotCommentary ?? []),
    );
    if (understanding.keywords?.length) box.append(h("p", "lib-understanding-keywords", LF("Keywords: {list}", { list: understanding.keywords.join(", ") })));
    if (understanding.gaps?.length) {
      const gaps = h("section", "lib-understanding-section lib-understanding-gaps");
      gaps.append(h("h5", "", L("Not stated in the evidence")));
      const list = h("ul");
      list.replaceChildren(...understanding.gaps.map((gap) => h("li", "", gap)));
      gaps.append(list);
      box.append(gaps);
    }
    return box;
  }

  function claimsSection(title: string, claims: ArticleClaim[]): HTMLElement {
    const section = h("section", "lib-understanding-section");
    section.append(h("h5", "", title));
    if (!claims.length) section.append(h("p", "hint", L("Not stated in the supplied evidence.")));
    else {
      const list = h("ul");
      list.replaceChildren(...claims.map(claimNode));
      section.append(list);
    }
    return section;
  }

  function claimNode(claim: ArticleClaim): HTMLElement {
    const item = h("li", "lib-understanding-claim");
    item.append(h("span", "", claim.text));
    if (claim.evidenceIds.length) item.append(h("span", "lib-evidence-ids", claim.evidenceIds.map((id) => `[${id}]`).join(" ")));
    return item;
  }

  function dataSection(data: DataDescription[]): HTMLElement {
    const section = h("section", "lib-understanding-section");
    section.append(h("h5", "", L("Data")));
    if (!data.length) section.append(h("p", "hint", L("No dataset or data source was stated in the supplied evidence.")));
    for (const dataset of data) {
      const row = h("div", "lib-understanding-data");
      row.append(h("strong", "", dataset.name ?? L("Dataset")));
      const lines = [
        dataset.source ? LF("Source: {value}", { value: dataset.source }) : null,
        dataset.sample ? LF("Sample: {value}", { value: dataset.sample }) : null,
        dataset.variables?.length ? LF("Variables: {value}", { value: dataset.variables.join(", ") }) : null,
        dataset.availability ? LF("Availability: {value}", { value: dataset.availability }) : null,
      ].filter((line): line is string => !!line);
      if (lines.length) row.append(h("p", "", lines.join("\n")));
      if (dataset.evidenceIds.length) row.append(h("span", "lib-evidence-ids", dataset.evidenceIds.map((id) => `[${id}]`).join(" ")));
      section.append(row);
    }
    return section;
  }

  function renderArticleDetail(host: HTMLElement, detail: ArticleDetail): void {
    const nodes: HTMLElement[] = [];
    nodes.push(articleDetailSummaryNode(detail));
    const task = detail.understandingTask;
    if (task) {
      const row = h("div", "row paper-task");
      row.append(h("span", "hint", `${LF("Understanding {id}: {status}", { id: task.id, status: task.status })}${task.statusReason ? ` · ${task.statusReason}` : ""}`));
      const open = h("button", "small primary", L("Open understanding"));
      open.type = "button";
      open.onclick = () => {
        panel.close();
        openConversation(rootId(task.id));
      };
      row.append(open);
      nodes.push(row);
    }
    if (detail.evidence.length) {
      const evidence = h("details", "lib-article-evidence");
      evidence.append(h("summary", "", LF(detail.evidence.length === 1 ? "{count} saved evidence excerpt" : "{count} saved evidence excerpts", { count: detail.evidence.length })));
      evidence.append(...detail.evidence.map(evidenceNode));
      nodes.push(evidence);
    }
    if (detail.content) {
      const content = h("details", "lib-article-content");
      content.append(h("summary", "", L("Extracted article text")));
      content.append(h("pre", "", detail.content));
      nodes.push(content);
    }
    if (!detail.evidence.length) nodes.push(h("p", "hint", L("No readable page evidence was stored. Re-forward with Read WeChat page enabled to extract it.")));
    host.replaceChildren(...nodes);
  }

  function evidenceNode(evidence: ArticleEvidence): HTMLElement {
    const box = h("article", "lib-evidence");
    box.append(h("strong", "", `${evidence.id} · ${evidence.section}`));
    box.append(h("p", "", evidence.text));
    const href = safeHttpUrl(evidence.sourceUrl);
    if (href) {
      const link = h("a", "hint", L("Source article"));
      link.href = href;
      link.target = "_blank";
      link.rel = "noreferrer noopener";
      box.append(link);
    }
    return box;
  }

  async function understandSaved(item: SavedSource, button: HTMLButtonElement): Promise<void> {
    button.disabled = true;
    button.textContent = L("Starting…");
    els.libraryMsg.textContent = L("Starting article understanding from the saved evidence…");
    try {
      const force = item.articleUnderstanding?.status === "complete" || item.articleUnderstanding?.status === "partial";
      const result = await api<{ item: SavedSource; task: Task }>(`/v1/library/${encodeURIComponent(item.id)}/article/understand`, { effort: "standard", force });
      await renderLibrary();
      const row = h("div", "row paper-task");
      row.append(h("span", "hint", LF("Understanding {id} started ({status}).", { id: result.task.id, status: result.task.status })));
      const open = h("button", "small primary", L("Open understanding"));
      open.type = "button";
      open.onclick = () => {
        panel.close();
        openConversation(rootId(result.task.id));
      };
      row.append(open);
      els.libraryMsg.replaceChildren(row);
    } catch (err) {
      setPanelError(els.libraryMsg, err);
      button.disabled = false;
      button.textContent = L(item.understandingTaskId ? "Understand again" : "Understand");
    }
  }

  async function renderLibrary(): Promise<void> {
    const seq = ++libraryRenderSeq;
    const params = new URLSearchParams();
    const q = els.libraryQ.value.trim();
    if (q) params.set("q", q);
    if (state.libraryTag) params.set("tag", state.libraryTag);
    const view = await api<LibraryView>(`/v1/library?${params.toString()}`);
    if (seq !== libraryRenderSeq) return;
    state.library = view;
    const scope = state.meta?.you.scope ?? "notify";
    els.librarySearch.hidden = scope === "notify";
    els.libraryQ.placeholder = t(scope === "full" ? "libraryQuery" : "libraryQuerySaved");
    document.getElementById("library-find-hint")!.textContent = t(scope === "full" ? "libraryFindHint" : "libraryFindLinkHint");
    resetLibraryFindButton();
    if (scope === "notify" || !state.libraryEditing) els.libraryForm.hidden = true;

    const chips: HTMLElement[] = [];
    if (state.libraryTag) {
      const clear = h("button", "tag on", `#${state.libraryTag} ✕`);
      clear.type = "button";
      clear.title = L("Clear the tag filter");
      clear.onclick = () => {
        state.libraryTag = null;
        void refreshLibrary();
      };
      chips.push(clear);
    }
    for (const t of view.tags) {
      if (t.tag === state.libraryTag) continue;
      const b = h("button", "tag", `#${t.tag} · ${t.count}`);
      b.type = "button";
      b.onclick = () => {
        state.libraryTag = t.tag;
        void refreshLibrary();
      };
      chips.push(b);
    }
    els.libraryTags.replaceChildren(...chips);

    if (view.items.length) {
      const shown = view.items.slice(0, 200);
      els.libraryList.replaceChildren(...shown.map(libraryNode));
      if (view.items.length > shown.length)
        els.libraryList.append(h("li", "lib-empty", LF("Showing the first {shown} of {total} matches. Search or pick a tag to narrow; export carries the whole library.", { shown: shown.length, total: view.items.length })));
    } else
      els.libraryList.replaceChildren(
        h(
          "li",
          "lib-empty",
          view.total
            ? L("No saved sources match this search.")
            : L("No saved sources yet. Paste a URL or enter a DOI, title, author or keywords above and choose Find paper."),
        ),
      );

    const filtered = Boolean(q || state.libraryTag);
    const count = filtered
      ? LF("{matched} of {total} saved", { matched: view.matched, total: view.total })
      : LF("{count} saved", { count: view.total });
    els.libraryMsg.textContent = `${count}${view.total >= view.cap ? LF(" · full at {cap}", { cap: view.cap }) : ""}`;
  }

  function openLibraryItem(id: string): void {
    const opened = () => {
      const target = els.libraryList.querySelector<HTMLElement>(`[data-source="${CSS.escape(id)}"]`);
      if (!target) {
        els.libraryQ.value = id;
        state.libraryTag = null;
        void renderLibrary().then(() => {
          const matched = els.libraryList.querySelector<HTMLElement>(`[data-source="${CSS.escape(id)}"]`);
          if (!matched) {
            els.libraryMsg.textContent = L("This saved source is no longer available.");
            return;
          }
          matched.scrollIntoView({ block: "center" });
          matched.classList.add("flash");
          setTimeout(() => matched.classList.remove("flash"), 1600);
        });
        return;
      }
      target.scrollIntoView({ block: "center" });
      target.classList.add("flash");
      setTimeout(() => target.classList.remove("flash"), 1600);
    };
    openSavedSource = openLibraryItem;
    if (!panel.open) panel.showModal();
    opened();
  }

  async function refreshLibrary(): Promise<void> {
    try {
      await renderLibrary();
    } catch (err) {
      setPanelError(els.libraryMsg, err);
    }
  }

  async function checkSaved(item: SavedSource, button: HTMLButtonElement): Promise<void> {
    button.disabled = true;
    button.textContent = L("Checking…");
    els.libraryMsg.textContent = L("Fetching once with the guarded fetcher. Only the result is stored.");
    try {
      const r = await api<SavedSource>(`/v1/library/${item.id}/check`, {});
      await renderLibrary();
      const httpError = r.httpStatus !== null ? `HTTP ${r.httpStatus}` : "";
      els.libraryMsg.textContent = `${libraryStatusText(r)}${r.checkError && r.checkError !== httpError ? ` · ${r.checkError}` : ""}${L(". Reachability is not support.")}`;
    } catch (err) {
      setPanelError(els.libraryMsg, err);
      button.disabled = false;
      button.textContent = L(item.status === "unchecked" ? "Check link" : "Check again");
    }
  }

  async function removeLibrary(item: SavedSource): Promise<void> {
    if (!window.confirm(LF("Remove “{title}” from the saved library?", { title: item.title ?? item.url }))) return;
    try {
      await api(`/v1/library/${item.id}/delete`, {});
      if (state.libraryEditing === item.id) resetLibraryForm();
      await renderLibrary();
      els.libraryMsg.textContent = L("Removed from the library.");
    } catch (err) {
      setPanelError(els.libraryMsg, err);
    }
  }

  async function saveLibraryForm(): Promise<void> {
    if ((state.meta?.you.scope ?? "notify") === "notify" || !state.libraryEditing) return;
    const tags = els.libraryTagsInput.value
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    const authors = els.libraryAuthors.value
      .split(";")
      .map((a) => a.trim())
      .filter(Boolean);
    const year = els.libraryYear.value.trim();
    const venue = els.libraryVenue.value.trim();
    const doi = els.libraryDoi.value.trim();
    els.libraryMsg.textContent = L("Saving…");
    try {
      await api<SavedSource>(`/v1/library/${state.libraryEditing}/update`, {
        title: els.libraryTitle.value,
        note: els.libraryNote.value,
        tags,
        authors,
        year: year || null,
        venue: venue || null,
        doi: doi || null,
      });
      resetLibraryForm();
      await renderLibrary();
      els.libraryMsg.textContent = L("Saved changes.");
    } catch (err) {
      setPanelError(els.libraryMsg, err);
    }
  }

  async function downloadLibrary(format: "bibtex" | "ris"): Promise<void> {
    try {
      const res = await authFetch(`/v1/library/export?format=${format}`);
      const body = await res.text();
      if (!res.ok) {
        let message = res.statusText;
        try {
          message = (JSON.parse(body) as { error?: string }).error ?? message;
        } catch {}
        throw new Error(message);
      }
      const ext = format === "ris" ? "ris" : "bib";
      const url = URL.createObjectURL(new Blob([body], { type: format === "ris" ? "application/x-research-info-systems" : "application/x-bibtex" }));
      const a = h("a");
      a.href = url;
      a.download = `vicbot-library.${ext}`;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      els.libraryMsg.textContent = `Exported .${ext}.`;
    } catch (err) {
      setPanelError(els.libraryMsg, err);
    }
  }

  /** Library import is a plugin: until it is installed the dialog carries no import entry at all. */
  function syncBulkImport(): void {
    const on = pluginOn("libraryImport");
    els.libraryBulk.hidden = !on;
    if (!on) {
      els.libraryBulk.open = false;
      els.libraryBulkFile.value = "";
      els.libraryBulkMsg.textContent = "";
    }
  }

  async function importBulkFile(): Promise<void> {
    const file = els.libraryBulkFile.files?.[0];
    if (!file) {
      els.libraryBulkMsg.textContent = t("libBulkPick");
      return;
    }
    els.libraryBulkRun.disabled = true;
    els.libraryBulkMsg.textContent = t("libBulkWorking");
    try {
      const res = await authFetch(`/v1/library/import?name=${encodeURIComponent(file.name)}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: file,
      });
      const result = (await res.json().catch(() => ({}))) as { imported?: number; merged?: number; skipped?: number; errors?: string[]; error?: string };
      if (!res.ok) throw new Error(result.error ?? res.statusText);
      const counts = { imported: result.imported ?? 0, merged: result.merged ?? 0, skipped: result.skipped ?? 0 };
      els.libraryBulkMsg.textContent = `${t("libBulkDone", { imported: String(counts.imported), merged: String(counts.merged), skipped: String(counts.skipped) })}${result.errors?.[0] ? ` ${result.errors[0]}` : ""}`;
      els.libraryBulkFile.value = "";
      await refreshLibrary();
    } catch (err) {
      setPanelError(els.libraryBulkMsg, err);
    } finally {
      els.libraryBulkRun.disabled = false;
    }
  }

  /** Resets the page before it is shown; the Settings nav calls this through \`onPanel\`. */
  function show(): void {
    syncBulkImport();
    resetLibraryForm();
    clearLibraryLookup();
    els.libraryQ.value = "";
    state.libraryTag = null;
    els.libraryMsg.textContent = "";
    void refreshLibrary();
  }

  els.libraryBtn.onclick = () => panel.showModal();
  els.libraryFormEl.onsubmit = (e) => e.preventDefault();
  els.librarySearch.onclick = () => void findLibrary();
  els.libraryQ.oninput = () => {
    clearLibraryLookup();
    resetLibraryFindButton();
    els.libraryMsg.textContent = "";
    clearTimeout(libraryFilterTimer);
    libraryFilterTimer = setTimeout(() => void refreshLibrary(), 220);
  };
  els.libraryQ.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void findLibrary();
    }
  };
  els.librarySave.onclick = () => void saveLibraryForm();
  els.libraryCancelEdit.onclick = resetLibraryForm;
  els.libraryExportBib.onclick = () => void downloadLibrary("bibtex");
  els.libraryExportRis.onclick = () => void downloadLibrary("ris");
  els.libraryBulkRun.onclick = () => void importBulkFile();
  onPluginsChange(syncBulkImport);

  function renderPaperIntake(r: PaperIntakeView): void {
    const nodes: HTMLElement[] = [];
    const zh = getLang() === "zh";
    const head = h("div", "paper-saved");
    head.append(h("strong", "", r.item.title ?? r.item.url));
    head.append(h("div", "hint", r.item.url));
    if (r.article) {
      if (r.article.url !== r.item.url) head.append(h("div", "hint", r.article.url));
      if (!r.article.fetched) head.append(h("div", "hint", zh ? "已保存公众号卡片信息。" : "Saved the WeChat article card."));
      if (r.recoveryStatus === "candidates") head.append(h("div", "hint", zh ? "可在知识库的文章详情中查看候选论文。" : "See possible paper matches in the library article details."));
    }
    if (r.lookupNote) head.append(h("div", "hint", r.lookupNote));
    nodes.push(head);

    nodes.push(h("h4", "", zh ? `相关资料（${r.matches.length}）` : `Related saved records (${r.matches.length})`));
    if (r.matches.length) {
      for (const m of r.matches) {
        const row = h("div", "paper-match");
        row.append(h("div", "paper-match-title", m.item.title ?? m.item.url));
        if (m.excerpt) row.append(h("blockquote", "paper-excerpt", m.excerpt));
        nodes.push(row);
      }
    }

    if (r.notes.length) {
      nodes.push(h("h4", "", zh ? `相关记忆（${r.notes.length}）` : `Related memory notes (${r.notes.length})`));
      for (const n of r.notes) {
        const row = h("div", "paper-match");
        const position = n.chunks > 0 ? ` · chunk ${n.ord + 1}/${n.chunks}` : "";
        row.append(h("div", "paper-match-title", `${n.note.key} [${n.note.subject}]${position}`));
        row.append(h("blockquote", "paper-excerpt", n.excerpt));
        nodes.push(row);
      }
    }

    if (r.task) {
      const row = h("div", "row paper-task");
      const open = h("button", "small primary", zh ? "打开论文简报" : "Open briefing");
      open.type = "button";
      open.onclick = () => {
        els.paper.close();
        panel.close();
        openConversation(rootId(r.task!.id));
      };
      row.append(open);
      nodes.push(row);
    }
    if (r.understandingTask) {
      const row = h("div", "row paper-task");
      const open = h("button", "small primary", zh ? "打开文章解读" : "Open article analysis");
      open.type = "button";
      open.onclick = () => {
        els.paper.close();
        panel.close();
        openConversation(rootId(r.understandingTask!.id));
      };
      row.append(open);
      nodes.push(row);
    } else if (r.article?.fetched) {
      nodes.push(h("p", "hint", zh ? "已保存文章信息，暂无可用于解读的正文。" : "Article details saved. No readable text is available for analysis."));
    }
    els.paperResult.replaceChildren(...nodes);
  }

  async function importMaterial(brief: boolean): Promise<void> {
    const text = els.paperText.value.trim();
    if (!text) {
      els.paperMsg.textContent = t("importPlaceholder");
      els.paperText.focus();
      return;
    }
    if (els.paperBrief.disabled || els.paperSaveOnly.disabled) return;
    els.paperBrief.disabled = true;
    els.paperSaveOnly.disabled = true;
    els.paperMsg.textContent = t(brief ? "importBriefing" : "importSaving");
    els.paperResult.replaceChildren();
    try {
      const r = await api<PaperIntakeView>("/v1/papers", { text, effort: els.paperEffort.value, brief, read: els.paperRead.checked });
      els.paperMsg.textContent = t(r.created ? "importSaved" : "importExisting");
      els.paperText.value = "";
      renderPaperIntake(r);
      void refreshLibrary();
    } catch (err) {
      setPanelError(els.paperMsg, err);
    } finally {
      els.paperBrief.disabled = false;
      els.paperSaveOnly.disabled = false;
    }
  }

  els.libraryImportBtn.onclick = () => {
    els.paperMsg.textContent = "";
    els.paperResult.replaceChildren();
    els.paper.showModal();
    els.paperText.focus();
  };
  els.paperFormEl.onsubmit = (e) => e.preventDefault();
  els.paperClose.onclick = () => els.paper.close();
  els.paperBrief.onclick = () => void importMaterial(true);
  els.paperSaveOnly.onclick = () => void importMaterial(false);
  els.paperText.onkeydown = (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void importMaterial(true);
    }
  };

  return { show };
}
