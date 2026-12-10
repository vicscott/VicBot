import type { ArticleClaim, ArticleDetail, ArticleEvidence, ArticleMemoryStatus, ArticleRecovery, ArticleUnderstanding, DataDescription, LibraryView, PaperCandidate, PaperLookupParsed, PaperLookupResult, SavedSource, Task } from "../src/types";

type MakeElement = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => HTMLElementTagNameMap[K];
type LibraryApi = <T>(path: string, body?: unknown) => Promise<T>;
type AuthFetch = (path: string, init?: RequestInit) => Promise<Response>;

export interface LibraryElements {
  libraryBtn: HTMLButtonElement;
  paperBtn: HTMLButtonElement;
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
  library: HTMLDialogElement;
  libraryFormEl: HTMLFormElement;
  libraryQ: HTMLInputElement;
  librarySearch: HTMLButtonElement;
  libraryInterpret: HTMLElement;
  libraryCandidates: HTMLElement;
  libraryTags: HTMLElement;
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
  libraryClose: HTMLButtonElement;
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

export function initLibrary(deps: LibraryDeps): void {
  const { els, state, h, api, authFetch, setPanelError, safeHttpUrl, k, openConversation, rootId, markdown: renderMarkdown } = deps;
  let libraryFilterTimer: ReturnType<typeof setTimeout> | undefined;
  let libraryRenderSeq = 0;
  let libraryLookupSeq = 0;

  function libraryStatusText(item: SavedSource): string {
    switch (item.status) {
      case "reachable":
        return item.httpStatus !== null ? `reachable ${item.httpStatus}` : "reachable";
      case "unreadable":
        return "reachable · no readable text";
      case "blocked":
        return "blocked by policy";
      case "failed":
        return item.httpStatus !== null ? `failed ${item.httpStatus}` : "failed";
      default:
        return "not checked";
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
    const detail = item.originDetail && item.originDetail.toLowerCase() !== how.toLowerCase() ? item.originDetail : null;
    return [how, item.rootId ? `from #${item.rootId}` : null, detail].filter(Boolean).join(" · ");
  }

  function libraryProviderLabel(provider: PaperCandidate["provider"]): string {
    if (provider === "openalex") return "OpenAlex";
    if (provider === "crossref") return "Crossref";
    if (provider === "pubmed") return "PubMed";
    return "Direct URL";
  }

  function libraryInterpretation(parsed: PaperLookupParsed): string {
    switch (parsed.kind) {
      case "doi":
        return `DOI ${parsed.doi}`;
      case "url":
        return "A public URL; no catalog request was made";
      case "title":
        return parsed.author ? `Title search: “${parsed.title}” by ${parsed.author}` : `Title search: “${parsed.title}”`;
      case "author":
        return `Works by ${parsed.author}${parsed.year ? ` in ${parsed.year}` : ""}`;
      case "keywords": {
        const terms = [parsed.keywords, parsed.author ? `by ${parsed.author}` : null, parsed.venue, parsed.year ? String(parsed.year) : null]
          .filter((value): value is string => !!value)
          .join(" · ");
        return `Keyword search: ${terms}`;
      }
      case "topic":
        return `Topic search: “${parsed.topic ?? ""}”${parsed.year ? ` (${parsed.year})` : ""}`;
    }
  }

  function resetLibraryFindButton(): void {
    const scope = state.meta?.you.scope ?? "notify";
    els.librarySearch.disabled = false;
    els.librarySearch.textContent = scope === "full" ? "Find paper" : "Find link";
    els.librarySearch.title =
      scope === "full" ? "Look up a DOI, title, author, keywords or URL" : "A pasted URL resolves locally; DOI and text lookup need a full-scope device.";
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
    if (result.exact) head.append(h("span", "lib-cand-badge exact", candidate.match === "doi" ? "Exact DOI" : "Direct link"));
    head.append(h("span", "lib-cand-badge", libraryProviderLabel(candidate.provider)));
    if (candidate.savedId) head.append(h("span", "lib-cand-badge saved", "Saved"));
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
      const save = h("button", "small primary", "Save to library");
      save.type = "button";
      save.onclick = () => void saveCandidate(candidate);
      actions.append(save);
    }
    if (candidate.savedId) actions.append(h("span", "hint", "Already in your library."));
    else if (scope === "notify") actions.append(h("span", "hint", "Read-only device."));
    if (actions.childElementCount) card.append(actions);
    return card;
  }

  function renderLibraryLookup(result: PaperLookupResult): void {
    state.libraryLookup = result;
    els.libraryInterpret.hidden = false;
    const kind = result.exact
      ? result.parsed.kind === "url"
        ? "direct link"
        : "exact identifier"
      : result.candidates.length === 1
        ? "best match — confirm before saving"
        : "candidate matches — confirm before saving";
    els.libraryInterpret.textContent = `${libraryInterpretation(result.parsed)} · ${kind}`;
    const nodes = result.candidates.map((candidate) => libraryCandidateNode(candidate, result));
    if (result.note) nodes.push(h("p", "hint lib-cand-note", result.note));
    if (!result.candidates.length && !result.note) nodes.push(h("p", "hint lib-cand-note", "No matching paper was found."));
    els.libraryCandidates.replaceChildren(...nodes);
  }

  async function findLibrary(): Promise<void> {
    const query = els.libraryQ.value.trim();
    if (!query) {
      els.libraryMsg.textContent = "Enter a DOI, title, author, keywords or public URL.";
      els.libraryQ.focus();
      return;
    }
    const seq = ++libraryLookupSeq;
    els.librarySearch.disabled = true;
    els.librarySearch.textContent = "Finding…";
    els.libraryMsg.textContent = "Looking up the paper…";
    try {
      const result = await api<PaperLookupResult>("/v1/library/lookup", { query });
      if (seq !== libraryLookupSeq) return;
      renderLibraryLookup(result);
      const allSaved = result.candidates.length > 0 && result.candidates.every((candidate) => candidate.savedId);
      els.libraryMsg.textContent = result.candidates.length
        ? allSaved
          ? "Already in your library."
          : result.exact
            ? "Exact identifier found. Save it to the library."
            : "Confirm this is the paper you meant before saving."
        : result.note ?? "No matching paper was found.";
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
    els.libraryMsg.textContent = "Saving…";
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
      els.libraryMsg.textContent = r.created
        ? `Saved “${r.item.title ?? r.item.url}”.`
        : r.mergedBy === "doi"
          ? `Already saved under the same DOI: “${r.item.title ?? r.item.url}”.`
          : "Already saved; merged the fields.";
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
    els.librarySave.textContent = "Save changes";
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
    els.librarySave.textContent = "Save changes";
    els.libraryCancelEdit.hidden = false;
    els.libraryTitle.focus();
    els.libraryForm.scrollIntoView({ block: "nearest" });
  }

  function libraryNode(item: SavedSource): HTMLElement {
    const li = h("li", "lib-item");
    li.dataset.source = item.id;
    const head = h("div", "lib-head");
    const href = safeHttpUrl(item.url);
    const title = item.articlePaper?.title?.trim() || item.articleMetadata?.title?.trim() || item.title?.trim() || item.url;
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
    if (item.note) li.append(h("p", "lib-note", item.note));

    if (item.articleMetadata || item.articlePaper || item.articleEvidence?.length || item.articleUnderstanding) li.append(articleSummaryNode(item));

    const detail = h("div", "lib-detail");
    if (item.doi) detail.append(h("code", "lib-doi", `doi:${item.doi}`));
    detail.append(h("code", "lib-url", item.url));
    if (item.checkedAt) {
      const bits = [
        `checked ${new Date(item.checkedAt).toLocaleString()}`,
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
      const edit = h("button", "ghost small", "Edit");
      edit.type = "button";
      edit.onclick = () => editLibrary(item);
      const remove = h("button", "ghost small danger", "Remove");
      remove.type = "button";
      remove.onclick = () => void removeLibrary(item);
      actions.append(edit, remove);
    }
    if (item.articleMetadata || item.articlePaper || item.articleEvidence?.length || item.articleUnderstanding) {
      const read = h("button", "small", "Read article");
      read.type = "button";
      read.onclick = () => {
        const host = h("div", "lib-article-detail");
        read.disabled = true;
        read.textContent = "Reading…";
        host.append(h("p", "hint", "Loading the saved article evidence…"));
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
            read.textContent = "Refresh article";
          });
      };
      actions.append(read);
      if (scope !== "notify" && item.articleEvidence?.length) {
        const understand = h("button", "small", item.understandingTaskId ? "Understand again" : "Understand");
        understand.type = "button";
        understand.title = "Read only the saved excerpts and extract the research question, conclusions, methods, data, findings, limitations and gaps.";
        understand.onclick = () => void understandSaved(item, understand);
        actions.append(understand);
      }
    }
    if (scope === "full") {
      const check = h("button", "small", item.status === "unchecked" ? "Check link" : "Check again");
      check.type = "button";
      check.title = "Fetch once with the guarded fetcher; stores the result, not the page.";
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
    box.append(h("summary", "", brief ? "Structured brief" : "Article metadata & understanding"));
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
      if (metadata.accountName) rows.push(`Account: ${metadata.accountName}${metadata.accountAlias ? ` (${metadata.accountAlias})` : ""}`);
      if (metadata.author) rows.push(`Author: ${metadata.author}`);
      if (metadata.publishedAt) rows.push(`Published: ${metadata.publishedAt}`);
      rows.push(`Type: ${metadata.articleType} · ${metadata.source === "forwarded_card" ? "forwarded card only" : "page extracted"}`);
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
      recoveryBox.append(h("strong", "", `Paper search: ${recovery.status}`));
      if (recovery.reason) recoveryBox.append(h("p", "hint", recovery.reason));
      if (recovery.queries.length) recoveryBox.append(h("p", "hint", `Queries: ${recovery.queries.join(" · ")}`));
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
    box.append(h("summary", "", brief ? "Structured brief" : "Article metadata & understanding"));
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
      recoveryBox.append(h("strong", "", `Paper search: ${recovery.status}`));
      if (recovery.reason) recoveryBox.append(h("p", "hint", recovery.reason));
      if (recovery.queries.length) recoveryBox.append(h("p", "hint", `Queries: ${recovery.queries.join(" · ")}`));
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
    else if (detail.evidence.length) box.append(h("p", "hint", "Evidence saved. Choose Understand to extract the research question, conclusions, methods, data and gaps."));
    return box;
  }

  function understandingNode(understanding: ArticleUnderstanding): HTMLElement {
    const box = h("div", "lib-understanding");
    const generated = understanding.generatedAt ? ` · ${new Date(understanding.generatedAt).toLocaleString()}` : "";
    box.append(h("strong", "", `Understanding: ${understanding.status}${generated}`));
    if (understanding.firstAuthor || understanding.correspondingAuthors?.length || understanding.firstAffiliation) {
      box.append(h("p", "lib-article-meta", [
        understanding.firstAuthor ? `First author: ${understanding.firstAuthor}` : null,
        understanding.correspondingAuthors?.length ? `Corresponding authors: ${understanding.correspondingAuthors.join("; ")}` : null,
        understanding.firstAffiliation ? `First affiliation: ${understanding.firstAffiliation}` : null,
      ].filter(Boolean).join("\n")));
    }
    if (understanding.researchQuestion) {
      const question = h("section", "lib-understanding-section");
      question.append(h("h5", "", "Research question"));
      question.append(claimNode({ text: understanding.researchQuestion, evidenceIds: understanding.researchQuestionEvidenceIds }));
      box.append(question);
    }
    box.append(
      claimsSection("Conclusions", understanding.conclusions),
      claimsSection("Methods", understanding.methods),
      dataSection(understanding.data),
      claimsSection("Findings", understanding.findings),
      claimsSection("Limitations", understanding.limitations),
      claimsSection("WeChat commentary", understanding.wechatCommentary ?? []),
      claimsSection("VicBot commentary", understanding.vicbotCommentary ?? []),
    );
    if (understanding.keywords?.length) box.append(h("p", "lib-understanding-keywords", `Keywords: ${understanding.keywords.join(", ")}`));
    if (understanding.gaps?.length) {
      const gaps = h("section", "lib-understanding-section lib-understanding-gaps");
      gaps.append(h("h5", "", "Not stated in the evidence"));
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
    if (!claims.length) section.append(h("p", "hint", "Not stated in the supplied evidence."));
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
    section.append(h("h5", "", "Data"));
    if (!data.length) section.append(h("p", "hint", "No dataset or data source was stated in the supplied evidence."));
    for (const dataset of data) {
      const row = h("div", "lib-understanding-data");
      row.append(h("strong", "", dataset.name ?? "Dataset"));
      const lines = [
        dataset.source ? `Source: ${dataset.source}` : null,
        dataset.sample ? `Sample: ${dataset.sample}` : null,
        dataset.variables?.length ? `Variables: ${dataset.variables.join(", ")}` : null,
        dataset.availability ? `Availability: ${dataset.availability}` : null,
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
      row.append(h("span", "hint", `Understanding ${task.id}: ${task.status}${task.statusReason ? ` · ${task.statusReason}` : ""}`));
      const open = h("button", "small primary", "Open understanding");
      open.type = "button";
      open.onclick = () => {
        els.library.close();
        openConversation(rootId(task.id));
      };
      row.append(open);
      nodes.push(row);
    }
    if (detail.evidence.length) {
      const evidence = h("details", "lib-article-evidence");
      evidence.append(h("summary", "", `${detail.evidence.length} saved evidence excerpt${detail.evidence.length === 1 ? "" : "s"}`));
      evidence.append(...detail.evidence.map(evidenceNode));
      nodes.push(evidence);
    }
    if (detail.content) {
      const content = h("details", "lib-article-content");
      content.append(h("summary", "", "Extracted article text"));
      content.append(h("pre", "", detail.content));
      nodes.push(content);
    }
    if (!detail.evidence.length) nodes.push(h("p", "hint", "No readable page evidence was stored. Re-forward with Read WeChat page enabled to extract it."));
    host.replaceChildren(...nodes);
  }

  function evidenceNode(evidence: ArticleEvidence): HTMLElement {
    const box = h("article", "lib-evidence");
    box.append(h("strong", "", `${evidence.id} · ${evidence.section}`));
    box.append(h("p", "", evidence.text));
    const href = safeHttpUrl(evidence.sourceUrl);
    if (href) {
      const link = h("a", "hint", "Source article");
      link.href = href;
      link.target = "_blank";
      link.rel = "noreferrer noopener";
      box.append(link);
    }
    return box;
  }

  async function understandSaved(item: SavedSource, button: HTMLButtonElement): Promise<void> {
    button.disabled = true;
    button.textContent = "Starting…";
    els.libraryMsg.textContent = "Starting article understanding from the saved evidence…";
    try {
      const force = item.articleUnderstanding?.status === "complete" || item.articleUnderstanding?.status === "partial";
      const result = await api<{ item: SavedSource; task: Task }>(`/v1/library/${encodeURIComponent(item.id)}/article/understand`, { effort: "standard", force });
      await renderLibrary();
      const row = h("div", "row paper-task");
      row.append(h("span", "hint", `Understanding ${result.task.id} started (${result.task.status}).`));
      const open = h("button", "small primary", "Open understanding");
      open.type = "button";
      open.onclick = () => {
        els.library.close();
        openConversation(rootId(result.task.id));
      };
      row.append(open);
      els.libraryMsg.replaceChildren(row);
    } catch (err) {
      setPanelError(els.libraryMsg, err);
      button.disabled = false;
      button.textContent = item.understandingTaskId ? "Understand again" : "Understand";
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
    els.libraryQ.placeholder =
      scope === "full" ? "DOI, title, author, keywords or public URL" : "Paste a public URL, or search saved sources";
    resetLibraryFindButton();
    if (scope === "notify" || !state.libraryEditing) els.libraryForm.hidden = true;

    const chips: HTMLElement[] = [];
    if (state.libraryTag) {
      const clear = h("button", "tag on", `#${state.libraryTag} ✕`);
      clear.type = "button";
      clear.title = "Clear the tag filter";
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
        els.libraryList.append(h("li", "lib-empty", `Showing the first ${shown.length} of ${view.items.length} matches. Search or pick a tag to narrow; export carries the whole library.`));
    } else
      els.libraryList.replaceChildren(
        h(
          "li",
          "lib-empty",
          view.total
            ? "No saved sources match this search."
            : "No saved sources yet. Paste a URL or enter a DOI, title, author or keywords above and choose Find paper.",
        ),
      );

    const filtered = Boolean(q || state.libraryTag);
    const count = filtered ? `${view.matched} of ${view.total} saved` : `${view.total} saved`;
    els.libraryMsg.textContent = `${count}${view.total >= view.cap ? ` · full at ${view.cap}` : ""}`;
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
            els.libraryMsg.textContent = "This saved source is no longer available.";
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
    if (!els.library.open) els.libraryBtn.click();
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
    button.textContent = "Checking…";
    els.libraryMsg.textContent = "Fetching once with the guarded fetcher. Only the result is stored.";
    try {
      const r = await api<SavedSource>(`/v1/library/${item.id}/check`, {});
      await renderLibrary();
      const httpError = r.httpStatus !== null ? `HTTP ${r.httpStatus}` : "";
      els.libraryMsg.textContent = `${libraryStatusText(r)}${r.checkError && r.checkError !== httpError ? ` · ${r.checkError}` : ""}. Reachability is not support.`;
    } catch (err) {
      setPanelError(els.libraryMsg, err);
      button.disabled = false;
      button.textContent = item.status === "unchecked" ? "Check link" : "Check again";
    }
  }

  async function removeLibrary(item: SavedSource): Promise<void> {
    if (!window.confirm(`Remove “${item.title ?? item.url}” from the saved library?`)) return;
    try {
      await api(`/v1/library/${item.id}/delete`, {});
      if (state.libraryEditing === item.id) resetLibraryForm();
      await renderLibrary();
      els.libraryMsg.textContent = "Removed from the library.";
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
    els.libraryMsg.textContent = "Saving…";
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
      els.libraryMsg.textContent = "Saved changes.";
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

  els.libraryBtn.onclick = () => {
    resetLibraryForm();
    clearLibraryLookup();
    els.libraryQ.value = "";
    state.libraryTag = null;
    els.libraryMsg.textContent = "";
    els.library.showModal();
    void refreshLibrary();
  };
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
  els.libraryClose.onclick = () => els.library.close();

  function renderPaperIntake(r: PaperIntakeView): void {
    const nodes: HTMLElement[] = [];
    const head = h("div", "paper-saved");
    head.append(h("strong", "", r.item.title ?? r.item.url));
    head.append(h("div", "hint", `${r.created ? "saved as a new record" : "already saved; existing note kept"} · ${r.item.id} · ${r.item.url}`));
    if (r.article) {
      head.append(h("div", "hint", `WeChat article: ${r.article.url}`));
      if (!r.article.fetched) head.append(h("div", "hint", `Article read: ${r.article.note ?? "could not read the article"}`));
      if (r.paperFound === false) head.append(h("div", "hint", "No paper link was selected; structured metadata and article understanding are still available."));
      if (r.recoveryStatus === "candidates") head.append(h("div", "hint", "Possible papers are listed in Library → Read article. None was selected automatically."));
    }
    if (r.lookupNote) head.append(h("div", "hint", r.lookupNote));
    nodes.push(head);

    nodes.push(h("h4", "", r.matches.length ? `${r.matches.length} related saved record${r.matches.length === 1 ? "" : "s"}` : "No related saved records"));
    if (r.matches.length) {
      for (const m of r.matches) {
        const row = h("div", "paper-match");
        row.append(h("div", "paper-match-title", m.item.title ?? m.item.url));
        row.append(h("div", "hint", `Why recalled: ${m.why.join("; ")}`));
        if (m.excerpt) row.append(h("blockquote", "paper-excerpt", m.excerpt));
        nodes.push(row);
      }
    } else nodes.push(h("p", "hint", "No saved record shares a title, author, tag, venue or distinctive term with this paper. The library only holds what you saved."));

    if (r.notes.length) {
      nodes.push(h("h4", "", `${r.notes.length} related memory note${r.notes.length === 1 ? "" : "s"}`));
      for (const n of r.notes) {
        const row = h("div", "paper-match");
        const position = n.chunks > 0 ? ` · chunk ${n.ord + 1}/${n.chunks}` : "";
        row.append(h("div", "paper-match-title", `${n.note.key} [${n.note.subject}]${position}`));
        row.append(h("div", "hint", `Why recalled: ${n.why.join("; ")}`));
        row.append(h("blockquote", "paper-excerpt", n.excerpt));
        nodes.push(row);
      }
    }

    if (r.task) {
      const row = h("div", "row paper-task");
      row.append(h("span", "hint", `Briefing ${r.task.id} started.`));
      const open = h("button", "small primary", "Open briefing");
      open.type = "button";
      open.onclick = () => {
        els.paper.close();
        openConversation(rootId(r.task!.id));
      };
      row.append(open);
      nodes.push(row);
    }
    if (r.understandingTask) {
      const row = h("div", "row paper-task");
      row.append(h("span", "hint", `Article understanding ${r.understandingTask.id} started (${r.understandingTask.status}).`));
      const open = h("button", "small primary", "Open understanding");
      open.type = "button";
      open.onclick = () => {
        els.paper.close();
        openConversation(rootId(r.understandingTask!.id));
      };
      row.append(open);
      nodes.push(row);
    } else if (r.article?.fetched) {
      nodes.push(h("p", "hint", "No readable evidence was available for content understanding. The saved card metadata remains in Library."));
    }
    els.paperResult.replaceChildren(...nodes);
  }

  async function runPaperInbox(brief: boolean): Promise<void> {
    const text = els.paperText.value.trim();
    if (!text) {
      els.paperMsg.textContent = "Paste the forwarded post first.";
      els.paperText.focus();
      return;
    }
    if (els.paperBrief.disabled || els.paperSaveOnly.disabled) return;
    els.paperBrief.disabled = true;
    els.paperSaveOnly.disabled = true;
    els.paperMsg.textContent = brief ? "Saving, recalling related records, and starting paper/article understanding…" : "Saving and recalling related records…";
    els.paperResult.replaceChildren();
    try {
      const r = await api<PaperIntakeView>("/v1/papers", { text, effort: els.paperEffort.value, brief, read: els.paperRead.checked });
      els.paperMsg.textContent = r.created
        ? "Saved as a new record."
        : `Already saved; its existing note was kept. Your post was used for recall${r.task ? " and the briefing" : ""}.`;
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

  els.paperBtn.onclick = () => {
    els.paperMsg.textContent = "";
    els.paperResult.replaceChildren();
    els.paper.showModal();
    els.paperText.focus();
  };
  els.paperFormEl.onsubmit = (e) => e.preventDefault();
  els.paperClose.onclick = () => els.paper.close();
  els.paperBrief.onclick = () => void runPaperInbox(true);
  els.paperSaveOnly.onclick = () => void runPaperInbox(false);
  els.paperText.onkeydown = (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void runPaperInbox(true);
    }
  };
}
