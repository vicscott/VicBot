import { createHash, randomBytes } from "node:crypto";
import { clip, oneLine } from "../urls";
import { xPostIdOf, xReadPost, xReply, xUser, XError, type XPost, type XUser } from "../x";

/** What the person is shown before anything is sent, and what a reply is verified against. */
export interface ReplyTarget {
  id: string;
  /** Canonical `x.com/<author>/status/<id>`: the one address the reply is addressed to. */
  url: string;
  author: XUser;
  /** The opening of the post, so a plan for the wrong post is obvious at a glance. */
  excerpt: string;
}

export interface ReplyPlan {
  sent: false;
  target: ReplyTarget;
  text: string;
  characters: number;
  expiresAt: number;
  /** Single-use code for this preview. */
  confirm: string;
  /** What to do next, in the words the CLI prints. */
  next: string;
}

export interface SentReply {
  sent: true;
  id: string;
  url: string;
  target: ReplyTarget;
}

/** The two calls a reply needs, injectable so a test (or another channel) can drive the policy. */
export interface ReplyDeps {
  now?: () => number;
  read?: (ref: string) => Promise<XPost>;
  send?: (text: string, inReplyTo: string) => Promise<{ id: string; url: string }>;
}

/** The connector accepts this much, and a reply that long is a post, not an answer. */
const MAX_REPLY_CHARS = 25_000;

function body(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) throw new XError("a reply needs text", 400);
  if (trimmed.length > MAX_REPLY_CHARS) throw new XError(`a reply is capped at ${MAX_REPLY_CHARS} characters`, 400);
  return trimmed;
}

const pending = new Map<string, { fingerprint: string; expiresAt: number }>();
const PLAN_TTL = 5 * 60_000;

function fingerprint(post: XPost, text: string): string {
  const fields = [xUser()?.id, post.id, post.author.id, post.url, post.text, text];
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function prune(now: number) {
  for (const [code, plan] of pending) if (plan.expiresAt <= now) pending.delete(code);
}

/** The part of the post the plan shows, so the wrong target is visible rather than inferred. */
export function replyTargetOf(post: XPost): ReplyTarget {
  return { id: post.id, url: post.url, author: post.author, excerpt: clip(oneLine(post.text), 140) };
}

/**
 * Read the post a reply would answer, and refuse a link that does not name one.
 *
 * A bare timeline or profile link is not a target: X has no post to answer, and falling back to
 * "the newest post" would answer something the person never chose.
 */
async function readTarget(ref: string, deps: ReplyDeps): Promise<XPost> {
  if (!xPostIdOf(ref)) throw new XError("a reply needs the post's own link (x.com/<user>/status/<id>) or its status id", 400);
  const post = await (deps.read ?? xReadPost)(ref);
  const asked = xPostIdOf(ref);
  if (asked && post.id !== asked) throw new XError("the account read a different post than the link names", 409);
  return post;
}

export async function planReply(ref: string, text: string, deps: ReplyDeps = {}): Promise<ReplyPlan> {
  const message = body(text);
  const post = await readTarget(ref, deps);
  const now = deps.now?.() ?? Date.now();
  prune(now);
  if (pending.size >= 256) throw new XError("Too many pending replies. Wait for a preview to expire.", 429);
  let confirm: string;
  do {
    const raw = randomBytes(4).toString("hex");
    confirm = raw.slice(0, 4) + "-" + raw.slice(4);
  } while (pending.has(confirm));
  const expiresAt = now + PLAN_TTL;
  pending.set(confirm, { fingerprint: fingerprint(post, message), expiresAt });
  return {
    sent: false,
    target: replyTargetOf(post),
    text: message,
    characters: [...message].length,
    confirm,
    expiresAt,
    next: `Review the target and wording. To send once within five minutes, use --confirm ${confirm}`,
  };
}

export async function sendPlannedReply(input: { ref: string; text: string; confirm: string }, deps: ReplyDeps = {}): Promise<SentReply> {
  const message = body(input.text);
  if (!input.confirm?.trim()) throw new XError("a reply is never sent without a confirmation code; plan it first and pass --confirm", 409);
  const code = input.confirm.trim().toLowerCase();
  const mismatch = () => new XError("The confirmation code has expired, was used or does not match this reply. Preview it again.", 409);
  prune(deps.now?.() ?? Date.now());
  const plan = pending.get(code);
  if (!plan) throw mismatch();
  const post = await readTarget(input.ref, deps);
  // Claim after the asynchronous read and before sending. A failed POST may have reached X.
  if (pending.get(code) !== plan || plan.expiresAt <= (deps.now?.() ?? Date.now()) ||
      plan.fingerprint !== fingerprint(post, message)) throw mismatch();
  pending.delete(code);
  const sent = await (deps.send ?? xReply)(message, post.id);
  return { sent: true, id: sent.id, url: sent.url, target: replyTargetOf(post) };
}
