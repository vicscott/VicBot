import type { Attachment } from "../../../src/types";
import { readSharedFile, type SharedItem } from "../../mobile-share";
import { api } from "../../core/connection";
import { button, fileSize, h, toast, tr } from "../../core/dom";
import type { Service } from "../../core/feature";
import { confirmed, dialog, form, line, lines, problemText } from "../../core/kit";
import { go } from "../../core/router";
import { say } from "../../core/send";
import { addressOf, changed, data, listOf, titleOf } from "../../core/store";

interface Bridge {
  isPluginAvailable?(name: string): boolean;
  nativePromise<T>(plugin: string, method: string, args: object): Promise<T>;
}
const phone = (window as Window & { Capacitor?: Bridge }).Capacitor;
const ask = <T>(method: string, args: object = {}) => phone!.nativePromise<T>("VicBotShare", method, args);

let items: SharedItem[] = [];
/** Handed on already. The phone's own inbox can still list one for a moment. */
const done = new Set<string>();
/** Files that reached the host before something else went wrong are not sent twice. */
const uploaded = new Map<string, Attachment[]>();
let shown = "";
let listing = false;
let told = "";

const ready = () => data.ready && data.online && data.meta?.you.scope !== "notify";

async function files(item: SharedItem): Promise<Attachment[]> {
  const have = uploaded.get(item.id) ?? [];
  uploaded.set(item.id, have);
  const limits = data.meta?.capabilities.attachments;
  if (item.files.length && (!limits?.enabled || item.files.length > (limits.maxFiles ?? 10))) throw new Error(tr("连接的主机收不下这些文件。", "The connected host cannot take these files."));
  if (item.files.some((file) => /\.zip$/i.test(file.name)) && !limits?.accepted?.includes(".zip")) throw new Error(tr("主机上的 VicBot 较旧，还不收 ZIP。请先更新主机。", "The host runs an older VicBot that does not take ZIP files. Update it first."));
  for (const [index, file] of item.files.entries()) {
    if (have[index]) continue;
    const body = await readSharedFile(file, async (offset) => (await ask<{ data: string }>("read", { id: item.id, index, offset })).data);
    const { attachment } = await api<{ attachment: Attachment }>("/v1/attachments", { body, headers: { "x-vicbot-name": encodeURIComponent(file.name) }, signal: AbortSignal.timeout(60_000) });
    if (attachment.status === "failed") throw new Error(attachment.error ?? tr(`没能读出 ${file.name}`, `${file.name} could not be read`));
    have[index] = attachment;
  }
  return have;
}

/** Off the phone's list, whether it was sent or thrown away. */
async function remove(item: SharedItem): Promise<void> {
  done.add(item.id);
  items = items.filter((other) => other.id !== item.id);
  uploaded.delete(item.id);
  changed();
  await ask("remove", { id: item.id });
}

function review(item: SharedItem): void {
  if (document.querySelector("dialog[open]")) return;
  shown = item.id;
  const places = [...listOf("talk"), ...listOf("task")];
  const node = dialog(
    tr("收到的分享", "Shared with VicBot"),
    item.files.length > 0 && lines(...item.files.map((file) => line(file.name, fileSize(file.size)))),
    ...item.warnings.map((text) => h("p", "hint", text)),
    form(
      [
        { name: "to", label: tr("发送到", "Send to"), optional: true, options: [["", tr("新的对话", "A new talk")], ...places.map((c): [string, string] => [c.id, titleOf(c.id)])], value: data.open ?? "" },
        { name: "text", label: tr("消息", "Message"), rows: 4, value: item.text || (item.files.length ? tr("请查看这些分享的文件。", "Please look at the shared files.") : "") },
      ],
      tr("发送", "Send"),
      async ({ to, text }) => {
        if (!ready()) throw new Error(tr("先连接 VicBot，再发送。", "Connect to VicBot before sending."));
        // Shared links are filed by the host's own intake, as from every other channel. The fixed id files each one once.
        const kept = await say({ text: text!, files: await files(item), more: { source: "share" }, id: `share-${item.id.toLowerCase()}` }, to || null, (id) => go(...addressOf(id)));
        if (!kept) return;
        node.close();
        if (to) go(...addressOf(to));
        await remove(item).catch((err) => toast(problemText(err)));
      },
      confirmed("", tr("丢弃", "Discard"), tr("再点一次就丢弃", "Press again to discard"), async () => {
        await remove(item);
        node.close();
      }),
    ),
  );
}

async function refresh(): Promise<void> {
  if (listing || document.hidden) return;
  listing = true;
  try {
    const list = (await ask<{ items: SharedItem[] }>("list")).items.filter((item) => !done.has(item.id));
    if (list.map((item) => item.id).join() !== items.map((item) => item.id).join()) {
      items = list;
      changed();
    }
    const [next] = items;
    if (next && next.id !== shown && ready()) review(next);
  } catch (err) {
    const reason = problemText(err);
    if (reason !== told) toast(reason);
    told = reason;
  } finally {
    listing = false;
  }
}

/** What other apps on the phone hand over through its share sheet. */
export const share: Service = {
  start() {
    if (!phone?.isPluginAvailable?.("VicBotShare")) return;
    window.addEventListener("focus", () => void refresh());
    document.addEventListener("visibilitychange", () => void refresh());
    setInterval(() => void refresh(), 1800);
    void refresh();
  },
  notices: () => (items.length ? [{ key: "share", sig: `${items.length}${tr("zh", "en")}`, make: () => h("p", "", tr(`收到 ${items.length} 条分享`, `${items.length} shared with VicBot`), button("small", tr("打开", "Open"), () => review(items[0]!))) }] : []),
};
