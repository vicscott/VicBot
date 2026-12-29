import { LIBRARY, saveSource, type SaveSourceResult } from "../library";
import type { ShareKind, Share } from "../share-intake";
import { cleanSocialShareText, shareTitleFrom, sharesIn } from "../share-intake";
import type { SavedSource } from "../types";
import { clip, oneLine } from "../urls";
import { xPostIdOf, xReadPost, type XPost } from "../x";
import { canonicalShareUrl, shareDedupeKey } from "./links";
import { rememberXhsShareRef } from "./xhs-ref";

/**
 * The one bookmark method every door uses for a shared social post.
 *
 * A person forwards a post from X or a note from Xiaohongshu into whatever channel they are talking
 * to — Telegram, WeCom customer service, the terminal. The channel decides *when* to call this; this
 * decides what a saved post is: one library row whose `url` is the canonical original post, whose
 * `authors` are the person who wrote it, and whose note is the text they shared. The boilerplate
 * stripping and link classification come from `src/share-intake.ts`, so every channel reads the same
 * paste the same way.
 *
 * Two rules hold on every path:
 *
 * - An X post is **read** before it is saved. The author and the address come from X, not from the
 *   sharer's link, and a post that cannot be read is not saved as if it had been.
 * - A Xiaohongshu note is **never fetched**. The link and the text the person shared are the whole
 *   record; this path opens no Xiaohongshu page, resolves no short link and reads no cookie.
 */

/** The library only wants a device for the ledger; a channel passes the actor it already has. */
type SaveActor = { device: string } | null;

export interface SocialSaveOptions {
  /** The person's own words, kept beside the saved post rather than replacing it. */
  note?: string;
  tags?: string[];
  taskId?: string;
  actor?: SaveActor;
}

export interface CollectOptions extends SocialSaveOptions {
  /**
   * The person's explicit choice: 1-based positions in the message, in the order they appear.
   *
   * Reading an X post is network egress and a durable decision, so a message carrying more than one
   * post is not read at all until the person says which one they mean.
   */
  only?: number[];
  /** Consider only these kinds. `vic social xhs save` uses it so a pasted X link is left alone. */
  kinds?: ShareKind[];
  /** A title the person typed; it replaces the first line the app put above the link. */
  title?: string;
  /** An injected reader; a channel that already read the post supplies it, a test stubs it. */
  read?: (ref: string) => Promise<XPost>;
}

export interface CollectedShare {
  /** 1-based position in the message. */
  index: number;
  kind: ShareKind;
  /** The address exactly as it was shared. */
  shared: string;
  /** The address the library row was keyed by, when a row was saved. */
  url: string | null;
  saved: boolean;
  /** Why nothing was saved, in words a person can act on. */
  reason: string | null;
  item: SavedSource | null;
  /** `true` when this call created the row, `false` when it merged into an existing one. */
  created: boolean | null;
  /** The same link appeared earlier in this message. */
  duplicate: boolean;
}

export interface CollectOutcome {
  /** Every link the message carried, as `sharesIn` classified it. */
  shares: Share[];
  /** The positions that were acted on. */
  selected: number[];
  /** True when the message names more than one X post and the caller must choose. */
  needsSelection: boolean;
  results: CollectedShare[];
  saved: number;
  duplicates: number;
}

/** Trim to the library's note budget without dropping the header line that carries author and link. */
function noteBody(parts: (string | null | undefined)[], extra?: string): string {
  const body = parts.filter((part): part is string => !!part && !!part.trim()).map((part) => part.trim()).join("\n\n");
  const whole = extra?.trim() ? `${body}\n\nNote from the person: ${extra.trim()}` : body;
  return clip(whole, LIBRARY.noteChars);
}

/**
 * Save one post that was read from X.
 *
 * `post.url` is rebuilt from the account the API named, so re-saving the same post from a
 * `twitter.com` link, a `mobile.x.com` link or a paste with tracking parameters lands on the same
 * library row. The author is saved twice on purpose: as metadata (`authors`) so a list or an export
 * shows who wrote it, and in the note so a copied note still says whose words they are.
 */
export function saveXPost(post: XPost, opts: SocialSaveOptions = {}): SaveSourceResult {
  const handle = `@${post.author.username}`;
  return saveSource(
    {
      url: post.url,
      title: clip(oneLine(post.text), 120) || `${post.author.name} (${handle})`,
      note: noteBody([`${post.author.name} (${handle}) on X — ${post.url}`, post.text], opts.note),
      authors: [post.author.name, handle],
      tags: ["x", ...(opts.tags ?? [])],
      taskId: opts.taskId,
      origin: "manual",
      originDetail: clip(`Shared X post by ${handle}`, LIBRARY.originDetailChars),
    },
    opts.actor ?? null,
  );
}

/**
 * Save a Xiaohongshu note from the link and text the person shared.
 *
 * There is no author here because there is none to verify: the page is never opened on this path, so
 * the only truthful metadata is the canonical address, the title line or card title, and the text the
 * person sent. The provenance line says the page was not fetched, and `articleMetadata.source` says
 * `forwarded_card`, so a later reader cannot mistake this for a fetched page. The exact signed address
 * is kept privately for the reader; it never enters the row, the note or a reply.
 */
export function saveXiaohongshuShare(
  input: { url: string; title?: string | null; text?: string | null; originDetail?: string | null },
  opts: SocialSaveOptions = {},
): SaveSourceResult {
  const url = canonicalShareUrl("xiaohongshu", input.url);
  if (!url) throw new Error("that is not a link this product can save");
  const shared = (input.text ?? "").replace(/\r\n?/g, "\n").trim();
  const title = input.title?.trim() ? clip(oneLine(input.title), LIBRARY.titleChars) : clip(oneLine(shared), 120);
  const description = shared ? clip(shared, 2000) : null;
  const saved = saveSource(
    {
      url,
      ...(title ? { title } : {}),
      note: noteBody([shared], opts.note),
      tags: ["xiaohongshu", ...(opts.tags ?? [])],
      taskId: opts.taskId,
      origin: "manual",
      originDetail: input.originDetail?.trim()
        ? clip(oneLine(input.originDetail), LIBRARY.originDetailChars)
        : clip("Shared Xiaohongshu link; the note page was not fetched", LIBRARY.originDetailChars),
      articleMetadata: {
        title: title || null,
        accountName: null,
        accountAlias: null,
        author: null,
        description,
        publishedAt: null,
        coverImage: null,
        articleType: "unknown",
        copyright: null,
        source: "forwarded_card",
        affiliations: [],
      },
    },
    opts.actor ?? null,
  );
  rememberXhsShareRef(saved.item.url, input.url);
  return saved;
}

/** Validate the caller's selection against the links the message actually carries. */
function selectionOf(only: number[], count: number): number[] {
  const picked: number[] = [];
  for (const index of only) {
    if (!Number.isInteger(index) || index < 1 || index > count) {
      throw new Error(count ? `pick a link between 1 and ${count}` : "that message carries no link to pick");
    }
    if (!picked.includes(index)) picked.push(index);
  }
  return picked;
}

/** Everything a Xiaohongshu note's text is, once its links and their "copy this" tails are gone. */
function noteTextOnly(cleaned: string, shares: readonly Share[]): string {
  let text = cleaned;
  for (const share of shares) text = text.split(share.url).join(" ");
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

/**
 * Save the social links in one message, and say what happened to each.
 *
 * Every result names the link as it was shared and, when a row was saved, the address the row is
 * keyed by. A failure on one link does not abandon the others, because a forwarded message is
 * often a mix of things and the person should not have to resend it to save the part that worked.
 */
export async function collectShared(text: string, opts: CollectOptions = {}): Promise<CollectOutcome> {
  const cleaned = cleanSocialShareText(text);
  const shares = sharesIn(cleaned);
  const candidates = shares.filter((share) => (opts.kinds ? opts.kinds.includes(share.kind) : true));
  // Reading more than one X post because they happened to share a message is a guess about what the
  // person meant. The message is listed instead, and nothing is read or written until they choose.
  const needsSelection = !opts.only?.length && candidates.filter((share) => share.kind === "x").length > 1;
  if (needsSelection) return { shares, selected: [], needsSelection: true, results: [], saved: 0, duplicates: 0 };
  const selected = opts.only?.length ? selectionOf(opts.only, candidates.length) : candidates.map((_, index) => index + 1);
  const read = opts.read ?? xReadPost;
  const title = opts.title?.trim() ? opts.title : shareTitleFrom(cleaned, shares);
  const noteText = noteTextOnly(cleaned, shares);
  const seen = new Set<string>();
  const results: CollectedShare[] = [];
  for (const index of selected) {
    const share = candidates[index - 1]!;
    const result: CollectedShare = { index, kind: share.kind, shared: share.url, url: null, saved: false, reason: null, item: null, created: null, duplicate: false };
    const key = shareDedupeKey(share.kind, share.url);
    if (seen.has(key)) {
      results.push({ ...result, duplicate: true, reason: "the same link appears twice in this message" });
      continue;
    }
    seen.add(key);
    if (share.kind === "x") {
      let post: XPost;
      try {
        post = await read(share.url);
      } catch (error) {
        results.push({ ...result, reason: (error as Error).message });
        continue;
      }
      const asked = xPostIdOf(share.url);
      if (asked && post.id !== asked) {
        results.push({ ...result, reason: "the account read a different post than the link names; nothing was saved" });
        continue;
      }
      try {
        const saved = saveXPost(post, opts);
        results.push({ ...result, url: post.url, saved: true, item: saved.item, created: saved.created });
      } catch (error) {
        results.push({ ...result, reason: (error as Error).message });
      }
      continue;
    }
    if (share.kind === "xiaohongshu") {
      try {
        const saved = saveXiaohongshuShare({ url: share.url, title, text: noteText }, opts);
        results.push({ ...result, url: saved.item.url, saved: true, item: saved.item, created: saved.created });
      } catch (error) {
        results.push({ ...result, reason: (error as Error).message });
      }
      continue;
    }
    results.push({
      ...result,
      reason: share.kind === "wechat-article" ? "a WeChat article share belongs to the paper inbox (vic paper)" : "only X posts and Xiaohongshu notes are collected here",
    });
  }
  return {
    shares,
    selected,
    needsSelection: false,
    results,
    saved: results.filter((row) => row.saved).length,
    duplicates: results.filter((row) => row.duplicate).length,
  };
}
