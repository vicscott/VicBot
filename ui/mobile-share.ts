import { getLang } from "./i18n";

export interface SharedFile {
  name: string;
  size: number;
  type: string;
}

export interface SharedItem {
  id: string;
  text: string;
  files: SharedFile[];
  warnings: string[];
}

interface ShareBridge {
  isPluginAvailable(name: string): boolean;
  nativePromise<T>(name: string, method: string, options: Record<string, unknown>): Promise<T>;
}

interface Destination {
  id: string;
  title: string;
}

interface ShareOptions {
  ready(): boolean;
  destinations(): Destination[];
  current(): string | null;
  queue(item: SharedItem, text: string, destination: Destination, readFile: (index: number) => Promise<File>): Promise<() => Promise<void>>;
  notify(message: string): void;
}

const MAX_BYTES = 20 * 1024 * 1024;
const CHUNK_BYTES = 192 * 1024;

export async function readSharedFile(file: SharedFile, read: (offset: number) => Promise<string>): Promise<File> {
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_BYTES) throw new Error("Invalid shared file size.");
  const bytes = new Uint8Array(file.size);
  for (let offset = 0; offset < file.size;) {
    const chunk = atob(await read(offset));
    const expected = Math.min(CHUNK_BYTES, file.size - offset);
    if (chunk.length !== expected) throw new Error("The shared file is incomplete.");
    for (let index = 0; index < chunk.length; index++) bytes[offset + index] = chunk.charCodeAt(index);
    offset += chunk.length;
  }
  return new File([bytes], file.name, { type: file.type });
}

export function initMobileShare(options: ShareOptions): void {
  const cap = (window as Window & { Capacitor?: ShareBridge }).Capacitor;
  if (!cap?.isPluginAvailable?.("VicBotShare")) return;
  const invoke = <T>(method: string, args: Record<string, unknown> = {}) => cap.nativePromise<T>("VicBotShare", method, args);
  const localized = (en: string, zh: string) => getLang() === "zh" ? zh : en;
  const banner = document.querySelector<HTMLButtonElement>("#mobile-share-open")!;
  const dialog = document.querySelector<HTMLDialogElement>("#mobile-share")!;
  const title = dialog.querySelector("h3")!;
  const text = dialog.querySelector("textarea")!;
  const select = dialog.querySelector("select")!;
  const labels = dialog.querySelectorAll("label span");
  const files = dialog.querySelector("ul")!;
  const warnings = dialog.querySelector<HTMLElement>(".share-warnings")!;
  const message = dialog.querySelector<HTMLElement>(".share-message")!;
  const send = dialog.querySelector<HTMLButtonElement>("[type=submit]")!;
  const close = dialog.querySelector<HTMLButtonElement>(".share-close")!;
  const discard = dialog.querySelector<HTMLButtonElement>(".share-discard")!;
  let items: SharedItem[] = [];
  let selected: SharedItem | null = null;
  let lastShown = "";
  let busy = false;
  let listing = false;
  let reportedError = "";
  const transferred = new Set<string>();

  function update(): void {
    banner.hidden = items.length === 0;
    banner.textContent = localized(`Shared with VicBot (${items.length})`, `收到分享（${items.length}）`);
    if (!selected || !dialog.open) return;
    const ready = options.ready();
    text.disabled = busy;
    select.disabled = busy || !ready;
    send.disabled = busy || !ready || !text.value.trim();
    close.disabled = busy;
    discard.disabled = busy;
  }

  function show(item: SharedItem): void {
    if (dialog.open || document.querySelector("dialog[open]")) return;
    selected = item;
    lastShown = item.id;
    title.textContent = localized("Review shared content", "预览分享内容");
    labels[0]!.textContent = localized("Send to", "发送到");
    labels[1]!.textContent = localized("Message", "消息");
    text.value = item.text || (item.files.length ? localized("Please review the shared files.", "请查看这些分享文件。") : "");
    text.placeholder = localized("Add a message", "添加消息");
    send.textContent = localized("Send", "发送");
    close.textContent = localized("Later", "稍后处理");
    discard.textContent = localized("Discard", "丢弃");
    const destinations = [
      { id: "", title: localized("New daily conversation", "新建日常对话") },
      ...options.destinations(),
    ];
    select.replaceChildren(...destinations.map(({ id, title: label }) => new Option(label, id)));
    const current = options.current();
    if (current && destinations.some(({ id }) => id === current)) select.value = current;
    files.replaceChildren(...item.files.map((file) => {
      const li = document.createElement("li");
      const size = file.size < 1024 * 1024 ? `${Math.ceil(file.size / 1024)} KB` : `${(file.size / (1024 * 1024)).toFixed(1)} MB`;
      li.textContent = `${file.name} (${size})`;
      return li;
    }));
    files.hidden = !item.files.length;
    warnings.textContent = item.warnings.join("\n");
    warnings.hidden = !item.warnings.length;
    message.textContent = options.ready() ? "" : localized("Connect and pair VicBot before sending.", "连接并配对 VicBot 后即可发送。");
    dialog.showModal();
    update();
  }

  async function refresh(): Promise<void> {
    if (listing || document.visibilityState !== "visible") return;
    listing = true;
    try {
      const result = await invoke<{ items: SharedItem[] }>("list");
      items = result.items.filter((item) => !transferred.has(item.id));
      const next = items[0];
      if (next && next.id !== lastShown && options.ready()) show(next);
      update();
    } catch (err) {
      const reason = (err as Error).message;
      if (reason !== reportedError) options.notify(reason);
      reportedError = reason;
    } finally {
      listing = false;
    }
  }

  banner.onclick = () => { if (items[0]) show(items[0]); };
  close.onclick = () => dialog.close();
  text.oninput = update;
  dialog.oncancel = (event) => { if (busy) event.preventDefault(); };
  discard.onclick = async () => {
    if (!selected || busy || !confirm(localized("Discard this shared item?", "丢弃这条分享？"))) return;
    const id = selected.id;
    busy = true;
    update();
    try {
      await invoke("remove", { id });
      items = items.filter((item) => item.id !== id);
      dialog.close();
    } catch (err) {
      message.textContent = (err as Error).message;
    } finally {
      busy = false;
      update();
      void refresh();
    }
  };
  dialog.querySelector("form")!.onsubmit = async (event) => {
    event.preventDefault();
    const item = selected;
    if (!item || busy || !options.ready() || !text.value.trim()) return;
    const destination = { id: select.value, title: select.selectedOptions[0]?.textContent ?? "" };
    busy = true;
    update();
    message.textContent = localized("Preparing message…", "正在准备发送…");
    try {
      const deliver = await options.queue(item, text.value.trim(), destination, (index) =>
        readSharedFile(item.files[index]!, async (offset) => (await invoke<{ data: string }>("read", { id: item.id, index, offset })).data),
      );
      transferred.add(item.id);
      items = items.filter(({ id }) => id !== item.id);
      dialog.close();
      try {
        await invoke("remove", { id: item.id });
      } catch (err) {
        options.notify((err as Error).message);
      }
      await deliver();
    } catch (err) {
      const reason = (err as Error).message;
      if (dialog.open) message.textContent = reason;
      else options.notify(reason);
    } finally {
      busy = false;
      update();
      void refresh();
    }
  };
  addEventListener("focus", () => void refresh());
  document.addEventListener("visibilitychange", () => void refresh());
  setInterval(() => void refresh(), 1800);
  void refresh();
}
