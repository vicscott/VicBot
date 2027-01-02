import type { Quote } from "../../../src/types";
import { DRAFT_MAX_QUOTE, DRAFT_STORAGE_KEY, draftKey, parseDrafts, serializeDrafts, type ComposerDraft } from "../../draft";
import { button, errorText, h, icon, iconButton, moreButton, patch, toast, tr } from "../../core/dom";
import type { View } from "../../core/feature";
import { current } from '../../core/connection';
import { go } from "../../core/router";
import { say, type Message } from "../../core/send";
import { conversationOfTask, data, plain, taskOf } from "../../core/store";
import { canAttach, FILE_TYPES, freeFiles, mountTray } from "./files";
import { changesOf, openOptions, payloadOf, usualOptions, type Options } from "./options";
import { canSpeak, listen } from "./voice";

const touch = matchMedia("(pointer: coarse)");

/** Drafts belong to one device and one window, and expire. */
function drafts(change?: (all: Map<string, ComposerDraft>) => void): Map<string, ComposerDraft> {
  const device = data.meta?.you.device;
  if (!device) return new Map();
  const key = DRAFT_STORAGE_KEY + JSON.stringify([current.id,current.hostId,device]);
  const all = parseDrafts(sessionStorage.getItem(key), device, Date.now());
  if (change) {
    change(all);
    try {
      sessionStorage.setItem(key, serializeDrafts(device, all, Date.now()));
    } catch {
      // The words are still in the box; only a reload would lose them.
    }
  }
  return all;
}

export function draftNewTalk(text: string): void {
  if (!data.meta || data.meta.you.scope === "notify" || !text.trim()) return;
  const key = draftKey(null, true);
  const existing = drafts().get(key);
  if (existing && (existing.text.trim() || existing.files.length || existing.quote)) {
    toast(tr("新对话里已有草稿，请先处理它。", "You already have a draft in New talk. Your draft was kept."));
    return;
  }
  drafts(all => all.set(key, { ...usualOptions(), text, quote: null, files: [], cwd: "", updatedAt: Date.now() }));
  if (drafts().get(key)?.text === text) go("talk");
  else toast(tr("未能保存草稿，消息没有发送。", "I couldn’t save the draft. Nothing was sent."));
}

export interface Composer extends View {
  /** Puts a message back in front of the person, never over what they are already writing. */
  put(message: Pick<Message, "text" | "quote" | "files">): void;
  quote(quote: Quote): void;
  focus(): void;
  /** Nothing of the person's is waiting in it. */
  empty(): boolean;
}

export function mountComposer(host: HTMLElement, id: string | null, placeholder: string, opened?: (id: string) => void): Composer {
  if (data.meta?.you.scope === "notify") {
    const note = h("p", "read-only", tr("这台设备可以查看，也可以回答提问，不能发消息。", "This device can read and answer questions, but cannot send messages."));
    host.append(note);
    return { put() {}, quote() {}, focus() {}, empty: () => true, destroy: () => note.remove() };
  }
  const key = draftKey(id, !id);
  const saved = drafts().get(key);
  // A conversation already runs its own way, so only a new Talk is offered the choice.
  let options: Options = saved && !id ? { route: saved.route, effort: saved.effort, browser: saved.browser, snapshot: saved.snapshot } : usualOptions();
  const talk=!id || data.conversations.get(id)?.kind==='standalone';
  if(talk && saved?.web===false) options.web=false;
  let quoted = saved?.quote ?? null;
  let busy = false;
  let voice: View | null = null;

  const input = h("textarea");
  input.rows = 1;
  input.ariaLabel = placeholder;
  input.value = saved?.text ?? "";
  const send = iconButton("send", tr("发送", "Send"), () => void submit());
  send.classList.add("primary");
  const notes = h("div", "notes");
  const tray = mountTray(() => fit());
  const above = h("div", "with", notes, tray.node);

  const connectionsToggle=button('', '',()=>{
    options.connections=!options.connections;
    fit();
  });
  const searchToggle=button('', '',()=>{
    options.web=options.web===false;
    if(!options.web)options.browser=false;
    fit();
  });
  function fit(): void {
    connectionsToggle.textContent=options.connections ? tr('本条不使用已连接服务','Disable connected services for this message') : tr('本条使用已连接服务','Use connected services for this message');
    searchToggle.textContent=options.web===false ? tr('允许本条联网查找','Allow web research for this message') : tr('本条关闭联网查找','Turn off web research for this message');
    const text = input.value.trim();
    input.placeholder = tray.size() && !text ? tr("想拿这些文件做什么？", "What should be done with these files?") : placeholder;
    send.disabled = busy || !text;
    patch(notes, [
      ...(quoted ? [{ key: "quote", sig: `${quoted.rowId}${quoted.text}`, make: () => h("div", "quoted", icon("quote"), h("span", "", plain(quoted!.text)), iconButton("close", tr("不引用了", "Remove the quote"), () => ((quoted = null), fit()))) }] : []),
      ...changesOf(options).map(({ key, label }) => ({
        key,
        sig: label,
        make: () => h("div", "chip", h("span", "", label), iconButton("close", tr(`取消“${label}”`, `Undo: ${label}`), () => ((options = { ...options, [key]: usualOptions()[key] }), fit()))),
      })),
    ]);
    above.hidden = !notes.childElementCount && !tray.size() && !voice;
    // field-sizing grows the box in current browsers; this covers the rest.
    if (!CSS.supports("field-sizing", "content")) {
      input.style.height = "auto";
      input.style.height = `${input.scrollHeight}px`;
    }
    const files = tray.ready().map((attachment) => ({ name: attachment.name, size: attachment.bytes, attachment }));
    drafts((all) => all.set(key, { text: input.value, quote: quoted, files, cwd: "", ...options, updatedAt: Date.now() }));
  }

  async function submit(): Promise<void> {
    const text = input.value.trim();
    if (!text || busy) return;
    const problem = tray.problem();
    if (problem) return toast(problem);
    const files = tray.ready();
    const quote = quoted;
    if(options.connections && (quote || files.length || options.browser || options.route || options.effort || options.snapshot!==usualOptions().snapshot || text.startsWith('/'))) {
      return toast(tr('请单独发送连接请求，去掉引用、附件、命令和其他执行选项。','Remove quotes, files, commands and execution options to use connected services.'));
    }
    busy = true;
    fit();
    try {
      if (!(await say({ text, quote, files, more: payloadOf(options) }, id, opened))) return;
      // Anything typed or added while the message was being written down stays.
      if (input.value.trim() === text) input.value = "";
      if (quoted === quote) quoted = null;
      options = usualOptions();
      tray.clear(files);
    } catch (err) {
      toast(errorText(err));
    } finally {
      busy = false;
      fit();
    }
  }

  // ── what else can go with the words ──

  const picker = h("input");
  picker.type = "file";
  picker.multiple = true;
  picker.accept = FILE_TYPES;
  picker.hidden = true;
  picker.onchange = () => {
    tray.add(picker.files ?? []);
    // The same file can be picked again after it was removed.
    picker.value = "";
  };

  const speak = () => {
    voice?.destroy();
    voice = listen(
      above,
      (words) => {
        const { selectionStart: start, selectionEnd: end, value } = input;
        input.setRangeText(`${/\S$/.test(value.slice(0, start)) ? " " : ""}${words}${/^\S/.test(value.slice(end)) ? " " : ""}`, start, end, "end");
        input.focus();
      },
      () => {
        voice = null;
        fit();
      },
    );
    fit();
  };

  const ways = () =>
    openOptions({
      options,
      set: id ? null : (next) => ((options = next), fit()),
      message() {
        const c = id ? data.conversations.get(id) : undefined;
        const root = c && taskOf(c)?.rootId;
        const files = tray.ready();
        return {
          text: input.value.trim(),
          ...(root ? { context: root } : { fresh: true, ...payloadOf(options) }),
          ...(quoted && { quote: { rowId: quoted.rowId, text: quoted.text } }),
          ...(files.length > 0 && { attachments: files.map((file) => file.id) }),
        };
      },
      leave(taskId) {
        const to = conversationOfTask(taskId);
        drafts((all) => {
          const [own, theirs] = [all.get(key), all.get(draftKey(to, false))];
          // A message can quote only its own conversation. What was already being written there stays.
          if (own) all.set(draftKey(to, false), { ...own, text: [theirs?.text, own.text].filter(Boolean).join("\n"), quote: theirs?.quote ?? null, files: [...(theirs?.files ?? []), ...own.files] });
          all.delete(key);
        });
        go("open", to);
      },
    });

  const add = moreButton(
    tr("添加", "Add"),
    [
      ...(talk && data.meta?.you.scope==='full' && data.meta.capabilities.integrations ? [connectionsToggle] : []),
      ...(talk ? [searchToggle] : []),
      ...(canAttach() ? [button("", tr("添加文件", "Add files"), () => picker.click(), "file")] : []),
      ...(canSpeak() ? [button("", tr("用说的", "Speak"), speak, "mic")] : []),
      button("", id ? tr("先看看会怎样", "See it first") : tr("处理方式", "How to handle it"), ways, "settings"),
    ],
    "plus",
  );
  const form = h("form", "composer", above, add, input, send, picker);
  form.onsubmit = (event) => event.preventDefault();
  form.onclick = (event) => {
    if (event.target === form || event.target === above) input.focus();
  };
  input.oninput = fit;
  input.onkeydown = (event) => {
    // Enter also picks a word in a Chinese input method; that must never send.
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || touch.matches) return;
    event.preventDefault();
    void submit();
  };
  input.onpaste = (event) => {
    const files = event.clipboardData?.files;
    // Text copied from an office program carries a picture of itself; the words are what was meant.
    if (!files?.length || !canAttach() || event.clipboardData!.types.includes("text/plain")) return;
    event.preventDefault();
    tray.add(files);
  };

  // A file can be let go anywhere: missing the box must not make the browser leave for the file.
  const leaving = new AbortController();
  const brings = (event: DragEvent) => canAttach() && !document.querySelector("dialog[open]") && !!event.dataTransfer?.types.includes("Files");
  const drag = (type: "dragover" | "dragleave" | "drop", on: (event: DragEvent) => void) => document.addEventListener(type, on, { signal: leaving.signal });
  drag("dragover", (event) => {
    if (!brings(event)) return;
    event.preventDefault();
    form.classList.add("drop");
  });
  drag("dragleave", (event) => event.relatedTarget || form.classList.remove("drop"));
  drag("drop", (event) => {
    form.classList.remove("drop");
    if (!brings(event)) return;
    event.preventDefault();
    tray.add(event.dataTransfer!.files);
  });

  host.append(form);
  if (saved?.files.length) {
    const before = saved.files.map((file) => file.attachment);
    tray.put(before);
    freeFiles(before.map((file) => file.id)).then(
      (free) => {
        const lost = before.filter((file) => !free.some((other) => other.id === file.id));
        tray.clear(lost);
        if (lost.length) toast(tr(`草稿里有 ${lost.length} 个文件已经不在了。`, lost.length === 1 ? "One file of this draft is gone." : `${lost.length} files of this draft are gone.`));
      },
      () => {},
    );
  }
  fit();
  return {
    put({ text, quote, files = [] }) {
      input.value = input.value.trim() ? `${input.value}\n${text}` : text;
      quoted ??= quote ?? null;
      tray.put(files);
      fit();
      input.focus();
    },
    quote(next) {
      quoted = { ...next, text: next.text.slice(0, DRAFT_MAX_QUOTE) };
      fit();
      input.focus();
    },
    focus: () => input.focus(),
    empty: () => !input.value.trim() && !quoted && !tray.size(),
    destroy() {
      leaving.abort();
      voice?.destroy();
      tray.destroy();
      form.remove();
    },
  };
}
