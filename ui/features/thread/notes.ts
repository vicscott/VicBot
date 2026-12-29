import type { KeywordProposal, Task, ThreadRow } from "../../../src/types";
import { act, api } from "../../core/connection";
import { button, h, tr, when } from "../../core/dom";
import { action, dialog, line, lines } from "../../core/kit";
import { openAt } from "../../core/open";
import { addRow, addTask, changed, conversationOfTask, data, listOf, placeOfRow, readable, taskOf, titleOf, touchedAt } from "../../core/store";

const writes = () => data.meta?.you.scope !== "notify";

function pickConversation(not: string, move: (taskId: string) => Promise<void>): void {
  const find = h("input", "field");
  find.type = "search";
  find.placeholder = find.ariaLabel = tr("按标题找", "Find by title");
  const found = h("div");
  const all = [...listOf("talk"), ...listOf("task")].filter((c) => c.id !== not && taskOf(c)).sort((a, b) => touchedAt(b.id) - touchedAt(a.id));
  const draw = () => {
    const wanted = find.value.trim().toLowerCase();
    const hits = all.filter((c) => titleOf(c.id).toLowerCase().includes(wanted)).slice(0, 30);
    const row = (id: string, taskId: string) =>
      line(titleOf(id), when(touchedAt(id)), action("small", tr("移到这里", "Move here"), async () => {
        await move(taskId);
        sheet.close();
      }));
    found.replaceChildren(hits.length ? lines(...hits.map((c) => row(c.id, taskOf(c)!.rootId))) : h("p", "hint", tr("没有这样的对话。", "No talk like that.")));
  };
  find.oninput = draw;
  draw();
  const sheet = dialog(tr("移到别的对话", "Move to another talk"), find, found);
}

/** VicBot chose where a message goes. Say so where it matters, and let the person decide otherwise. */
export function routingNote(row: ThreadRow): HTMLElement | null {
  const { frame } = row;
  if (!frame || frame.reason === "chosen" || row.pointer?.startsWith("topic:")) return null;
  const near = frame.decision === "new" && frame.reason === "new" && frame.alt && data.tasks.has(frame.alt) ? frame.alt : null;
  const { resume } = frame;
  if (!resume && !near) return null;

  const move = async (to: string) => {
    const { row: moved, task } = await act<{ row?: ThreadRow; task?: Task }>({ type: "reframe", rowId: row.id, to });
    if (task) addTask(task);
    if (!moved) return;
    addRow(moved);
    changed();
    await openAt(placeOfRow(moved), moved.id);
  };
  const here = placeOfRow(row);
  const said = near
    ? tr(`可能和《${titleOf(conversationOfTask(near))}》有关`, `May belong to “${titleOf(conversationOfTask(near))}”`)
    : frame.reason === "merged" ? tr("你把这句话移到了这里", "You moved this here") : tr("VicBot 把这句话接到了这段对话", "VicBot took this as part of this talk");
  return h(
    "details",
    "aside",
    h("summary", "", said),
    resume?.conclusion && h("p", "recap", tr("上次结论：", "Last time: "), readable(resume.conclusion)),
    !!resume?.pending.length && h("p", "recap", tr("还没确认：", "Still open: "), resume.pending.map(readable).join(tr("、", ", "))),
    writes() &&
      h(
        "div",
        "tools",
        near && action("small", tr("移过去", "Move it there"), () => move(near)),
        !near && action("small", tr("另开对话", "Start a new talk"), () => move("new")),
        !near && button("small", tr("移到别的对话", "Move it elsewhere"), () => pickConversation(here, move)),
      ),
  );
}

export function imageNote(row: ThreadRow): HTMLElement | null {
  const images = row.imageText;
  if (!images?.length) return null;
  return h("details", "aside", h("summary", "", tr(`图片里的文字（模型提取，${images.length} 张）`, `Text in the images (read by a model, ${images.length})`)), ...images.map(({ number, text }) => h("p", "", h("strong", "", tr(`图 ${number}`, `Image ${number}`)), " ", text)));
}

/** The words an answer would be found under. Doing nothing keeps the first six for searching. */
export function keywordNote(row: ThreadRow): HTMLElement | null {
  const offer = row.keywords;
  if (!offer?.items.length) return null;
  const chips = (labels: string[]) => h("p", "words", ...labels.map((label) => h("span", "", label)));
  if (offer.status !== "open" || !writes()) {
    const kept = offer.status === "skipped" ? [] : offer.items.filter((item) => item.selected).map((item) => item.label);
    return kept.length ? h("details", "aside", h("summary", "", tr(`记下了 ${kept.length} 个概念`, `${kept.length} concepts kept`)), chips(kept)) : h("p", "aside", tr("没有记概念", "No concepts kept"));
  }

  const touched = new Set<string>();
  const words = offer.items.map(({ label }) => {
    const node = h("button", "word", label);
    node.type = "button";
    node.ariaPressed = "true";
    node.onclick = () => {
      node.ariaPressed = String(node.ariaPressed !== "true");
      // A word somebody handled counts for more than one the machine noticed.
      touched.add(label);
    };
    return node;
  });
  const own = h("input", "field");
  own.maxLength = 240;
  own.placeholder = own.ariaLabel = tr("补充几个，用逗号分开", "Add your own, separated by commas");
  const settle = async (body: object) => {
    const keywords = await api<KeywordProposal>(`/v1/kg/proposal/${encodeURIComponent(offer.id)}`, { body });
    addRow({ ...(data.rows.get(row.id) ?? row), keywords });
    changed();
  };
  const save = () => {
    const custom = own.value.split(/[,，;；\n]+/).map((word) => word.trim()).filter(Boolean).slice(0, 12);
    return settle({ selected: words.filter((word) => word.ariaPressed === "true").map((word) => word.textContent), custom, explicit: [...touched, ...custom] });
  };
  return h(
    "details",
    "aside",
    h("summary", "", tr(`建议使用 ${words.length} 个检索词`, `${words.length} suggested search ${words.length === 1 ? "term" : "terms"}`)),
    h("p", "", tr("你可以选择以后查找这段对话的关键词。默认使用前 6 个。", "Choose keywords to find this conversation later. Up to six are used by default.")),
    h("div", "tools", ...words),
    own,
    h("div", "tools", action("small primary", tr("记下", "Keep them"), save), action("small", tr("都不要", "Keep none"), () => settle({ skipped: true, selected: [] }))),
  );
}
