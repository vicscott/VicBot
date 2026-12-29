import { h, swap, tr, button } from "../../core/dom";

export async function workbook(bytes: ArrayBuffer) {
  const { read, utils } = await import("@e965/xlsx");
  const book = read(bytes, { type: "array", cellHTML: false, cellFormula: false, bookVBA: false });
  const sheets = h("select", "field");
  sheets.ariaLabel = tr("工作表", "Worksheet");
  for (const name of book.SheetNames) sheets.add(new Option(name, name));
  const page = h("span");
  const grid = h("div", "file-grid");
  let offset = 0;
  const step = 100;
  const prev = button("small", tr("上一页", "Prev"), () => show(offset - step));
  const next = button("small", tr("下一页", "Next"), () => show(offset + step));
  function show(start: number) {
    const sheet = book.Sheets[sheets.value];
    const ref = sheet?.["!ref"];
    offset = start;
    grid.scrollTop = grid.scrollLeft = 0;
    const range = utils.decode_range(ref || "A1");
    const first = range.s.r + start;
    const end = Math.min(range.e.r + 1, first + step);
    const columns = Math.min(128, range.e.c - range.s.c + 1);
    prev.disabled = start === 0;
    next.disabled = end > range.e.r;
    page.textContent = ref ? `${first + 1}–${end} / ${range.e.r + 1}` : "";
    if (!ref || !sheet) return swap(grid, h("p", "hint", tr("空工作表", "Empty sheet")));
    const head = h("tr", "", h("th"));
    for (let i = 0; i < columns; i++) head.append(h("th", "", utils.encode_col(range.s.c + i)));
    const table = h("table", "", h("thead", "", head));
    for (let r = first; r < end; r++) {
      const row = h("tr", "", h("th", "", String(r + 1)));
      for (let i = 0; i < columns; i++) {
        const cell = sheet[utils.encode_cell({ r, c: range.s.c + i })];
        row.append(h("td", "", cell ? utils.format_cell(cell) : ""));
      }
      table.append(row);
    }
    swap(grid, range.e.c - range.s.c >= columns && h("p", "hint", tr("仅预览前 128 列", "Showing the first 128 columns")), table);
  }
  sheets.onchange = () => show(0);
  show(0);
  return h("div", "file-pages", h("div", "file-actions", sheets, prev, page, next), grid);
}

// Only construct text, paragraphs and tables. Never insert Office markup or load external relationships.
export async function word(bytes: ArrayBuffer, legacy: boolean) {
  const paper = h("article", "word-paper");
  if (legacy) {
    const { parseMsDoc } = await import("@file-viewer/doc");
    for (const block of parseMsDoc(bytes).blocks) {
      if (block.type === "paragraph") paper.append(h("p", "", block.text));
      if (block.type === "table") paper.append(h("table", "", ...block.rows.map((row) => h("tr", "", ...row.cells.map((cell) => h("td", "", cell.paragraphs.map((p) => p.text).join("\n")))))));
    }
  } else {
    const { unzipSync, strFromU8 } = await import("fflate");
    const name = "word/document.xml";
    const xml = unzipSync(new Uint8Array(bytes), { filter: (file) => file.name === name && file.originalSize <= 24 * 1024 ** 2 })[name];
    if (!xml) throw new Error(tr("缺少 Word 正文或正文过大。", "Missing or oversized Word body."));
    const doc = new DOMParser().parseFromString(strFromU8(xml), "application/xml");
    const body = doc.getElementsByTagNameNS("*", "body")[0];
    if (!body) throw new Error(tr("无法读取 Word 正文。", "Invalid Word body."));
    function content(parent: HTMLElement, node: Element) {
      for (const child of node.children) {
        const tag = child.localName;
        if (tag === "t") parent.append(child.textContent ?? "");
        else if (tag === "br" || tag === "tab") parent.append(tag === "br" ? "\n" : "\t");
        else if (["p", "tbl", "tr", "tc"].includes(tag)) {
          const item = h(tag === "tbl" ? "table" : tag === "tc" ? "td" : tag === "tr" ? "tr" : "p");
          const style = child.getElementsByTagNameNS("*", "pStyle")[0]?.getAttribute("w:val");
          if (tag === "p" && /heading|title|标题/i.test(style ?? "")) item.className = "word-heading";
          content(item, child);
          parent.append(item);
        } else if (["r", "hyperlink", "sdt", "sdtContent", "ins", "smartTag", "fldSimple"].includes(tag)) content(parent, child);
      }
    }
    content(paper, body);
  }
  if (!paper.textContent?.trim()) paper.append(h("p", "hint", tr("没有可预览的文字。", "No text to preview.")));
  return paper;
}
