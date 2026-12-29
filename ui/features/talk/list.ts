import { h, patch, tr, type Entry } from "../../core/dom";
import type { View } from "../../core/feature";
import { href } from "../../core/router";
import { statusMark, toneOf } from "../../core/status";
import { busy, data, listOf, rowsOf, subscribe, taskOf, titleOf, touchedAt } from "../../core/store";
import { timeBucketKey } from "../../i18n";

const BUCKET = {
  today: () => tr("今天", "Today"),
  yesterday: () => tr("昨天", "Yesterday"),
  last7Days: () => tr("近七天", "Last 7 days"),
  earlier: () => tr("更早", "Earlier"),
};

/**
 * The same list fills the desktop rail and the phone's home. A row is a title and nothing else, until
 * the talk is at work, wants an answer or has news.
 */
export function mountTalkList(host: HTMLElement): View {
  const list = h("ul", "talk-list");
  host.append(list);
  const draw = () => {
    const entries: Entry[] = [];
    let bucket = "";
    const row = (id: string, state: string, mark: () => HTMLElement | false) => {
      const project=data.conversations.get(id)?.project;
      const title=project ? `${project} · ${titleOf(id)}` : titleOf(id);
      const current = data.open === id;
      const news = data.unread.has(id);
      entries.push({
        key: id || "loose",
        sig: [title, state, current, news].join("|"),
        make: () => {
          const link = h("a", "talk-row", h("strong", "", title), mark(), news && h("i", "unread", h("span", "sr", tr("有新消息", "New message"))));
          link.href = href("talk", id || "loose");
          if(project)link.title=title;
          if (current) link.setAttribute("aria-current", "page");
          return h("li", "", link);
        },
      });
    };
    for (const c of listOf("talk")) {
      const next = timeBucketKey(touchedAt(c.id));
      if (next !== bucket) entries.push({ key: `b-${next}`, sig: BUCKET[next](), make: () => h("li", "talk-bucket", BUCKET[next]()) });
      bucket = next;
      const status = taskOf(c)?.status;
      if (busy(c)) row(c.id, "busy", () => h("i", "ember", h("span", "sr", tr("正在想", "Thinking"))));
      else if (status && toneOf(status) === "ask") row(c.id, status, () => statusMark(status));
      else row(c.id, "", () => false);
    }
    // Messages written before conversations existed belong to none, and still need a door.
    if (rowsOf("").length) row("", "", () => false);
    patch(list, entries);
  };
  draw();
  return { destroy: subscribe(draw) };
}
