import "./library.css";
import type { AttachmentPageView } from "../../../src/types";
import { api, ApiError, download } from "../../core/connection";
import { button, h, toast, tr } from "../../core/dom";
import { action, dialog, problemText, save } from "../../core/kit";
import { fileGone, pageProblem, pageText } from "./words";

const address = (id: string) => `/v1/attachments/${encodeURIComponent(id)}`;

/** Says its own failures, so any caller can simply let it run. */
export async function downloadFile(id: string, name: string): Promise<void> {
  try {
    save(name, await download(address(id)));
  } catch (err) {
    toast(err instanceof ApiError && err.status === 404 ? fileGone() : problemText(err));
  }
}

/** The extracted text of one file, a page at a time. What cannot be shown is named, never replaced by a neighbour. */
export function openReader(file: { id: string; name: string }, page = 1): void {
  let at = 1;
  let pages = 0;
  let turn = 0;

  const hint = h("p", "hint", tr("以下是从 PDF 提取的文字，不是原版排版；需要核对时请下载原件。", "This is text extracted from the PDF, not the original layout. Download the file to check it."));
  const where = h("p", "lib-where");
  where.role = "status";
  const text = h("div", "lib-page");
  text.role = "region";
  text.ariaLabel = tr("这一页的文字", "Text of this page");
  // A region that scrolls has to be reachable without a mouse.
  text.tabIndex = 0;

  const before = button("", tr("上一页", "Previous"), () => void show(at - 1));
  const after = button("", tr("下一页", "Next"), () => void show(at + 1));
  const number = h("input", "field");
  number.type = "number";
  number.min = "1";
  number.ariaLabel = tr("页码", "Page number");
  const of = h("span", "hint");
  const jump = button("", tr("前往", "Go"), () => {});
  jump.type = "submit";
  const turner = h("form", "lib-turn", before, after, h("span", "lib-jump", number, of, jump));
  // Out of range means the nearest page, not a complaint from the browser.
  turner.noValidate = true;
  turner.onsubmit = (event) => {
    event.preventDefault();
    void show(number.value ? Number(number.value) : at);
  };

  async function show(wanted: number): Promise<void> {
    const mine = ++turn;
    // Until the file has said how many pages it has, the page asked for goes out as it is.
    at = Math.max(1, Math.min(Math.round(wanted) || 1, pages || Infinity));
    number.value = String(at);
    where.textContent = tr(`正在读取第 ${at} 页…`, `Reading page ${at}…`);
    let body = "";
    let said: string;
    let nothing = false;
    try {
      const view = await api<AttachmentPageView>(`${address(file.id)}/pages/${at}`);
      if (mine !== turn) return;
      pages = view.pageCount;
      body = view.text;
      said = pageText(view);
    } catch (err) {
      if (mine !== turn) return;
      const problem = err instanceof ApiError ? pageProblem(err.status, err.message) : null;
      said = problem?.text ?? problemText(err);
      pages = problem?.pages ?? pages;
      // A file with no pages at all has nothing to turn; a lost connection can be tried again.
      nothing = !!problem && !problem.pages;
    }
    where.textContent = said;
    hint.hidden = text.hidden = !body;
    text.textContent = body;
    text.scrollTop = 0;
    turner.hidden = nothing;
    of.textContent = pages ? `/ ${pages}` : "";
    for (const [control, end] of [[before, at <= 1], [after, at >= pages]] as const) {
      // A button that goes dead under the finger hands the keyboard on instead of dropping it.
      if (end && control === document.activeElement) (body ? text : number).focus({ preventScroll: true });
      control.disabled = end;
    }
  }

  hint.hidden = text.hidden = true;
  dialog(file.name, where, hint, text, h("footer", "lib-reader-foot", turner, action("", tr("下载原件", "Download original"), () => downloadFile(file.id, file.name), "download"))).classList.add("lib-reader");
  void show(page);
}
