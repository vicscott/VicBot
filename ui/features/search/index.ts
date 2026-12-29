import "./search.css";
import { conversationName } from "../../../src/conversation-name";
import type { SearchSnippetPart, SearchView } from "../../../src/types";
import { getLang } from "../../i18n";
import { api } from "../../core/connection";
import { errorText, h, icon, swap, toast, tr, when, type IconName } from "../../core/dom";
import { usable, type Tool } from "../../core/feature";
import { dialog, group } from "../../core/kit";
import { openAt, openMessage } from "../../core/open";
import { go } from "../../core/router";
import { statusText } from "../../core/status";
import { conversationOfTask, data, titleOf } from "../../core/store";

/** Kept for the life of the page, because one search often takes more than one look. */
let last = "";

function open(): void {
  if (document.querySelector("dialog[open]")) return;
  const find = h("input", "field");
  find.type = "search";
  find.value = last;
  find.placeholder = find.ariaLabel = tr("搜对话、消息和文献", "Search talks, messages and the library");
  const note = h("p", "hint");
  note.role = "status";
  const found = h("div", "found");
  const sheet = dialog(tr("搜索", "Search"), find, note, found);
  sheet.classList.add("search");

  const hit = (glyph: IconName, title: string, about: string, snippet: SearchSnippetPart[], to: () => unknown) => {
    const node = h("button", "hit", icon(glyph), h("strong", "", title), h("small", "", about), h("span", "", ...snippet.map((part) => (part.hit ? h("mark", "", part.text) : part.text))));
    node.type = "button";
    node.onclick = async () => {
      sheet.close();
      try {
        await to();
      } catch (err) {
        toast(errorText(err));
      }
    };
    return node;
  };
  const named = (taskId: string, title: string | null | undefined) => (data.tasks.has(taskId) ? titleOf(conversationOfTask(taskId)) : conversationName({ title: title ?? "", createdAt: 0 }, getLang()));

  let turn = 0;
  let timer: Timer | undefined;
  const run = async () => {
    clearTimeout(timer);
    const mine = ++turn;
    last = find.value.trim();
    if ([...last].length < 2) {
      note.textContent = last ? tr("再多打一个字。", "Type at least two characters.") : "";
      return found.replaceChildren();
    }
    try {
      const view = await api<SearchView>(`/v1/search?q=${encodeURIComponent(last)}&limit=10`);
      if (mine !== turn) return;
      const talks = view.conversations.map((c) => hit("talk", named(c.id, c.displayName ?? c.title), `${statusText(c.status)} · ${when(c.updatedAt)}`, c.snippet, () => openAt(conversationOfTask(c.id))));
      const messages = view.messages.map((m) =>
        hit(m.author === "person" ? "send" : "quote", m.conversationId ? named(m.conversationId, m.displayName ?? m.conversationTitle) : titleOf(""), `${m.author === "person" ? tr("你", "You") : "VicBot"} · ${when(m.ts)}`, m.snippet, () => openMessage(m.rowId)),
      );
      const sources = view.library.map((item) => hit("library", item.title, [URL.canParse(item.url) && new URL(item.url).hostname, ...item.tags.map((tag) => `#${tag}`)].filter(Boolean).join(" · "), item.snippet, () => go("library", "item", item.id)));
      swap(
        found,
        talks.length > 0 && group(tr("对话", "Talks"), "", ...talks),
        messages.length > 0 && group(tr("消息", "Messages"), "", ...messages),
        sources.length > 0 && group(tr("文献", "Library"), "", ...sources),
      );
      note.textContent = !found.childElementCount ? tr("没有找到。换个说法试试。", "Nothing found. Try other words.") : view.truncated ? tr(`每类只列出前 ${view.limit} 条，多打几个字可以缩小范围。`, `Only the first ${view.limit} of each kind are listed. More words narrow it down.`) : "";
    } catch (err) {
      if (mine === turn) note.textContent = errorText(err);
    }
  };
  // Letters still being composed are not words yet; the finished ones arrive with the event that ends it.
  const soon = (event: Event) => {
    if ((event as InputEvent).isComposing) return;
    clearTimeout(timer);
    timer = setTimeout(() => void run(), 220);
  };
  find.oninput = soon;
  find.addEventListener("compositionend", soon);
  sheet.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "Enter" && event.target === find) return void run();
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const stops = [find, ...found.querySelectorAll("button")];
    stops[(stops.indexOf(document.activeElement as HTMLButtonElement) + step + stops.length) % stops.length]!.focus();
  });
  find.focus();
  find.select();
  if (last) void run();
}

export const search: Tool = { id: "search", icon: "search", title: () => tr("搜索", "Search"), when: (meta) => !!meta.capabilities.search, open };

document.addEventListener("keydown", (event) => {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "k" || !usable([search]).length) return;
  event.preventDefault();
  open();
});
