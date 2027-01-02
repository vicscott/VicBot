import type { AgentProposalSummary, pendingProposalDetail } from '../../../src/knowledge/proposals';
import { folds } from "./folds";
import { uuid } from '../../core/uuid';
import "./memory.css";
import type { MemoryArea, MemoryCandidate, MemoryHitView, MemoryNoteView, MemoryRevision, MemorySearchView, MemoryView, ShortMemoryView } from "../../../src/types";
import { api, ApiError } from "../../core/connection";
import { button, h, swap, toast, tr, when, type Kid } from "../../core/dom";
import type { Section } from "../../core/feature";
import { choice, confirmed, dialog, form, group, line, lines, loaded, problemText, type Field } from "../../core/kit";
import { href } from "../../core/router";
import { data } from "../../core/store";

type Note = MemoryNoteView | MemoryHitView;
type Kind = "all" | "long" | "short";

const AREA: Record<MemoryArea, () => string> = {
  general: () => tr("通用", "General"),
  research: () => tr("科研", "Research"),
  life: () => tr("生活", "Life"),
};
const REACH: Record<Note["visibility"], () => string> = {
  project: () => tr("只在它所属的项目", "Only in its project"),
  global: () => tr("所有项目", "All projects"),
};
const ORIGIN: Record<Note["origin"], () => string> = {
  person: () => tr("由你提供", "Provided by you"),
  model: () => tr("模型推断", "Inferred by a model"),
  plugin: () => tr("插件提取", "Found by a plugin"),
  external: () => tr("外部资料", "From a source"),
  legacy: () => tr("旧记录", "Older record"),
};
const CHANGE: Record<MemoryRevision["action"], () => string> = {
  correct: () => tr("改了内容", "Text changed"),
  recall: () => tr("改了是否使用", "Use changed"),
  scope: () => tr("改了可见范围", "Visibility changed"),
  area: () => tr("改了领域", "Area changed"),
  delete: () => tr("删除", "Deleted"),
  restore: () => tr("恢复", "Restored"),
};

/** The host gives its reason for a match in English, and no score beside it. */
export function reason({ why, whole }: Pick<MemoryHitView, "why" | "whole">): string {
  const terms = /^shares terms: (.+)$/.exec(why)?.[1];
  return terms ? tr(`匹配词：${terms}`, `Matching terms: ${terms}`) : whole ? tr("名称直接对上", "Matches by name") : why;
}

/** True when every word is somewhere in the texts. No words hold everywhere. */
export function holds(words: string, ...texts: string[]): boolean {
  const all = texts.join("\n").toLowerCase();
  return words.toLowerCase().split(/\s+/).every((word) => all.includes(word));
}

/** The message a memory was taken from. With none at hand the host writes `row:<task>`, which names no message. */
export const messageOf = (ref: string | null | undefined): string | undefined => /^row:(\d+)$/.exec(ref ?? "")?.[1];

const options = (names: Record<string, () => string>) => Object.entries(names).map(([key, name]): [string, string] => [key, name()]);
const areaField = (value: MemoryArea): Field => ({ name: "area", label: tr("领域", "Area"), value, options: options(AREA) });
const reachField = (value: Note["visibility"]): Field => ({ name: "visibility", label: tr("可见范围", "Visible in"), value, options: options(REACH) });

const link = (label: string, to: string) => Object.assign(h("a", "", label), { href: to });

/** What it says, then where it stands, with the way back to where it came from. */
function about(text: string, facts: Kid[], task: string | null, ref?: string | null): HTMLElement {
  const message = messageOf(ref);
  return h(
    "span",
    "memory-about",
    h("span", "memory-text", text),
    h(
      "span",
      "memory-facts",
      ...facts.map((fact) => fact && h("span", "", fact)),
      task && (message ? link(tr("来源消息", "Source message"), href("open", task, message)) : link(tr("来源对话", "Source conversation"), href("open", task))),
      ref?.startsWith("library:") && link(tr("知识库原文", "Source in Library"), href("library", "item", ref.slice(8))),
    ),
  );
}

function showShort({ title, facts, progress, told, state }: ShortMemoryView): void {
  const parts: [string, string][] = [
    [tr("事实", "Facts"), facts],
    [tr("进度", "Progress"), progress],
    [tr("已经告诉你的", "Already told you"), told],
    [tr("目标", "Objective"), state?.objective ?? ""],
    [tr("当前重点", "Current focus"), state?.currentFocus ?? ""],
    [tr("待续步骤", "Still to do"), state?.pending.join("\n") ?? ""],
    [tr("最近的成果", "Latest result"), state?.deliverable?.slice(0, 500) ?? ""],
  ];
  const known = parts.filter(([, text]) => text.trim());
  dialog(title || tr("对话", "Conversation"), ...(known.length ? known.map(([name, text]) => group(name, "", h("p", "memory-text", text))) : [h("p", "hint", tr("这个对话还没有记下什么。", "Nothing is noted for this conversation yet."))]));
}

export const memory: Section = {
  id: "memory",
  group: "app",
  title: () => tr("记忆", "Memory"),
  mount(host) {
    const fold = folds();
    const edits = data.meta?.you.scope !== "notify";
    let view: MemoryView | undefined;
    let found: MemorySearchView | undefined;
    let words = "";
    let problem = "";
    let kind: Kind = "all";
    let turn = 0;
    let pause: Timer | undefined;
    const search = h("input", "field");
    search.type = "search";
    search.placeholder = search.ariaLabel = tr("搜索记忆", "Search memory");
    const state = h("p", "hint");
    state.role = "status";
    const inbox = h("div");
    const long = h("div", "memory-long");
    const short = h("div");
    const body = h("div", "section");
    host.append(
      group(
        "",
        "",
        search,
        choice<Kind>("memory-kind", tr("显示", "Show"), [["all", tr("全部", "All")], ["long", tr("长期", "Long-term")], ["short", tr("短期", "Short-term")]], kind, (next) => {
          kind = next;
          draw();
        }),
        state,
      ),
      body,
    );

    /** The host ranks by its index, and reaches notes older than the ones listed here. */
    const look = async () => {
      const mine = ++turn;
      const asked = search.value.trim();
      const result = asked ? await api<MemorySearchView>(`/v1/memory/search?q=${encodeURIComponent(asked)}`).catch((err: Error) => err) : undefined;
      if (mine !== turn) return;
      words = asked;
      problem = result instanceof Error ? problemText(result) : "";
      found = result instanceof Error ? undefined : result;
      draw();
    };
    const refresh = () => Promise.all([look(), box.reload()]);

    // Editing happens in a window of its own, so drawing these lists again never takes away typed words.
    const open = (note: Note) => {
      const at = `/v1/memory/${encodeURIComponent(note.id)}`;
      let text = note.text.trim();
      let version: number | undefined = note.version;
      const save = async (next: Record<string, string>) => {
        let kept = false;
        try {
          if (next.text !== text) {
            const { notes } = await api<MemoryView>(`${at}/correct`, { body: { text: next.text, expectedVersion: version } });
            // The words are in, so another try after a failure below sends only what is left.
            text = next.text!;
            version = notes.find((item) => item.id === note.id)?.version;
            kept = true;
          }
          if (next.area !== note.area || next.visibility !== note.visibility || next.recall !== String(note.recall)) {
            await api(`${at}/control`, { body: { area: next.area, visibility: next.visibility, recall: next.recall === "true", expectedVersion: version } });
          }
        } catch (err) {
          const why = err instanceof ApiError && err.status === 409 ? tr("它刚在别处改过。先复制你写的内容，再关掉窗口重新打开。", "It was just changed elsewhere. Copy your text, then close this window and open it again.") : problemText(err);
          throw new Error(kept ? tr(`内容已经保存，但其他设置没有：${why}`, `The text is saved, but the other settings are not: ${why}`) : why);
        } finally {
          await refresh();
        }
        sheet.close();
      };
      const past = h("div");
      const sheet = dialog(
        note.subject || note.key,
        h("p", "hint", tr(`上次更新 ${note.updated} · 版本 ${note.version}`, `Last updated ${note.updated} · Version ${note.version}`)),
        edits
          ? form(
              [
                { name: "text", label: tr("内容", "Text"), value: note.text, rows: 6 },
                areaField(note.area),
                reachField(note.visibility),
                { name: "recall", label: tr("用在以后的回答里", "Use in later answers"), value: String(note.recall), options: [["true", tr("用", "Yes")], ["false", tr("不用，只保留", "No, only keep it")]] },
              ],
              tr("保存", "Save"),
              save,
            )
          : h("p", "memory-text", note.text),
        fold(tr("修改记录", "History"), "", past),
      );
      loaded(past, () => api<{ revisions: MemoryRevision[] }>(`${at}/revisions`), ({ revisions }) =>
        revisions.length
          ? lines(...revisions.map((item) => line(CHANGE[item.action]?.() ?? item.action, `${when(item.at)} · ${item.device === "local" ? tr("主机", "Host") : item.device}`)))
          : h("p", "hint", tr("还没有改过。", "Not changed yet.")),
      );
    };

    const noteLine = (note: Note) =>
      line(
        note.subject || note.key,
        about(
          note.text,
          ["why" in note && reason(note), ORIGIN[note.origin]?.(), AREA[note.area]?.(), note.visibility === "global" ? REACH.global() : note.projectLabel, !note.recall && tr("已停用，不会再想起", "Kept, but not recalled"), note.updated.slice(0, 10)],
          note.source,
          note.sourceRef,
        ),
        button("small", edits ? tr("修改", "Edit") : tr("查看", "View"), () => open(note)),
      );

    const suggestionLine = ({ id, taskId, write }: MemoryCandidate) => {
      const name = write.subject || tr("记忆建议", "Suggested memory");
      const answer = (body: Record<string, unknown>) => api(`/v1/memory/inbox/${encodeURIComponent(id)}`, { body });
      const review = () => {
        const sheet = dialog(
          name,
          form([{ name: "text", label: tr("内容", "Text"), value: write.text, rows: 5, maxLength: 2000 }, areaField(write.area), reachField(write.visibility ?? "project")], tr("存入长期记忆", "Save to long-term memory"), async ({ text, area, visibility }) => {
            await answer({ action: "accept", text, area, visibility });
            await refresh();
            sheet.close();
            toast(tr("已存入长期记忆。", "Saved to long-term memory."));
          }),
        );
      };
      return line(
        name,
        about(write.text, [AREA[write.area]?.()], taskId, write.sourceRef),
        edits && button("small", tr("查看并存入", "Review and save"), review),
        edits &&
          confirmed("small", tr("忽略", "Dismiss"), tr("再点一次忽略", "Press again to dismiss"), async () => {
            await answer({ action: "reject" });
            await refresh();
          }),
      );
    };

    const shortLine = (entry: ShortMemoryView) =>
      line(link(entry.title || tr("对话", "Conversation"), href("open", entry.taskId)), [entry.updatedAt && when(entry.updatedAt), entry.factsExcerpt].filter(Boolean).join(" · "), button("small", tr("查看", "View"), () => showShort(entry)));

    const draw = () => {
      if (!view) return;
      const hits = found?.hits ?? [];
      const notes: Note[] = [...hits, ...view.notes.filter((note) => !hits.some((hit) => hit.id === note.id) && holds(words, note.subject, note.key, note.text, note.projectLabel))];
      const talks = view.short.filter((entry) => holds(words, entry.title, entry.goal, entry.facts, entry.progress, entry.told));
      const waiting = view.candidates ?? [];
      const clashes = view.conflicts ?? [];
      const { index } = found ?? view;
      state.textContent = [
        index.status === "fresh" ? "" : tr("全文索引暂不可用，现在直接搜索记忆文件。", "The full-text index is unavailable, so search reads the note files."),
        view.truncated && tr(`这里只列出最新的 ${view.notes.length} 条，更早的用搜索能找到。`, `Only the newest ${view.notes.length} are listed here. Search finds older ones.`),
        // Both numbers, so a match behind the chosen kind is not missed.
        words && tr(`找到长期 ${notes.length} 条，短期 ${talks.length} 条。`, `Found ${notes.length} long-term and ${talks.length} short-term.`),
        problem && tr(`主机没有完成搜索：${problem}`, `The host could not search: ${problem}`),
      ].filter(Boolean).join(" ");
      state.hidden = !state.textContent;
      inbox.hidden = !waiting.length || !!words;
      long.hidden = kind === "short";
      short.hidden = kind === "long";
      swap(inbox, fold(`${tr("等你确认", "To confirm")} · ${waiting.length}`, tr("VicBot 觉得值得记住的事。你存入以后才会用到。", "Things VicBot thinks are worth remembering. They are used only once you save them."), lines(...waiting.map(suggestionLine))));
      const names = clashes.map((clash) => `${clash.key} (${clash.projectLabel})`).join(tr("、", ", "));
      swap(
        long,
        (words || kind === "long" || clashes.length ? group : fold)(
          `${tr("长期记忆", "Long-term memory")} · ${notes.length}`,
          "",
          clashes.length > 0 && h("p", "memory-conflict", tr(`有 ${clashes.length} 个名字被几条旧笔记同时使用，没有自动合并，请核对：${names}`, `More than one older note uses the same name. They were not merged, so please check: ${names}`)),
          notes.length ? lines(...notes.map(noteLine)) : h("p", "hint", words ? tr("没有符合的长期记忆。", "No long-term note matches.") : tr("还没有长期记忆。", "No long-term notes yet.")),
        ),
      );
      swap(
        short,
        (words || kind === "short" ? group : fold)(
          `${tr("短期记忆", "Short-term memory")} · ${talks.length}`,
          tr("每个对话自己的事实和进度，只在继续那个对话时用到。", "The facts and progress of each conversation, used only when that conversation goes on."),
          talks.length ? lines(...talks.map(shortLine)) : h("p", "hint", words ? tr("没有符合的短期记忆。", "No short-term entry matches.") : tr("还没有短期记忆。", "No short-term memory yet.")),
        ),
      );
    };

    const proposals = h('div');
    const organize = () => {
      let last = { goal: '', project: '', id: '' };
      const sheet = dialog(tr('整理项目 Wiki', 'Organize project Wiki'), form([
        { name: 'project', label: tr('已有项目名', 'Existing project name'), maxLength: 100 },
        { name: 'topic', label: tr('整理主题', 'Topic'), rows: 2, maxLength: 500 },
      ], tr('启动整理任务', 'Start review task'), async values => {
        const project = values.project!.trim();
        const topic = values.topic!.trim();
        if (!project || !topic) throw Error(tr('请填写项目和主题。', 'Enter a project and topic.'));
        const goal = tr(`整理项目 Wiki 中的“${topic}”。使用 project_context、wiki_search 和 knowledge_query 查找已有页面及项目证据，逐项核对来源和版本，区分已确认的决定、冲突和待确认项。仅通过 wiki_propose 提交带来源的草稿，更新时注明 expectedVersion。无可核对的证据时说明缺口，停止提交。`,
          `Organize the project Wiki for “${topic}”. Use project_context, wiki_search and knowledge_query to check existing pages, project evidence and versions. Separate confirmed decisions, conflicts and open questions. Submit a sourced draft via wiki_propose only, including expectedVersion for updates. If evidence is missing, report the gap and skip submission.`);
        if (last.goal !== goal || last.project !== project) last = { goal, project, id: uuid() };
        await api('/v1/events', { body: { type: 'task.create', id: last.id, knowledgeProject: project, goal } });
        sheet.close();
        toast(tr('已启动任务。完成后回到记忆设置审核提案。', 'Task started. Return to Memory to review its proposal.'));
      }, h('p', 'hint', tr('任务会调用模型。草稿经你审核后才写入 Wiki。', 'This task uses a model. Drafts require your approval before publication.'))));
    };
    const proposalBox = data.meta?.you.scope === 'full' ? loaded(proposals,
      () => api<{ proposals: AgentProposalSummary[]; conflicts?: { title:string; scope:string; reasons:string[] }[] }>('/v1/memory/proposals?status=pending'),
      ({ proposals: pending, conflicts = [] }) => [
        conflicts.length ? fold(tr(`Wiki 冲突 · ${conflicts.length}`, `Wiki conflicts · ${conflicts.length}`),
          tr('请核对原始记录。冲突页面不会自动更新。','Check the original records. Conflicting pages stay unchanged.'),
          lines(...conflicts.map(item=>line(item.title,[item.scope,...item.reasons].join(' · '))))) : null,
        pending.length ? fold(tr(`知识提案 · ${pending.length}`, `Knowledge proposals · ${pending.length}`),
        tr('核对全文和来源后再决定是否写入。', 'Check the text and sources before accepting.'),
        lines(...pending.map(item => line(item.subject, [item.kind === 'wiki' ? 'Wiki' : tr('记忆更正', 'Correction'), item.scope, item.excerpt].join(' · '),
          button('small', tr('审核', 'Review'), () => {
            const pane = h('div');
            const sheet = dialog(item.subject, pane);
            const url = `/v1/memory/proposals/${encodeURIComponent(item.id)}/review`;
            const decide = async (action: 'accept' | 'reject') => {
              await api(url, { body: { action } });
              sheet.close();
              await Promise.all([refresh(), proposalBox?.reload()]);
            };
            loaded(pane, () => api<NonNullable<ReturnType<typeof pendingProposalDetail>>>(url), detail => [
              h('p', 'hint', [item.scope, detail.expectedVersion != null && `v${detail.expectedVersion}`].filter(Boolean).join(' · ')),
              detail.maintenance && h('p', 'hint', detail.maintenance.reason === 'source-advanced'
                ? tr('来源版本已变化，正文保持原样。请确认新版来源仍然支持原文。','Source versions changed. Verify the unchanged text against the new sources.')
                : tr('草稿来自新交付的报告。','Draft based on a newer delivered report.')),
              detail.maintenance && h('p', 'hint', detail.maintenance.sources.map(s=>`${s.kind} ${s.id} · ${s.citedVersion} → ${s.currentVersion ?? '?'}`).join(' · ')),
              h('p', 'memory-text', detail.text),
              h('p', 'hint', tr('来源', 'Sources') + ' · ' + detail.sources.join(' · ')),
              detail.proposal.review && h('p', 'hint', `${detail.proposal.review.recommendation} · ${detail.proposal.review.note}`),
              confirmed('small', tr('接受', 'Accept'), tr('确认写入', 'Confirm save'), () => decide('accept')),
              confirmed('small', tr('拒绝', 'Reject'), tr('确认拒绝', 'Confirm rejection'), () => decide('reject')),
            ]);
          }),
        )))) : null],
    ) : undefined;
    const box = loaded(body, () => api<MemoryView>("/v1/memory"), (next) => {
      view = next;
      draw();
      return [inbox, proposalBox && button('small', tr('整理项目 Wiki', 'Organize project Wiki'), organize), proposals, long, short];
    });
    search.oninput = () => {
      clearTimeout(pause);
      pause = setTimeout(() => void look(), 220);
    };
    return {
      destroy() {
        turn++;
        clearTimeout(pause);
        proposalBox?.destroy();
        box.destroy();
      },
    };
  },
};
