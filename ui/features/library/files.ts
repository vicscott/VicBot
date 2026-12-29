import type { Attachment, AttachmentListView, AttachmentSearchView, AttachmentSnippet } from "../../../src/types";
import { api } from "../../core/connection";
import { button, fileSize, h, toast, tr, when } from "../../core/dom";
import { action, confirmed, line, lines, loaded } from "../../core/kit";
import { onMessage } from "../../core/store";
import { onTyping, scope, searchBox, talkLink, type Pane } from "./bits";
import { downloadFile, openReader } from "./reader";
import { count, fileState, many, searchNote } from "./words";

export function files(list: HTMLElement): Pane {
  const write = scope() !== "notify";
  const box = searchBox(tr("搜索文件名和文件里的文字", "Search file names and the text inside"), 200);
  const totals = h("p", "hint");
  totals.role = "status";
  const host = h("div", "lib-pane");

  function row(file: Attachment, snippet?: AttachmentSnippet[]): HTMLElement {
    const [tone, state] = fileState(file);
    const node = line(
      file.name,
      h("span", "", h("span", tone && `status ${tone}`, state), ` · ${fileSize(file.bytes)} · ${when(file.createdAt)}`, snippet && " · ", snippet && (file.taskId ? talkLink(file.rootId ?? file.taskId) : tr("还没发送", "not sent yet"))),
      file.mime === "application/pdf" && file.status === "ready" && button("small", tr("阅读", "Read"), () => openReader(file)),
      action("small", tr("下载", "Download"), () => downloadFile(file.id, file.name), "download"),
      // A file that went out with a message belongs to that conversation.
      write &&
        !file.taskId &&
        confirmed("small danger", tr("删除", "Delete"), tr("文件和文字都会删除，再点一次", "Deletes the file and its text. Press again"), async () => {
          const { removed } = await api<{ removed: boolean }>(`/v1/attachments/${encodeURIComponent(file.id)}/delete`, { body: {} });
          if (!removed) toast(tr("这个文件之前已经删除了。", "That file was already removed."));
          await rows.reload();
        }),
    );
    if (snippet?.length) node.firstElementChild!.append(h("p", "", ...snippet.map((part) => (part.hit ? h("mark", "", part.text) : part.text))));
    return node;
  }

  const stored = ({ items, total, bytes, textChars, cap, maxBytes, maxTextChars }: AttachmentListView) => {
    totals.textContent = tr(
      `共 ${many(total, "个文件", "file")}，${fileSize(bytes)}，${count(textChars)} 字。最多 ${count(cap)} 个、${Math.round(maxBytes / 2 ** 30)} GB、${count(maxTextChars)} 字。`,
      `${many(total, "个文件", "file")}, ${fileSize(bytes)}, ${count(textChars)} characters. At most ${count(cap)} files, ${Math.round(maxBytes / 2 ** 30)} GB and ${count(maxTextChars)} characters.`,
    );
    if (!total) return h("div", "empty", h("p", "", tr("还没有文件。", "No files yet.")), h("p", "", tr("在对话里添加文件后，会出现在这里。", "Files you add to a conversation appear here.")));
    // The host lists only what no message has taken yet. Leaving that unsaid would make sent files look lost.
    const sent = total > items.length && h("p", "hint", tr("这里只列出还没随消息发出的文件，最多 100 个。已经发出的，用上面的搜索找。", "Only files not yet sent with a message are listed, up to 100. Use the search above for the ones that were."));
    return [items.length > 0 && lines(...items.map((file) => row(file))), sent];
  };

  const hits = ({ items, truncated, note }: AttachmentSearchView) => [
    items.length ? lines(...items.map((file) => row(file, file.snippet))) : h("div", "empty", h("p", "", tr("没有找到符合的文件。", "No file matched."))),
    truncated && h("p", "hint", tr(`只显示前 ${items.length} 个。`, `Only the first ${items.length} are shown.`)),
    note && h("p", "hint", searchNote(note)),
  ];

  const rows = loaded<AttachmentListView | AttachmentSearchView>(
    host,
    () => {
      const words = box.value.trim();
      // One letter would match nearly everything, and the host refuses it.
      return words.length > 1 ? api(`/v1/attachments/search?q=${encodeURIComponent(words)}`) : api("/v1/attachments");
    },
    (view) => ("query" in view ? hits(view) : stored(view)),
  );

  const settle = onTyping(box, () => void rows.reload());
  const search = h("form", "lib-search", box);
  search.role = "search";
  search.onsubmit = (event) => {
    event.preventDefault();
    if (box.value.trim().length === 1) toast(tr("至少输入两个字。", "Type at least two characters."));
    void rows.reload();
  };
  // Uploads, sending and deletions happen in conversations and on other devices too.
  const stop = onMessage((message) => {
    if (!message || message.type === "attachment") void rows.reload();
  });
  list.append(search, totals, host);
  return {
    show() {},
    destroy() {
      settle();
      stop();
      rows.destroy();
    },
  };
}
