import type { Attachment, AttachmentRef } from "../../../src/types";
import { uuid } from '../../core/uuid';
import { api, ApiError } from "../../core/connection";
import { errorText, fileSize, h, iconButton, patch, toast, tr } from "../../core/dom";
import { data, onMessage } from "../../core/store";

/** What the host can read. It looks inside each file itself; this only spares the picker the rest. */
export const FILE_TYPES = ".pdf,.md,.markdown,.txt,.csv,.json,.zip,.png,.jpg,.jpeg,.webp";
export const canAttach = (): boolean => !!data.meta?.capabilities.attachments?.enabled;

export const fileNote = (file: AttachmentRef): string => (file.pages ? tr(`${file.pages} 页`, file.pages === 1 ? "1 page" : `${file.pages} pages`) : fileSize(file.bytes));

/** Uploaded files that no message has used yet. Only these can go with a new one. */
export async function freeFiles(ids: string[]): Promise<Attachment[]> {
  if (!ids.length) return [];
  const { items } = await api<{ items: Attachment[] }>("/v1/attachments");
  return items.filter((file) => ids.includes(file.id) && !file.taskId && file.status !== "failed");
}

interface Item {
  key: string;
  name: string;
  file: Attachment | null;
  problem: string | null;
  stop: AbortController;
}

export interface Tray {
  readonly node: HTMLElement;
  add(files: Iterable<File>): void;
  /** Files that are on the host already: a saved draft, or a message taken back. */
  put(files: Attachment[]): void;
  ready(): Attachment[];
  size(): number;
  /** Why the message cannot leave yet. */
  problem(): string | null;
  clear(sent: Attachment[]): void;
  destroy(): void;
}

export function mountTray(changed: () => void): Tray {
  const limits = data.meta?.capabilities.attachments;
  const most = limits?.maxFiles ?? 10;
  const node = h("ul", "chips");
  node.ariaLabel = tr("要一起发送的文件", "Files to send");
  let items: Item[] = [];
  /** Used or deleted elsewhere, which the stream can say before the upload itself is answered. */
  const gone = new Set<string>();

  const draw = () => {
    patch(node, items.map((item) => ({ key: item.key, sig: `${item.file?.id}${item.problem}`, make: () => chip(item) })));
    changed();
  };
  const without = (test: (item: Item) => boolean) => {
    items = items.filter((item) => !test(item));
    draw();
  };
  function chip(item: Item): HTMLElement {
    const { file, problem } = item;
    // Leaving the message is all this does. Deleting an upload for good belongs to the list of files.
    const remove = iconButton("close", tr(`移除 ${item.name}`, `Remove ${item.name}`), () => {
      item.stop.abort();
      without((other) => other === item);
    });
    const note = problem ?? (!file ? tr("上传中", "Uploading") : file.status !== "empty" ? fileNote(file) : file.mime.startsWith("image/") ? tr("图片", "Image") : tr("没有可读的文字", "No readable text"));
    return h("li", `chip${problem ? " bad" : ""}`, !file && !problem && h("i", "ember"), h("span", "", item.name), h("small", "", note), remove);
  }

  const refused = (err: unknown): string => {
    const status = err instanceof ApiError ? err.status : 0;
    if (status === 415) return tr("这种文件读不了", "This kind of file cannot be read");
    if (status === 413) return tr(`超过 ${fileSize(limits?.maxFileBytes ?? 20e6)}`, `Larger than ${fileSize(limits?.maxFileBytes ?? 20e6)}`);
    return errorText(err);
  };
  const upload = async (item: Item, body: File) => {
    if (item.stop.signal.aborted) return;
    try {
      const { attachment } = await api<{ attachment: Attachment }>("/v1/attachments", { body, headers: { "x-vicbot-name": encodeURIComponent(body.name) }, signal: item.stop.signal });
      item.file = attachment;
      if (attachment.status === "failed") item.problem = attachment.error ?? tr("没能读出内容", "It could not be read");
      if (gone.has(attachment.id)) items = items.filter((other) => other !== item);
    } catch (err) {
      item.problem = refused(err);
    }
    if (!item.stop.signal.aborted) draw();
  };

  // One after another, so the host numbers them in the order they were picked.
  let line: Promise<void> = Promise.resolve();
  const stopWatch = onMessage((message) => {
    if (message?.type !== "attachment" || (message.action !== "claimed" && message.action !== "deleted")) return;
    for (const id of message.ids) gone.add(id);
    if (items.some(({ file }) => file && gone.has(file.id))) without(({ file }) => !!file && gone.has(file.id));
  });

  return {
    node,
    add(files) {
      const list = [...files];
      const room = most - items.length;
      if (list.length > room) toast(tr(`一条消息最多带 ${most} 个文件。`, `A message holds at most ${most} files.`));
      for (const body of list.slice(0, Math.max(0, room))) {
        const item: Item = { key: uuid(), name: body.name, file: null, problem: null, stop: new AbortController() };
        items.push(item);
        line = line.then(() => upload(item, body));
      }
      draw();
    },
    put(files) {
      const have = new Set(items.map((item) => item.file?.id));
      for (const file of files.filter((file) => !have.has(file.id)).slice(0, most - items.length)) items.push({ key: file.id, name: file.name, file, problem: null, stop: new AbortController() });
      draw();
    },
    ready: () => items.flatMap(({ file, problem }) => (file && !problem ? [file] : [])),
    size: () => items.length,
    problem: () =>
      items.some((item) => item.problem) ? tr("有文件没传上去。先移除它，再发送。", "A file did not upload. Remove it, then send.") : items.some((item) => !item.file) ? tr("文件还在上传，稍等一下。", "A file is still uploading. One moment.") : null,
    clear: (sent) => without(({ file }) => !!file && sent.some((other) => other.id === file.id)),
    destroy() {
      stopWatch();
      for (const item of items) item.stop.abort();
    },
  };
}
