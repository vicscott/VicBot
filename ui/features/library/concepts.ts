import type { KeywordDetail, KeywordListView, KeywordNode, KeywordSource, Status } from "../../../src/types";
import { api, ApiError } from "../../core/connection";
import { h, toast, tr, when, type Kid } from "../../core/dom";
import { action, confirmed, group, line, lines, loaded, select, type Loaded } from "../../core/kit";
import { go, href } from "../../core/router";
import { statusMark } from "../../core/status";
import { beside, capped, chip, onTyping, scope, searchBox, talkLink, type Pane } from "./bits";
import { count, joined, many, monthText } from "./words";

const address = (id: string) => `/v1/kg/${encodeURIComponent(id)}`;

/** Yes or no to a word the host only noticed. Nothing here brings a hidden one back, so that asks twice. */
const verdict = (node: KeywordNode, done: () => Promise<unknown>, gone: () => Promise<unknown>): HTMLElement =>
  h(
    "div",
    "tools",
    action("small", tr("确认", "Confirm"), async () => {
      await api(address(node.id), { body: { confirmed: true } });
      await done();
    }, "check"),
    confirmed("small", tr("隐藏", "Hide"), tr("再点一次隐藏", "Press again to hide"), async () => {
      await api(address(node.id), { body: { hidden: true } });
      await gone();
    }),
  );

export function concepts(list: HTMLElement, detail: HTMLElement): Pane {
  const write = scope() !== "notify";
  let all = false;
  let sort: "recent" | "count" | "label" = "recent";
  const box = searchBox(tr("搜索概念", "Search concepts"), 120);
  const counted = h("p", "hint");
  counted.role = "status";
  const wider = h("div", "lib-chips");
  const host = h("div", "lib-pane");

  function row(node: KeywordNode): HTMLElement {
    const link = Object.assign(h("a", "lib-name", node.label), { href: href("library", "concepts", node.id) });
    link.dataset.id = node.id;
    const seen = [node.tasks && many(node.tasks, "段对话", "conversation"), node.library && many(node.library, "条文献", "source"), node.notes && many(node.notes, "条记忆", "memory note")].filter(Boolean);
    return h(
      "li",
      "lib-row",
      link,
      h("p", "", joined([node.pinned && tr("置顶", "Pinned"), !node.confirmed && tr("候选", "Candidate"), ...(seen.length ? seen : [tr("还没有记录提到它", "No record mentions it yet")]), node.lastAt && when(node.lastAt)])),
      !node.confirmed && write && verdict(node, changed, () => hidden(node.id)),
    );
  }

  const rows = loaded(host, () => api<KeywordListView>(`/v1/kg?${new URLSearchParams({ sort, ...(all && { all: "1" }), ...(box.value.trim() && { q: box.value.trim() }) })}`), ({ nodes, total, truncated, single, generated }) => {
    counted.textContent = joined([many(total, "个概念", "concept"), generated && tr(`${when(generated)} 整理`, `sorted ${when(generated)}`)]);
    wider.replaceChildren(chip(tr("包括自动找到的候选", "Include candidates"), () => ((all = !all), void rows.reload()), single ? String(single) : "", all));
    opened.listed(nodes[0]?.id);
    if (!nodes.length) return nothing(single);
    return [h("ul", "lines lib-rows", ...nodes.map(row)), truncated && h("p", "hint", tr(`这里显示前 ${count(nodes.length)} 个，共 ${count(total)} 个。用搜索缩小范围。`, `The first ${count(nodes.length)} of ${count(total)} are shown. Search to narrow them.`))];
  });

  function nothing(single: number): HTMLElement {
    if (box.value.trim()) return h("div", "empty", h("p", "", tr("没有符合的概念。", "No concept fits.")));
    return h(
      "div",
      "empty",
      h("p", "", tr("还没有确认的概念", "No confirmed concepts yet")),
      h("p", "", all ? tr("记录里还没有可用的候选。先在对话里聊点什么，或者重新整理一次。", "Nothing usable has appeared yet. Have a conversation, or sort your records again.") : tr("回答下方会给出候选，你选中的才会进到这里。", "Answers offer candidates, and only what you pick lands here.")),
      !all && single > 0 && h("p", "", tr(`另有 ${count(single)} 个自动找到的候选还没确认。`, `${count(single)} candidates found automatically are waiting for you.`)),
    );
  }

  const opened = beside(list, detail, (id) => openConcept(detail, id, (node) => node.confirmed || !write ? null : verdict(node, changed, () => hidden(node.id))));
  const changed = () => Promise.all([rows.reload(), opened.reload()]);
  function hidden(id: string): Promise<unknown> {
    if (opened.shows(id)) {
      opened.forget();
      go("library", "concepts");
    }
    return rows.reload();
  }

  const settle = onTyping(box, () => void rows.reload());
  const search = h("form", "lib-search", box, select(tr("排序", "Sort"), [["recent", tr("最近活跃", "Recently active")], ["count", tr("提及最多", "Most mentioned")], ["label", tr("按名称", "By name")]], sort, (next) => {
    sort = next;
    return rows.reload();
  }));
  search.role = "search";
  search.onsubmit = (event) => event.preventDefault();
  list.append(
    search,
    h(
      "div",
      "lib-head",
      counted,
      write &&
        action("small", tr("重新整理", "Sort again"), async () => {
          const { artifacts, mentions } = await api<{ artifacts: number; mentions: number }>("/v1/kg/rebuild", { body: {} });
          toast(tr(`看过 ${count(artifacts)} 条记录，记下 ${count(mentions)} 次提及。`, `Read ${count(artifacts)} records and noted ${count(mentions)} mentions.`));
          await changed();
        }, "retry"),
    ),
    wider,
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

// ── one concept ──────────────────────────────────────────────────────────

function openConcept(host: HTMLElement, id: string, tools: (node: KeywordNode) => Kid): Loaded {
  return loaded(
    host,
    () =>
      api<KeywordDetail>(address(id)).catch((err) => {
        throw err instanceof ApiError && err.status === 404 ? new Error(tr("这个概念已经不在了。", "This concept is no longer here.")) : err;
      }),
    ({ node, notes, tasks, library, related, timeline, open, truncated }) => {
      const kinds: [string, KeywordSource[]][] = [
        [tr("对话", "Conversations"), tasks],
        [tr("文献", "Sources"), library],
        [tr("记忆", "Memory"), notes],
      ];
      const none = kinds.filter(([, items]) => !items.length).map(([title]) => title);
      return [
        h("header", "lib-title", h("h2", "", node.label), h("p", "", joined([node.confirmed ? tr("已确认", "Confirmed") : tr("候选", "Candidate"), many(node.mentions, "次提及", "mention"), timeline[0] && tr(`从 ${monthText(timeline[0].month)} 起`, `since ${monthText(timeline[0].month)}`)]))),
        tools(node),
        // One month is already said above; a chart begins to help with the second.
        timeline.length > 1 && group(tr("每月提及", "Mentions per month"), "", months(timeline)),
        open.length > 0 && group(tr("提到它但还没结束的对话", "Mentioned and not finished"), "", ...capped(lines(...open.map((task) => line(talkLink(task.id), statusMark(task.status as Status)))), 3)),
        ...kinds.filter(([, items]) => items.length).map(([title, items]) => group(title, "", ...capped(lines(...items.map(source)), 3))),
        truncated && h("p", "hint", tr("每一类只列出最相关的几条。", "Only the closest few of each kind are listed.")),
        none.length > 0 && h("p", "hint", tr(`${none.join("和")}里还没有提到它。`, `Not mentioned yet in: ${none.join(", ").toLowerCase()}.`)),
        group(
          tr("关联概念", "Related concepts"),
          related.length ? tr("在同一份记录里一起出现过的概念，数字是一起出现的记录数。", "Concepts that share records with this one, and how many records they share.") : tr("还没有别的已确认概念和它一起出现。确认更多候选后，会显示在这里。", "No other confirmed concept shares a record with it yet. Confirm more candidates and they appear here."),
          ...(related.length ? capped(h("div", "lib-chips", ...related.map((other) => chip(other.label, () => go("library", "concepts", other.id), String(other.together)))), 8) : []),
        ),
      ];
    },
  );
}

/** The sentence is the point: a count alone convinces nobody that the link is real. */
function source({ source: kind, ref, title, snippet, origin, ts }: KeywordSource): HTMLElement {
  const name = kind === "task" ? talkLink(ref) : kind === "library" ? Object.assign(h("a", "", title), { href: href("library", "item", ref) }) : title;
  return line(name, snippet && h("span", "", origin === "person" && h("strong", "", tr("你说：", "You: ")), snippet), h("time", "hint", when(ts)));
}

function months(timeline: KeywordDetail["timeline"]): HTMLElement {
  const peak = Math.max(1, ...timeline.map((month) => month.count));
  const list = h(
    "ol",
    "lib-months",
    ...timeline.map(({ month, count: n }, i) => {
      const bar = h("i");
      bar.style.height = `${Math.round((n / peak) * 46)}px`;
      const [year, number] = month.split("-");
      const cell = h("li", "", h("div", n ? "" : "none", String(n), bar), h("span", "", tr(`${Number(number)}月`, monthText(month).slice(0, 3)), h("small", "", i === 0 || number === "01" ? year : "")));
      cell.title = `${monthText(month)}: ${n}`;
      return cell;
    }),
  );
  // The newest month is the one people look for.
  requestAnimationFrame(() => (list.scrollLeft = list.scrollWidth));
  return list;
}
