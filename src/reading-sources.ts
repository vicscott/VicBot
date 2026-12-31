import { catalogueClues, catalogueReceipt } from './reading-catalogue';
import type { FetchedPage } from './retrieval';
import { readLink } from './link-reader';
import type { ArticleRecord } from "./types";

const LIMITS = { sources: 8, textChars: 220_000, timeoutMs: 8_000, maxBytes: 300_000 } as const;
const DOI_RE = /\b10\.\d{4,9}\/[\-._;()/:A-Z0-9]+/giu;
const ISBN_RE = /\b(?:ISBN(?:-1[03])?\s*[:：]?\s*)?(97[89][\d\s-]{10,20}|\d[\d\s-]{8,20}[\dXx])\b/giu;
const URL_RE = /https?:\/\/[^\s<>\]）)】」』，,。；;]+/giu;

type SourceKind = "doi" | "isbn" | "video" | "cited-link";
export interface ReadingSourceCandidate {
  key: string;
  kind: SourceKind;
  label: string;
  url: string;
  evidenceIds: string[];
}
export interface ReadingSourceReceipt {
  key: string;
  status: 'read' | 'partial' | 'failed' | 'blocked' | 'skipped' | 'cached';
  url: string;
  title?: string | null;
  text?: string | null;
  error?: string | null;
  checkedAt: number;
}
export interface ReadingSourcesOptions {
  active: () => boolean;
  language: 'zh' | 'en';
  resolvedDoi?: string;
  catalogue?: (url:string) => Promise<FetchedPage>;
  /** Tests can supply recorded pages. */
  read?: (url: string, limits: { timeoutMs: number; maxBytes: number }) => Promise<FetchedPage>;
  /** Per-source cache. Cache values are still checked for readable body text before use. */
  cache?: { get: (key: string) => Promise<ReadingSourceReceipt | null> | ReadingSourceReceipt | null; set: (receipt: ReadingSourceReceipt) => Promise<void> | void };
  /** Host-owned durable receipts can observe each attempted source without coupling this module to storage. */
  onReceipt?: (receipt: ReadingSourceReceipt) => Promise<void> | void;
}
export interface ReadingSourcesResult { text: string; sources: ReadingSourceCandidate[]; receipts: ReadingSourceReceipt[] }

function cleanDoi(raw: string): string | null {
  const doi = raw.replace(/[.,;:]+$/u, "").replace(/[)\]}]+$/u, "").toLowerCase();
  return /^10\.\d{4,9}\/[-._;()/:a-z0-9]+$/u.test(doi) ? doi : null;
}
function cleanIsbn(raw: string): string | null {
  const value = raw.replace(/[^\dXx]/gu, "").toUpperCase();
  if (value.length === 10 && /^(?:\d{9}[\dX])$/u.test(value)) {
    let sum = 0;
    for (let i = 0; i < 10; i++) sum += (10 - i) * (value[i] === "X" ? 10 : Number(value[i]));
    return sum % 11 === 0 ? value : null;
  }
  if (value.length === 13 && /^97[89]\d{10}$/u.test(value)) {
    const sum = [...value.slice(0, 12)].reduce((acc, digit, i) => acc + Number(digit) * (i % 2 ? 3 : 1), 0);
    return (10 - (sum % 10)) % 10 === Number(value[12]) ? value : null;
  }
  return null;
}
function publicUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || u.hostname.length > 253) return null;
    // Never forward article/query signatures, tracking tokens, fragments, or credentials.
    const video = /(^|\.)youtube\.com$/iu.test(u.hostname) && u.pathname === '/watch' ? u.searchParams.get('v') : null;
    u.search = '';
    if (video && /^[\w-]{11}$/u.test(video)) u.searchParams.set('v', video);
    u.hash = '';
    if (u.href.length > 1500) return null;
    return u.toString();
  } catch { return null; }
}
function normalizeKey(text: string): string { return text.normalize("NFKC").toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ""); }

/**
 * Investigate only clues grounded in passages actually stored as article evidence. Every source
 * read is bounded and independently failure-isolated; metadata, snippets and descriptions are never
 * treated as body text. The callback and cache let the host persist real per-source receipts.
 */
export async function investigateReadingSources(record: ArticleRecord, opts: ReadingSourcesOptions): Promise<ReadingSourcesResult> {
  const zh = opts.language === "zh";
  const evidence = record.evidence.filter((item) => item.text.trim()).slice(0, 32);
  const candidates = new Map<string, ReadingSourceCandidate>();
  const add = (candidate: ReadingSourceCandidate) => {
    const previous = candidates.get(candidate.key);
    if (previous) previous.evidenceIds = [...new Set([...previous.evidenceIds, ...candidate.evidenceIds])];
    else candidates.set(candidate.key, candidate);
  };
  for (const item of evidence) {
    const text = item.text.slice(0, 44_000);
    // Never extract an identifier from a tracking or signed URL parameter.
    const prose = text.replace(URL_RE, raw => publicUrl(raw) ?? '').replace(/[‐‑–—]/gu, '-');
    for (const match of prose.matchAll(DOI_RE)) {
      const doi = cleanDoi(match[0]);
      // Nature news identifiers are not the cited research paper.
      if (doi && doi !== opts.resolvedDoi?.toLowerCase() && !/^10\.1038\/d41586-/iu.test(doi)) add({ key: `doi:${doi}`, kind: 'doi', label: `DOI ${doi}`, url: `https://doi.org/${doi}`, evidenceIds: [item.id] });
    }
    for (const match of prose.matchAll(ISBN_RE)) {
      if (!/^isbn/iu.test(match[0]) && !/^97[89]/u.test(match[0])) continue;
      const isbn = cleanIsbn(match[1] ?? match[0]);
      if (isbn) add({ key: `isbn:${isbn}`, kind: "isbn", label: `ISBN ${isbn}`, url: `https://openlibrary.org/isbn/${isbn}`, evidenceIds: [item.id] });
    }
    for (const match of text.matchAll(URL_RE)) {
      const url = publicUrl(match[0].replace(/[.!?]+$/u, ""));
      if (!url) continue;
      let parsed: URL;
      try { parsed = new URL(url); } catch { continue; }
      const host = parsed.hostname.toLowerCase().replace(/^www\./u, "");
      if (url === publicUrl(item.sourceUrl) || host === 'doi.org' || host === 'dx.doi.org') continue;
      const video = /(?:^|\.)(?:youtube\.com|youtu\.be|vimeo\.com|bilibili\.com)$/u.test(host);
      const key = `url:${url}`;
      add({ key, kind: video ? "video" : "cited-link", label: video ? (zh ? "视频" : "Video") : (zh ? "文中引用链接" : "Cited link"), url, evidenceIds: [item.id] });
    }
  }

  const lookups = opts.catalogue ? catalogueClues(record) : [];
  const sources = [...candidates.values()].slice(0, LIMITS.sources);
  const receipts: ReadingSourceReceipt[] = [];
  const visible: string[] = [];
  const names = readingSourceNames(record);
  if (names.length) visible.push(`${zh ? "正文具名人物/机构" : "People/institutions named in the body"}: ${names.join("；")}${zh ? "（仅按正文原名列出；不同名称未作同名合并，未由此证明身份）" : " (names preserved as stated; no identity merge or identity claim)"}`);
  const limitText = zh ? "本轮公开来源核验受数量上限限制。" : "The public-source check reached its per-run limit.";
  if (candidates.size + lookups.length > LIMITS.sources) visible.push(limitText);

  for (const source of sources) {
    if (!opts.active()) break;
    try {
      const cached = await opts.cache?.get(source.key);
      if (!opts.active()) break;
      if (cached && cached.key === source.key && cached.status === 'read' && cached.text?.trim()) {
        const receipt: ReadingSourceReceipt = { ...cached, status: "cached" };
        receipts.push(receipt);
        const level = source.kind === 'video' ? (zh ? '仅核对页面，未读字幕' : 'Page only, no transcript reviewed')
          : source.kind === 'isbn' ? (zh ? '仅核对书目，未读全书' : 'Catalogue only, book not read') : (zh ? '已读页面摘录' : 'Page excerpt');
        visible.push(`${source.label} · ${cached.title ?? ''} · ${level} (${cached.url})\n${cached.text.slice(0, 520)}`);
        continue;
      }
      const page = await (opts.read ?? readLink)(source.url, { timeoutMs: LIMITS.timeoutMs, maxBytes: LIMITS.maxBytes });
      if (!opts.active()) break;
      const ok = !page.blocked && !page.error && (!!page.reader || (!!page.status && page.status >= 200 && page.status < 300));
      const challenge = /^(?:Just a moment|Access denied|Robot Check|环境异常|请完成验证|验证码|Verify you are human)/iu;
      const body = ok && typeof page.text === 'string' && !challenge.test(page.title?.trim() ?? '') && !challenge.test(page.text.trim())
        ? page.text.trim().slice(0, LIMITS.textChars) : '';
      const receipt: ReadingSourceReceipt = {
        key: source.key,
        status: page.blocked ? 'blocked' : body.length >= 80 ? 'read' : ok ? 'partial' : 'failed',
        url: publicUrl(page.finalUrl ?? source.url) ?? source.url,
        title: page.title ?? page.metadata?.title ?? null,
        ...(body ? { text: body } : {}),
        ...(!body ? { error: page.error ?? (page.status ? `HTTP ${page.status}; body text unavailable` : "body text unavailable") } : {}),
        checkedAt: Date.now(),
      };
      receipts.push(receipt);
      await opts.cache?.set(receipt);
      await opts.onReceipt?.(receipt);
      if (!opts.active()) break;
      if (receipt.status === "read") {
        const title = receipt.title ? ` — ${receipt.title}` : "";
        const level = source.kind === 'video' ? (zh ? '仅核对页面，未读取字幕或视频内容' : 'Page only, no transcript or video reviewed')
          : source.kind === 'isbn' ? (zh ? '仅核对书目，未读全书' : 'Catalogue page only, book not read')
          : zh ? '已读取页面，未确认全文' : 'Page read, full text unconfirmed';
        visible.push(`${source.label}${title} · ${level} (${receipt.url})`);
        const named = names.filter(name => body.includes(name));
        if (named.length) visible.push((zh ? '该页面也提到 ' : 'This page also names ') + named.join(', '));
        // A short excerpt from the fetched body demonstrates what was read; never use page metadata as evidence.
        visible.push(`${zh ? "正文摘录" : "Body excerpt"}: ${body.slice(0, 520).replace(/\s+/gu, " ")}`);
      } else if (receipt.status === "partial") {
        visible.push(`${source.label}: ${zh ? "页面可访问，但未取得足够正文；未按摘要或描述核实" : "page reachable, but insufficient body text; not verified from a summary or description"} (${receipt.url})`);
      } else if (receipt.status === 'blocked') {
        visible.push(`${source.label} · ${new URL(source.url).hostname} · ${zh ? '地址安全检查未通过，未核实' : 'Address safety check blocked access. Unverified.'}`);
      } else {
        visible.push(`${source.label} · ${new URL(source.url).hostname} · ${zh ? '读取失败，未核实' : 'Read failed. Unverified.'}`);
      }
    } catch (error) {
      if (!opts.active()) break;
      const receipt: ReadingSourceReceipt = { key: source.key, status: "failed", url: source.url, error: error instanceof Error ? error.message.slice(0, 180) : "read failed", checkedAt: Date.now() };
      receipts.push(receipt);
      await opts.cache?.set(receipt);
      await opts.onReceipt?.(receipt);
      visible.push(`${source.label} · ${new URL(source.url).hostname} · ${zh ? '读取失败，未核实' : 'Read failed. Unverified.'}`);
    }
  }
  for (const clue of lookups.slice(0,LIMITS.sources - sources.length)) {
    if (!opts.active() || !opts.catalogue) break;
    const prior = await opts.cache?.get(clue.key);
    if (!opts.active()) break;
    let receipt = prior?.key === clue.key && prior.status === 'partial' ? prior : null;
    if (!receipt) {
      try { receipt = await catalogueReceipt(clue,opts.catalogue,zh); }
      catch { receipt = { key:clue.key, status:'failed',url:clue.kind === 'book' ? 'https://openlibrary.org/' : 'https://api.openalex.org/',checkedAt:Date.now() }; }
      if (!opts.active()) break;
      await opts.cache?.set(receipt);
      await opts.onReceipt?.(receipt);
    }
    if (!opts.active()) break;
    receipts.push(receipt);
    const gap = receipt.status === 'failed' ? (zh ? '目录未能读取' : 'Catalogue unavailable') : (zh ? '没有唯一匹配' : 'No unique match');
    visible.push(`${clue.name} (${clue.evidenceId}) · ${receipt.text ? `${receipt.text} ${receipt.url}` : gap}`);
  }
  if (!opts.active() && sources.length && receipts.length < sources.length) visible.push(zh ? "后续来源因请求取消未读取。" : "Remaining sources were not read because the request was cancelled.");
  return { text: visible.join("\n"), sources, receipts };
}

/** Useful for focused tests and callers that need the extraction result without any network read. */
export function readingSourceNames(record: ArticleRecord): string[] {
  const evidenceById = new Map(record.evidence.map((item) => [item.id, item.text]));
  const names = (record.understanding.entities ?? [])
    .filter((entity) => entity.evidenceIds.some((id) => evidenceById.get(id)?.includes(entity.name)))
    .map((entity) => entity.name);
  const affiliations = record.understanding.affiliations.filter((name) =>
    record.understanding.authorEvidenceIds.some((id) => evidenceById.get(id)?.includes(name)));
  const seen = new Set<string>();
  return [...names, ...affiliations].filter((name) => { const key = normalizeKey(name); if (!key || seen.has(key)) return false; seen.add(key); return true; });
}

export function isReadingSourceBodyReceipt(receipt: ReadingSourceReceipt): boolean {
  return (receipt.status === "read" || receipt.status === "cached") && !!receipt.text?.trim();
}

export function fetchedPageForReadingReceipt(url: string, page: FetchedPage): ReadingSourceReceipt {
  const body = !page.blocked && !page.error && (page.reader || (page.status !== null && page.status >= 200 && page.status < 300)) ? page.text?.trim() ?? '' : '';
  return { key: `url:${publicUrl(url) ?? ''}`, status: page.blocked ? 'blocked' : body.length >= 80 ? 'read' : page.error ? 'failed' : 'partial', url: publicUrl(page.finalUrl ?? url) ?? '', title: page.title ?? null, ...(body ? { text: body } : {}), ...(body ? {} : { error: 'body text unavailable' }), checkedAt: Date.now() };
}
