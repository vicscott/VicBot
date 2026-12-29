import "./editor.css";
import { button, errorText, fileSize, h, iconButton, swap, toast, tr } from "../../core/dom";
import { save } from "../../core/kit";
import { data } from "../../core/store";
import { decodeText, directory, imported, localFile, type Folder, type LocalFile, type Picker } from "./files";

// Hold local handles in this tab only. Task switches must never mix two sets of files.
interface Workspace {
  roots: Folder[];
  selected?: { file: LocalFile; path: string; root: Folder };
  draft?: { original: File; text: string; codec: ReturnType<typeof decodeText> };
}
const workspaces = new Map<string, Workspace>();
window.addEventListener("beforeunload", (event) => {
  if ([...workspaces.values()].some((item) => item.draft)) {
    event.preventDefault();
    event.returnValue = true;
  }
});

export function editor(host: HTMLElement, taskId: string) {
  const workspace: Workspace = workspaces.get(taskId) ?? { roots: [] };
  workspaces.set(taskId, workspace);
  const tree = h("div", "file-tree");
  const page = h("div", "file-view");
  const folders = h("input");
  folders.type = "file";
  folders.multiple = folders.hidden = true;
  folders.setAttribute("webkitdirectory", "");
  const files = h("input");
  files.multiple = files.hidden = true;
  files.type = "file";
  let active = new AbortController();
  let busy = false;
  const picker = window as Window & Picker;
  const label = tr("已选文件", "Selected files");
  const addRoot = (folder: Folder, chosen?: LocalFile) => {
    workspace.roots.push(folder);
    drawTree();
    if (chosen && !workspace.draft && !busy) {
      workspace.selected = { file: chosen, path: chosen.name, root: folder };
      void open();
    } else browse();
  };
  for (const input of [folders, files]) input.onchange = () => {
    if (input.files?.length) {
      const first = input.files[0]!;
      addRoot(imported([...input.files], label), input === files && input.files.length === 1 ? { name: first.name, read: async () => first } : undefined);
    }
    input.value = "";
  };
  const add = button("small", tr("添加文件夹", "Add folder"), async () => {
    if (!picker.showDirectoryPicker) return folders.click();
    try { addRoot(directory(await picker.showDirectoryPicker())); }
    catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      folders.click();
    }
  }, "plus");
  const single = button("small", tr("打开文件", "Open files"), async () => {
    if (!picker.showOpenFilePicker) return files.click();
    try {
      const items = (await picker.showOpenFilePicker({ multiple: true })).map(localFile);
      if (items.length) addRoot({ name: label, children: async () => items }, items.length === 1 ? items[0] : undefined);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      files.click();
    }
  }, "file");
  const back = button("small", tr("文件列表", "Files"), () => browse(), "back");
  const bar = h("div", "file-actions", back, add, single);
  host.append(bar, folders, files, tree, page);
  function browse() {
    back.hidden = !workspace.selected;
    tree.hidden = false;
    page.hidden = true;
    add.hidden = single.hidden = false;
    back.onclick = () => { if (workspace.selected) reveal(); };
    back.querySelector("span")!.textContent = tr("返回文件", "Resume");
  }
  function reveal() {
    tree.hidden = add.hidden = single.hidden = true;
    page.hidden = back.hidden = false;
    back.querySelector("span")!.textContent = tr("文件列表", "Files");
    back.onclick = browse;
  }
  function discard() {
    if (busy) return false;
    if (workspace.draft && !confirm(tr("放弃当前文件尚未保存的修改？", "Discard unsaved changes to this file?"))) return false;
    delete workspace.draft;
    active.abort();
    return true;
  }
  function folderNode(folder: Folder, path: string, root: Folder) {
    const children = h("div", "file-children");
    const title = h("summary", "", folder.name);
    const node = h("details", "", title, children);
    if (folder === root) {
      const remove = iconButton("close", tr("从列表移除，不删除本地文件", "Remove from list, keep files on disk"), (event) => {
        event.preventDefault();
        if (workspace.selected?.root === root) {
          if (!discard()) return;
          delete workspace.selected;
          page.replaceChildren();
        }
        workspace.roots.splice(workspace.roots.indexOf(root), 1);
        drawTree();
        browse();
      });
      title.append(remove);
    }
    node.ontoggle = async () => {
      if (!node.open || children.childElementCount) return;
      children.append(h("i", "ember"));
      try {
        const entries = await folder.children();
        entries.sort((a, b) => Number("read" in a) - Number("read" in b) || a.name.localeCompare(b.name, undefined, { numeric: true }));
        const items = entries.map((item): HTMLElement => {
          const at = `${path}/${item.name}`;
          if ("children" in item) return folderNode(item, at, root);
          return button("file-entry", item.name, () => {
            if (workspace.selected?.path === at && workspace.selected.root === root) return reveal();
            if (!discard()) return;
            workspace.selected = { file: item, path: at, root };
            void open();
          }, "file");
        });
        swap(children, ...items, !items.length && h("p", "hint", tr("空文件夹", "Empty folder")));
      } catch (err) { swap(children, h("p", "form-error", errorText(err))); }
    };
    node.open = folder === root;
    return node;
  }
  function drawTree() {
    swap(tree, ...workspace.roots.map((root) => folderNode(root, root.name, root)),
      !workspace.roots.length && h("div", "file-empty", h("strong", "", tr("从本机打开文件", "Open local files")), h("p", "hint", tr("可添加多个文件夹。文件仅在当前浏览器标签页中打开，不会上传。", "Add several folders. Files stay in this browser tab and are never uploaded.")), h("p", "hint", tr("编辑文本与代码，预览 PDF、图片、Word 和 Excel。", "Edit text and code. Preview PDFs, images, Word and Excel."))));
  }
  async function open() {
    const { file, path } = workspace.selected!;
    active.abort();
    active = new AbortController();
    const { signal } = active;
    reveal();
    const info = h("span", "hint");
    const tools = h("div", "file-actions", info);
    const body = h("div", "file-content", h("i", "ember"));
    const name = h("div", "file-name", path);
    name.title = path;
    swap(page, name, tools, body);
    try {
      let original = workspace.draft?.original ?? await file.read();
      signal.throwIfAborted();
      const ext = file.name.split(".").pop()!.toLowerCase();
      const preview = /^(pdf|png|jpe?g|gif|webp|bmp|avif|docx?|xlsx?|xlsm|ods)$/.test(ext);
      info.textContent = fileSize(original.size);
      const copy = iconButton("download", tr("下载副本", "Download copy"), () => {
        const draft = workspace.draft;
        save(file.name, draft ? draft.codec.encode(draft.text) : original);
      });
      const reload = iconButton("retry", tr("重新读取文件", "Reload file"), () => {
        if (discard()) void open();
      });
      if (file.write) tools.append(reload);
      tools.append(copy);
      if (original.size > (preview ? 40 : 4) * 1024 ** 2) throw new Error(tr("文件过大。文档预览上限 40 MB，文本编辑上限 4 MB。", "Limit of 40 MB for previews and 4 MB for editing."));
      if (preview) {
        info.textContent += ` · ${/^docx?$/.test(ext) ? tr("正文预览", "Text preview") : tr("只读", "Read only")}`;
        if (/^(png|jpe?g|gif|webp|bmp|avif)$/.test(ext)) {
          const image = h("img");
          image.alt = file.name;
          const url = URL.createObjectURL(original);
          signal.addEventListener("abort", () => URL.revokeObjectURL(url), { once: true });
          image.onerror = () => swap(body, h("p", "form-error", tr("图片无法显示。", "Cannot display this image.")));
          image.onclick = () => image.classList.toggle("full-size");
          image.src = url;
          swap(body, image);
        } else {
          const bytes = await original.arrayBuffer();
          signal.throwIfAborted();
          const view = ext === "pdf" ? await (await import("./pdf")).pdfPreview(bytes, signal)
            : /^docx?$/.test(ext) ? await (await import("./office")).word(bytes, ext === "doc")
            : await (await import("./office")).workbook(bytes);
          if (!signal.aborted) swap(body, view);
        }
        return;
      }
      const codec = workspace.draft?.codec ?? decodeText(new Uint8Array(await original.arrayBuffer()));
      signal.throwIfAborted();
      let saved = codec.text;
      const input = h("textarea");
      input.ariaLabel = file.name;
      input.spellcheck = false;
      input.value = workspace.draft?.text ?? saved;
      input.readOnly = data.meta?.you.scope === "notify";
      const write = !input.readOnly && file.write;
      const commit = button("small primary", write ? tr("保存", "Save") : tr("另存副本", "Save copy"), async () => {
        const draft = workspace.draft;
        if (!draft || busy) return;
        if (!write) {
          save(file.name, codec.encode(draft.text));
          toast(tr("已导出副本，原文件未修改。", "Copy exported. Original unchanged."));
          return;
        }
        busy = input.readOnly = commit.disabled = true;
        try {
          original = await write(codec.encode(draft.text), original);
          saved = draft.text;
          if (workspace.draft === draft) delete workspace.draft;
          toast(tr("文件已保存", "File saved"));
        } catch (err) { toast(errorText(err) === "conflict" ? tr("文件已在其他地方修改。请下载副本以保留更改。", "File changed on disk. Download a copy to keep your edits.") : errorText(err)); }
        finally { busy = input.readOnly = false; update(); }
      });
      function update() {
        commit.disabled = !workspace.draft;
        info.textContent = workspace.draft ? tr("未保存", "Unsaved") : `${fileSize(original.size)} · UTF-8`;
      }
      input.oninput = () => {
        if (input.value === saved) delete workspace.draft;
        else workspace.draft = { original, text: input.value, codec };
        update();
      };
      input.onkeydown = (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); commit.click(); }
      };
      if (!input.readOnly) tools.append(commit);
      update();
      swap(body, input);
    } catch (err) {
      if (!signal.aborted) swap(body, h("p", "form-error", tr("无法预览，请检查文件格式、编码或访问权限。", "Cannot preview. Check the format, encoding and permissions.")), button("small", tr("重试", "Retry"), () => void open(), "retry"), h("p", "hint", errorText(err)));
    }
  }
  drawTree();
  if (workspace.selected) void open();
  else browse();
  return { destroy() { active.abort(); } };
}
