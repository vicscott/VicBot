import { sanitizeDeliveredText } from "../../../src/answer/presentation";
import type { ThreadRow } from "../../../src/types";
import { getLang } from "../../i18n";
import { ExpandedRows, longView, looksLikeReadingList, morePartsLabel, PHONE_WIDTH, readingListSections, type LongView, type ReadingListSection } from "../../longview";
import { inline, linkifyText, markdown } from "../../markdown";
import { button, errorText, h, toast, tr, type Kid } from "../../core/dom";
import { openMessage } from "../../core/open";
import { bodyOf, data } from "../../core/store";

type TaskLink = NonNullable<Parameters<typeof markdown>[1]>;

export interface Answer {
  /** All of it, even where the message itself was cut short. */
  text: string;
  /** The numbered records, when the answer is a list of them. */
  list: ReadingListSection[] | null;
  /** The messages a recalled answer rests on. */
  sources: number[];
}

const SOURCES = /^(?:依据：|Sources: )(?:(?:消息|message) #\d+(?:、|, )?)+$/im;

export function answerOf(row: ThreadRow, result: string | null | undefined): Answer {
  const shown = bodyOf(row);
  const topic = row.pointer?.startsWith("topic:") ? row.pointer : "";
  const recalled = topic === "topic:memory" || topic === "topic:reading-list" || (topic !== "" && topic !== "topic:clarify" && !!row.taskId) || shown.includes("\n来源\n");
  const line = recalled || /^(?:其他对话的记忆在这里只能查看|Memories from other conversations are read-only|你之前让我记住：|You asked me to remember: )/.test(shown) ? (SOURCES.exec(shown)?.[0] ?? "") : "";
  let text = line ? shown.replace(line, "").trim() : shown;
  // A Task can have several reports, so only the one that starts with the same words is this one in full.
  if (row.kind === "report" && result && text.endsWith("…")) {
    const full = sanitizeDeliveredText(result);
    if (full.startsWith(text.slice(0, -1))) text = full;
  }
  // Earlier memory answers carry one mark for every kind, so the shape has to tell which are lists.
  const list = topic === "topic:reading-list" || (topic === "topic:memory" && looksLikeReadingList(text)) ? readingListSections(text) : null;
  return { text, list: list?.length ? list : null, sources: [...line.matchAll(/#(\d+)/g)].map((match) => Number(match[1])) };
}

/** Kept outside the page, because a row is drawn again whenever it changes. */
const opened = new ExpandedRows();
const NAMED = /((?:消息|message)\s*#\d+)/i;

function jump(rowId: number, label: string): HTMLButtonElement {
  const node = h("button", "jump", label);
  node.type = "button";
  node.title = tr(`查看第 ${rowId} 条消息`, `Go to message ${rowId}`);
  node.onclick = () => void openMessage(rowId).catch((err) => toast(errorText(err)));
  return node;
}

/** Row by row, under the numbers the answer gave them: a follow-up such as “open the third” counts on those. */
function records(sections: ReadingListSection[]): HTMLElement {
  const source = (text: string): Kid[] =>
    text.split(NAMED).map((part) => {
      const id = NAMED.test(part) && /\d+/.exec(part)?.[0];
      return id ? jump(Number(id), part) : linkifyText(part);
    });
  return h(
    "div",
    "records",
    ...sections.flatMap(({ heading, entries, footer }) => [
      heading && h("p", "", inline(heading)),
      h("ol", "", ...entries.map((entry) => Object.assign(h("li", "", h("span", "", inline(entry.title)), entry.source !== "" && h("small", "", ...source(entry.source))), { value: entry.number }))),
      footer && h("p", "hint", inline(footer)),
    ]),
  );
}

/** The conclusion the answer names itself and the first words of each part. Every word is the answer's own. */
function glance({ digest }: LongView, link: TaskLink): HTMLElement {
  const { conclusion, parts } = digest!;
  const most = innerWidth < PHONE_WIDTH ? 4 : 6;
  return h(
    "div",
    "glance",
    h("small", "", tr("要点", "In short")),
    conclusion && h("p", "", inline(conclusion, link)),
    parts.length > 0 && h("ol", "", ...parts.slice(0, most).map((part) => h("li", "", part.title && h("strong", "", inline(part.title, link)), part.lead && h("span", "", inline(part.lead, link))))),
    parts.length > most && h("small", "", morePartsLabel(parts.length - most, getLang())),
  );
}

/** Long answers start short. What they rest on stays in sight either way, so it can always be checked. */
export function answerNode(row: ThreadRow, link: TaskLink): { node: HTMLElement; text: string } {
  const { text, list, sources } = answerOf(row, row.taskId ? data.tasks.get(row.taskId)?.result : null);
  const view = longView(text, innerWidth, getLang(), { readingList: list });
  const body = h("div", "answer");
  const node = h("div", "", body);
  // Cutting an answer that nearly fits saves less than it costs to open it again.
  // Short recommendations and citations lose their titles when a digest
  // interprets an author's initials as the end of a sentence.
  if (view.kind === "full" || view.chars <= view.limit || (view.kind !== "reading-list" && view.chars <= 2400)) {
    body.append(list?.some(({ entries }) => entries.some((entry) => NAMED.test(entry.source))) ? records(list) : markdown(text, link));
  } else {
    const key = `row:${row.id}`;
    const count = (n: number) => n.toLocaleString("en-US");
    const more = button("small more", "", () => {
      const from = body.getBoundingClientRect().top;
      const scroller = body.closest(".thread-scroll");
      opened.set(key, !opened.has(key));
      draw();
      // The first line is where reading starts, so it stays where it was, or comes back into sight.
      if (scroller) scroller.scrollTop += body.getBoundingClientRect().top - Math.max(from, scroller.getBoundingClientRect().top + 12);
    }, "down");
    const draw = () => {
      const open = opened.has(key);
      body.replaceChildren(open ? markdown(text, link) : view.kind === "glance" ? glance(view, link) : view.kind === "reading-list" ? records(view.sections) : markdown(view.preview + (/[|`][^\n]*$/.test(view.preview) ? "\n\n…" : "…"), link));
      more.ariaExpanded = String(open);
      more.querySelector("span")!.textContent = open
        ? view.kind === "glance" ? tr("只看要点", "In short") : tr("收起", "Show less")
        : view.kind === "preview" ? tr(`还有 ${count(view.chars - view.preview.length)} 字，展开全文`, `${count(view.chars - view.preview.length)} more characters, show all`) : tr(`看全文，${count(view.chars)} 字`, `Show all ${count(view.chars)} characters`);
    };
    draw();
    node.append(more);
  }
  if (sources.length) node.append(h("p", "rests-on", tr("查看原文", "View source"), ...sources.map((id) => jump(id, `#${id}`))));
  return { node, text };
}
