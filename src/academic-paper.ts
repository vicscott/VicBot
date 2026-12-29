import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ARTICLE_DIR } from "./config";
import { ATTACHMENTS, extractPdf } from "./attachments";
import { parseArticleContent } from "./article-parser";
import { ARTICLE_LIMITS, makeArticleEvidence, storeArticleContent } from "./article-store";
import { htmlToText } from "./retrieval";
import { academicTarget } from "./academic-target";
import { readAcademic, markAcademicVerified } from "./academic-browser";
import type { ArticleRecord, SavedSource, Task } from "./types";

type Paper = NonNullable<ArticleRecord["paper"]>;
type Passage = { section: string; text: string };
const key = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const body = /^(?:results?|discussion|conclusions?|(?:materials and )?methods?|findings|experimental procedures|data analysis)\b/i;
const stop = /^(?:references?|bibliography|acknowledg|supplementary materials|author contributions|related articles|recommended articles|citations)/i;
const gate = /(?:log in to (?:read|view|access)|purchase (?:access|this article)|subscribe to (?:read|access)|access (?:the )?full article|you do not have access|verify you are human)/i;

/** Keep prose only. The original authenticated document, links, scripts, forms and account UI never become evidence. */
function htmlPassages(html: string, paper: Paper, url: string): Passage[] {
  if (!html || html.length > 5_000_000) return [];
  const metadata = (html.match(/<meta\b[^>]{1,5000}>/gi) ?? []).filter(tag => /(?:citation_title|dc\.title|dcterms\.title|citation_doi|prism\.doi|dc\.identifier\.doi)/i.test(tag)).join("\n");
  const parsed = parseArticleContent(metadata, url).record.paper;
  if (!parsed?.title || key(parsed.title) !== key(paper.title!) || parsed.doi !== paper.doi!.toLowerCase()) return [];
  const clean = html.replace(/<(script|style|noscript|header|nav|footer|aside|form|figure|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  const article = clean.match(/<article\b[^>]*>([\s\S]*?)<\/article\s*>/i)?.[1] ?? clean;
  const sections: Passage[] = [];
  let current: Passage | undefined;
  for (const block of article.matchAll(/<(h[2-5]|p)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)) {
    const text = htmlToText(block[2]!).replace(/\s+/g, " ").trim();
    if (!text) continue;
    if (block[1]!.toLowerCase() !== "p") {
      if (stop.test(text)) break;
      if (/^(abstract|summary|editor.s summary|structured abstract|related|metrics|figures?|table of contents)\b/i.test(text)) { current = undefined; continue; }
      if (/^h[345]$/i.test(block[1]!) && current && !body.test(text)) continue;
      current = { section: text.slice(0, 120), text: "" };
      sections.push(current);
    } else if (current && text.length >= 35) {
      if (gate.test(text)) return [];
      current.text += text + "\n";
    }
  }
  const substantial = sections.filter(s => s.text.length >= 220);
  if (substantial.length < 2 || !substantial.some(s => body.test(s.section)) || substantial.reduce((n, s) => n + s.text.length, 0) < 2000) return [];
  return sections.filter(s => s.text.length >= 35);
}

async function pdfPassages(pdf: Uint8Array, paper: Paper): Promise<Passage[]> {
  if (pdf.length > ATTACHMENTS.maxFileBytes || new TextDecoder().decode(pdf.subarray(0, 5)) !== "%PDF-") return [];
  mkdirSync(ARTICLE_DIR, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(ARTICLE_DIR, "institution-"));
  try {
    const path = join(dir, "paper.pdf");
    writeFileSync(path, pdf, { mode: 0o600, flag: "wx" });
    const result = await extractPdf(path);
    const front = result.text.slice(0, 5000).split(/\bReferences\b/i)[0]!;
    const doi = front.match(/10\.\d{4,9}\/[a-z0-9._-]+/i)?.[0]?.toLowerCase().replace(/\.+$/, "");
    if (result.truncated || doi !== paper.doi!.toLowerCase() || !key(front).includes(key(paper.title!)) || gate.test(front)) return [];
    const main = result.text.split(/\bReferences(?: and Notes)?\b/i)[0]!;
    if (main.length < 2500 || !/\b(?:results|methods|discussion|conclusions|experimental procedures)\b/i.test(main.slice(600))) return [];
    return [{ section: "paper", text: result.text }];
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export async function verifyAcademicPaper(paper: Paper, input: { html: string; pdf?: Uint8Array }) {
  const url = paper.doi && academicTarget(paper.doi);
  if (!url || !paper.title || key(paper.title).length < 8) return null;
  let passages = htmlPassages(input.html, paper, url);
  if (!passages.length && input.pdf) passages = await pdfPassages(input.pdf, paper).catch(() => []);
  if (!passages.length) return null;
  const text = passages.map(p => `${p.section}\n${p.text}`).join("\n\n");
  const evidence = makeArticleEvidence(passages, url);
  if (!evidence.length || text.length > ARTICLE_LIMITS.textChars * 4) return null;
  return { text, evidence, url };
}

/** An explicit confirmation permits checking access. Only verified content authorizes future reuse. */
export async function academicPaper(task: Task, source: SavedSource, paper: Paper, mode: "confirm" | "reuse", active: () => boolean) {
  const doi = paper.doi;
  const request = mode === "confirm" ? task.meta.academicLoginRequest : task.meta.articleRequestId;
  const owner = task.meta.actorDevice;
  if (!doi || !academicTarget(doi) || !owner || !request || !active() || task.meta.actorScope === "notify") return null;
  if (mode === "confirm" && (task.meta.readingDoi !== doi || source.articlePaper?.doi !== doi)) return null;
  const url = academicTarget(doi)!;
  const input = await readAcademic(task.id, request, doi, mode, active, owner,
    html => !!paper.title && htmlPassages(html, paper, url).length > 0).catch(() => null);
  if (!input || !active()) return null;
  const result = await verifyAcademicPaper(paper, input).catch(() => null);
  if (!result || !active()) return null;
  const paperPath = storeArticleContent(source.id, result.text, "", result.url).textPath;
  markAcademicVerified(doi, owner);
  return { evidence: result.evidence, paperPath };
}
