import { button, errorText, h, swap, tr } from "../../core/dom";

export async function pdfPreview(bytes: ArrayBuffer, signal: AbortSignal) {
  const { getDocument } = await import("unpdf/pdfjs");
  signal.throwIfAborted();
  const task = getDocument({ data: bytes, useSystemFonts: true, useWasm: false });
  signal.addEventListener("abort", () => void task.destroy(), { once: true });
  const pdf = await task.promise;
  const canvas = h("canvas");
  const area = h("div", "file-grid", canvas);
  const count = h("span");
  const prev = button("small", tr("上一页", "Prev"), () => void show(current - 1));
  const next = button("small", tr("下一页", "Next"), () => void show(current + 1));
  let current = 1;
  const zoom = button("small", tr("放大", "Zoom"), () => {
    const large = area.classList.toggle("zoomed");
    zoom.textContent = large ? tr("适应宽度", "Fit width") : tr("放大", "Zoom");
  });
  async function show(number: number) {
    prev.disabled = next.disabled = true;
    try {
      const page = await pdf.getPage(number);
      const size = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(1600 / size.width, 3200 / size.height) });
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      await page.render({ canvas, viewport }).promise;
      page.cleanup();
      current = number;
      count.textContent = `${number} / ${pdf.numPages}`;
      area.scrollTop = 0;
      swap(area, canvas);
    } catch (err) {
      if (!signal.aborted) swap(area, h("p", "form-error", errorText(err)));
    } finally {
      prev.disabled = current <= 1;
      next.disabled = current >= pdf.numPages;
    }
  }
  await show(1);
  return h("div", "file-pages", h("div", "file-actions", prev, count, next, zoom), area);
}
