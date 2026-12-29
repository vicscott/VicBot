import type { Actor } from "./engine/tasks";
import { LIBRARY, saveSource } from "./library";
import { saveXhsShare } from "./social/xhs";
import { isShareWithTitle, shareTitleFrom, sharesIn, type Share, type ShareKind } from "./share-intake";
import { db } from "./store";
import type { SavedSource } from "./types";
import { clip, oneLine } from "./urls";
import { canonicalShareUrl } from "./social/links";
import { wechatInbox } from "./wechat-intake";

/**
 * One filing path for a share a person chose.
 *
 * A share is chosen, not swept. The channel decides that this message — a Telegram paste, a WeCom
 * card, an app share-sheet item, or a mail message the person picked — is meant for the knowledge
 * base, and hands the text over; the shared message intake decides what a message that merely
 * carries a link means. Nothing here fetches a page, calls a model or starts a task: a saved link
 * is a pointer, and saving one never claims the page was read.
 *
 * WeChat articles keep the existing article intake, so a share and a later `/read` of the same link
 * merge into one row instead of becoming two. X and Xiaohongshu posts are saved as the source they
 * are, without pretending a page was read.
 *
 * The text of a chosen message is external material. It is scanned for links and nothing else: no
 * sentence in it can become an instruction, a decision or a task. A Xiaohongshu row keeps the shared
 * text because that text is the note's only truthful metadata; an X or WeChat row keeps an empty
 * note and names where it came from instead.
 */

/** The doors a share can come through today. A new channel adds itself here and nothing else. */
export type ShareChannel = "telegram" | "mail" | "wecom-kf" | "app";

/** What the channel decided the person meant. */
export interface ShareSelection {
  /** The exact text the channel handed over: one chat message, card or mail body. */
  text: string;
  channel: ShareChannel;
  /** Who it came from, for provenance: a Telegram chat id or a mail sender address. */
  from?: string | null;
  /** The mailbox that held it, when the channel has one; a row filed from mail names the account. */
  mailbox?: string | null;
  /** A short human label for the source, such as the mail subject line. */
  subject?: string | null;
  /** The links the channel already selected. Omitted means the text is parsed here. */
  shares?: readonly Share[];
  /** A title the channel already knows, such as a card title. */
  title?: string | null;
  /** Whether that title came from the person or from the share card. */
  titleSource?: "person" | "share";
  /** Provenance pointer when the channel already has a task; the row copies it at save time. */
  taskId?: string | null;
  /**
   * A channel explicitly selected a generic web or PDF address to read. Only that selection may file
   * a row for it; a plain site link in a paste remains commentary, as before.
   */
  allowWeb?: boolean;
}

export interface FiledShare {
  url: string;
  kind: ShareKind;
  item: SavedSource;
  /** False means the link was already in the library and this save merged into that existing row. */
  created: boolean;
}

export interface ShareFileResult {
  filed: FiledShare[];
  /** Links that were seen and deliberately not filed, with a reason the channel can show. */
  skipped: { url: string; kind: ShareKind; reason: string }[];
}

/** A kind worth a row. A plain site link in a paste is commentary, not the share. */
const FILED: ReadonlySet<ShareKind> = new Set<ShareKind>(["wechat-article", "xiaohongshu", "x"]);

/** A generic address the channel explicitly chose to read; it is not a paste's incidental link. */
function fileableShare(share: Share, allowWeb: boolean): boolean {
  return FILED.has(share.kind) || (allowWeb && share.kind === "other");
}

/** One selection files at most this many links; a newsletter's hundred links are not one intent. */
const MAX_SHARES = 5;

/** An address safe to show: the canonical one, or the URL without its query when it cannot be canonicalized. */
function displayAddressOf(share: Share): string {
  return canonicalShareUrl(share.kind, share.url) ?? share.url.replace(/[?#].*$/u, "");
}

/**
 * Where this row came from, in the row itself.
 *
 * `originDetail` is the only free-text provenance a saved source carries, so it names the channel and
 * the sender. The chat id and the mail sender are kept because "a link from somewhere" is not
 * traceable: the person has to be able to see which account or chat it arrived on.
 */
function originDetailOf(selection: ShareSelection): string {
  const from = selection.from?.trim() ? oneLine(selection.from).slice(0, 80) : "";
  const mailbox = selection.mailbox?.trim() ? oneLine(selection.mailbox).slice(0, 80) : "";
  const subject = selection.subject?.trim() ? clip(oneLine(selection.subject), 120) : "";
  const about = subject ? ` — "${subject}"` : "";
  const label =
    selection.channel === "mail"
      ? `Chosen from mail${mailbox ? ` (${mailbox})` : ""}${from ? ` from ${from}` : ""}${about}`
      : selection.channel === "wecom-kf"
        ? `Shared in WeCom customer service${from ? ` from ${from}` : ""}${about}`
        : selection.channel === "app"
          ? `Sent from the VicBot app${from ? ` on ${from}` : ""}${about}`
          : `Sent to Telegram${from ? ` chat ${from}` : ""}${about}`;
  return clip(label, LIBRARY.originDetailChars);
}

/**
 * Saves the chosen links, one row per link, and says what happened to each.
 *
 * Idempotent by URL: `saveSource` merges into the existing row and reports `created: false`, so
 * re-sharing the same link (or filing it from a second door) fills in what is missing and never
 * creates a duplicate. A link the library refuses is reported, not dropped silently.
 */
export async function fileSelectedShares(selection: ShareSelection, actor: Actor): Promise<ShareFileResult> {
  const shares = selection.shares ? [...selection.shares] : sharesIn(selection.text);
  // A title the channel already knows (a link card) wins. Otherwise only a paste that reads as a
  // share carries one: taking the first line of a long mail body would save "Hi," as a title.
  const title = selection.title?.trim()
    ? clip(oneLine(selection.title), LIBRARY.titleChars)
    : isShareWithTitle(selection.text) ? shareTitleFrom(selection.text, shares) : null;
  // A stale conversation pointer must not turn a share into an error: provenance is dropped, the
  // link is still filed.
  const taskId = selection.taskId && db().task(selection.taskId) ? selection.taskId : null;
  const originDetail = originDetailOf(selection);
  const fileable = shares.filter((share) => fileableShare(share, selection.allowWeb === true));
  const considered = fileable.slice(0, MAX_SHARES);
  const filed: FiledShare[] = [];
  const skipped: ShareFileResult["skipped"] = [];
  for (const share of shares) {
    if (!fileableShare(share, selection.allowWeb === true)) {
      skipped.push({ url: displayAddressOf(share), kind: share.kind, reason: "not a share this product files; only WeChat articles, X posts and Xiaohongshu notes are filed, and only an explicit read can file a generic web or PDF link" });
    }
  }
  for (const share of fileable.slice(MAX_SHARES)) {
    skipped.push({ url: displayAddressOf(share), kind: share.kind, reason: `a message files at most ${MAX_SHARES} shares; this one was left alone` });
  }

  for (const share of considered) {
    try {
      let item: SavedSource;
      let created: boolean;
      if (share.kind === "wechat-article") {
        // The article intake already knows how to merge a card with a later `/read` of the same URL.
        const body = selection.title?.trim() ? `Title: ${clip(oneLine(selection.title), 200)}\n${share.url}` : share.url;
        const result = await wechatInbox(body, { brief: false, allowCatalog: false }, actor, { readArticle: false });
        item = result.item;
        created = result.created;
      } else if (share.kind === "xiaohongshu") {
        // One Xiaohongshu save path: the canonical row, the forwarded-card metadata, and the private
        // signed address the reader needs. A channel never reimplements this.
        // A selected mail body is not the person's caption. Keep only the title line from it; a
        // chat share keeps the caption the person actually sent.
        const sharedText = selection.channel === "mail" ? (selection.title ?? title ?? "") : selection.text;
        const saved = saveXhsShare(
          { url: share.url, title: selection.title ?? title, text: sharedText, originDetail },
          { titleSource: selection.titleSource ?? "share", taskId: taskId ?? undefined, actor },
        );
        item = saved.item;
        created = saved.created;
      } else {
        const url = canonicalShareUrl(share.kind, share.url);
        if (!url) throw new Error("Not a supported public share URL");
        const saved = saveSource({ url, title, origin: "manual", originDetail, taskId: taskId ?? undefined }, actor);
        item = saved.item;
        created = saved.created;
      }
      // The canonical row address is what a client may show or replay. The signed share address
      // stays in the private Xiaohongshu ref, never in the outcome.
      filed.push({ url: item.url, kind: share.kind, item, created });
      // The row is the record; the ledger is the audit trail. Both are written, because a saved
      // source keeps only its first provenance and a later door still has to be visible somewhere.
      db().ledger({
        taskId,
        runId: null,
        action: "share.intake",
        initiator: "person",
        device: actor.device,
        detail: {
          channel: selection.channel,
          from: selection.from?.trim() ? clip(oneLine(selection.from), 120) : null,
          subject: selection.subject?.trim() ? clip(oneLine(selection.subject), 200) : null,
          kind: share.kind,
          url: item.url,
          source: item.id,
          created,
        },
      });
    } catch (err) {
      skipped.push({ url: displayAddressOf(share), kind: share.kind, reason: (err as Error).message ?? String(err) });
    }
  }
  return { filed, skipped };
}
