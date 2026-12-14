/**
 * PDF text extraction in its own process. The daemon writes the blob first and runs this file with
 * a hard timeout, so a corrupt or hostile PDF cannot take the daemon down. It reads one local path,
 * makes no network calls and writes one JSON line to stdout.
 *
 * It runs directly from source in a checkout and through `vic __extract-pdf` in a compiled binary,
 * where the checkout path does not exist.
 */
import { extractText, getDocumentProxy } from "unpdf";

export interface PdfExtraction {
  ok: boolean;
  pages?: number;
  text?: string;
  /** Page text, index 0 = page 1, so a named page can be shown as the page it is. */
  pageText?: string[];
  truncated?: boolean;
  error?: string;
}

function positiveInteger(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export async function extractPdf(path: string, maxPagesRaw?: string, maxCharsRaw?: string): Promise<PdfExtraction> {
  const maxPages = positiveInteger(maxPagesRaw, 300);
  const maxChars = positiveInteger(maxCharsRaw, 400_000);
  try {
    if (!path) throw new Error("missing PDF path");
    const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
    const pdf = await getDocumentProxy(bytes, {
      maxImageSize: 16 * 1024 * 1024,
      useSystemFonts: false,
      disableAutoFetch: true,
      disableRange: true,
      disableStream: true,
    });
    const pages = pdf.numPages;
    if (pages > maxPages) throw new Error(`the PDF has ${pages} pages; the limit is ${maxPages}`);
    const { text } = await extractText(pdf, { mergePages: true });
    const clean = text.replace(/\r\n/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ").trim();
    // The same document, page by page, so a person who names a page gets that page and only it.
    // Best effort: a failure here never fails the upload, it only means pages cannot be named.
    let pageText: string[] = [];
    try {
      const split = await extractText(pdf, { mergePages: false });
      const one = (page: string) => page.replace(/\r\n/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ").trim().slice(0, 20_000);
      // Every page keeps its place, blank ones included: dropping a trailing blank page would make
      // the last physical page look like it does not exist.
      pageText = (split.text as string[]).map(one);
    } catch {
      pageText = [];
    }
    return { ok: true, pages, text: clean.slice(0, maxChars), pageText, truncated: clean.length > maxChars };
  } catch (err) {
    return { ok: false, error: String((err as Error)?.message ?? err).slice(0, 300) };
  }
}

/** The child-process entrypoint: one JSON line to stdout, no exceptions across the boundary. */
export async function runPdfChild(argv: string[]): Promise<void> {
  const [path, maxPages, maxChars] = argv;
  process.stdout.write(JSON.stringify(await extractPdf(path ?? "", maxPages, maxChars)));
}

if (import.meta.main) await runPdfChild(process.argv.slice(2));
