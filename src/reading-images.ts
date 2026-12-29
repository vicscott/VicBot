import { classifyImageError, downloadImage, MEDIA_IMAGE_BYTES, type ImageDownloadResult, type ImageFailure } from "./media/acquire";
import type { ArticleEvidence, SavedSource } from "./types";

export const READING_IMAGE_LIMIT = 10;
export const IMAGE_BYTES = MEDIA_IMAGE_BYTES;
const MAX_SECTION_CHARS = 900;

export interface ReadingImageSection {
  section: string;
  text: string;
}

export interface ReadingImageCoverage {
  /** Distinct candidate images the reader supplied. */
  total: number;
  /** Images whose fetch and recognition were attempted. */
  attempted: number;
  /** Images whose bytes were downloaded successfully. */
  acquired: number;
  /** Images that produced new, usable text. */
  resolved: number;
  /** Images whose text repeated the page body or an earlier image. */
  duplicate: number;
  /** Images that were not read, for any reason. */
  unresolved: number;
  /** Images beyond the bounded limit. */
  skipped: number;
  /** Download failures only; a successful download whose host hook failed is counted separately. */
  downloadFailures: number;
  /** Every failed acquisition attempt, including a host store refusal. */
  acquisitionFailures: number;
  /** Downloads that produced no usable text from the vision model. */
  recognitionFailures: number;
  /** The exact failed positions and categories, in source order. */
  failures: ImageFailure[];
  /** Positions whose response confirmed a sign-in wall. Nothing else is called a login wall. */
  loginRequired: number[];
  sections: ReadingImageSection[];
  note: string | null;
}

export type ReadingImageFailure = ImageFailure;

export type ImageVision = (images: Uint8Array[], language: "zh" | "en") => Promise<string[]>;

/** A structured downloader supplied by the host acquisition seam. */
export type ReadingImageAcquire = (url: string, ordinal: number) => Promise<ImageDownloadResult>;

/** Called as soon as one original image is readable, before the vision model sees the batch. */
export type ReadingImageSave = (url: string, image: { bytes: Uint8Array; mime: string; ordinal: number }) => void | Promise<void>;

export interface ReadingImageInput {
  vision?: ImageVision;
  urls: readonly string[];
  body?: string | null;
  language?: "zh" | "en";
  limit?: number;
  sectionName?: string;
  /** A direct byte loader. Used by existing callers and tests when `acquire` is absent. */
  image?: (url: string) => Promise<Uint8Array | { bytes: Uint8Array; mime?: string | null }>;
  /** A structured downloader with retry and failure categories; takes precedence over `image`. */
  acquire?: ReadingImageAcquire;
  onImage?: ReadingImageSave;
  active?: () => boolean;
  previous?: readonly ArticleEvidence[];
}

function usableUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password && !url.port;
  } catch {
    return false;
  }
}

/** The same spelling the reader stores in `articleMetadata.images`: distinct https addresses. */
function imageUrls(urls: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of urls) {
    const value = typeof raw === "string" ? raw.trim() : "";
    if (!value || !usableUrl(value) || out.includes(value)) continue;
    out.push(value);
  }
  return out;
}

function normalizedText(value: string): string {
  return value.replace(/\r\n?/g, "\n").trim();
}

/** Lines, spacing, case and punctuation do not make two copies of one caption different. */
function textKey(value: string): string {
  return normalizedText(value)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function cleanImageText(value: string): string {
  return normalizedText(value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, " ")
    .replace(/[ \t\f\v\u00a0\u3000]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}


/**
 * Read up to ten images in order. Positions whose bytes could not be loaded are returned so the
 * caller can name the exact gaps; a recognition miss is a different gap and stays empty as well.
 */
export async function readMessageImages(count: number, load: (index: number) => Promise<Uint8Array>, vision: ImageVision,
  language: "zh" | "en", active: () => boolean, save: (index: number, text: string) => void): Promise<number[]> {
  const batch: Uint8Array[] = [], positions: number[] = [];
  const failed: number[] = [];
  let bytes = 0;
  const check = () => { if (!active()) throw new Error("image reading cancelled"); };
  const flush = async () => {
    if (!batch.length) return;
    check();
    const answers = await vision([...batch], language).catch(() => []);
    check();
    if (answers.length === batch.length) positions.forEach((position, i) => {
      const text = cleanImageText(answers[i] ?? "").replace(/xsec_token\s*=\s*[^\s&]+/gi, "[redacted]");
      if (textKey(text)) save(position, text);
    });
    positions.length = batch.length = bytes = 0;
  };
  for (let i = 0; i < Math.min(count, READING_IMAGE_LIMIT); i++) {
    check();
    let data: Uint8Array;
    try { data = await load(i); } catch { failed.push(i); continue; }
    if (!data.length || data.length > IMAGE_BYTES) { failed.push(i); continue; }
    if (bytes + data.length > IMAGE_BYTES) await flush();
    batch.push(data);
    positions.push(i);
    bytes += data.length;
    if (batch.length === 3) await flush();
  }
  await flush();
  check();
  return failed;
}

export async function collectReadingImageEvidence(input: ReadingImageInput): Promise<ReadingImageCoverage> {
  const urls = imageUrls(input.urls);
  const total = urls.length;
  const attempted = Math.min(total, READING_IMAGE_LIMIT, Math.max(0, input.limit ?? READING_IMAGE_LIMIT));
  const prefix = input.sectionName ?? "image";
  const language = input.language ?? "en";
  const active = input.active ?? (() => true);
  const check = () => { if (!active()) throw new Error("image reading cancelled"); };
  const found = new Map<number, string>();
  for (let i = 0; i < attempted; i++) {
    const saved = input.previous?.find(e => e.section === prefix + " " + (i + 1) + " (vision)");
    if (saved) found.set(i, saved.text);
  }
  const pending = urls.slice(0, attempted).map((_, i) => i).filter(i => !found.has(i));
  const loaded = new Map<number, { bytes: Uint8Array; mime: string; attempts: number }>();
  const failures: ImageFailure[] = [];
  const downloadFailures: number[] = [];
  for (const index of pending) {
    check();
    const ordinal = index + 1;
    let result: ImageDownloadResult;
    if (input.acquire) {
      try {
        result = await input.acquire(urls[index]!, ordinal);
      } catch (error) {
        result = classifyImageError(error, ordinal, active);
      }
    } else if (input.image) {
      result = await downloadImage(urls[index]!, {
        ordinal,
        active,
        loader: async () => input.image!(urls[index]!),
      });
    } else {
      result = {
        ok: false,
        code: "unknown",
        reason: "no image loader was supplied",
        retryable: false,
        attempts: 0,
      };
    }
    check();
    if (!result.ok) {
      downloadFailures.push(ordinal);
      failures.push({ ordinal, stage: "acquisition", code: result.code, reason: result.reason, retryable: result.retryable, attempts: result.attempts, ...(result.status ? { status: result.status } : {}) });
      continue;
    }
    loaded.set(index, { bytes: result.bytes, mime: result.mime, attempts: result.attempts });
    // The original is kept before recognition. A vision outage therefore leaves the image's text
    // unresolved but its bytes retrievable by ordinal.
    if (input.onImage) {
      try {
        await input.onImage(urls[index]!, { bytes: result.bytes, mime: result.mime, ordinal });
      } catch (error) {
        const sourceChanged = /source changed|saved source changed/i.test(error instanceof Error ? error.message : String(error));
        failures.push({
          ordinal,
          stage: "acquisition",
          code: sourceChanged ? "source-changed" : "store",
          reason: sourceChanged ? "the saved source changed; the image was not stored" : "the host could not store the image",
          retryable: false,
          attempts: result.attempts,
        });
      }
    }
  }
  const successful = pending.filter(index => loaded.has(index));
  const visionFailed = input.vision && successful.length
    ? await readMessageImages(successful.length, index => Promise.resolve(loaded.get(successful[index]!)!.bytes), input.vision,
      language, active, (index, text) => found.set(successful[index]!, text))
    : [];
  if (input.vision) {
    const failedPositions = new Set(visionFailed);
    for (const [position, index] of successful.entries()) {
      if (found.has(index) || failedPositions.has(position)) continue;
      failures.push({
        ordinal: index + 1,
        stage: "recognition",
        code: "recognition",
        reason: "the vision model returned no usable text",
        retryable: false,
        attempts: 0,
      });
    }
  }
  const sections: ReadingImageSection[] = [];
  const seen = new Set([textKey(input.body ?? "")]);
  for (const [index, text] of [...found].sort(([a], [b]) => a - b)) {
    const key = textKey(text);
    if (seen.has(key)) continue;
    seen.add(key);
    sections.push({ section: prefix + " " + (index + 1) + " (vision)", text: text.slice(0, MAX_SECTION_CHARS) });
  }
  const resolved = sections.length, duplicate = found.size - resolved, skipped = total - attempted, unresolved = attempted - found.size;
  const recognitionFailures = failures.filter(item => item.stage === "recognition").length;
  const acquisitionFailures = failures.filter(item => item.stage === "acquisition").length;
  const loginRequired = failures.filter(item => item.code === "login-required").map(item => item.ordinal);
  const loginNote = loginRequired.length
    ? (language === "zh" ? `其中第 ${loginRequired.join("、")} 张返回登录墙（已确认需要登录）。` : `Image(s) ${loginRequired.join(", ")} returned a confirmed sign-in wall.`)
    : "";
  const note = !total ? null : language === "zh"
    ? `配图共 ${total} 张，视觉模型提取 ${found.size} 张，重复 ${duplicate} 张，下载失败 ${downloadFailures.length} 张${downloadFailures.length ? `（第 ${downloadFailures.join("、")} 张）` : ""}，识别失败 ${recognitionFailures} 张${recognitionFailures ? `（第 ${failures.filter(item => item.stage === "recognition").map(item => item.ordinal).join("、")} 张）` : ""}，超出上限 ${skipped} 张。${loginNote}未读取的内容不能推断。`
    : `Vision read ${found.size}/${total} images. Duplicates: ${duplicate}. Download failures: ${downloadFailures.length}${downloadFailures.length ? ` (image ${downloadFailures.join(", ")})` : ""}. Recognition failures: ${recognitionFailures}${recognitionFailures ? ` (image ${failures.filter(item => item.stage === "recognition").map(item => item.ordinal).join(", ")})` : ""}. Skipped: ${skipped}. ${loginNote}Never infer missing content.`;
  return {
    total, attempted, acquired: loaded.size, resolved, duplicate, unresolved, skipped,
    downloadFailures: downloadFailures.length, acquisitionFailures, recognitionFailures,
    failures, loginRequired, sections, note,
  };
}

/**
 * A section named by the reading pipeline carries image provenance. `OCR n` is a section name
 * written by older saved readings; it stays readable as historical image evidence, but no new
 * section is ever written with that name.
 */
const VISION_SECTION = /(?:^|:)image(?:\s|$)/iu;
const LEGACY_IMAGE_SECTION = /^OCR\s+\d+$/iu;

/** Image evidence is distinguished from page text by its section name, never by its content. */
export function isReadingImageEvidence(item: Pick<ArticleEvidence, "section"> | null | undefined): boolean {
  return !!item && (VISION_SECTION.test(item.section) || LEGACY_IMAGE_SECTION.test(item.section));
}

/** A historical section written before the vision pipeline; it is not a successful model read. */
export function isLegacyImageEvidence(item: Pick<ArticleEvidence, "section"> | null | undefined): boolean {
  return !!item && LEGACY_IMAGE_SECTION.test(item.section);
}

/** Present only when a saved source carries old image text that must be described as legacy. */
export function hasLegacyImageEvidence(evidence: readonly Pick<ArticleEvidence, "section">[] | null | undefined): boolean {
  return !!evidence?.some(isLegacyImageEvidence);
}

export interface ReadingImageSummary {
  total: number;
  /** Evidence sections that carry image text, from this pipeline or an older saved reading. */
  resolved: number;
  unresolved: number;
  /** Sections written by the current vision pipeline. */
  vision: number;
  /** Historical sections that must not be counted as model-recognition successes. */
  legacy: number;
}

/** How much of a saved source's image set is represented in its numbered evidence. */
export function readingImageSummary(source: Pick<SavedSource, "articleMetadata" | "articleEvidence">): ReadingImageSummary {
  const total = Array.isArray(source.articleMetadata?.images) ? new Set(source.articleMetadata.images.filter((url) => typeof url === "string" && !!url.trim())).size : 0;
  const evidence = source.articleEvidence ?? [];
  const resolved = evidence.filter(isReadingImageEvidence).length;
  const vision = evidence.filter(e => e.section.endsWith(" (vision)")).length;
  const legacy = evidence.filter(isLegacyImageEvidence).length;
  const images = Math.max(total, resolved);
  return { total: images, resolved, unresolved: Math.max(0, images - resolved), vision, legacy };
}

/** A compact, deterministic statement for a brief; null when the source has no images. */
export function readingImageLabel(source: Pick<SavedSource, "articleMetadata" | "articleEvidence">, language: "zh" | "en"): string | null {
  const summary = readingImageSummary(source);
  if (!summary.total) return null;
  const zh = language === "zh";
  if (!summary.resolved) {
    return zh
      ? `${summary.total} 张来源图片没有形成独立图片证据，未作为已读内容使用。`
      : `${summary.total} source image(s) produced no separate image evidence and were not used as read content.`;
  }
  if (summary.vision) {
    const legacy = summary.legacy ? (zh ? `，另有 ${summary.legacy} 张旧版图片文字` : `, plus ${summary.legacy} legacy image text(s)`) : "";
    const unread = summary.unresolved ? (zh ? `，${summary.unresolved} 张未读取` : `, ${summary.unresolved} unread`) : "";
    return zh
      ? `配图证据覆盖 ${summary.resolved}/${summary.total} 张，视觉模型提取 ${summary.vision} 张${legacy}${unread}，内容未经核验。`
      : `Image evidence covers ${summary.resolved}/${summary.total} images (vision: ${summary.vision}${legacy}${unread}). Results are unverified.`;
  }
  if (summary.unresolved) {
    return zh
      ? `有 ${summary.resolved}/${summary.total} 张图片只有旧版图片文字，未计入视觉模型识别成功；其余图片没有独立证据，图片文字未经核验。`
      : `${summary.resolved}/${summary.total} image(s) carry only legacy image text, not a successful vision read; the rest produced no separate evidence. Image text is unverified.`;
  }
  return zh
    ? `有 ${summary.resolved} 张图片只有旧版图片文字，未计入视觉模型识别成功；图片文字未经核验。`
    : `${summary.resolved} image(s) carry only legacy image text, not a successful vision read; image text is unverified.`;
}

/**
 * Append image sections after the existing page evidence and keep citation ids contiguous.
 *
 * Images are the new, bounded evidence: when the combined set would exceed the article limit, tail
 * page excerpts are dropped first so every recognized image remains citable. Existing body excerpts
 * keep their order; image excerpts keep the reader's order after them.
 */
export function appendImageEvidence(
  existing: readonly ArticleEvidence[],
  sections: readonly ReadingImageSection[],
  sourceUrl: string,
  max = 32,
): ArticleEvidence[] {
  if (!sections.length || max <= 0) return [...existing].slice(0, Math.max(0, max));
  const images = sections.slice(0, max);
  const room = Math.max(0, max - images.length);
  const body = existing.filter((item) => !isReadingImageEvidence(item)).slice(0, room);
  const seen = new Set(body.map((item) => textKey(item.text)).filter(Boolean));
  const out: ArticleEvidence[] = body.map((item) => ({ ...item }));
  for (const section of images) {
    const key = textKey(section.text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: "",
      section: section.section.slice(0, 120),
      text: section.text.slice(0, MAX_SECTION_CHARS),
      sourceUrl,
    });
  }
  return out.map((item, index) => ({ ...item, id: `e${index + 1}` }));
}
